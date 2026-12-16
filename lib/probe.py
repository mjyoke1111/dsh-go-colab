#!/usr/bin/env python3
"""Read-only telemetry helper for dsh-go-colab.

Uses the authenticated `google-colab-cli` installation already present on the
host (never stores or emits credentials/tokens). Supports both single-account
`colab_cli` configs and optional multi-account manifests at
`~/.config/colab-accounts/accounts.json` (or `$COLAB_ACCOUNTS_FILE`).

Modes:
  probe.py snapshot
      Account CCU info (balance, burn rate, eligible GPUs/TPUs), every active
      server-side assignment merged with local CLI state, plus concurrent HTTP
      runtime telemetry (/api/status, /api/kernels, /api/contents/content).
      Works for both local and remote/VPS ("[?]") sessions with zero SSH keys.

  probe.py inspect <endpoint>
  probe.py inspect --all
      On-demand deep hardware & process telemetry over Colab's WebSocket SSH
      tunnel (GPU util/VRAM/temp/power, CPU cores/load, RAM, disk, uptime,
      top processes, /content file sizes). Works on untracked remote sessions
      without touching local sessions.json.

  probe.py --bridge
      Internal OpenSSH ProxyCommand bridging stdin/stdout to /colab/ssh using
      transient COLAB_BRIDGE_* environment variables (tokens never appear in
      process argv).
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import re
import shlex
import shutil
import site
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote, urlparse

# Ignore noisy Colab / sample folders in quick /content previews.
_NOISE_ENTRIES = frozenset({".config", "sample_data", ".ipynb_checkpoints"})

# Endpoint prefix -> GCP region fallback when proxy URL is unavailable.
_REGION_PREFIXES = {
    "ass1": "asia-southeast1",
    "ase1": "asia-east1",
    "ane1": "asia-northeast1",
    "as1": "asia-south1",
    "euw1": "europe-west1",
    "euw4": "europe-west4",
    "use1": "us-east1",
    "use4": "us-east4",
    "usc1": "us-central1",
    "usw1": "us-west1",
    "usw4": "us-west4",
}

_REMOTE_PROBE_SCRIPT = (
    "echo ==HOST==;"
    "hostname 2>/dev/null || echo unknown;"
    "nproc 2>/dev/null || echo 0;"
    "cat /proc/uptime 2>/dev/null || echo '0 0';"
    "cat /proc/loadavg 2>/dev/null || echo '0 0 0';"
    "echo ==MEM==;"
    "free -m 2>/dev/null || true;"
    "echo ==DISK==;"
    "df -P -BM /content 2>/dev/null || df -P -BM / 2>/dev/null || true;"
    "echo ==GPU==;"
    "nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,"
    "temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits "
    "2>/dev/null || true;"
    "echo ==PS==;"
    "ps -eo pid,pcpu,pmem,etime,args --sort=-pcpu 2>/dev/null | head -n 20 || true;"
    "echo ==FILES==;"
    "ls -lA --block-size=1 --time-style=+%Y-%m-%dT%H:%M:%SZ /content 2>/dev/null | head -n 30 || true"
)

_NON_KEY_NAMES = frozenset({"config", "known_hosts", "authorized_keys", "authorized_keys2", "environment"})


def _strip_xssi(text: str) -> str:
    return text[5:] if text.startswith(")]}'\n") else text


def _parse_iso(ts: Optional[str]) -> Optional[float]:
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        return dt.timestamp()
    except Exception:
        return None


def _region_from_url_or_endpoint(url: str, endpoint: str) -> str:
    if url:
        host = urlparse(url).hostname or ""
        # e.g. 8080-gpu-l4-s-ass1b0-xxx-b.asia-southeast1.prod.r.colab.dev
        parts = host.split(".")
        if len(parts) >= 2 and "-" in parts[1]:
            return parts[1]
    m = re.search(r"-([a-z]{2,4}\d)[a-z]\d-", endpoint or "")
    if m and m.group(1) in _REGION_PREFIXES:
        return _REGION_PREFIXES[m.group(1)]
    return ""


def _connect_url(endpoint: str) -> str:
    path = f"/tun/m/{endpoint}"
    return (
        f"https://colab.research.google.com/notebooks/empty.ipynb"
        f"?dbu={quote(path, safe='')}#datalabBackendUrl=https://colab.research.google.com{path}"
    )


def _hardware_label(accel: Any) -> str:
    raw = str(accel or "NONE")
    if raw.startswith("Accelerator."):
        raw = raw.split(".", 1)[1]
    return "CPU" if raw.upper() in ("NONE", "") else raw.upper()


def _variant_label(variant: Any) -> str:
    if isinstance(variant, int):
        return {0: "DEFAULT", 1: "GPU", 2: "TPU"}.get(variant, "DEFAULT")
    raw = str(variant or "DEFAULT")
    if raw.startswith("AssignmentVariant.") or raw.startswith("Variant."):
        raw = raw.split(".", 1)[1]
    return raw.upper()


def _shape_label(shape: Any) -> str:
    if shape in (1, "HIGH_RAM", "High-RAM", "SHAPE_HIGHMEM"):
        return "High-RAM"
    return "Standard"


def _base_home() -> Path:
    """Resolve the user's real home even when an agent wrapper overrides HOME."""
    home = os.environ.get("HOME", "")
    if "/.dsh/agy-accounts/" in home:
        return Path(home.split("/.dsh/agy-accounts/", 1)[0])
    return Path.home()


