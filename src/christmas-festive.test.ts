import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  applyFestiveStateToDocument,
  initBrowserPanel,
  isChristmasFestivePeriod,
  msUntilChristmasFestiveEnd,
  PANEL_THEMES,
  renderDashboardShellHtml,
  THEME_STORAGE_KEY
} from './panel/app'
import { getMessages } from './panel/i18n'
import {
  buildActiveRaceSquads,
  type FinishingRacerEntry,
  renderF1CarSvg,
  renderSessionRaceTrackHtml
} from './panel/race'
import type { DashboardSnapshot, LiveAgentCard, PanelTheme, PeriodSummary } from './protocol'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CSS_PATH = path.join(__dirname, 'panel', 'styles.css')
const HTML_PATH = path.join(__dirname, 'panel', 'index.html')
const MANIFEST_PATH = path.join(__dirname, '..', 'orca-plugin.json')
const CHANGELOG_PATH = path.join(__dirname, '..', 'CHANGELOG.md')

function extractCssBlock(css: string, selectorHeader: string): string {
  const start = css.indexOf(selectorHeader)
  assert.ok(start >= 0, `Missing CSS block: ${selectorHeader}`)
  const open = css.indexOf('{', start)
  assert.ok(open >= 0, `Missing opening brace for ${selectorHeader}`)
  let depth = 0
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}') {
      depth--
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  throw new Error(`Unclosed CSS block: ${selectorHeader}`)
}

function makeEmptyPeriod(): PeriodSummary {
  return {
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0 },
    tps: { liveTps: 0, avgTps: 0, peakTps: 0 },
    previousTotalTokens: null,
    deltaPercent: null,
    buckets: [],
    byAgent: [],
    byModel: [],
    byProject: [],
    byBot: []
  }
}

function makeLiveCard(overrides: Partial<LiveAgentCard> = {}): LiveAgentCard {
  const key = overrides.sessionKey ?? 'claude:lead-1'
  return {
    id: key,
    sessionKey: key,
    terminalId: 'term-1',
    agent: 'claude',
    providerLabel: 'Anthropic',
    modelLabel: 'claude-sonnet-4-6',
    reasoningLevels: ['high'],
    title: 'Winter GP sprint',
    projectName: 'orca-token-used',
    workspaceName: 'feat-xmas',
    workspacePath: '/repo/orca-token-used',
    state: 'working',
    liveOutRate: 62,
    liveInRate: 120,
    updatedAt: Date.UTC(2026, 11, 25, 12, 0, 0),
    tps: { liveTps: 62, avgTps: 45, peakTps: 80 },
    sparkline: [20, 42, 62],
    outSeries: [0, 30, 50, 62],
    inSeries: [0, 40, 80, 120],
    tokens: {
      input: 4000,
      output: 1200,
      reasoning: 0,
      cacheRead: 2000,
      cacheWrite: 0,
      total: 7200,
      costUsd: 0.42
    },
    ...overrides
  }
}

function makeMinimalSnapshot(theme: PanelTheme = 'orca'): DashboardSnapshot {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0)
  return {
    generatedAt: now,
    workspace: {
      id: 'ws-1',
      project: 'orca-token-used',
      name: 'feat-xmas',
      branch: 'wilsonliu123/feat-xmas-winter-gp',
      path: '/repo/orca-token-used'
    },
    theme,
    live: {
      tokens: { input: 4000, output: 1200, reasoning: 0, cacheRead: 2000, cacheWrite: 0, total: 7200, costUsd: 0.42 },
      tps: { liveTps: 62, avgTps: 45, peakTps: 80 },
      agents: [makeLiveCard()],
      subagents: []
    },
    sessions: [],
    sessionsAll: [],
    periods: {
      all: { day: makeEmptyPeriod(), week: makeEmptyPeriod(), month: makeEmptyPeriod() },
      worktree: { day: makeEmptyPeriod(), week: makeEmptyPeriod(), month: makeEmptyPeriod() }
    },
    pricing: { source: 'builtin', syncedAt: null, modelCount: 100, lastError: null }
  }
}

