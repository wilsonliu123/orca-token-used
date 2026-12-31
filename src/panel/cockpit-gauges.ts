import {
  classifyQuotaSeverity,
  DEFAULT_QUOTA_ALERT_PERCENT,
  providerHasLocalTracking,
  resolveQuotaAlertThresholds,
  type DashboardSnapshot,
  type LiveAgentCard,
  type LocalQuotaUsageWindow,
  type PanelTheme,
  type QuotaPool,
  type QuotaProviderKind,
  type QuotaProviderSnapshot,
  type QuotaWindow
} from '../protocol'
import { formatTokens, formatUsd } from './i18n'

// ============================================================================
// Public Contract Types
// ============================================================================

export type CockpitGaugeSeverity = 'ok' | 'warn' | 'crit'
export type CockpitWindowMode = 'percent' | 'local' | 'na'
export type CockpitVisualThemeId =
  | 'orca-dark'
  | 'orca-light'
  | 'glass-dark'
  | 'glass-light'
  | 'terminal'
  | 'aaa'

export interface CockpitGaugeWindowReading {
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

export interface CockpitGaugeSourceOption {
  id: string
  provider: QuotaProviderKind | 'local'
  poolId: string | null
  label: string
  hasOfficialQuota: boolean
  isActive: boolean
  pressurePercent: number
  window5h: CockpitGaugeWindowReading
  window7d: CockpitGaugeWindowReading
  q7Title?: string
}

export interface ResolvedLiveQuotaGaugeSource {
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
  q7Title?: string
  availableSources: CockpitGaugeSourceOption[]
}

export interface GaugeSpringOptions {
  wn?: number
  damping?: number
  min?: number
  max?: number
}

export interface GaugeSpringStepResult {
  value: number
  velocity: number
  settled: boolean
}

export interface CockpitGaugeTargets {
  tps: number
  q5: number
  q7: number
}

export interface CockpitLiveRenderData {
  q5Mode: CockpitWindowMode
  q7Mode: CockpitWindowMode
  q5LocalText: string
  q7LocalText: string
  q5SubText: string
  q7SubText: string
  q7Title?: string
  alertPercent: number | null
  liveCostText: string
  todayCostText: string
  avgTpsText: string
  peakTpsText: string
  activeTokensText: string
  activeAgentsText: string
  cacheHitText: string
  avgLabel: string
  peakLabel: string
  liveCostLabel: string
  todayLabel: string
  tokensLabel: string
  cacheLabel: string
  sparkline: readonly number[]
}

export interface CockpitQuotaRenderData {
  q5Mode: CockpitWindowMode
  q7Mode: CockpitWindowMode
  q5LocalText: string
  q7LocalText: string
  q5SubText: string
  q7SubText: string
  q5Title: string
  q7Title: string
  alertPercent: number | null
}

export interface CockpitGaugeControllerOptions {
  canvas: HTMLCanvasElement
  mode?: 'live' | 'quota'
  theme?: PanelTheme
  isLight?: boolean
  prefersReducedMotion?: boolean
  onFrame?: (state: CockpitGaugeTargets) => void
  liveData?: CockpitLiveRenderData
  quotaData?: CockpitQuotaRenderData
}

export interface CockpitGaugeController {
  setTargets(next: Partial<CockpitGaugeTargets>): void
  setVisualConfig(next: { theme?: PanelTheme; isLight?: boolean; prefersReducedMotion?: boolean }): void
  setRenderData(next: { liveData?: CockpitLiveRenderData; quotaData?: CockpitQuotaRenderData }): void
  renderNow(): void
  getCurrentValues(): CockpitGaugeTargets
  isAnimating(): boolean
  dispose(): void
}

export interface CockpitThemePalette {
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
  oledTop: string
  oledBot: string
  oledBorder: string
  oledFg: string | null
  oledSubFg: string
  wingTop: string
  wingBot: string
  wingBorder: string
  wingInsetShadow: string | null
  wingBottomSpecular: string | null
  wingTitleFg: string
  wingLabelFg: string
  wingValueFg: string
  wingAccentFg: string
  wingSparkline: string
}

interface InternalMaterialPalette extends CockpitThemePalette {
  dashTop: string
  dashBot: string
  bezelOuter: readonly string[]
  barrelTop: string
  barrelMid: string
  barrelBot: string
  numColor: string
  tickMaj: string
  tickMin: string
  needleGlow: string
  needleTop: string
  needleCore: string
  needleBot: string
  screwOuter: string
  screwInner: string
  arColor: string
}

// ============================================================================
// Pure Domain Math, Classification & Source Resolution
// ============================================================================

const DEFAULT_START_DEG = 135
const DEFAULT_END_DEG = 405
const RENDER_START_DEG = 142
const RENDER_END_DEG = 398
const SETTLE_POS_EPS = 0.08
const SETTLE_VEL_EPS = 0.15
const MAX_SPRING_DT = 0.05

function clampNumber(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min
  if (val < min) return min
  if (val > max) return max
  return val
}

function safePositive(val: number | null | undefined): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0
}

export function classifyCockpitGaugeSeverity(
  percent: number,
  mode: CockpitWindowMode = 'percent',
  alertPercent: number | null | undefined = DEFAULT_QUOTA_ALERT_PERCENT
): CockpitGaugeSeverity {
  if (mode === 'local' || mode === 'na') return 'ok'
  const clamped = clampNumber(percent, 0, 100)
  const sev = classifyQuotaSeverity(clamped, alertPercent)
  return sev === 'normal' ? 'ok' : sev
}

export function computeCockpitNeedleAngleDeg(
  percent: number,
  startDeg = DEFAULT_START_DEG,
  endDeg = DEFAULT_END_DEG
): number {
  const clamped = clampNumber(percent, 0, 100)
  return startDeg + (endDeg - startDeg) * (clamped / 100)
}

export function formatCockpitAaaStatusTag(
  mode: CockpitWindowMode,
  severity: CockpitGaugeSeverity
): 'OK' | 'WARN' | 'CRIT' | 'LOCAL' | 'N/A' {
  if (mode === 'na') return 'N/A'
  if (mode === 'local') return 'LOCAL'
  if (severity === 'crit') return 'CRIT'
  if (severity === 'warn') return 'WARN'
  return 'OK'
}

export function computeLocalUsageNorm(tokens: number): number {
  const safe = safePositive(tokens)
  if (safe <= 0) return 0
  return clampNumber(Math.log10(1 + safe / 40_000) / 3.1, 0.08, 0.86)
}

function makePercentWindowReading(
  win: QuotaWindow,
  localWin: LocalQuotaUsageWindow | null | undefined,
  alertPercent: number | null | undefined
): CockpitGaugeWindowReading {
  const pct = clampNumber(win.usedPercent, 0, 100)
  return {
    mode: 'percent',
    percent: pct,
    valueNorm: pct / 100,
    severity: classifyCockpitGaugeSeverity(pct, 'percent', alertPercent),
    localTag: null,
    localTokens: safePositive(localWin?.totalTokens),
    localCostUsd: safePositive(localWin?.costUsd),
    resetsAt: win.resetsAt ?? null,
    resetDescription: win.resetDescription ?? null
  }
}

function makeLocalWindowReading(
  localTokens: number,
  localCostUsd: number
): CockpitGaugeWindowReading {
  const tokens = safePositive(localTokens)
  const cost = safePositive(localCostUsd)
  return {
    mode: 'local',
    percent: null,
    valueNorm: computeLocalUsageNorm(tokens),
    severity: 'ok',
    localTag: 'LOC',
    localTokens: tokens,
    localCostUsd: cost,
    resetsAt: null,
    resetDescription: null
  }
}

function makeNaWindowReading(): CockpitGaugeWindowReading {
  return {
    mode: 'na',
    percent: null,
    valueNorm: 0,
    severity: 'ok',
    localTag: null,
    localTokens: 0,
    localCostUsd: 0,
    resetsAt: null,
    resetDescription: null
  }
}

function matchesAntigravityPool(agent: LiveAgentCard, pool: QuotaPool): boolean {
  const model = `${agent.modelLabel} ${agent.providerLabel}`.toLowerCase()
  const poolText = `${pool.id} ${pool.label}`.toLowerCase()
  if (model.includes('gemini')) return poolText.includes('gemini')
  if (model.includes('claude') || model.includes('gpt') || model.includes('openai') || model.includes('o1') || model.includes('o3') || model.includes('o4')) {
    return poolText.includes('claude') || poolText.includes('gpt')
  }
  return true
}

function isProviderActive(
  agents: readonly LiveAgentCard[],
  provider: QuotaProviderKind,
  pool: QuotaPool | null
): boolean {
  const activeForProvider = agents.filter((a) => a.state !== 'done' && a.agent === provider)
  if (activeForProvider.length === 0) return false
  if (!pool || provider !== 'antigravity') return true
  const matched = activeForProvider.some((a) => matchesAntigravityPool(a, pool))
  return matched
}

function sumLocalWindows(
  snapshot: DashboardSnapshot | null | undefined
): { tokens5h: number; cost5h: number; tokens7d: number; cost7d: number } {
  const providers = snapshot?.quotas?.providers ?? []
  let tokens5h = 0
  let cost5h = 0
  let tokens7d = 0
  let cost7d = 0
  for (const p of providers) {
    tokens5h += safePositive(p.local?.window5h?.totalTokens)
    cost5h += safePositive(p.local?.window5h?.costUsd)
    tokens7d += safePositive(p.local?.window7d?.totalTokens)
    cost7d += safePositive(p.local?.window7d?.costUsd)
  }
  if (tokens5h <= 0 && snapshot?.live?.tokens) {
    tokens5h = safePositive(snapshot.live.tokens.total)
    cost5h = safePositive(snapshot.live.tokens.costUsd)
  }
  if (tokens7d <= 0 && snapshot?.periods?.all?.week?.tokens) {
    tokens7d = safePositive(snapshot.periods.all.week.tokens.total)
    cost7d = safePositive(snapshot.periods.all.week.tokens.costUsd)
  }
  return { tokens5h, cost5h, tokens7d, cost7d }
}

function computePressurePercent(
  w5: CockpitGaugeWindowReading,
  w7: CockpitGaugeWindowReading
): number {
  const p5 = w5.mode === 'percent' && w5.percent !== null ? w5.percent : 0
  const p7 = w7.mode === 'percent' && w7.percent !== null ? w7.percent : 0
  return Math.max(p5, p7)
}

export function buildProviderWindowReadings(
  provider: QuotaProviderSnapshot,
  pool: QuotaPool | null,
  alertPercent: number | null | undefined
): { window5h: CockpitGaugeWindowReading; window7d: CockpitGaugeWindowReading } {
  const sessionWin = pool ? pool.session : provider.session
  const weeklyWin = pool ? pool.weekly : (provider.weekly ?? provider.monthly ?? null)
  const hasLocal = provider.hasLocalTracking ?? providerHasLocalTracking(provider.provider)
  const window5h = sessionWin
    ? makePercentWindowReading(sessionWin, provider.local?.window5h, alertPercent)
    : hasLocal
      ? makeLocalWindowReading(
          safePositive(provider.local?.window5h?.totalTokens),
          safePositive(provider.local?.window5h?.costUsd)
        )
      : makeNaWindowReading()
  const window7d = weeklyWin
    ? makePercentWindowReading(weeklyWin, provider.local?.window7d, alertPercent)
    : hasLocal
      ? makeLocalWindowReading(
          safePositive(provider.local?.window7d?.totalTokens),
          safePositive(provider.local?.window7d?.costUsd)
        )
      : makeNaWindowReading()
  return { window5h, window7d }
}

