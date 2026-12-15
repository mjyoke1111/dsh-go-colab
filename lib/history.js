// Bounded JSONL history reader & exact floating-point CU burn-rate aggregator.
// Uses the Rust `colab-dash-fast` N-API engine when built, with a bit-compatible
// pure-JS Neumaier-compensated fallback.

import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getNativeAddon } from './native.js'

export const DEFAULT_MAX_FILE_BYTES = 512 * 1024 // 512 KiB tail per file
export const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024 // 4 MiB aggregate cap
export const DEFAULT_MAX_FILES = 32
export const DEFAULT_MAX_LINE_BYTES = 1024 * 1024 // 1 MiB single-line guard

/** Neumaier compensated sum matching Rust `engine::NeumaierSum`. */
export function neumaierSum(values) {
  let sum = 0
  let comp = 0
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (!Number.isFinite(v)) continue
    const t = sum + v
    if (Math.abs(sum) >= Math.abs(v)) {
      comp += (sum - t) + v
    } else {
      comp += (v - t) + sum
    }
    sum = t
  }
  return sum + comp
}

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0
  if (sorted.length === 1) return sorted[0]
  const clamped = Math.max(0, Math.min(1, q))
  const pos = clamped * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function downsampleTrendJs(rates, maxPoints) {
  if (!rates.length || maxPoints <= 0) return []
  if (rates.length <= maxPoints) return rates.map(round2)
  const out = new Array(maxPoints)
  const n = rates.length
  for (let b = 0; b < maxPoints; b++) {
    const start = Math.floor((b * n) / maxPoints)
    const end = Math.min(n, Math.max(start + 1, Math.floor(((b + 1) * n) / maxPoints)))
    let sum = 0
    let comp = 0
    for (let i = start; i < end; i++) {
      const v = rates[i]
      const t = sum + v
      if (Math.abs(sum) >= Math.abs(v)) comp += (sum - t) + v
      else comp += (v - t) + sum
      sum = t
    }
    out[b] = round2((sum + comp) / (end - start))
  }
  return out
}

/** Pure-JS exact Neumaier burn-window aggregator (fallback & parity oracle). */
export function computeBurnWindowJs(timestampsMs, rates, balance = Number.NaN, windowSec = 0, maxPoints = 30) {
  const n = Math.min(timestampsMs?.length || 0, rates?.length || 0)
  const pairs = []
  for (let i = 0; i < n; i++) {
    const ts = Number(timestampsMs[i])
    const r = Number(rates[i])
    if (Number.isFinite(ts) && Number.isFinite(r) && r >= 0) {
      pairs.push([ts, r])
    }
  }
  if (!pairs.length) {
    return {
      sampleCount: 0,
      meanRate: 0,
      minRate: 0,
      maxRate: 0,
      p50Rate: 0,
      p95Rate: 0,
      stddevRate: 0,
      totalCuBurned: 0,
      windowHours: 0,
      runwayHours: -1,
      trend: [],
    }
  }
  let sorted = true
  for (let i = 1; i < pairs.length; i++) {
    if (pairs[i - 1][0] > pairs[i][0]) {
      sorted = false
      break
    }
  }
  if (!sorted) pairs.sort((a, b) => a[0] - b[0])

  const cutoff = windowSec > 0 && Number.isFinite(windowSec) ? pairs[pairs.length - 1][0] - windowSec * 1000 : -Infinity
  let startIdx = 0
  while (startIdx < pairs.length && pairs[startIdx][0] < cutoff) startIdx++
  const slice = startIdx > 0 ? pairs.slice(startIdx) : pairs

  let minRate = Infinity
  let maxRate = -Infinity
  const chrono = new Array(slice.length)
  for (let i = 0; i < slice.length; i++) {
    const r = slice[i][1]
    if (r < minRate) minRate = r
    if (r > maxRate) maxRate = r
    chrono[i] = r
  }
  const meanRate = neumaierSum(chrono) / chrono.length
  const sqDiffs = new Array(chrono.length)
  for (let i = 0; i < chrono.length; i++) {
    const d = chrono[i] - meanRate
    sqDiffs[i] = d * d
  }
  const stddevRate = Math.sqrt(Math.max(0, neumaierSum(sqDiffs) / chrono.length))

  const cuSteps = []
  const hrSteps = []
  for (let i = 1; i < slice.length; i++) {
    const dtMs = slice[i][0] - slice[i - 1][0]
    if (dtMs > 0 && dtMs <= 3_600_000) {
      const dtH = dtMs / 3_600_000
      hrSteps.push(dtH)
      cuSteps.push(0.5 * (slice[i - 1][1] + slice[i][1]) * dtH)
    }
  }
  const totalCuBurned = neumaierSum(cuSteps)
  const windowHours = neumaierSum(hrSteps)

  const sortedRates = chrono.slice().sort((a, b) => a - b)
  const p50Rate = quantileSorted(sortedRates, 0.5)
  const p95Rate = quantileSorted(sortedRates, 0.95)

  let runwayHours = -1
  if (Number.isFinite(balance) && meanRate > 0) {
    runwayHours = balance > 0 ? balance / meanRate : 0
  }

  const cap = Math.max(0, Math.min(120, Math.trunc(maxPoints || 0)))
  return {
    sampleCount: chrono.length,
    meanRate,
    minRate,
    maxRate,
    p50Rate,
    p95Rate,
    stddevRate,
    totalCuBurned,
    windowHours,
    runwayHours,
    trend: downsampleTrendJs(chrono, cap),
  }
}