describe('Christmas Festive Micro-Elements (Local Timezone & Auto-Expiry)', () => {
  test('isChristmasFestivePeriod & msUntilChristmasFestiveEnd enforce exact local 12/24 00:00..12/25 23:59:59.999 boundaries', () => {
    const dec23End = new Date(2026, 11, 23, 23, 59, 59, 999)
    const dec24Start = new Date(2026, 11, 24, 0, 0, 0, 0)
    const dec24Noon = new Date(2026, 11, 24, 12, 30, 0, 0)
    const dec25Noon = new Date(2026, 11, 25, 12, 0, 0, 0)
    const dec25LastMs = new Date(2026, 11, 25, 23, 59, 59, 999)
    const dec26Start = new Date(2026, 11, 26, 0, 0, 0, 0)
    const jan1 = new Date(2027, 0, 1, 0, 0, 0, 0)
    const nov25 = new Date(2026, 10, 25, 12, 0, 0, 0)

    assert.equal(isChristmasFestivePeriod(dec23End), false)
    assert.equal(isChristmasFestivePeriod(dec24Start), true)
    assert.equal(isChristmasFestivePeriod(dec24Noon), true)
    assert.equal(isChristmasFestivePeriod(dec25Noon), true)
    assert.equal(isChristmasFestivePeriod(dec25LastMs), true)
    assert.equal(isChristmasFestivePeriod(dec26Start), false)
    assert.equal(isChristmasFestivePeriod(jan1), false)
    assert.equal(isChristmasFestivePeriod(nov25), false)
    assert.equal(isChristmasFestivePeriod(new Date(Number.NaN)), false)

    // Exact remaining milliseconds until local Dec 26 00:00:00.000
    assert.equal(msUntilChristmasFestiveEnd(dec23End), null)
    assert.equal(msUntilChristmasFestiveEnd(dec26Start), null)
    assert.equal(msUntilChristmasFestiveEnd(dec25LastMs), 1)
    assert.equal(msUntilChristmasFestiveEnd(new Date(2026, 11, 25, 23, 59, 59, 0)), 1000)
    assert.equal(
      msUntilChristmasFestiveEnd(dec24Start),
      new Date(2026, 11, 26, 0, 0, 0, 0).getTime() - dec24Start.getTime()
    )
    assert.equal(
      msUntilChristmasFestiveEnd(dec25Noon),
      new Date(2026, 11, 26, 0, 0, 0, 0).getTime() - dec25Noon.getTime()
    )
  })

  test('initBrowserPanel schedules a single midnight expiry setTimeout, handles early jitter, and removes data-tp-festive seamlessly at 12/26 00:00 without reload', () => {
    const prevWindow = (globalThis as Record<string, unknown>).window
    const prevDocument = (globalThis as Record<string, unknown>).document
    const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage
    const prevSetTimeout = globalThis.setTimeout
    const prevClearTimeout = globalThis.clearTimeout

    const attrs = new Map<string, string>()
    const dataset: Record<string, string> = {}
    const docListeners = new Map<string, Array<(ev: unknown) => void>>()
    const winListeners = new Map<string, Array<(ev: unknown) => void>>()

    const docEl = {
      lang: 'en',
      dataset,
      classList: { toggle: () => false },
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v)
      },
      removeAttribute: (k: string) => {
        attrs.delete(k)
      },
      getAttribute: (k: string) => attrs.get(k) ?? null
    }

    const appEl = {
      id: 'app',
      innerHTML: '',
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
      contains: () => false
    }

    const scheduledTimers: Array<{ id: number; fn: () => void; delay: number; cleared: boolean; fired: boolean }> = []
    let nextTimerId = 1

    const pendingTimers = () => scheduledTimers.filter((t) => !t.cleared && !t.fired)

    const mockDoc = {
      hidden: false,
      activeElement: null,
      hasFocus: () => false,
      documentElement: docEl,
      getElementById: (id: string) => (id === 'app' ? appEl : null),
      querySelector: () => null,
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = docListeners.get(ev) ?? []
        list.push(fn)
        docListeners.set(ev, list)
      },
      removeEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = docListeners.get(ev)
        if (list) docListeners.set(ev, list.filter((f) => f !== fn))
      }
    }

    const mockWin = {
      matchMedia: () => ({ matches: false }),
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = winListeners.get(ev) ?? []
        list.push(fn)
        winListeners.set(ev, list)
      },
      removeEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = winListeners.get(ev)
        if (list) winListeners.set(ev, list.filter((f) => f !== fn))
      }
    }

    let currentNow = new Date(2026, 11, 25, 23, 59, 55, 0) // 5 seconds before midnight

    try {
      ;(globalThis as Record<string, unknown>).document = mockDoc
      ;(globalThis as Record<string, unknown>).window = mockWin
      ;(globalThis as Record<string, unknown>).localStorage = {
        getItem: (k: string) => (k === THEME_STORAGE_KEY ? 'orca' : null),
        setItem: () => {}
      }
      ;(globalThis as Record<string, unknown>).setTimeout = ((fn: () => void, delay?: number) => {
        const entry = { id: nextTimerId++, fn, delay: Number(delay ?? 0), cleared: false, fired: false }
        scheduledTimers.push(entry)
        return entry.id
      }) as unknown as typeof setTimeout
      ;(globalThis as Record<string, unknown>).clearTimeout = ((id: number) => {
        const found = scheduledTimers.find((t) => t.id === id)
        if (found) found.cleared = true
      }) as unknown as typeof clearTimeout

      initBrowserPanel({ now: () => currentNow })

      // Active on Dec 25 23:59:55 -> data-tp-festive="1" and single 5000ms timer scheduled
      assert.equal(attrs.get('data-tp-festive'), '1')
      assert.equal(dataset.tpFestive, '1')
      assert.equal(pendingTimers().length, 1, 'Must schedule exactly one midnight expiry timeout')
      assert.equal(pendingTimers()[0].delay, 5000)

      // Simulate 1ms early OS timer jitter at 23:59:59.999 -> stays active and re-arms 1ms timer
      currentNow = new Date(2026, 11, 25, 23, 59, 59, 999)
      const firstTimer = pendingTimers()[0]
      firstTimer.fired = true
      firstTimer.fn()
      assert.equal(attrs.get('data-tp-festive'), '1')
      assert.equal(pendingTimers().length, 1)
      assert.equal(pendingTimers()[0].delay, 1)

      // Advance clock across local midnight to 12/26 00:00:00.000 and fire the re-armed timeout
      currentNow = new Date(2026, 11, 26, 0, 0, 0, 0)
      const secondTimer = pendingTimers()[0]
      secondTimer.fired = true
      secondTimer.fn()

      // Immediately stripped with zero residual attribute and zero pending timers
      assert.equal(attrs.has('data-tp-festive'), false)
      assert.equal('tpFestive' in dataset, false)
      assert.equal(pendingTimers().length, 0)

      // Visibility wake-up during Dec 24 re-enables and schedules single timer, then clears on pagehide
      currentNow = new Date(2026, 11, 24, 10, 0, 0, 0)
      for (const fn of docListeners.get('visibilitychange') ?? []) fn({})
      assert.equal(attrs.get('data-tp-festive'), '1')
      assert.equal(pendingTimers().length, 1)

      // pagehide clears timer cleanly
      for (const fn of winListeners.get('pagehide') ?? []) fn({})
      assert.equal(pendingTimers().length, 0)

      // Direct applyFestiveStateToDocument check for non-festive date
      assert.equal(applyFestiveStateToDocument(new Date(2026, 11, 26, 0, 0, 0, 0)), false)
      assert.equal(attrs.has('data-tp-festive'), false)
    } finally {
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
      globalThis.setTimeout = prevSetTimeout
      globalThis.clearTimeout = prevClearTimeout
    }
  })

  test('renders reindeer antler crown for leader, wind-swept Santa hat for active non-leader main cars, and zero festive headgear on wingmen or blocked cars', () => {
    const leader = makeLiveCard({ sessionKey: 'claude:leader', title: 'Leader', state: 'working', liveOutRate: 90 })
    const runner2 = makeLiveCard({ sessionKey: 'codex:runner2', agent: 'codex', title: 'Runner 2', state: 'working', liveOutRate: 50 })
    const blocked = makeLiveCard({ sessionKey: 'gemini:blocked', agent: 'gemini', title: 'Blocked', state: 'blocked', liveOutRate: 0 })
    const subagent = makeLiveCard({
      sessionKey: 'codex:sub-1',
      agent: 'codex',
      parentSessionKey: 'codex:runner2',
      title: 'Wingman',
      state: 'working',
      liveOutRate: 12
    })

    const built = buildActiveRaceSquads([leader, runner2, blocked], [subagent])
    const html = renderSessionRaceTrackHtml(
      built.squads,
      built.mascotByKey,
      (r) => `${r.toFixed(1)} tok/s`,
      getMessages('en')
    )

    const extractRunner = (key: string): string => {
      const idx = html.indexOf(`data-race-agent-key="${key}"`)
      assert.ok(idx >= 0, `Missing runner ${key}`)
      const nextIdx = html.indexOf('data-race-agent-key="', idx + 1)
      return nextIdx >= 0 ? html.slice(idx, nextIdx) : html.slice(idx)
    }

    const leaderBlock = extractRunner('claude:leader')
    const runner2Block = extractRunner('codex:runner2')
    const blockedBlock = extractRunner('gemini:blocked')

    // Leader has reindeer-antler crown variant AND does NOT wear the Santa hat
    assert.ok(leaderBlock.includes('tp-race-crown'), 'Leader must have crown')
    assert.ok(leaderBlock.includes('tp-race-crown-default'), 'Leader must preserve default crown SVG')
    assert.ok(leaderBlock.includes('tp-race-crown-festive'), 'Leader must include festive reindeer-antler crown SVG')
    assert.equal(leaderBlock.includes('tp-f1-festive-hat'), false, 'Leader must not wear Santa hat on top of antler crown')

    // Non-leader active main car wears Santa hat; its wingman mini-car does NOT
    const runner2LeadPart = runner2Block.slice(runner2Block.indexOf('tp-race-train-lead'))
    const runner2WingPart = runner2Block.slice(0, runner2Block.indexOf('tp-race-train-lead'))
    assert.ok(runner2LeadPart.includes('tp-f1-festive-hat'), 'Active non-leader main car must include Santa hat')
    assert.equal(runner2WingPart.includes('tp-f1-festive-hat'), false, 'Subagent wingman mini-car must NEVER include Santa hat')

    // Blocked car has NEITHER crown NOR Santa hat (Fail-Clean)
    assert.equal(blockedBlock.includes('tp-race-crown'), false, 'Blocked car must not have crown')
    assert.equal(blockedBlock.includes('tp-f1-festive-hat'), false, 'Blocked car must not wear Santa hat')

    // Direct renderF1CarSvg small=true guard & coordinate bounds check (x: 12.2..18.4, y: 2.0..8.0)
    const mascot = built.mascotByKey.get('codex:runner2')!
    const smallSvg = renderF1CarSvg(mascot, 'tp-race-duckling-svg', { small: true, slot: 2 })
    assert.equal(smallSvg.includes('tp-f1-festive-hat'), false)

    const mainSvg = renderF1CarSvg(mascot, 'tp-race-mascot', { small: false, slot: 2, festiveHat: true })
    assert.ok(mainSvg.includes('<g class="tp-f1-festive-hat"'))
    assert.ok(mainSvg.includes('var(--tp-festive-hat'))
    assert.ok(mainSvg.includes('var(--tp-festive-trim'))
    assert.ok(mainSvg.includes('var(--tp-festive-outline'))

    const pomMatch = mainSvg.match(/tp-f1-festive-hat-pom" cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/)
    assert.ok(pomMatch, 'Pom-pom circle must exist')
    const [, pomCx, pomCy, pomR] = pomMatch.map(Number)
    assert.ok(pomCx - pomR >= 12.19 && pomCx + pomR <= 18.41, 'Pom-pom X must stay within 12.2..18.4')
    assert.ok(pomCy - pomR >= 4.21 && pomCy + pomR <= 8.0, 'Pom-pom Y must clear rear tire (y<=4.2) and stay <= 8.0')

    const trimMatch = mainSvg.match(/tp-f1-festive-hat-trim" x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/)
    assert.ok(trimMatch, 'Trim rect must exist')
    const [, trimX, trimY, trimW, trimH] = trimMatch.map(Number)
    assert.ok(trimX >= 12.2 && trimX + trimW <= 18.41, 'Trim X must stay within 12.2..18.4')
    assert.ok(trimY >= 2.0 && trimY + trimH <= 8.0, 'Trim Y must stay within 2.0..8.0')

    // Finish ruler snowflake present next to finish flag
    assert.ok(html.includes('tp-festive-finish-flake'), 'Finish ruler must include festive ice crystal marker')

    // Finish flash phase includes 3 crystal SVGs inside the first 3 sparks (and preserves 5 .tp-race-spark nodes)
    const finishingEntry: FinishingRacerEntry = {
      squad: built.squads[0],
      mascot: built.mascotByKey.get('claude:leader')!,
      slot: 1,
      startPct: 72,
      laneIndex: 0,
      startedAtMs: 1000,
      reducedMotion: false
    }
    const flashHtml = renderSessionRaceTrackHtml(
      [],
      new Map(),
      (r) => `${r.toFixed(1)} tok/s`,
      getMessages('en'),
      { kind: 'all' },
      null,
      [finishingEntry],
      1700
    )
    assert.equal((flashHtml.match(/class="tp-race-spark"/g) ?? []).length, 5)
    assert.equal((flashHtml.match(/tp-festive-spark-svg/g) ?? []).length, 3, 'Must embed exactly 3 festive crystal spark SVGs')

    // Reduced motion finishing emits 0 sparks
    const reducedEntry: FinishingRacerEntry = { ...finishingEntry, reducedMotion: true }
    const reducedHtml = renderSessionRaceTrackHtml(
      [],
      new Map(),
      (r) => `${r.toFixed(1)} tok/s`,
      getMessages('en'),
      { kind: 'all' },
      null,
      [reducedEntry],
      1200
    )
    assert.equal(reducedHtml.includes('tp-festive-spark-svg'), false)
  })

  test('renders brand emblem micro-star, adds zero theme menu toggles, and leaves Quotas/Stats/Sessions cards free of festive hooks', () => {
    assert.deepEqual([...PANEL_THEMES], ['orca', 'glass-light', 'glass-dark', 'terminal', 'aaa'])
    const snap = makeMinimalSnapshot('orca')
    for (const tab of ['live', 'sessions', 'day', 'quotas'] as const) {
      const html = renderDashboardShellHtml({
        snap,
        tab,
        lastPeriodTab: 'day',
        statsBreakdown: 'agent',
        scope: 'all',
        sourceFilter: 'all',
        sessionsScope: 'worktree',
        sessionsSort: 'newest',
        locale: 'en',
        theme: 'orca',
        themeMenuOpen: true,
        selectedLiveAgentKey: null,
        liveDetailAgent: null,
        liveBotFilter: { kind: 'all' },
        pinnedTipSessionKey: null,
        isRefreshing: false,
        isRefreshingQuotas: false,
        isSyncingPricing: false,
        quotasError: null,
        collapsedGroups: {}
      })
      assert.ok(html.includes('tp-festive-brand-star'), `${tab}: header brand emblem must include festive star SVG`)
      // Theme menu must still have exactly 5 options (zero festive toggle)
      assert.equal((html.match(/data-theme-option="/g) ?? []).length, 5)
      if (tab !== 'live') {
        const mainIdx = html.indexOf('<main class="tp-main">')
        const mainHtml = html.slice(mainIdx)
        assert.equal(mainHtml.includes('tp-festive-'), false, `${tab}: non-Live main content must have zero festive DOM`)
      }
    }
  })

  test('verifies 5-theme festive color matrix (Terminal wireframe, AAA zero red), zero new backdrop-filter/blur, and manifest semver matching CHANGELOG with 6 capabilities', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    const indexHtml = fs.readFileSync(HTML_PATH, 'utf8')
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'))

    const rootBlock = extractCssBlock(css, ':root {')
    const orcaLightBlock = extractCssBlock(css, 'html.light[data-tp-theme="orca"],')
    const glassLightBlock = extractCssBlock(css, 'html[data-tp-theme="glass-light"] {')
    const glassDarkBlock = extractCssBlock(css, 'html[data-tp-theme="glass-dark"] {')
    const terminalBlock = extractCssBlock(css, 'html[data-tp-theme="terminal"] {')
    const aaaBlock = extractCssBlock(css, 'html[data-tp-theme="aaa"] {')

    // Orca Dark
    assert.ok(rootBlock.includes('--tp-festive-hat: #e05245;'))
    assert.ok(rootBlock.includes('--tp-festive-trim: #f8fafc;'))
    assert.ok(rootBlock.includes('--tp-festive-outline: #141923;'))
    assert.ok(rootBlock.includes('--tp-festive-gold: #fde68a;'))

    // Glass Dark
    assert.ok(glassDarkBlock.includes('--tp-festive-hat: #e05245;'))
    assert.ok(glassDarkBlock.includes('--tp-festive-trim: #f8fafc;'))
    assert.ok(glassDarkBlock.includes('--tp-festive-outline: rgba(5, 9, 20, 0.72);'))
    assert.ok(glassDarkBlock.includes('--tp-festive-gold: #fde68a;'))

    // Orca Light & Glass Light
    for (const blk of [orcaLightBlock, glassLightBlock]) {
      assert.ok(blk.includes('--tp-festive-hat: #b8332a;'))
      assert.ok(blk.includes('--tp-festive-trim: #ffffff;'))
      assert.ok(blk.includes('--tp-festive-outline: rgba(15, 23, 42, 0.26);'))
      assert.ok(blk.includes('--tp-festive-gold: #92400e;'))
    }

    // Terminal wireframe Easter egg
    assert.ok(terminalBlock.includes('--tp-festive-hat: #0d141b;'))
    assert.ok(terminalBlock.includes('--tp-festive-trim: #39ff88;'))
    assert.ok(terminalBlock.includes('--tp-festive-outline: #39ff88;'))
    assert.ok(terminalBlock.includes('--tp-festive-gold: #5ce1ff;'))
    assert.ok(css.includes('html[data-tp-theme="terminal"] .tp-f1-festive-hat-body'))

    // AAA high-contrast (ZERO RED!)
    assert.ok(aaaBlock.includes('--tp-festive-hat: #000000;'))
    assert.ok(aaaBlock.includes('--tp-festive-trim: #ffffff;'))
    assert.ok(aaaBlock.includes('--tp-festive-outline: #7dd3fc;'))
    assert.ok(aaaBlock.includes('--tp-festive-gold: #ffd60a;'))
    assert.equal(aaaBlock.includes('#e05245'), false)
    assert.equal(aaaBlock.includes('#b8332a'), false)

    // Zero new feGaussianBlur in index.html (only the 1 pre-existing lg-edge-refract filter)
    assert.equal((indexHtml.match(/<feGaussianBlur/g) ?? []).length, 1)

    // Manifest version is valid semver matching latest CHANGELOG heading, and still exactly 6 capabilities
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
    const changelog = fs.readFileSync(CHANGELOG_PATH, 'utf8')
    const latestChangelogVersion = changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m)?.[1]
    assert.equal(manifest.version, latestChangelogVersion)
    assert.equal(manifest.capabilities.length, 6)
  })
})
