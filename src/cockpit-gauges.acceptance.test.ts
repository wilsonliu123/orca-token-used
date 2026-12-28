import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { initBrowserPanel, PANEL_THEMES, renderDashboardShellHtml, THEME_STORAGE_KEY } from './panel/app'
import { getMessages, type SupportedLocale } from './panel/i18n'
import type {
  DashboardSnapshot,
  LiveAgentCard,
  LocalQuotaUsageWindow,
  PanelTheme,
  PeriodSummary,
  QuotaProviderKind,
  QuotaProviderSnapshot,
  QuotasSnapshot
} from './protocol'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const COCKPIT_MODULE_PATH = path.join(__dirname, 'panel', 'cockpit-gauges.ts')
const CSS_PATH = path.join(__dirname, 'panel', 'styles.css')
const HTML_PATH = path.join(__dirname, 'panel', 'index.html')
const I18N_PATH = path.join(__dirname, 'panel', 'i18n.ts')
const APP_PATH = path.join(__dirname, 'panel', 'app.ts')
const RACE_PATH = path.join(__dirname, 'panel', 'race.ts')
const WORKER_PATH = path.join(__dirname, 'worker.ts')
const PROTOCOL_PATH = path.join(__dirname, 'protocol.ts')
const MANIFEST_PATH = path.join(REPO_ROOT, 'orca-plugin.json')

// ============================================================================
// Locked Public Contract Types for src/panel/cockpit-gauges.ts
// ============================================================================

type CockpitGaugeSeverity = 'ok' | 'warn' | 'crit'
type CockpitWindowMode = 'percent' | 'local'
type CockpitVisualThemeId =
  | 'orca-dark'
  | 'orca-light'
  | 'glass-dark'
  | 'glass-light'
  | 'terminal'
  | 'aaa'

interface CockpitGaugeWindowReading {
  mode: CockpitWindowMode
  percent: number | null
  valueNorm: number
  severity: CockpitGaugeSeverity
  localTag: 'LOC' | null
  localTokens: number
  localCostUsd: number
  resetsAt: number | null
  resetDescription: string | null
}

interface CockpitGaugeSourceOption {
  id: string
  provider: QuotaProviderKind | 'local'
  poolId: string | null
  label: string
  hasOfficialQuota: boolean
  isActive: boolean
  pressurePercent: number
  window5h: CockpitGaugeWindowReading
  window7d: CockpitGaugeWindowReading
}

interface ResolvedLiveQuotaGaugeSource {
  sourceId: string
  provider: QuotaProviderKind | 'local'
  poolId: string | null
  label: string
  pinned: boolean
  fellBackToAuto: boolean
  mode: 'official' | 'local'
  pressurePercent: number
  window5h: CockpitGaugeWindowReading
  window7d: CockpitGaugeWindowReading
  availableSources: CockpitGaugeSourceOption[]
}

interface GaugeSpringOptions {
  wn?: number
  damping?: number
  min?: number
  max?: number
}

interface GaugeSpringStepResult {
  value: number
  velocity: number
  settled: boolean
}

interface CockpitGaugeTargets {
  tps: number
  q5: number
  q7: number
}

interface CockpitGaugeControllerOptions {
  canvas: HTMLCanvasElement
  mode?: 'live' | 'quota'
  theme?: PanelTheme
  isLight?: boolean
  prefersReducedMotion?: boolean
  onFrame?: (state: CockpitGaugeTargets) => void
}

interface CockpitGaugeController {
  setTargets(next: Partial<CockpitGaugeTargets>): void
  setVisualConfig(next: { theme?: PanelTheme; isLight?: boolean; prefersReducedMotion?: boolean }): void
  renderNow(): void
  getCurrentValues(): CockpitGaugeTargets
  isAnimating(): boolean
  dispose(): void
}

interface CockpitThemePalette {
  id: CockpitVisualThemeId
  isLight: boolean
  isTerminal: boolean
  isAAA: boolean
  useFaceplateTexture: boolean
  glassGlare: number
  useShadows: boolean
  needleWidthScale: number
  showTextStatusTags: boolean
  bg: string
  dialCenter: string
  dialEdge: string
  fg: string
  muted: string
  accent: string
  ok: string
  warn: string
  crit: string
  local: string
  needleColor: string
}

interface CockpitGaugesModule {
  resolveLiveQuotaGaugeSource: (
    snapshot: DashboardSnapshot | null | undefined,
    pinnedSourceId?: string | null
  ) => ResolvedLiveQuotaGaugeSource
  classifyCockpitGaugeSeverity: (
    percent: number,
    mode?: CockpitWindowMode,
    alertPercent?: number | null
  ) => CockpitGaugeSeverity
  computeCockpitNeedleAngleDeg: (percent: number, startDeg?: number, endDeg?: number) => number
  stepGaugeSpring: (
    cur: number,
    vel: number,
    target: number,
    dt: number,
    options?: GaugeSpringOptions
  ) => GaugeSpringStepResult
  createCockpitGaugeController: (options: CockpitGaugeControllerOptions) => CockpitGaugeController
  resolveCockpitThemePalette: (theme: PanelTheme, isLight?: boolean) => CockpitThemePalette
  formatCockpitAaaStatusTag: (
    mode: CockpitWindowMode,
    severity: CockpitGaugeSeverity
  ) => 'OK' | 'WARN' | 'CRIT' | 'LOCAL'
}

const COCKPIT_MODULE_SPECIFIER = './panel/cockpit-gauges'
const COCKPIT_MODULE_TS_SPECIFIER = './panel/cockpit-gauges.ts'

async function loadCockpitGauges(): Promise<CockpitGaugesModule> {
  try {
    return (await import(COCKPIT_MODULE_SPECIFIER)) as CockpitGaugesModule
  } catch (firstErr) {
    try {
      return (await import(COCKPIT_MODULE_TS_SPECIFIER)) as CockpitGaugesModule
    } catch {
      const reason = firstErr instanceof Error ? firstErr.message : String(firstErr)
      assert.fail(
        `Expected src/panel/cockpit-gauges.ts to exist and export the cockpit gauges API (${reason})`
      )
    }
  }
}

// ============================================================================
// Typed Test Fixtures (distinct non-default values)
// ============================================================================

function makeEmptyPeriod(dayCost = 14.75, dayTokens = 4_920_000): PeriodSummary {
  return {
    tokens: {
      input: Math.round(dayTokens * 0.28),
      output: Math.round(dayTokens * 0.14),
      reasoning: 0,
      cacheRead: Math.round(dayTokens * 0.58),
      cacheWrite: 0,
      total: dayTokens,
      costUsd: dayCost
    },
    tps: { liveTps: 0, avgTps: 41.8, peakTps: 186.4 },
    previousTotalTokens: 3_810_000,
    deltaPercent: 29.1,
    buckets: [],
    byAgent: [],
    byModel: [],
    byProject: [],
    byBot: []
  }
}

function makeLocalWindow(totalTokens: number, costUsd: number, turnCount = 19): LocalQuotaUsageWindow {
  const inputTokens = Math.round(totalTokens * 0.31)
  const outputTokens = Math.round(totalTokens * 0.17)
  const cacheReadTokens = Math.max(0, totalTokens - inputTokens - outputTokens)
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    reasoningTokens: 0,
    cacheReadTokens,
    cacheWriteTokens: 0,
    costUsd,
    turnCount,
    sessionCount: 3,
    rateLimitHits: 0
  }
}

function makeLiveCard(overrides: Partial<LiveAgentCard> & { sessionKey: string }): LiveAgentCard {
  const now = Date.UTC(2026, 11, 28, 14, 22, 10)
  return {
    id: overrides.sessionKey,
    terminalId: 'term-41',
    agent: 'claude',
    providerLabel: 'Anthropic',
    modelLabel: 'claude-sonnet-4-6',
    reasoningLevels: ['high'],
    state: 'working',
    title: 'Telemetry cockpit verification',
    projectName: 'orca-token-used',
    workspaceName: 'tp-3d-cockpit',
    workspacePath: '/repo/orca-token-used',
    botName: 'Valkyrie',
    updatedAt: now,
    tps: { liveTps: 63.4, avgTps: 42.1, peakTps: 174.5 },
    sparkline: [24, 38, 51, 63.4],
    outSeries: [12, 29, 48, 63.4],
    inSeries: [31, 44, 52, 39],
    liveOutRate: 63.4,
    liveInRate: 39,
    tokens: {
      input: 42_600,
      output: 18_400,
      reasoning: 0,
      cacheRead: 78_900,
      cacheWrite: 0,
      total: 139_900,
      costUsd: 2.86
    },
    ...overrides
  }
}