def _ensure_user_site() -> None:
    user_site = (
        _base_home()
        / ".local"
        / "lib"
        / f"python{sys.version_info.major}.{sys.version_info.minor}"
        / "site-packages"
    )
    if user_site.is_dir() and str(user_site) not in sys.path:
        site.addsitedir(str(user_site))


def _load_configured_accounts() -> list[tuple[str, dict[str, Any]]]:
    explicit = os.environ.get("COLAB_ACCOUNTS_FILE")
    manifest_path = (
        Path(os.path.expanduser(explicit))
        if explicit
        else (_base_home() / ".config" / "colab-accounts" / "accounts.json")
    )
    if not manifest_path.is_file():
        return []
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        accounts = data.get("accounts") or {}
        if not isinstance(accounts, dict):
            return []
        default_id = data.get("default")
        items = list(accounts.items())
        items.sort(key=lambda kv: (0 if kv[0] == default_id else 1, kv[0]))
        return [(str(k), v) for k, v in items if isinstance(v, dict) and v.get("xdgDataHome")]
    except Exception:
        return []


def _read_response_text_capped(resp, max_bytes: int = 2 * 1024 * 1024) -> str:
    chunks: list[bytes] = []
    total = 0
    for chunk in resp.iter_content(chunk_size=65536):
        if not chunk:
            continue
        total += len(chunk)
        if total > max_bytes:
            raise ValueError("Response exceeded 2 MiB limit")
        chunks.append(chunk)
    return b"".join(chunks).decode("utf-8", errors="replace")


def _fetch_single_via_keyring(acc_id: str, meta: dict[str, Any]) -> dict[str, Any]:
    import requests
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials
    from keyrings.alt.file import PlaintextKeyring
    from colab_cli.auth import KEYRING_SERVICE_NAME, KEYRING_USERNAME, PUBLIC_SCOPES
    from colab_cli.state import StateStore

    class _FileKeyring(PlaintextKeyring):
        def __init__(self, path: str):
            super().__init__()
            self._p = path

        @property
        def file_path(self) -> str:
            return self._p

    kpath = os.path.join(str(meta["xdgDataHome"]), "python_keyring", "keyring_pass.cfg")
    email = str(meta.get("email") or "")
    raw = _FileKeyring(kpath).get_password(KEYRING_SERVICE_NAME, KEYRING_USERNAME)
    if not raw:
        return {
            "id": acc_id,
            "email": email,
            "ok": False,
            "error": "missing token",
            "ccu": {},
            "assignments": [],
            "local_by_ep": {},
        }

    creds = Credentials.from_authorized_user_info(json.loads(raw), PUBLIC_SCOPES)
    if not creds.valid and creds.refresh_token:
        creds.refresh(Request())

    headers = {
        "Authorization": f"Bearer {creds.token}",
        "Accept": "application/json",
        "X-Colab-Client-Agent": "colab-cli",
    }
    params = {"authuser": "0"}
    domain = "https://colab.research.google.com"

    with requests.Session() as sess:
        def get_json(path: str) -> dict[str, Any]:
            with sess.get(f"{domain}{path}", params=params, headers=headers, timeout=12, stream=True) as resp:
                resp.raise_for_status()
                body = _strip_xssi(_read_response_text_capped(resp)).strip()
                return json.loads(body) if body else {}

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f_ccu = pool.submit(get_json, "/tun/m/ccu-info")
            f_asg = pool.submit(get_json, "/tun/m/assignments")
            ccu = f_ccu.result()
            asg_raw = f_asg.result()

    local_by_ep: dict[str, Any] = {}
    sfile = meta.get("sessionsFile")
    if sfile and os.path.isfile(str(sfile)):
        try:
            local_sessions = StateStore(str(sfile)).list()
            local_by_ep = {s.endpoint: s for s in local_sessions.values() if getattr(s, "endpoint", None)}
        except Exception:
            local_by_ep = {}

    assignments = asg_raw.get("assignments") or []
    for a in assignments:
        a["_account"] = acc_id
        a["_accountEmail"] = email

    return {
        "id": acc_id,
        "email": email,
        "ok": ccu.get("currentBalance") is not None,
        "ccu": ccu,
        "assignments": assignments,
        "local_by_ep": local_by_ep,
    }


