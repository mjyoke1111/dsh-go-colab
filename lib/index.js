// dsh-go-colab — Google Colab telemetry & session dashboard for dsh-go.
//
// Runs inside the DSH engine (Node >= 20). The dsh-go app draws the v2 (or v1
// fallback) JSON view from lib/view.js and invokes the handlers below.
// Read-only by default; stopping a session always requires an explicit confirm.
import { execFile } from 'node:child_process'
import { existsSync, openSync, readSync, closeSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildPanelData,
  buildQuotaReport,
  buildSessionReport,
  formatStripPayload,
  isValidEndpoint,
  mergeCliFallback,
} from './format.js'
import { loadColabHistorySummary } from './history.js'
import { buildDashView } from './view.js'

export const name = 'dsh-go-colab'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROBE_PY = join(__dirname, 'probe.py')

/** Non-interactive execFile that immediately closes stdin so OAuth prompts never hang. */
function execNoStdin(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout
        err.stderr = stderr
        reject(err)
      } else {
        resolve({ stdout, stderr })
      }
    })
    child.stdin?.end()
  })
}

/** Parse JSON from probe.py stdout, tolerating leading warning/notice lines. */
export function parseProbeJson(stdout) {
  const raw = String(stdout || '').trim()
  if (!raw) throw new Error('Empty probe output')
  try {
    return JSON.parse(raw)
  } catch {
    const lines = raw.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          return JSON.parse(line)
        } catch {
          // Keep scanning upward.
        }
      }
    }
    throw new Error('Malformed probe JSON output')
  }
}

const SNAPSHOT_TTL_MS = 10_000
const DEEP_TTL_MS = 90_000
const DEEP_STALE_EVICT_MS = DEEP_TTL_MS * 3
const DEEP_CACHE_MAX = 64
const HISTORY_TTL_MS = 60_000
const POLL_INTERVAL_MS = 60_000

/** Resolve the `colab` CLI executable path. */
export function resolveColabBin() {
  const candidates = [
    process.env.COLAB_BIN,
    '/usr/local/bin/colab',
    process.env.HOME ? join(process.env.HOME, '.local/bin/colab') : null,
    '/opt/homebrew/bin/colab',
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  const pathEnv = process.env.PATH || ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const full = join(dir, 'colab')
    if (existsSync(full)) return full
  }
  return 'colab'
}

/** Detect the Python interpreter from `colab`'s shebang so `colab_cli` imports match. */
export function resolveColabPython(binPath = resolveColabBin()) {
  if (process.env.COLAB_PYTHON && existsSync(process.env.COLAB_PYTHON)) {
    return { cmd: process.env.COLAB_PYTHON, prefixArgs: [] }
  }
  if (binPath && existsSync(binPath)) {
    let fd
    try {
      fd = openSync(binPath, 'r')
      const buf = Buffer.alloc(256)
      const n = readSync(fd, buf, 0, 256, 0)
      const firstLine = buf.subarray(0, n).toString('utf8').split(/\r?\n/, 1)[0] || ''
      if (firstLine.startsWith('#!')) {
        const parts = firstLine.slice(2).trim().split(/\s+/).filter(Boolean)
        if (parts.length > 0) {
          return { cmd: parts[0], prefixArgs: parts.slice(1) }
        }
      }
    } catch {
      // Fall through to default python3.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close error.
        }
      }
    }
  }
  return { cmd: 'python3', prefixArgs: [] }
}

async function runColab(args, { timeout = 20_000, signal, account } = {}) {
  const env = { ...process.env, NO_COLOR: '1', CLICOLOR: '0' }
  if (account) env.COLAB_ACCOUNT = String(account)
  const { stdout } = await execNoStdin(resolveColabBin(), args, {
    timeout,
    signal,
    maxBuffer: 2 * 1024 * 1024,
    env,
  })
  return stdout
}

async function runProbe(args, { timeout = 25_000, signal } = {}) {
  const py = resolveColabPython()
  const { stdout } = await execNoStdin(py.cmd, [...py.prefixArgs, PROBE_PY, ...args], {
    timeout,
    signal,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1', CLICOLOR: '0' },
  })
  return parseProbeJson(stdout)
}

/**
 * Create a race-safe snapshot & deep-probe controller (exported for deterministic unit tests).
 */
