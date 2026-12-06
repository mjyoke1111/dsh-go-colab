// dsh-go-colab — Google Colab session & compute-unit dashboard for dsh-go.
//
// Runs inside the DSH engine (Node >= 20). The dsh-go app draws what
// package.json "dshGo" declares and calls the handlers below. Everything here
// is read-only except the explicit stop actions, which shell out to the
// official `colab` CLI (https://pypi.org/project/google-colab-cli/).
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'

export const name = 'dsh-go-colab'

const run = promisify(execFile)

const BALANCE_RE = /Current balance:\s*([\d.]+)/i
const RATE_RE = /Usage rate:\s*([\d.]+)/i
const ASSIGN_RE = /Active assignments:\s*(\d+)/i
const SESSION_RE =
  /^\[([^\]]*)\]\s+(\S+)\s*\|\s*Hardware:\s*([^|]+?)\s*\|\s*Shape:\s*([^|]*?)\s*\|\s*Variant:\s*([^|]*?)(?:\s*\|\s*Status:\s*(.+?))?\s*$/

/** Locate the colab CLI: COLAB_BIN wins, then common install paths, then PATH. */
function colabBin() {
  const candidates = [process.env.COLAB_BIN, '/usr/local/bin/colab', `${process.env.HOME || ''}/.local/bin/colab`]
  for (const c of candidates) if (c && existsSync(c)) return c
  return 'colab'
}

async function colab(args, timeout = 20000) {
  const { stdout } = await run(colabBin(), args, {
    timeout,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1', CLICOLOR: '0' },
  })
  return stdout
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')

/** Parse `colab usage` output. */
function parseUsage(out) {
  const text = stripAnsi(out)
  const num = (re) => {
    const m = text.match(re)
    return m ? Number(m[1]) : null
  }
  return {
    balance: num(BALANCE_RE),
    rate: num(RATE_RE),
    assignments: num(ASSIGN_RE),
  }
}

/** Parse `colab sessions` output, ignoring CLI notice lines. */
function parseSessions(out) {
  const rows = []
  for (const raw of stripAnsi(out).split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('[colab]')) continue
    const m = line.match(SESSION_RE)
    if (!m) continue
    rows.push({
      name: m[1] === '?' ? null : m[1].trim(),
      endpoint: m[2].trim(),
      hardware: m[3].trim(),
      shape: m[4].trim(),
      variant: m[5].trim(),
      status: (m[6] || '').trim(),
    })
  }
  return rows
}

async function snapshot() {
  const [usageOut, sessionsOut] = await Promise.all([
    colab(['usage']),
    colab(['sessions']).catch(() => ''),
  ])
  const usage = parseUsage(usageOut)
  const sessions = parseSessions(sessionsOut)
  return {
    ok: usage.balance !== null,
    balance: usage.balance,
    rate: usage.rate,
    assignments: usage.assignments ?? sessions.length,
    sessions,
    updated: new Date().toISOString(),
  }
}

const fmt = (n, digits = 1) => (n === null || n === undefined ? '—' : Number(n).toFixed(digits))

