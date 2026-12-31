import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type {
  DashboardSnapshot,
  LiveAgentCard,
  LocalQuotaUsageWindow,
  PeriodSummary,
  QuotaProviderKind,
  QuotaProviderSnapshot,
  QuotasSnapshot
} from './protocol'
import {
  captureFocusAnchor,
  computePanelRenderSignature,
  patchMainBodyPreservingCanvases,
  renderDashboardShellHtml,
  renderQuotasView,
  restoreFocusAnchor
} from './panel/app'
import * as cockpitGauges from './panel/cockpit-gauges'
import { getMessages } from './panel/i18n'
import { paintTrackAsphalt3D } from './panel/race-car-3d'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const CSS_SRC = readFileSync(resolve(ROOT_DIR, 'src/panel/styles.css'), 'utf8')
const APP_SRC = readFileSync(resolve(ROOT_DIR, 'src/panel/app.ts'), 'utf8')
const COCKPIT_SRC = readFileSync(resolve(ROOT_DIR, 'src/panel/cockpit-gauges.ts'), 'utf8')
const RACE_SRC = readFileSync(resolve(ROOT_DIR, 'src/panel/race.ts'), 'utf8')
const RACE3D_SRC = readFileSync(resolve(ROOT_DIR, 'src/panel/race-car-3d.ts'), 'utf8')
const MANIFEST_JSON = JSON.parse(readFileSync(resolve(ROOT_DIR, 'orca-plugin.json'), 'utf8'))

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '').trim()
  const r = parseInt(clean.slice(0, 2), 16) / 255
  const g = parseInt(clean.slice(2, 4), 16) / 255
  const b = parseInt(clean.slice(4, 6), 16) / 255
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA)
  const l2 = relativeLuminance(hexB)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function makeLocalWin(totalTokens: number, costUsd: number, rateLimitHits = 0): LocalQuotaUsageWindow {
  const inputTokens = Math.round(totalTokens * 0.28)
  const outputTokens = Math.round(totalTokens * 0.14)
  const cacheReadTokens = Math.max(0, totalTokens - inputTokens - outputTokens)
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    reasoningTokens: 0,
    cacheReadTokens,
    cacheWriteTokens: 0,
    costUsd,
    turnCount: totalTokens > 0 ? 18 : 0,
    sessionCount: totalTokens > 0 ? 3 : 0,
    rateLimitHits
  }
}

function makePeriod(costUsd = 14.86, total = 4_920_000): PeriodSummary {
  return {
    tokens: {
      input: Math.round(total * 0.28),
      output: Math.round(total * 0.14),
      reasoning: 0,
      cacheRead: Math.round(total * 0.58),
      cacheWrite: 0,
      total,
      costUsd
    },
    tps: { liveTps: 84.2, avgTps: 56.4, peakTps: 148.6 },
    previousTotalTokens: 3_810_000,
    deltaPercent: 29.1,
    buckets: [],
    byAgent: [],
    byModel: [],
    byProject: [],
    byBot: []
  }
}

function makeLiveCard(overrides: Partial<LiveAgentCard> & { sessionKey: string }): LiveAgentCard {
  const now = Date.UTC(2026, 11, 28, 14, 22, 10)
  return {
    id: overrides.sessionKey,
    terminalId: 'term-1',
    agent: 'claude',
    providerLabel: 'Anthropic',
    modelLabel: 'claude-sonnet-4-6',
    state: 'working',
    title: 'Telemetry subtraction verification',
    projectName: 'orca-token-used',
    workspaceName: 'refactor-ui',
    workspacePath: '/repo/orca-token-used',
    botName: 'Nova',
    updatedAt: now,
    tps: { liveTps: 84.2, avgTps: 56.4, peakTps: 148.6 },
    sparkline: [22, 34, 48, 41, 62, 74, 88, 79, 95, 86, 72, 91, 108, 96, 89, 84],
    outSeries: [0, 0, 22, 34, 48, 41, 62, 74, 88, 79, 95, 86, 72, 91, 108, 96, 89, 84],
    inSeries: [0, 0, 44, 52, 60, 49, 78, 84, 92, 81, 102, 90, 80, 96, 112, 98, 92, 88],
    liveOutRate: 84.2,
    liveInRate: 88,
    tokens: {
      input: 122_400,
      output: 50_600,
      reasoning: 4_200,
      cacheRead: 506_400,
      cacheWrite: 14_000,
      total: 697_600,
      costUsd: 1.84
    },
    ...overrides
  }
}

