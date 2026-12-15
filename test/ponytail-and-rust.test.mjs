import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fmtBytes,
  fmtCompactNum,
  fmtMb,
  fmtRunway,
  formatStripPayload,
  isValidEndpoint,
  mergeCliFallback,
  parseSessions,
  parseUsage,
  stripAnsi,
} from '../lib/format.js'
import {
  aggregateHistoryJsonl,
  aggregateHistoryJsonlJs,
  computeBurnWindow,
  computeBurnWindowJs,
  loadColabHistorySummary,
  neumaierSum,
  readBoundedTail,
} from '../lib/history.js'
import { createTelemetryController, parseProbeJson } from '../lib/index.js'
import { isNativeActive, resetNativeCache } from '../lib/native.js'

test('Ponytail: ANSI CSI/OSC/CR stripping, comma numbers, negative clamps, endpoint validation', () => {
  const dirty = '\x1b[32mCurrent balance:\x1b[0m \x1b]0;colab\x0712,349.55 compute units\r\nUsage rate: 1,234.50/hr\r\nActive assignments: 12\r\n'
  assert.equal(stripAnsi(dirty), 'Current balance: 12,349.55 compute units\nUsage rate: 1,234.50/hr\nActive assignments: 12\n')

  const u = parseUsage(dirty)
  assert.equal(u.balance, 12349.55)
  assert.equal(u.rate, 1234.5)
  assert.equal(u.assignments, 12)

  assert.equal(fmtBytes(-10), '—')
  assert.equal(fmtMb(-5), '—')
  assert.equal(fmtCompactNum(-0, 2), '0.00')
  assert.equal(fmtRunway(-5, 4.0, true, true), 'Depleted')
  assert.equal(fmtRunway(0, 4.0, false, true), '已耗尽')

  // Huge balances keep session count inside 24 chars
  const huge = formatStripPayload({ ok: true, balance: 250000, rate: 12.5, assignments: 4 }, true)
  assert.ok(huge.text.length <= 24, huge.text)
  assert.match(huge.text, /4$/)

  // CLI flag injection blocked by endpoint validator
  assert.equal(isValidEndpoint('gpu-l4-s-ass1b0-3jsimww4ssaed'), true)
  assert.equal(isValidEndpoint('--all'), false)
  assert.equal(isValidEndpoint('-s'), false)
  assert.equal(isValidEndpoint('abc; rm -rf /'), false)
  assert.equal(isValidEndpoint(''), false)

  // Case-insensitive BUSY parsing
  const rows = parseSessions('[local] gpu-t4-s-ass1a0-abc | Hardware: T4 | Shape: Standard | Variant: GPU | Status: busy (run.py)\r\n')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].state, 'BUSY')
  assert.equal(rows[0].running, 'busy (run.py)')
})

test('Ponytail: parseProbeJson tolerates leading CLI notices and rejects empty output', () => {
  assert.throws(() => parseProbeJson(''), /Empty probe output/)
  const parsed = parseProbeJson('[colab] Update available\nWarning: foo\n{"ok":true,"balance":42.5}\n')
  assert.deepEqual(parsed, { ok: true, balance: 42.5 })
})

