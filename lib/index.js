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
  mergeCliFallback,
} from './format.js'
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

const SNAPSHOT_TTL_MS = 10_000
const DEEP_TTL_MS = 90_000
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
    try {
      const fd = openSync(binPath, 'r')
      const buf = Buffer.alloc(256)
      const n = readSync(fd, buf, 0, 256, 0)
      closeSync(fd)
      const firstLine = buf.subarray(0, n).toString('utf8').split(/\r?\n/, 1)[0] || ''
      if (firstLine.startsWith('#!')) {
        const parts = firstLine.slice(2).trim().split(/\s+/).filter(Boolean)
        if (parts.length > 0) {
          return { cmd: parts[0], prefixArgs: parts.slice(1) }
        }
      }
    } catch {
      // Fall through to default python3.
    }
  }
  return { cmd: 'python3', prefixArgs: [] }
}

async function runColab(args, { timeout = 20_000, signal } = {}) {
  const { stdout } = await execNoStdin(resolveColabBin(), args, {
    timeout,
    signal,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1', CLICOLOR: '0' },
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
  return JSON.parse(stdout)
}

export function apply(ctx) {
  // Shared plugin state across strip, panel, and actions (cleared on reload).
  let lastSnap = null
  let lastSnapAt = 0
  let inflightSnap = null
  let selectedEndpoint = null
  const deepCache = new Map() // endpoint -> { data, ts }
  const rateHistory = [] // up to 30 finite numbers for v2 metric.trend
  const panelListeners = new Set() // { emit, en }

  function recordRate(snap) {
    const r = snap?.rate
    if (typeof r === 'number' && Number.isFinite(r)) {
      rateHistory.push(Number(r.toFixed(2)))
      if (rateHistory.length > 30) rateHistory.splice(0, rateHistory.length - 30)
    }
  }

  function pruneCaches(snap) {
    const live = new Set((snap?.sessions || []).map((s) => s.endpoint))
    for (const ep of [...deepCache.keys()]) {
      if (!live.has(ep)) deepCache.delete(ep)
    }
    if (selectedEndpoint && !live.has(selectedEndpoint)) {
      selectedEndpoint = snap?.sessions?.[0]?.endpoint || null
    } else if (!selectedEndpoint && snap?.sessions?.length) {
      selectedEndpoint = snap.sessions[0].endpoint
    }
  }

  function getFreshDeepMap() {
    const map = new Map()
    for (const [ep, entry] of deepCache.entries()) {
      map.set(ep, entry.data)
    }
    return map
  }

  function isDeepFresh(ep) {
    const entry = deepCache.get(ep)
    return Boolean(entry && Date.now() - entry.ts < DEEP_TTL_MS)
  }

  function buildDataForLocale(en) {
    return buildPanelData(lastSnap, {
      en,
      selectedEndpoint,
      deepCache: getFreshDeepMap(),
      rateHistory,
    })
  }

  function broadcastPanels() {
    if (!lastSnap) return
    for (const listener of panelListeners) {
      try {
        listener.emit(buildDataForLocale(listener.en))
      } catch {
        // Ignore stale subscriber.
      }
    }
  }

  async function fetchSnapshot({ force = false, signal } = {}) {
    if (!force && lastSnap && Date.now() - lastSnapAt < SNAPSHOT_TTL_MS) {
      return lastSnap
    }
    if (!force && inflightSnap) {
      return inflightSnap
    }
    const work = (async () => {
      let snap
      try {
        snap = await runProbe(['snapshot'], { timeout: 25_000, signal })
      } catch {
        // Graceful fallback to plain CLI commands if probe.py cannot import colab_cli.
        const [usageOut, sessionsOut, statusOut] = await Promise.all([
          runColab(['usage'], { timeout: 15_000, signal }),
          runColab(['sessions'], { timeout: 15_000, signal }).catch(() => ''),
          runColab(['status'], { timeout: 15_000, signal }).catch(() => ''),
        ])
        snap = mergeCliFallback(usageOut, sessionsOut, statusOut)
      }
      lastSnap = snap
      lastSnapAt = Date.now()
      recordRate(snap)
      pruneCaches(snap)
      return snap
    })()

    if (!force) inflightSnap = work
    try {
      return await work
    } finally {
      if (inflightSnap === work) inflightSnap = null
    }
  }

  async function runDeepInspect(target, { signal, timeout = 24_000 } = {}) {
    const res = await runProbe(['inspect', target], { timeout, signal })
    if (!res?.ok) {
      throw new Error(res?.error || 'Inspect failed')
    }
    const now = Date.now()
    const probes = res.probes || {}
    for (const [ep, rec] of Object.entries(probes)) {
      if (rec?.deep) deepCache.set(ep, { data: rec.deep, ts: now })
      // Merge fresher HTTP session details into lastSnap if present.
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
      lastSnap.updated = res.updated || new Date().toISOString()
    }
    return probes
  }

  function currentSession() {
    const sessions = lastSnap?.sessions || []
    return sessions.find((s) => s.endpoint === selectedEndpoint) || sessions[0] || null
  }

  ctx.inject(['dshGo'], (ctx) => {
    // ---------------------------------------------------------------- strip
    // One line above the composer: balance · burn rate · active count.
    ctx.dshGo.strip('cu', (_scope, emit, caps) => {
      const en = String(caps?.locale || '').startsWith('en')
      let alive = true
      const tick = async () => {
        try {
          const snap = await fetchSnapshot()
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

    // ---------------------------------------------------------------- panel
    ctx.dshGo.panel('dash', {
      view: buildDashView,

      data: (_scope, emit, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        const listener = { emit, en }
        panelListeners.add(listener)
        let alive = true

        const push = async (force = false) => {
          try {
            const snap = await fetchSnapshot({ force })
            if (!alive) return
            emit(buildDataForLocale(en))

            // Non-blocking auto-enrich for the selected VM if not freshly probed.
            const active = currentSession()
            if (active && snap?.source === 'colab-api' && !isDeepFresh(active.endpoint)) {
              runDeepInspect(active.endpoint, { timeout: 24_000 })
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
        // Tap any session row → switch Inspector + load deep telemetry (NEVER stops!).
        inspect: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const ep = event?.value?.endpoint
          if (!ep) return { toast: en ? 'Unknown session' : '未知实例' }
          selectedEndpoint = ep

          if (isDeepFresh(ep) || lastSnap?.source !== 'colab-api') {
            return { patch: buildDataForLocale(en) }
          }

          return {
            pending: { label: en ? 'Probing VM…' : '正在探测实例…', timeoutMs: 28_000 },
            result: async (signal) => {
              try {
                const probes = await runDeepInspect(ep, { signal, timeout: 25_000 })
                const rec = probes[ep]
                const patch = buildDataForLocale(en)
                broadcastPanels()
                const note = rec?.deep?.sshOk
                  ? en ? `Loaded ${rec.hardware} telemetry` : `已加载 ${rec.hardware} 遥测`
                  : en ? 'Loaded HTTP details' : '已加载基础遥测'
                return { patch, toast: note }
              } catch (err) {
                return {
                  patch: buildDataForLocale(en),
                  toast: `${en ? 'Probe failed' : '探测失败'}：${String(err?.message || err).slice(0, 28)}`,
                }
              }
            },
          }
        },

        // Force fresh SSH + HTTP telemetry for the currently selected session.
        deepprobe: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const active = currentSession()
          if (!active) return { toast: en ? 'No active session' : '没有活动实例' }
          return {
            pending: { label: en ? 'Probing VM…' : '深度探测中…', timeoutMs: 28_000 },
            result: async (signal) => {
              try {
                const probes = await runDeepInspect(active.endpoint, { signal, timeout: 25_000 })
                const rec = probes[active.endpoint]
                const patch = buildDataForLocale(en)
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
                  patch: buildDataForLocale(en),
                  toast: `${en ? 'Probe failed' : '探测失败'}：${String(err?.message || err).slice(0, 28)}`,
                }
              }
            },
          }
        },

        // Deep-probe every active runtime concurrently.
        probeall: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!lastSnap?.sessions?.length) return { toast: en ? 'No active sessions' : '没有活动实例' }
          return {
            pending: { label: en ? 'Probing all…' : '正在探测全部…', timeoutMs: 45_000 },
            result: async (signal) => {
              try {
                const probes = await runDeepInspect('--all', { signal, timeout: 42_000 })
                const okCount = Object.values(probes).filter((r) => r?.deep?.sshOk).length
                const total = Object.keys(probes).length
                const patch = buildDataForLocale(en)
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

        // Force fresh account + HTTP telemetry refresh.
        refresh: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          return {
            pending: { label: en ? 'Refreshing…' : '正在刷新…', timeoutMs: 25_000 },
            result: async (signal) => {
              try {
                const snap = await fetchSnapshot({ force: true, signal })
                const active = currentSession()
                if (active && snap?.source === 'colab-api') {
                  await runDeepInspect(active.endpoint, { signal, timeout: 18_000 }).catch(() => {})
                }
                const patch = buildDataForLocale(en)
                broadcastPanels()
                return { patch, toast: en ? 'Refreshed' : '已刷新' }
              } catch (err) {
                return { toast: `${en ? 'Refresh failed' : '刷新失败'}：${String(err?.message || err).slice(0, 28)}` }
              }
            },
          }
        },

        // Open selected runtime directly in Google Colab (App confirms domain).
        opencolab: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const active = currentSession()
          if (!active?.connectUrl) return { toast: en ? 'No session selected' : '未选中实例' }
          return { link: active.connectUrl }
        },

        // Copy selected session's telemetry summary.
        copyinfo: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const active = currentSession()
          if (!active) return { toast: en ? 'No session selected' : '未选中实例' }
          const deep = deepCache.get(active.endpoint)?.data || null
          return {
            copy: buildSessionReport(active, deep, en),
            toast: en ? 'Copied session details' : '已复制实例详情',
          }
        },

        // Open Colab compute-unit management page.
        managecu: () => ({ link: 'https://colab.research.google.com/signup' }),

        // Copy full quota + active sessions report.
        copyreport: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!lastSnap) return { toast: en ? 'No data yet' : '暂无数据' }
          return {
            copy: buildQuotaReport(lastSnap, en),
            toast: en ? 'Copied quota report' : '已复制额度报告',
          }
        },

        // Confirmed stop for the currently selected session (by endpoint — works for orphans too).
        stopone: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!event?.value?.confirmed) return { toast: en ? 'Kept running' : '已保留实例' }
          const active = currentSession()
          if (!active?.endpoint) return { toast: en ? 'No session selected' : '未选中实例' }
          const ep = active.endpoint
          return {
            pending: { label: en ? 'Stopping VM…' : '正在停止…', timeoutMs: 25_000 },
            result: async (signal) => {
              try {
                await runColab(['stop', '-s', ep], { timeout: 18_000, signal })
                deepCache.delete(ep)
                await fetchSnapshot({ force: true, signal })
                const patch = buildDataForLocale(en)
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

        // Confirmed stop for every active assignment on the account (local + remote/VPS).
        stopall: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!event?.value?.confirmed) return { toast: en ? 'Kept running' : '已保留会话' }
          return {
            pending: { label: en ? 'Stopping all…' : '正在停止全部…', timeoutMs: 60_000 },
            result: async (signal) => {
              try {
                const snap = await fetchSnapshot({ force: true, signal })
                const endpoints = (snap.sessions || []).map((r) => r.endpoint).slice(0, 8)
                for (const ep of endpoints) {
                  if (signal?.aborted) break
                  try {
                    await runColab(['stop', '-s', ep], { timeout: 15_000, signal })
                  } catch {
                    // Already released.
                  }
                }
                deepCache.clear()
                await fetchSnapshot({ force: true, signal })
                const patch = buildDataForLocale(en)
                broadcastPanels()
                return {
                  toast: en ? `Stopped ${endpoints.length} session(s)` : `已停止 ${endpoints.length} 个会话`,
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
