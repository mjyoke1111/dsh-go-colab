# Changelog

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