def _fetch_account_and_assignments():
    _ensure_user_site()
    configured = _load_configured_accounts()
    if configured:
        results: list[dict[str, Any]] = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(configured))) as pool:
            futs = [pool.submit(_fetch_single_via_keyring, acc_id, meta) for acc_id, meta in configured]
            for (acc_id, meta), fut in zip(configured, futs):
                try:
                    results.append(fut.result())
                except Exception as exc:
                    results.append({
                        "id": acc_id,
                        "email": str(meta.get("email") or ""),
                        "ok": False,
                        "error": str(exc),
                        "ccu": {},
                        "assignments": [],
                        "local_by_ep": {},
                    })

        ok_rows = [r for r in results if r.get("ok")]
        if ok_rows:
            total_bal = sum(float(r["ccu"].get("currentBalance") or 0.0) for r in ok_rows)
            total_rate = sum(float(r["ccu"].get("consumptionRateHourly") or 0.0) for r in ok_rows)
            total_asg = sum(int(r["ccu"].get("assignmentsCount", len(r["assignments"])) or 0) for r in ok_rows)
            gpu_union: list[str] = []
            tpu_union: list[str] = []
            all_assignments: list[dict[str, Any]] = []
            merged_local: dict[str, Any] = {}
            acct_summaries: list[dict[str, Any]] = []

            for r in results:
                ccu = r.get("ccu") or {}
                for g in (ccu.get("eligibleGpus") or []):
                    if g not in gpu_union:
                        gpu_union.append(g)
                for t in (ccu.get("eligibleTpus") or []):
                    if t not in tpu_union:
                        tpu_union.append(t)
                all_assignments.extend(r.get("assignments") or [])
                merged_local.update(r.get("local_by_ep") or {})
                acct_summaries.append({
                    "id": r["id"],
                    "email": r["email"],
                    "ok": bool(r.get("ok")),
                    "balance": ccu.get("currentBalance"),
                    "rate": ccu.get("consumptionRateHourly"),
                    "assignments": ccu.get("assignmentsCount", len(r.get("assignments") or [])),
                    "eligibleGpus": ccu.get("eligibleGpus") or [],
                    "eligibleTpus": ccu.get("eligibleTpus") or [],
                })

            merged_ccu = {
                "currentBalance": total_bal,
                "consumptionRateHourly": round(total_rate, 4),
                "assignmentsCount": total_asg,
                "eligibleGpus": gpu_union,
                "eligibleTpus": tpu_union,
                "_accounts": acct_summaries,
            }
            return merged_ccu, all_assignments, merged_local

    from colab_cli.common import state

    client = state.client
    headers = {
        "Accept": "application/json",
        "X-Colab-Client-Agent": "colab-cli",
    }
    params = {"authuser": "0"}
    domain = client.colab_domain.rstrip("/")

    def get_json(path: str) -> dict[str, Any]:
        with client.session.get(
            f"{domain}{path}", params=params, headers=headers, timeout=12, stream=True
        ) as resp:
            resp.raise_for_status()
            body = _strip_xssi(_read_response_text_capped(resp)).strip()
            return json.loads(body) if body else {}

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        f_ccu = pool.submit(get_json, "/tun/m/ccu-info")
        f_asg = pool.submit(get_json, "/tun/m/assignments")
        ccu = f_ccu.result()
        asg_raw = f_asg.result()

    try:
        local_sessions = state.store.list()
    except Exception:
        local_sessions = {}

    local_by_ep = {s.endpoint: s for s in local_sessions.values() if getattr(s, "endpoint", None)}
    return ccu, asg_raw.get("assignments") or [], local_by_ep