function makeQuotaProvider(
  provider: QuotaProviderKind,
  overrides: Partial<QuotaProviderSnapshot> = {}
): QuotaProviderSnapshot {
  const now = Date.UTC(2026, 11, 28, 14, 22, 10)
  const labelMap: Record<QuotaProviderKind, string> = {
    claude: 'Claude',
    codex: 'Codex',
    antigravity: 'Antigravity'
  }
  return {
    provider,
    label: labelMap[provider],
    status: 'ok',
    error: null,
    accountEmail: `${provider}@telemetry.test`,
    authKind: 'oauth',
    session: {
      usedPercent: 47,
      windowMinutes: 300,
      resetsAt: now + 2 * 3_600_000 + 19 * 60_000,
      resetDescription: 'in 2h 19m'
    },
    weekly: {
      usedPercent: 58,
      windowMinutes: 10080,
      resetsAt: now + 4 * 86_400_000 + 5 * 3_600_000,
      resetDescription: 'in 4d 5h'
    },
    pools: [],
    resetCredits: null,
    accounts: [],
    updatedAt: now - 45_000,
    officialQuotaAvailable: true,
    local: {
      window5h: makeLocalWindow(480_000, 3.19, 17),
      window7d: makeLocalWindow(5_240_000, 34.8, 142)
    },
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  const now = overrides.generatedAt ?? Date.UTC(2026, 11, 28, 14, 22, 10)
  const defaultQuotas: QuotasSnapshot = {
    source: 'live',
    syncedAt: now - 30_000,
    refreshing: false,
    lastError: null,
    alertPercent: 85,
    providers: [
      makeQuotaProvider('claude', {
        session: {
          usedPercent: 62,
          windowMinutes: 300,
          resetsAt: now + 138 * 60_000,
          resetDescription: 'in 2h 18m'
        },
        weekly: {
          usedPercent: 41,
          windowMinutes: 10080,
          resetsAt: now + 102 * 3_600_000,
          resetDescription: 'in 4d 6h'
        },
        local: {
          window5h: makeLocalWindow(1_440_000, 3.19, 28),
          window7d: makeLocalWindow(18_600_000, 34.8, 210)
        }
      }),
      makeQuotaProvider('codex', {
        session: null,
        weekly: {
          usedPercent: 78,
          windowMinutes: 10080,
          resetsAt: now + 62 * 3_600_000,
          resetDescription: 'in 2d 14h'
        },
        local: {
          window5h: makeLocalWindow(420_000, 2.1, 14),
          window7d: makeLocalWindow(8_900_000, 19.4, 118)
        }
      }),
      makeQuotaProvider('antigravity', {
        session: null,
        weekly: null,
        pools: [
          {
            id: 'claude-and-gpt-models',
            label: 'Claude & GPT',
            session: {
              usedPercent: 91,
              windowMinutes: 300,
              resetsAt: now + 48 * 60_000,
              resetDescription: 'in 48m'
            },
            weekly: {
              usedPercent: 67,
              windowMinutes: 10080,
              resetsAt: now + 122 * 3_600_000,
              resetDescription: 'in 5d 2h'
            }
          },
          {
            id: 'gemini-models',
            label: 'Gemini Models',
            session: {
              usedPercent: 34,
              windowMinutes: 300,
              resetsAt: now + 221 * 60_000,
              resetDescription: 'in 3h 41m'
            },
            weekly: {
              usedPercent: 52,
              windowMinutes: 10080,
              resetsAt: now + 122 * 3_600_000,
              resetDescription: 'in 5d 2h'
            }
          }
        ],
        local: {
          window5h: makeLocalWindow(1_120_000, 2.4, 21),
          window7d: makeLocalWindow(11_400_000, 26.1, 165)
        }
      })
    ]
  }

  return {
    generatedAt: now,
    workspace: {
      id: 'ws-cockpit-7',
      project: 'orca-token-used',
      name: 'tp-3d-cockpit',
      branch: 'feat/3d-racing-cockpit-gauges',
      path: '/repo/orca-token-used'
    },
    pricing: { source: 'online', syncedAt: now - 60_000, modelCount: 158, lastError: null },
    live: {
      tokens: {
        input: 42_600,
        output: 18_400,
        reasoning: 0,
        cacheRead: 78_900,
        cacheWrite: 0,
        total: 139_900,
        costUsd: 2.86
      },
      tps: { liveTps: 86.4, avgTps: 42.1, peakTps: 186.0 },
      agents: [
        makeLiveCard({ sessionKey: 'claude:cockpit-1', agent: 'claude', liveOutRate: 86.4, state: 'working' })
      ],
      subagents: []
    },
    sessions: [],
    sessionsAll: [],
    periods: {
      all: { day: makeEmptyPeriod(12.4, 4_820_000), week: makeEmptyPeriod(81.5, 31_200_000), month: makeEmptyPeriod(214.9, 98_400_000) },
      worktree: { day: makeEmptyPeriod(4.3, 1_410_000), week: makeEmptyPeriod(29.8, 9_700_000), month: makeEmptyPeriod(77.2, 26_100_000) }
    },
    quotas: defaultQuotas,
    ...overrides
  }
}

// ============================================================================
// Lightweight Structural DOM + 2D Canvas Test Harness
// ============================================================================

interface MockCanvas2DContext {
  drawCount: number
  drawnTexts: string[]
  fillStyle: unknown
  strokeStyle: unknown
  lineWidth: number
  lineCap: string
  lineJoin: string
  globalAlpha: number
  shadowColor: string
  shadowBlur: number
  shadowOffsetX: number
  shadowOffsetY: number
  font: string
  textAlign: string
  textBaseline: string
  save: () => void
  restore: () => void
  scale: (x: number, y: number) => void
  translate: (x: number, y: number) => void
  rotate: (angle: number) => void
  setTransform: (...args: number[]) => void
  resetTransform: () => void
  beginPath: () => void
  closePath: () => void
  moveTo: (x: number, y: number) => void
  lineTo: (x: number, y: number) => void
  arc: (...args: unknown[]) => void
  ellipse: (...args: unknown[]) => void
  rect: (x: number, y: number, w: number, h: number) => void
  roundRect: (...args: unknown[]) => void
  clip: () => void
  fill: () => void
  stroke: () => void
  fillRect: (x: number, y: number, w: number, h: number) => void
  strokeRect: (x: number, y: number, w: number, h: number) => void
  clearRect: (x: number, y: number, w: number, h: number) => void
  fillText: (text: string, x: number, y: number) => void
  strokeText: (text: string, x: number, y: number) => void
  measureText: (text: string) => { width: number }
  createLinearGradient: () => { addColorStop: () => void }
  createRadialGradient: () => { addColorStop: () => void }
  createConicGradient: () => { addColorStop: () => void }
  createPattern: () => Record<string, unknown>
}

function createMockCanvasContext(): MockCanvas2DContext {
  const grad = () => ({ addColorStop: () => {} })
  const ctx: MockCanvas2DContext = {
    drawCount: 0,
    drawnTexts: [],
    fillStyle: '#000000',
    strokeStyle: '#ffffff',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save: () => {},
    restore: () => {},
    scale: () => {},
    translate: () => {},
    rotate: () => {},
    setTransform: () => {},
    resetTransform: () => {},
    beginPath: () => {},
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arc: () => {
      ctx.drawCount++
    },
    ellipse: () => {
      ctx.drawCount++
    },
    rect: () => {},
    roundRect: () => {},
    clip: () => {},
    fill: () => {
      ctx.drawCount++
    },
    stroke: () => {
      ctx.drawCount++
    },
    fillRect: () => {
      ctx.drawCount++
    },
    strokeRect: () => {
      ctx.drawCount++
    },
    clearRect: () => {},
    fillText: (text: string) => {
      ctx.drawCount++
      ctx.drawnTexts.push(String(text))
    },
    strokeText: (text: string) => {
      ctx.drawCount++
      ctx.drawnTexts.push(String(text))
    },
    measureText: (text: string) => ({ width: String(text).length * 7 }),
    createLinearGradient: grad,
    createRadialGradient: grad,
    createConicGradient: grad,
    createPattern: () => ({})
  }
  return ctx
}

interface MockDomNode {
  tagName: string
  id: string
  className: string
  attrs: Record<string, string>
  dataset: Record<string, string>
  styleProps: Record<string, string>
  style: Record<string, unknown> & {
    setProperty: (k: string, v: string) => void
    getPropertyValue: (k: string) => string
  }
  classList: {
    add: (...cls: string[]) => void
    remove: (...cls: string[]) => void
    toggle: (cls: string, force?: boolean) => boolean
    contains: (cls: string) => boolean
  }
  parent: MockDomNode | null
  parentNode: MockDomNode | null
  parentElement: MockDomNode | null
  children: MockDomNode[]
  firstElementChild: MockDomNode | null
  firstChild: MockDomNode | null
  isConnected: boolean
  innerHTML: string
  textContent: string
  width: number
  height: number
  clientWidth: number
  clientHeight: number
  offsetLeft: number
  offsetWidth: number
  offsetHeight: number
  scrollTop: number
  focusCalls: number
  _ctx?: MockCanvas2DContext
  getContext?: (kind: string) => MockCanvas2DContext | null
  setAttribute: (k: string, v: string) => void
  getAttribute: (k: string) => string | null
  hasAttribute: (k: string) => boolean
  removeAttribute: (k: string) => void
  appendChild: (child: MockDomNode) => MockDomNode
  insertBefore: (child: MockDomNode, ref: MockDomNode | null) => MockDomNode
  removeChild: (child: MockDomNode) => MockDomNode
  replaceChild: (next: MockDomNode, prev: MockDomNode) => MockDomNode
  replaceWith: (...nodes: MockDomNode[]) => void
  replaceChildren: (...nodes: MockDomNode[]) => void
  remove: () => void
  matches: (selector: string) => boolean
  closest: (selector: string) => MockDomNode | null
  contains: (other: unknown) => boolean
  querySelector: (selector: string) => MockDomNode | null
  querySelectorAll: (selector: string) => MockDomNode[]
  addEventListener: (type: string, fn: (ev: unknown) => unknown) => void
  removeEventListener: (type: string, fn: (ev: unknown) => unknown) => void
  focus: () => void
  blur: () => void
  getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number }
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

function toDatasetKey(attrName: string): string {
  return attrName.slice(5).replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())
}

function toDataAttrName(camelKey: string): string {
  return `data-${camelKey.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`
}

function matchesSingleSelector(el: MockDomNode, selector: string): boolean {
  let rest = selector.trim()
  if (!rest) return false
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/)
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false
    rest = rest.slice(tagMatch[0].length)
  }
  const tokenRe = /#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g
  let matched = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(rest)) !== null) {
    matched += m[0].length
    if (m[1]) {
      if (el.id !== m[1]) return false
    } else if (m[2]) {
      if (!el.classList.contains(m[2])) return false
    } else if (m[3]) {
      const attrName = m[3]
      const expected = m[4] ?? m[5] ?? m[6]
      if (!el.hasAttribute(attrName)) return false
      if (expected !== undefined && el.getAttribute(attrName) !== expected) return false
    }
  }
  return matched === rest.length
}

function matchesCompoundSelector(el: MockDomNode, selector: string): boolean {
  const groups = selector.split(',').map((s) => s.trim()).filter(Boolean)
  for (const group of groups) {
    const parts = group.split(/\s+/).filter(Boolean)
    if (parts.length === 0) continue
    if (!matchesSingleSelector(el, parts[parts.length - 1])) continue
    let idx = parts.length - 2
    let cur = el.parent
    while (idx >= 0 && cur) {
      if (matchesSingleSelector(cur, parts[idx])) idx--
      cur = cur.parent
    }
    if (idx < 0) return true
  }
  return false
}

