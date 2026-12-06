<p align="center">
  <img src="assets/logo.svg" width="132" alt="dsh-go-colab logo">
</p>

<h1 align="center">dsh-go-colab</h1>

<p align="center">
  Google Colab compute-unit dashboard for the <a href="https://github.com/mjyoke1111/dsh-go">dsh-go</a> phone app.<br>
  Live balance · burn rate · every session · one-tap stop.
</p>

<p align="center">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-2dd4bf">
  <img alt="version" src="https://img.shields.io/badge/version-1.0.0-38bdf8">
  <img alt="deps" src="https://img.shields.io/badge/dependencies-none-475569">
</p>

---

## What it does

Colab bills by wall-clock time, which makes silent orphans expensive. This plugin puts the
meter in front of you:

- **Composer strip** — one line above the input: `2351 CU · 4.13/h`, refreshed every 60 s.
- **Session panel** — balance, burn rate, active assignments, and every server-side session
  with its hardware (`L4`, `T4`, `G4`, CPU), shape, variant and status.
- **Stop actions** — stop a single session from its row, or stop-all behind a confirmation.
  Orphan sessions started from *another* machine (`[?]` in `colab sessions`) are listed too,
  and are stopped by endpoint id.
- **Read-only by default** — nothing runs until you tap something; `insert`/`copy` are never
  used, and stopping always needs the confirmation button.

Everything is read from the official [`colab` CLI](https://pypi.org/project/google-colab-cli/):
`colab usage` and `colab sessions`. The plugin ships no credentials and talks to no API of
its own.

## Requirements

| Requirement | Notes |
| --- | --- |
| dsh-go app with the native bridge | capsule / strip / panel slots |
| DSH engine ≥ `0.2.1-rc.2` | plugin host (`engines.dsh` in `package.json`) |
| Node ≥ 20 | engine runtime |
| `colab` CLI ≥ 0.8.1 | `uv tool install google-colab-cli` — 0.8.1 adds `colab usage` |
| Signed-in Google account with Colab access | the CLI caches its own OAuth token |

If the CLI lives somewhere unusual, set `COLAB_BIN=/path/to/colab` before starting the engine.

## Install

```bash
# 1. put the plugin where the engine can keep it
git clone https://github.com/mjyoke1111/dsh-go-colab.git "$HOME/.dsh/dsh-go/plugins/dsh-go-colab"

# 2. register it with the dsh-go profile (takes effect immediately, no restart)
dsh plugin --profile web add "$HOME/.dsh/dsh-go/plugins/dsh-go-colab"
```

Verify:

```bash
dsh plugin --profile web list | grep colab
```

**Where to look in the app**: the strip sits above the composer; tap it (or the `Colab` chip
in the `+` tool panel) to open the dashboard. The same panel is under *chat details → Plugins*
and under *All features*.

Uninstall:

```bash
dsh plugin --profile web remove dsh-go-colab
rm -rf "$HOME/.dsh/dsh-go/plugins/dsh-go-colab"
```

## Use on a headless host (VPS)

The plugin is host-side JavaScript, so it works identically on a VPS that drives Colab
sessions elsewhere:

```bash
# on the VPS, with the colab CLI already authenticated
git clone https://github.com/mjyoke1111/dsh-go-colab.git
dsh plugin --profile web add ./dsh-go-colab
```

Only the phone shows the native strip/panel; a headless DSH host still loads the plugin and
its panel, which is reachable from the app when that host is the active runtime.

## Panel layout

```
Colab sessions
  Balance 2351.97 CU   Burn 4.13 CU/h   Sessions 3
  Sessions
   L4    IDLE · GPU · gpu-l4-s-…
   T4    IDLE · GPU · adopt-t4-…
   NONE  IDLE · DEFAULT · m-s-…
  [ Refresh ]  [ Stop all ]
  [ Confirm stop every session ] [ Keep them ]
```

## How it works

| Piece | Call |
| --- | --- |
| strip data | `colab usage` → `Current balance`, `Usage rate` |
| panel data | `colab usage` + `colab sessions`, refreshed every 60 s while open |
| stop one | `colab stop -s <name-or-endpoint>` |
| stop all | one `colab stop -s <endpoint>` per listed assignment (max 8) |

`colab stop --all` is intentionally *not* used: it only covers sessions in the local CLI
state, so it would leave orphans from other machines running. Stopping by endpoint covers
both.

## Development

```bash
node "$HOME/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs" . --load
```

The bundled checker validates the manifest, loads the host half, and renders every declared
surface in zh-CN and en-US. `--budget strip|panel|toolCard` checks view budgets.

`lib/` changes need an engine restart from the app (Engine page); `package.json` changes are
picked up automatically.

## Scope

Read-only against Colab; stopping is the only mutation and always requires the confirmation
button. No telemetry, no third-party endpoints, no stored secrets. `colab`'s own OAuth cache
stays where the CLI put it.

## License

MIT © Silo