/** Compute exact floating-point burn-rate window statistics (Rust N-API or JS fallback). */
export function computeBurnWindow(timestampsMs, rates, { balance = Number.NaN, windowSec = 0, maxPoints = 30 } = {}) {
  const addon = getNativeAddon()
  if (addon) {
    const tsArr = timestampsMs instanceof Float64Array ? timestampsMs : Float64Array.from(timestampsMs || [])
    const rateArr = rates instanceof Float64Array ? rates : Float64Array.from(rates || [])
    return addon.computeBurnWindow(tsArr, rateArr, Number(balance), Number(windowSec || 0), Math.trunc(maxPoints || 30))
  }
  return computeBurnWindowJs(timestampsMs, rates, balance, windowSec, maxPoints)
}

function normalizeHwJs(raw) {
  const s = String(raw || '').replace(/^Accelerator\./i, '').trim()
  if (!s || s.toUpperCase() === 'NONE') return 'CPU'
  return s.toUpperCase()
}

function parseTsJs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e11 ? val * 1000 : val
  }
  if (typeof val === 'string' && val) {
    const ms = Date.parse(val)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/** Pure-JS JSONL history aggregator (fallback & parity oracle). */
export function aggregateHistoryJsonlJs(
  input,
  { nowMs = 0, windowSec = 0, maxPoints = 30, maxLineBytes = DEFAULT_MAX_LINE_BYTES } = {},
) {
  const lineCap = maxLineBytes > 0 ? maxLineBytes : Infinity
  const cutoff = windowSec > 0 && Number.isFinite(windowSec) && nowMs > 0 ? nowMs - windowSec * 1000 : -Infinity

  let totalLines = 0
  let validEvents = 0
  let malformedLines = 0
  let skippedOversizedLines = 0
  let sessionsCreated = 0
  let executions = 0
  let sessionsTerminated = 0
  let peakAssignments = 0
  let firstTsMs = Infinity
  let lastTsMs = -Infinity
  let firstBalTs = Infinity
  let firstBalance = 0
  let lastBalTs = -Infinity
  let latestBalance = 0
  let hasBalance = false

  const rateTs = []
  const rateVals = []
  const hwMap = new Map()

  const lines = String(input || '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i]
    if (!line.trim()) continue
    totalLines++
    if (Buffer.byteLength(line, 'utf8') > lineCap) {
      skippedOversizedLines++
      continue
    }
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      malformedLines++
      continue
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).length === 0) {
      malformedLines++
      continue
    }

    const ts = parseTsJs(obj.ts ?? obj.timestamp ?? obj.updated)
    if (Number.isFinite(cutoff) && ts !== null && ts < cutoff) continue

    validEvents++
    if (ts !== null) {
      if (ts < firstTsMs) firstTsMs = ts
      if (ts > lastTsMs) lastTsMs = ts
    }

    const ev = obj.event_type ?? obj.eventType ?? obj.type
    if (ev === 'session_created') sessionsCreated++
    else if (ev === 'execution') executions++
    else if (ev === 'session_terminated') sessionsTerminated++

    const asg = obj.assignments ?? obj.assignmentsCount
    if (typeof asg === 'number' && Number.isFinite(asg) && asg >= 0) {
      const a = Math.trunc(asg)
      if (a > peakAssignments) peakAssignments = a
    }

    const hw = obj.accelerator ?? obj.hardware
    if (typeof hw === 'string') {
      const norm = normalizeHwJs(hw)
      hwMap.set(norm, (hwMap.get(norm) || 0) + 1)
    }

    const bal = obj.balance ?? obj.currentBalance
    if (typeof bal === 'number' && Number.isFinite(bal)) {
      hasBalance = true
      const bts = ts !== null ? ts : validEvents
      if (bts < firstBalTs) {
        firstBalTs = bts
        firstBalance = bal
      }
      if (bts >= lastBalTs) {
        lastBalTs = bts
        latestBalance = bal
      }
    }

    const r = obj.rate ?? obj.burnRate ?? obj.consumptionRateHourly
    if (typeof r === 'number' && Number.isFinite(r) && r >= 0) {
      rateTs.push(ts !== null ? ts : validEvents * 60_000)
      rateVals.push(r)
    }
  }

  const burnStats = computeBurnWindowJs(rateTs, rateVals, hasBalance ? latestBalance : Number.NaN, windowSec, maxPoints)
  const hardwareCounts = [...hwMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([hardware, count]) => ({ hardware, count }))

  return {
    totalLines,
    validEvents,
    malformedLines,
    skippedOversizedLines,
    sessionsCreated,
    executions,
    sessionsTerminated,
    peakAssignments,
    firstTsMs: Number.isFinite(firstTsMs) ? firstTsMs : 0,
    lastTsMs: Number.isFinite(lastTsMs) ? lastTsMs : 0,
    latestBalance: hasBalance ? latestBalance : 0,
    balanceDelta: hasBalance ? latestBalance - firstBalance : 0,
    hasBalance,
    burnStats,
    hardwareCounts,
  }
}