export function createTelemetryController({
  probeRunner = runProbe,
  colabRunner = runColab,
  historyLoader = loadColabHistorySummary,
  nowFn = () => Date.now(),
  snapshotTtlMs = SNAPSHOT_TTL_MS,
  deepTtlMs = DEEP_TTL_MS,
} = {}) {
  let lastSnap = null
  let lastSnapAt = 0
  let snapGeneration = 0
  let inflightSnap = null
  let selectedEndpoint = null
  let cachedHistory = null
  let cachedHistoryAt = 0
  const deepCache = new Map() // endpoint -> { data, ts }
  const inflightDeep = new Map() // target -> Promise<probes>
  const rateHistory = [] // up to 30 finite numbers for v2 metric.trend

  function recordRate(snap) {
    const r = snap?.rate
    if (typeof r === 'number' && Number.isFinite(r)) {
      rateHistory.push(Number(r.toFixed(2)))
      if (rateHistory.length > 30) rateHistory.splice(0, rateHistory.length - 30)
    }
  }

  function setDeepEntry(ep, data, ts) {
    if (deepCache.has(ep)) deepCache.delete(ep)
    deepCache.set(ep, { data, ts })
    while (deepCache.size > DEEP_CACHE_MAX) {
      const oldest = deepCache.keys().next().value
      deepCache.delete(oldest)
    }
  }

  function pruneCaches(snap) {
    const live = new Set((snap?.sessions || []).map((s) => s.endpoint))
    const now = nowFn()
    for (const [ep, entry] of [...deepCache.entries()]) {
      if (!live.has(ep) || now - entry.ts > DEEP_STALE_EVICT_MS) {
        deepCache.delete(ep)
      }
    }
    if (selectedEndpoint && !live.has(selectedEndpoint)) {
      selectedEndpoint = snap?.sessions?.[0]?.endpoint || null
    } else if (!selectedEndpoint && snap?.sessions?.length) {
      selectedEndpoint = snap.sessions[0].endpoint
    }
  }

  function getFreshDeepMap() {
    const now = nowFn()
    const map = new Map()
    for (const [ep, entry] of deepCache.entries()) {
      if (now - entry.ts <= DEEP_STALE_EVICT_MS) {
        map.set(ep, entry.data)
      }
    }
    return map
  }

  function isDeepFresh(ep) {
    const entry = deepCache.get(ep)
    return Boolean(entry && nowFn() - entry.ts < deepTtlMs)
  }

  function getHistorySummary() {
    const now = nowFn()
    if (cachedHistoryAt > 0 && now - cachedHistoryAt < HISTORY_TTL_MS) {
      return cachedHistory
    }
    cachedHistoryAt = now
    try {
      cachedHistory = historyLoader({ nowMs: now })
    } catch {
      cachedHistory = null
    }
    return cachedHistory
  }

  async function fetchSnapshot({ force = false, signal } = {}) {
    const now = nowFn()
    if (!force && lastSnap && now - lastSnapAt < snapshotTtlMs) {
      return lastSnap
    }
    if (!force && inflightSnap) {
      return inflightSnap
    }
    const gen = ++snapGeneration
    const work = (async () => {
      let snap
      try {
        snap = await probeRunner(['snapshot'], { timeout: 25_000, signal })
      } catch {
        const [usageOut, sessionsOut, statusOut] = await Promise.all([
          colabRunner(['usage'], { timeout: 15_000, signal }),
          colabRunner(['sessions'], { timeout: 15_000, signal }).catch(() => ''),
          colabRunner(['status'], { timeout: 15_000, signal }).catch(() => ''),
        ])
        snap = mergeCliFallback(usageOut, sessionsOut, statusOut)
      }
      // Monotonic generation guard: never let a slower older fetch overwrite a newer force-refresh.
      if (gen >= snapGeneration) {
        lastSnap = snap
        lastSnapAt = nowFn()
        recordRate(snap)
        pruneCaches(snap)
        return snap
      }
      return lastSnap || snap
    })()

    if (!force) inflightSnap = work
    try {
      return await work
    } finally {
      if (inflightSnap === work) inflightSnap = null
    }
  }

  async function runDeepInspect(target, { signal, timeout = 24_000, force = false } = {}) {
    if (target !== '--all' && !isValidEndpoint(target)) {
      throw new Error(`Invalid Colab endpoint: ${String(target).slice(0, 32)}`)
    }
    if (!force && inflightDeep.has(target)) {
      return inflightDeep.get(target)
    }
    const work = (async () => {
      const res = await probeRunner(['inspect', target], { timeout, signal })
      if (!res?.ok) {
        throw new Error(res?.error || 'Inspect failed')
      }
      const now = nowFn()
      const probes = res.probes || {}
      for (const [ep, rec] of Object.entries(probes)) {
        if (rec?.deep) setDeepEntry(ep, rec.deep, now)
        if (lastSnap?.sessions) {
          const idx = lastSnap.sessions.findIndex((s) => s.endpoint === ep)
          if (idx >= 0) {
            const { deep: _ignored, ...sessionMeta } = rec
            lastSnap.sessions[idx] = { ...lastSnap.sessions[idx], ...sessionMeta }
          }
        }
      }
      if (lastSnap && res.balance != null) {
        lastSnap.balance = res.balance
        lastSnap.rate = res.rate
        lastSnap.assignments = res.assignments
        if (Array.isArray(res.accounts) && res.accounts.length > 0) {
          lastSnap.accounts = res.accounts
        }
        lastSnap.updated = res.updated || new Date().toISOString()
      }
      return probes
    })()

    inflightDeep.set(target, work)
    try {
      return await work
    } finally {
      if (inflightDeep.get(target) === work) inflightDeep.delete(target)
    }
  }

  function currentSession() {
    const sessions = lastSnap?.sessions || []
    return sessions.find((s) => s.endpoint === selectedEndpoint) || sessions[0] || null
  }

  function buildDataForLocale(en) {
    return buildPanelData(lastSnap, {
      en,
      selectedEndpoint,
      deepCache: getFreshDeepMap(),
      rateHistory,
      historySummary: getHistorySummary(),
    })
  }

  return {
    get lastSnap() { return lastSnap },
    get selectedEndpoint() { return selectedEndpoint },
    set selectedEndpoint(v) { selectedEndpoint = v },
    deepCache,
    rateHistory,
    isDeepFresh,
    getFreshDeepMap,
    fetchSnapshot,
    runDeepInspect,
    currentSession,
    buildDataForLocale,
  }
}