export function resolveLiveQuotaGaugeSource(
  snapshot: DashboardSnapshot | null | undefined,
  pinnedSourceId?: string | null
): ResolvedLiveQuotaGaugeSource {
  const alertPercent = snapshot?.quotas?.alertPercent ?? DEFAULT_QUOTA_ALERT_PERCENT
  const allAgents: LiveAgentCard[] = [
    ...(snapshot?.live?.agents ?? []),
    ...(snapshot?.live?.subagents ?? [])
  ]
  const providers = snapshot?.quotas?.providers ?? []
  const availableSources: CockpitGaugeSourceOption[] = []

  for (const p of providers) {
    if (p.officialQuotaAvailable === false) continue
    if (p.status !== 'ok') continue

    if (p.pools.length > 0) {
      const anyPoolMatchesActive = p.pools.some((pool) => isProviderActive(allAgents, p.provider, pool))
      const hasActiveAg = allAgents.some((a) => a.state !== 'done' && a.agent === p.provider)
      for (const pool of p.pools) {
        if (!pool.session && !pool.weekly) continue
        const { window5h, window7d } = buildProviderWindowReadings(p, pool, alertPercent)
        const isActive = anyPoolMatchesActive
          ? isProviderActive(allAgents, p.provider, pool)
          : hasActiveAg
        availableSources.push({
          id: `${p.provider}:${pool.id}`,
          provider: p.provider,
          poolId: pool.id,
          label: `${p.label} · ${pool.label}`,
          hasOfficialQuota: true,
          isActive,
          pressurePercent: computePressurePercent(window5h, window7d),
          window5h,
          window7d
        })
      }
    } else if (p.session !== null || p.weekly !== null || p.monthly != null) {
      const { window5h, window7d } = buildProviderWindowReadings(p, null, alertPercent)
      availableSources.push({
        id: p.provider,
        provider: p.provider,
        poolId: null,
        label: p.label,
        hasOfficialQuota: true,
        isActive: isProviderActive(allAgents, p.provider, null),
        pressurePercent: computePressurePercent(window5h, window7d),
        window5h,
        window7d,
        ...(!p.weekly && p.monthly != null ? { q7Title: '30d' } : {})
      })
    }
  }

  const localTotals = sumLocalWindows(snapshot)
  const localOption: CockpitGaugeSourceOption = {
    id: 'local',
    provider: 'local',
    poolId: null,
    label: 'Local',
    hasOfficialQuota: false,
    isActive: allAgents.some((a) => a.state !== 'done'),
    pressurePercent: 0,
    window5h: makeLocalWindowReading(localTotals.tokens5h, localTotals.cost5h),
    window7d: makeLocalWindowReading(localTotals.tokens7d, localTotals.cost7d)
  }

  const normalizedPin = typeof pinnedSourceId === 'string' ? pinnedSourceId.trim() : ''
  const isManualPinRequested = normalizedPin.length > 0 && normalizedPin !== 'auto'

  if (isManualPinRequested) {
    if (normalizedPin === 'local') {
      return {
        sourceId: 'local',
        provider: 'local',
        poolId: null,
        label: localOption.label,
        pinned: true,
        fellBackToAuto: false,
        mode: 'local',
        pressurePercent: 0,
        window5h: localOption.window5h,
        window7d: localOption.window7d,
        availableSources
      }
    }
    const found = availableSources.find((src) => src.id === normalizedPin)
    if (found) {
      return {
        sourceId: found.id,
        provider: found.provider,
        poolId: found.poolId,
        label: found.label,
        pinned: true,
        fellBackToAuto: false,
        mode: 'official',
        pressurePercent: found.pressurePercent,
        window5h: found.window5h,
        window7d: found.window7d,
        ...(found.q7Title ? { q7Title: found.q7Title } : {}),
        availableSources
      }
    }
  }

  const fellBackToAuto = isManualPinRequested
  const activeOfficial = availableSources.filter((src) => src.isActive)
  const candidatePool = activeOfficial.length > 0 ? activeOfficial : availableSources

  if (candidatePool.length > 0) {
    let best = candidatePool[0]
    for (let i = 1; i < candidatePool.length; i++) {
      if (candidatePool[i].pressurePercent > best.pressurePercent) {
        best = candidatePool[i]
      }
    }
    return {
      sourceId: best.id,
      provider: best.provider,
      poolId: best.poolId,
      label: best.label,
      pinned: false,
      fellBackToAuto,
      mode: 'official',
      pressurePercent: best.pressurePercent,
      window5h: best.window5h,
      window7d: best.window7d,
      ...(best.q7Title ? { q7Title: best.q7Title } : {}),
      availableSources
    }
  }

  return {
    sourceId: 'local',
    provider: 'local',
    poolId: null,
    label: localOption.label,
    pinned: false,
    fellBackToAuto,
    mode: 'local',
    pressurePercent: 0,
    window5h: localOption.window5h,
    window7d: localOption.window7d,
    availableSources
  }
}

// ============================================================================
// Second-Order Damped Spring Physics
// ============================================================================

export function stepGaugeSpring(
  cur: number,
  vel: number,
  target: number,
  dt: number,
  options?: GaugeSpringOptions
): GaugeSpringStepResult {
  const safeCur = Number.isFinite(cur) ? cur : 0
  const safeVel = Number.isFinite(vel) ? vel : 0
  const safeTarget = Number.isFinite(target) ? target : safeCur
  const min = options?.min ?? -Infinity
  const max = options?.max ?? Infinity
  const wn = options?.wn ?? 11.5
  const damping = options?.damping ?? 0.82

  if (!Number.isFinite(dt) || dt <= 0) {
    const alreadySettled =
      Math.abs(safeCur - safeTarget) < SETTLE_POS_EPS && Math.abs(safeVel) < SETTLE_VEL_EPS
    return {
      value: safeCur,
      velocity: safeVel,
      settled: alreadySettled
    }
  }

  if (Math.abs(safeCur - safeTarget) < SETTLE_POS_EPS && Math.abs(safeVel) < SETTLE_VEL_EPS) {
    return { value: safeTarget, velocity: 0, settled: true }
  }

  const clampedDt = Math.min(MAX_SPRING_DT, dt)
  const acc = -wn * wn * (safeCur - safeTarget) - 2 * damping * wn * safeVel
  const nextVel = safeVel + acc * clampedDt
  let nextVal = safeCur + nextVel * clampedDt

  if (Number.isFinite(min) && nextVal < min) nextVal = min
  if (Number.isFinite(max) && nextVal > max) nextVal = max

  if (Math.abs(nextVal - safeTarget) < SETTLE_POS_EPS && Math.abs(nextVel) < SETTLE_VEL_EPS) {
    return { value: safeTarget, velocity: 0, settled: true }
  }

  return { value: nextVal, velocity: nextVel, settled: false }
}

// ============================================================================
// 6-Theme Photorealistic Material Palettes
// ============================================================================

