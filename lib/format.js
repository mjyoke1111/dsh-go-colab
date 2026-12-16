// Pure parsing, formatting, and view-model helpers for dsh-go-colab.
// Zero third-party npm dependencies; optionally accelerates CLI batch parsing via Rust N-API.

import { getNativeAddon } from './native.js'

const BALANCE_RE = /Current balance:\s*(-?[\d,]+(?:\.\d+)?)/i
const RATE_RE = /Usage rate:\s*(-?[\d,]+(?:\.\d+)?)/i
const ASSIGN_RE = /Active assignments:\s*([\d,]+)/i
const SESSION_RE =
  /^\[([^\]]*)\]\s+(\S+)\s*\|\s*Hardware:\s*([^|]+?)\s*\|\s*Shape:\s*([^|]*?)\s*\|\s*Variant:\s*([^|]*?)(?:\s*\|\s*Status:\s*(.+?))?\s*$/
const LAST_EXEC_RE = /^\s*Last Execution:\s*(.+?)(?:\s*\|\s*Cell:\s*(.+?))?\s+at\s+(.+?)\s*$/
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|\r/g
export const ENDPOINT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/
export const DEFAULT_SLOTS_PER_ACCOUNT = 5

const REGION_PREFIXES = {
  ass1: 'asia-southeast1',
  ase1: 'asia-east1',
  ane1: 'asia-northeast1',
  as1: 'asia-south1',
  euw1: 'europe-west1',
  euw4: 'europe-west4',
  use1: 'us-east1',
  use4: 'us-east4',
  usc1: 'us-central1',
  usw1: 'us-west1',
  usw4: 'us-west4',
}

/** Typical Google Colab CU/hr reference rates (actual rates vary dynamically). */
export const TYPICAL_RATES = [
  { hw: 'T4', label: 'T4 · 16 GB', rate: 1.15 },
  { hw: 'L4', label: 'L4 · 24 GB', rate: 1.94 },
  { hw: 'A100', label: 'A100 · 40/80 GB', rate: 11.7 },
  { hw: 'G4', label: 'G4 · 96 GB', rate: 11.0 },
  { hw: 'H100', label: 'H100 · 80 GB', rate: 13.0 },
  { hw: 'V5E1', label: 'TPU v5e-1', rate: 3.2 },
  { hw: 'V6E1', label: 'TPU v6e-1', rate: 4.5 },
]

export function isValidEndpoint(ep) {
  return typeof ep === 'string' && ENDPOINT_RE.test(ep)
}

export const stripAnsi = (s) => {
  const str = String(s || '')
  if (!str) return ''
  const addon = getNativeAddon()
  if (addon && str.length >= 256) return addon.stripAnsiFast(str)
  return str.replace(ANSI_RE, '')
}

export const fmt = (n, digits = 1) =>
  n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : Number(n).toFixed(digits)