function createMockNode(tagName: string, initialAttrs: Record<string, string> = {}): MockDomNode {
  const attrs: Record<string, string> = {}
  const classes = new Set<string>()
  const styleProps: Record<string, string> = {}
  const listeners = new Map<string, Array<(ev: unknown) => unknown>>()
  let rawInnerHtml = ''
  let ownText = ''

  const dataset = new Proxy<Record<string, string>>(
    {},
    {
      get(_t, prop: string) {
        const attrName = toDataAttrName(prop)
        return Object.prototype.hasOwnProperty.call(attrs, attrName) ? attrs[attrName] : undefined
      },
      set(_t, prop: string, val: string) {
        attrs[toDataAttrName(prop)] = String(val)
        return true
      },
      deleteProperty(_t, prop: string) {
        delete attrs[toDataAttrName(prop)]
        return true
      },
      has(_t, prop: string) {
        return Object.prototype.hasOwnProperty.call(attrs, toDataAttrName(prop))
      },
      ownKeys() {
        return Object.keys(attrs)
          .filter((k) => k.startsWith('data-'))
          .map(toDatasetKey)
      },
      getOwnPropertyDescriptor(_t, prop: string) {
        const attrName = toDataAttrName(prop)
        if (!Object.prototype.hasOwnProperty.call(attrs, attrName)) return undefined
        return { configurable: true, enumerable: true, value: attrs[attrName] }
      }
    }
  )

  const styleTarget: Record<string, unknown> = {
    setProperty: (k: string, v: string) => {
      styleProps[k] = String(v)
    },
    getPropertyValue: (k: string) => styleProps[k] ?? ''
  }
  const style = new Proxy(styleTarget, {
    get(t, prop: string) {
      if (prop in t) return t[prop]
      return styleProps[prop] ?? ''
    },
    set(_t, prop: string, val: string) {
      styleProps[prop] = String(val)
      return true
    }
  }) as MockDomNode['style']

  const detachChild = (child: MockDomNode) => {
    if (child.parent) {
      const idx = child.parent.children.indexOf(child)
      if (idx >= 0) child.parent.children.splice(idx, 1)
      child.parent = null
    }
  }

  const node: MockDomNode = {
    tagName: tagName.toUpperCase(),
    id: '',
    get className() {
      return [...classes].join(' ')
    },
    set className(val: string) {
      classes.clear()
      attrs.class = String(val)
      for (const tok of String(val).split(/\s+/).filter(Boolean)) classes.add(tok)
    },
    attrs,
    dataset,
    styleProps,
    style,
    classList: {
      add: (...cls) => {
        cls.forEach((c) => classes.add(c))
        attrs.class = [...classes].join(' ')
      },
      remove: (...cls) => {
        cls.forEach((c) => classes.delete(c))
        attrs.class = [...classes].join(' ')
      },
      toggle: (cls, force) => {
        const next = force !== undefined ? Boolean(force) : !classes.has(cls)
        if (next) classes.add(cls)
        else classes.delete(cls)
        attrs.class = [...classes].join(' ')
        return next
      },
      contains: (cls) => classes.has(cls)
    },
    parent: null,
    get parentNode() {
      return node.parent
    },
    get parentElement() {
      return node.parent
    },
    children: [],
    get firstElementChild() {
      return node.children[0] ?? null
    },
    get firstChild() {
      return node.children[0] ?? null
    },
    get isConnected() {
      let cur: MockDomNode | null = node
      while (cur.parent) cur = cur.parent
      return cur.id === 'app'
    },
    get innerHTML() {
      return rawInnerHtml
    },
    set innerHTML(val: string) {
      rawInnerHtml = String(val)
      ownText = ''
      for (const ch of [...node.children]) ch.parent = null
      node.children = []
      parseHtmlIntoParent(rawInnerHtml, node)
    },
    get textContent() {
      if (node.children.length === 0) return ownText
      return [ownText, ...node.children.map((c) => c.textContent)].filter(Boolean).join(' ')
    },
    set textContent(val: string) {
      for (const ch of [...node.children]) ch.parent = null
      node.children = []
      ownText = String(val)
      rawInnerHtml = ownText
    },
    width: 340,
    height: 176,
    clientWidth: 360,
    clientHeight: 176,
    offsetLeft: 0,
    offsetWidth: 360,
    offsetHeight: 176,
    scrollTop: 0,
    focusCalls: 0,
    setAttribute(k: string, v: string) {
      const val = String(v)
      attrs[k] = val
      if (k === 'id') node.id = val
      else if (k === 'class') {
        classes.clear()
        for (const tok of val.split(/\s+/).filter(Boolean)) classes.add(tok)
      }
    },
    getAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null
    },
    hasAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(attrs, k)
    },
    removeAttribute(k: string) {
      delete attrs[k]
      if (k === 'id') node.id = ''
      else if (k === 'class') classes.clear()
    },
    appendChild(child: MockDomNode) {
      detachChild(child)
      child.parent = node
      node.children.push(child)
      return child
    },
    insertBefore(child: MockDomNode, ref: MockDomNode | null) {
      detachChild(child)
      child.parent = node
      if (!ref) {
        node.children.push(child)
        return child
      }
      const idx = node.children.indexOf(ref)
      if (idx < 0) node.children.push(child)
      else node.children.splice(idx, 0, child)
      return child
    },
    removeChild(child: MockDomNode) {
      const idx = node.children.indexOf(child)
      if (idx >= 0) {
        node.children.splice(idx, 1)
        child.parent = null
      }
      return child
    },
    replaceChild(next: MockDomNode, prev: MockDomNode) {
      const idx = node.children.indexOf(prev)
      detachChild(next)
      if (idx >= 0) {
        prev.parent = null
        next.parent = node
        node.children[idx] = next
      } else {
        next.parent = node
        node.children.push(next)
      }
      return prev
    },
    replaceWith(...nodes: MockDomNode[]) {
      const parent = node.parent
      if (!parent) return
      const idx = parent.children.indexOf(node)
      if (idx < 0) return
      node.parent = null
      for (const n of nodes) {
        detachChild(n)
        n.parent = parent
      }
      parent.children.splice(idx, 1, ...nodes)
    },
    replaceChildren(...nodes: MockDomNode[]) {
      for (const ch of [...node.children]) ch.parent = null
      node.children = []
      for (const n of nodes) node.appendChild(n)
    },
    remove() {
      detachChild(node)
    },
    matches(selector: string) {
      return matchesCompoundSelector(node, selector)
    },
    closest(selector: string) {
      let cur: MockDomNode | null = node
      while (cur) {
        if (matchesCompoundSelector(cur, selector)) return cur
        cur = cur.parent
      }
      return null
    },
    contains(other: unknown) {
      let cur = other as MockDomNode | null
      while (cur) {
        if (cur === node) return true
        cur = cur.parent
      }
      return false
    },
    querySelector(selector: string) {
      return node.querySelectorAll(selector)[0] ?? null
    },
    querySelectorAll(selector: string) {
      const results: MockDomNode[] = []
      const walk = (parent: MockDomNode) => {
        for (const ch of parent.children) {
          if (matchesCompoundSelector(ch, selector)) results.push(ch)
          walk(ch)
        }
      }
      walk(node)
      return results
    },
    addEventListener(type: string, fn: (ev: unknown) => unknown) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener(type: string, fn: (ev: unknown) => unknown) {
      const list = listeners.get(type)
      if (list) listeners.set(type, list.filter((f) => f !== fn))
    },
    focus() {
      node.focusCalls++
    },
    blur() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, right: node.clientWidth, bottom: node.clientHeight, width: node.clientWidth, height: node.clientHeight }
    }
  }

  if (node.tagName === 'CANVAS') {
    const ctx = createMockCanvasContext()
    node._ctx = ctx
    node.getContext = (kind: string) => (kind === '2d' ? ctx : null)
  }

  for (const [k, v] of Object.entries(initialAttrs)) {
    node.setAttribute(k, v)
  }

  return node
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(attrText)) !== null) {
    const name = m[1]
    const value = m[2] ?? m[3] ?? m[4] ?? ''
    attrs[name] = value
  }
  return attrs
}

function parseHtmlIntoParent(html: string, rootParent: MockDomNode): void {
  const stack: MockDomNode[] = [rootParent]
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(html)) !== null) {
    const current = stack[stack.length - 1]
    if (m[0].startsWith('<!--')) continue
    if (m[1]) {
      const closeTag = m[1].toUpperCase()
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i
          break
        }
      }
      continue
    }
    if (m[2]) {
      const tag = m[2].toLowerCase()
      const attrs = parseAttributes(m[3] ?? '')
      const selfClosing = m[4] === '/' || VOID_TAGS.has(tag)
      const child = createMockNode(tag, attrs)
      current.appendChild(child)
      if (tag === 'svg' && !selfClosing) {
        const endIdx = html.indexOf('</svg>', tokenRe.lastIndex)
        if (endIdx >= 0) {
          tokenRe.lastIndex = endIdx + 6
        }
        continue
      }
      if (!selfClosing) {
        stack.push(child)
      }
      continue
    }
    if (m[5]) {
      const text = m[5].trim()
      if (text && current !== rootParent) {
        const existing = current.textContent
        if (current.children.length === 0) {
          current.textContent = existing ? `${existing} ${text}` : text
        }
      }
    }
  }
}

interface CockpitRuntimeHarness {
  appRoot: MockDomNode
  rafQueue: Array<{ id: number; cb: (ts: number) => void }>
  rafCallCount: () => number
  cancelRafCallCount: () => number
  stepRafFrame: (dtMs?: number) => boolean
  drainRafFrames: (maxFrames?: number, dtMs?: number) => number
  emitDashboardUpdated: (snap: DashboardSnapshot) => void
  click: (target: MockDomNode) => Promise<void>
  keydownDocument: (key: string) => void
  setHidden: (hidden: boolean) => void
  cleanup: () => void
}

function createCockpitRuntimeHarness(opts: {
  initialTab: 'live' | 'quotas'
  initialTheme?: PanelTheme
  initialSnapshot: DashboardSnapshot
  prefersReducedMotion?: boolean
}): CockpitRuntimeHarness {
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage
  const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
  const prevCaf = (globalThis as Record<string, unknown>).cancelAnimationFrame
  const prevPerf = (globalThis as Record<string, unknown>).performance
  const prevResizeObserver = (globalThis as Record<string, unknown>).ResizeObserver

  const storage = new Map<string, string>([
    [THEME_STORAGE_KEY, opts.initialTheme ?? 'orca'],
    ['tp.activeTab', opts.initialTab]
  ])
  const appListeners = new Map<string, Array<(ev: unknown) => unknown>>()
  const docListeners = new Map<string, Array<(ev: unknown) => unknown>>()
  const winListeners = new Map<string, Array<(ev: unknown) => unknown>>()
  const pluginListeners = new Map<string, Array<(payload: unknown) => void>>()

  let rafNextId = 1
  let rafCalls = 0
  let cancelRafCalls = 0
  let nowMs = 1_000
  const rafQueue: Array<{ id: number; cb: (ts: number) => void }> = []

  const appRoot = createMockNode('div', { id: 'app', class: 'tp-shell' })
  appRoot.addEventListener = (type: string, fn: (ev: unknown) => unknown) => {
    const list = appListeners.get(type) ?? []
    list.push(fn)
    appListeners.set(type, list)
  }
  appRoot.removeEventListener = (type: string, fn: (ev: unknown) => unknown) => {
    const list = appListeners.get(type)
    if (list) appListeners.set(type, list.filter((f) => f !== fn))
  }

  const docEl = createMockNode('html', { lang: 'en' })
  let hidden = false

  const fakeDocument = {
    get hidden() {
      return hidden
    },
    activeElement: null as MockDomNode | null,
    documentElement: docEl,
    hasFocus: () => true,
    createElement: (tag: string) => createMockNode(tag),
    getElementById: (id: string) => (id === 'app' ? appRoot : appRoot.querySelector(`#${id}`)),
    querySelector: (sel: string) => appRoot.querySelector(sel),
    querySelectorAll: (sel: string) => appRoot.querySelectorAll(sel),
    addEventListener: (type: string, fn: (ev: unknown) => unknown) => {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (ev: unknown) => unknown) => {
      const list = docListeners.get(type)
      if (list) docListeners.set(type, list.filter((f) => f !== fn))
    }
  }

  const fakeWindow = {
    devicePixelRatio: 2,
    matchMedia: () => ({ matches: Boolean(opts.prefersReducedMotion) }),
    getSelection: () => ({ toString: () => '' }),
    addEventListener: (type: string, fn: (ev: unknown) => unknown) => {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (ev: unknown) => unknown) => {
      const list = winListeners.get(type)
      if (list) winListeners.set(type, list.filter((f) => f !== fn))
    },
    orca: {
      locale: 'en',
      on: () => {},
      plugin: {
        on: (event: string, fn: (payload: unknown) => void) => {
          const list = pluginListeners.get(event) ?? []
          list.push(fn)
          pluginListeners.set(event, list)
        },
        request: async (method: string) => {
          if (method === 'dashboard.get') return opts.initialSnapshot
          return { ok: true }
        }
      }
    }
  }

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v)
  }
  ;(globalThis as Record<string, unknown>).document = fakeDocument
  ;(globalThis as Record<string, unknown>).window = fakeWindow
  ;(globalThis as Record<string, unknown>).ResizeObserver = MockResizeObserver
  ;(globalThis as Record<string, unknown>).performance = { now: () => nowMs }
  ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: (ts: number) => void) => {
    rafCalls++
    const id = rafNextId++
    rafQueue.push({ id, cb })
    return id
  }
  ;(globalThis as Record<string, unknown>).cancelAnimationFrame = (id: number) => {
    cancelRafCalls++
    const idx = rafQueue.findIndex((item) => item.id === id)
    if (idx >= 0) rafQueue.splice(idx, 1)
  }

  return {
    appRoot,
    rafQueue,
    rafCallCount: () => rafCalls,
    cancelRafCallCount: () => cancelRafCalls,
    stepRafFrame(dtMs = 16.6667) {
      if (rafQueue.length === 0) return false
      nowMs += dtMs
      const batch = rafQueue.splice(0, rafQueue.length)
      for (const item of batch) item.cb(nowMs)
      return true
    },
    drainRafFrames(maxFrames = 240, dtMs = 16.6667) {
      let count = 0
      while (count < maxFrames && rafQueue.length > 0) {
        nowMs += dtMs
        const batch = rafQueue.splice(0, rafQueue.length)
        for (const item of batch) item.cb(nowMs)
        count++
      }
      return count
    },
    emitDashboardUpdated(snap: DashboardSnapshot) {
      for (const fn of [...(pluginListeners.get('dashboard.updated') ?? [])]) {
        fn(snap)
      }
    },
    async click(target: MockDomNode) {
      let stopped = false
      const ev = {
        target,
        detail: 1,
        stopPropagation: () => {
          stopped = true
        },
        preventDefault: () => {}
      }
      for (const fn of [...(appListeners.get('click') ?? [])]) {
        await fn(ev)
      }
      if (!stopped) {
        for (const fn of [...(docListeners.get('click') ?? [])]) {
          fn(ev)
        }
      }
    },
    keydownDocument(key: string) {
      const ev = { key, preventDefault: () => {} }
      for (const fn of [...(docListeners.get('keydown') ?? [])]) {
        fn(ev)
      }
    },
    setHidden(next: boolean) {
      hidden = next
      for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) {
        fn({})
      }
    },
    cleanup() {
      for (const fn of [...(winListeners.get('pagehide') ?? [])]) {
        fn({})
      }
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
      ;(globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf
      ;(globalThis as Record<string, unknown>).cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).performance = prevPerf
      ;(globalThis as Record<string, unknown>).ResizeObserver = prevResizeObserver
    }
  }
}