def _probe_runtime_http(url: str, token: str) -> dict[str, Any]:
    import requests

    out: dict[str, Any] = {
        "httpOk": False,
        "startedAt": None,
        "lastActivityAt": None,
        "uptimeSec": None,
        "idleSec": None,
        "connections": None,
        "kernelsTotal": 0,
        "kernelsBusy": 0,
        "kernelsStarting": 0,
        "kernelState": None,
        "workspace": [],
    }
    if not url or not token:
        return out

    base = url.rstrip("/")
    hdr = {
        "X-Colab-Runtime-Proxy-Token": token,
        "X-Colab-Client-Agent": "colab-cli",
        "Accept": "application/json",
    }

    def fetch(sess: "requests.Session", path: str) -> Optional[Any]:
        try:
            with sess.get(f"{base}{path}", headers=hdr, timeout=5.5, stream=True) as r:
                if r.status_code != 200:
                    return None
                return json.loads(_read_response_text_capped(r))
        except Exception:
            return None

    with requests.Session() as sess:
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            f_status = pool.submit(fetch, sess, "/api/status")
            f_kernels = pool.submit(fetch, sess, "/api/kernels")
            f_content = pool.submit(fetch, sess, "/api/contents/content?content=1")
            st = f_status.result()
            kernels = f_kernels.result()
            content = f_content.result()

    now = time.time()
    if isinstance(st, dict):
        out["httpOk"] = True
        out["startedAt"] = st.get("started")
        out["lastActivityAt"] = st.get("last_activity")
        out["connections"] = st.get("connections")
        started_ts = _parse_iso(st.get("started"))
        act_ts = _parse_iso(st.get("last_activity"))
        if started_ts is not None:
            out["uptimeSec"] = max(0, int(now - started_ts))
        if act_ts is not None:
            out["idleSec"] = max(0, int(now - act_ts))
        if isinstance(st.get("kernels"), int):
            out["kernelsTotal"] = st["kernels"]

    if isinstance(kernels, list):
        out["httpOk"] = True
        out["kernelsTotal"] = len(kernels)
        busy = sum(1 for k in kernels if isinstance(k, dict) and k.get("execution_state") == "busy")
        starting = sum(1 for k in kernels if isinstance(k, dict) and k.get("execution_state") == "starting")
        out["kernelsBusy"] = busy
        out["kernelsStarting"] = starting
        if busy > 0:
            out["kernelState"] = "BUSY"
        elif starting > 0:
            out["kernelState"] = "STARTING"
        elif len(kernels) > 0:
            out["kernelState"] = "IDLE"
        else:
            out["kernelState"] = "ACTIVE"

    if isinstance(content, dict) and isinstance(content.get("content"), list):
        entries = []
        for item in content["content"]:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "")
            if not name or name in _NOISE_ENTRIES:
                continue
            entries.append(
                {
                    "name": name,
                    "type": "dir" if item.get("type") == "directory" else "file",
                    "size": item.get("size"),
                    "modified": item.get("last_modified"),
                }
            )
        entries.sort(
            key=lambda e: (
                e["name"].startswith("."),
                0 if e["type"] == "dir" else 1,
                -(_parse_iso(e.get("modified")) or 0),
                e["name"],
            )
        )
        out["workspace"] = entries[:15]

    return out