export function fmtCompactNum(n, digits = 1) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—'
  const num = Object.is(Number(n), -0) ? 0 : Number(n)
  return num.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function fmtDuration(sec, en = true) {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return '—'
  const s = Math.floor(sec)
  if (s < 60) return en ? `${s}s` : `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return en ? `${m}m` : `${m} 分钟`
  const h = Math.floor(m / 60)
  const remM = m % 60
  if (h < 24) return en ? (remM ? `${h}h ${remM}m` : `${h}h`) : remM ? `${h} 小时 ${remM} 分` : `${h} 小时`
  const d = Math.floor(h / 24)
  const remH = h % 24
  return en ? (remH ? `${d}d ${remH}h` : `${d}d`) : remH ? `${d} 天 ${remH} 小时` : `${d} 天`
}

export function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '—'
  const b = Number(bytes)
  if (b < 0) return '—'
  if (b < 1024) return `${b} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function fmtMb(mb) {
  if (mb === null || mb === undefined || !Number.isFinite(Number(mb))) return '—'
  const v = Number(mb)
  if (v < 0) return '—'
  if (v >= 1024) return `${(v / 1024).toFixed(1)} GB`
  return `${Math.round(v)} MB`
}

export function fmtClock(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const pad = (x) => String(x).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function fmtRunway(balance, rate, en = true, short = false) {
  if (balance === null || balance === undefined || !Number.isFinite(Number(balance))) return '—'
  const b = Number(balance)
  const r = Number(rate)
  if (!Number.isFinite(r) || r <= 0) return en ? (short ? 'Idle' : 'No active burn') : short ? '未消耗' : '当前无消耗'
  if (b <= 0) return en ? (short ? 'Depleted' : 'Balance depleted (0 h)') : short ? '已耗尽' : '余额已耗尽（0 小时）'
  const hours = b / r
  if (hours < 24) {
    return en
      ? short ? `~${hours.toFixed(1)}h left` : `~${hours.toFixed(1)} h left at current burn`
      : short ? `约剩 ${hours.toFixed(1)} 小时` : `按当前速率约剩 ${hours.toFixed(1)} 小时`
  }
  const days = hours / 24
  return en
    ? short ? `~${days.toFixed(1)}d left` : `~${Math.round(hours)} h (~${days.toFixed(1)} days)`
    : short ? `约剩 ${days.toFixed(1)} 天` : `约 ${Math.round(hours)} 小时（约 ${days.toFixed(1)} 天）`
}

export function decodeRegion(endpoint) {
  const m = String(endpoint || '').match(/-([a-z]{2,4}\d)[a-z]\d-/)
  return m && REGION_PREFIXES[m[1]] ? REGION_PREFIXES[m[1]] : ''
}

export function colabConnectUrl(endpoint) {
  const ep = String(endpoint || '').trim()
  const path = `/tun/m/${ep}`
  return `https://colab.research.google.com/notebooks/empty.ipynb?dbu=${encodeURIComponent(path)}#datalabBackendUrl=https://colab.research.google.com${path}`
}

export function normalizeHardware(hw) {
  const raw = String(hw || '').replace(/^Accelerator\./i, '').trim()
  if (!raw || raw.toUpperCase() === 'NONE') return 'CPU'
  return raw.toUpperCase()
}

export function normalizeVariant(variant) {
  const raw = String(variant || 'DEFAULT').replace(/^(Assignment)?Variant\./i, '').trim().toUpperCase()
  return raw || 'DEFAULT'
}

function parseLocaleFloat(raw) {
  if (raw == null) return null
  const num = Number(String(raw).replace(/,/g, ''))
  return Number.isFinite(num) ? num : null
}

export function parseUsage(out) {
  const text = stripAnsi(out)
  const num = (re) => {
    const m = text.match(re)
    return m ? parseLocaleFloat(m[1]) : null
  }
  return {
    balance: num(BALANCE_RE),
    rate: num(RATE_RE),
    assignments: num(ASSIGN_RE),
  }
}

export function parseSessions(out) {
  const rows = []
  for (const raw of stripAnsi(out).split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('[colab]')) continue
    const m = line.match(SESSION_RE)
    if (!m) continue
    const endpoint = m[2].trim()
    const name = m[1] === '?' ? null : m[1].trim() || null
    const statusRaw = (m[6] || '').trim()
    const state = statusRaw ? statusRaw.split(/\s+/)[0].toUpperCase() : name ? 'IDLE' : 'ACTIVE'
    rows.push({
      name,
      origin: name ? 'local' : 'remote',
      endpoint,
      hardware: normalizeHardware(m[3]),
      shape: m[4].trim() || 'Standard',
      variant: normalizeVariant(m[5]),
      region: decodeRegion(endpoint),
      state,
      running: state === 'BUSY' && statusRaw ? statusRaw : null,
      lastExecution: null,
      connectUrl: colabConnectUrl(endpoint),
      httpOk: false,
      startedAt: null,
      lastActivityAt: null,
      uptimeSec: null,
      idleSec: null,
      connections: null,
      kernelsTotal: 0,
      kernelsBusy: 0,
      kernelsStarting: 0,
      workspace: [],
    })
  }
  return rows
}

export function parseStatusMap(out) {
  const map = new Map()
  let lastEp = null
  for (const raw of stripAnsi(out).split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('[colab]')) continue
    const m = trimmed.match(SESSION_RE)
    if (m) {
      const ep = m[2].trim()
      const statusRaw = (m[6] || '').trim()
      const state = statusRaw ? statusRaw.split(/\s+/)[0].toUpperCase() : 'IDLE'
      map.set(ep, { state, running: state === 'BUSY' && statusRaw ? statusRaw : null, lastExecution: null })
      lastEp = ep
      continue
    }
    const em = raw.match(LAST_EXEC_RE)
    if (em && lastEp && map.has(lastEp)) {
      map.get(lastEp).lastExecution = [em[1].trim(), em[2]?.trim() || null, em[3].trim()]
    }
  }
  return map
}

export function mergeCliFallback(usageOut, sessionsOut, statusOut) {
  const usage = parseUsage(usageOut)
  const sessions = parseSessions(sessionsOut)
  const stMap = parseStatusMap(statusOut)
  for (const row of sessions) {
    const st = stMap.get(row.endpoint)
    if (st) {
      row.state = st.state
      row.running = st.running
      row.lastExecution = st.lastExecution
    }
  }
  return {
    ok: usage.balance !== null,
    source: 'colab-cli',
    balance: usage.balance,
    rate: usage.rate,
    assignments: usage.assignments ?? sessions.length,
    eligibleGpus: [],
    eligibleTpus: [],
    sessions,
    updated: new Date().toISOString(),
  }
}

