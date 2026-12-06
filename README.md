<p align="center">
  <img src="assets/logo.svg" width="132" alt="dsh-go-colab logo">
</p>

<h1 align="center">dsh-go-colab</h1>

<p align="center">
  Live Google Colab telemetry &amp; session dashboard for the <a href="https://github.com/mjyoke1111/dsh-go">dsh-go</a> phone app.<br>
  Balance · burn rate · runway · GPU/VRAM/RAM/processes · remote VPS orphans · safe confirmed stop.
</p>

<p align="center">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-2dd4bf">
  <img alt="version" src="https://img.shields.io/badge/version-2.0.0-38bdf8">
  <img alt="deps" src="https://img.shields.io/badge/dependencies-none-475569">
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
   ⚡ L4 · Standard     BUSY · GPU 14% · 18.7/22G · up 28m · asia-southeast1 · shobdo_v03_sense/   ● local
   ⚡ T4 · Standard     BUSY · up 15m · asia-southeast1 · shobdo_v03_voice/                          VPS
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

## License

MIT © Silo