def _build_session_record(asg: dict[str, Any], local_by_ep: dict[str, Any], http_info: dict[str, Any]) -> dict[str, Any]:
    ep = str(asg.get("endpoint") or "")
    proxy = asg.get("runtimeProxyInfo") or {}
    proxy_url = str(proxy.get("url") or "")
    local = local_by_ep.get(ep)

    local_name = getattr(local, "name", None) if local else None
    local_running = getattr(local, "running", None) if local else None
    local_last_exec = getattr(local, "last_execution", None) if local else None

    state_label = http_info.get("kernelState")
    if local_running:
        state_label = "BUSY"
    elif not state_label:
        state_label = "IDLE" if local else "ACTIVE"

    return {
        "endpoint": ep,
        "name": local_name,
        "origin": "local" if local_name else "remote",
        "account": asg.get("_account"),
        "accountEmail": asg.get("_accountEmail"),
        "hardware": _hardware_label(asg.get("accelerator")),
        "shape": _shape_label(asg.get("machineShape")),
        "variant": _variant_label(asg.get("variant")),
        "region": _region_from_url_or_endpoint(proxy_url, ep),
        "state": state_label,
        "running": local_running,
        "lastExecution": list(local_last_exec) if local_last_exec else None,
        "connectUrl": _connect_url(ep),
        "httpOk": http_info.get("httpOk", False),
        "startedAt": http_info.get("startedAt"),
        "lastActivityAt": http_info.get("lastActivityAt"),
        "uptimeSec": http_info.get("uptimeSec"),
        "idleSec": http_info.get("idleSec"),
        "connections": http_info.get("connections"),
        "kernelsTotal": http_info.get("kernelsTotal", 0),
        "kernelsBusy": http_info.get("kernelsBusy", 0),
        "kernelsStarting": http_info.get("kernelsStarting", 0),
        "workspace": http_info.get("workspace", []),
    }


def _is_supported_pubkey(text: str) -> bool:
    return text.startswith("ssh-ed25519 ") or text.startswith("ecdsa-sha2-")


def _pubkey_for_private(priv: Path) -> Optional[str]:
    if not priv.is_file():
        return None
    pub = Path(f"{priv}.pub")
    if pub.is_file():
        try:
            text = pub.read_text(encoding="utf-8").strip()
            if _is_supported_pubkey(text):
                return text
        except Exception:
            pass
    try:
        if priv.stat().st_size > 32768:
            return None
        res = subprocess.run(
            ["ssh-keygen", "-y", "-f", str(priv)],
            capture_output=True,
            text=True,
            timeout=5,
            stdin=subprocess.DEVNULL,
        )
        text = res.stdout.strip()
        if res.returncode == 0 and _is_supported_pubkey(text):
            return text
    except Exception:
        return None
    return None


def _find_ssh_identity(ssh_dir: Optional[Path] = None) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """Return (priv_path, pubkey_text, error_reason)."""
    explicit = os.environ.get("COLAB_SSH_IDENTITY")
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(os.path.expanduser(explicit)))

    base_ssh = ssh_dir if ssh_dir is not None else (_base_home() / ".ssh")
    candidates.extend([base_ssh / "id_ed25519", base_ssh / "id_ecdsa"])

    seen: set[Path] = set()
    ordered: list[Path] = []
    for cand in candidates:
        priv = cand.with_suffix("") if cand.suffix == ".pub" else cand
        if priv not in seen:
            seen.add(priv)
            ordered.append(priv)

    # Scan custom-named keys in ~/.ssh (prefer private keys with a matching .pub file).
    if base_ssh.is_dir():
        extra_with_pub: list[Path] = []
        extra_no_pub: list[Path] = []
        try:
            for entry in sorted(base_ssh.iterdir(), key=lambda p: p.name):
                name = entry.name
                if (
                    not entry.is_file()
                    or name.startswith(".")
                    or name in _NON_KEY_NAMES
                    or name.startswith("known_hosts")
                    or name.endswith((".pub", ".old", ".bak"))
                ):
                    continue
                if entry in seen:
                    continue
                seen.add(entry)
                if Path(f"{entry}.pub").is_file():
                    extra_with_pub.append(entry)
                else:
                    extra_no_pub.append(entry)
        except OSError:
            pass
        ordered.extend(extra_with_pub)
        ordered.extend(extra_no_pub)

    for priv in ordered:
        text = _pubkey_for_private(priv)
        if text:
            return str(priv), text, None

    return None, None, "No Ed25519/ECDSA SSH key in ~/.ssh (run ssh-keygen -t ed25519)"