export function hwIcon(row) {
  if (row?.variant === 'GPU') return 'bolt'
  if (row?.variant === 'TPU') return 'sparkle'
  return 'server'
}

export function stateTone(state) {
  const s = String(state || '').toUpperCase()
  if (s === 'BUSY') return 'good'
  if (s === 'STARTING') return 'warn'
  if (s === 'IDLE' || s === 'ACTIVE') return 'info'
  return undefined
}

export function barTone(pct) {
  if (!Number.isFinite(pct)) return 'info'
  if (pct >= 88) return 'bad'
  if (pct >= 68) return 'warn'
  return 'good'
}

export function workspaceSummary(row, maxItems = 3) {
  const entries = (row?.deep?.files?.length ? row.deep.files : row?.workspace) || []
  if (!entries.length) return ''
  const names = entries.slice(0, maxItems).map((e) => (e.type === 'dir' ? `${e.name}/` : e.name))
  return entries.length > maxItems ? `${names.join(', ')} +${entries.length - maxItems}` : names.join(', ')
}

function slotsPerAccount() {
  const raw = Number(process.env.COLAB_SLOTS_PER_ACCOUNT)
  return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : DEFAULT_SLOTS_PER_ACCOUNT
}

/** Extract a concise human-friendly active workload or workspace label for a session row. */
export function extractJobLabel(row, deep) {
  const procs = deep?.processes || []
  for (const p of procs) {
    const raw = String(p?.cmd || '').trim()
    if (!raw) continue
    let s = raw
      .replace(/^(?:python3(?:\.\d+)?|node|java|bash|sh)\s+(?:-m\s+|-u\s+)?/i, '')
      .replace(/^\S*\/([^/\s]+)$/, '$1')
      .split(/\s+/)[0]
      .replace(/\.py$/i, '')
    if (s && !/^(sshd|sleep|ps|bash|sh)$/i.test(s)) {
      return s.length > 22 ? `${s.slice(0, 21)}…` : s
    }
  }
  const files = deep?.files?.length ? deep.files : row?.workspace || []
  for (const f of files) {
    const n = String(f?.name || '').trim()
    if (!n || n.startsWith('.')) continue
    const label = f.type === 'dir' ? `${n}/` : n
    return label.length > 22 ? `${label.slice(0, 21)}…` : label
  }
  if (row?.name) {
    const n = String(row.name).trim()
    return n.length > 22 ? `${n.slice(0, 21)}…` : n
  }
  return ''
}

export function formatStripPayload(snap, en = true) {
  if (!snap?.ok) return { text: en ? 'Colab: no data' : 'Colab：读不到额度' }
  const count = snap.assignments ?? snap.sessions?.length ?? 0
  const rate = Number(snap.rate || 0)
  const balNum = Number(snap.balance)
  const bal = Number.isFinite(balNum) && Math.abs(balNum) >= 100_000 ? `${(balNum / 1000).toFixed(0)}k` : fmt(snap.balance, 0)
  const accounts = Array.isArray(snap.accounts) ? snap.accounts : []
  const perAcct = slotsPerAccount()
  if (count === 0 && rate <= 0) {
    return { text: (en ? `${bal} CU · idle` : `${bal} CU · 空闲`).slice(0, 24), tone: 'good' }
  }
  if (accounts.length > 1) {
    const cap = accounts.length * perAcct
    const multiText = `${bal} CU · ${fmt(rate, 2)}/h · ${count}/${cap}`
    if (multiText.length <= 24) {
      return { text: multiText, tone: rate >= 5 ? 'warn' : 'info' }
    }
    const compactMulti = `${bal}·${fmt(rate, 1)}/h·${count}/${cap}`
    if (compactMulti.length <= 24) {
      return { text: compactMulti, tone: rate >= 5 ? 'warn' : 'info' }
    }
  }
  const text = `${bal} CU · ${fmt(rate, 2)}/h · ${count}`
  return {
    text: text.length <= 24 ? text : `${bal}·${fmt(rate, 1)}/h·${count}`.slice(0, 24),
    tone: rate >= 5 ? 'warn' : 'info',
  }
}