// ============================================================================
// Suite A: Multi-Provider / Pool Selection & Graceful Degradation
// ============================================================================

describe('Cockpit Gauges A: Multi-Provider / Pool Source Resolution & Graceful Degradation', () => {
  test('A1: Auto mode follows the single active official quota source over higher-pressure idle sources', async () => {
    const mod = await loadCockpitGauges()
    const snap = makeSnapshot({
      live: {
        tokens: { input: 21_000, output: 9_400, reasoning: 0, cacheRead: 34_000, cacheWrite: 0, total: 64_400, costUsd: 1.44 },
        tps: { liveTps: 74.2, avgTps: 39.5, peakTps: 122.0 },
        agents: [
          makeLiveCard({ sessionKey: 'codex:active-1', agent: 'codex', providerLabel: 'OpenAI', modelLabel: 'gpt-5.4', state: 'working', liveOutRate: 74.2 }),
          makeLiveCard({ sessionKey: 'claude:done-2', agent: 'claude', state: 'done', liveOutRate: 0 })
        ],
        subagents: []
      },
      quotas: {
        source: 'live',
        syncedAt: Date.UTC(2026, 11, 28, 14, 20, 0),
        refreshing: false,
        lastError: null,
        alertPercent: 85,
        providers: [
          makeQuotaProvider('claude', {
            session: { usedPercent: 83, windowMinutes: 300, resetsAt: null, resetDescription: 'in 1h 40m' },
            weekly: { usedPercent: 79, windowMinutes: 10080, resetsAt: null, resetDescription: 'in 3d 2h' }
          }),
          makeQuotaProvider('codex', {
            session: { usedPercent: 51, windowMinutes: 300, resetsAt: null, resetDescription: 'in 3h 12m' },
            weekly: { usedPercent: 44, windowMinutes: 10080, resetsAt: null, resetDescription: 'in 5d 8h' }
          })
        ]
      }
    })

    for (const pin of [undefined, null, 'auto'] as const) {
      const res = mod.resolveLiveQuotaGaugeSource(snap, pin)
      assert.equal(res.sourceId, 'codex', `pin=${String(pin)} must auto-select active codex source`)
      assert.equal(res.provider, 'codex')
      assert.equal(res.pinned, false)
      assert.equal(res.fellBackToAuto, false)
      assert.equal(res.mode, 'official')
      assert.equal(res.window5h.mode, 'percent')
      assert.equal(res.window5h.percent, 51)
      assert.equal(res.window7d.mode, 'percent')
      assert.equal(res.window7d.percent, 44)
    }
  })

  test('A2: Multiple concurrently active sources pick the highest max(5h%, 7d%) pressure bottleneck', async () => {
    const mod = await loadCockpitGauges()
    const snap = makeSnapshot({
      live: {
        tokens: { input: 55_000, output: 19_200, reasoning: 0, cacheRead: 91_000, cacheWrite: 0, total: 165_200, costUsd: 3.74 },
        tps: { liveTps: 141.6, avgTps: 88.2, peakTps: 212.0 },
        agents: [
          makeLiveCard({ sessionKey: 'claude:race-a', agent: 'claude', state: 'working', liveOutRate: 78.4 }),
          makeLiveCard({
            sessionKey: 'antigravity:race-b',
            agent: 'antigravity',
            providerLabel: 'Antigravity',
            modelLabel: 'claude-opus-4-6',
            state: 'working',
            liveOutRate: 63.2
          })
        ],
        subagents: []
      },
      quotas: {
        source: 'live',
        syncedAt: Date.UTC(2026, 11, 28, 14, 21, 0),
        refreshing: false,
        lastError: null,
        alertPercent: 85,
        providers: [
          makeQuotaProvider('claude', {
            session: { usedPercent: 62, windowMinutes: 300, resetsAt: null, resetDescription: 'in 2h 18m' },
            weekly: { usedPercent: 41, windowMinutes: 10080, resetsAt: null, resetDescription: 'in 4d 6h' }
          }),
          makeQuotaProvider('antigravity', {
            session: null,
            weekly: null,
            pools: [
              {
                id: 'claude-and-gpt-models',
                label: 'Claude & GPT',
                session: { usedPercent: 54, windowMinutes: 300, resetsAt: null, resetDescription: 'in 1h 05m' },
                weekly: { usedPercent: 88, windowMinutes: 10080, resetsAt: null, resetDescription: 'in 2d 9h' }
              }
            ]
          })
        ]
      }
    })

    const res = mod.resolveLiveQuotaGaugeSource(snap, 'auto')
    assert.equal(res.sourceId, 'antigravity:claude-and-gpt-models')
    assert.equal(res.provider, 'antigravity')
    assert.equal(res.poolId, 'claude-and-gpt-models')
    assert.equal(res.pressurePercent, 88)
    assert.equal(res.window5h.percent, 54)
    assert.equal(res.window7d.percent, 88)
    assert.equal(res.window7d.severity, 'warn')
  })

  test('A3: When all agents are idle/done, Auto picks the highest max(5h%, 7d%) among available official sources', async () => {
    const mod = await loadCockpitGauges()
    const snap = makeSnapshot({
      live: {
        tokens: { input: 9_100, output: 2_300, reasoning: 0, cacheRead: 11_000, cacheWrite: 0, total: 22_400, costUsd: 0.54 },
        tps: { liveTps: 0, avgTps: 29.4, peakTps: 94.0 },
        agents: [
          makeLiveCard({ sessionKey: 'claude:done-1', agent: 'claude', state: 'done', liveOutRate: 0 }),
          makeLiveCard({ sessionKey: 'codex:done-2', agent: 'codex', state: 'done', liveOutRate: 0 })
        ],
        subagents: []
      },
      quotas: {
        source: 'live',
        syncedAt: Date.UTC(2026, 11, 28, 14, 20, 0),
        refreshing: false,
        lastError: null,
        alertPercent: 85,
        providers: [
          makeQuotaProvider('claude', {
            session: { usedPercent: 31, windowMinutes: 300, resetsAt: null, resetDescription: null },
            weekly: { usedPercent: 48, windowMinutes: 10080, resetsAt: null, resetDescription: null }
          }),
          makeQuotaProvider('codex', {
            session: { usedPercent: 73, windowMinutes: 300, resetsAt: null, resetDescription: null },
            weekly: { usedPercent: 29, windowMinutes: 10080, resetsAt: null, resetDescription: null }
          }),
          makeQuotaProvider('antigravity', {
            session: null,
            weekly: null,
            pools: [
              {
                id: 'gemini-models',
                label: 'Gemini Models',
                session: { usedPercent: 22, windowMinutes: 300, resetsAt: null, resetDescription: null },
                weekly: { usedPercent: 64, windowMinutes: 10080, resetsAt: null, resetDescription: null }
              }
            ]
          })
        ]
      }
    })

    const res = mod.resolveLiveQuotaGaugeSource(snap, null)
    assert.equal(res.sourceId, 'codex')
    assert.equal(res.pressurePercent, 73)
    assert.equal(res.window5h.percent, 73)
    assert.equal(res.window7d.percent, 29)
  })

  test('A4: Manual pin strictly locks to pinned source despite 96% active competitor; vanished pin safely falls back to auto', async () => {
    const mod = await loadCockpitGauges()
    const snap = makeSnapshot({
      live: {
        tokens: { input: 61_000, output: 19_000, reasoning: 0, cacheRead: 82_000, cacheWrite: 0, total: 162_000, costUsd: 4.12 },
        tps: { liveTps: 118.5, avgTps: 66.0, peakTps: 192.0 },
        agents: [
          makeLiveCard({ sessionKey: 'codex:hot-1', agent: 'codex', state: 'working', liveOutRate: 118.5 })
        ],
        subagents: []
      },
      quotas: {
        source: 'live',
        syncedAt: Date.UTC(2026, 11, 28, 14, 21, 0),
        refreshing: false,
        lastError: null,
        alertPercent: 85,
        providers: [
          makeQuotaProvider('claude', {
            session: { usedPercent: 28, windowMinutes: 300, resetsAt: null, resetDescription: 'in 3h 40m' },
            weekly: { usedPercent: 34, windowMinutes: 10080, resetsAt: null, resetDescription: 'in 5d 1h' }
          }),
          makeQuotaProvider('codex', {
            session: { usedPercent: 96, windowMinutes: 300, resetsAt: null, resetDescription: 'in 22m' },
            weekly: { usedPercent: 91, windowMinutes: 10080, resetsAt: null, resetDescription: 'in 1d 4h' }
          })
        ]
      }
    })

    const locked = mod.resolveLiveQuotaGaugeSource(snap, 'claude')
    assert.equal(locked.sourceId, 'claude')
    assert.equal(locked.pinned, true)
    assert.equal(locked.fellBackToAuto, false)
    assert.equal(locked.window5h.percent, 28)
    assert.equal(locked.window7d.percent, 34)

    const vanished = mod.resolveLiveQuotaGaugeSource(snap, 'antigravity:retired-pool')
    assert.equal(vanished.fellBackToAuto, true)
    assert.equal(vanished.pinned, false)
    assert.equal(vanished.sourceId, 'codex')
    assert.equal(vanished.window5h.percent, 96)
    assert.equal(vanished.window5h.severity, 'crit')
  })

  test('A5: Single-window missing degradation (Codex weekly-only, session === null) uses local 5h with LOC tag and never reports fake 0%', async () => {
    const mod = await loadCockpitGauges()
    const snap = makeSnapshot({
      live: {
        tokens: { input: 33_000, output: 11_000, reasoning: 0, cacheRead: 49_000, cacheWrite: 0, total: 93_000, costUsd: 1.92 },
        tps: { liveTps: 67.3, avgTps: 45.2, peakTps: 134.0 },
        agents: [
          makeLiveCard({ sessionKey: 'codex:wk-1', agent: 'codex', state: 'working', liveOutRate: 67.3 })
        ],
        subagents: []
      },
      quotas: {
        source: 'live',
        syncedAt: Date.UTC(2026, 11, 28, 14, 21, 0),
        refreshing: false,
        lastError: null,
        alertPercent: 85,
        providers: [
          makeQuotaProvider('codex', {
            session: null,
            weekly: { usedPercent: 78, windowMinutes: 10080, resetsAt: Date.UTC(2026, 11, 30, 18, 0, 0), resetDescription: 'in 2d 14h' },
            local: {
              window5h: makeLocalWindow(423_500, 2.15, 16),
              window7d: makeLocalWindow(8_910_000, 19.45, 121)
            }
          })
        ]
      }
    })

    const res = mod.resolveLiveQuotaGaugeSource(snap, 'codex')
    assert.equal(res.sourceId, 'codex')
    assert.equal(res.mode, 'official')
    assert.equal(res.window5h.mode, 'local', 'Missing 5h official window MUST degrade to local mode')
    assert.equal(res.window5h.percent, null, 'Missing 5h window MUST NOT emit fake 0% official percent')
    assert.equal(res.window5h.localTag, 'LOC')
    assert.equal(res.window5h.localTokens, 423_500)
    assert.equal(res.window5h.localCostUsd, 2.15)
    assert.equal(res.window5h.severity, 'ok')

    assert.equal(res.window7d.mode, 'percent')
    assert.equal(res.window7d.percent, 78)
    assert.equal(res.window7d.localTag, null)
    assert.equal(res.window7d.severity, 'ok')
  })

  test('A6: All-unavailable / Gemini / API-key / Antigravity Local-Only degrades cleanly to local source with zero redline alarms', async () => {
    const mod = await loadCockpitGauges()
    const snap = makeSnapshot({
      live: {
        tokens: { input: 28_500, output: 14_200, reasoning: 0, cacheRead: 51_300, cacheWrite: 0, total: 94_000, costUsd: 2.38 },
        tps: { liveTps: 52.8, avgTps: 31.6, peakTps: 104.0 },
        agents: [
          makeLiveCard({ sessionKey: 'gemini:loc-1', agent: 'gemini', providerLabel: 'Google', modelLabel: 'gemini-3.1-pro', state: 'working', liveOutRate: 52.8 })
        ],
        subagents: []
      },
      quotas: {
        source: 'live',
        syncedAt: Date.UTC(2026, 11, 28, 14, 21, 0),
        refreshing: false,
        lastError: null,
        alertPercent: 85,
        providers: [
          makeQuotaProvider('claude', {
            status: 'unavailable',
            authKind: 'api-key',
            session: null,
            weekly: null,
            officialQuotaAvailable: false,
            local: {
              window5h: makeLocalWindow(310_000, 1.45, 9),
              window7d: makeLocalWindow(4_100_000, 16.2, 68)
            }
          }),
          makeQuotaProvider('antigravity', {
            status: 'ok',
            session: null,
            weekly: null,
            pools: [],
            officialQuotaAvailable: false,
            local: {
              window5h: makeLocalWindow(530_000, 0.95, 11),
              window7d: makeLocalWindow(8_300_000, 15.6, 94)
            }
          })
        ]
      }
    })

    const res = mod.resolveLiveQuotaGaugeSource(snap, 'auto')
    assert.equal(res.sourceId, 'local')
    assert.equal(res.provider, 'local')
    assert.equal(res.mode, 'local')
    assert.equal(res.window5h.mode, 'local')
    assert.equal(res.window5h.percent, null)
    assert.equal(res.window5h.localTag, 'LOC')
    assert.equal(res.window5h.severity, 'ok')
    assert.ok(res.window5h.localTokens > 0, 'Local 5h fallback must carry real local token total')
    assert.ok(res.window5h.localCostUsd > 0, 'Local 5h fallback must carry real local USD spend')

    assert.equal(res.window7d.mode, 'local')
    assert.equal(res.window7d.percent, null)
    assert.equal(res.window7d.localTag, 'LOC')
    assert.equal(res.window7d.severity, 'ok')
    assert.ok(res.window7d.localTokens > 0, 'Local 7d fallback must carry real local token total')
    assert.ok(res.window7d.localCostUsd > 0, 'Local 7d fallback must carry real local USD spend')
  })

  test('A7: Enforces 0..100 clamping, clockwise angle monotonicity, and exact severity thresholds (84 ok / 85 warn / 94 warn / 95 crit; local never alarms)', async () => {
    const mod = await loadCockpitGauges()

    // Severity boundary matrix
    assert.equal(mod.classifyCockpitGaugeSeverity(84, 'percent', 85), 'ok')
    assert.equal(mod.classifyCockpitGaugeSeverity(85, 'percent', 85), 'warn')
    assert.equal(mod.classifyCockpitGaugeSeverity(94, 'percent', 85), 'warn')
    assert.equal(mod.classifyCockpitGaugeSeverity(95, 'percent', 85), 'crit')
    assert.equal(mod.classifyCockpitGaugeSeverity(132, 'percent', 85), 'crit')
    assert.equal(mod.classifyCockpitGaugeSeverity(-14, 'percent', 85), 'ok')
    // Negative: local mode NEVER triggers warn or crit even at 99% / 100%
    assert.equal(mod.classifyCockpitGaugeSeverity(95, 'local', 85), 'ok')
    assert.equal(mod.classifyCockpitGaugeSeverity(100, 'local', 85), 'ok')

    // Clockwise monotonic needle sweep & strict 0..100 clamping
    const aNeg = mod.computeCockpitNeedleAngleDeg(-18)
    const a0 = mod.computeCockpitNeedleAngleDeg(0)
    const a23 = mod.computeCockpitNeedleAngleDeg(23)
    const a61 = mod.computeCockpitNeedleAngleDeg(61)
    const a85 = mod.computeCockpitNeedleAngleDeg(85)
    const a100 = mod.computeCockpitNeedleAngleDeg(100)
    const aOver = mod.computeCockpitNeedleAngleDeg(147)

    assert.equal(aNeg, a0, 'Negative percent must clamp to 0% start angle')
    assert.equal(aOver, a100, 'Over-100% must clamp to 100% end angle')
    assert.ok(a0 < a23 && a23 < a61 && a61 < a85 && a85 < a100, 'Needle angle must strictly increase clockwise')

    // Snapshot clamping check
    const clampedSnap = makeSnapshot({
      quotas: {
        source: 'live',
        syncedAt: Date.UTC(2026, 11, 28, 14, 21, 0),
        refreshing: false,
        lastError: null,
        alertPercent: 85,
        providers: [
          makeQuotaProvider('claude', {
            session: { usedPercent: 118, windowMinutes: 300, resetsAt: null, resetDescription: null },
            weekly: { usedPercent: -7, windowMinutes: 10080, resetsAt: null, resetDescription: null }
          })
        ]
      }
    })
    const res = mod.resolveLiveQuotaGaugeSource(clampedSnap, 'claude')
    assert.equal(res.window5h.percent, 100)
    assert.equal(res.window5h.severity, 'crit')
    assert.equal(res.window7d.percent, 0)
    assert.equal(res.window7d.severity, 'ok')
  })
})