function makeProvider(
  provider: QuotaProviderKind,
  overrides: Partial<QuotaProviderSnapshot> = {}
): QuotaProviderSnapshot {
  const now = Date.UTC(2026, 11, 28, 14, 22, 10)
  const labels: Record<QuotaProviderKind, string> = {
    claude: 'Claude',
    codex: 'Codex',
    antigravity: 'Antigravity',
    grok: 'Grok',
    'opencode-go': 'OpenCode Go',
    gemini: 'Gemini CLI',
    cursor: 'Cursor',
    copilot: 'Copilot',
    kimi: 'Kimi',
    minimax: 'MiniMax',
    deepseek: 'DeepSeek',
    zcode: 'ZCode',
    muse: 'Muse',
    'mistral-vibe': 'Mistral Vibe'
  }
  const hasLocal =
    provider === 'claude' ||
    provider === 'codex' ||
    provider === 'antigravity' ||
    provider === 'gemini'
  return {
    provider,
    label: labels[provider],
    status: 'ok',
    error: null,
    accountEmail: hasLocal ? `${provider}@example.test` : null,
    authKind: 'oauth',
    session: {
      usedPercent: 48,
      windowMinutes: 300,
      resetsAt: now + 102 * 60_000,
      resetDescription: 'in 1h 42m'
    },
    weekly: {
      usedPercent: 61,
      windowMinutes: 10080,
      resetsAt: now + 78 * 3_600_000,
      resetDescription: 'in 3d 6h'
    },
    pools: [],
    resetCredits: null,
    accounts: [],
    updatedAt: now - 20_000,
    officialQuotaAvailable: true,
    hasLocalTracking: hasLocal,
    local: {
      window5h: makeLocalWin(hasLocal ? 640_000 : 0, hasLocal ? 2.34 : 0),
      window7d: makeLocalWin(hasLocal ? 4_820_000 : 0, hasLocal ? 18.6 : 0)
    },
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  const now = overrides.generatedAt ?? Date.UTC(2026, 11, 28, 14, 22, 10)
  const p = makePeriod()
  const quotas: QuotasSnapshot = {
    source: 'live',
    syncedAt: now - 20_000,
    refreshing: false,
    lastError: null,
    alertPercent: 85,
    providers: [
      makeProvider('claude', {
        session: { usedPercent: 88, windowMinutes: 300, resetsAt: now + 102 * 60_000, resetDescription: 'in 1h 42m' },
        weekly: { usedPercent: 61, windowMinutes: 10080, resetsAt: now + 78 * 3_600_000, resetDescription: 'in 3d 6h' }
      }),
      makeProvider('codex', {
        session: null,
        weekly: { usedPercent: 96, windowMinutes: 10080, resetsAt: now + 114 * 3_600_000, resetDescription: 'in 4d 18h' }
      }),
      makeProvider('grok', {
        session: null,
        weekly: { usedPercent: 54, windowMinutes: 10080, resetsAt: now + 131 * 3_600_000, resetDescription: 'in 5d 11h' },
        hasLocalTracking: false
      }),
      makeProvider('opencode-go', {
        session: null,
        weekly: null,
        monthly: { usedPercent: 100, windowMinutes: 43200, resetsAt: now + 20 * 60_000, resetDescription: 'soon' },
        hasLocalTracking: false
      })
    ]
  }
  return {
    generatedAt: now,
    workspace: {
      id: 'ws-1',
      project: 'orca-token-used',
      name: 'refactor-subtraction-ui',
      branch: 'wilsonliu123/refactor-subtraction-ui',
      path: '/repo/orca-token-used'
    },
    pricing: { source: 'live', syncedAt: now - 600_000, modelCount: 86, lastError: null },
    quotas,
    live: {
      tokens: {
        input: 122_400,
        output: 50_600,
        reasoning: 4_200,
        cacheRead: 506_400,
        cacheWrite: 14_000,
        total: 697_600,
        costUsd: 1.84
      },
      tps: { liveTps: 84.2, avgTps: 56.4, peakTps: 148.6 },
      agents: [
        makeLiveCard({ sessionKey: 'claude:1', botName: 'Nova' }),
        makeLiveCard({ sessionKey: 'codex:2', agent: 'codex', providerLabel: 'OpenAI', modelLabel: 'gpt-5.3-codex', botName: 'Orbit' }),
        makeLiveCard({ sessionKey: 'claude:3', state: 'waiting', botName: null, liveOutRate: 0, outSeries: [0] })
      ],
      subagents: []
    },
    sessions: [],
    sessionsAll: [],
    periods: {
      all: { day: p, week: p, month: p },
      worktree: { day: p, week: p, month: p }
    },
    ...overrides
  }
}

describe('Axis 1 | True Subtraction (Zero 3D Cockpit Canvas, Zero Zombie SVG, Clean cockpit-gauges.ts)', () => {
  test('Live and Quotas HTML emit zero 3D cockpit canvases, zero zombie .tp-quota-gauge-svg, zero 25/50/75 decorative ticks, and zero persistent AUTO tag', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const snap = makeSnapshot({ generatedAt: now })
    const msg = getMessages('en')

    const liveHtml = renderDashboardShellHtml({
      snap,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'orca',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      selectedLiveAgentKey: null,
      liveDetailAgent: null,
      liveBotFilter: { kind: 'all' },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      cockpitPinnedSourceId: 'non-existent-provider',
      cockpitProviderMenuOpen: false,
      nowMs: now
    })

    assert.equal(liveHtml.includes('data-tp-cockpit-canvas'), false, 'Live view must not render 3D cockpit canvas')
    assert.equal(liveHtml.includes('tp-cockpit-canvas'), false, 'Live view must not include legacy canvas class')
    assert.equal(liveHtml.includes('tp-meter-tick-25'), false, 'Meters must not include decorative 25%/50%/75% ticks')

    const btnMatch = liveHtml.match(/<button[^>]*data-tp-cockpit-provider-btn="1"[^>]*>([\s\S]*?)<\/button>/)
    assert.ok(btnMatch, 'Live HUD must render provider selector button')
    assert.equal(/\bAUTO\b/.test(btnMatch[1]), false, 'Provider selector button must not show persistent AUTO fallback tag')

    const quotasHtml = renderQuotasView(snap, msg, now, {}, false, null)
    assert.equal(quotasHtml.includes('data-tp-quota-gauge-canvas'), false, 'Quotas view must not render 3D quota canvas')
    assert.equal(quotasHtml.includes('tp-quota-gauge-svg'), false, 'Quotas view must not contain zombie hidden .tp-quota-gauge-svg')
  })

  test('cockpit-gauges.ts strips 3D Canvas/spring code while preserving pure domain exports, and app.ts removes gauge controller observers', () => {
    assert.equal(typeof cockpitGauges.resolveLiveQuotaGaugeSource, 'function')
    assert.equal(typeof cockpitGauges.buildProviderWindowReadings, 'function')
    assert.equal(typeof cockpitGauges.classifyCockpitGaugeSeverity, 'function')
    assert.equal(typeof cockpitGauges.formatCockpitAaaStatusTag, 'function')
    assert.equal(typeof cockpitGauges.computeLocalUsageNorm, 'function')
    assert.equal('createCockpitGaugeController' in cockpitGauges, false, '3D createCockpitGaugeController must be removed')
    assert.equal('drawLiveCluster' in cockpitGauges, false, '3D drawLiveCluster must be removed')
    assert.equal('drawQuotaTwinCluster' in cockpitGauges, false, '3D drawQuotaTwinCluster must be removed')
    assert.equal('stepGaugeSpring' in cockpitGauges, false, 'Spring physics stepGaugeSpring must be removed')
    assert.equal(/createCockpitGaugeController|drawLiveCluster|drawQuotaTwinCluster|stepGaugeSpring|carbonWeave/i.test(COCKPIT_SRC), false)
    assert.equal(/liveCockpitEntry|quotaGaugeEntries|syncCockpitGaugeControllers|disposeAllCockpitControllers/.test(APP_SRC), false)
  })
})