export function apply(ctx) {
  const ctrl = createTelemetryController()
  const panelListeners = new Set() // { emit, en }

  function broadcastPanels() {
    if (!ctrl.lastSnap) return
    for (const listener of panelListeners) {
      try {
        listener.emit(ctrl.buildDataForLocale(listener.en))
      } catch {
        // Ignore stale subscriber.
      }
    }
  }

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.strip('cu', (_scope, emit, caps) => {
      const en = String(caps?.locale || '').startsWith('en')
      let alive = true
      const tick = async () => {
        try {
          const snap = await ctrl.fetchSnapshot()
          if (!alive) return
          emit(formatStripPayload(snap, en))
        } catch {
          if (alive) emit({ text: en ? 'Colab CLI missing' : 'colab CLI 未安装' })
        }
      }
      tick()
      const timer = setInterval(tick, POLL_INTERVAL_MS)
      return () => {
        alive = false
        clearInterval(timer)
      }
    })

    ctx.dshGo.panel('dash', {
      view: buildDashView,

      data: (_scope, emit, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        const listener = { emit, en }
        panelListeners.add(listener)
        let alive = true

        const push = async (force = false) => {
          try {
            const snap = await ctrl.fetchSnapshot({ force })
            if (!alive) return
            emit(ctrl.buildDataForLocale(en))

            const active = ctrl.currentSession()
            if (active && snap?.source === 'colab-api' && !ctrl.isDeepFresh(active.endpoint)) {
              ctrl.runDeepInspect(active.endpoint, { timeout: 24_000 })
                .then(() => {
                  if (alive) broadcastPanels()
                })
                .catch(() => {
                  // Keep instant HTTP telemetry if SSH is unavailable.
                })
            }
          } catch (err) {
            if (!alive) return
            const msg =
              err?.code === 'ENOENT'
                ? en ? 'colab CLI not found' : '找不到 colab CLI'
                : String(err?.message || err).slice(0, 100)
            emit({
              balanceText: '—',
              balanceTone: 'warn',
              runwayShort: '—',
              rateText: '—',
              rateTone: 'info',
              dailyBurnShort: '—',
              rateTrend: null,
              assignText: '—',
              assignTone: 'info',
              hwSummary: '—',
              idleWarnText: msg,
              idleWarnTone: 'warn',
              accountItems: [],
              sessionItems: [],
              selHeader: en ? 'Unable to load Colab data' : '无法读取 Colab 数据',
              selSubline: msg,
              selDetails: [],
              selProcRows: [],
              selFiles: [],
              quotaItems: [],
              rateTableRows: [],
              updatedText: msg,
            })
          }
        }

        push(false)
        const timer = setInterval(() => push(true), POLL_INTERVAL_MS)
        return () => {
          alive = false
          clearInterval(timer)
          panelListeners.delete(listener)
        }
      },

      actions: {
        inspect: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const ep = event?.value?.endpoint
          if (!ep || !isValidEndpoint(ep)) return { toast: en ? 'Unknown session' : '未知实例' }
          ctrl.selectedEndpoint = ep

          if (ctrl.isDeepFresh(ep) || ctrl.lastSnap?.source !== 'colab-api') {
            return { patch: ctrl.buildDataForLocale(en) }
          }

          return {
            pending: { label: en ? 'Probing VM…' : '正在探测实例…', timeoutMs: 28_000 },
            result: async (signal) => {
              try {
                const probes = await ctrl.runDeepInspect(ep, { signal, timeout: 25_000 })
                const rec = probes[ep]
                const patch = ctrl.buildDataForLocale(en)
                broadcastPanels()
                const note = rec?.deep?.sshOk
                  ? en ? `Loaded ${rec.hardware} telemetry` : `已加载 ${rec.hardware} 遥测`
                  : en ? 'Loaded HTTP details' : '已加载基础遥测'
                return { patch, toast: note }
              } catch (err) {
                return {
                  patch: ctrl.buildDataForLocale(en),
                  toast: `${en ? 'Probe failed' : '探测失败'}：${String(err?.message || err).slice(0, 28)}`,
                }
              }
            },
          }
        },

        deepprobe: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const active = ctrl.currentSession()
          if (!active) return { toast: en ? 'No active session' : '没有活动实例' }
          return {
            pending: { label: en ? 'Probing VM…' : '深度探测中…', timeoutMs: 28_000 },
            result: async (signal) => {
              try {
                const probes = await ctrl.runDeepInspect(active.endpoint, { signal, timeout: 25_000, force: true })
                const rec = probes[active.endpoint]
                const patch = ctrl.buildDataForLocale(en)
                broadcastPanels()
                if (rec?.deep?.sshOk) {
                  return { patch, toast: en ? 'Live telemetry updated' : '已更新实时遥测' }
                }
                return {
                  patch,
                  toast: String(rec?.deep?.sshNote || (en ? 'SSH unavailable' : 'SSH 不可用')).slice(0, 40),
                }
              } catch (err) {
                return {
                  patch: ctrl.buildDataForLocale(en),
                  toast: `${en ? 'Probe failed' : '探测失败'}：${String(err?.message || err).slice(0, 28)}`,
                }
              }
            },
          }
        },

        probeall: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!ctrl.lastSnap?.sessions?.length) return { toast: en ? 'No active sessions' : '没有活动实例' }
          return {
            pending: { label: en ? 'Probing all…' : '正在探测全部…', timeoutMs: 45_000 },
            result: async (signal) => {
              try {
                const probes = await ctrl.runDeepInspect('--all', { signal, timeout: 42_000, force: true })
                const okCount = Object.values(probes).filter((r) => r?.deep?.sshOk).length
                const total = Object.keys(probes).length
                const patch = ctrl.buildDataForLocale(en)
                broadcastPanels()
                return {
                  patch,
                  toast: en
                    ? `Probed ${okCount}/${total} runtime(s)`
                    : `已探测 ${okCount}/${total} 个实例`,
                }
              } catch (err) {
                return { toast: `${en ? 'Probe failed' : '探测失败'}：${String(err?.message || err).slice(0, 28)}` }
              }
            },
          }
        },

        refresh: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          return {
            pending: { label: en ? 'Refreshing…' : '正在刷新…', timeoutMs: 25_000 },
            result: async (signal) => {
              try {
                const snap = await ctrl.fetchSnapshot({ force: true, signal })
                const active = ctrl.currentSession()
                if (active && snap?.source === 'colab-api') {
                  await ctrl.runDeepInspect(active.endpoint, { signal, timeout: 18_000, force: true }).catch(() => {})
                }
                const patch = ctrl.buildDataForLocale(en)
                broadcastPanels()
                return { patch, toast: en ? 'Refreshed' : '已刷新' }
              } catch (err) {
                return { toast: `${en ? 'Refresh failed' : '刷新失败'}：${String(err?.message || err).slice(0, 28)}` }
              }
            },
          }
        },

        opencolab: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const active = ctrl.currentSession()
          if (!active?.connectUrl) return { toast: en ? 'No session selected' : '未选中实例' }
          return { link: active.connectUrl }
        },

        copyinfo: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const active = ctrl.currentSession()
          if (!active) return { toast: en ? 'No session selected' : '未选中实例' }
          const deep = ctrl.deepCache.get(active.endpoint)?.data || null
          return {
            copy: buildSessionReport(active, deep, en),
            toast: en ? 'Copied session details' : '已复制实例详情',
          }
        },

        managecu: () => ({ link: 'https://colab.research.google.com/signup' }),

        copyreport: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!ctrl.lastSnap) return { toast: en ? 'No data yet' : '暂无数据' }
          return {
            copy: buildQuotaReport(ctrl.lastSnap, en),
            toast: en ? 'Copied quota report' : '已复制额度报告',
          }
        },

        stopone: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!event?.value?.confirmed) return { toast: en ? 'Kept running' : '已保留实例' }
          const active = ctrl.currentSession()
          if (!active?.endpoint || !isValidEndpoint(active.endpoint)) {
            return { toast: en ? 'No session selected' : '未选中实例' }
          }
          const ep = active.endpoint
          const acct = active.account || undefined
          return {
            pending: { label: en ? 'Stopping VM…' : '正在停止…', timeoutMs: 25_000 },
            result: async (signal) => {
              try {
                await runColab(['stop', '-s', ep], { timeout: 18_000, signal, account: acct })
                ctrl.deepCache.delete(ep)
                await ctrl.fetchSnapshot({ force: true, signal })
                const patch = ctrl.buildDataForLocale(en)
                broadcastPanels()
                return {
                  toast: en ? `Stopped ${active.hardware}` : `已停止 ${active.hardware}`,
                  patch,
                }
              } catch (err) {
                return {
                  toast: `${en ? 'Stop failed' : '停止失败'}：${String(err?.message || err).slice(0, 28)}`,
                }
              }
            },
          }
        },

        stopall: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!event?.value?.confirmed) return { toast: en ? 'Kept running' : '已保留会话' }
          return {
            pending: { label: en ? 'Stopping all…' : '正在停止全部…', timeoutMs: 60_000 },
            result: async (signal) => {
              try {
                const snap = await ctrl.fetchSnapshot({ force: true, signal })
                const validRows = (snap.sessions || []).filter((r) => isValidEndpoint(r.endpoint)).slice(0, 16)
                let stopped = 0
                let failed = 0
                for (const row of validRows) {
                  if (signal?.aborted) break
                  try {
                    await runColab(['stop', '-s', row.endpoint], { timeout: 15_000, signal, account: row.account || undefined })
                    stopped++
                  } catch {
                    failed++
                  }
                }
                ctrl.deepCache.clear()
                await ctrl.fetchSnapshot({ force: true, signal })
                const patch = ctrl.buildDataForLocale(en)
                broadcastPanels()
                const suffix = failed > 0 ? (en ? ` (${failed} failed)` : `（${failed} 失败）`) : ''
                return {
                  toast: en
                    ? `Stopped ${stopped}/${validRows.length} session(s)${suffix}`
                    : `已停止 ${stopped}/${validRows.length} 个会话${suffix}`,
                  patch,
                }
              } catch (err) {
                return {
                  toast: `${en ? 'Stop failed' : '停止失败'}：${String(err?.message || err).slice(0, 28)}`,
                }
              }
            },
          }
        },
      },
    })
  })
}