test('Ponytail: monotonic snapGeneration prevents stale overwrite & dedups concurrent deep probes', async () => {
  let resolveSlow
  let callCount = 0
  let deepCalls = 0
  const ctrl = createTelemetryController({
    probeRunner: (args) => {
      if (args[0] === 'snapshot') {
        callCount++
        if (callCount === 1) {
          return new Promise((r) => {
            resolveSlow = () => r({ ok: true, source: 'colab-api', balance: 100, rate: 1, assignments: 1, sessions: [{ endpoint: 'gpu-t4-s-ass1a0-old', hardware: 'T4' }] })
          })
        }
        return Promise.resolve({ ok: true, source: 'colab-api', balance: 999, rate: 2, assignments: 1, sessions: [{ endpoint: 'gpu-l4-s-ass1a0-new', hardware: 'L4' }] })
      }
      if (args[0] === 'inspect') {
        deepCalls++
        return new Promise((r) => setTimeout(() => r({ ok: true, probes: { [args[1]]: { hardware: 'L4', deep: { sshOk: true } } } }), 15))
      }
      throw new Error('unexpected')
    },
    historyLoader: () => null,
  })

  const slowPromise = ctrl.fetchSnapshot()
  const fastPromise = ctrl.fetchSnapshot({ force: true })
  const fastSnap = await fastPromise
  assert.equal(fastSnap.balance, 999)

  // Now resolve the older slower fetch — it MUST NOT overwrite 999 with 100!
  resolveSlow()
  await slowPromise
  assert.equal(ctrl.lastSnap.balance, 999)

  // Concurrent non-forced deep inspects coalesce to 1 probe call
  const [p1, p2] = await Promise.all([
    ctrl.runDeepInspect('gpu-l4-s-ass1a0-new'),
    ctrl.runDeepInspect('gpu-l4-s-ass1a0-new'),
  ])
  assert.equal(deepCalls, 1)
  assert.equal(p1['gpu-l4-s-ass1a0-new'].deep.sshOk, true)
  assert.equal(p2['gpu-l4-s-ass1a0-new'].deep.sshOk, true)

  // Invalid endpoint rejected before spawning subprocess
  await assert.rejects(() => ctrl.runDeepInspect('--all-bad-flag'), /Invalid Colab endpoint/)
})