const MATERIAL_PALETTES: Record<CockpitVisualThemeId, InternalMaterialPalette> = {
  'orca-dark': {
    id: 'orca-dark',
    isLight: false,
    isTerminal: false,
    isAAA: false,
    useFaceplateTexture: true,
    glassGlare: 0.24,
    useShadows: true,
    needleWidthScale: 1,
    showTextStatusTags: false,
    bg: '#131720',
    dashTop: '#1c202a',
    dashBot: '#0f1218',
    dialCenter: '#131720',
    dialEdge: '#06080b',
    oledTop: '#06080c',
    oledBot: '#0d1119',
    oledBorder: '#2a3242',
    oledFg: null,
    oledSubFg: '#cbd5e1',
    wingTop: '#06080c',
    wingBot: '#06080c',
    wingBorder: '#2a3242',
    wingInsetShadow: null,
    wingBottomSpecular: null,
    wingTitleFg: '#9aa6bc',
    wingLabelFg: '#9aa6bc',
    wingValueFg: '#f8fafc',
    wingAccentFg: '#38bdf8',
    wingSparkline: '#38bdf8',
    bezelOuter: [
      '#1a1e26',
      '#7b879c',
      '#e6edf7',
      '#8996ab',
      '#262c38',
      '#151921',
      '#5a6578',
      '#c6d1e2',
      '#4c5566',
      '#1a1e26'
    ],
    barrelTop: '#090b0f',
    barrelMid: '#1d222e',
    barrelBot: '#465063',
    fg: '#f8fafc',
    muted: '#9aa6bc',
    numColor: '#d4dce8',
    tickMaj: '#e2e8f0',
    tickMin: '#5c677d',
    ok: '#22d3a0',
    warn: '#fb923c',
    crit: '#ff4d6d',
    accent: '#38bdf8',
    local: '#94a3b8',
    needleColor: '#ff6b4a',
    needleGlow: 'rgba(255, 72, 42, 0.36)',
    needleTop: '#ff6b4a',
    needleCore: '#fff1eb',
    needleBot: '#b91c1c',
    screwOuter: '#2d3442',
    screwInner: '#6b778c',
    arColor: 'rgba(96, 185, 255, 0.13)'
  },
  'orca-light': {
    id: 'orca-light',
    isLight: true,
    isTerminal: false,
    isAAA: false,
    useFaceplateTexture: true,
    glassGlare: 0.38,
    useShadows: true,
    needleWidthScale: 1,
    showTextStatusTags: false,
    bg: '#e3eaf4',
    dashTop: '#e3eaf4',
    dashBot: '#d3dce9',
    dialCenter: '#ffffff',
    dialEdge: '#dde5f0',
    oledTop: '#f1f5f9',
    oledBot: '#ffffff',
    oledBorder: '#94a3b8',
    oledFg: '#0f172a',
    oledSubFg: '#334155',
    wingTop: 'rgba(255, 255, 255, 0.82)',
    wingBot: 'rgba(238, 243, 249, 0.92)',
    wingBorder: 'rgba(100, 116, 139, 0.28)',
    wingInsetShadow: 'rgba(15, 23, 42, 0.10)',
    wingBottomSpecular: 'rgba(255, 255, 255, 0.85)',
    wingTitleFg: '#526074',
    wingLabelFg: '#475569',
    wingValueFg: '#0f172a',
    wingAccentFg: '#025c8f',
    wingSparkline: '#0284c7',
    bezelOuter: [
      '#64748b',
      '#cbd5e1',
      '#ffffff',
      '#dbe4f0',
      '#708096',
      '#475569',
      '#a6b5c9',
      '#ffffff',
      '#94a3b8',
      '#64748b'
    ],
    barrelTop: '#8896ab',
    barrelMid: '#c2cedf',
    barrelBot: '#ffffff',
    fg: '#0f172a',
    muted: '#475569',
    numColor: '#1e293b',
    tickMaj: '#1e293b',
    tickMin: '#7f8ea3',
    ok: '#046c4e',
    warn: '#9a3412',
    crit: '#991b1b',
    accent: '#0284c7',
    local: '#475569',
    needleColor: '#ef4444',
    needleGlow: 'rgba(220, 38, 38, 0.22)',
    needleTop: '#ef4444',
    needleCore: '#fee2e2',
    needleBot: '#991b1b',
    screwOuter: '#94a3b8',
    screwInner: '#f1f5f9',
    arColor: 'rgba(56, 140, 235, 0.12)'
  },
  'glass-dark': {
    id: 'glass-dark',
    isLight: false,
    isTerminal: false,
    isAAA: false,
    useFaceplateTexture: true,
    glassGlare: 0.3,
    useShadows: true,
    needleWidthScale: 1,
    showTextStatusTags: false,
    bg: '#0f1729',
    dashTop: '#172238',
    dashBot: '#090e1a',
    dialCenter: '#0f1729',
    dialEdge: '#04070e',
    oledTop: '#050811',
    oledBot: '#0c1324',
    oledBorder: 'rgba(165, 200, 248, 0.32)',
    oledFg: null,
    oledSubFg: '#cbd5e1',
    wingTop: '#050811',
    wingBot: '#050811',
    wingBorder: 'rgba(165, 200, 248, 0.32)',
    wingInsetShadow: null,
    wingBottomSpecular: null,
    wingTitleFg: '#a5b7d1',
    wingLabelFg: '#a5b7d1',
    wingValueFg: '#f8fafc',
    wingAccentFg: '#7dd3fc',
    wingSparkline: '#7dd3fc',
    bezelOuter: [
      '#1e293b',
      '#93b1d8',
      '#ffffff',
      '#9db8dc',
      '#1f2c42',
      '#0f172a',
      '#6d8bb5',
      '#e4effc',
      '#4b6385',
      '#1e293b'
    ],
    barrelTop: '#060a14',
    barrelMid: '#18243b',
    barrelBot: '#5e79a3',
    fg: '#f8fafc',
    muted: '#a5b7d1',
    numColor: '#dce8fa',
    tickMaj: '#e6f0ff',
    tickMin: '#5c7294',
    ok: '#34d399',
    warn: '#fb923c',
    crit: '#fb7185',
    accent: '#7dd3fc',
    local: '#94a3b8',
    needleColor: '#ff6f59',
    needleGlow: 'rgba(255, 82, 71, 0.42)',
    needleTop: '#ff6f59',
    needleCore: '#fff3f0',
    needleBot: '#b91c1c',
    screwOuter: '#2d3f5e',
    screwInner: '#9cb6db',
    arColor: 'rgba(125, 211, 252, 0.16)'
  },
  'glass-light': {
    id: 'glass-light',
    isLight: true,
    isTerminal: false,
    isAAA: false,
    useFaceplateTexture: true,
    glassGlare: 0.42,
    useShadows: true,
    needleWidthScale: 1,
    showTextStatusTags: false,
    bg: '#edf3fb',
    dashTop: '#edf3fb',
    dashBot: '#d9e4f2',
    dialCenter: '#fcfdff',
    dialEdge: '#d9e4f3',
    oledTop: '#eef4fb',
    oledBot: '#ffffff',
    oledBorder: '#94a3b8',
    oledFg: '#0f172a',
    oledSubFg: '#334155',
    wingTop: 'rgba(255, 255, 255, 0.84)',
    wingBot: 'rgba(237, 243, 250, 0.92)',
    wingBorder: 'rgba(100, 116, 139, 0.28)',
    wingInsetShadow: 'rgba(15, 23, 42, 0.10)',
    wingBottomSpecular: 'rgba(255, 255, 255, 0.88)',
    wingTitleFg: '#526074',
    wingLabelFg: '#475569',
    wingValueFg: '#0f172a',
    wingAccentFg: '#025c8f',
    wingSparkline: '#0284c7',
    bezelOuter: [
      '#6e829e',
      '#d6e3f5',
      '#ffffff',
      '#d0dff2',
      '#6c809c',
      '#4c5f78',
      '#b0c4de',
      '#ffffff',
      '#8fa5c2',
      '#6e829e'
    ],
    barrelTop: '#7f93b0',
    barrelMid: '#c4d4e8',
    barrelBot: '#ffffff',
    fg: '#0f172a',
    muted: '#475569',
    numColor: '#1e293b',
    tickMaj: '#1e293b',
    tickMin: '#788ca8',
    ok: '#046c4e',
    warn: '#9a3412',
    crit: '#991b1b',
    accent: '#025c8f',
    local: '#475569',
    needleColor: '#ef4444',
    needleGlow: 'rgba(220, 38, 38, 0.24)',
    needleTop: '#ef4444',
    needleCore: '#fee2e2',
    needleBot: '#991b1b',
    screwOuter: '#8da1bd',
    screwInner: '#f8fafc',
    arColor: 'rgba(56, 152, 255, 0.14)'
  },
  terminal: {
    id: 'terminal',
    isLight: false,
    isTerminal: true,
    isAAA: false,
    useFaceplateTexture: false,
    glassGlare: 0,
    useShadows: false,
    needleWidthScale: 1,
    showTextStatusTags: false,
    bg: '#050906',
    dashTop: '#050906',
    dashBot: '#050906',
    dialCenter: '#050906',
    dialEdge: '#050906',
    oledTop: '#030604',
    oledBot: '#030604',
    oledBorder: '#388e56',
    oledFg: null,
    oledSubFg: '#cbd5e1',
    wingTop: '#030604',
    wingBot: '#030604',
    wingBorder: '#388e56',
    wingInsetShadow: null,
    wingBottomSpecular: null,
    wingTitleFg: '#86efac',
    wingLabelFg: '#86efac',
    wingValueFg: '#4ade80',
    wingAccentFg: '#5ce1ff',
    wingSparkline: '#5ce1ff',
    bezelOuter: ['#388e56', '#388e56'],
    barrelTop: '#050906',
    barrelMid: '#050906',
    barrelBot: '#050906',
    fg: '#4ade80',
    muted: '#86efac',
    numColor: '#4ade80',
    tickMaj: '#4ade80',
    tickMin: '#26613b',
    ok: '#4ade80',
    warn: '#facc15',
    crit: '#ff5a5f',
    accent: '#5ce1ff',
    local: '#86efac',
    needleColor: '#5ce1ff',
    needleGlow: 'rgba(92, 225, 255, 0.22)',
    needleTop: '#5ce1ff',
    needleCore: '#e0faff',
    needleBot: '#0284c7',
    screwOuter: '#14532d',
    screwInner: '#4ade80',
    arColor: 'transparent'
  },
  aaa: {
    id: 'aaa',
    isLight: false,
    isTerminal: false,
    isAAA: true,
    useFaceplateTexture: false,
    glassGlare: 0,
    useShadows: false,
    needleWidthScale: 1.5,
    showTextStatusTags: true,
    bg: '#000000',
    dashTop: '#000000',
    dashBot: '#000000',
    dialCenter: '#000000',
    dialEdge: '#000000',
    oledTop: '#000000',
    oledBot: '#000000',
    oledBorder: '#ffffff',
    oledFg: '#ffffff',
    oledSubFg: '#ffffff',
    wingTop: '#000000',
    wingBot: '#000000',
    wingBorder: '#ffffff',
    wingInsetShadow: null,
    wingBottomSpecular: null,
    wingTitleFg: '#cbd5e1',
    wingLabelFg: '#cbd5e1',
    wingValueFg: '#ffffff',
    wingAccentFg: '#7dd3fc',
    wingSparkline: '#7dd3fc',
    bezelOuter: ['#ffffff', '#ffffff'],
    barrelTop: '#000000',
    barrelMid: '#000000',
    barrelBot: '#000000',
    fg: '#ffffff',
    muted: '#e5e7eb',
    numColor: '#ffffff',
    tickMaj: '#ffffff',
    tickMin: '#9ca3af',
    ok: '#4ade80',
    warn: '#facc15',
    crit: '#ff859b',
    accent: '#7dd3fc',
    local: '#e5e7eb',
    needleColor: '#ffe600',
    needleGlow: 'transparent',
    needleTop: '#ffe600',
    needleCore: '#ffe600',
    needleBot: '#ffe600',
    screwOuter: '#ffffff',
    screwInner: '#ffffff',
    arColor: 'transparent'
  }
}

export function resolveCockpitThemePalette(
  theme: PanelTheme,
  isLight = false
): CockpitThemePalette {
  let id: CockpitVisualThemeId
  if (theme === 'aaa') id = 'aaa'
  else if (theme === 'terminal') id = 'terminal'
  else if (theme === 'glass-light') id = 'glass-light'
  else if (theme === 'glass-dark') id = 'glass-dark'
  else id = isLight ? 'orca-light' : 'orca-dark'
  return { ...MATERIAL_PALETTES[id] }
}

function getInternalPalette(theme: PanelTheme, isLight: boolean): InternalMaterialPalette {
  const pub = resolveCockpitThemePalette(theme, isLight)
  return MATERIAL_PALETTES[pub.id]
}

// ============================================================================
// Procedural 2x2 Woven Carbon Fiber / Satin Aluminum Pattern Cache
// ============================================================================

const patternCache = new WeakMap<CanvasRenderingContext2D, { carbon?: CanvasPattern | null; silver?: CanvasPattern | null }>()

function getFaceplatePattern(
  ctx: CanvasRenderingContext2D,
  isLight: boolean
): CanvasPattern | string {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return isLight ? '#e8eef6' : '#10141c'
  }
  let entry = patternCache.get(ctx)
  if (!entry) {
    entry = {}
    patternCache.set(ctx, entry)
  }
  const key = isLight ? 'silver' : 'carbon'
  if (entry[key] !== undefined) {
    return entry[key] ?? (isLight ? '#e8eef6' : '#10141c')
  }

  const tile = document.createElement('canvas')
  tile.width = 16
  tile.height = 16
  const tctx = typeof tile.getContext === 'function' ? tile.getContext('2d') : null
  if (!tctx || typeof ctx.createPattern !== 'function') {
    entry[key] = null
    return isLight ? '#e8eef6' : '#10141c'
  }

  if (isLight) {
    tctx.fillStyle = '#eef3f9'
    tctx.fillRect(0, 0, 16, 16)
    tctx.fillStyle = 'rgba(15, 23, 42, 0.032)'
    for (let y = 0; y < 16; y += 2) tctx.fillRect(0, y, 16, 1)
    tctx.fillStyle = 'rgba(255, 255, 255, 0.45)'
    for (let y = 1; y < 16; y += 4) tctx.fillRect(0, y, 16, 1)
  } else {
    tctx.fillStyle = '#0a0c11'
    tctx.fillRect(0, 0, 16, 16)
    const cell = 4
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        const phase = (row + col) % 4
        const x = col * cell
        const y = row * cell
        if (phase === 0 || phase === 1) {
          const g = tctx.createLinearGradient(x, y, x + cell, y + cell)
          g.addColorStop(0, '#232936')
          g.addColorStop(0.5, '#171b24')
          g.addColorStop(1, '#0d1016')
          tctx.fillStyle = g
          tctx.fillRect(x, y, cell, cell)
          tctx.fillStyle = 'rgba(255,255,255,0.06)'
          tctx.fillRect(x, y, cell, 1)
        } else {
          const g = tctx.createLinearGradient(x + cell, y, x, y + cell)
          g.addColorStop(0, '#191e28')
          g.addColorStop(0.5, '#10131a')
          g.addColorStop(1, '#080a0f')
          tctx.fillStyle = g
          tctx.fillRect(x, y, cell, cell)
        }
      }
    }
  }

  const pat = ctx.createPattern(tile, 'repeat')
  entry[key] = pat
  return pat ?? (isLight ? '#e8eef6' : '#10141c')
}

// ============================================================================
// 2D-PBR Photorealistic Deep-Barrel 3D Canvas Rendering Engine
// ============================================================================

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath()
    ctx.roundRect(x, y, w, h, r)
    return
  }
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.lineTo(x + w - rad, y)
  ctx.lineTo(x + w, y + rad)
  ctx.lineTo(x + w, y + h - rad)
  ctx.lineTo(x + w - rad, y + h)
  ctx.lineTo(x + rad, y + h)
  ctx.lineTo(x, y + h - rad)
  ctx.lineTo(x, y + rad)
  ctx.closePath()
}