// ============================================================================
// Suite B: Second-Order Spring Physics & 0-rAF Idle Gate
// ============================================================================

describe('Cockpit Gauges B: Second-Order Spring Physics & 0-rAF Idle Gate', () => {
  test('B1: stepGaugeSpring converges cleanly on ramp-up, ramp-down, and micro-nudge within exact settle threshold', async () => {
    const mod = await loadCockpitGauges()
    const cases: Array<{ label: string; start: number; target: number }> = [
      { label: 'ramp-up 12->87', start: 12, target: 87 },
      { label: 'ramp-down 91->18', start: 91, target: 18 },
      { label: 'small-nudge 64->67.5', start: 64, target: 67.5 }
    ]

    for (const tc of cases) {
      let cur = tc.start
      let vel = 0
      let settled = false
      let steps = 0

      for (let i = 0; i < 360; i++) {
        const next = mod.stepGaugeSpring(cur, vel, tc.target, 1 / 60)
        assert.ok(Number.isFinite(next.value), `${tc.label}: step ${i} value must be finite`)
        assert.ok(Number.isFinite(next.velocity), `${tc.label}: step ${i} velocity must be finite`)
        cur = next.value
        vel = next.velocity
        steps = i + 1
        if (next.settled) {
          settled = true
          break
        }
      }

      assert.equal(settled, true, `${tc.label}: must reach settled === true`)
      assert.ok(steps > 1, `${tc.label}: must animate over multiple frames rather than single-step teleport`)
      assert.equal(cur, tc.target, `${tc.label}: settled value must snap cleanly to exact target`)
      assert.equal(vel, 0, `${tc.label}: settled velocity must zero out`)
    }

    // Exact settle threshold verification: |cur - target| < 0.08 && |vel| < 0.15
    const inside = mod.stepGaugeSpring(74.95, 0.05, 75, 1 / 60)
    assert.equal(inside.settled, true)
    assert.equal(inside.value, 75)
    assert.equal(inside.velocity, 0)

    // Still moving fast right on target must NOT prematurely settle
    const fastPass = mod.stepGaugeSpring(74.99, 28.5, 75, 1 / 60)
    assert.equal(fastPass.settled, false)
  })

  test('B2: stepGaugeSpring handles dt <= 0, dt = 0, and huge tab-switch dt = 2.5 safely without NaN or explosion', async () => {
    const mod = await loadCockpitGauges()

    for (const badDt of [0, -0.016, -3.2]) {
      const r = mod.stepGaugeSpring(37.5, 11.2, 84.0, badDt)
      assert.ok(Number.isFinite(r.value), `dt=${badDt}: value must stay finite`)
      assert.ok(Number.isFinite(r.velocity), `dt=${badDt}: velocity must stay finite`)
      assert.equal(r.value, 37.5, `dt=${badDt}: non-positive dt must not corrupt position`)
    }

    // Large background-tab jump (2.5s) must be clamped so Euler/spring integration never explodes
    const jump = mod.stepGaugeSpring(14.0, 0, 92.0, 2.5)
    assert.ok(Number.isFinite(jump.value))
    assert.ok(Number.isFinite(jump.velocity))
    assert.ok(jump.value >= 0 && jump.value <= 130, `dt=2.5 must remain bounded, got ${jump.value}`)
    assert.ok(Math.abs(jump.velocity) < 5000, `dt=2.5 velocity must not explode, got ${jump.velocity}`)
  })

  test('B3: createCockpitGaugeController wakes rAF on target change, sleeps at 0-rAF once settled, and ignores duplicate targets', async () => {
    const mod = await loadCockpitGauges()
    const h = createCockpitRuntimeHarness({
      initialTab: 'live',
      initialTheme: 'orca',
      initialSnapshot: makeSnapshot()
    })
    try {
      const canvas = createMockNode('canvas') as unknown as HTMLCanvasElement
      const ctrl = mod.createCockpitGaugeController({
        canvas,
        mode: 'live',
        theme: 'orca',
        isLight: false,
        prefersReducedMotion: false
      })

      ctrl.setTargets({ tps: 114.6, q5: 67, q7: 43 })
      assert.equal(ctrl.isAnimating(), true, 'Changing targets must wake rAF loop')
      assert.ok(h.rafCallCount() >= 1)

      const frames = h.drainRafFrames(320, 16.6667)
      assert.ok(frames > 1 && frames < 320, `Spring must settle in bounded frames (got ${frames})`)
      assert.equal(ctrl.isAnimating(), false, 'Settled controller must enter 0-rAF idle sleep')
      assert.equal(h.rafQueue.length, 0, 'Zero pending rAF callbacks allowed after settling')
      assert.deepEqual(ctrl.getCurrentValues(), { tps: 114.6, q5: 67, q7: 43 })

      const rafCountAtSleep = h.rafCallCount()
      // Repeating identical targets must NOT restart rAF
      ctrl.setTargets({ tps: 114.6, q5: 67, q7: 43 })
      assert.equal(ctrl.isAnimating(), false)
      assert.equal(h.rafCallCount(), rafCountAtSleep, 'Unchanged targets must preserve 0-rAF sleep')
      assert.equal(h.rafQueue.length, 0)

      ctrl.dispose()
    } finally {
      h.cleanup()
    }
  })

  test('B4: prefersReducedMotion, theme="aaa", and document.hidden each force instant single-frame snap with 0 rAF calls', async () => {
    const mod = await loadCockpitGauges()

    const snapScenarios: Array<{
      label: string
      theme: PanelTheme
      reduced: boolean
      hidden: boolean
      targets: CockpitGaugeTargets
    }> = [
      { label: 'prefersReducedMotion=true', theme: 'orca', reduced: true, hidden: false, targets: { tps: 148.2, q5: 89, q7: 71 } },
      { label: 'theme=aaa', theme: 'aaa', reduced: false, hidden: false, targets: { tps: 93.7, q5: 56, q7: 96 } },
      { label: 'document.hidden=true', theme: 'glass-dark', reduced: false, hidden: true, targets: { tps: 172.5, q5: 81, q7: 64 } }
    ]

    for (const sc of snapScenarios) {
      const h = createCockpitRuntimeHarness({
        initialTab: 'live',
        initialTheme: sc.theme,
        initialSnapshot: makeSnapshot(),
        prefersReducedMotion: sc.reduced
      })
      try {
        if (sc.hidden) h.setHidden(true)
        const canvasNode = createMockNode('canvas')
        const ctrl = mod.createCockpitGaugeController({
          canvas: canvasNode as unknown as HTMLCanvasElement,
          mode: 'live',
          theme: sc.theme,
          prefersReducedMotion: sc.reduced
        })

        ctrl.setTargets(sc.targets)
        assert.equal(h.rafCallCount(), 0, `${sc.label}: MUST make 0 requestAnimationFrame calls`)
        assert.equal(ctrl.isAnimating(), false, `${sc.label}: must not animate`)
        assert.deepEqual(ctrl.getCurrentValues(), sc.targets, `${sc.label}: must snap immediately to targets`)
        assert.ok((canvasNode._ctx?.drawCount ?? 0) > 0, `${sc.label}: must synchronously draw snapped frame to canvas`)

        ctrl.dispose()
      } finally {
        h.cleanup()
      }
    }
  })

  test('B5: dispose() cancels in-flight rAF, removes listeners/observers, and ignores subsequent events', async () => {
    const mod = await loadCockpitGauges()
    const h = createCockpitRuntimeHarness({
      initialTab: 'live',
      initialTheme: 'orca',
      initialSnapshot: makeSnapshot()
    })

    let observedCount = 0
    let disconnectedCount = 0
    const OrigRO = (globalThis as Record<string, unknown>).ResizeObserver
    ;(globalThis as Record<string, unknown>).ResizeObserver = class {
      observe() {
        observedCount++
      }
      unobserve() {}
      disconnect() {
        disconnectedCount++
      }
    }

    const docAddCountBefore = { n: 0 }
    const docRemoveCount = { n: 0 }
    const winAddCount = { n: 0 }
    const winRemoveCount = { n: 0 }
    const origDocAdd = (globalThis as { document: { addEventListener: Function } }).document.addEventListener
    const origDocRem = (globalThis as { document: { removeEventListener: Function } }).document.removeEventListener
    const origWinAdd = (globalThis as { window: { addEventListener: Function } }).window.addEventListener
    const origWinRem = (globalThis as { window: { removeEventListener: Function } }).window.removeEventListener
    ;(globalThis as { document: { addEventListener: Function } }).document.addEventListener = (...args: unknown[]) => {
      docAddCountBefore.n++
      return origDocAdd(...args)
    }
    ;(globalThis as { document: { removeEventListener: Function } }).document.removeEventListener = (...args: unknown[]) => {
      docRemoveCount.n++
      return origDocRem(...args)
    }
    ;(globalThis as { window: { addEventListener: Function } }).window.addEventListener = (...args: unknown[]) => {
      winAddCount.n++
      return origWinAdd(...args)
    }
    ;(globalThis as { window: { removeEventListener: Function } }).window.removeEventListener = (...args: unknown[]) => {
      winRemoveCount.n++
      return origWinRem(...args)
    }

    try {
      const canvasNode = createMockNode('canvas')
      const ctrl = mod.createCockpitGaugeController({
        canvas: canvasNode as unknown as HTMLCanvasElement,
        mode: 'live',
        theme: 'orca',
        prefersReducedMotion: false
      })

      ctrl.setTargets({ tps: 196.4, q5: 82, q7: 59 })
      assert.equal(ctrl.isAnimating(), true)
      assert.ok(h.rafQueue.length >= 1)

      const drawsBeforeDispose = canvasNode._ctx?.drawCount ?? 0
      const rafBeforeDispose = h.rafCallCount()

      ctrl.dispose()
      assert.equal(ctrl.isAnimating(), false)
      assert.ok(h.cancelRafCallCount() >= 1, 'dispose() must cancel active rAF handle')
      assert.equal(h.rafQueue.length, 0)
      assert.equal(disconnectedCount, observedCount, 'Every ResizeObserver observed by controller must be disconnected on dispose()')
      assert.equal(docRemoveCount.n, docAddCountBefore.n, 'Every document listener registered by controller must be removed on dispose()')
      assert.equal(winRemoveCount.n, winAddCount.n, 'Every window listener registered by controller must be removed on dispose()')

      // Post-dispose mutations & events must be complete no-ops
      ctrl.setTargets({ tps: 24.5, q5: 19, q7: 12 })
      h.setHidden(true)
      h.setHidden(false)
      assert.equal(h.rafCallCount(), rafBeforeDispose, 'No rAF may be scheduled after dispose()')
      assert.equal(canvasNode._ctx?.drawCount ?? 0, drawsBeforeDispose, 'No canvas draw may occur after dispose()')
    } finally {
      ;(globalThis as Record<string, unknown>).ResizeObserver = OrigRO
      h.cleanup()
    }
  })
})