test('Ponytail: readBoundedTail bounds multi-MB logs and discards truncated leading line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'colab-hist-'))
  try {
    const file = join(dir, 'huge.jsonl')
    const lines = []
    for (let i = 0; i < 200; i++) {
      lines.push(JSON.stringify({ ts: `2026-12-15T10:${String(i % 60).padStart(2, '0')}:00Z`, event_type: 'execution', rate: 2.5, balance: 2500 - i, code: 'x'.repeat(300) }))
    }
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')

    // Read only last 2048 bytes — first partial line must be discarded so every returned line parses cleanly!
    const tail = readBoundedTail(file, 2048)
    assert.ok(tail.length > 0 && tail.length <= 2048)
    for (const ln of tail.trim().split('\n')) {
      assert.doesNotThrow(() => JSON.parse(ln))
    }

    const summary = loadColabHistorySummary({ historyDir: dir, nowMs: Date.parse('2026-12-15T12:00:00Z'), windowSec: 86400, maxFileBytes: 4096 })
    assert.ok(summary)
    assert.equal(summary.filesRead, 1)
    assert.ok(summary.bytesRead <= 4096)
    assert.equal(summary.malformedLines, 0)
    assert.ok(summary.executions > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Rust vs JS exact parity: JSONL history aggregation, burn window stats, and CLI batch parsing', () => {
  const payload = [
    JSON.stringify({ timestamp: '2026-12-15T10:00:00Z', event_type: 'session_created', accelerator: 'L4', assignments: 1 }),
    JSON.stringify({ timestamp: '2026-12-15T10:15:00Z', event_type: 'execution', code: 'print("rate": 999)', outputs: [{ text: 'a'.repeat(2048) }] }),
    JSON.stringify({ ts: '2026-12-15T10:30:00Z', balance: 2500.0, rate: 2.0, assignments: 2 }),
    JSON.stringify({ ts: '2026-12-15T11:30:00Z', balance: 2497.0, rate: 4.0, assignments: 3 }),
    'malformed line {{{',
    JSON.stringify({ timestamp: '2026-12-15T11:45:00Z', event_type: 'session_terminated', accelerator: 'NONE' }),
  ].join('\n')

  const nowMs = Date.parse('2026-12-15T12:00:00Z')
  const jsRes = aggregateHistoryJsonlJs(payload, { nowMs, windowSec: 7200, maxPoints: 30 })
  const activeRes = aggregateHistoryJsonl(payload, { nowMs, windowSec: 7200, maxPoints: 30 })

  assert.equal(activeRes.totalLines, jsRes.totalLines)
  assert.equal(activeRes.validEvents, jsRes.validEvents)
  assert.equal(activeRes.malformedLines, jsRes.malformedLines)
  assert.equal(activeRes.sessionsCreated, jsRes.sessionsCreated)
  assert.equal(activeRes.executions, jsRes.executions)
  assert.equal(activeRes.sessionsTerminated, jsRes.sessionsTerminated)
  assert.equal(activeRes.peakAssignments, jsRes.peakAssignments)
  assert.equal(activeRes.hasBalance, jsRes.hasBalance)
  assert.ok(Math.abs(activeRes.latestBalance - jsRes.latestBalance) < 1e-9)
  assert.ok(Math.abs(activeRes.balanceDelta - jsRes.balanceDelta) < 1e-9)
  assert.ok(Math.abs(activeRes.burnStats.meanRate - jsRes.burnStats.meanRate) < 1e-9)
  assert.ok(Math.abs(activeRes.burnStats.totalCuBurned - jsRes.burnStats.totalCuBurned) < 1e-9)
  assert.deepEqual(activeRes.burnStats.trend, jsRes.burnStats.trend)
  assert.deepEqual(activeRes.hardwareCounts, jsRes.hardwareCounts)

  // Neumaier precision test
  const arr = [1.0, ...Array(10000).fill(1e-10), -1.0]
  assert.ok(Math.abs(neumaierSum(arr) - 1e-6) < 1e-15)

  // Burn window parity on unsorted + NaN inputs
  const ts = Float64Array.from([3_600_000, 0, Number.NaN, 7_200_000, 10_800_000])
  const rates = Float64Array.from([4.0, 2.0, 99.0, 6.0, 8.0])
  const bwJs = computeBurnWindowJs(ts, rates, 120, 0, 10)
  const bwActive = computeBurnWindow(ts, rates, { balance: 120, windowSec: 0, maxPoints: 10 })
  assert.equal(bwActive.sampleCount, bwJs.sampleCount)
  assert.ok(Math.abs(bwActive.meanRate - bwJs.meanRate) < 1e-9)
  assert.ok(Math.abs(bwActive.p50Rate - bwJs.p50Rate) < 1e-9)
  assert.ok(Math.abs(bwActive.p95Rate - bwJs.p95Rate) < 1e-9)
  assert.ok(Math.abs(bwActive.stddevRate - bwJs.stddevRate) < 1e-9)
  assert.ok(Math.abs(bwActive.totalCuBurned - bwJs.totalCuBurned) < 1e-9)
  assert.deepEqual(bwActive.trend, bwJs.trend)

  // CLI batch parity (Rust vs JS)
  const usage = '\x1b[36mCurrent balance: 2,349.09 compute units\x1b[0m\nUsage rate: 4.31/hr\nActive assignments: 2\n'
  const sessions = '[a1] gpu-l4-s-ass1b0-abc | Hardware: L4 | Shape: Standard | Variant: GPU\n[?] m-hm-ase1b0-xyz | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT\n'
  const status = '[a1] gpu-l4-s-ass1b0-abc | Hardware: Accelerator.L4 | Shape: Standard | Variant: AssignmentVariant.GPU | Status: BUSY (train.py)\n  Last Execution: /tmp/run.py | Cell: 2 at 2026-12-15 10:00:00\n'
  const merged = mergeCliFallback(usage, sessions, status)
  assert.equal(merged.ok, true)
  assert.equal(merged.balance, 2349.09)
  assert.equal(merged.sessions.length, 2)
  assert.equal(merged.sessions[0].state, 'BUSY')
  assert.deepEqual(merged.sessions[0].lastExecution, ['/tmp/run.py', '2', '2026-12-15 10:00:00'])
  assert.equal(merged.sessions[1].region, 'asia-east1')

  // Verify native mode flag behaves as expected
  if (process.env.COLAB_DASH_FORCE_JS === '1') {
    assert.equal(isNativeActive(), false)
  } else {
    resetNativeCache()
    assert.equal(typeof isNativeActive(), 'boolean')
  }
})