function drawDashboardFaceplate(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pal: InternalMaterialPalette
): void {
  if (!pal.useFaceplateTexture) {
    ctx.fillStyle = pal.dashTop
    ctx.fillRect(0, 0, w, h)
    return
  }

  // 1. Base woven carbon or satin silver faceplate
  ctx.fillStyle = getFaceplatePattern(ctx, pal.isLight)
  ctx.fillRect(0, 0, w, h)

  // 2. Sculpted curved binnacle hood shadow from top lip
  const hood = ctx.createLinearGradient(0, 0, 0, h)
  hood.addColorStop(0, pal.isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(0, 0, 0, 0.62)')
  hood.addColorStop(0.24, pal.isLight ? 'rgba(255, 255, 255, 0.06)' : 'rgba(255, 255, 255, 0.02)')
  hood.addColorStop(0.82, 'rgba(0, 0, 0, 0)')
  hood.addColorStop(1, pal.isLight ? 'rgba(15, 23, 42, 0.10)' : 'rgba(0, 0, 0, 0.45)')
  ctx.fillStyle = hood
  ctx.fillRect(0, 0, w, h)

  // 3. Subtle overhead cockpit spotlight vignette centered on main gauge
  const spot = ctx.createRadialGradient(w * 0.5, h * 0.35, 10, w * 0.5, h * 0.5, w * 0.6)
  spot.addColorStop(0, pal.isLight ? 'rgba(255, 255, 255, 0.35)' : 'rgba(148, 179, 224, 0.09)')
  spot.addColorStop(1, 'rgba(0, 0, 0, 0)')
  ctx.fillStyle = spot
  ctx.fillRect(0, 0, w, h)

  // 4. Four corner machined micro hex bolts
  const inset = 8
  const corners: Array<[number, number]> = [
    [inset, inset],
    [w - inset, inset],
    [inset, h - inset],
    [w - inset, h - inset]
  ]
  for (const [bx, by] of corners) {
    ctx.beginPath()
    ctx.arc(bx, by, 3.6, 0, Math.PI * 2)
    ctx.fillStyle = pal.isLight ? 'rgba(15,23,42,0.18)' : 'rgba(0,0,0,0.75)'
    ctx.fill()

    const bg = ctx.createLinearGradient(bx - 3, by - 3, bx + 3, by + 3)
    bg.addColorStop(0, pal.screwInner)
    bg.addColorStop(1, pal.screwOuter)
    ctx.beginPath()
    ctx.arc(bx, by, 2.8, 0, Math.PI * 2)
    ctx.fillStyle = bg
    ctx.fill()

    ctx.beginPath()
    ctx.arc(bx, by, 1.15, 0, Math.PI * 2)
    ctx.fillStyle = pal.isLight ? '#475569' : '#090b0f'
    ctx.fill()
  }
}

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace'
const SANS_FONT = 'Inter, system-ui, sans-serif'

export function fitFontPx(
  ctx: CanvasRenderingContext2D,
  text: string,
  weight: number | string,
  family: string,
  idealPx: number,
  minPx: number,
  maxWidth: number
): number {
  const safeIdeal = Math.max(minPx, idealPx)
  const safeMax = Math.max(1, maxWidth)
  let px = safeIdeal
  while (px > minPx) {
    ctx.font = `${weight} ${px}px ${family}`
    if (ctx.measureText(text).width <= safeMax) {
      return px
    }
    px = Math.max(minPx, Math.round((px - 0.5) * 2) / 2)
  }
  ctx.font = `${weight} ${minPx}px ${family}`
  return minPx
}

interface DrawGaugeParams {
  cx: number
  cy: number
  r: number
  valueNorm: number
  startDeg: number
  endDeg: number
  pal: InternalMaterialPalette
  majorCount: number
  minorPerMajor: number
  maxNum: number | null
  warnStart: number | null
  redStart: number | null
  accentColor: string
  centerText: string
  subText: string
  topSub: string | null
  bottomSub?: string | null
  bottomSubMaxW?: number
  capBadgeOffsetX?: number
  capBadgeOffsetY?: number
  idealValuePx?: number
  isMain: boolean
  isLocal: boolean
  isNa?: boolean
  aaaBadge?: string
}

function drawBarrelCapBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  y: number,
  label: string,
  pal: InternalMaterialPalette,
  accentColor: string,
  aaaBadge?: string
): void {
  ctx.save()
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'

  if (pal.showTextStatusTags && aaaBadge) {
    const text = label.endsWith(aaaBadge) ? label : `${label} · ${aaaBadge}`
    ctx.font = `700 10.5px ${MONO_FONT}`
    const textW = Math.ceil(ctx.measureText(text).width)
    const pw = Math.max(56, textW + 12)
    const ph = 16
    drawRoundedRectPath(ctx, cx - pw / 2, y - ph / 2, pw, ph, 3)
    ctx.fillStyle = '#000000'
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = accentColor
    ctx.stroke()

    ctx.fillStyle = accentColor
    ctx.fillText(text, cx, y + 0.5)
    ctx.restore()
    return
  }

  ctx.font = `700 10px ${SANS_FONT}`
  const textW = Math.ceil(ctx.measureText(label).width)
  const pw = Math.max(30, textW + 12)
  const ph = 15
  drawRoundedRectPath(ctx, cx - pw / 2, y - ph / 2, pw, ph, 7.5)
  ctx.fillStyle = pal.isTerminal
    ? '#030604'
    : pal.isLight
      ? 'rgba(255, 255, 255, 0.86)'
      : 'rgba(10, 14, 22, 0.88)'
  ctx.fill()
  ctx.lineWidth = 1
  ctx.strokeStyle = pal.isTerminal
    ? '#388e56'
    : pal.isLight
      ? 'rgba(15, 23, 42, 0.22)'
      : 'rgba(148, 163, 184, 0.28)'
  ctx.stroke()

  ctx.fillStyle = pal.numColor
  ctx.fillText(label, cx, y + 0.5)
  ctx.restore()
}