def _parse_num(val: str) -> Optional[float]:
    s = (val or "").strip()
    if not s or s.upper() in ("N/A", "[N/A]", "[NOT SUPPORTED]", "NA"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _clean_cmd(cmd: str) -> str:
    s = " ".join(cmd.strip().split())
    s = re.sub(r"^/usr/bin/python3(?:\.\d+)?\s+", "python3 ", s)
    s = re.sub(r"^/usr/lib/jvm/[^/\s]+/bin/java\s+", "java ", s)
    parts = s.split(" ")
    if len(parts) > 10:
        s = " ".join(parts[:8]) + f" … (+{len(parts) - 8} args)"
    if len(s) > 120:
        s = s[:117] + "…"
    return s


_BORING_PROC_RE = re.compile(
    r"(^sshd:|ps -eo pid,pcpu|\[.*\]\s*<defunct>|oom_monitor\.sh|kernel_manager_proxy|"
    r"/datalab/web/app\.js|/datalab/run\.sh|docker-init|DriveFS/Logs/|"
    r"colab-fileshim\.py|jupyter-server|systemd|dbus-daemon|^sleep\s+\d+$|^/bin/bash -e /usr/local/colab)"
)


def _parse_ssh_output(stdout: str) -> dict[str, Any]:
    sections: dict[str, list[str]] = {}
    cur = ""
    for line in stdout.splitlines():
        m = re.match(r"^==([A-Z]+)==$", line.strip())
        if m:
            cur = m.group(1)
            sections[cur] = []
        elif cur:
            sections[cur].append(line)

    host_lines = sections.get("HOST", [])
    hostname = host_lines[0].strip() if len(host_lines) > 0 else ""
    cores = int(_parse_num(host_lines[1]) or 0) if len(host_lines) > 1 else 0
    uptime_sec = None
    if len(host_lines) > 2:
        up_parts = host_lines[2].split()
        if up_parts:
            u = _parse_num(up_parts[0])
            if u is not None:
                uptime_sec = int(u)
    load1 = load5 = load15 = None
    if len(host_lines) > 3:
        lp = host_lines[3].split()
        if len(lp) >= 3:
            load1 = _parse_num(lp[0])
            load5 = _parse_num(lp[1])
            load15 = _parse_num(lp[2])

    ram_used = ram_total = None
    for line in sections.get("MEM", []):
        if line.startswith("Mem:"):
            parts = line.split()
            if len(parts) >= 3:
                ram_total = _parse_num(parts[1])
                ram_used = _parse_num(parts[2])
            break

    disk_used = disk_total = None
    disk_lines = [ln.strip() for ln in sections.get("DISK", []) if ln.strip()]
    if len(disk_lines) >= 2:
        merged = " ".join(disk_lines[1:])
        parts = merged.split()
        if len(parts) >= 4:
            disk_total = _parse_num(parts[1].rstrip("M"))
            disk_used = _parse_num(parts[2].rstrip("M"))

    gpus = []
    for line in sections.get("GPU", []):
        if not line.strip() or "failed" in line.lower():
            continue
        cols = [c.strip() for c in line.split(",")]
        if len(cols) >= 4:
            gpus.append(
                {
                    "name": cols[0],
                    "utilPct": _parse_num(cols[1]),
                    "vramUsedMb": _parse_num(cols[2]),
                    "vramTotalMb": _parse_num(cols[3]),
                    "tempC": _parse_num(cols[4]) if len(cols) > 4 else None,
                    "powerW": _parse_num(cols[5]) if len(cols) > 5 else None,
                    "powerLimitW": _parse_num(cols[6]) if len(cols) > 6 else None,
                }
            )

    interesting = []
    fallback_procs = []
    for line in sections.get("PS", [])[1:]:
        parts = line.strip().split(None, 4)
        if len(parts) < 5:
            continue
        pid, pcpu, pmem, etime, args = parts
        cmd_clean = _clean_cmd(args)
        row = {
            "pid": int(_parse_num(pid) or 0),
            "cpu": _parse_num(pcpu) or 0.0,
            "mem": _parse_num(pmem) or 0.0,
            "elapsed": etime,
            "cmd": cmd_clean,
        }
        if _BORING_PROC_RE.search(args):
            fallback_procs.append(row)
        else:
            interesting.append(row)
    processes = (interesting[:8] if interesting else fallback_procs[:5])

    files = []
    for line in sections.get("FILES", []):
        if line.startswith("total ") or not line.strip():
            continue
        parts = line.split(None, 6)
        if len(parts) < 7:
            continue
        perms, _links, _u, _g, size_str, mtime, name = parts
        if name in _NOISE_ENTRIES:
            continue
        files.append(
            {
                "name": name,
                "type": "dir" if perms.startswith("d") else "file",
                "size": int(_parse_num(size_str) or 0),
                "modified": mtime,
            }
        )
    files.sort(key=lambda f: (f["name"].startswith("."), 0 if f["type"] == "dir" else 1, -f["size"], f["name"]))

    return {
        "hostname": hostname,
        "uptimeSec": uptime_sec,
        "cpu": {"cores": cores, "load1": load1, "load5": load5, "load15": load15},
        "ram": {"usedMb": ram_used, "totalMb": ram_total},
        "disk": {"usedMb": disk_used, "totalMb": disk_total},
        "gpu": gpus[0] if gpus else None,
        "gpus": gpus,
        "processes": processes,
        "files": files[:15],
    }


def _probe_runtime_ssh(url: str, token: str) -> dict[str, Any]:
    if not url or not token:
        return {"sshOk": False, "sshNote": "Missing runtime proxy endpoint"}
    if not shutil.which("ssh"):
        return {"sshOk": False, "sshNote": "OpenSSH client (`ssh`) not installed on host"}
    priv, pubkey, key_err = _find_ssh_identity()
    if key_err or not priv or not pubkey:
        return {"sshOk": False, "sshNote": key_err or "No SSH key available"}

    env = os.environ.copy()
    env["COLAB_BRIDGE_URL"] = url
    env["COLAB_BRIDGE_TOKEN"] = token
    env["COLAB_BRIDGE_PUBKEY"] = pubkey

    script_path = os.path.abspath(__file__)
    proxy_cmd = f"{shlex.quote(sys.executable)} {shlex.quote(script_path)} --bridge"
    null_dev = "/dev/null" if os.name != "nt" else "NUL"
    cmd = [
        "ssh",
        "-T",
        "-o", f"ProxyCommand={proxy_cmd}",
        "-o", "StrictHostKeyChecking=no",
        "-o", f"UserKnownHostsFile={null_dev}",
        "-o", "LogLevel=ERROR",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=12",
        "-i", priv,
        "root@colab-runtime",
        _REMOTE_PROBE_SCRIPT,
    ]
    try:
        res = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=22)
    except subprocess.TimeoutExpired:
        return {"sshOk": False, "sshNote": "SSH probe timed out (runtime busy or unreachable)"}
    except Exception as exc:
        return {"sshOk": False, "sshNote": f"SSH probe error: {exc}"}

    if res.returncode != 0 or "==HOST==" not in res.stdout:
        err = (res.stderr or "").strip().splitlines()
        msg = err[-1][:140] if err else f"SSH exited with code {res.returncode}"
        return {"sshOk": False, "sshNote": msg}

    parsed = _parse_ssh_output(res.stdout)
    parsed["sshOk"] = True
    parsed["sshNote"] = None
    parsed["probedAt"] = datetime.now(timezone.utc).isoformat()
    return parsed


