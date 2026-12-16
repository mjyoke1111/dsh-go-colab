import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  buildPanelData,
  buildQuotaReport,
  buildSessionReport,
  colabConnectUrl,
  decodeRegion,
  extractJobLabel,
  fmtDuration,
  fmtMb,
  fmtRunway,
  formatStripPayload,
  mergeCliFallback,
  parseSessions,
  parseStatusMap,
  parseUsage,
} from '../lib/format.js'
import { buildDashView } from '../lib/view.js'

const SAMPLE_USAGE = `
[colab] A new version is available
Current balance: 2349.09 compute units
Usage rate: 4.31/hr
Active assignments: 3
`

const SAMPLE_SESSIONS = `
[colab] Notice line
[adopt2-l4-saed] gpu-l4-s-ass1b0-3jsimww4ssaed | Hardware: L4 | Shape: Standard | Variant: GPU
[?] gpu-t4-s-ass1a0-3tl6khdi88ych | Hardware: T4 | Shape: Standard | Variant: GPU
[?] m-hm-ase1b0-158m99d8c96nu | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT
`

const SAMPLE_STATUS = `
[adopt2-l4-saed] gpu-l4-s-ass1b0-3jsimww4ssaed | Hardware: Accelerator.L4 | Shape: Standard | Variant: AssignmentVariant.GPU | Status: BUSY (train.py)
  Last Execution: /tmp/inspect2.py at 2026-12-06 21:53:04
`

test('parses usage, sessions, status and merges cleanly without dashes', () => {
  const u = parseUsage(SAMPLE_USAGE)
  assert.equal(u.balance, 2349.09)
  assert.equal(u.rate, 4.31)
  assert.equal(u.assignments, 3)

  const rows = parseSessions(SAMPLE_SESSIONS)
  assert.equal(rows.length, 3)
  assert.equal(rows[0].name, 'adopt2-l4-saed')
  assert.equal(rows[0].origin, 'local')
  assert.equal(rows[0].region, 'asia-southeast1')
  assert.equal(rows[1].name, null)
  assert.equal(rows[1].origin, 'remote')
  assert.equal(rows[2].hardware, 'CPU')
  assert.equal(rows[2].shape, 'High-RAM')
  assert.equal(rows[2].region, 'asia-east1')

  const st = parseStatusMap(SAMPLE_STATUS)
  assert.equal(st.get('gpu-l4-s-ass1b0-3jsimww4ssaed').state, 'BUSY')
  assert.deepEqual(st.get('gpu-l4-s-ass1b0-3jsimww4ssaed').lastExecution, ['/tmp/inspect2.py', null, '2026-12-06 21:53:04'])

  const merged = mergeCliFallback(SAMPLE_USAGE, SAMPLE_SESSIONS, SAMPLE_STATUS)
  assert.equal(merged.ok, true)
  assert.equal(merged.sessions[0].state, 'BUSY')
  assert.equal(merged.sessions[1].state, 'ACTIVE')
  assert.equal(merged.sessions[2].shape, 'High-RAM')
})

test('formats strip within 24 chars and computes runway/durations/urls', () => {
  const active = formatStripPayload({ ok: true, balance: 2349.09, rate: 4.31, assignments: 3 }, true)
  assert.ok(active.text.length <= 24, active.text)
  assert.equal(active.text, '2349 CU · 4.31/h · 3')
  assert.equal(active.tone, 'info')

  const hot = formatStripPayload({ ok: true, balance: 1200, rate: 11.2, assignments: 1 }, true)
  assert.equal(hot.tone, 'warn')

  const idleEn = formatStripPayload({ ok: true, balance: 2349.09, rate: 0, assignments: 0 }, true)
  assert.equal(idleEn.text, '2349 CU · idle')
  assert.equal(idleEn.tone, 'good')

  const idleZh = formatStripPayload({ ok: true, balance: 2349.09, rate: 0, assignments: 0 }, false)
  assert.ok(idleZh.text.length <= 24)
  assert.equal(idleZh.tone, 'good')

  assert.equal(fmtDuration(45, true), '45s')
  assert.equal(fmtDuration(740, true), '12m')
  assert.equal(fmtDuration(5400, true), '1h 30m')
  assert.equal(fmtMb(19190), '18.7 GB')
  assert.equal(fmtMb(512), '512 MB')
  assert.match(fmtRunway(2349, 4.31, true, true), /~22\.7d left/)
  assert.equal(decodeRegion('gpu-t4-s-euw4c0-abc'), 'europe-west4')
  assert.ok(colabConnectUrl('gpu-l4-s-ass1b0-123').startsWith('https://colab.research.google.com/notebooks/empty.ipynb?dbu='))
})

