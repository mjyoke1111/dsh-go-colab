// Declarative dsh-go view builder (v2 with automatic v1 fallback).
// Keeps all view structure static and binds dynamic fields to `data.*`.

const b = (key) => ({ $: `data.${key}` })

function hasV2Support(caps) {
  const c = caps?.components
  return Array.isArray(c) && c.includes('tabs') && c.includes('collapsible')
}

function buildV1View(t) {
  return {
    type: 'stack',
    title: t('Colab 会话', 'Colab sessions'),
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: t('剩余额度', 'Balance'), value: b('balanceText'), tone: b('balanceTone'), caption: b('runwayShort') },
          { type: 'metric', label: t('当前消耗', 'Burn rate'), value: b('rateText'), tone: b('rateTone'), caption: b('dailyBurnShort') },
          { type: 'metric', label: t('活动会话', 'Sessions'), value: b('assignText'), tone: b('assignTone'), caption: b('hwSummary') },
        ],
      },
      { type: 'text', text: t('活动实例（点按查看详情）', 'Active sessions (tap to inspect)'), tone: 'muted' },
      { type: 'list', items: b('sessionItems') },
      { type: 'text', text: b('selHeader') },
      { type: 'text', text: b('selSubline'), tone: 'muted' },
      { type: 'progress', label: b('bar1Label'), value: b('bar1Val'), max: b('bar1Max'), caption: b('bar1Cap'), tone: b('bar1Tone') },
      { type: 'progress', label: b('bar2Label'), value: b('bar2Val'), max: b('bar2Max'), caption: b('bar2Cap'), tone: b('bar2Tone') },
      { type: 'keyValue', items: b('selDetails') },
      {
        type: 'table',
        columns: ['CPU', 'MEM', t('时长', 'Time'), t('进程', 'Process')],
        rows: b('selProcRows'),
      },
      {
        type: 'actions',
        items: [
          { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
          { label: t('深度探测', 'Deep probe'), action: 'deepprobe', icon: 'search' },
          { label: t('打开 Colab', 'Open Colab'), action: 'opencolab', icon: 'external' },
          { label: t('复制摘要', 'Copy info'), action: 'copyinfo', icon: 'copy' },
        ],
      },
      {
        type: 'confirm',
        id: 'stopone',
        confirmLabel: t('停止当前', 'Stop VM'),
        cancelLabel: t('保留', 'Keep'),
      },
      { type: 'text', text: b('updatedText'), tone: 'muted' },
    ],
  }
}

