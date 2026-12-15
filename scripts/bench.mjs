#!/usr/bin/env node
// Reproducible BEFORE (pure JS) vs AFTER (Rust N-API `colab-dash-fast`) benchmark.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  aggregateHistoryJsonl,
  aggregateHistoryJsonlJs,
  computeBurnWindow,
  computeBurnWindowJs,
  loadColabHistorySummary,
} from '../lib/history.js'
import { isNativeActive, resetNativeCache } from '../lib/native.js'

if (!isNativeActive()) {
  console.error('Native addon not built. Run `npm run build:rust` first.')
  process.exit(1)
}

function bench(iters, fn) {
  fn()
  const times = []
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now()
    fn()
    times.push(performance.now() - t0)
  }
  times.sort((a, b) => a - b)
  return times[Math.floor(times.length / 2)]
}

const bigOutput = 'step 100/100 loss=0.0412 acc=0.987\\n'.repeat(30)
const lines = []
const baseMs = Date.parse('2026-12-15T00:00:00Z')
for (let i = 0; i < 12_000; i++) {
  const ts = new Date(baseMs + i * 5_000).toISOString()
  if (i % 4 === 0) {
    lines.push(JSON.stringify({ timestamp: ts, event_type: 'execution', code: 'import torch\n' + 'x=1\n'.repeat(40), outputs: [{ output_type: 'stream', text: bigOutput }] }))
  } else if (i % 4 === 1) {
    lines.push(JSON.stringify({ ts, balance: 2500 - i * 0.01, rate: 1.5 + (i % 7) * 0.65, assignments: (i % 4) + 1, accelerator: i % 2 === 0 ? 'L4' : 'T4' }))
  } else if (i % 4 === 2) {
    lines.push(JSON.stringify({ timestamp: ts, event_type: 'session_created', accelerator: 'L4', machine_shape: 'STANDARD' }))
  } else {
    lines.push(JSON.stringify({ timestamp: ts, event_type: 'session_terminated', reason: 'user_requested' }))
  }
}
const jsonlStr = lines.join('\n')
const jsonlBuf = Buffer.from(jsonlStr, 'utf8')
const jsonlMb = (jsonlBuf.byteLength / (1024 * 1024)).toFixed(2)
const nowMs = baseMs + 12_000 * 5_000 + 60_000

// 1. In-memory JSONL Buffer aggregation (zero-copy Buffer -> Rust vs JS JSON.parse)
const tJsonlJs = bench(9, () => aggregateHistoryJsonlJs(jsonlBuf.toString('utf8'), { nowMs, windowSec: 86_400, maxPoints: 30 }))
const tJsonlRust = bench(9, () => aggregateHistoryJsonl(jsonlBuf, { nowMs, windowSec: 86_400, maxPoints: 30 }))

// 2. Multi-file bounded-tail directory aggregation (8 x 512 KiB = 4 MiB on disk)
const tmp = mkdtempSync(join(tmpdir(), 'colab-bench-'))
let tDirJs, tDirRust
try {
  const chunk = lines.slice(0, 1500).join('\n') + '\n'
  for (let f = 0; f < 8; f++) {
    writeFileSync(join(tmp, `session-${f}.jsonl`), chunk, 'utf8')
  }
  const opts = { historyDir: tmp, nowMs, windowSec: 86_400, maxPoints: 30, maxFiles: 32, maxFileBytes: 512 * 1024, maxTotalBytes: 4 * 1024 * 1024 }
  process.env.COLAB_DASH_FORCE_JS = '1'
  resetNativeCache()
  tDirJs = bench(9, () => loadColabHistorySummary(opts))
  delete process.env.COLAB_DASH_FORCE_JS
  resetNativeCache()
  tDirRust = bench(9, () => loadColabHistorySummary(opts))
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

// 3. Burn-rate window statistics (100,000 f64 samples, Neumaier compensated)
const N = 100_000
const tsArr = new Float64Array(N)
const rateArr = new Float64Array(N)
for (let i = 0; i < N; i++) {
  tsArr[i] = baseMs + i * 1_000
  rateArr[i] = 1.2 + (i % 13) * 0.45
}
const tWinJs = bench(11, () => computeBurnWindowJs(tsArr, rateArr, 2400, 86_400, 30))
const tWinRust = bench(11, () => computeBurnWindow(tsArr, rateArr, { balance: 2400, windowSec: 86_400, maxPoints: 30 }))

const rows = [
  { name: `JSONL buffer aggregation (12,000 events, ${jsonlMb} MB)`, before: tJsonlJs, after: tJsonlRust },
  { name: 'Multi-file bounded-tail history scan (8 files, ~4 MB cap)', before: tDirJs, after: tDirRust },
  { name: 'Neumaier burn-rate window stats (100,000 f64 samples)', before: tWinJs, after: tWinRust },
]

console.log('\n=== dsh-go-colab Benchmark (Median ms, BEFORE Pure JS vs AFTER Rust N-API) ===')
for (const r of rows) {
  const speedup = r.before / r.after
  console.log(`${r.name}: BEFORE ${r.before.toFixed(2)} ms -> AFTER ${r.after.toFixed(2)} ms (${speedup.toFixed(2)}x)`)
}