test('builds rich panel data for GPU and CPU sessions with deep SSH telemetry', () => {
  const snap = {
    ok: true,
    source: 'colab-api',
    balance: 2349.09,
    rate: 4.31,
    assignments: 2,
    eligibleGpus: ['H100', 'G4', 'A100', 'L4', 'T4'],
    eligibleTpus: ['V6E1', 'V5E1'],
    updated: '2026-12-06T11:00:00.000Z',
    sessions: [
      {
        endpoint: 'gpu-l4-s-ass1b0-3jsimww4ssaed',
        name: 'adopt2-l4-saed',
        origin: 'local',
        hardware: 'L4',
        shape: 'Standard',
        variant: 'GPU',
        region: 'asia-southeast1',
        state: 'BUSY',
        uptimeSec: 1200,
        idleSec: 12,
        connections: 2,
        kernelsTotal: 3,
        kernelsBusy: 1,
        startedAt: '2026-12-06T10:40:00.000Z',
        connectUrl: colabConnectUrl('gpu-l4-s-ass1b0-3jsimww4ssaed'),
        workspace: [{ name: 'ml_workspace', type: 'dir', size: null, modified: '2026-12-06T10:47:00Z' }],
      },
      {
        endpoint: 'm-hm-ase1b0-158m99d8c96nu',
        name: null,
        origin: 'remote',
        hardware: 'CPU',
        shape: 'High-RAM',
        variant: 'DEFAULT',
        region: 'asia-east1',
        state: 'ACTIVE',
        uptimeSec: 600,
        idleSec: 4,
        connections: 1,
        kernelsTotal: 1,
        kernelsBusy: 0,
        connectUrl: colabConnectUrl('m-hm-ase1b0-158m99d8c96nu'),
        workspace: [{ name: 'android-sdk', type: 'dir', size: null, modified: '2026-12-06T10:50:00Z' }],
      },
    ],
  }
  const deepCache = new Map([
    [
      'gpu-l4-s-ass1b0-3jsimww4ssaed',
      {
        sshOk: true,
        hostname: '6c40d0a8f4b8',
        uptimeSec: 1220,
        cpu: { cores: 12, load1: 1.85, load5: 1.5, load15: 1.2 },
        ram: { usedMb: 8400, totalMb: 54000 },
        disk: { usedMb: 42000, totalMb: 205000 },
        gpu: { name: 'NVIDIA L4', utilPct: 64, vramUsedMb: 19190, vramTotalMb: 23034, tempC: 61, powerW: 48, powerLimitW: 72 },
        processes: [{ pid: 817, cpu: 168.0, mem: 8.2, elapsed: '14:22', cmd: 'python3 -m trainer.train' }],
        files: [{ name: 'ml_workspace', type: 'dir', size: 4096, modified: '2026-12-06T10:47:00Z' }],
      },
    ],
  ])

  const data = buildPanelData(snap, {
    en: true,
    selectedEndpoint: 'gpu-l4-s-ass1b0-3jsimww4ssaed',
    deepCache,
    rateHistory: [4.13, 4.31],
  })

  // No leading dash in subtitles!
  assert.ok(!data.sessionItems[0].subtitle.startsWith('-'))
  assert.equal(data.sessionItems[0].title, 'L4 · Standard · trainer.train')
  assert.equal(data.sessionItems[1].title, 'CPU · High-RAM · android-sdk/')
  // Tapping row inspects, never stops!
  assert.equal(data.sessionItems[0].action.id, 'inspect')
  assert.equal(data.bar1Label, 'GPU utilization')
  assert.equal(data.bar1Val, 64)
  assert.match(data.bar1Cap, /NVIDIA L4/)
  assert.equal(data.bar2Label, 'GPU VRAM')
  assert.equal(data.bar2Val, 19190)
  assert.equal(data.selProcRows.length, 1)
  assert.deepEqual(data.rateTrend, [4.13, 4.31])
  assert.ok(data.rateTableRows.length >= 5)
  assert.match(buildSessionReport(snap.sessions[0], deepCache.get(snap.sessions[0].endpoint), true), /NVIDIA L4/)
  assert.match(buildQuotaReport(snap, true), /2349\.09 CU/)
})