/** Aggregate JSONL history text (Rust N-API when built, pure JS fallback otherwise). */
export function aggregateHistoryJsonl(
  input,
  { nowMs = 0, windowSec = 0, maxPoints = 30, maxLineBytes = DEFAULT_MAX_LINE_BYTES } = {},
) {
  const addon = getNativeAddon()
  if (addon) {
    if (Buffer.isBuffer(input)) {
      return addon.aggregateJsonlBuffer(
        input,
        Number(nowMs || 0),
        Number(windowSec || 0),
        Math.trunc(maxPoints || 30),
        Math.trunc(maxLineBytes || 0),
      )
    }
    return addon.aggregateJsonlHistory(
      String(input || ''),
      Number(nowMs || 0),
      Number(windowSec || 0),
      Math.trunc(maxPoints || 30),
      Math.trunc(maxLineBytes || 0),
    )
  }
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : input
  return aggregateHistoryJsonlJs(text, { nowMs, windowSec, maxPoints, maxLineBytes })
}

/**
 * Safely read at most `maxBytes` from the tail of a file without loading multi-GB logs.
 * Always closes the FD in `finally` and discards a partial leading line when truncated.
 */
export function readBoundedTail(filePath, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  const cap = Math.max(0, Math.trunc(maxBytes))
  if (cap === 0) return ''
  let fd
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size === 0) return ''
    const start = Math.max(0, st.size - cap)
    const toRead = Math.min(cap, st.size - start)
    const buf = Buffer.allocUnsafe(toRead)
    fd = openSync(filePath, 'r')
    let offset = 0
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, start + offset)
      if (n <= 0) break
      offset += n
    }
    let text = buf.subarray(0, offset).toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    return text
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Load & aggregate recent `~/.config/colab-cli/history/*.jsonl` files with strict
 * per-file, file-count, and total-byte caps so huge session logs never OOM.
 */
export function loadColabHistorySummary({
  historyDir = process.env.COLAB_HISTORY_DIR || join(homedir(), '.config', 'colab-cli', 'history'),
  nowMs = Date.now(),
  windowSec = 86_400,
  maxPoints = 30,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
} = {}) {
  const addon = getNativeAddon()
  if (addon) {
    const res = addon.aggregateHistoryDir(
      String(historyDir),
      Number(nowMs || 0),
      Number(windowSec || 0),
      Math.trunc(maxPoints || 30),
      Math.trunc(maxFiles || DEFAULT_MAX_FILES),
      Math.trunc(maxFileBytes || DEFAULT_MAX_FILE_BYTES),
      Math.trunc(maxTotalBytes || DEFAULT_MAX_TOTAL_BYTES),
      Math.trunc(maxLineBytes || DEFAULT_MAX_LINE_BYTES),
    )
    return res ?? null
  }
  let entries
  try {
    entries = readdirSync(historyDir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((name) => {
        const full = join(historyDir, name)
        try {
          const st = statSync(full)
          return st.isFile() ? { full, mtimeMs: st.mtimeMs } : null
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, Math.max(1, maxFiles))
  } catch {
    return null
  }

  if (!entries.length) return null

  const chunks = []
  let usedBytes = 0
  let filesRead = 0
  for (const item of entries) {
    const remaining = maxTotalBytes - usedBytes
    if (remaining <= 0) break
    const tail = readBoundedTail(item.full, Math.min(maxFileBytes, remaining))
    if (!tail) continue
    const bytes = Buffer.byteLength(tail, 'utf8')
    usedBytes += bytes
    filesRead++
    chunks.push(tail)
  }

  if (!chunks.length) return null
  const summary = aggregateHistoryJsonl(chunks.join('\n'), { nowMs, windowSec, maxPoints, maxLineBytes })
  return { ...summary, filesRead, bytesRead: usedBytes }
}