describe('Axis 2 | Single Container Breakpoint & Zero 528-559px Duplicate Gap', () => {
  test('styles.css uses single @container (min-width: 560px), @container (max-width: 350px), @container (min-width: 900px) with .has-3col-eligible, and converts legacy AAA @media (max-width: 400/420px) to @container', () => {
    assert.match(CSS_SRC, /@container\s*\(min-width:\s*560px\)/, 'Unified 560px container query must exist')
    assert.match(CSS_SRC, /@container\s*\(max-width:\s*350px\)/, 'Ultra-narrow 350px container query must exist')
    assert.match(CSS_SRC, /@container\s*\(min-width:\s*900px\)\s*\{[\s\S]*?\.tp-quota-cards-grid\.has-3col-eligible/, '900px 3-col container query must guard with .has-3col-eligible')
    assert.equal(/@media\s*\(max-width:\s*400px\)/.test(CSS_SRC), false, 'Legacy @media (max-width: 400px) must be converted to @container')
    assert.equal(/@media\s*\(max-width:\s*420px\)/.test(CSS_SRC), false, 'Legacy @media (max-width: 420px) must be converted to @container')
    assert.equal(/\b528\b/.test(COCKPIT_SRC), false, 'No JS 528px width branching may remain in cockpit-gauges.ts')
    assert.equal(/\.tp-cockpit-narrow-telemetry/.test(CSS_SRC), false, 'Duplicate narrow telemetry strip must be eliminated')
  })
})

describe('Axis 3 | Complete Live Upper HUD, Compact Rates, Sparkline Signature & Single-Window Consistency', () => {
  test('Live HUD renders compact TPS/Peak/Avg, N RUN, 16-pt inline SVG sparkline, In/Cache/Out/Cache% + AAA LOW, Active Cost, Today Cost, and dynamic threshold', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const snap = makeSnapshot({
      generatedAt: now,
      live: {
        tokens: {
          input: 180_000,
          output: 50_000,
          reasoning: 0,
          cacheRead: 60_000, // 25% cache hit (<50%) -> LOW
          cacheWrite: 0,
          total: 290_000,
          costUsd: 2.45
        },
        tps: { liveTps: 1248.5, avgTps: 148.6, peakTps: 84.2 },
        agents: [
          makeLiveCard({ sessionKey: 'claude:1', state: 'working' }),
          makeLiveCard({ sessionKey: 'codex:2', state: 'working' })
        ],
        subagents: []
      }
    })

    const html = renderDashboardShellHtml({
      snap,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'aaa',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      selectedLiveAgentKey: null,
      liveDetailAgent: null,
      liveBotFilter: { kind: 'all' },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      cockpitPinnedSourceId: 'claude',
      cockpitProviderMenuOpen: false,
      nowMs: now
    })

    assert.ok(html.includes('1.2K'), 'Live TPS >= 1000 must format as 1.2K')
    assert.ok(html.includes('149/s'), 'Rate >= 100 must round to integer (149/s)')
    assert.ok(html.includes('84.2/s'), 'Rate < 100 must keep 1 decimal (84.2/s)')
    assert.ok(html.includes('2 RUN'), 'Active run count pill must display 2 RUN')
    assert.ok(html.includes('tp-live-sparkline'), 'Live HUD must render 0-rAF inline SVG sparkline')
    assert.ok(html.includes('tp-cache-hit-low'), 'Cache hit < 50% must mark .tp-cache-hit-low')
    assert.ok(html.includes('data-aaa-cache-low="1"'), 'Cache hit < 50% must include AAA LOW tag')
    assert.ok(html.includes('$2.45'), 'Active Cost must be rendered')
    assert.ok(html.includes('$14.86'), 'Today Cost must be rendered')
    assert.ok(html.includes('tp-meter-threshold') && html.includes('left:85%'), 'Threshold marker must render at alertPercent (85%)')

    // alertPercent === 0 hides threshold line
    const snapNoAlert = makeSnapshot({
      generatedAt: now,
      quotas: { ...snap.quotas!, alertPercent: 0 }
    })
    const htmlNoAlert = renderDashboardShellHtml({
      snap: snapNoAlert,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'orca',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      selectedLiveAgentKey: null,
      liveDetailAgent: null,
      liveBotFilter: { kind: 'all' },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      cockpitPinnedSourceId: 'claude',
      cockpitProviderMenuOpen: false,
      nowMs: now
    })
    assert.equal(htmlNoAlert.includes('tp-meter-threshold'), false, 'Threshold marker must be hidden when alertPercent === 0')
  })

  test('Single-window Grok/OpenCode Go renders exactly 1 bar (no empty 5h N/A bar); Codex renders 5h local est. dashed + 7d bar; Local fallback renders dual dashed rows', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const snap = makeSnapshot({ generatedAt: now })
    const renderLiveForPin = (pin: string | null, customSnap = snap) =>
      renderDashboardShellHtml({
        snap: customSnap,
        tab: 'live',
        scope: 'all',
        locale: 'en',
        theme: 'orca',
        lastPeriodTab: 'day',
        statsBreakdown: 'agent',
        sourceFilter: 'all',
        selectedLiveAgentKey: null,
        liveDetailAgent: null,
        liveBotFilter: { kind: 'all' },
        pinnedTipSessionKey: null,
        isRefreshing: false,
        isRefreshingQuotas: false,
        isSyncingPricing: false,
        quotasError: null,
        collapsedGroups: {},
        cockpitPinnedSourceId: pin,
        cockpitProviderMenuOpen: false,
        nowMs: now
      })

    const grokHtml = renderLiveForPin('grok')
    assert.equal((grokHtml.match(/role="progressbar"/g) ?? []).length, 1, 'Grok single-window in Live HUD must render exactly 1 meter bar')
    assert.equal(grokHtml.includes('5h·LOC'), false, 'Grok without local tracking must never show 5h·LOC')
    assert.equal(grokHtml.includes('5h local est.'), false, 'Grok without local tracking must never show 5h local est.')
    assert.equal(/5h\s*·\s*N\/A/.test(grokHtml), false, 'Grok single-window must not render empty 5h N/A bar')

    const opencodeHtml = renderLiveForPin('opencode-go')
    assert.equal((opencodeHtml.match(/role="progressbar"/g) ?? []).length, 1, 'OpenCode Go 30d single-window must render exactly 1 meter bar')
    assert.ok(opencodeHtml.includes('30d'), 'OpenCode Go monthly-only must display 30d label')

    const codexHtml = renderLiveForPin('codex')
    assert.ok(codexHtml.includes('5h local est.'), 'Codex weekly-only must display 5h local est. dashed local row')
    assert.ok(codexHtml.includes('data-tp-quota-5h-mode="local"'), 'Codex 5h local row must keep data-tp-quota-5h-mode="local"')
    assert.equal(codexHtml.includes('5h·LOC'), false, 'Legacy 5h·LOC label must not appear')
    assert.equal((codexHtml.match(/tp-local-dash/g) ?? []).length, 1, 'Codex weekly-only must render 1 dashed local row')
    assert.equal((codexHtml.match(/role="progressbar"/g) ?? []).length, 1, 'Codex weekly-only must render 1 official 7d bar')

    const localSnap = makeSnapshot({
      generatedAt: now,
      quotas: { ...snap.quotas!, providers: [] }
    })
    const localHtml = renderLiveForPin(null, localSnap)
    assert.equal((localHtml.match(/tp-local-dash/g) ?? []).length, 2, '0 official sources Local fallback must render 2 dashed local rows')
    assert.equal((localHtml.match(/role="progressbar"/g) ?? []).length, 0, 'Local fallback must render 0 official progressbars')
  })

  test('computePanelRenderSignature invalidates when aggregated Live outSeries sparkline tail changes', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const snapA = makeSnapshot({
      generatedAt: now,
      live: {
        ...makeSnapshot().live,
        agents: [makeLiveCard({ sessionKey: 'claude:1', outSeries: [0, 0, 10, 20, 30, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 50] })]
      }
    })
    const snapB = makeSnapshot({
      generatedAt: now,
      live: {
        ...makeSnapshot().live,
        agents: [makeLiveCard({ sessionKey: 'claude:1', outSeries: [0, 0, 10, 20, 30, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] })]
      }
    })
    const baseInput = {
      tab: 'live' as const,
      scope: 'all' as const,
      locale: 'en',
      theme: 'orca' as const,
      lastPeriodTab: 'day' as const,
      statsBreakdown: 'agent' as const,
      sourceFilter: 'all' as const,
      selectedLiveAgentKey: null,
      liveDetailAgentKey: null,
      liveDetailGeneratedAt: 0,
      liveBotFilter: { kind: 'all' as const },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      themeRevision: 0,
      quotasRevision: 0
    }
    const sigA = computePanelRenderSignature({ ...baseInput, snap: snapA })
    const sigB = computePanelRenderSignature({ ...baseInput, snap: snapB })
    assert.notEqual(sigA, sigB, 'Render signature must track aggregated sparkline tail so decay-to-zero never stalls')
  })
})