function drawPhotorealGauge(ctx: CanvasRenderingContext2D, opts: DrawGaugeParams): void {
  const {
    cx,
    cy,
    r,
    valueNorm,
    startDeg,
    endDeg,
    pal,
    majorCount,
    minorPerMajor,
    maxNum,
    warnStart,
    redStart,
    accentColor,
    centerText,
    subText,
    bottomSub = null,
    bottomSubMaxW,
    capBadgeOffsetX = 0,
    capBadgeOffsetY = 0,
    idealValuePx,
    isMain,
    isLocal,
    isNa = false,
    aaaBadge
  } = opts

  const toRad = (d: number) => (d * Math.PI) / 180
  const startRad = toRad(startDeg)
  const endRad = toRad(endDeg)
  const sweepRad = endRad - startRad
  const v = isLocal || isNa ? 0 : clampNumber(valueNorm, 0, 1)
  const needleRad = toRad(computeCockpitNeedleAngleDeg(v * 100, startDeg, endDeg))

  // 1. Deep Grounded Contact Shadow & Recessed Dash Well
  if (pal.useShadows) {
    ctx.save()
    ctx.shadowColor = pal.isLight ? 'rgba(15, 23, 42, 0.34)' : 'rgba(0, 0, 0, 0.88)'
    ctx.shadowBlur = isMain ? 22 : 14
    ctx.shadowOffsetX = 0
    ctx.shadowOffsetY = isMain ? 8 : 5
    ctx.beginPath()
    ctx.arc(cx, cy, r + 1, 0, Math.PI * 2)
    ctx.fillStyle = '#050608'
    ctx.fill()
    ctx.restore()

    ctx.beginPath()
    ctx.arc(cx, cy, r + 1.5, 0, Math.PI * 2)
    ctx.strokeStyle = pal.isLight ? 'rgba(15,23,42,0.22)' : 'rgba(0,0,0,0.92)'
    ctx.lineWidth = 2.5
    ctx.stroke()
  }

  // 2. Multi-Ring Lathe-Turned Brushed Titanium Bezel + Deep Inner Barrel Wall
  const outerBezelW = pal.isTerminal
    ? 3
    : pal.isAAA
      ? 3.5
      : isMain
        ? Math.max(4.5, r * 0.072)
        : Math.max(3, r * 0.068)
  const barrelDepthW =
    pal.isTerminal || pal.isAAA ? 0 : isMain ? r * 0.048 : r * 0.044
  const dialR = r - outerBezelW - barrelDepthW

  if (pal.isAAA) {
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fillStyle = '#000000'
    ctx.fill()
    ctx.lineWidth = 2.0
    ctx.strokeStyle = '#ffffff'
    ctx.stroke()
  } else if (pal.isTerminal) {
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fillStyle = '#050906'
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = '#388e56'
    ctx.stroke()
  } else {
    // Ring A: 10-stop anisotropic brushed metallic conical shoulder
    let conic: CanvasGradient
    if (typeof ctx.createConicGradient === 'function') {
      conic = ctx.createConicGradient(-Math.PI * 0.72, cx, cy)
      pal.bezelOuter.forEach((c, i) => conic.addColorStop(i / (pal.bezelOuter.length - 1), c))
    } else {
      conic = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r)
      conic.addColorStop(0, pal.bezelOuter[2] ?? '#e6edf7')
      conic.addColorStop(1, pal.bezelOuter[5] ?? '#151921')
    }
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fillStyle = conic
    ctx.fill()

    // Ultra-fine concentric lathe-turned metallic grooves on bezel (1.4px pitch)
    ctx.save()
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.arc(cx, cy, r - outerBezelW, 0, Math.PI * 2, true)
    ctx.clip()
    for (let rad = r - outerBezelW + 1.0, idx = 0; rad < r; rad += 1.4, idx++) {
      ctx.beginPath()
      ctx.arc(cx, cy, rad, 0, Math.PI * 2)
      ctx.strokeStyle = idx % 2 === 0 ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.18)'
      ctx.lineWidth = 0.6
      ctx.stroke()
    }
    ctx.restore()

    // Ring B: Razor-sharp 1px specular crown edge
    const crownR = r - outerBezelW * 0.85
    const crownGrad = ctx.createLinearGradient(cx - crownR, cy - crownR, cx + crownR, cy + crownR)
    crownGrad.addColorStop(0, 'rgba(255,255,255,0.72)')
    crownGrad.addColorStop(0.35, 'rgba(255,255,255,0.12)')
    crownGrad.addColorStop(0.7, 'rgba(0,0,0,0.35)')
    crownGrad.addColorStop(1, 'rgba(255,255,255,0.38)')
    ctx.beginPath()
    ctx.arc(cx, cy, crownR, 0, Math.PI * 2)
    ctx.strokeStyle = crownGrad
    ctx.lineWidth = 1
    ctx.stroke()

    // Ring C: Deep Sloping Inner Barrel Wall
    const barrelOuterR = r - outerBezelW
    const barrelGrad = ctx.createLinearGradient(
      cx - barrelOuterR * 0.5,
      cy - barrelOuterR,
      cx + barrelOuterR * 0.5,
      cy + barrelOuterR
    )
    barrelGrad.addColorStop(0, pal.barrelTop)
    barrelGrad.addColorStop(0.55, pal.barrelMid)
    barrelGrad.addColorStop(1, pal.barrelBot)
    ctx.beginPath()
    ctx.arc(cx, cy, barrelOuterR, 0, Math.PI * 2)
    ctx.fillStyle = barrelGrad
    ctx.fill()

    // Indirect bounced glow on inner barrel wall when gauge is active
    if (!isLocal && v > 0.15) {
      ctx.save()
      ctx.beginPath()
      ctx.arc(cx, cy, barrelOuterR, 0, Math.PI * 2)
      ctx.arc(cx, cy, dialR, 0, Math.PI * 2, true)
      ctx.clip()
      ctx.beginPath()
      ctx.arc(cx, cy, dialR + barrelDepthW * 0.45, startRad, needleRad)
      ctx.strokeStyle = accentColor
      ctx.globalAlpha = pal.isLight ? 0.18 : 0.28
      ctx.lineWidth = barrelDepthW * 1.1
      ctx.stroke()
      ctx.restore()
    }
  }

  // 3. Recessed Multi-Layer Dial Face
  ctx.save()
  ctx.beginPath()
  ctx.arc(cx, cy, dialR, 0, Math.PI * 2)
  ctx.clip()

  const dGrad = ctx.createRadialGradient(cx, cy - dialR * 0.18, dialR * 0.08, cx, cy, dialR)
  dGrad.addColorStop(0, pal.dialCenter)
  dGrad.addColorStop(1, pal.dialEdge)
  ctx.fillStyle = dGrad
  ctx.fillRect(cx - dialR, cy - dialR, dialR * 2, dialR * 2)

  if (pal.useFaceplateTexture) {
    ctx.globalAlpha = pal.isLight ? 0.16 : 0.22
    ctx.fillStyle = getFaceplatePattern(ctx, pal.isLight)
    ctx.fillRect(cx - dialR, cy - dialR, dialR * 2, dialR * 2)
    ctx.globalAlpha = 1

    const overhang = ctx.createRadialGradient(
      cx + dialR * 0.14,
      cy + dialR * 0.18,
      dialR * 0.62,
      cx,
      cy,
      dialR * 1.05
    )
    overhang.addColorStop(0, 'rgba(0,0,0,0)')
    overhang.addColorStop(0.75, pal.isLight ? 'rgba(15,23,42,0.06)' : 'rgba(0,0,0,0.20)')
    overhang.addColorStop(1, pal.isLight ? 'rgba(15,23,42,0.16)' : 'rgba(0,0,0,0.45)')
    ctx.fillStyle = overhang
    ctx.fillRect(cx - dialR, cy - dialR, dialR * 2, dialR * 2)
  }

  // 4. Edge-Lit Optical Light-Guide Arc (drawn beneath ticks & numerals)
  const trackR = dialR * 0.87
  const arcThickness = isMain ? 5.6 : 4.6
  ctx.beginPath()
  ctx.arc(cx, cy, trackR, startRad, endRad)
  ctx.strokeStyle = pal.isAAA
    ? '#374151'
    : pal.isLight
      ? 'rgba(15,23,42,0.20)'
      : 'rgba(255,255,255,0.15)'
  ctx.lineWidth = arcThickness
  ctx.lineCap = 'round'
  ctx.stroke()

  if (!isLocal && !isNa && warnStart !== null && redStart !== null) {
    const wR = startRad + sweepRad * clampNumber(warnStart, 0, 1)
    const rR = startRad + sweepRad * clampNumber(redStart, 0, 1)
    if (rR > wR) {
      ctx.beginPath()
      ctx.arc(cx, cy, trackR, wR, rR)
      ctx.strokeStyle = pal.warn
      ctx.globalAlpha = v >= warnStart ? 1.0 : 0.45
      ctx.lineWidth = arcThickness
      ctx.stroke()
    }

    ctx.beginPath()
    ctx.arc(cx, cy, trackR, rR, endRad)
    ctx.strokeStyle = pal.crit
    ctx.globalAlpha = v >= redStart ? 1.0 : 0.58
    ctx.lineWidth = arcThickness
    ctx.stroke()
    ctx.globalAlpha = 1
  }

  if (!isLocal && v > 0.008) {
    if (!pal.isAAA) {
      ctx.save()
      ctx.beginPath()
      ctx.arc(cx, cy, trackR, startRad, needleRad)
      ctx.strokeStyle = accentColor
      ctx.globalAlpha = pal.isTerminal ? 0.14 : pal.isLight ? 0.2 : 0.3
      ctx.lineWidth = isMain ? 10.5 : 8.5
      ctx.lineCap = 'round'
      ctx.stroke()
      ctx.restore()
    }
    ctx.beginPath()
    ctx.arc(cx, cy, trackR, startRad, needleRad)
    ctx.strokeStyle = accentColor
    ctx.lineWidth = arcThickness
    ctx.lineCap = 'round'
    ctx.stroke()

    if (!pal.isAAA && !pal.isTerminal) {
      ctx.beginPath()
      ctx.arc(cx, cy, trackR, startRad, needleRad)
      ctx.strokeStyle = 'rgba(255,255,255,0.55)'
      ctx.lineWidth = 1.1
      ctx.lineCap = 'round'
      ctx.stroke()
    }
  }

  // 5. Raised 3D Metallic Ticks (layered ABOVE optical arc so redline ticks stay crisp)
  const effectiveMinor = !isMain && r < 50 ? 2 : minorPerMajor
  const totalTicks = majorCount * effectiveMinor
  const tickOuter = dialR * 0.81
  const majorTickLen = isMain ? 7.5 : 5.6
  for (let i = 0; i <= totalTicks; i++) {
    const f = i / totalTicks
    const a = startRad + sweepRad * f
    const isMaj = i % effectiveMinor === 0
    const len = isMaj ? majorTickLen : isMain ? 3.8 : 2.8
    const x1 = cx + Math.cos(a) * (tickOuter - len)
    const y1 = cy + Math.sin(a) * (tickOuter - len)
    const x2 = cx + Math.cos(a) * tickOuter
    const y2 = cy + Math.sin(a) * tickOuter
    const inRed = !isLocal && !isNa && redStart !== null && f >= redStart

    if (isMaj && pal.useShadows) {
      ctx.beginPath()
      ctx.moveTo(x1 + 0.8, y1 + 1.2)
      ctx.lineTo(x2 + 0.8, y2 + 1.2)
      ctx.strokeStyle = 'rgba(0,0,0,0.6)'
      ctx.lineWidth = isMain ? 2.3 : 1.8
      ctx.stroke()
    }

    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.strokeStyle = inRed ? pal.crit : isMaj ? pal.tickMaj : pal.tickMin
    ctx.lineWidth = isMaj ? (isMain ? 2.1 : 1.6) : 1.0
    ctx.stroke()
  }

  // Extended +2px radial threshold markers at warnStart & redStart for 150ms glance readability
  if (!isLocal && !isNa) {
    const thresholdMarkers: Array<[number | null, string]> = [
      [warnStart, pal.warn],
      [redStart, pal.crit]
    ]
    const markerLen = majorTickLen + 2
    for (const [frac, col] of thresholdMarkers) {
      if (frac === null || frac <= 0 || frac >= 1) continue
      const a = startRad + sweepRad * clampNumber(frac, 0, 1)
      ctx.beginPath()
      ctx.moveTo(cx + Math.cos(a) * (tickOuter - markerLen), cy + Math.sin(a) * (tickOuter - markerLen))
      ctx.lineTo(cx + Math.cos(a) * tickOuter, cy + Math.sin(a) * tickOuter)
      ctx.strokeStyle = col
      ctx.lineWidth = isMain ? 2.4 : 1.9
      ctx.lineCap = 'round'
      ctx.stroke()
    }
  }

  // Embedded 7-LED Shift-Light arc inside main dial upper crown (clear of 120 numeral)
  if (isMain) {
    const ledArcR = dialR * (r >= 70 ? 0.36 : 0.31)
    const ledOuterR = r >= 70 ? 2.5 : 2.0
    const ledInnerR = r >= 70 ? 1.9 : 1.5
    for (let i = 0; i < 7; i++) {
      const la = toRad(-117 + i * 9)
      const lx = cx + Math.cos(la) * ledArcR
      const ly = cy + Math.sin(la) * ledArcR
      const lit = v >= 0.32 + (i / 7) * 0.58
      const lc = i < 3 ? pal.ok : i < 5 ? pal.warn : pal.crit
      ctx.beginPath()
      ctx.arc(lx, ly, ledOuterR, 0, Math.PI * 2)
      ctx.fillStyle = pal.isLight ? '#cbd5e1' : '#080a0e'
      ctx.fill()
      if (lit) {
        ctx.beginPath()
        ctx.arc(lx, ly, ledInnerR, 0, Math.PI * 2)
        ctx.fillStyle = lc
        ctx.fill()
      }
    }
  }

  // 6. Backlit 3D Physical Needle (layered BENEATH printed numerals & OLED for zero text occlusion!)
  const hubR = isMain ? (r >= 72 ? 8.5 : 7.5) : 5.0
  const nLen = dialR * (isMain ? 0.77 : 0.74)
  const nTail = isMain ? dialR * 0.22 : Math.min(dialR * 0.14, hubR + 1.5)
  const baseW = (isMain ? 3.0 : 2.1) * pal.needleWidthScale
  const tipW = (pal.isAAA ? 1.25 : 0.75) * pal.needleWidthScale

  if (!isLocal) {
    if (!pal.isAAA) {
      ctx.save()
      ctx.translate(cx, cy)
      ctx.rotate(needleRad)
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.lineTo(nLen, 0)
      ctx.strokeStyle = isMain ? pal.needleGlow : accentColor
      ctx.globalAlpha = isMain ? 0.85 : 0.2
      ctx.lineWidth = isMain ? 8 : 6
      ctx.lineCap = 'round'
      ctx.stroke()
      ctx.restore()
    }

    if (pal.useShadows) {
      ctx.save()
      ctx.translate(cx + 2.0, cy + 3.2)
      ctx.rotate(needleRad)
      ctx.shadowColor = 'rgba(0,0,0,0.62)'
      ctx.shadowBlur = 4
      ctx.beginPath()
      ctx.moveTo(-nTail, -baseW * 0.75)
      ctx.lineTo(nLen, -tipW)
      ctx.lineTo(nLen, tipW)
      ctx.lineTo(-nTail, baseW * 0.75)
      ctx.closePath()
      ctx.fillStyle = pal.isLight ? 'rgba(15,23,42,0.26)' : 'rgba(0,0,0,0.54)'
      ctx.fill()
      ctx.restore()
    }

    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(needleRad)
    ctx.beginPath()
    ctx.moveTo(-nTail, 0)
    ctx.lineTo(-nTail, -baseW)
    ctx.lineTo(nLen, -tipW)
    ctx.lineTo(nLen, 0)
    ctx.closePath()
    ctx.fillStyle = isMain
      ? pal.needleTop
      : pal.isAAA
        ? isNa
          ? pal.muted
          : pal.needleColor
        : accentColor
    ctx.fill()
    ctx.beginPath()
    ctx.moveTo(-nTail, 0)
    ctx.lineTo(nLen, 0)
    ctx.lineTo(nLen, tipW)
    ctx.lineTo(-nTail, baseW)
    ctx.closePath()
    ctx.fillStyle = isMain
      ? pal.needleBot
      : pal.isAAA
        ? isNa
          ? pal.muted
          : pal.needleColor
        : accentColor
    ctx.globalAlpha = pal.isAAA ? 1 : 0.82
    ctx.fill()
    ctx.globalAlpha = 1
    if (!pal.isAAA) {
      if (!isMain && pal.isLight) {
        ctx.beginPath()
        ctx.moveTo(-nTail, -baseW)
        ctx.lineTo(nLen, -tipW)
        ctx.lineTo(nLen, tipW)
        ctx.lineTo(-nTail, baseW)
        ctx.closePath()
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.55)'
        ctx.lineWidth = 0.7
        ctx.lineJoin = 'round'
        ctx.stroke()
      } else {
        ctx.beginPath()
        ctx.moveTo(4, 0)
        ctx.lineTo(nLen * 0.94, 0)
        ctx.strokeStyle = isMain ? pal.needleCore : 'rgba(255,255,255,0.72)'
        ctx.lineWidth = isMain ? 1.1 : 0.8
        ctx.stroke()
      }
    }
    ctx.restore()
  }

  // 7. Crisp Motorsport Numerals (layered ABOVE needle with halo stroke so needle NEVER obscures "80"!)
  if (isMain && maxNum !== null) {
    for (let i = 1; i < totalTicks; i++) {
      if (i % effectiveMinor !== 0) continue
      const f = i / totalTicks
      const a = startRad + sweepRad * f
      const inRed = !isLocal && !isNa && redStart !== null && f >= redStart
      const cosA = Math.cos(a)
      // Pull horizontal side numerals (40 & 200) slightly further inward so "200" never touches 3-o'clock tick
      const sidePull = Math.abs(cosA) > 0.85 ? (r >= 70 ? 5.5 : 4.5) : 0
      const numR = tickOuter - 7.5 - (r >= 70 ? 10.5 : 8.5) - sidePull
      const nx = cx + cosA * numR
      const ny = cy + Math.sin(a) * numR
      const numVal = Math.round(f * maxNum)

      ctx.font = `700 ${r >= 70 ? 9.5 : 8.2}px ${SANS_FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.lineJoin = 'round'
      ctx.lineWidth = pal.isAAA ? 3.5 : 2.8
      ctx.strokeStyle = pal.isAAA ? '#000000' : pal.dialCenter
      ctx.strokeText(String(numVal), nx, ny)
      ctx.fillStyle = inRed ? pal.crit : pal.numColor
      ctx.fillText(String(numVal), nx, ny)
    }
  }

  // 8. 3-Tier CNC-Turned Machined Center Hub Cap (on top of needle pivot)
  if (pal.useShadows) {
    ctx.beginPath()
    ctx.arc(cx + 0.8, cy + 1.5, hubR + 0.8, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(0,0,0,0.65)'
    ctx.fill()

    const hGrad = ctx.createLinearGradient(cx - hubR, cy - hubR, cx + hubR, cy + hubR)
    hGrad.addColorStop(0, '#eef2f6')
    hGrad.addColorStop(0.45, '#64748b')
    hGrad.addColorStop(1, '#1e293b')
    ctx.beginPath()
    ctx.arc(cx, cy, hubR, 0, Math.PI * 2)
    ctx.fillStyle = hGrad
    ctx.fill()

    const bossGrad = ctx.createRadialGradient(
      cx - hubR * 0.25,
      cy - hubR * 0.25,
      0.5,
      cx,
      cy,
      hubR * 0.68
    )
    bossGrad.addColorStop(0, '#475569')
    bossGrad.addColorStop(0.55, '#181e29')
    bossGrad.addColorStop(1, '#090c12')
    ctx.beginPath()
    ctx.arc(cx, cy, hubR * 0.68, 0, Math.PI * 2)
    ctx.fillStyle = bossGrad
    ctx.fill()

    ctx.beginPath()
    ctx.arc(cx - hubR * 0.28, cy - hubR * 0.28, hubR * 0.18, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(255,255,255,0.85)'
    ctx.fill()
  } else {
    ctx.beginPath()
    ctx.arc(cx, cy, hubR * 0.78, 0, Math.PI * 2)
    ctx.fillStyle = pal.fg
    ctx.fill()
  }

  // 9. Recessed Smoked-Glass OLED (dark) / Reflective Silver-LCD (light) Readout Window
  if (isMain) {
    const ow = dialR * 1.28
    const oh = dialR * 0.535
    const ox = cx - ow / 2
    const oy = Math.max(cy + dialR * 0.18, cy + hubR + 1.85)
    const og = ctx.createLinearGradient(ox, oy, ox, oy + oh)
    og.addColorStop(0, pal.oledTop)
    og.addColorStop(1, pal.oledBot)
    drawRoundedRectPath(ctx, ox, oy, ow, oh, 6)
    ctx.fillStyle = og
    ctx.fill()

    if (pal.isLight) {
      ctx.save()
      drawRoundedRectPath(ctx, ox, oy, ow, oh, 6)
      ctx.clip()
      const innerShadow = ctx.createLinearGradient(ox, oy, ox, oy + 2)
      innerShadow.addColorStop(0, 'rgba(15, 23, 42, 0.07)')
      innerShadow.addColorStop(1, 'rgba(15, 23, 42, 0)')
      ctx.fillStyle = innerShadow
      ctx.fillRect(ox, oy, ow, 2)
      ctx.beginPath()
      ctx.moveTo(ox + 4, oy + oh - 1)
      ctx.lineTo(ox + ow - 4, oy + oh - 1)
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)'
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.restore()
    } else if (!pal.isAAA && !pal.isTerminal) {
      ctx.beginPath()
      ctx.moveTo(ox + 4, oy + 1.5)
      ctx.lineTo(ox + ow - 4, oy + 1.5)
      ctx.strokeStyle = 'rgba(0,0,0,0.65)'
      ctx.lineWidth = 1.4
      ctx.stroke()
    }

    drawRoundedRectPath(ctx, ox, oy, ow, oh, 6)
    ctx.lineWidth = pal.isAAA ? 1.6 : 1.2
    ctx.strokeStyle = pal.oledBorder
    ctx.stroke()

    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = pal.oledFg ?? pal.fg
    fitFontPx(ctx, centerText, 700, MONO_FONT, idealValuePx ?? (r >= 72 ? 24 : 20.5), 14, ow - 8)
    ctx.fillText(centerText, cx, oy + oh * 0.36)

    ctx.fillStyle = pal.oledSubFg
    fitFontPx(ctx, subText, 600, SANS_FONT, r >= 72 ? 11 : 10.5, 8.5, ow - 8)
    ctx.fillText(subText, cx, oy + oh * 0.74)
  } else {
    const ow = dialR * 1.16
    const oh = dialR * 0.46
    const ox = cx - ow / 2
    const oy = Math.max(cy + dialR * 0.19, cy + hubR + 2.85)
    const og = ctx.createLinearGradient(ox, oy, ox, oy + oh)
    og.addColorStop(0, pal.oledTop)
    og.addColorStop(1, pal.oledBot)
    drawRoundedRectPath(ctx, ox, oy, ow, oh, 5)
    ctx.fillStyle = og
    ctx.fill()

    if (pal.isLight) {
      ctx.save()
      drawRoundedRectPath(ctx, ox, oy, ow, oh, 5)
      ctx.clip()
      const innerShadow = ctx.createLinearGradient(ox, oy, ox, oy + 2)
      innerShadow.addColorStop(0, 'rgba(15, 23, 42, 0.07)')
      innerShadow.addColorStop(1, 'rgba(15, 23, 42, 0)')
      ctx.fillStyle = innerShadow
      ctx.fillRect(ox, oy, ow, 2)
      ctx.beginPath()
      ctx.moveTo(ox + 3, oy + oh - 0.8)
      ctx.lineTo(ox + ow - 3, oy + oh - 0.8)
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.70)'
      ctx.lineWidth = 0.9
      ctx.stroke()
      ctx.restore()
    }

    drawRoundedRectPath(ctx, ox, oy, ow, oh, 5)
    ctx.lineWidth = pal.isAAA ? 1.5 : 1
    ctx.strokeStyle = pal.oledBorder
    ctx.stroke()

    const oledValueColor =
      !isLocal && !pal.isAAA && warnStart !== null && v >= warnStart
        ? accentColor
        : (pal.oledFg ?? pal.fg)

    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = oledValueColor
    fitFontPx(ctx, centerText, 700, MONO_FONT, idealValuePx ?? (r >= 52 ? 18.5 : 16), 11, ow - 8)
    ctx.fillText(centerText, cx, oy + oh * 0.52)
  }

  // 10. Subtle Feathered Domed Sapphire Crystal Reflection (strictly upper crescent y < cy - 0.15*dialR, softAlpha <= 0.055)
  if (pal.glassGlare > 0) {
    const softAlpha = Math.min(0.055, pal.glassGlare * 0.18)
    ctx.save()
    ctx.beginPath()
    ctx.rect(cx - dialR, cy - dialR, dialR * 2, dialR * 0.85)
    ctx.clip()
    const dome = ctx.createLinearGradient(
      cx - dialR * 0.65,
      cy - dialR,
      cx + dialR * 0.2,
      cy - dialR * 0.18
    )
    dome.addColorStop(0, `rgba(255, 255, 255, ${(softAlpha * 1.25).toFixed(3)})`)
    dome.addColorStop(0.45, `rgba(255, 255, 255, ${softAlpha.toFixed(3)})`)
    dome.addColorStop(0.92, 'rgba(255, 255, 255, 0)')
    ctx.beginPath()
    ctx.ellipse(
      cx - dialR * 0.06,
      cy - dialR * 0.68,
      dialR * 0.88,
      dialR * 0.34,
      -0.18,
      0,
      Math.PI * 2
    )
    ctx.fillStyle = dome
    ctx.fill()
    ctx.restore()

    ctx.beginPath()
    ctx.arc(cx, cy, dialR - 1.5, toRad(202), toRad(292))
    ctx.strokeStyle = `rgba(255, 255, 255, ${Math.min(0.28, pal.glassGlare * 0.85).toFixed(3)})`
    ctx.lineWidth = 1.3
    ctx.lineCap = 'round'
    ctx.stroke()

    ctx.beginPath()
    ctx.arc(cx, cy, dialR - 2.2, toRad(22), toRad(88))
    ctx.strokeStyle = pal.arColor
    ctx.lineWidth = 2.0
    ctx.lineCap = 'round'
    ctx.stroke()
  }

  ctx.restore()

  // 11. Engraved Faceplate Barrel Title / AAA Status Pill anchored cleanly ABOVE bezel (zero needle collision!)
  if (!isMain && subText) {
    drawBarrelCapBadge(
      ctx,
      cx + capBadgeOffsetX,
      cy - r - 10 + capBadgeOffsetY,
      subText,
      pal,
      accentColor,
      aaaBadge
    )
  }

  // 12. Engraved Faceplate Sub-Dial Bottom Slot (Live countdown / local cost, strictly outside OLED!)
  if (!isMain && bottomSub) {
    ctx.save()
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = pal.oledSubFg
    const maxBottomW = bottomSubMaxW ?? Math.max(92, r * 2.1)
    fitFontPx(ctx, bottomSub, 600, MONO_FONT, r >= 52 ? 11 : 10.5, 9.5, maxBottomW)
    ctx.fillText(bottomSub, cx, cy + r + 11)
    ctx.restore()
  }
}

function drawTelemetryWing(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  pal: InternalMaterialPalette,
  title: string,
  rows: ReadonlyArray<[string, string, string]>,
  sparkline?: readonly number[],
  liveTps?: number
): void {
  ctx.save()
  drawRoundedRectPath(ctx, x, y, w, h, 8)
  if (pal.wingTop !== pal.wingBot) {
    const wg = ctx.createLinearGradient(x, y, x, y + h)
    wg.addColorStop(0, pal.wingTop)
    wg.addColorStop(1, pal.wingBot)
    ctx.fillStyle = wg
  } else {
    ctx.fillStyle = pal.wingTop
  }
  ctx.fill()

  if (pal.wingInsetShadow) {
    ctx.save()
    drawRoundedRectPath(ctx, x, y, w, h, 8)
    ctx.clip()
    const inset = ctx.createLinearGradient(x, y, x, y + 5)
    inset.addColorStop(0, pal.wingInsetShadow)
    inset.addColorStop(1, 'rgba(15, 23, 42, 0)')
    ctx.fillStyle = inset
    ctx.fillRect(x, y, w, 5)
    ctx.restore()
  }

  drawRoundedRectPath(ctx, x, y, w, h, 8)
  ctx.lineWidth = pal.isAAA ? 1.5 : 1
  ctx.strokeStyle = pal.wingBorder
  ctx.stroke()

  if (pal.wingBottomSpecular) {
    ctx.beginPath()
    ctx.moveTo(x + 7, y + h + 0.75)
    ctx.lineTo(x + w - 7, y + h + 0.75)
    ctx.strokeStyle = pal.wingBottomSpecular
    ctx.lineWidth = 1.1
    ctx.lineCap = 'round'
    ctx.stroke()
  }

  ctx.fillStyle = pal.wingTitleFg
  ctx.font = '700 9px Inter, system-ui, sans-serif'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'
  ctx.fillText(title, x + 9, y + 9)

  let ry = y + 26
  for (const [k, v, c] of rows) {
    ctx.fillStyle = pal.wingLabelFg
    ctx.font = '600 9px Inter, system-ui, sans-serif'
    ctx.textAlign = 'left'
    ctx.fillText(k, x + 9, ry)
    ctx.fillStyle = c
    ctx.font = '700 10.5px ui-monospace, monospace'
    ctx.textAlign = 'right'
    ctx.fillText(v, x + w - 9, ry - 0.5)
    ry += 22
  }

  if (sparkline && sparkline.length >= 2) {
    const sx = x + 9
    const sy = y + h - 30
    const sw = w - 18
    const sh = 20
    let maxVal = Math.max(40, liveTps ?? 0)
    for (const p of sparkline) {
      if (Number.isFinite(p) && p > maxVal) maxVal = p
    }
    ctx.beginPath()
    sparkline.forEach((p, i) => {
      const px = sx + (i / (sparkline.length - 1)) * sw
      const val = i === sparkline.length - 1 && liveTps !== undefined ? liveTps : p
      const py = sy + sh - clampNumber(val / maxVal, 0, 1) * sh
      if (i === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    })
    ctx.strokeStyle = pal.wingSparkline
    ctx.lineWidth = 1.8
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.stroke()
  }
  ctx.restore()
}

function severityColorFor(
  pal: InternalMaterialPalette,
  mode: CockpitWindowMode,
  pct: number,
  alertPercent: number | null | undefined
): string {
  if (mode === 'na') return pal.muted
  if (mode === 'local') return pal.local
  const sev = classifyCockpitGaugeSeverity(pct, 'percent', alertPercent)
  return sev === 'crit' ? pal.crit : sev === 'warn' ? pal.warn : pal.ok
}

function resolveThresholdFractions(alertPercent: number | null | undefined): {
  warnStart: number | null
  redStart: number | null
} {
  const th = resolveQuotaAlertThresholds(alertPercent)
  if (!th) return { warnStart: null, redStart: null }
  return { warnStart: th.warn / 100, redStart: th.crit / 100 }
}

function drawLiveCluster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pal: InternalMaterialPalette,
  cur: CockpitGaugeTargets,
  liveData?: CockpitLiveRenderData
): void {
  drawDashboardFaceplate(ctx, w, h, pal)

  const isWide = w >= 528
  const isCompactWide = isWide && w < 590
  const isFlatRing = pal.isTerminal || pal.isAAA
  const cx = w / 2
  const mainR = isFlatRing
    ? isWide
      ? isCompactWide
        ? 68
        : 76
      : clampNumber(Math.round((w - 10) * 0.182), 50, 56)
    : isWide
      ? isCompactWide
        ? 72
        : 82
      : clampNumber(Math.floor((w - 10) * 0.2), 54, 68)
  const maxSafeSubR = isFlatRing
    ? Math.max(32, Math.floor((w / 2 - mainR - 8) / 2))
    : Math.max(34, Math.floor((w / 2 - mainR + 6) / 2))
  const subR = isFlatRing
    ? isWide
      ? isCompactWide
        ? 48
        : 52
      : Math.min(42, maxSafeSubR)
    : isWide
      ? isCompactWide
        ? 50
        : 56
      : w < 330
        ? Math.min(46, maxSafeSubR)
        : 46
  const mainY = isWide ? Math.round(h * 0.52) : Math.round(h * 0.54)
  const subY = mainY + (isWide && !isCompactWide ? 14 : 12)
  const subOff = isFlatRing
    ? mainR + subR + 4
    : isWide
      ? isCompactWide
        ? 112
        : 128
      : mainR + subR - 8

  const q5Mode = liveData?.q5Mode ?? 'percent'
  const q7Mode = liveData?.q7Mode ?? 'percent'
  const alertPct = liveData?.alertPercent ?? DEFAULT_QUOTA_ALERT_PERCENT
  const { warnStart, redStart } = resolveThresholdFractions(alertPct)

  if (isWide && liveData) {
    const wingPad = w >= 610 ? 10 : 9
    const wingGap = w >= 610 ? 8 : 7
    const rawWingW = Math.floor((w - (subOff + subR) * 2 - (wingPad + wingGap) * 2) / 2)
    const wingW = Math.min(128, rawWingW)
    if (wingW >= 88) {
      drawTelemetryWing(
        ctx,
        wingPad,
        Math.max(42, mainY - 56),
        wingW,
        118,
        pal,
        'TELEMETRY',
        [
          [liveData.avgLabel.toUpperCase().slice(0, 6), liveData.avgTpsText, pal.wingValueFg],
          [liveData.peakLabel.toUpperCase().slice(0, 6), liveData.peakTpsText, pal.wingAccentFg]
        ],
        liveData.sparkline,
        cur.tps
      )
      drawTelemetryWing(
        ctx,
        w - wingW - wingPad,
        Math.max(42, mainY - 56),
        wingW,
        118,
        pal,
        'SESSION',
        [
          ['LIVE', liveData.liveCostText, pal.warn],
          ['TOKENS', liveData.activeTokensText, pal.wingValueFg],
          ['ACTIVE', liveData.activeAgentsText, pal.ok]
        ]
      )
    }
  }

  const q5Sev = classifyCockpitGaugeSeverity(cur.q5, q5Mode, alertPct)
  const q7Sev = classifyCockpitGaugeSeverity(cur.q7, q7Mode, alertPct)
  const q5Col = severityColorFor(pal, q5Mode, cur.q5, alertPct)
  const q7Col = severityColorFor(pal, q7Mode, cur.q7, alertPct)

  const tpsCeiling = Math.max(240, Math.ceil(cur.tps / 60) * 60)
  const tNorm = clampNumber(cur.tps / tpsCeiling, 0, 1)
  const subIdealPx = isWide && !isCompactWide ? 18.5 : 16
  const subBottomMaxW = isWide ? 118 : 96
  const aaaNarrowBadgeDx = 0
  const aaaNarrowBadgeDy = !isWide && pal.showTextStatusTags ? -2 : 0

  // Left 5h sub-barrel
  drawPhotorealGauge(ctx, {
    cx: cx - subOff,
    cy: subY,
    r: subR,
    valueNorm: q5Mode === 'na' ? 0 : cur.q5 / 100,
    startDeg: RENDER_START_DEG,
    endDeg: RENDER_END_DEG,
    pal,
    majorCount: 4,
    minorPerMajor: subR < 50 ? 2 : 3,
    maxNum: q5Mode === 'percent' ? 100 : null,
    warnStart: q5Mode === 'percent' ? warnStart : null,
    redStart: q5Mode === 'percent' ? redStart : null,
    accentColor: q5Col,
    centerText:
      q5Mode === 'na'
        ? 'N/A'
        : q5Mode === 'local'
          ? liveData?.q5LocalText || 'LOC'
          : `${Math.round(cur.q5)}%`,
    subText: q5Mode === 'na' ? '5h · N/A' : q5Mode === 'local' ? '5h·LOC' : '5h',
    topSub: null,
    bottomSub: q5Mode === 'na' ? null : liveData?.q5SubText || null,
    bottomSubMaxW: subBottomMaxW,
    capBadgeOffsetX: -aaaNarrowBadgeDx,
    capBadgeOffsetY: aaaNarrowBadgeDy,
    idealValuePx: subIdealPx,
    isMain: false,
    isLocal: q5Mode === 'local',
    isNa: q5Mode === 'na',
    aaaBadge: formatCockpitAaaStatusTag(q5Mode, q5Sev)
  })

  // Right 7d / 30d sub-barrel
  const q7Title = liveData?.q7Title || '7d'
  drawPhotorealGauge(ctx, {
    cx: cx + subOff,
    cy: subY,
    r: subR,
    valueNorm: q7Mode === 'na' ? 0 : cur.q7 / 100,
    startDeg: RENDER_START_DEG,
    endDeg: RENDER_END_DEG,
    pal,
    majorCount: 4,
    minorPerMajor: subR < 50 ? 2 : 3,
    maxNum: q7Mode === 'percent' ? 100 : null,
    warnStart: q7Mode === 'percent' ? warnStart : null,
    redStart: q7Mode === 'percent' ? redStart : null,
    accentColor: q7Col,
    centerText:
      q7Mode === 'na'
        ? 'N/A'
        : q7Mode === 'local'
          ? liveData?.q7LocalText || 'LOC'
          : `${Math.round(cur.q7)}%`,
    subText: q7Mode === 'na' ? `${q7Title} · N/A` : q7Mode === 'local' ? `${q7Title}·LOC` : q7Title,
    topSub: null,
    bottomSub: q7Mode === 'na' ? null : liveData?.q7SubText || null,
    bottomSubMaxW: subBottomMaxW,
    capBadgeOffsetX: aaaNarrowBadgeDx,
    capBadgeOffsetY: aaaNarrowBadgeDy,
    idealValuePx: subIdealPx,
    isMain: false,
    isLocal: q7Mode === 'local',
    isNa: q7Mode === 'na',
    aaaBadge: formatCockpitAaaStatusTag(q7Mode, q7Sev)
  })

  // Center Hero TPS Tachometer Barrel (Z-Index highest)
  drawPhotorealGauge(ctx, {
    cx,
    cy: mainY,
    r: mainR,
    valueNorm: tNorm,
    startDeg: RENDER_START_DEG,
    endDeg: RENDER_END_DEG,
    pal,
    majorCount: 6,
    minorPerMajor: 4,
    maxNum: tpsCeiling,
    warnStart: 0.72,
    redStart: 0.84,
    accentColor: tNorm >= 0.84 ? pal.crit : tNorm >= 0.72 ? pal.warn : pal.accent,
    centerText: cur.tps.toFixed(1),
    subText: 'tok/s',
    topSub: null,
    idealValuePx: isWide && !isCompactWide ? 24 : isWide ? 22 : 20.5,
    isMain: true,
    isLocal: false
  })
}

function drawQuotaCluster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pal: InternalMaterialPalette,
  cur: CockpitGaugeTargets,
  quotaData?: CockpitQuotaRenderData
): void {
  drawDashboardFaceplate(ctx, w, h, pal)

  const q5Mode = quotaData?.q5Mode ?? 'percent'
  const q7Mode = quotaData?.q7Mode ?? 'percent'
  const alertPct = quotaData?.alertPercent ?? DEFAULT_QUOTA_ALERT_PERCENT
  const { warnStart, redStart } = resolveThresholdFractions(alertPct)
  const q5Sev = classifyCockpitGaugeSeverity(cur.q5, q5Mode, alertPct)
  const q7Sev = classifyCockpitGaugeSeverity(cur.q7, q7Mode, alertPct)

  const r = Math.max(30, Math.min(58, Math.floor(Math.min(w * 0.215, (h - 28) * 0.44))))
  const cy = Math.round(h * 0.58)
  const idealPx = h < 145 ? 16 : 18

  drawPhotorealGauge(ctx, {
    cx: Math.round(w * 0.27),
    cy,
    r,
    valueNorm: q5Mode === 'na' ? 0 : cur.q5 / 100,
    startDeg: RENDER_START_DEG,
    endDeg: RENDER_END_DEG,
    pal,
    majorCount: 4,
    minorPerMajor: r < 50 ? 2 : 3,
    maxNum: q5Mode === 'percent' ? 100 : null,
    warnStart: q5Mode === 'percent' ? warnStart : null,
    redStart: q5Mode === 'percent' ? redStart : null,
    accentColor: severityColorFor(pal, q5Mode, cur.q5, alertPct),
    centerText:
      q5Mode === 'na'
        ? 'N/A'
        : q5Mode === 'local'
          ? quotaData?.q5LocalText || 'LOC'
          : `${Math.round(cur.q5)}%`,
    subText:
      q5Mode === 'na'
        ? `${quotaData?.q5Title || '5h'} · N/A`
        : q5Mode === 'local'
          ? '5h·LOC'
          : quotaData?.q5Title || '5h',
    topSub: null,
    bottomSub: null,
    idealValuePx: idealPx,
    isMain: false,
    isLocal: q5Mode === 'local',
    isNa: q5Mode === 'na',
    aaaBadge: formatCockpitAaaStatusTag(q5Mode, q5Sev)
  })

  drawPhotorealGauge(ctx, {
    cx: Math.round(w * 0.73),
    cy,
    r,
    valueNorm: q7Mode === 'na' ? 0 : cur.q7 / 100,
    startDeg: RENDER_START_DEG,
    endDeg: RENDER_END_DEG,
    pal,
    majorCount: 4,
    minorPerMajor: r < 50 ? 2 : 3,
    maxNum: q7Mode === 'percent' ? 100 : null,
    warnStart: q7Mode === 'percent' ? warnStart : null,
    redStart: q7Mode === 'percent' ? redStart : null,
    accentColor: severityColorFor(pal, q7Mode, cur.q7, alertPct),
    centerText:
      q7Mode === 'na'
        ? 'N/A'
        : q7Mode === 'local'
          ? quotaData?.q7LocalText || 'LOC'
          : `${Math.round(cur.q7)}%`,
    subText:
      q7Mode === 'na'
        ? `${quotaData?.q7Title || '7d'} · N/A`
        : q7Mode === 'local'
          ? '7d·LOC'
          : quotaData?.q7Title || '7d',
    topSub: null,
    bottomSub: null,
    idealValuePx: idealPx,
    isMain: false,
    isLocal: q7Mode === 'local',
    isNa: q7Mode === 'na',
    aaaBadge: formatCockpitAaaStatusTag(q7Mode, q7Sev)
  })
}

// ============================================================================
// Controller Factory (Spring Physics + 0-rAF Idle Gate + Full Cleanup)
// ============================================================================

export function createCockpitGaugeController(
  options: CockpitGaugeControllerOptions
): CockpitGaugeController {
  const { canvas, onFrame } = options
  const mode = options.mode ?? 'live'
  let theme: PanelTheme = options.theme ?? 'orca'
  let isLight = Boolean(options.isLight)
  let prefersReducedMotion = Boolean(options.prefersReducedMotion)
  let liveData: CockpitLiveRenderData | undefined = options.liveData
  let quotaData: CockpitQuotaRenderData | undefined = options.quotaData

  let disposed = false
  let rafId: number | null = null
  let lastTs = 0

  const targets: CockpitGaugeTargets = { tps: 0, q5: 0, q7: 0 }
  const current: CockpitGaugeTargets = { tps: 0, q5: 0, q7: 0 }
  const velocity: CockpitGaugeTargets = { tps: 0, q5: 0, q7: 0 }

  function isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && Boolean(document.hidden)
  }

  function shouldInstantSnap(): boolean {
    return prefersReducedMotion || theme === 'aaa' || isDocumentHidden()
  }

  function cancelActiveRaf(): void {
    if (rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      rafId = null
    }
  }

  function syncCanvasDataAttrs(): void {
    if (typeof canvas.setAttribute === 'function') {
      canvas.setAttribute('data-tp-tps-value', current.tps.toFixed(2))
      canvas.setAttribute('data-tp-q5-value', current.q5.toFixed(2))
      canvas.setAttribute('data-tp-q7-value', current.q7.toFixed(2))
    }
  }

  function drawFrame(): void {
    if (disposed) return
    syncCanvasDataAttrs()

    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    if (!ctx) {
      onFrame?.({ ...current })
      return
    }

    const dpr =
      typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number'
        ? Math.min(2, Math.max(1, window.devicePixelRatio))
        : 1
    const hostWidth =
      (canvas.parentElement && canvas.parentElement.clientWidth > 0
        ? canvas.parentElement.clientWidth
        : 0) ||
      (canvas.clientWidth > 0 ? canvas.clientWidth : 0) ||
      (mode === 'live' ? 340 : 320)

    const logicalW = Math.max(240, Math.round(hostWidth))
    let logicalH: number
    if (mode === 'live') {
      logicalH = logicalW >= 528 ? 216 : 198
    } else {
      const rectH =
        typeof canvas.getBoundingClientRect === 'function'
          ? canvas.getBoundingClientRect().height
          : 0
      const measuredH = rectH > 0 ? rectH : canvas.clientHeight > 0 ? canvas.clientHeight : 0
      logicalH = measuredH >= 96 ? Math.round(measuredH) : 154
    }
    const pixelW = Math.round(logicalW * dpr)
    const pixelH = Math.round(logicalH * dpr)

    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW
      canvas.height = pixelH
    }
    if (mode === 'live') {
      const nextStyleH = `${logicalH}px`
      if (canvas.style && canvas.style.height !== nextStyleH) {
        canvas.style.height = nextStyleH
      }
    }

    const pal = getInternalPalette(theme, isLight)
    ctx.save()
    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    } else {
      ctx.scale(dpr, dpr)
    }
    ctx.clearRect(0, 0, logicalW, logicalH)

    if (mode === 'live') {
      drawLiveCluster(ctx, logicalW, logicalH, pal, current, liveData)
    } else {
      drawQuotaCluster(ctx, logicalW, logicalH, pal, current, quotaData)
    }

    ctx.restore()
    onFrame?.({ ...current })
  }

  function snapToTargetsAndDraw(): void {
    cancelActiveRaf()
    current.tps = targets.tps
    current.q5 = targets.q5
    current.q7 = targets.q7
    velocity.tps = 0
    velocity.q5 = 0
    velocity.q7 = 0
    drawFrame()
  }

  function stepFrame(ts: number): void {
    rafId = null
    if (disposed) return
    if (shouldInstantSnap()) {
      snapToTargetsAndDraw()
      return
    }
    const dt = lastTs > 0 ? (ts - lastTs) / 1000 : 1 / 60
    lastTs = ts

    const tpsStep = stepGaugeSpring(current.tps, velocity.tps, targets.tps, dt, { min: 0 })
    const q5Step = stepGaugeSpring(current.q5, velocity.q5, targets.q5, dt, { min: 0, max: 100 })
    const q7Step = stepGaugeSpring(current.q7, velocity.q7, targets.q7, dt, { min: 0, max: 100 })

    current.tps = tpsStep.value
    velocity.tps = tpsStep.velocity
    current.q5 = q5Step.value
    velocity.q5 = q5Step.velocity
    current.q7 = q7Step.value
    velocity.q7 = q7Step.velocity

    drawFrame()

    if (!tpsStep.settled || !q5Step.settled || !q7Step.settled) {
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(stepFrame)
      }
    }
  }

  function wakeAnimation(): void {
    if (disposed) return
    if (shouldInstantSnap()) {
      snapToTargetsAndDraw()
      return
    }
    const alreadySettled =
      Math.abs(current.tps - targets.tps) < 1e-6 &&
      Math.abs(current.q5 - targets.q5) < 1e-6 &&
      Math.abs(current.q7 - targets.q7) < 1e-6 &&
      velocity.tps === 0 &&
      velocity.q5 === 0 &&
      velocity.q7 === 0
    if (alreadySettled && rafId === null) {
      return
    }
    if (rafId === null && typeof requestAnimationFrame === 'function') {
      lastTs = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0
      rafId = requestAnimationFrame(stepFrame)
    }
  }

  const handleVisibilityChange = (): void => {
    if (disposed) return
    if (isDocumentHidden()) {
      cancelActiveRaf()
      current.tps = targets.tps
      current.q5 = targets.q5
      current.q7 = targets.q7
      velocity.tps = 0
      velocity.q5 = 0
      velocity.q7 = 0
    } else {
      drawFrame()
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }

  let resizeObserver: ResizeObserver | null = null
  if (typeof ResizeObserver === 'function') {
    try {
      resizeObserver = new ResizeObserver(() => {
        if (!disposed) drawFrame()
      })
      resizeObserver.observe(canvas as unknown as Element)
    } catch {
      resizeObserver = null
    }
  }

  return {
    setTargets(next: Partial<CockpitGaugeTargets>): void {
      if (disposed) return
      const nextTps =
        typeof next.tps === 'number' && Number.isFinite(next.tps)
          ? Math.max(0, next.tps)
          : targets.tps
      const nextQ5 =
        typeof next.q5 === 'number' && Number.isFinite(next.q5)
          ? clampNumber(next.q5, 0, 100)
          : targets.q5
      const nextQ7 =
        typeof next.q7 === 'number' && Number.isFinite(next.q7)
          ? clampNumber(next.q7, 0, 100)
          : targets.q7

      const unchanged =
        nextTps === targets.tps &&
        nextQ5 === targets.q5 &&
        nextQ7 === targets.q7 &&
        Math.abs(current.tps - nextTps) < 1e-6 &&
        Math.abs(current.q5 - nextQ5) < 1e-6 &&
        Math.abs(current.q7 - nextQ7) < 1e-6 &&
        velocity.tps === 0 &&
        velocity.q5 === 0 &&
        velocity.q7 === 0 &&
        rafId === null

      if (unchanged) return

      targets.tps = nextTps
      targets.q5 = nextQ5
      targets.q7 = nextQ7
      wakeAnimation()
    },

    setVisualConfig(next: {
      theme?: PanelTheme
      isLight?: boolean
      prefersReducedMotion?: boolean
    }): void {
      if (disposed) return
      let changed = false
      if (next.theme !== undefined && next.theme !== theme) {
        theme = next.theme
        changed = true
      }
      if (next.isLight !== undefined && Boolean(next.isLight) !== isLight) {
        isLight = Boolean(next.isLight)
        changed = true
      }
      if (
        next.prefersReducedMotion !== undefined &&
        Boolean(next.prefersReducedMotion) !== prefersReducedMotion
      ) {
        prefersReducedMotion = Boolean(next.prefersReducedMotion)
        changed = true
      }
      if (changed) {
        if (shouldInstantSnap()) {
          snapToTargetsAndDraw()
        } else {
          drawFrame()
        }
      }
    },

    setRenderData(next: {
      liveData?: CockpitLiveRenderData
      quotaData?: CockpitQuotaRenderData
    }): void {
      if (disposed) return
      if (next.liveData !== undefined) liveData = next.liveData
      if (next.quotaData !== undefined) quotaData = next.quotaData
    },

    renderNow(): void {
      if (disposed) return
      drawFrame()
    },

    getCurrentValues(): CockpitGaugeTargets {
      return { ...current }
    },

    isAnimating(): boolean {
      return !disposed && rafId !== null
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      cancelActiveRaf()
      if (resizeObserver) {
        resizeObserver.disconnect()
        resizeObserver = null
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
    }
  }
}

export function formatCockpitLocalSubCost(costUsd: number): string {
  const safe = safePositive(costUsd)
  return safe > 0 ? formatUsd(safe) : 'LOC'
}

export function formatCockpitLocalTokensShort(tokens: number): string {
  const safe = safePositive(tokens)
  if (safe >= 100_000_000) return `${Math.round(safe / 1_000_000)}M`
  if (safe >= 10_000_000) return `${(safe / 1_000_000).toFixed(1)}M`
  if (safe >= 100_000 && safe < 1_000_000) return `${Math.round(safe / 1_000)}K`
  return formatTokens(safe)
}