export function buildDashView(_scope, caps) {
  const en = String(caps?.locale || '').startsWith('en')
  const t = (zh, enText) => (en ? enText : zh)
  if (!hasV2Support(caps)) return buildV1View(t)

  return {
    v: 2,
    accent: 'teal',
    type: 'stack',
    title: t('Colab 会话', 'Colab sessions'),
    style: { gap: 'M' },
    children: [
      // Top KPI summary — always visible across tabs
      {
        type: 'row',
        style: { columns: [1, 1, 1], gap: 'S' },
        children: [
          {
            type: 'metric',
            label: t('剩余额度', 'Balance'),
            value: b('balanceText'),
            tone: b('balanceTone'),
            caption: b('runwayShort'),
          },
          {
            type: 'metric',
            label: t('当前消耗', 'Burn rate'),
            value: b('rateText'),
            tone: b('rateTone'),
            caption: b('dailyBurnShort'),
            trend: b('rateTrend'),
          },
          {
            type: 'metric',
            label: t('活动实例', 'Active'),
            value: b('assignText'),
            tone: b('assignTone'),
            caption: b('hwSummary'),
          },
        ],
      },

      // Main two-tab workspace
      {
        type: 'tabs',
        items: [
          // ── Tab 1: Live Sessions & Inspector ─────────────────────────
          {
            label: t('实例监控', 'Sessions'),
            children: [
              {
                type: 'callout',
                tone: b('idleWarnTone'),
                text: b('idleWarnText'),
              },
              {
                type: 'collapsible',
                label: t('账号与槽位', 'Accounts & slots'),
                expanded: true,
                children: [
                  { type: 'keyValue', items: b('accountItems') },
                ],
              },
              {
                type: 'text',
                text: t('活动实例 · 点按查看遥测', 'Active runtimes · tap to inspect'),
                tone: 'muted',
                style: { size: 'caption', weight: 'semibold' },
              },
              { type: 'list', items: b('sessionItems') },

              // Live Inspector Card for the selected runtime
              {
                type: 'stack',
                style: { card: 'surface', padding: 'M', gap: 'S' },
                children: [
                  {
                    type: 'text',
                    text: b('selHeader'),
                    style: { size: 'subtitle', weight: 'semibold' },
                  },
                  {
                    type: 'text',
                    text: b('selSubline'),
                    tone: 'muted',
                    style: { size: 'caption' },
                  },
                  {
                    type: 'progress',
                    label: b('bar1Label'),
                    value: b('bar1Val'),
                    max: b('bar1Max'),
                    caption: b('bar1Cap'),
                    tone: b('bar1Tone'),
                  },
                  {
                    type: 'progress',
                    label: b('bar2Label'),
                    value: b('bar2Val'),
                    max: b('bar2Max'),
                    caption: b('bar2Cap'),
                    tone: b('bar2Tone'),
                  },
                  {
                    type: 'progress',
                    label: b('bar3Label'),
                    value: b('bar3Val'),
                    max: b('bar3Max'),
                    caption: b('bar3Cap'),
                    tone: b('bar3Tone'),
                  },
                  { type: 'keyValue', items: b('selDetails') },
                  {
                    type: 'collapsible',
                    label: t('运行中进程', 'Running processes'),
                    expanded: true,
                    children: [
                      {
                        type: 'table',
                        columns: [
                          { label: 'CPU', align: 'end' },
                          { label: 'MEM', align: 'end' },
                          { label: t('时长', 'Time'), align: 'end' },
                          t('进程', 'Command'),
                        ],
                        rows: b('selProcRows'),
                      },
                    ],
                  },
                  {
                    type: 'collapsible',
                    label: t('/content 文件', '/content workspace'),
                    expanded: false,
                    children: [
                      { type: 'keyValue', items: b('selFiles') },
                    ],
                  },
                  {
                    type: 'actions',
                    items: [
                      { label: t('深度探测', 'Deep probe'), action: 'deepprobe', icon: 'search' },
                      { label: t('打开 Colab', 'Open Colab'), action: 'opencolab', icon: 'external' },
                      { label: t('复制详情', 'Copy info'), action: 'copyinfo', icon: 'copy' },
                    ],
                  },
                  {
                    type: 'collapsible',
                    label: t('停止当前实例', 'Stop this session'),
                    expanded: false,
                    children: [
                      {
                        type: 'callout',
                        tone: 'warn',
                        text: t(
                          '停止会立刻释放该实例的计算单元，并终止其中正在运行的任务。',
                          'Stopping releases compute units immediately and terminates jobs running on this VM.',
                        ),
                      },
                      {
                        type: 'confirm',
                        id: 'stopone',
                        confirmLabel: t('停止实例', 'Stop VM'),
                        cancelLabel: t('保留', 'Keep'),
                      },
                    ],
                  },
                ],
              },

              // Global refresh & probe-all controls
              {
                type: 'actions',
                items: [
                  { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
                  { label: t('探测全部', 'Probe all'), action: 'probeall', icon: 'chart' },
                ],
              },

              // Danger zone tucked cleanly inside a collapsed section
              {
                type: 'collapsible',
                label: t('停止全部会话', 'Stop all sessions'),
                expanded: false,
                children: [
                  {
                    type: 'callout',
                    tone: 'warn',
                    text: t(
                      '会按实例 ID 逐个停止账号下全部会话（含远程 / VPS 启动的实例），正在运行的训练或构建将被中断。',
                      'Stops every active assignment on your account by endpoint — including remote/VPS jobs.',
                    ),
                  },
                  {
                    type: 'confirm',
                    id: 'stopall',
                    confirmLabel: t('停止全部', 'Stop all'),
                    cancelLabel: t('保留', 'Keep'),
                  },
                ],
              },
            ],
          },

          // ── Tab 2: Quota, Runway & Hardware Rates ────────────────────
          {
            label: t('额度与估算', 'Quota'),
            children: [
              { type: 'keyValue', items: b('quotaItems') },
              {
                type: 'text',
                text: t('各规格预计可用时长（参考速率）', 'Estimated hours remaining (typical rates)'),
                tone: 'muted',
                style: { size: 'caption', weight: 'semibold' },
              },
              {
                type: 'table',
                columns: [
                  t('硬件规格', 'Hardware'),
                  { label: '~CU/h', align: 'end' },
                  { label: t('预计可用', 'Est. hours'), align: 'end' },
                ],
                rows: b('rateTableRows'),
              },
              {
                type: 'callout',
                tone: 'info',
                text: t(
                  '可用 GPU / TPU 列表与余额直接读取自 Google Colab 接口；参考小时速率会随区域和负载略有浮动。',
                  'Balance and eligible GPUs/TPUs come live from Google Colab; reference CU/h rates vary slightly by load.',
                ),
              },
              {
                type: 'actions',
                items: [
                  { label: t('管理额度', 'Manage CU'), action: 'managecu', icon: 'external' },
                  { label: t('复制报告', 'Copy report'), action: 'copyreport', icon: 'copy' },
                ],
              },
            ],
          },
        ],
      },

      // Compact footer timestamp
      {
        type: 'text',
        text: b('updatedText'),
        tone: 'muted',
        style: { size: 'caption' },
      },
    ],
  }
}