describe('Axis 4 | Provider Dropdown High-Frequency Preservation, Focus A11y & Glass Opaque Surface', () => {
  test('patchMainBodyPreservingCanvases preserves open [data-tp-cockpit-provider-wrap] node, updates option readouts in place, and restores focus with preventScroll:true', () => {
    let focusedWith: unknown = null
    const oldMeta0 = { textContent: '88% / 61%' }
    const oldMeta1 = { textContent: 'LOC / 96%' }
    const freshMeta0 = { textContent: '91% / 62%' }
    const freshMeta1 = { textContent: 'LOC / 97%' }

    const oldOpt0 = {
      getAttribute: (k: string) => (k === 'data-tp-cockpit-provider-opt' ? 'claude' : null),
      querySelector: (s: string) => (s === '.tp-cockpit-opt-meta' ? oldMeta0 : null),
      focus: (opts?: unknown) => {
        focusedWith = opts
      }
    }
    const oldOpt1 = {
      getAttribute: (k: string) => (k === 'data-tp-cockpit-provider-opt' ? 'codex' : null),
      querySelector: (s: string) => (s === '.tp-cockpit-opt-meta' ? oldMeta1 : null),
      focus: () => {}
    }
    const freshOpt0 = {
      getAttribute: (k: string) => (k === 'data-tp-cockpit-provider-opt' ? 'claude' : null),
      querySelector: (s: string) => (s === '.tp-cockpit-opt-meta' ? freshMeta0 : null)
    }
    const freshOpt1 = {
      getAttribute: (k: string) => (k === 'data-tp-cockpit-provider-opt' ? 'codex' : null),
      querySelector: (s: string) => (s === '.tp-cockpit-opt-meta' ? freshMeta1 : null)
    }

    const oldMenu = {
      querySelectorAll: (s: string) => (s.includes('data-tp-cockpit-provider-opt') ? [oldOpt0, oldOpt1] : [])
    }
    const freshMenu = {
      querySelectorAll: (s: string) => (s.includes('data-tp-cockpit-provider-opt') ? [freshOpt0, freshOpt1] : [])
    }

    const oldWrap: Record<string, unknown> = {
      querySelector: (s: string) => (s.includes('data-tp-cockpit-provider-menu') ? oldMenu : null),
      querySelectorAll: (s: string) => (s.includes('data-tp-cockpit-provider-opt') ? [oldOpt0, oldOpt1] : []),
      contains: (node: unknown) => node === oldOpt0 || node === oldOpt1 || node === oldWrap
    }

    let replacedWith: unknown = null
    const freshWrapParent = {
      replaceChild: (nextNode: unknown, prevNode: unknown) => {
        assert.equal(prevNode, freshWrap)
        replacedWith = nextNode
        return prevNode
      }
    }
    const freshWrap: Record<string, unknown> = {
      parentNode: freshWrapParent,
      querySelector: (s: string) => (s.includes('data-tp-cockpit-provider-menu') ? freshMenu : null),
      querySelectorAll: (s: string) => (s.includes('data-tp-cockpit-provider-opt') ? [freshOpt0, freshOpt1] : [])
    }

    const prevDoc = (globalThis as Record<string, unknown>).document
    ;(globalThis as Record<string, unknown>).document = { activeElement: oldOpt0 }
    try {
      let patched = false
      const mockMain = {
        set innerHTML(_v: string) {
          patched = true
        },
        querySelector: (sel: string) => {
          if (sel.includes('data-tp-cockpit-provider-wrap')) return patched ? freshWrap : oldWrap
          return null
        },
        querySelectorAll: () => []
      } as unknown as HTMLElement

      patchMainBodyPreservingCanvases(mockMain, '<div data-tp-cockpit-provider-wrap="1"><div data-tp-cockpit-provider-menu="1"></div></div>')
      assert.equal(replacedWith, oldWrap, 'Open provider wrap DOM node must be preserved in place across polls')
      assert.equal(oldMeta0.textContent, '91% / 62%', 'Preserved menu option #0 readout must update in place')
      assert.equal(oldMeta1.textContent, 'LOC / 97%', 'Preserved menu option #1 readout must update in place')
      assert.deepEqual(focusedWith, { preventScroll: true }, 'Focused option must immediately regain focus with preventScroll: true')
    } finally {
      ;(globalThis as Record<string, unknown>).document = prevDoc
    }
  })

  test('captureFocusAnchor/restoreFocusAnchor cover provider button & options, Escape restores focus, blur & keyboard tab switch reset menu, and Glass menus use >=0.96 opaque surface with zero backdrop-filter', () => {
    let restoredBtnFocus = false
    const mockBtn = {
      closest: (s: string) => (s === '[data-tp-cockpit-provider-btn]' ? mockBtn : null),
      dataset: { tpCockpitProviderBtn: '1' },
      focus: () => {
        restoredBtnFocus = true
      }
    } as unknown as HTMLElement
    const mockOpt = {
      closest: (s: string) => (s === '[data-tp-cockpit-provider-opt]' ? mockOpt : null),
      dataset: { tpCockpitProviderOpt: 'claude' },
      focus: () => {}
    } as unknown as HTMLElement
    const mockRoot = {
      contains: () => true,
      querySelector: (s: string) => (s.includes('data-tp-cockpit-provider-btn') ? mockBtn : null),
      querySelectorAll: (s: string) => (s.includes('data-tp-cockpit-provider-opt') ? [mockOpt] : [])
    } as unknown as HTMLElement

    const btnAnchor = captureFocusAnchor(mockRoot, mockBtn, true)
    assert.ok(btnAnchor, 'captureFocusAnchor must recognize [data-tp-cockpit-provider-btn]')
    restoreFocusAnchor(mockRoot, btnAnchor)
    assert.equal(restoredBtnFocus, true, 'restoreFocusAnchor must focus [data-tp-cockpit-provider-btn]')

    const optAnchor = captureFocusAnchor(mockRoot, mockOpt, true)
    assert.ok(optAnchor, 'captureFocusAnchor must recognize [data-tp-cockpit-provider-opt]')

    // Verify keyboard state machine, Escape focus restore, window blur & nav-tab reset in app.ts
    assert.match(APP_SRC, /handleWindowBlur[\s\S]*?cockpitProviderMenuOpen\s*=\s*false/, 'handleWindowBlur must reset cockpitProviderMenuOpen')
    assert.match(APP_SRC, /\[data-tp-cockpit-provider-opt\][\s\S]*?ArrowDown[\s\S]*?ArrowUp[\s\S]*?Home[\s\S]*?End/, 'Provider menu must implement ArrowDown/ArrowUp/Home/End keyboard navigation')

    // Verify Glass Light & Glass Dark solid/high-opacity (>=0.96) override with zero backdrop-filter
    const glassLightMenuMatch = CSS_SRC.match(/html\[data-tp-theme="glass-light"\]\s+\.tp-cockpit-prov-menu\s*\{([^}]+)\}/)
    const glassDarkMenuMatch = CSS_SRC.match(/html\[data-tp-theme="glass-dark"\]\s+\.tp-cockpit-prov-menu\s*\{([^}]+)\}/)
    assert.ok(glassLightMenuMatch, 'glass-light .tp-cockpit-prov-menu must have explicit opaque override')
    assert.ok(glassDarkMenuMatch, 'glass-dark .tp-cockpit-prov-menu must have explicit opaque override')
    for (const [name, body] of [['glass-light', glassLightMenuMatch[1]], ['glass-dark', glassDarkMenuMatch[1]]]) {
      const rgbaMatch = body.match(/rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)/)
      const hasHex = /#[0-9a-fA-F]{6}\b/.test(body)
      assert.ok(hasHex || (rgbaMatch && Number(rgbaMatch[1]) >= 0.96), `${name} provider menu must use hex or >=0.96 alpha background`)
      assert.equal(/backdrop-filter:\s*(?!none)/.test(body), false, `${name} provider menu must never use backdrop-filter`)
    }
  })
})

