<p align="center">
  <img src="assets/logo.svg" width="132" alt="dsh-go-colab logo">
</p>

<h1 align="center">dsh-go-colab</h1>

<p align="center">
  Live Google Colab telemetry &amp; session dashboard for the <a href="https://github.com/mjyoke1111/dsh-go">dsh-go</a> phone app.<br>
  Balance · burn rate · runway · GPU/VRAM/RAM/processes · remote VPS orphans · safe confirmed stop.
</p>

<p align="center">
  <a href="https://github.com/mjyoke1111/dsh-go-colab/releases"><img src="https://img.shields.io/github/downloads/mjyoke1111/dsh-go-colab/total?style=for-the-badge&color=22C55E&label=Total%20Downloads" alt="Total Downloads"></a>
  <a href="https://github.com/mjyoke1111/dsh-go-colab/releases/latest"><img src="https://img.shields.io/github/v/release/mjyoke1111/dsh-go-colab?style=for-the-badge&color=F6B13E&label=Release" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/mjyoke1111/dsh-go-colab?style=for-the-badge&color=A78BFA&label=License" alt="License: MIT"></a>
  <img alt="deps" src="https://img.shields.io/badge/dependencies-none-475569?style=for-the-badge">
  <a href="https://github.com/mjyoke1111/dsh-go-colab/stargazers"><img src="https://img.shields.io/github/stars/mjyoke1111/dsh-go-colab?style=for-the-badge&color=FBBF24&label=Stars" alt="GitHub Stars"></a>
  <a href="https://github.com/mjyoke1111/dsh-go-colab/network/members"><img src="https://img.shields.io/github/forks/mjyoke1111/dsh-go-colab?style=for-the-badge&color=38BDF8&label=Forks" alt="GitHub Forks"></a>
  <a href="https://buymeacoffee.com/mjyoke1111"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Support-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=071222&labelColor=0B192E" alt="Buy Me a Coffee"></a>
</p>

---

## What it does

Colab bills by wall-clock time, which makes silent orphans and multi-machine jobs expensive to
lose track of. `dsh-go-colab` puts live compute telemetry and safe session controls directly in
your dsh-go native UI:

- **Composer strip** — one live line above the input: `2348 CU · 4.31/h · 3` (or `2348 CU · idle`), refreshed every 60 s.
- **Sessions & Live Inspector (v2 tabbed dashboard, automatic v1 fallback)**:
  - **Account KPIs**: live balance, hourly burn rate with sparkline trend, projected daily burn, estimated runway, and GPU/TPU/CPU mix.
  - **Every active runtime** — both local sessions and remote/VPS (`[?]`) assignments — showing hardware (`L4`, `T4`, `G4`, `A100`, `H100`, `CPU`), machine shape (`Standard` / `High-RAM`), live kernel state (`BUSY` / `IDLE` / `STARTING`), GCP region, uptime, and `/content` workspace preview.
  - **Live VM Inspector** — tap any session row to inspect it (never stops on tap!):
    - **Instant HTTP telemetry** (no SSH key required): exact uptime, last activity age, active/busy kernel counts, connections, GCP region, `/content` workspace files, and one-tap **Open Colab** browser link.
    - **Deep SSH hardware & process telemetry** (auto-loaded for the selected VM + on-demand **Deep probe** / **Probe all**): GPU utilization %, model, temperature, power draw, VRAM bar, System RAM bar, `/content` disk usage, CPU cores/load, and top running processes — works on remote/VPS `[?]` orphans too without touching local `sessions.json`.
  - **Quota & Runway tab** — live `eligibleGpus` / `eligibleTpus` directly from your Colab account, 24 h burn projection, estimated hours remaining across each eligible accelerator, and one-tap copyable report.
- **Safe confirmed stops** — both **Stop this session** and **Stop all sessions** are tucked inside collapsed confirmation sections. Stopping targets raw endpoint IDs (`colab stop -s <endpoint>`), so remote/VPS orphans are covered too.
- **Read-only by default** — zero stored secrets, zero third-party npm dependencies; reuses the authenticated `colab` CLI already on the host.

## Requirements