export function apply(ctx) {
  // Runs only on hosts that expose the dsh-go bridge.
  ctx.inject(['dshGo'], (ctx) => {
    // ---------------------------------------------------------------- strip
    // One line above the composer: balance + current burn rate.
    ctx.dshGo.strip('cu', (scope, emit, caps) => {
      const en = String(caps?.locale || '').startsWith('en')
      let alive = true
      const tick = async () => {
        try {
          const s = await snapshot()
          if (!alive) return
          if (!s.ok) {
            emit({ text: en ? 'Colab: no data' : 'Colab：读不到额度' })
            return
          }
          const text = `${fmt(s.balance, 0)} CU · ${fmt(s.rate, 2)}/h`
          emit({ text: text.slice(0, 24), tone: (s.assignments || 0) > 0 ? 'info' : undefined })
        } catch {
          if (alive) emit({ text: en ? 'Colab CLI missing' : 'colab CLI 未安装' })
        }
      }
      tick()
      const timer = setInterval(tick, 60_000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    })

    // ---------------------------------------------------------------- panel
    ctx.dshGo.panel('dash', {
      view: (scope, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        const t = (zh, enText) => (en ? enText : zh)
        const data = (key) => ({ $: `data.${key}` })

        const children = [
          {
            type: 'row',
            children: [
              { type: 'metric', label: t('剩余额度', 'Balance'), value: data('balanceText'), tone: 'good' },
              { type: 'metric', label: t('当前消耗', 'Burn rate'), value: data('rateText'), tone: 'warn' },
              { type: 'metric', label: t('活动会话', 'Sessions'), value: data('assignText') },
            ],
          },
        ]

        children.push({ type: 'text', text: t('会话列表', 'Sessions'), tone: 'muted' })
        children.push({ type: 'list', items: data('sessionItems') })
        children.push({ type: 'text', text: data('updatedText'), tone: 'muted' })

        children.push({
          type: 'actions',
          items: [
            { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
            { label: t('停止全部', 'Stop all'), action: 'stopall', icon: 'stop', style: 'primary' },
          ],
        })
        children.push({
          type: 'confirm',
          id: 'stopall',
          confirmLabel: t('确认停止全部', 'Stop every session'),
          cancelLabel: t('保留', 'Keep them'),
        })
        children.push({
          type: 'callout',
          text: t(
            '数据来自本机 colab CLI（colab usage / colab sessions）。停止会话会立刻释放计算单元，但会中断其中正在跑的任务。',
            'Read from the local colab CLI (colab usage / colab sessions). Stopping releases compute units immediately but kills whatever is running inside.',
          ),
          tone: 'info',
        })

        return {
          type: 'stack',
          title: t('Colab 会话', 'Colab sessions'),
          children,
        }
      },

      data: async (scope, emit, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        let alive = true
        const push = async () => {
          try {
            const s = await snapshot()
            if (!alive) return
            emit({
              balanceText: `${fmt(s.balance, 2)} CU`,
              rateText: `${fmt(s.rate, 2)} CU/h`,
              assignText: String(s.assignments ?? 0),
              sessionItems: (s.sessions || []).map((row) => ({
                title: row.hardware || row.endpoint,
                subtitle: [row.status || '-', row.variant, row.name || row.endpoint].filter(Boolean).join(' · '),
                trailing: 'stop',
                action: { id: 'stopsession', args: { endpoint: row.endpoint } },
              })),
              updatedText: en ? `Updated ${s.updated}` : `更新 ${s.updated}`,
            })
          } catch (err) {
            if (alive) {
              emit({
                balanceText: '—',
                rateText: '—',
                assignText: '—',
                sessionItems: [],
                updatedText: err?.code === 'ENOENT' ? (en ? 'colab CLI not found' : '找不到 colab CLI') : String(err?.message || err),
              })
            }
          }
        }
        push()
        const timer = setInterval(push, 60_000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      },

      actions: {
        refresh: () => ({ refresh: true }),

        stopall: (scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!event?.value?.confirmed) return { toast: en ? 'Kept running' : '已保留会话' }
          return {
            pending: { label: en ? 'Stopping…' : '正在停止', timeoutMs: 60_000 },
            result: async () => {
              try {
                // `colab stop --all` only stops sessions known to the local
                // state, so stop every server-side assignment by endpoint —
                // that also covers orphans started from other machines.
                const s = await snapshot()
                const endpoints = (s.sessions || []).map((row) => row.endpoint).slice(0, 8)
                for (const ep of endpoints) {
                  try {
                    await colab(['stop', '-s', ep], 15_000)
                  } catch {
                    /* already gone */
                  }
                }
                const after = await snapshot()
                return {
                  toast: en ? `Stopped ${endpoints.length} session(s)` : `已停止 ${endpoints.length} 个会话`,
                  patch: {
                    balanceText: `${fmt(after.balance, 2)} CU`,
                    rateText: `${fmt(after.rate, 2)} CU/h`,
                    assignText: String(after.assignments ?? 0),
                    sessionItems: (after.sessions || []).map((row) => ({
                      title: row.hardware || row.endpoint,
                      subtitle: [row.status || '-', row.variant, row.name || row.endpoint].filter(Boolean).join(' · '),
                      trailing: 'stop',
                      action: { id: 'stopsession', args: { endpoint: row.endpoint } },
                    })),
                  },
                }
              } catch (err) {
                return { toast: `${en ? 'Stop failed' : '停止失败'}：${String(err?.message || err).slice(0, 60)}` }
              }
            },
          }
        },

        stopsession: (scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const ep = event?.value?.endpoint
          if (!ep) return { toast: en ? 'Unknown session' : '会话未知' }
          return {
            pending: { label: en ? 'Stopping…' : '正在停止', timeoutMs: 20_000 },
            result: async () => {
              try {
                // -s accepts a session name OR a raw endpoint id, so orphan
                // sessions (started elsewhere, "?" in `colab sessions`) are
                // covered too.
                await colab(['stop', '-s', ep], 15_000)
                const s = await snapshot()
                return {
                  toast: en ? 'Session stopped' : '已停止会话',
                  patch: {
                    balanceText: `${fmt(s.balance, 2)} CU`,
                    rateText: `${fmt(s.rate, 2)} CU/h`,
                    assignText: String(s.assignments ?? 0),
                    sessionItems: (s.sessions || []).map((row) => ({
                      title: row.hardware || row.endpoint,
                      subtitle: [row.status || '-', row.variant, row.name || row.endpoint].filter(Boolean).join(' · '),
                      trailing: 'stop',
                      action: { id: 'stopsession', args: { endpoint: row.endpoint } },
                    })),
                  },
                }
              } catch (err) {
                return { toast: `${en ? 'Stop failed' : '停止失败'}：${String(err?.message || err).slice(0, 60)}` }
              }
            },
          }
        },
      },
    })
  })
}