def _run_bridge() -> int:
    _ensure_user_site()
    import websocket

    url = os.environ.get("COLAB_BRIDGE_URL", "")
    token = os.environ.get("COLAB_BRIDGE_TOKEN", "")
    pubkey = os.environ.get("COLAB_BRIDGE_PUBKEY", "")
    if not url or not token or not pubkey:
        sys.stderr.write("Missing COLAB_BRIDGE_* environment variables\n")
        return 2

    parsed = urlparse(url)
    scheme = "wss" if parsed.scheme == "https" else "ws"
    ws_url = (
        f"{scheme}://{parsed.netloc}/colab/ssh"
        f"?colab-runtime-proxy-token={token}"
        f"&colab-client-agent=colab-cli"
        f"&colab-client-agent=ssh-mode-cmd"
    )
    ws = websocket.WebSocket()
    try:
        ws.connect(
            ws_url,
            header=[
                f"X-Colab-Ssh-Pubkey: {pubkey}",
                "X-Colab-Client-Agent: colab-cli",
            ],
            suppress_origin=True,
            timeout=10,
        )
    except Exception as exc:
        safe_msg = str(exc).replace(token, "[REDACTED]") if token else str(exc)
        sys.stderr.write(f"WebSocket SSH bridge failed: {safe_msg}\n")
        return 1

    stdin_fd = sys.stdin.buffer.fileno()

    def pump_stdin():
        try:
            while True:
                chunk = os.read(stdin_fd, 8192)
                if not chunk:
                    break
                ws.send_binary(chunk)
        except Exception:
            pass
        finally:
            try:
                ws.close()
            except Exception:
                pass

    threading.Thread(target=pump_stdin, daemon=True).start()
    try:
        while True:
            opcode, frame = ws.recv_data(control_frame=True)
            if opcode == websocket.ABNF.OPCODE_CLOSE:
                break
            if opcode in (websocket.ABNF.OPCODE_BINARY, websocket.ABNF.OPCODE_TEXT):
                data = frame.encode("utf-8") if isinstance(frame, str) else frame
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
    except Exception:
        pass
    finally:
        try:
            ws.close()
        except Exception:
            pass
    return 0


