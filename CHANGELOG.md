# Changelog

## 2.2.0 — 2026-12-16

### Added
- **Generic multi-account pool support (`lib/probe.py`, `lib/format.js`, `lib/index.js`)**: optionally reads `~/.config/colab-accounts/accounts.json` (or `$COLAB_ACCOUNTS_FILE`) to aggregate balances, hourly burn rates, slot capacity (`used/5` per account, e.g., `4/10` across two accounts), eligible GPUs/TPUs, per-account summaries, and `@account`-targeted stops — while falling back seamlessly to standard single-account `google-colab-cli`.
- **Actionable runtime UX (`lib/format.js`, `lib/view.js`)**: surfaces the active workload or workspace folder in each session row title, adds an idle GPU/TPU burn alert banner, adds an `Accounts & slots` collapsible breakdown, and expands DSH Go panel placement to `["chat.panel", "session.tab", "features", "plugin"]`.

### Fixed
- **Generic SSH key discovery (`lib/probe.py`)**: `_find_ssh_identity()` now resolves the real home directory (`_base_home()` when an agent wrapper overrides `HOME`) and auto-discovers non-default Ed25519/ECDSA keys (e.g., `~/.ssh/<custom_key>` + `.pub`) instead of failing when `~/.ssh/id_ed25519` is absent.
- **DSH `0.3.x` / DSH Go `2.0` compatibility**: updated `engines.dsh` to `>=0.2.1-rc.2 <0.4.0-0`.

## 2.1.0 — 2026-12-15

### Added
- **Rust N-API accelerator (`rust/colab-dash-fast`)** with transparent pure-JS fallback (`COLAB_DASH_FORCE_JS=1`): zero-copy `Buffer` JSONL history parser (**2.73×** faster), direct multi-file bounded-tail history directory scanner (**2.80×** faster), and Neumaier-compensated `Float64Array` CU burn-rate window statistics (**15.33×** faster on 100k samples).
- **Bounded JSONL history analytics (`lib/history.js`)**: safe tail reader capping per-file (`512 KiB`), total (`4 MiB`), and line (`1 MiB`) sizes with partial-first-line trimming and 24h Quota summary enrichment.
- Reproducible benchmark harness (`scripts/bench.mjs`) and Ponytail/Rust parity test suite (`test/ponytail-and-rust.test.mjs`).

### Fixed
- **Snapshot & probe races (`lib/index.js`)**: added monotonic `snapGeneration` guard so slower background polls cannot overwrite newer forced refreshes, plus `inflightDeep` deduplication and bounded LRU `deepCache` (`max = 64`) with stale TTL eviction.
- **Resource & CLI safety (`lib/index.js`, `lib/format.js`)**: closed `resolveColabPython` FD in `finally`, tolerated leading CLI notices in `parseProbeJson`, blocked CLI flag injection via strict `ENDPOINT_RE` validation before `colab stop -s`, added full ANSI CSI/OSC/CR stripping, comma-formatted number parsing, and depleted/negative balance clamps.
- **Python probe hardening (`lib/probe.py`)**: closed `requests.Session` via context manager, capped HTTP JSON body reads at 2 MiB, switched to `df -P -BM` + wrapped-line parsing, guarded empty `/proc/uptime`, and redacted runtime proxy tokens from WebSocket bridge error messages.

## 2.0.0 — 2026-12-06

### Added
- **Two-tab v2 dashboard** (`Sessions` and `Quota`) with automatic v1 fallback for older dsh-go apps.
- **Instant HTTP runtime telemetry** (`lib/probe.py snapshot`): live kernel state (`BUSY` / `IDLE` / `STARTING`), exact VM uptime, last activity age, GCP region, kernel/connection counts, `/content` workspace preview, and account `eligibleGpus` / `eligibleTpus` — works on both local and remote/VPS (`[?]`) sessions without SSH keys.
- **Deep VM hardware & process telemetry** (`lib/probe.py inspect`): GPU model/utilization/temperature/power, VRAM bar, System RAM bar, `/content` disk usage, CPU cores & load, `/content` file sizes, and filtered top running processes via Colab's WebSocket SSH tunnel — works on untracked `[?]` remote sessions without modifying `sessions.json`.
- **Quota & Runway tab**: projected 24 h burn, estimated runway, burn-rate sparkline trend, estimated hours remaining table per eligible accelerator, **Manage CU** link, and copyable quota/session reports.
- **One-tap Open Colab**: opens the selected runtime directly in Google Colab via its deterministic backend attach URL.
- **Unit test suite** (`npm test`).

### Fixed
- Eliminated the blank `-` status prefix in session rows (`colab sessions` never emits a `Status:` column; now shows live kernel state or `colab status` fallback).
- Surfaced machine `Shape` (`Standard` / `High-RAM`) and GCP region in every session row and inspector card.
- Tapping a session row now **inspects** it instead of immediately stopping the VM.
- Moved **Stop this session** and **Stop all sessions** confirmations into collapsed sections with ≤12-character button labels (no more clipped `Stop every s...` or duplicate stop rows).
- Replaced raw UTC ISO timestamps with clean local clock times.
- Fixed **Refresh** to actually fetch fresh telemetry (previously only refreshed the static view).
- Closed stdin on non-interactive subprocesses so unauthenticated `colab` CLI calls fail fast instead of hanging on OAuth prompts.

## 1.0.0 — 2026-12-06

- Composer strip: balance + burn rate, 60 s refresh.
- Dashboard panel: balance, burn rate, active assignments, per-session hardware/status.
- Stop a single session by name or endpoint id; stop-all behind a confirmation.
- Orphan sessions (started from another machine) are listed and can be stopped by endpoint.
- zh-CN / en-US copy driven by the app locale.