| Requirement | Notes |
| --- | --- |
| dsh-go app with native plugin bridge | Uses v2 views (`tabs`, `collapsible`, `progress`, `trend`) and auto-falls back to v1 on older apps |
| DSH engine ≥ `0.2.1-rc.2` | Plugin host (`engines.dsh` in `package.json`) |
| Node ≥ 20 | Engine runtime |
| `colab` CLI ≥ 0.8.1 | `uv tool install google-colab-cli` (or `pip install google-colab-cli`) |
| Signed-in Google account with Colab access | Uses `colab`'s own OAuth token cache |
| *(Optional)* OpenSSH + Ed25519/ECDSA key in `~/.ssh/` | Enables deep GPU/VRAM/RAM/process telemetry (`ssh-keygen -t ed25519`); HTTP telemetry works without SSH |

Optional environment variables:
- `COLAB_BIN` — explicit path to the `colab` executable
- `COLAB_PYTHON` — explicit path to the Python interpreter with `colab_cli` installed (auto-detected from `colab`'s shebang by default)
- `COLAB_SSH_IDENTITY` — explicit path to an Ed25519/ECDSA key for deep VM probing

## Install

### On the phone (dsh-go local host)

```bash
# 1. Clone where the engine keeps local plugins
git clone https://github.com/mjyoke1111/dsh-go-colab.git "$HOME/.dsh/dsh-go/plugins/dsh-go-colab"

# 2. Register with the dsh-go profile
dsh plugin --profile web add "$HOME/.dsh/dsh-go/plugins/dsh-go-colab"
```

### On a headless host (VPS)

```bash
git clone https://github.com/mjyoke1111/dsh-go-colab.git
dsh plugin --profile web add ./dsh-go-colab
```

Verify installation:

```bash
dsh plugin --profile web list | grep colab
```

> **Note:** After updating files under `lib/`, restart the DSH engine once (Engine page in the app) so Node reloads the module.

### Uninstall

```bash
dsh plugin --profile web remove dsh-go-colab
rm -rf "$HOME/.dsh/dsh-go/plugins/dsh-go-colab"
```

## Panel overview

```text
Colab sessions
  Balance 2,348.38 CU (~22.7d left)   Burn 4.31 CU/h (~103/day)   Active 3 (2 GPU · 1 CPU)

  [ Sessions ]  [ Quota ]
  Active runtimes · tap to inspect
   ⚡ L4 · Standard     BUSY · GPU 14% · 18.7/22G · up 28m · asia-southeast1 · ml_workspace/   ● local
   ⚡ T4 · Standard     BUSY · up 15m · asia-southeast1 · speech_train/                          VPS
   🖥 CPU · High-RAM    BUSY · asia-east1 · android-sdk/, tools/                                     VPS

  ┌─ L4 · Standard ──────────────────────────────────────────────────────────┐
  │ BUSY · 1/3 kernels busy · asia-southeast1 · up 28m                       │
  │ GPU utilization  [===             ]  14% · NVIDIA L4 · 52°C · 33W        │
  │ GPU VRAM         [=============   ]  18.7 GB / 22.5 GB (83%)             │
  │ System RAM       [==              ]  6.6 GB / 53.0 GB (12%)              │
  │ Endpoint / Origin / Region / Uptime / Activity / CPU / Disk / Workspace  │
  │ ▾ Running processes   (CPU · MEM · Time · Command)                       │
  │ ▸ /content workspace  (files & sizes)                                    │
  │ [ Deep probe ]  [ Open Colab ]  [ Copy info ]                            │
  │ ▸ Stop this session   (collapsed confirmation)                           │
  └──────────────────────────────────────────────────────────────────────────┘
  [ Refresh ]  [ Probe all ]
  ▸ Stop all sessions   (collapsed confirmation)
```

## How it works

| Layer | Source | Works on `[?]` VPS orphans? |
| --- | --- | --- |
| Account & assignments | `GET /tun/m/ccu-info` + `GET /tun/m/assignments` via local `colab_cli` auth (falls back to `colab usage` + `colab sessions` + `colab status`) | Yes |
| Instant runtime telemetry | Runtime proxy Jupyter REST API (`/api/status`, `/api/kernels`, `/api/contents/content`) | Yes (no SSH key needed) |
| Deep hardware & process probe | Single read-only command over Colab's `/colab/ssh` WebSocket tunnel (`nvidia-smi`, `free`, `df`, `ps`, `ls`) — tokens stay in transient child env, never written to disk or argv | Yes (never modifies `sessions.json`) |
| Stop one / Stop all | `colab stop -s <endpoint>` (per listed assignment, max 8) | Yes |

## Rust Native Accelerator (`rust/colab-dash-fast`) & Hardening

`dsh-go-colab` includes an optional, zero-runtime-dependency Rust N-API accelerator (`rust/colab-dash-fast`, compiled with `opt-level = 3`, `lto = "fat"`, `codegen-units = 1`, `strip = "symbols"`) with a bit-compatible pure-JS fallback (`COLAB_DASH_FORCE_JS=1`):

- **Zero-copy JSONL history aggregator**: Streams raw UTF-8/Buffer logs and reads bounded tails of `~/.config/colab-cli/history/*.jsonl` directly in Rust (`maxFileBytes = 512 KiB`, `maxTotalBytes = 4 MiB`, `maxFiles = 32`, `maxLineBytes = 1 MiB`), skipping oversized `"code"` / `"outputs"` blobs without allocating per-field JS strings.
- **Neumaier-compensated CU burn-rate window statistics**: Exact floating-point mean, stddev, p50/p95/min/max, trapezoidal CU consumption integration, runway projection, and downsampled sparkline trends over `Float64Array` buffers.
- **Ponytail reliability & security hardening**:
  - Monotonic `snapGeneration` race guard preventing slower stale fetches from overwriting newer forced refreshes.
  - Per-endpoint `inflightDeep` probe deduplication and bounded LRU `deepCache` (`max = 64`) with stale TTL eviction.
  - Strict `ENDPOINT_RE` validation before `colab stop -s <endpoint>` (blocks CLI flag injection) and `try/finally` FD cleanup in `resolveColabPython`.
  - Full ANSI CSI/OSC/CR stripping, comma-formatted CLI usage parsing (`2,349.09`), and depleted/negative balance clamps.
  - `lib/probe.py`: closed `requests.Session` context manager, 2 MiB HTTP response cap, POSIX `df -P -BM` wrapped-line disk parsing, empty `/proc/uptime` guard, and proxy-token redaction on WebSocket SSH errors.

### Reproducible Benchmark (`node scripts/bench.mjs`)

Measured on Linux x86_64 (Node 22, Rust `rustc 1.100.1` release LTO build, median of 9–11 runs):

| Workload | Pure JS (Before) | Rust N-API (After) | Speedup |
| --- | ---: | ---: | ---: |
| JSONL buffer aggregation (12,000 events, 5.05 MB) | 22.11 ms | **8.10 ms** | **2.73×** |
| Multi-file bounded-tail history scan (8 files, ~4 MB cap) | 19.57 ms | **6.98 ms** | **2.80×** |
| Neumaier burn-rate window stats (100,000 f64 samples) | 30.61 ms | **2.00 ms** | **15.33×** |

Build the optional native addon locally (falls back transparently to pure JS if not built):

```bash
npm run build:rust
npm test        # runs with Rust N-API when built
npm run test:js # verifies pure-JS fallback parity
npm run bench   # reproduces the benchmark table above
```

## Development & testing

```bash
# Unit tests (parsers, formatting, view builders, safety guards)
npm test

# Validate manifest + v2/v1 views against the official dsh-go plugin checker
node "$HOME/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs" . --load
```

## Security & scope

- Read-only against Colab except explicit confirmed stop actions.
- Zero telemetry, zero third-party services, zero stored credentials.
- Runtime proxy tokens are never serialized into views, logs, disk, or process command lines.


## Multi-Account & DSH `0.3.x` / DSH Go `2.0`

- **Zero-config single account:** Works out of the box with standard `google-colab-cli` credentials.
- **Optional multi-account pool:** If `~/.config/colab-accounts/accounts.json` (or `$COLAB_ACCOUNTS_FILE`) is present, `dsh-go-colab` aggregates balance, burn rate, slot usage (`N × 5` slots), and routes stop commands per account automatically.
- **Custom SSH keys:** Deep Probe automatically discovers Ed25519/ECDSA keys in `~/.ssh/` (or `$COLAB_SSH_IDENTITY`).

## Support

<p align="center">
  If <strong>dsh-go-colab</strong> saves you time, consider supporting ongoing development:
</p>
<p align="center">
  <a href="https://buymeacoffee.com/mjyoke1111" target="_blank" rel="noopener noreferrer">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48">
  </a>
</p>

## License

MIT © Silo