/** Build the complete panel data payload for both v2 and v1 views. */
export function buildPanelData(snap, opts = {}) {
  const { en = true, selectedEndpoint = null, deepCache = new Map(), rateHistory = [], historySummary = null } = opts
  const t = (zh, enText) => (en ? enText : zh)
  const sessions = snap?.sessions || []
  const bal = snap?.balance
  const rate = Number(snap?.rate || 0)
  const count = snap?.assignments ?? sessions.length
  const accounts = Array.isArray(snap?.accounts) ? snap.accounts : []
  const perAcct = slotsPerAccount()
  const slotLimit = Math.max(1, accounts.length) * perAcct

  const gpuCount = sessions.filter((s) => s.variant === 'GPU').length
  const tpuCount = sessions.filter((s) => s.variant === 'TPU').length
  const cpuCount = sessions.length - gpuCount - tpuCount
  const hwParts = []
  if (gpuCount) hwParts.push(`${gpuCount} GPU`)
  if (tpuCount) hwParts.push(`${tpuCount} TPU`)
  if (cpuCount) hwParts.push(`${cpuCount} CPU`)
  const hwSummary = hwParts.length ? hwParts.join(' · ') : t('无运行实例', 'All stopped')

  const active = sessions.find((s) => s.endpoint === selectedEndpoint) || sessions[0] || null
  const activeEp = active?.endpoint || null
  const activeDeep = active ? deepCache.get(active.endpoint) || active.deep || null : null

  const sessionItems = sessions.map((row) => {
    const deep = deepCache.get(row.endpoint) || row.deep || null
    const jobLabel = extractJobLabel(row, deep)
    const ws = workspaceSummary(deep ? { ...row, deep } : row, 2)
    const upStr = row.uptimeSec != null ? (en ? `up ${fmtDuration(row.uptimeSec, true)}` : `已运行 ${fmtDuration(row.uptimeSec, false)}`) : ''
    let gpuQuick = ''
    if (deep?.gpu && deep.gpu.utilPct != null) {
      gpuQuick = `GPU ${Math.round(deep.gpu.utilPct)}%`
      if (deep.gpu.vramUsedMb != null && deep.gpu.vramTotalMb) {
        gpuQuick += ` · ${(deep.gpu.vramUsedMb / 1024).toFixed(1)}/${(deep.gpu.vramTotalMb / 1024).toFixed(0)}G`
      }
    }
    const acctTag = accounts.length > 1 && row.account ? `@${row.account}` : ''
    const wsShown = ws && ws !== jobLabel ? ws : ''
    const subParts = [row.state || 'ACTIVE', acctTag, gpuQuick, upStr, row.region, wsShown].filter(Boolean)
    const originTag = row.origin === 'local' ? (row.name || t('本机', 'local')) : t('远程', 'VPS')
    const isSel = row.endpoint === activeEp
    const baseTitle = `${row.hardware} · ${row.shape}`
    return {
      title: jobLabel ? `${baseTitle} · ${jobLabel}` : baseTitle,
      subtitle: subParts.join(' · ').slice(0, 180),
      trailing: isSel ? `● ${originTag}` : originTag,
      icon: hwIcon(row),
      tone: stateTone(row.state),
      action: { id: 'inspect', args: { endpoint: row.endpoint } },
    }
  })

  // Detect idle GPU/TPU sessions that are still burning CU without active kernels.
  const idleAccel = sessions.filter(
    (s) =>
      (s.variant === 'GPU' || s.variant === 'TPU') &&
      String(s.state || '').toUpperCase() === 'IDLE' &&
      Number(s.kernelsBusy || 0) === 0 &&
      (s.idleSec == null || s.idleSec >= 300),
  )
  let idleWarnText
  let idleWarnTone
  if (idleAccel.length > 0) {
    idleWarnTone = 'warn'
    idleWarnText = t(
      `发现 ${idleAccel.length} 个空闲 GPU/TPU 实例仍在计费，不用请及时停止。`,
      `${idleAccel.length} idle GPU/TPU runtime(s) still burning CU — stop if finished.`,
    )
  } else if (sessions.length === 0 && rate <= 0) {
    idleWarnTone = 'good'
    idleWarnText = t('当前无运行实例，未产生计算单元消耗。', 'All runtimes stopped · 0 CU/h active burn.')
  } else {
    idleWarnTone = 'info'
    idleWarnText = t(
      `所有运行中实例均处于工作或就绪状态（已用 ${count}/${slotLimit} 槽位）。`,
      `All active runtimes look healthy (${count}/${slotLimit} slots in use).`,
    )
  }

  const accountItems =
    accounts.length > 1
      ? accounts.map((a) => {
          const aBal = a.ok && a.balance != null ? `${fmtCompactNum(a.balance, 2)} CU` : '—'
          const aRate = Number(a.rate || 0)
          const aAsg = Number(a.assignments || 0)
          const aLabel = a.email ? `${a.id} (${a.email.split('@')[0]})` : a.id
          return {
            label: aLabel,
            value: `${aBal} · ${fmt(aRate, 2)}/h · ${aAsg}/${perAcct}`,
            tone: a.ok ? (aAsg > 0 ? 'info' : 'good') : 'warn',
          }
        })
      : [
          {
            label: t('当前配额槽位', 'Active slot usage'),
            value: `${count}/${slotLimit} · ${fmt(rate, 2)} CU/h`,
            tone: count > 0 ? 'info' : 'good',
          },
        ]

  let selHeader = t('没有运行中的实例', 'No active sessions')
  let selSubline = t('当前计算单元消耗为 0，无需操作。', 'Current burn rate is 0 CU/h.')
  let bar1Label = t('算力负载', 'Compute')
  let bar1Val = 0
  let bar1Max = 100
  let bar1Cap = '—'
  let bar1Tone = 'info'

  let bar2Label = t('显存 / 内存', 'Memory')
  let bar2Val = 0
  let bar2Max = 100
  let bar2Cap = '—'
  let bar2Tone = 'info'

  let bar3Label = t('系统内存 / 磁盘', 'Storage')
  let bar3Val = 0
  let bar3Max = 100
  let bar3Cap = '—'
  let bar3Tone = 'info'

  let selDetails = []
  let selProcRows = []
  let selFiles = []

  if (active) {
    const originLabel =
      active.origin === 'local'
        ? t(`本机（${active.name}）`, `Local (${active.name})`)
        : t('远程 / VPS（未登记本机）', 'Remote / VPS (untracked)')
    selHeader = `${active.hardware} · ${active.shape}`
    const kernelSummary =
      active.kernelsTotal > 0
        ? t(
            `${active.state} · ${active.kernelsBusy}/${active.kernelsTotal} 内核忙碌`,
            `${active.state} · ${active.kernelsBusy}/${active.kernelsTotal} kernels busy`,
          )
        : active.state
    const subBits = [
      kernelSummary,
      active.region || null,
      active.uptimeSec != null ? (en ? `up ${fmtDuration(active.uptimeSec, true)}` : `运行 ${fmtDuration(active.uptimeSec, false)}`) : null,
    ].filter(Boolean)
    selSubline = subBits.join(' · ')

    const isGpu = active.variant === 'GPU'
    if (activeDeep?.sshOk) {
      const gpu = activeDeep.gpu
      const ram = activeDeep.ram
      const disk = activeDeep.disk
      const cpu = activeDeep.cpu

      if (isGpu && gpu) {
        const u = Math.max(0, Math.min(100, Math.round(gpu.utilPct ?? 0)))
        bar1Label = t('GPU 利用率', 'GPU utilization')
        bar1Val = u
        bar1Max = 100
        const extra = [
          gpu.name,
          gpu.tempC != null ? `${Math.round(gpu.tempC)}°C` : null,
          gpu.powerW != null ? `${Math.round(gpu.powerW)}W` : null,
        ].filter(Boolean)
        bar1Cap = `${u}% · ${extra.join(' · ')}`
        bar1Tone = u >= 90 ? 'warn' : u > 0 ? 'good' : 'info'

        const vu = gpu.vramUsedMb ?? 0
        const vt = gpu.vramTotalMb || 1
        const vpct = Math.round((vu / vt) * 100)
        bar2Label = t('GPU 显存', 'GPU VRAM')
        bar2Val = Math.round(vu)
        bar2Max = Math.round(vt)
        bar2Cap = `${fmtMb(vu)} / ${fmtMb(vt)} (${vpct}%)`
        bar2Tone = barTone(vpct)

        const ru = ram?.usedMb ?? 0
        const rt = ram?.totalMb || 1
        const rpct = Math.round((ru / rt) * 100)
        bar3Label = t('系统内存', 'System RAM')
        bar3Val = Math.round(ru)
        bar3Max = Math.round(rt)
        bar3Cap = `${fmtMb(ru)} / ${fmtMb(rt)} (${rpct}%)`
        bar3Tone = barTone(rpct)
      } else {
        const cores = cpu?.cores || 1
        const load1 = cpu?.load1 ?? 0
        const cpuPct = Math.max(0, Math.min(100, Math.round((load1 / cores) * 100)))
        bar1Label = t('CPU 负载', 'CPU load')
        bar1Val = cpuPct
        bar1Max = 100
        bar1Cap = t(`${load1.toFixed(2)} / ${cores} 核 (${cpuPct}%)`, `load ${load1.toFixed(2)} / ${cores} vCPU (${cpuPct}%)`)
        bar1Tone = barTone(cpuPct)

        const ru = ram?.usedMb ?? 0
        const rt = ram?.totalMb || 1
        const rpct = Math.round((ru / rt) * 100)
        bar2Label = t('系统内存', 'System RAM')
        bar2Val = Math.round(ru)
        bar2Max = Math.round(rt)
        bar2Cap = `${fmtMb(ru)} / ${fmtMb(rt)} (${rpct}%)`
        bar2Tone = barTone(rpct)

        const du = disk?.usedMb ?? 0
        const dt = disk?.totalMb || 1
        const dpct = Math.round((du / dt) * 100)
        bar3Label = t('磁盘 (/content)', 'Disk (/content)')
        bar3Val = Math.round(du)
        bar3Max = Math.round(dt)
        bar3Cap = `${fmtMb(du)} / ${fmtMb(dt)} (${dpct}%)`
        bar3Tone = barTone(dpct)
      }
    } else {
      const pendingNote = activeDeep?.sshNote
        ? activeDeep.sshNote.slice(0, 64)
        : t('点按「深度探测」获取 GPU / 内存 / 进程', 'Tap Deep probe for GPU / RAM / processes')
      bar1Label = isGpu ? t('GPU 利用率', 'GPU utilization') : t('CPU 负载', 'CPU load')
      bar1Cap = pendingNote
      bar2Label = isGpu ? t('GPU 显存', 'GPU VRAM') : t('系统内存', 'System RAM')
      bar2Cap = '—'
      bar3Label = isGpu ? t('系统内存', 'System RAM') : t('磁盘 (/content)', 'Disk (/content)')
      bar3Cap = '—'
    }

    const upVal =
      (activeDeep?.uptimeSec ?? active.uptimeSec) != null
        ? `${fmtDuration(activeDeep?.uptimeSec ?? active.uptimeSec, en)}${active.startedAt ? ` (${fmtClock(active.startedAt)})` : ''}`
        : '—'
    const actVal =
      active.idleSec != null
        ? t(
            `${fmtDuration(active.idleSec, false)}前活跃 · ${active.connections ?? 0} 连接`,
            `${fmtDuration(active.idleSec, true)} ago · ${active.connections ?? 0} conn`,
          )
        : '—'

    selDetails = [
      { label: t('实例 ID', 'Endpoint'), value: active.endpoint },
      ...(active.accountEmail || active.account
        ? [{ label: t('账号', 'Account'), value: active.accountEmail ? `${active.account || ''} (${active.accountEmail.split('@')[0]})`.trim() : active.account }]
        : []),
      { label: t('来源', 'Origin'), value: originLabel },
      { label: t('规格', 'Machine'), value: `${active.hardware} · ${active.shape} (${active.variant})` },
      { label: t('区域', 'Region'), value: active.region || '—' },
      { label: t('运行时长', 'Uptime'), value: upVal },
      { label: t('最近活动', 'Activity'), value: actVal },
    ]
    if (activeDeep?.sshOk) {
      if (activeDeep.cpu?.cores) {
        selDetails.push({
          label: t('CPU / 负载', 'CPU / Load'),
          value: `${activeDeep.cpu.cores} vCPU · ${fmt(activeDeep.cpu.load1, 2)} / ${fmt(activeDeep.cpu.load5, 2)}`,
        })
      }
      if (activeDeep.disk?.totalMb) {
        selDetails.push({
          label: t('磁盘 (/content)', 'Disk'),
          value: `${fmtMb(activeDeep.disk.usedMb)} / ${fmtMb(activeDeep.disk.totalMb)}`,
        })
      }
      if (activeDeep.hostname) {
        selDetails.push({ label: t('容器主机名', 'Host'), value: activeDeep.hostname })
      }
    }
    const wsLine = workspaceSummary(activeDeep ? { ...active, deep: activeDeep } : active, 4)
    if (wsLine) {
      selDetails.push({ label: t('工作目录', 'Workspace'), value: wsLine })
    }
    if (active.lastExecution) {
      const [file, cell, when] = active.lastExecution
      selDetails.push({ label: t('最近 CLI 执行', 'Last CLI exec'), value: `${file}${cell ? ` #${cell}` : ''} · ${when}` })
    }

    if (activeDeep?.sshOk && Array.isArray(activeDeep.processes)) {
      selProcRows = activeDeep.processes.map((p) => [
        `${fmt(p.cpu, 1)}%`,
        `${fmt(p.mem, 1)}%`,
        String(p.elapsed || '—'),
        String(p.cmd || '—'),
      ])
    }

    const filesSrc = activeDeep?.files?.length ? activeDeep.files : active.workspace || []
    selFiles = filesSrc.slice(0, 12).map((f) => [
      f.type === 'dir' ? `${f.name}/` : f.name,
      f.type === 'dir'
        ? t('目录', 'dir') + (f.modified ? ` · ${fmtClock(f.modified)}` : '')
        : `${fmtBytes(f.size)}${f.modified ? ` · ${fmtClock(f.modified)}` : ''}`,
    ])
  }

  const eligibleGpus = snap?.eligibleGpus || []
  const eligibleTpus = snap?.eligibleTpus || []
  const dailyBurn = rate > 0 ? `${fmt(rate * 24, 1)} CU` : t('0 CU（空闲）', '0 CU (idle)')
  const quotaItems = [
    { label: t('剩余计算单元', 'Current balance'), value: `${fmtCompactNum(bal, 2)} CU`, tone: 'good' },
    { label: t('当前消耗速率', 'Hourly burn'), value: `${fmt(rate, 2)} CU/h`, tone: rate > 0 ? 'warn' : 'good' },
    { label: t('按当前速率 / 24h', 'Projected / 24h'), value: dailyBurn, tone: rate >= 5 ? 'warn' : undefined },
    { label: t('预计续航', 'Est. runway'), value: fmtRunway(bal, rate, en, false) },
    { label: t('活动实例', 'Active runtimes'), value: `${count}/${slotLimit} (${hwSummary})` },
  ]
  if (accounts.length > 1) {
    for (const a of accounts) {
      const aBal = a.ok && a.balance != null ? `${fmtCompactNum(a.balance, 2)} CU` : '—'
      const aRate = Number(a.rate || 0)
      const aAsg = Number(a.assignments || 0)
      const aState = aAsg > 0 ? `${fmt(aRate, 2)}/h · ${aAsg}/${perAcct}` : t(`空闲 (0/${perAcct})`, `idle (0/${perAcct})`)
      const aLabel = a.email ? `${a.id} (${a.email.split('@')[0]})` : a.id
      quotaItems.push({
        label: aLabel,
        value: `${aBal} · ${aState}`,
        tone: a.ok ? (aAsg > 0 ? 'info' : 'good') : 'warn',
      })
    }
  }
  if (historySummary && historySummary.validEvents > 0) {
    const hBits = [
      `${historySummary.sessionsCreated} ${t('创建', 'created')}`,
      `${historySummary.executions} ${t('执行', 'execs')}`,
    ]
    if (historySummary.burnStats?.sampleCount > 0) {
      hBits.push(`${t('均值', 'avg')} ${fmt(historySummary.burnStats.meanRate, 2)} CU/h`)
    }
    quotaItems.push({ label: t('近 24h 历史', '24h history'), value: hBits.join(' · '), tone: 'info' })
  }
  if (eligibleGpus.length) {
    quotaItems.push({ label: t('可用 GPU', 'Eligible GPUs'), value: eligibleGpus.join(', '), tone: 'info' })
  }
  if (eligibleTpus.length) {
    quotaItems.push({ label: t('可用 TPU', 'Eligible TPUs'), value: eligibleTpus.join(', '), tone: 'info' })
  }

  const eligibleSet = new Set([...eligibleGpus, ...eligibleTpus].map((x) => String(x).toUpperCase()))
  const rateRowsSource = eligibleSet.size
    ? TYPICAL_RATES.filter((r) => eligibleSet.has(r.hw))
    : TYPICAL_RATES.slice(0, 5)
  const rateTableRows = rateRowsSource.map((r) => {
    const hrs = bal != null && Number.isFinite(Number(bal)) ? Math.max(0, Number(bal)) / r.rate : null
    const hrsText =
      hrs === null
        ? '—'
        : hrs >= 100
          ? `~${Math.round(hrs)} h`
          : `~${hrs.toFixed(1)} h`
    return [r.label, `${r.rate.toFixed(2)}`, hrsText]
  })

  const validTrend = rateHistory.filter((x) => typeof x === 'number' && Number.isFinite(x)).slice(-30)
  const histTrend = historySummary?.burnStats?.trend?.length >= 2 ? historySummary.burnStats.trend.slice(-30) : null
  const rateTrend = validTrend.length >= 2 ? validTrend : histTrend

  const sourceLabel =
    snap?.source === 'colab-api'
      ? activeDeep?.sshOk
        ? t('实时 API + SSH 遥测', 'Live API + SSH telemetry')
        : t('实时 API 遥测', 'Live API telemetry')
      : t('colab CLI 模式', 'colab CLI mode')

  return {
    balanceText: `${fmtCompactNum(bal, 2)} CU`,
    balanceTone: bal != null && bal < 50 ? 'warn' : 'good',
    runwayShort: fmtRunway(bal, rate, en, true),
    rateText: `${fmt(rate, 2)} CU/h`,
    rateTone: rate >= 5 ? 'bad' : rate > 0 ? 'warn' : 'good',
    dailyBurnShort: rate > 0 ? t(`约 ${fmt(rate * 24, 0)}/天`, `~${fmt(rate * 24, 0)}/day`) : t('未计费', '0/day'),
    rateTrend,
    assignText: `${count}/${slotLimit}`,
    assignTone: count > 0 ? 'info' : 'good',
    hwSummary,
    idleWarnText,
    idleWarnTone,
    accountItems,
    sessionItems,
    selEndpoint: activeEp || '',
    selHeader,
    selSubline,
    bar1Label,
    bar1Val,
    bar1Max,
    bar1Cap,
    bar1Tone,
    bar2Label,
    bar2Val,
    bar2Max,
    bar2Cap,
    bar2Tone,
    bar3Label,
    bar3Val,
    bar3Max,
    bar3Cap,
    bar3Tone,
    selDetails,
    selProcRows,
    selFiles,
    quotaItems,
    rateTableRows,
    updatedText: en
      ? `Updated ${fmtClock(snap?.updated)} · ${sourceLabel}`
      : `更新于 ${fmtClock(snap?.updated)} · ${sourceLabel}`,
  }
}

export function buildSessionReport(row, deep, en = true) {
  if (!row) return en ? 'No active Colab session selected.' : '当前没有选中的 Colab 会话。'
  const lines = [
    `Colab ${row.hardware} (${row.shape}, ${row.variant})`,
    `Endpoint: ${row.endpoint}`,
    `State: ${row.state}${row.account ? ` · Account: ${row.account}` : ''} · Region: ${row.region || '—'} · Origin: ${row.name || 'remote/VPS'}`,
  ]
  if (row.uptimeSec != null) lines.push(`Uptime: ${fmtDuration(row.uptimeSec, true)}`)
  if (deep?.sshOk) {
    if (deep.gpu) {
      lines.push(
        `GPU: ${deep.gpu.name} · ${deep.gpu.utilPct ?? '—'}% util · ${fmtMb(deep.gpu.vramUsedMb)} / ${fmtMb(deep.gpu.vramTotalMb)} VRAM · ${deep.gpu.tempC ?? '—'}°C`,
      )
    }
    if (deep.ram?.totalMb) lines.push(`RAM: ${fmtMb(deep.ram.usedMb)} / ${fmtMb(deep.ram.totalMb)}`)
    if (deep.disk?.totalMb) lines.push(`Disk: ${fmtMb(deep.disk.usedMb)} / ${fmtMb(deep.disk.totalMb)}`)
    if (deep.processes?.length) {
      lines.push('Top processes:')
      for (const p of deep.processes.slice(0, 5)) {
        lines.push(`  ${fmt(p.cpu, 1)}% CPU  ${fmt(p.mem, 1)}% MEM  ${p.elapsed}  ${p.cmd}`)
      }
    }
  }
  lines.push(`URL: ${row.connectUrl}`)
  return lines.join('\n')
}

export function buildQuotaReport(snap, en = true) {
  const sessions = snap?.sessions || []
  const accounts = Array.isArray(snap?.accounts) ? snap.accounts : []
  const perAcct = slotsPerAccount()
  const slotLimit = Math.max(1, accounts.length) * perAcct
  const activeCount = snap?.assignments ?? sessions.length
  const lines = [
    `Colab Compute Units (${fmtClock(snap?.updated)})`,
    `Balance: ${fmt(snap?.balance, 2)} CU`,
    `Burn rate: ${fmt(snap?.rate, 2)} CU/h (${fmt((snap?.rate || 0) * 24, 1)} CU/day)`,
    `Runway: ${fmtRunway(snap?.balance, snap?.rate, true, false)}`,
    `Active sessions (${activeCount}/${slotLimit}):`,
  ]
  if (accounts.length > 1) {
    lines.push('Accounts:')
    for (const a of accounts) {
      lines.push(`  - ${a.id}: ${fmt(a.balance, 2)} CU · ${fmt(a.rate, 2)} CU/h · ${a.assignments ?? 0}/${perAcct} slots`)
    }
  }
  for (const s of sessions) {
    const acctTag = s.account ? ` @${s.account}` : ''
    lines.push(`- ${s.hardware} ${s.shape} [${s.state}]${acctTag} ${s.region || ''} ${s.name || 'VPS'} (${s.endpoint})`)
  }
  return lines.join('\n')
}
