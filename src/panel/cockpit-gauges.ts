import {
  classifyQuotaSeverity,
  DEFAULT_QUOTA_ALERT_PERCENT,
  providerHasLocalTracking,
  type DashboardSnapshot,
  type LiveAgentCard,
  type LocalQuotaUsageWindow,
  type QuotaPool,
  type QuotaProviderKind,
  type QuotaProviderSnapshot,
  type QuotaWindow
} from '../protocol'
import { formatTokens, formatUsd } from './i18n'

// ============================================================================
// Public Domain Contract Types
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

// ============================================================================
// Pure Domain Math, Formatting, Classification & Source Resolution
// ============================================================================

function clampNumber(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min
  if (val < min) return min
  if (val > max) return max
  return val
}

function safePositive(val: number | null | undefined): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0
}

/**
 * Shared compact rate formatter across Live TPS, Peak, and Avg:
 * - >= 1000 -> `1.2K`
 * - >= 100  -> integer (`149`)
 * - < 100   -> 1 decimal (`84.2`)
 */
export function formatCompactRate(value: number): string {
  const safe = safePositive(value)
  if (safe >= 1000) return `${(safe / 1000).toFixed(1)}K`
  if (safe >= 100) return String(Math.round(safe))
  return safe.toFixed(1)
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
  if (
    model.includes('claude') ||
    model.includes('gpt') ||
    model.includes('openai') ||
    model.includes('o1') ||
    model.includes('o3') ||
    model.includes('o4')
  ) {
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
  return activeForProvider.some((a) => matchesAntigravityPool(a, pool))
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