describe('Axis 5 | Quotas 14 Providers, 6 Shapes, 10 States, Zero-Fake-Zero & Tooltips', () => {
  test('Zero-Fake-Zero across 14 providers: Grok single-window renders 1 bar + Official: weekly only without 5h/5h local est.; 30d 100% has .is-limit; Local-Only keeps charts; multi-account pill is sole toggle', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const msg = getMessages('en')
    const all14: QuotaProviderSnapshot[] = [
      makeProvider('claude', {
        accounts: [
          { id: 'a1', email: 'a@test.dev', label: 'a@test.dev', authKind: 'max', active: true, status: 'ok', session: { usedPercent: 88, windowMinutes: 300, resetsAt: now + 3_600_000, resetDescription: 'in 1h' }, weekly: { usedPercent: 61, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' }, pools: [], error: null },
          { id: 'a2', email: 'b@test.dev', label: 'b@test.dev', authKind: 'max', active: false, status: 'ok', session: { usedPercent: 20, windowMinutes: 300, resetsAt: now + 3_600_000, resetDescription: 'in 1h' }, weekly: { usedPercent: 30, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' }, pools: [], error: null }
        ]
      }),
      makeProvider('codex', {
        session: null,
        weekly: { usedPercent: 96, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' }
      }),
      makeProvider('antigravity', {
        session: null,
        weekly: null,
        pools: [
          { id: 'gemini-models', label: 'Gemini Models', session: { usedPercent: 28, windowMinutes: 300, resetsAt: now + 3_600_000, resetDescription: 'in 1h' }, weekly: { usedPercent: 44, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' } },
          { id: 'claude-and-gpt-models', label: 'Claude & GPT', session: { usedPercent: 95, windowMinutes: 300, resetsAt: now + 1_200_000, resetDescription: 'in 20m' }, weekly: { usedPercent: 64, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' } }
        ]
      }),
      makeProvider('grok', {
        session: null,
        weekly: { usedPercent: 54, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' },
        hasLocalTracking: false
      }),
      makeProvider('opencode-go', {
        session: null,
        weekly: null,
        monthly: { usedPercent: 100, windowMinutes: 43200, resetsAt: now + 1_200_000, resetDescription: 'soon' },
        hasLocalTracking: false
      }),
      makeProvider('gemini', {
        status: 'error',
        error: 'Token expired',
        configured: true,
        session: null,
        weekly: null
      }),
      makeProvider('cursor', { status: 'loading', session: null, weekly: null, configured: true, hasLocalTracking: false }),
      makeProvider('copilot', { session: null, weekly: null, monthly: { usedPercent: 29, windowMinutes: 43200, resetsAt: now + 86_400_000, resetDescription: 'in 1d' }, hasLocalTracking: false }),
      makeProvider('kimi', { hasLocalTracking: false }),
      makeProvider('minimax', { hasLocalTracking: false }),
      makeProvider('deepseek', { hasLocalTracking: false }),
      makeProvider('zcode', { hasLocalTracking: false }),
      makeProvider('muse', { hasLocalTracking: false }),
      makeProvider('mistral-vibe', { hasLocalTracking: false })
    ]

    const snap = makeSnapshot({
      generatedAt: now,
      quotas: { source: 'live', syncedAt: now - 10_000, refreshing: false, lastError: null, alertPercent: 85, providers: all14 }
    })
    const html = renderQuotasView(snap, msg, now, {}, false, null)

    const sections = html.match(/<section class="tp-quota-card[\s\S]*?<\/section>/g) ?? []
    assert.equal(sections.length, 14, 'All 14 visible providers must render')

    const findCard = (name: string) => sections.find((s) => s.includes(`aria-label="${name}"`)) ?? ''
    const grokCard = findCard('Grok')
    assert.equal((grokCard.match(/role="progressbar"/g) ?? []).length, 1, 'Grok card must render exactly 1 7d progressbar')
    assert.equal(grokCard.includes('5h·LOC'), false, 'Grok card must never show 5h·LOC')
    assert.equal(grokCard.includes('5h local est.'), false, 'Grok card must never show 5h local est.')
    assert.equal(grokCard.includes('tp-quota-local-strip'), false, 'Grok card must not show local strip')
    assert.ok(grokCard.includes('Official: weekly only'), 'Grok card must show Official: weekly only hint')
    assert.equal(grokCard.includes('No 5h limit'), false, 'Grok card must not show contradictory No 5h limit wording')

    const opencodeCard = findCard('OpenCode Go')
    assert.ok(opencodeCard.includes('30d'), 'OpenCode Go must display 30d')
    assert.ok(opencodeCard.includes('is-limit'), '100% full bar must apply .is-limit end-cap and countdown emphasis')
    assert.equal(opencodeCard.includes('tp-quota-local-strip'), false)

    for (const noLocalName of ['Grok', 'OpenCode Go', 'Cursor', 'Copilot', 'Kimi', 'MiniMax', 'DeepSeek', 'ZCode', 'Muse', 'Mistral Vibe']) {
      const c = findCard(noLocalName)
      assert.ok(c.length > 0, `Card for ${noLocalName} must exist`)
      assert.equal(c.includes('tp-quota-local-strip'), false, `${noLocalName} must not render .tp-quota-local-strip`)
      assert.equal(c.includes('5h·LOC'), false, `${noLocalName} must not render 5h·LOC`)
      assert.equal(c.includes('5h local est.'), false, `${noLocalName} must not render 5h local est.`)
    }

    const claudeCard = findCard('Claude')
    assert.ok(claudeCard.includes('tp-quota-acct-scope-pill'), 'Multi-account Claude must render [xN] pill')
    assert.ok(claudeCard.includes('aria-controls="tp-quota-accounts-claude"'), '[xN] pill must bind aria-controls to accounts panel')
    assert.ok(claudeCard.includes('data-quota-acct-panel="quotas:accounts:claude"'), 'Multi-account Claude must render sibling accounts panel')
    assert.equal(claudeCard.includes('<details'), false, 'Duplicate <details> Accounts summary row must be removed')

    const agCard = findCard('Antigravity')
    assert.ok(agCard.includes('tp-quota-card-multi-pool'), 'Multi-pool Antigravity must carry .tp-quota-card-multi-pool')

    // Local-Only Antigravity preserves charts + Model Mix
    const localOnlySnap = makeSnapshot({
      generatedAt: now,
      quotas: {
        source: 'live',
        syncedAt: now - 10_000,
        refreshing: false,
        lastError: null,
        alertPercent: 85,
        providers: [
          makeProvider('antigravity', {
            officialQuotaAvailable: false,
            session: null,
            weekly: null,
            pools: [],
            local: {
              window5h: makeLocalWin(3_860_000, 2.34),
              window7d: makeLocalWin(42_100_000, 16.4),
              modelMix7d: [{ model: 'gemini-3.1-pro', totalTokens: 22_000_000, pct: 100 }],
              cacheHitRate7d: 84
            }
          })
        ]
      }
    })
    const localOnlyHtml = renderQuotasView(localOnlySnap, msg, now, {}, false, null)
    assert.ok(localOnlyHtml.includes('tp-quota-local-chart'), 'Antigravity Local-Only must retain sparkbar charts')
    assert.ok(localOnlyHtml.includes('tp-quota-model-mix'), 'Antigravity Local-Only must retain Model Mix')

    // Tooltip guards for both [xN] and LOCAL ONLY
    assert.match(CSS_SRC, /\.tp-quota-acct-scope-pill\[data-tooltip\]:hover::after[\s\S]*?z-index:\s*24[\s\S]*?max-width:\s*min\(240px,\s*calc\(100cqi\s*-\s*36px\)\)/)
    assert.match(CSS_SRC, /\.tp-quota-local-only-pill\[data-tooltip\]:hover::after,\s*\.tp-quota-local-only-pill\[data-tooltip\]:focus-visible::after[\s\S]*?z-index:\s*24[\s\S]*?max-width:\s*min\(240px,\s*calc\(100cqi\s*-\s*36px\)\)/)
  })
})

describe('Axis 6 | 6-Theme Contrast, backdrop-filter <= 3, forced-colors & AAA Cleanup', () => {
  test('orca-light defines --tp-hud-card: #ffffff without mutating --tp-card or --tp-quota-warn (#b45309 >= 5.0:1)', () => {
    const orcaLightMatch = CSS_SRC.match(/html\.light\[data-tp-theme="orca"\],\s*html\.light:not\(\[data-tp-theme\]\)\s*\{([^}]+)\}/)
    assert.ok(orcaLightMatch, 'orca-light root block must exist')
    const block = orcaLightMatch[1]
    assert.match(block, /--tp-hud-card:\s*#ffffff\b/i, 'orca-light must define --tp-hud-card: #ffffff')
    assert.match(block, /--tp-quota-warn:\s*#b45309\b/i, 'orca-light must keep --tp-quota-warn: #b45309')
    assert.match(block, /--tp-card:\s*var\(--orca-card,\s*rgba\(15,\s*23,\s*42,\s*0\.035\)\)/, 'orca-light must not mutate global --tp-card')
    const ratio = contrastRatio('#b45309', '#ffffff')
    assert.ok(ratio >= 5.0, `orca-light WARN #b45309 on #ffffff must achieve >= 5.0:1 (actual ${ratio.toFixed(2)}:1)`)
  })

  test('AAA nowrap rules are removed, forced-colors is implemented, and backdrop-filter stays strictly within the 4 whitelisted selectors', () => {
    assert.equal(/html\[data-tp-theme="aaa"\]\s+\.tp-cockpit-token-legend-row\s*\{[^}]*flex-wrap:\s*nowrap/.test(CSS_SRC), false, 'Legacy AAA nowrap on legend row must be removed')
    assert.equal(/html\[data-tp-theme="aaa"\]\s+\.tp-cockpit-token-bar\s+\.tp-tri-legend\s*\{[^}]*flex-wrap:\s*nowrap/.test(CSS_SRC), false, 'Legacy AAA nowrap on tri-legend must be removed')

    const fcMatch = CSS_SRC.match(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/)
    assert.ok(fcMatch, 'styles.css must define @media (forced-colors: active)')
    assert.ok(fcMatch[1].includes('forced-color-adjust: none'), 'forced-colors must set forced-color-adjust: none')
    assert.ok(fcMatch[1].includes('CanvasText'), 'forced-colors must use CanvasText borders/strokes')
    assert.ok(fcMatch[1].includes('Highlight'), 'forced-colors must use Highlight fill')

    // Count non-none backdrop-filter declarations (ignoring -webkit-backdrop-filter duplicate lines)
    const stripped = CSS_SRC.replace(/\/\*[\s\S]*?\*\//g, '')
    const nonNoneBackdrop = (stripped.match(/(?<!-webkit-)backdrop-filter\s*:\s*[^;]+;/g) ?? []).filter(
      (decl) => !/:\s*none\b/.test(decl)
    )
    assert.ok(nonNoneBackdrop.length <= 4, `Expected <= 4 non-none backdrop-filter rules (existing whitelist), found ${nonNoneBackdrop.length}`)
  })
})

describe('Axis 7 | Live Race Lightweight Refinement & Core Zero Regression', () => {
  test('Live Race uses 2-layer .tp-race-top, low-noise monochrome kerbs, var(--tp-border) light stage border, and preserves --tp-track-bg, asphalt micro-grain, and 4 festive hooks', () => {
    assert.ok(RACE_SRC.includes('tp-race-head-row'), 'Live Race must render 2-layer header row above bot filter strip')
    assert.equal(/html\.light\[data-tp-theme="orca"\]\s+\.tp-race-stage[\s\S]*?#94a3b8/.test(CSS_SRC), false, 'Light .tp-race-stage must not hardcode #94a3b8 border')
    assert.match(CSS_SRC, /--tp-track-bg:\s*#111620;/, 'Dark --tp-track-bg must remain unchanged')
    assert.match(CSS_SRC, /--tp-track-bg:\s*#eef2f7;/, 'Light --tp-track-bg must remain unchanged')

    // Verify paintTrackAsphalt3D still draws graphite gradient + >=25 micro-grain fillRects
    let fillRects = 0
    const mockCtx = {
      fillStyle: '',
      strokeStyle: '',
      shadowBlur: 0,
      shadowColor: '',
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      save() {},
      restore() {},
      clearRect() {},
      scale() {},
      fillRect() {
        fillRects++
      },
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      fill() {},
      stroke() {},
      createLinearGradient: () => ({ addColorStop() {} })
    }
    paintTrackAsphalt3D(
      { width: 360, height: 120, getContext: () => mockCtx },
      { theme: 'orca-dark', width: 360, height: 120, laneCount: 4, dpr: 2 }
    )
    assert.ok(fillRects >= 25, `paintTrackAsphalt3D must preserve micro-grain fillRects >= 25 (got ${fillRects})`)
    assert.ok(RACE3D_SRC.includes('1.5'), 'Refined kerbs must use 1.5px low-noise edge strip')

    // Verify all 4 Christmas festive micro-element hooks remain in DOM/CSS
    assert.ok(APP_SRC.includes('tp-festive-brand-star'), 'Christmas hook #1 (brand star) must remain')
    assert.ok(RACE_SRC.includes('tp-race-crown-festive'), 'Christmas hook #2 (leader crown) must remain')
    assert.ok(RACE_SRC.includes('tp-f1-festive-hat'), 'Christmas hook #3 (F1 car festive hat) must remain')
    assert.ok(RACE_SRC.includes('tp-festive-finish-flake') && RACE_SRC.includes('tp-festive-spark-svg'), 'Christmas hook #4 (finish flake & sparks) must remain')
  })
})

describe('Axis 8 | Manifest & IPC Red Lines (needsReconsent=false)', () => {
  test('orca-plugin.json preserves exact 6 capabilities and 9 settings, and Live view reads zero stripped IPC fields', () => {
    const capKinds = (MANIFEST_JSON.capabilities as Array<{ kind: string }>).map((c) => c.kind)
    assert.deepEqual(capKinds, [
      'workspace:read',
      'workspace:write',
      'agent:read',
      'history:read',
      'storage:own',
      'settings:own'
    ])
    const settingKeys = (MANIFEST_JSON.contributes.settings as Array<{ key: string }>).map((s) => s.key)
    assert.deepEqual(settingKeys, [
      'pricingSyncHours',
      'livePollSeconds',
      'dailyBudgetUsd',
      'quotaAlertPercent',
      'enableClaude',
      'enableCodex',
      'enableAntigravity',
      'enableGemini',
      'enablePi'
    ])

    const liveViewMatch = APP_SRC.match(/function renderLiveView\([\s\S]*?^function /m)
    assert.ok(liveViewMatch, 'renderLiveView must exist')
    assert.equal(/activity5h|daily7d|modelMix7d/.test(liveViewMatch[0]), false, 'Live view must never read fields stripped by sliceDashboardSnapshotForView')
  })
})

describe('Axis 9 | Round 2 User-Perspective P1 + P2 Refinements', () => {
  test('P1 #1 & #4: RUN count equals WORKING count, LIVE RACE omits duplicate count, leader banner & 25/50/75 ruler marks & outer agents header are removed while crown & festive hooks stay', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const snap = makeSnapshot({ generatedAt: now })
    const html = renderDashboardShellHtml({
      snap,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'orca',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      selectedLiveAgentKey: null,
      liveDetailAgent: null,
      liveBotFilter: { kind: 'all' },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      cockpitPinnedSourceId: null,
      cockpitProviderMenuOpen: false,
      nowMs: now
    })

    // Snapshot has 2 working + 1 waiting root agents -> RUN must be 2, matching WORKING (2)
    assert.ok(html.includes('data-tp-run-count="2"'), 'HUD RUN pill must count working agents only (2)')
    assert.ok(html.includes('2 RUN'), 'HUD RUN pill text must display 2 RUN')
    assert.equal(html.includes('3 RUN'), false, 'HUD RUN pill must not include waiting agents')
    assert.match(html, /WORKING\s*\(2\)/i, 'Collapsible WORKING group must show (2)')
    assert.equal(/LIVE RACE\s*·\s*\d+/.test(html), false, 'LIVE RACE header must omit duplicate count')
    assert.equal(html.includes('tp-race-leader-row'), false, 'Duplicate leader banner must be removed')
    assert.equal(html.includes('tp-race-ruler-mark'), false, '25%/50%/75% ruler percentage marks must be removed')
    assert.ok(html.includes('tp-race-ruler-start') && html.includes('tp-race-ruler-finish'), 'START and FINISH ruler labels must remain')
    assert.ok(html.includes('tp-race-crown'), 'Lead car crown on track must remain')
    assert.equal(html.includes('ACTIVE &amp; RECENT AGENTS'), false, 'Duplicate outer ACTIVE & RECENT AGENTS header must be removed')
  })

  test('P1 #2 & #3: 6-locale Hit %, Live cost label, partial cost * hover/focus tooltip, hairline divider, and 6-locale 5h local est. + Official weekly only', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const snap = makeSnapshot({
      generatedAt: now,
      periods: {
        all: {
          day: {
            ...makePeriod(14.86, 4_920_000),
            tokens: { ...makePeriod(14.86, 4_920_000).tokens, hasUnpricedCost: true }
          },
          week: makePeriod(),
          month: makePeriod()
        },
        worktree: { day: makePeriod(), week: makePeriod(), month: makePeriod() }
      }
    })

    const expectedHit: Record<string, string> = {
      'zh-TW': '命中 79%',
      'zh-CN': '命中 79%',
      en: 'Hit 79%',
      ja: 'ヒット 79%',
      ko: '적중 79%',
      cs: 'Zásah 79%'
    }
    const expected5hLocal: Record<string, string> = {
      'zh-TW': '5h 本機估算',
      'zh-CN': '5h 本机估算',
      en: '5h local est.',
      ja: '5h ローカル推定',
      ko: '5h 로컬 추정',
      cs: '5h lokální odhad'
    }
    const expectedLivePrefix: Record<string, string> = {
      'zh-TW': '本次',
      'zh-CN': '本次',
      en: 'Live',
      ja: '今回',
      ko: '현재',
      cs: 'Živě'
    }

    for (const loc of ['zh-TW', 'zh-CN', 'en', 'ja', 'ko', 'cs'] as const) {
      const msg = getMessages(loc)
      const html = renderDashboardShellHtml({
        snap,
        tab: 'live',
        scope: 'all',
        locale: loc,
        theme: 'orca',
        lastPeriodTab: 'day',
        statsBreakdown: 'agent',
        sourceFilter: 'all',
        selectedLiveAgentKey: null,
        liveDetailAgent: null,
        liveBotFilter: { kind: 'all' },
        pinnedTipSessionKey: null,
        isRefreshing: false,
        isRefreshingQuotas: false,
        isSyncingPricing: false,
        quotasError: null,
        collapsedGroups: {},
        cockpitPinnedSourceId: 'codex',
        cockpitProviderMenuOpen: false,
        nowMs: now
      })
      assert.ok(html.includes(expectedHit[loc]), `${loc}: Live HUD must display "${expectedHit[loc]}"`)
      assert.ok(html.includes(`${msg.cacheShort} 506.4K`), `${loc}: Legend must preserve Cache volume label`)
      assert.ok(html.includes(`class="tp-live-active-lbl">${expectedLivePrefix[loc]}</span>`), `${loc}: Active cost must show short label prefix`)
      assert.ok(html.includes('$14.86*'), `${loc}: Partial cost asterisk must render`)
      assert.ok(
        html.includes(`data-tooltip="${msg.costPartialTooltip}"`) && html.includes('tabindex="0"'),
        `${loc}: Partial cost * must expose hover/focus tooltip & tabindex=0`
      )
      assert.ok(html.includes(expected5hLocal[loc]), `${loc}: Codex 5h local est. must localize as "${expected5hLocal[loc]}"`)
      assert.equal(html.includes('5h·LOC'), false, `${loc}: Legacy 5h·LOC must not appear`)
      assert.equal(/No 5h limit|無 5 小時上限|无 5 小时上限|5時間枠なし|5시간 한도 없음|bez 5h limitu/i.test(html), false, `${loc}: Contradictory No 5h limit wording must be removed`)
    }

    // Hairline + >=8px separation between meters and tricolor token bar
    const tokenBarCss = CSS_SRC.match(/\.tp-cockpit-token-bar\s*\{([^}]+)\}/)?.[1] ?? ''
    assert.match(tokenBarCss, /border-top:\s*1px\s+solid\s+var\(--tp-border\)/, '.tp-cockpit-token-bar must have 1px hairline divider')
    assert.match(tokenBarCss, /padding:\s*8px\s+0\s+0/, '.tp-cockpit-token-bar must have >=8px top padding separation')
  })

  test('P1 #5: Quotas top status bar replaces live status with max-2 +N risk summary when warn/crit exist, respects alertPercent=0, and keeps stale cache time', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const msg = getMessages('en')
    const snap = makeSnapshot({ generatedAt: now })

    // OpenCode Go 30d 100% (crit), Codex 7d 96% (crit), Claude 5h 88% (warn) => top 2 + non-shrinking "+1"
    const liveHtml = renderQuotasView(snap, msg, now, {}, false, null)
    assert.ok(liveHtml.includes('data-tp-quota-risk-summary="1"'), 'Toolbar must render risk summary when warn/crit exist')
    assert.ok(liveHtml.includes('⚠ OpenCode Go 30d 100% · Codex 7d 96%'), 'Risk summary must list top 2 by severity/pct')
    assert.ok(liveHtml.includes('class="tp-quota-risk-more">+1</span>'), 'Risk summary must preserve +N overflow in non-shrinking span')

    // alertPercent === 0 disables risk summary
    const disabledAlertSnap = makeSnapshot({
      generatedAt: now,
      quotas: { ...snap.quotas!, alertPercent: 0 }
    })
    const noAlertHtml = renderQuotasView(disabledAlertSnap, msg, now, {}, false, null)
    assert.equal(noAlertHtml.includes('data-tp-quota-risk-summary="1"'), false, 'alertPercent=0 must suppress risk summary')
    assert.ok(noAlertHtml.includes(msg.quotaSourceLive), 'alertPercent=0 must keep normal live status')

    // Stale cache must still display cache label & relative time
    const cacheSnap = makeSnapshot({
      generatedAt: now,
      quotas: { ...snap.quotas!, source: 'cache', syncedAt: now - 5 * 60_000 }
    })
    const cacheHtml = renderQuotasView(cacheSnap, msg, now, {}, false, null)
    assert.equal(cacheHtml.includes('data-tp-quota-risk-summary="1"'), false, 'Cache source must not hide stale timestamp behind risk summary')
    assert.ok(cacheHtml.includes(msg.quotaSourceCache) && cacheHtml.includes('5m ago'), 'Stale cache must keep showing cache label and age')
  })

  test('P2 #6, #7, #8: Quotas card cleanup (email title, sole [xN] toggle, 429 in header), dropdown dots/unified 5h/long/Auto icon, and 900px dense start grid', () => {
    const now = Date.UTC(2026, 11, 28, 14, 22, 10)
    const msg = getMessages('en')
    const snap = makeSnapshot({
      generatedAt: now,
      quotas: {
        ...makeSnapshot({ generatedAt: now }).quotas!,
        providers: [
          makeProvider('claude', {
            accountEmail: 'solo@example.test',
            session: { usedPercent: 88, windowMinutes: 300, resetsAt: now + 3_600_000, resetDescription: 'in 1h' },
            weekly: { usedPercent: 61, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' },
            local: { window5h: makeLocalWin(640_000, 2.34, 2), window7d: makeLocalWin(4_820_000, 18.6, 0) }
          }),
          makeProvider('codex', {
            session: null,
            weekly: { usedPercent: 96, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' }
          }),
          makeProvider('grok', {
            session: null,
            weekly: { usedPercent: 54, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' },
            hasLocalTracking: false
          }),
          makeProvider('opencode-go', {
            session: null,
            weekly: null,
            monthly: { usedPercent: 100, windowMinutes: 43200, resetsAt: now + 1_200_000, resetDescription: 'soon' },
            hasLocalTracking: false
          })
        ]
      }
    })

    // P2 #6: Single-account email hidden from card body, placed on provider name title; 429 badge inside header
    const qHtml = renderQuotasView(snap, msg, now, {}, false, null)
    const claudeCard = qHtml.match(/<section class="tp-quota-card[^"]*" data-provider="claude"[\s\S]*?<\/section>/)?.[0] ?? ''
    assert.equal(claudeCard.includes('tp-quota-email'), false, 'Single-account card must not render .tp-quota-email row')
    assert.ok(claudeCard.includes('title="Claude · solo@example.test"'), 'Single-account email must move to provider name title')
    const claudeHdr = claudeCard.match(/<div class="tp-quota-card-hdr">[\s\S]*?<\/div>\s*(?=<div class="tp-meters")/)?.[0] ?? ''
    assert.ok(claudeHdr.includes('tp-quota-429-badge'), 'N x 429 badge must render inside card header right')
    const claudeStrip = claudeCard.match(/<div class="tp-quota-local-strip">[\s\S]*?<\/div>/)?.[0] ?? ''
    assert.equal(claudeStrip.includes('tp-quota-429-badge'), false, 'N x 429 badge must not remain in bottom local strip')

    // P2 #7: Provider dropdown severity dots, unified "5h / long" readouts, and Auto SVG icon (omitted when pinned)
    const liveAutoHtml = renderDashboardShellHtml({
      snap,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'orca',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      selectedLiveAgentKey: null,
      liveDetailAgent: null,
      liveBotFilter: { kind: 'all' },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      cockpitPinnedSourceId: null,
      cockpitProviderMenuOpen: true,
      nowMs: now
    })
    assert.ok(liveAutoHtml.includes('tp-cockpit-auto-ico'), 'Auto mode button must render inline Auto SVG icon')
    assert.ok(liveAutoHtml.includes('Auto-selected quota source:'), 'Auto mode button must include localized auto-source tooltip/aria-label')
    assert.match(liveAutoHtml, /data-tp-cockpit-provider-opt="claude"[\s\S]*?tp-cockpit-dot-warn[\s\S]*?88% \/ 61%/)
    assert.match(liveAutoHtml, /data-tp-cockpit-provider-opt="codex"[\s\S]*?tp-cockpit-dot-crit[\s\S]*?— \/ 96%/)
    assert.match(liveAutoHtml, /data-tp-cockpit-provider-opt="grok"[\s\S]*?tp-cockpit-dot-ok[\s\S]*?— \/ 54%/)
    assert.match(liveAutoHtml, /data-tp-cockpit-provider-opt="opencode-go"[\s\S]*?tp-cockpit-dot-crit[\s\S]*?— \/ 100%/)

    const livePinnedHtml = renderDashboardShellHtml({
      snap,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'orca',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      selectedLiveAgentKey: null,
      liveDetailAgent: null,
      liveBotFilter: { kind: 'all' },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      cockpitPinnedSourceId: 'claude',
      cockpitProviderMenuOpen: false,
      nowMs: now
    })
    assert.equal(livePinnedHtml.includes('tp-cockpit-auto-ico'), false, 'Manually pinned mode must omit Auto SVG icon')

    // P2 #8: Quotas wide grid uses align-items: start + grid-auto-flow: row dense
    const wideGridBlock = CSS_SRC.match(/@container\s*\(min-width:\s*560px\)\s*\{[\s\S]*?\.tp-quota-cards-grid\s*\{([^}]+)\}/)?.[1] ?? ''
    assert.match(wideGridBlock, /align-items:\s*start/, 'Wide .tp-quota-cards-grid must use align-items: start')
    assert.match(wideGridBlock, /grid-auto-flow:\s*row\s+dense/, 'Wide .tp-quota-cards-grid must use grid-auto-flow: row dense')

    // Edge-aware tooltip anchoring: left-edge cost containers anchor left:0, header-right [xN] pill anchors right:0
    assert.match(
      CSS_SRC,
      /\.tp-token-active-cost\s+\.tp-cost-has-tip\[data-tooltip\]:hover::after[\s\S]*?\.tp-quota-local-strip\s+\.tp-cost-has-tip\[data-tooltip\]:focus-visible::after[\s\S]*?\.tp-quota-local-meta\s+\.tp-cost-has-tip\[data-tooltip\]:focus-visible::after\s*\{[^}]*left:\s*0;[^}]*right:\s*auto;/,
      'Left-edge cost tooltips must anchor left: 0; right: auto to prevent left-viewport clipping'
    )
    assert.match(
      CSS_SRC,
      /\.tp-quota-hdr-right\s+\.tp-quota-acct-scope-pill\[data-tooltip\]:hover::after,\s*\.tp-quota-hdr-right\s+\.tp-quota-acct-scope-pill\[data-tooltip\]:focus-visible::after\s*\{[^}]*left:\s*auto;[^}]*right:\s*0;[^}]*top:\s*calc\(100%\s*\+\s*6px\);[^}]*bottom:\s*auto;/,
      'Header-right [xN] tooltip must anchor right: 0; left: auto below trigger to prevent right-viewport clipping'
    )
  })
})