test('renders both v2 and v1 fallback views cleanly', () => {
  const v2En = buildDashView({}, { locale: 'en-US', components: ['tabs', 'collapsible', 'stack', 'progress'] })
  assert.equal(v2En.v, 2)
  assert.equal(v2En.accent, 'teal')

  const v1Zh = buildDashView({}, { locale: 'zh-CN', components: ['stack', 'list', 'metric'] })
  assert.equal(v1Zh.v, undefined)
  assert.equal(v1Zh.title, 'Colab 会话')
})

test('stop confirmations reject unconfirmed invokes safely', async () => {
  const { apply } = await import('../lib/index.js')
  const registered = {}
  const ctx = {
    inject: (_deps, fn) =>
      fn({
        dshGo: {
          strip: () => {},
          panel: (id, def) => {
            registered[id] = def
          },
        },
      }),
  }
  apply(ctx)
  assert.ok(registered.dash)
  const resOne = registered.dash.actions.stopone({}, { locale: 'en-US', value: { confirmed: false } })
  assert.deepEqual(resOne, { toast: 'Kept running' })
  const resAll = registered.dash.actions.stopall({}, { locale: 'zh-CN', value: { confirmed: false } })
  assert.deepEqual(resAll, { toast: '已保留会话' })
  const manage = registered.dash.actions.managecu({}, { locale: 'en-US' })
  assert.deepEqual(manage, { link: 'https://colab.research.google.com/signup' })
})


test('v2.2.0 multi-account slots, idle GPU burn alert, strip, and account-aware stop', async () => {
  const multiStrip = formatStripPayload(
    { ok: true, balance: 5176, rate: 3.16, assignments: 4, accounts: [{ id: 'a1' }, { id: 'a2' }] },
    true,
  )
  assert.ok(multiStrip.text.length <= 24, multiStrip.text)
  assert.equal(multiStrip.text, '5176 CU · 3.16/h · 4/10')

  const snap = {
    ok: true,
    source: 'colab-api',
    balance: 5000,
    rate: 3.16,
    assignments: 4,
    accounts: [
      { id: 'acct1', email: 'alpha@example.com', ok: true, balance: 2400, rate: 1.84, assignments: 3 },
      { id: 'acct2', email: 'beta@example.com', ok: true, balance: 2600, rate: 1.32, assignments: 1 },
    ],
    sessions: [
      {
        endpoint: 'gpu-t4-s-usc1f1-idle1',
        account: 'acct1',
        accountEmail: 'alpha@example.com',
        hardware: 'T4',
        shape: 'Standard',
        variant: 'GPU',
        region: 'us-central1',
        state: 'IDLE',
        idleSec: 600,
        kernelsBusy: 0,
        workspace: [{ name: 'notebook_work', type: 'dir' }],
      },
    ],
  }

  const data = buildPanelData(snap, { en: true })
  assert.equal(data.assignText, '4/10')
  assert.equal(data.idleWarnTone, 'warn')
  assert.match(data.idleWarnText, /1 idle GPU\/TPU/)
  assert.equal(data.accountItems.length, 2)
  assert.match(data.accountItems[0].value, /3\/5/)
  assert.match(data.sessionItems[0].subtitle, /@acct1/)
  assert.equal(extractJobLabel({ workspace: [{ name: 'proj', type: 'dir' }] }, null), 'proj/')
  assert.match(buildQuotaReport(snap, true), /4\/10/)
})

test('probe.py generic _base_home and custom SSH key auto-discovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'colab-ssh-'))
  try {
    writeFileSync(join(dir, 'custom_ed25519'), 'PRIVATE', 'utf8')
    writeFileSync(join(dir, 'custom_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest user@host\n', 'utf8')
    const out = execFileSync(
      'python3',
      [
        '-c',
        `import sys, os; sys.path.insert(0, "lib"); import probe; os.environ["HOME"] = "/tmp/user/.dsh/agy-accounts/acc_123"; assert str(probe._base_home()) == "/tmp/user"; p, pub, err = probe._find_ssh_identity(probe.Path(${JSON.stringify(dir)})); assert err is None and p.endswith("custom_ed25519") and pub.startswith("ssh-ed25519 ")`,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(out, '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