// ============================================================================
// Suite C: Live 3D Triple-Barrel, Quotas 3D Twin-Barrel, 2s In-Place & @container
// ============================================================================

describe('Cockpit Gauges C: Live 3D Cockpit, Quotas 3D Gauges, 2s In-Place Updates & Responsive @container', () => {
  test('C1: Live view renders cockpit DOM, canvas, token bar, and interactive shoulder provider menu with Escape dismissal', async () => {
    const snap = makeSnapshot()
    const html = renderDashboardShellHtml({
      snap,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'orca'
    })
    assert.ok(html.includes('data-tp-cockpit="live"'), 'Live view must render [data-tp-cockpit="live"]')
    assert.ok(html.includes('data-tp-cockpit-canvas="live"'), 'Live view must render <canvas data-tp-cockpit-canvas="live">')
    assert.ok(html.includes('data-tp-cockpit-provider-btn="1"'), 'Live view must render shoulder provider button')
    assert.ok(html.includes('data-tp-cockpit-token-bar="1"'), 'Live view must render bottom 3-color token bar')

    const h = createCockpitRuntimeHarness({
      initialTab: 'live',
      initialTheme: 'orca',
      initialSnapshot: snap
    })
    try {
      initBrowserPanel()
      await Promise.resolve()
      await Promise.resolve()

      const cockpit = h.appRoot.querySelector('[data-tp-cockpit="live"]')
      const canvas = h.appRoot.querySelector('canvas[data-tp-cockpit-canvas="live"]')
      const provBtn = h.appRoot.querySelector('[data-tp-cockpit-provider-btn="1"]')
      const tokenBar = h.appRoot.querySelector('[data-tp-cockpit-token-bar="1"]')
      assert.ok(cockpit, 'Mounted Live DOM must contain [data-tp-cockpit="live"]')
      assert.ok(canvas, 'Mounted Live DOM must contain <canvas data-tp-cockpit-canvas="live">')
      assert.ok(provBtn, 'Mounted Live DOM must contain [data-tp-cockpit-provider-btn="1"]')
      assert.ok(tokenBar, 'Mounted Live DOM must contain [data-tp-cockpit-token-bar="1"]')

      // Menu starts closed
      assert.equal(h.appRoot.querySelector('[data-tp-cockpit-provider-menu="1"]'), null)

      // Click shoulder button -> opens solid-surface menu with Auto + all available provider/pool options
      await h.click(provBtn)
      const menu = h.appRoot.querySelector('[data-tp-cockpit-provider-menu="1"]')
      assert.ok(menu, 'Clicking provider button must expand [data-tp-cockpit-provider-menu="1"]')
      const optionIds = menu
        .querySelectorAll('[data-tp-cockpit-provider-opt]')
        .map((el) => el.getAttribute('data-tp-cockpit-provider-opt'))
      assert.ok(optionIds.includes('auto'), 'Provider menu must include Auto option')
      assert.ok(optionIds.includes('claude'), 'Provider menu must include claude option')
      assert.ok(optionIds.includes('codex'), 'Provider menu must include codex option')
      assert.ok(
        optionIds.includes('antigravity:claude-and-gpt-models'),
        'Provider menu must include antigravity:claude-and-gpt-models pool option'
      )

      // Select claude -> pins source & closes menu
      const claudeOpt = menu.querySelector('[data-tp-cockpit-provider-opt="claude"]')!
      await h.click(claudeOpt)
      assert.equal(h.appRoot.querySelector('[data-tp-cockpit-provider-menu="1"]'), null, 'Selecting option must close menu')
      assert.equal(
        h.appRoot.querySelector('[data-tp-cockpit="live"]')?.getAttribute('data-tp-cockpit-source'),
        'claude'
      )
      assert.equal(
        h.appRoot.querySelector('[data-tp-cockpit="live"]')?.getAttribute('data-tp-cockpit-pinned'),
        '1'
      )

      // Re-open menu and press Escape -> closes menu while retaining claude pin
      const btnAfter = h.appRoot.querySelector('[data-tp-cockpit-provider-btn="1"]')!
      await h.click(btnAfter)
      assert.ok(h.appRoot.querySelector('[data-tp-cockpit-provider-menu="1"]'))
      h.keydownDocument('Escape')
      assert.equal(h.appRoot.querySelector('[data-tp-cockpit-provider-menu="1"]'), null, 'Escape must close provider menu')
      assert.equal(
        h.appRoot.querySelector('[data-tp-cockpit="live"]')?.getAttribute('data-tp-cockpit-source'),
        'claude',
        'Escape closing menu must preserve pinned source'
      )
    } finally {
      h.cleanup()
    }
  })

  test('C2: Repeated 2s dashboard.updated pushes preserve <canvas data-tp-cockpit-canvas="live"> identity (===), pin lock, and smooth non-zero needle progression', async () => {
    const t0 = Date.UTC(2026, 11, 28, 14, 22, 10)
    const snap0 = makeSnapshot({
      generatedAt: t0,
      live: {
        tokens: { input: 30_000, output: 11_000, reasoning: 0, cacheRead: 45_000, cacheWrite: 0, total: 86_000, costUsd: 1.85 },
        tps: { liveTps: 54.0, avgTps: 38.2, peakTps: 110.0 },
        agents: [makeLiveCard({ sessionKey: 'claude:run-1', agent: 'claude', state: 'working', liveOutRate: 54.0 })],
        subagents: []
      }
    })

    const h = createCockpitRuntimeHarness({
      initialTab: 'live',
      initialTheme: 'orca',
      initialSnapshot: snap0
    })

    try {
      initBrowserPanel()
      await Promise.resolve()
      await Promise.resolve()

      const liveCanvasBefore = h.appRoot.querySelector('canvas[data-tp-cockpit-canvas="live"]')
      assert.ok(liveCanvasBefore, 'Initial <canvas data-tp-cockpit-canvas="live"> must exist')

      // Pin to claude
      const provBtn = h.appRoot.querySelector('[data-tp-cockpit-provider-btn="1"]')!
      await h.click(provBtn)
      const claudeOpt = h.appRoot.querySelector('[data-tp-cockpit-provider-opt="claude"]')!
      await h.click(claudeOpt)

      // Settle at TPS = 54.0
      h.drainRafFrames(320, 16.6667)
      const settledTps0 = Number(liveCanvasBefore.getAttribute('data-tp-tps-value'))
      assert.ok(Math.abs(settledTps0 - 54.0) < 0.2, `Expected settled TPS near 54.0, got ${settledTps0}`)

      // Push 2s update #1: TPS rises to 132.0 while antigravity pool spikes to 96%
      const snap1 = makeSnapshot({
        generatedAt: t0 + 2000,
        live: {
          tokens: { input: 44_000, output: 19_000, reasoning: 0, cacheRead: 62_000, cacheWrite: 0, total: 125_000, costUsd: 2.64 },
          tps: { liveTps: 132.0, avgTps: 61.5, peakTps: 148.0 },
          agents: [
            makeLiveCard({ sessionKey: 'claude:run-1', agent: 'claude', state: 'working', liveOutRate: 48.0 }),
            makeLiveCard({ sessionKey: 'antigravity:spike-2', agent: 'antigravity', state: 'working', liveOutRate: 84.0 })
          ],
          subagents: []
        }
      })
      snap1.quotas!.providers[2].pools[0].session!.usedPercent = 96

      h.emitDashboardUpdated(snap1)
      const liveCanvasAfter1 = h.appRoot.querySelector('canvas[data-tp-cockpit-canvas="live"]')
      assert.equal(liveCanvasAfter1, liveCanvasBefore, '2s push #1 must preserve exact <canvas> DOM reference (===)')
      assert.equal(
        h.appRoot.querySelector('[data-tp-cockpit="live"]')?.getAttribute('data-tp-cockpit-source'),
        'claude',
        'Manual pin to claude must NOT jump to 96% antigravity competitor'
      )

      // Step 1 frame: needle must advance smoothly from ~54 upward (NEVER reset to 0!)
      h.stepRafFrame(16.6667)
      const midTps1 = Number(liveCanvasBefore.getAttribute('data-tp-tps-value'))
      assert.ok(midTps1 >= 52 && midTps1 < 132, `TPS must advance smoothly from 54 without resetting to 0, got ${midTps1}`)
      h.drainRafFrames(320, 16.6667)

      // Push 2s update #2: TPS eases to 98.0
      const snap2 = makeSnapshot({
        generatedAt: t0 + 4000,
        live: {
          tokens: { input: 51_000, output: 24_000, reasoning: 0, cacheRead: 79_000, cacheWrite: 0, total: 154_000, costUsd: 3.12 },
          tps: { liveTps: 98.0, avgTps: 68.4, peakTps: 148.0 },
          agents: [makeLiveCard({ sessionKey: 'claude:run-1', agent: 'claude', state: 'working', liveOutRate: 98.0 })],
          subagents: []
        }
      })
      h.emitDashboardUpdated(snap2)
      assert.equal(
        h.appRoot.querySelector('canvas[data-tp-cockpit-canvas="live"]'),
        liveCanvasBefore,
        '2s push #2 must preserve exact <canvas> DOM reference (===)'
      )
      h.stepRafFrame(16.6667)
      const midTps2 = Number(liveCanvasBefore.getAttribute('data-tp-tps-value'))
      assert.ok(midTps2 > 98 && midTps2 <= 133, `TPS must ease smoothly from 132 toward 98 without resetting to 0, got ${midTps2}`)
      assert.ok((liveCanvasBefore._ctx?.drawCount ?? 0) > 0, 'Live canvas must actively draw frames')
    } finally {
      h.cleanup()
    }
  })

  test('C3: Quotas view renders 3D twin-barrel <canvas data-tp-quota-gauge-canvas="<sourceId>"> for all providers/pools, preserves countdowns & local stats, and shows Codex 5h as LOC (never fake 0%)', () => {
    const snap = makeSnapshot()
    const html = renderDashboardShellHtml({
      snap,
      tab: 'quotas',
      scope: 'all',
      locale: 'en',
      theme: 'orca',
      nowMs: snap.generatedAt
    })

    // Expected 3D canvas hooks for every provider & Antigravity pool
    for (const sourceId of ['claude', 'codex', 'antigravity:claude-and-gpt-models', 'antigravity:gemini-models']) {
      assert.ok(
        html.includes(`data-tp-quota-gauge-canvas="${sourceId}"`),
        `Quotas view must render <canvas data-tp-quota-gauge-canvas="${sourceId}">`
      )
    }

    // Parse into DOM to inspect Codex weekly-only card accurately
    const root = createMockNode('div', { id: 'app' })
    root.innerHTML = html

    const codexCanvas = root.querySelector('canvas[data-tp-quota-gauge-canvas="codex"]')
    assert.ok(codexCanvas, 'Codex card must contain <canvas data-tp-quota-gauge-canvas="codex">')
    assert.equal(codexCanvas.getAttribute('data-tp-quota-5h-mode'), 'local', 'Codex missing 5h must have 5h-mode="local"')
    assert.equal(codexCanvas.getAttribute('data-tp-quota-7d-mode'), 'percent', 'Codex 7d must stay percent mode')
    const codex5hLabel = codexCanvas.getAttribute('data-tp-quota-5h-label') ?? ''
    assert.ok(codex5hLabel.includes('LOC') || codex5hLabel.includes('420K'), `Codex 5h label must reflect local usage/LOC, got "${codex5hLabel}"`)
    assert.notEqual(codex5hLabel.trim(), '0%', 'Codex missing 5h window MUST NEVER display fake 0%')
    assert.equal(/\b0%/.test(codex5hLabel), false, 'Codex missing 5h window MUST NEVER display fake 0%')
    const codex7dLabel = codexCanvas.getAttribute('data-tp-quota-7d-label') ?? ''
    assert.ok(codex7dLabel.includes('78%'), `Codex 7d label must preserve official 78%, got "${codex7dLabel}"`)

    // Existing Quotas metadata (reset countdowns + local 5h/7d token stats) must remain intact
    assert.ok(html.includes('2h 18m') || html.includes('in 2h 18m'), 'Must preserve Claude 5h reset countdown')
    assert.ok(html.includes('2d 14h') || html.includes('in 2d 14h'), 'Must preserve Codex 7d reset countdown')
    assert.ok(html.includes('420.0K') || html.includes('420K'), 'Must preserve Codex local 5h token volume')
    assert.ok(html.includes('$2.10'), 'Must preserve Codex local 5h USD cost')
  })

  test('C4: Quotas view preserves every <canvas data-tp-quota-gauge-canvas="..."> DOM reference (===) across repeated 2s dashboard.updated pushes', async () => {
    const t0 = Date.UTC(2026, 11, 28, 14, 22, 10)
    const snap0 = makeSnapshot({ generatedAt: t0 })

    const h = createCockpitRuntimeHarness({
      initialTab: 'quotas',
      initialTheme: 'glass-dark',
      initialSnapshot: snap0
    })

    try {
      initBrowserPanel()
      await Promise.resolve()
      await Promise.resolve()

      const expectedIds = ['claude', 'codex', 'antigravity:claude-and-gpt-models', 'antigravity:gemini-models']
      const beforeMap = new Map<string, MockDomNode>()
      for (const id of expectedIds) {
        const el = h.appRoot.querySelector(`canvas[data-tp-quota-gauge-canvas="${id}"]`)
        assert.ok(el, `Initial Quotas canvas for "${id}" must be mounted`)
        beforeMap.set(id, el)
      }

      // Push 2 consecutive 2s updates with changing quota percentages
      for (let i = 1; i <= 2; i++) {
        const nextSnap = makeSnapshot({ generatedAt: t0 + i * 2000 })
        nextSnap.quotas!.providers[0].session!.usedPercent = 62 + i * 4
        nextSnap.quotas!.providers[1].weekly!.usedPercent = 78 + i * 3
        nextSnap.quotas!.providers[2].pools[0].session!.usedPercent = 91 + i * 2
        h.emitDashboardUpdated(nextSnap)
        h.drainRafFrames(240, 16.6667)

        for (const id of expectedIds) {
          const afterEl = h.appRoot.querySelector(`canvas[data-tp-quota-gauge-canvas="${id}"]`)
          assert.equal(
            afterEl,
            beforeMap.get(id),
            `Quotas 2s push #${i}: <canvas data-tp-quota-gauge-canvas="${id}"> must keep exact DOM identity (===)`
          )
          assert.ok((afterEl?._ctx?.drawCount ?? 0) > 0, `Quotas canvas "${id}" must draw on 2D context`)
        }
      }
    } finally {
      h.cleanup()
    }
  })

  test('C5: src/panel/styles.css defines @container responsive rules adapting 360px narrow sidebar vs 560px+ wide panel', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')

    assert.ok(
      /container-type\s*:\s*inline-size/i.test(cssNoComments),
      'styles.css must declare container-type: inline-size for cockpit/quotas responsive layout'
    )
    assert.ok(
      /@container[^{]*(?:min-width\s*:\s*560px|width\s*>=\s*560px)/i.test(cssNoComments),
      'styles.css must define @container breakpoint at 560px for wide panel telemetry wings & 2-col Quotas grid'
    )

    // Extract the 560px @container block and confirm 2-column quotas grid rule exists inside it
    const containerIdx = cssNoComments.search(/@container[^{]*(?:min-width\s*:\s*560px|width\s*>=\s*560px)/i)
    assert.ok(containerIdx >= 0)
    const openBrace = cssNoComments.indexOf('{', containerIdx)
    let depth = 0
    let containerBody = ''
    for (let i = openBrace; i < cssNoComments.length; i++) {
      if (cssNoComments[i] === '{') depth++
      else if (cssNoComments[i] === '}') {
        depth--
        if (depth === 0) {
          containerBody = cssNoComments.slice(openBrace + 1, i)
          break
        }
      }
    }
    assert.ok(
      /grid-template-columns\s*:\s*(?:repeat\(\s*2|1fr\s+1fr)/i.test(containerBody),
      '@container (min-width: 560px) must switch Quotas 3D cards into a 2-column grid'
    )
  })
})

// ============================================================================
// Suite D: 6-Theme Adaptation & Hard Static / Security Guardrails
// ============================================================================

describe('Cockpit Gauges D: 6-Theme Adaptation & Hard Static / Runtime Guardrails', () => {
  test('D1: Adapts all 6 visual themes with strict AAA rules (no texture/glare/shadows, thicker needle, plain-text OK/WARN/CRIT/LOCAL tags) and theme CSS selectors', async () => {
    const mod = await loadCockpitGauges()

    const orcaDark = mod.resolveCockpitThemePalette('orca', false)
    const orcaLight = mod.resolveCockpitThemePalette('orca', true)
    const glassLight = mod.resolveCockpitThemePalette('glass-light')
    const glassDark = mod.resolveCockpitThemePalette('glass-dark')
    const terminal = mod.resolveCockpitThemePalette('terminal')
    const aaa = mod.resolveCockpitThemePalette('aaa')

    assert.equal(orcaDark.id, 'orca-dark')
    assert.equal(orcaDark.isLight, false)
    assert.equal(orcaDark.useFaceplateTexture, true)
    assert.ok(orcaDark.glassGlare > 0)
    assert.equal(orcaDark.useShadows, true)

    assert.equal(orcaLight.id, 'orca-light')
    assert.equal(orcaLight.isLight, true)
    assert.equal(orcaLight.useFaceplateTexture, true)
    assert.ok(orcaLight.glassGlare > 0)
    assert.notEqual(orcaLight.bg, orcaDark.bg, 'Orca light and dark palettes must be visually distinct')

    assert.equal(glassLight.id, 'glass-light')
    assert.equal(glassLight.isLight, true)
    assert.ok(glassLight.glassGlare > 0)

    assert.equal(glassDark.id, 'glass-dark')
    assert.equal(glassDark.isLight, false)
    assert.ok(glassDark.glassGlare > 0)

    assert.equal(terminal.id, 'terminal')
    assert.equal(terminal.isTerminal, true)
    assert.equal(terminal.glassGlare, 0)

    // Strict AAA constraints
    assert.equal(aaa.id, 'aaa')
    assert.equal(aaa.isAAA, true)
    assert.equal(aaa.useFaceplateTexture, false, 'AAA must disable faceplate texture')
    assert.equal(aaa.glassGlare, 0, 'AAA must disable glass glare reflection')
    assert.equal(aaa.useShadows, false, 'AAA must disable drop/contact shadows')
    assert.equal(aaa.showTextStatusTags, true, 'AAA must display plain-text status tags')
    assert.ok(
      aaa.needleWidthScale > orcaDark.needleWidthScale,
      'AAA must use a thicker high-contrast needle scale than standard themes'
    )
    assert.equal(aaa.bg.toLowerCase(), '#000000')
    assert.equal(aaa.fg.toLowerCase(), '#ffffff')

    // Plain-text AAA tags
    assert.equal(mod.formatCockpitAaaStatusTag('percent', 'ok'), 'OK')
    assert.equal(mod.formatCockpitAaaStatusTag('percent', 'warn'), 'WARN')
    assert.equal(mod.formatCockpitAaaStatusTag('percent', 'crit'), 'CRIT')
    assert.equal(mod.formatCockpitAaaStatusTag('local', 'ok'), 'LOCAL')
    assert.equal(mod.formatCockpitAaaStatusTag('local', 'crit'), 'LOCAL')

    // CSS theme adaptation hooks present in styles.css
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    assert.ok(css.includes('[data-tp-cockpit') || css.includes('.tp-cockpit'), 'styles.css must style cockpit container/controls')
    assert.ok(
      /html\[data-tp-theme="aaa"\][^{]*(?:cockpit|quota-gauge)/i.test(css),
      'styles.css must include AAA cockpit/gauge styling overrides'
    )
  })

  test('D2: Enforces zero new backdrop-filter beyond the 4 pre-existing floating selectors and zero transition: all in styles.css', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')

    // Zero transition: all anywhere in styles.css
    const transitionAllMatches = cssNoComments.match(/transition(?:-property)?\s*:\s*[^;]*\ball\b/gi) ?? []
    assert.deepEqual(
      transitionAllMatches,
      [],
      `styles.css must contain ZERO transition: all declarations, found: ${transitionAllMatches.join('; ')}`
    )

    // Strict backdrop-filter audit matching src/apple-liquid-glass.test.ts
    const allowedTargets = [
      '.tp-nav-sticky',
      '.tp-nav-refract-edge',
      '.tp-theme-menu',
      '.tp-race-tip.tp-race-tip-visible'
    ]
    const ruleRegex = /([^{}]+)\{([^{}]*)\}/g
    let m: RegExpExecArray | null
    while ((m = ruleRegex.exec(cssNoComments)) !== null) {
      const selector = m[1].trim()
      const body = m[2]
      const values = [...body.matchAll(/(?<![a-z-])backdrop-filter:\s*([^;]+);/g)]
        .map((hit) => hit[1].trim())
        .filter((v) => !v.startsWith('none'))
      if (values.length === 0) continue
      for (const s of selector.split(',').map((part) => part.trim())) {
        assert.ok(
          allowedTargets.some((t) => s.includes(t)),
          `Zero new backdrop-filter allowed; disallowed selector: ${s}`
        )
      }
    }
  })

  test('D3: Enforces zero inline <script> in src/panel/index.html and exact 6 unchanged capabilities in orca-plugin.json', () => {
    const indexHtml = fs.readFileSync(HTML_PATH, 'utf8')
    assert.equal(
      /<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml),
      false,
      'src/panel/index.html must contain ZERO inline <script> tags'
    )

    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      capabilities: Array<{ kind: string }>
    }
    assert.equal(manifest.capabilities.length, 6, 'orca-plugin.json must keep exactly 6 capabilities')
    assert.deepEqual(
      manifest.capabilities.map((c) => c.kind),
      ['workspace:read', 'workspace:write', 'agent:read', 'history:read', 'storage:own', 'settings:own']
    )
  })

  test('D4: Verifies 6-locale i18n parity, zero empty strings, and zero dead keys', () => {
    const locales: readonly SupportedLocale[] = ['zh-TW', 'zh-CN', 'en', 'ja', 'ko', 'cs']
    const enMsg = getMessages('en')
    const expectedTopKeys = Object.keys(enMsg).sort()

    for (const loc of locales) {
      const m = getMessages(loc)
      assert.deepEqual(Object.keys(m).sort(), expectedTopKeys, `${loc}: top-level i18n keys must match en 100%`)
      for (const [k, v] of Object.entries(m)) {
        if (typeof v === 'string') {
          assert.ok(v.trim().length > 0, `${loc}.${k} must be non-empty`)
        } else if (v && typeof v === 'object') {
          for (const [subK, subV] of Object.entries(v as Record<string, unknown>)) {
            if (typeof subV === 'string') {
              assert.ok(subV.trim().length > 0, `${loc}.${k}.${subK} must be non-empty`)
            }
          }
        }
      }
    }

    // Zero dead keys across production corpus
    const i18nSrc = fs.readFileSync(I18N_PATH, 'utf8')
    const ifaceBody = i18nSrc.match(/export interface UiMessages \{([\s\S]*?)\n\}/)?.[1] ?? ''
    const keys = [...ifaceBody.matchAll(/^  ([a-zA-Z0-9_]+):/gm)].map((hit) => hit[1])
    const i18nFuncs = i18nSrc.slice(i18nSrc.indexOf('export function resolveLocale'))
    const prodFiles = [APP_PATH, RACE_PATH, WORKER_PATH, PROTOCOL_PATH]
    if (fs.existsSync(COCKPIT_MODULE_PATH)) prodFiles.push(COCKPIT_MODULE_PATH)
    const prodCorpus = prodFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n') + '\n' + i18nFuncs
    const deadKeys = keys.filter((k) => !new RegExp(`\\.${k}\\b`).test(prodCorpus))
    assert.deepEqual(deadKeys, [], `i18n.ts must have zero dead keys, found: ${deadKeys.join(', ')}`)
    assert.deepEqual([...PANEL_THEMES], ['orca', 'glass-light', 'glass-dark', 'terminal', 'aaa'])
  })

  test('D5: src/panel/cockpit-gauges.ts exists and enforces zero innerHTML and zero hardcoded private paths or secrets', () => {
    assert.equal(
      fs.existsSync(COCKPIT_MODULE_PATH),
      true,
      'Expected src/panel/cockpit-gauges.ts to exist'
    )
    const src = fs.readFileSync(COCKPIT_MODULE_PATH, 'utf8')
    assert.equal(
      /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/.test(src),
      false,
      'src/panel/cockpit-gauges.ts must contain ZERO innerHTML/outerHTML/insertAdjacentHTML usage'
    )
    assert.equal(
      /\/Users\/|\/home\/|[A-Z]:\\Users\\/.test(src),
      false,
      'src/panel/cockpit-gauges.ts must contain ZERO hardcoded local/personal filesystem paths'
    )
    assert.equal(
      /(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})/.test(src),
      false,
      'src/panel/cockpit-gauges.ts must contain ZERO hardcoded secrets or tokens'
    )
  })
})