def cmd_snapshot() -> dict[str, Any]:
    ccu, assignments, local_by_ep = _fetch_account_and_assignments()
    http_results: dict[str, dict[str, Any]] = {}
    if assignments:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(6, len(assignments))) as pool:
            futs = {}
            for a in assignments:
                ep = str(a.get("endpoint") or "")
                proxy = a.get("runtimeProxyInfo") or {}
                futs[pool.submit(_probe_runtime_http, str(proxy.get("url") or ""), str(proxy.get("token") or ""))] = ep
            for fut, ep in futs.items():
                try:
                    http_results[ep] = fut.result()
                except Exception:
                    http_results[ep] = {}

    sessions = [
        _build_session_record(a, local_by_ep, http_results.get(str(a.get("endpoint") or ""), {}))
        for a in assignments
    ]
    return {
        "ok": ccu.get("currentBalance") is not None,
        "source": "colab-api",
        "balance": ccu.get("currentBalance"),
        "rate": ccu.get("consumptionRateHourly"),
        "assignments": ccu.get("assignmentsCount", len(sessions)),
        "eligibleGpus": ccu.get("eligibleGpus") or [],
        "eligibleTpus": ccu.get("eligibleTpus") or [],
        "accounts": ccu.get("_accounts") or [],
        "sessions": sessions,
        "updated": datetime.now(timezone.utc).isoformat(),
    }


def cmd_inspect(target: str) -> dict[str, Any]:
    ccu, assignments, local_by_ep = _fetch_account_and_assignments()
    targets = assignments if target == "--all" else [a for a in assignments if a.get("endpoint") == target]
    if not targets:
        return {"ok": False, "error": f"Session '{target}' is no longer active", "probes": {}}

    probes: dict[str, dict[str, Any]] = {}

    def probe_one(a: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        ep = str(a.get("endpoint") or "")
        proxy = a.get("runtimeProxyInfo") or {}
        url = str(proxy.get("url") or "")
        token = str(proxy.get("token") or "")
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f_http = pool.submit(_probe_runtime_http, url, token)
            f_ssh = pool.submit(_probe_runtime_ssh, url, token)
            http_info = f_http.result()
            ssh_info = f_ssh.result()
        rec = _build_session_record(a, local_by_ep, http_info)
        rec["deep"] = ssh_info
        return ep, rec

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(targets))) as pool:
        for ep, rec in pool.map(probe_one, targets):
            probes[ep] = rec

    return {
        "ok": True,
        "balance": ccu.get("currentBalance"),
        "rate": ccu.get("consumptionRateHourly"),
        "assignments": ccu.get("assignmentsCount", len(assignments)),
        "eligibleGpus": ccu.get("eligibleGpus") or [],
        "eligibleTpus": ccu.get("eligibleTpus") or [],
        "accounts": ccu.get("_accounts") or [],
        "probes": probes,
        "updated": datetime.now(timezone.utc).isoformat(),
    }


def main(argv: list[str]) -> int:
    if argv and argv[0] == "--bridge":
        return _run_bridge()
    try:
        sys.stdin = open(os.devnull, "r")
    except Exception:
        pass
    if not argv or argv[0] == "snapshot":
        print(json.dumps(cmd_snapshot(), ensure_ascii=False))
        return 0
    if argv[0] == "inspect" and len(argv) >= 2:
        print(json.dumps(cmd_inspect(argv[1]), ensure_ascii=False))
        return 0
    sys.stderr.write("Usage: probe.py snapshot | inspect <endpoint|--all> | --bridge\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
