import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  inferAgentFromTerminalTitle,
  isGenericTerminalTabLabel,
  type JournalIndex
} from './journal'
import { isUncPath, resolveBotEntryForPath } from './orca-cli'
import {
  mergeSessionTranscriptStates,
  type ParsedTurnUsage,
  type SessionTranscriptState,
  type SpawnedSubagentMeta
} from './parsers'
import { baseModelLabel, type PricingEngine, providerLabelForAgent } from './pricing'
import {
  type AgentKind,
  type AgentRunState,
  type AgentSummaryRow,
  applyCostAvailabilityFlags,
  type BackgroundTaskInfo,
  type BotSummaryRow,
  type DashboardSnapshot,
  type LiveAgentCard,
  mergeCostAvailabilityState,
  type ModelSummaryRow,
  type OrcaLiveAgentInfo,
  type PeriodSummary,
  type ProjectSummaryRow,
  type ProvenanceBucket,
  type ProvenanceBucketMetrics,
  type ProvenanceClient,
  type ProvenanceClientBreakdownEntry,
  type ProvenanceSummary,
  type ScopedPeriodsSnapshot,
  type TimeBucket,
  type TokenBreakdown,
  type TpsStats,
  type WorktreeSessionItem
} from './protocol'
import { inferSourceDirKind } from './scanner'

export { type OrcaLiveAgentInfo }

export const ALL_AGENTS: readonly AgentKind[] = ['claude', 'codex', 'antigravity', 'gemini', 'pi']

const DEFAULT_MODEL_DISPLAY: Record<AgentKind, string> = {
  claude: 'claude-sonnet-4-6',
  codex: 'gpt-6.1-sol',
  antigravity: 'gemini-3-pro',
  gemini: 'gemini-2.5-pro',
  pi: 'claude-sonnet-4-6'
}

export interface KnownOrcaWorkspace {
  id: string
  project: string
  name: string
  path: string
  branch: string | null
}

export interface WorkspaceRuntimeContext {
  focusedId?: string | null
  focusedProject?: string | null
  focusedName: string | null
  focusedBranch: string | null
  focusedPath: string | null
  knownWorkspaces?: KnownOrcaWorkspace[]
  liveAgents: OrcaLiveAgentInfo[]
  /** Cached local workspace path -> Orcabot name (or null manual sentinel) mapping populated asynchronously. */
  botByWorkspacePath?: ReadonlyMap<string, string | null>
  /** Agents switched off in the plugin settings. */
  disabledAgents?: ReadonlySet<AgentKind>
  /** Optional home directory override (defaults to TOKEN_PULSE_HOME_DIR or os.homedir()). */
  homeDir?: string
  /** Optional Orca app data directories for Antigravity managed-dir provenance detection. */
  orcaAppDirs?: readonly string[]
}

export function emptyTokenBreakdown(): TokenBreakdown {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    costUsd: 0
  }
}

export function emptyTpsStats(): TpsStats {
  return {
    liveTps: 0,
    avgTps: 0,
    peakTps: 0
  }
}

export function stripGitRefPrefix(branch: string | null | undefined): string | null {
  if (!branch) return null
  const trimmed = branch.trim()
  if (!trimmed) return null
  return trimmed.replace(/^refs\/heads\//, '')
}

const realpathCache = new Map<string, string>()

export function normalizeFsPath(p: string | null | undefined): string | null {
  if (!p) return null
  const rawTrimmed = p.trim()
  if (!rawTrimmed) return null
  if (/^[a-zA-Z]:[\\/]+$/.test(rawTrimmed)) {
    return `${rawTrimmed.slice(0, 2)}${rawTrimmed.includes('\\') ? '\\' : '/'}`
  }
  if (isUncPath(rawTrimmed)) {
    return rawTrimmed.replace(/[\\/]+$/, '') || rawTrimmed
  }
  const trimmed = rawTrimmed === '/' ? '/' : rawTrimmed.replace(/[\\/]+$/, '')
  if (!trimmed) return null
  const cached = realpathCache.get(trimmed)
  if (cached) return cached
  let resolved: string
  try {
    resolved = fs.realpathSync.native(trimmed)
  } catch {
    try {
      resolved = fs.realpathSync(trimmed)
    } catch {
      resolved = path.resolve(trimmed)
    }
  }
  if (realpathCache.size > 2000) realpathCache.clear()
  realpathCache.set(trimmed, resolved)
  return resolved
}

export function isSameOrChildWorktreePath(
  sessionPath: string | null | undefined,
  worktreePath: string | null | undefined
): boolean {
  const sNorm = normalizeFsPath(sessionPath)
  const wNorm = normalizeFsPath(worktreePath)
  if (!sNorm || !wNorm) return false
  if (sNorm === wNorm) return true
  return sNorm.startsWith(wNorm + path.sep)
}

function resolveWorkspaceBotEntry(
  workspacePath: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string | null> | undefined
): { matched: boolean; botName: string | null } {
  if (!workspacePath || !botByWorkspacePath || botByWorkspacePath.size === 0) {
    return { matched: false, botName: null }
  }
  const direct = resolveBotEntryForPath(workspacePath, botByWorkspacePath)
  if (direct.matched) return direct
  if (isUncPath(workspacePath)) return { matched: false, botName: null }
  const real = normalizeFsPath(workspacePath)
  if (real && real !== workspacePath) {
    return resolveBotEntryForPath(real, botByWorkspacePath)
  }
  return { matched: false, botName: null }
}

function resolveWorkspaceBotName(
  workspacePath: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string | null> | undefined
): string | null {
  return resolveWorkspaceBotEntry(workspacePath, botByWorkspacePath).botName
}

interface SessionBotLookupNode {
  workspacePath: string | null
  parentSessionKey: string | null
}

function buildSessionBotLookup(
  sessions: Iterable<EnrichedSession> | undefined,
  liveAgents: readonly OrcaLiveAgentInfo[]
): Map<string, SessionBotLookupNode> {
  const lookup = new Map<string, SessionBotLookupNode>()
  if (sessions) {
    for (const s of sessions) {
      const key = `${s.state.agent}:${s.state.sessionId}`
      lookup.set(key, {
        workspacePath: s.workspacePath,
        parentSessionKey: parentSessionKey(s.state.agent, s.state.parentSessionId)
      })
    }
  }
  for (const la of liveAgents) {
    const key = liveSessionKey(la)
    if (!key) continue
    const prev = lookup.get(key)
    if (!prev) {
      lookup.set(key, { workspacePath: la.workspacePath ?? null, parentSessionKey: null })
    } else if (!prev.workspacePath && la.workspacePath) {
      lookup.set(key, { ...prev, workspacePath: la.workspacePath })
    }
  }
  return lookup
}

function resolveSessionBotName(
  sessionKey: string,
  directPath: string | null | undefined,
  initialParentKey: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string | null> | undefined,
  lookup: ReadonlyMap<string, SessionBotLookupNode>
): string | null {
  if (!botByWorkspacePath || botByWorkspacePath.size === 0) return null
  const direct = resolveWorkspaceBotEntry(directPath, botByWorkspacePath)
  if (direct.matched) return direct.botName
  const visited = new Set<string>([sessionKey])
  let curParent = initialParentKey ?? null
  while (curParent && !visited.has(curParent)) {
    visited.add(curParent)
    const parentNode = lookup.get(curParent)
    if (!parentNode) break
    const inherited = resolveWorkspaceBotEntry(parentNode.workspacePath, botByWorkspacePath)
    if (inherited.matched) return inherited.botName
    curParent = parentNode.parentSessionKey
  }
  return null
}

export interface ResolvedProvenance {
  bucket: ProvenanceBucket
  client: ProvenanceClient
  label: string
}

function sanitizeClientLabel(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length > 32 ? `${cleaned.slice(0, 31)}…` : cleaned
}

function isPathUnderRoot(normPath: string, normRoot: string | null): boolean {
  if (!normRoot) return false
  if (normPath === normRoot) return true
  return normPath.startsWith(normRoot + path.sep)
}

function isOrcaExclusiveWorkspacePath(
  workspacePath: string | null | undefined,
  homeNorm: string | null
): boolean {
  const norm = normalizeFsPath(workspacePath)
  if (!norm) return false
  if (homeNorm) {
    const botsRoot = normalizeFsPath(path.join(homeNorm, '.orca', 'bots'))
    const dotOrcaWorkspaces = normalizeFsPath(path.join(homeNorm, '.orca', 'workspaces'))
    const orcaWorkspaces = normalizeFsPath(path.join(homeNorm, 'orca', 'workspaces'))
    if (
      isPathUnderRoot(norm, botsRoot) ||
      isPathUnderRoot(norm, dotOrcaWorkspaces) ||
      isPathUnderRoot(norm, orcaWorkspaces)
    ) {
      return true
    }
  }
  const segments = norm.split(/[\\/]+/).filter(Boolean)
  const dotOrcaIdx = segments.indexOf('.orca')
  if (dotOrcaIdx >= 0) {
    const child = segments[dotOrcaIdx + 1]
    if (child === 'bots' || child === 'workspaces') return true
  }
  return false
}

function isUnderDotOrca(
  workspacePath: string | null | undefined,
  homeNorm: string | null
): boolean {
  const norm = normalizeFsPath(workspacePath)
  if (!norm) return false
  if (homeNorm) {
    const dotOrcaRoot = normalizeFsPath(path.join(homeNorm, '.orca'))
    if (isPathUnderRoot(norm, dotOrcaRoot)) return true
  }
  const segments = norm.split(/[\\/]+/).filter(Boolean)
  return segments.includes('.orca')
}

function isInRegisteredWorkspace(
  workspacePath: string | null | undefined,
  indexedWorkspaces: readonly IndexedWorkspace[]
): boolean {
  const norm = normalizeFsPath(workspacePath)
  if (!norm) return false
  for (const w of indexedWorkspaces) {
    if (norm === w.normPath || norm.startsWith(w.normPath + path.sep)) {
      return true
    }
  }
  return false
}

function isExplicitExternalGuiProvenance(prov: ResolvedProvenance | undefined): boolean {
  if (!prov || prov.bucket !== 'external') return false
  return (
    prov.client === 'codex-app' ||
    prov.client === 'vscode' ||
    prov.client === 'agy-ide' ||
    prov.client === 'external-other'
  )
}

export function resolveSessionProvenance(params: {
  state: SessionTranscriptState
  workspacePath: string | null
  botName: string | null
  liveAgent?: OrcaLiveAgentInfo
  indexedWorkspaces: readonly IndexedWorkspace[]
  homeDir?: string
  orcaAppDirs?: readonly string[]
  parentProvenance?: ResolvedProvenance
}): ResolvedProvenance {
  const {
    state,
    workspacePath,
    botName,
    liveAgent,
    indexedWorkspaces,
    homeDir,
    orcaAppDirs,
    parentProvenance
  } = params
  const effectiveHome = homeDir || process.env.TOKEN_PULSE_HOME_DIR || os.homedir()
  const homeNorm = normalizeFsPath(effectiveHome)
  const signals = state.provenanceSignals
  const isOrcaObserved = Boolean(state.orcaObserved || liveAgent?.terminalId)
  const hasDirectOrcaSignal = isOrcaObserved || Boolean(signals?.orcaMarker)
  const parentIsExternalGui = isExplicitExternalGuiProvenance(parentProvenance)

  if (state.agent === 'codex') {
    const orig = signals?.originator?.trim() || ''
    const origLower = orig.toLowerCase()
    const src = signals?.source?.trim().toLowerCase() || ''

    if (origLower === 'orca_desktop') {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (
      origLower === 'codex desktop' ||
      origLower === 'codex_desktop' ||
      origLower === 'codex app'
    ) {
      return { bucket: 'external', client: 'codex-app', label: 'Codex App' }
    }
    if (origLower === 'codex_vscode' || origLower.includes('vscode')) {
      return { bucket: 'external', client: 'vscode', label: 'VS Code' }
    }

    const isCliOriginator =
      !orig ||
      origLower === 'codex-tui' ||
      origLower === 'codex_tui' ||
      origLower === 'codex_exec' ||
      origLower === 'codex-exec' ||
      origLower === 'codex_cli_rs' ||
      origLower === 'codex'
    if (!isCliOriginator) {
      return {
        bucket: 'external',
        client: 'external-other',
        label: sanitizeClientLabel(orig) || 'External'
      }
    }

    if (src === 'vscode') {
      return { bucket: 'external', client: 'vscode', label: 'VS Code' }
    }

    if (hasDirectOrcaSignal) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (parentIsExternalGui && parentProvenance) {
      return parentProvenance
    }
    if (botName != null || isOrcaExclusiveWorkspacePath(workspacePath, homeNorm)) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (
      parentProvenance &&
      (parentProvenance.bucket === 'orca' || parentProvenance.bucket === 'external')
    ) {
      return parentProvenance
    }
    if (
      workspacePath &&
      !isInRegisteredWorkspace(workspacePath, indexedWorkspaces) &&
      !isUnderDotOrca(workspacePath, homeNorm)
    ) {
      return { bucket: 'external', client: 'external-cli', label: 'External CLI' }
    }
    return { bucket: 'cli', client: 'cli', label: 'CLI' }
  }

  if (state.agent === 'antigravity') {
    const dirKind =
      signals?.sourceDirKind && signals.sourceDirKind !== 'unknown'
        ? signals.sourceDirKind
        : inferSourceDirKind('antigravity', state.filePath, effectiveHome, orcaAppDirs)

    if (dirKind === 'orca-managed') {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (dirKind === 'agy-ide') {
      return { bucket: 'external', client: 'agy-ide', label: 'AGY IDE' }
    }
    if (hasDirectOrcaSignal) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (parentIsExternalGui && parentProvenance) {
      return parentProvenance
    }
    if (botName != null || isOrcaExclusiveWorkspacePath(workspacePath, homeNorm)) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (
      parentProvenance &&
      (parentProvenance.bucket === 'orca' || parentProvenance.bucket === 'external')
    ) {
      return parentProvenance
    }
    if (
      workspacePath &&
      !isInRegisteredWorkspace(workspacePath, indexedWorkspaces) &&
      !isUnderDotOrca(workspacePath, homeNorm)
    ) {
      return { bucket: 'external', client: 'external-cli', label: 'External CLI' }
    }
    return { bucket: 'cli', client: 'cli', label: 'CLI' }
  }

  if (state.agent === 'claude') {
    const ep = signals?.entrypoint?.trim() || ''
    const epLower = ep.toLowerCase()
    if (epLower && epLower !== 'cli' && epLower !== 'sdk-cli') {
      if (epLower.includes('vscode')) {
        return { bucket: 'external', client: 'vscode', label: 'VS Code' }
      }
      return {
        bucket: 'external',
        client: 'external-other',
        label: sanitizeClientLabel(ep) || 'External'
      }
    }
    if (hasDirectOrcaSignal) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (parentIsExternalGui && parentProvenance) {
      return parentProvenance
    }
    if (botName != null || isOrcaExclusiveWorkspacePath(workspacePath, homeNorm)) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (
      parentProvenance &&
      (parentProvenance.bucket === 'orca' || parentProvenance.bucket === 'external')
    ) {
      return parentProvenance
    }
    if (
      workspacePath &&
      !isInRegisteredWorkspace(workspacePath, indexedWorkspaces) &&
      !isUnderDotOrca(workspacePath, homeNorm)
    ) {
      return { bucket: 'external', client: 'external-cli', label: 'External CLI' }
    }
    return { bucket: 'cli', client: 'cli', label: 'CLI' }
  }

  // Gemini CLI
  if (hasDirectOrcaSignal) {
    return { bucket: 'orca', client: 'orca', label: 'Orca' }
  }
  if (parentIsExternalGui && parentProvenance) {
    return parentProvenance
  }
  if (botName != null || isOrcaExclusiveWorkspacePath(workspacePath, homeNorm)) {
    return { bucket: 'orca', client: 'orca', label: 'Orca' }
  }
  if (
    parentProvenance &&
    (parentProvenance.bucket === 'orca' || parentProvenance.bucket === 'external')
  ) {
    return parentProvenance
  }
  if (
    workspacePath &&
    !isInRegisteredWorkspace(workspacePath, indexedWorkspaces) &&
    !isUnderDotOrca(workspacePath, homeNorm)
  ) {
    return { bucket: 'external', client: 'external-cli', label: 'External CLI' }
  }
  return { bucket: 'cli', client: 'cli', label: 'CLI' }
}

interface ProvenanceSlot {
  tokens: number
  costUsd: number
  sessionIds: Set<string>
  hasPriced: boolean
  hasUnpriced: boolean
}

interface ProvenanceAccumulator {
  orca: ProvenanceSlot
  external: ProvenanceSlot
  cli: ProvenanceSlot
  clients: Map<
    string,
    ProvenanceSlot & {
      client: ProvenanceClient
      bucket: ProvenanceBucket
      label: string
    }
  >
}

function createProvenanceAccumulator(): ProvenanceAccumulator {
  return {
    orca: { tokens: 0, costUsd: 0, sessionIds: new Set(), hasPriced: false, hasUnpriced: false },
    external: { tokens: 0, costUsd: 0, sessionIds: new Set(), hasPriced: false, hasUnpriced: false },
    cli: { tokens: 0, costUsd: 0, sessionIds: new Set(), hasPriced: false, hasUnpriced: false },
    clients: new Map()
  }
}

function addToProvenanceAccumulator(
  acc: ProvenanceAccumulator,
  prov: ResolvedProvenance,
  tokens: number,
  costUsd: number,
  sessionKey: string,
  costUnavailable = false
): void {
  const bucketSlot = acc[prov.bucket]
  bucketSlot.tokens += tokens
  bucketSlot.costUsd += costUsd
  bucketSlot.sessionIds.add(sessionKey)
  if (costUnavailable) bucketSlot.hasUnpriced = true
  else if (tokens > 0) bucketSlot.hasPriced = true

  const clientKey = `${prov.client}:${prov.label}`
  let clientSlot = acc.clients.get(clientKey)
  if (!clientSlot) {
    clientSlot = {
      client: prov.client,
      bucket: prov.bucket,
      label: prov.label,
      tokens: 0,
      costUsd: 0,
      sessionIds: new Set(),
      hasPriced: false,
      hasUnpriced: false
    }
    acc.clients.set(clientKey, clientSlot)
  }
  clientSlot.tokens += tokens
  clientSlot.costUsd += costUsd
  clientSlot.sessionIds.add(sessionKey)
  if (costUnavailable) clientSlot.hasUnpriced = true
  else if (tokens > 0) clientSlot.hasPriced = true
}

export function emptyProvenanceSummary(): ProvenanceSummary {
  return {
    orca: { tokens: 0, costUsd: 0, sessionCount: 0 },
    external: { tokens: 0, costUsd: 0, sessionCount: 0 },
    cli: { tokens: 0, costUsd: 0, sessionCount: 0 },
    clients: []
  }
}

const MAX_PROVENANCE_CLIENTS = 8
const MAX_PROJECT_ROWS = 12
const MAX_BOT_ROWS = 20
const MAX_MODEL_ROWS = 20
const MAX_SESSIONS_LIST = 40

function mergeProvenanceAccumulators(
  target: ProvenanceAccumulator,
  src: ProvenanceAccumulator
): void {
  for (const bucket of ['orca', 'external', 'cli'] as const) {
    target[bucket].tokens += src[bucket].tokens
    target[bucket].costUsd += src[bucket].costUsd
    target[bucket].hasPriced = target[bucket].hasPriced || src[bucket].hasPriced
    target[bucket].hasUnpriced = target[bucket].hasUnpriced || src[bucket].hasUnpriced
    for (const sid of src[bucket].sessionIds) target[bucket].sessionIds.add(sid)
  }
  for (const [key, entry] of src.clients.entries()) {
    let slot = target.clients.get(key)
    if (!slot) {
      slot = {
        client: entry.client,
        bucket: entry.bucket,
        label: entry.label,
        tokens: 0,
        costUsd: 0,
        sessionIds: new Set(),
        hasPriced: false,
        hasUnpriced: false
      }
      target.clients.set(key, slot)
    }
    slot.tokens += entry.tokens
    slot.costUsd += entry.costUsd
    slot.hasPriced = slot.hasPriced || entry.hasPriced
    slot.hasUnpriced = slot.hasUnpriced || entry.hasUnpriced
    for (const sid of entry.sessionIds) slot.sessionIds.add(sid)
  }
}

function finalizeProvenanceSummary(
  acc: ProvenanceAccumulator,
  expectedTotalCostUsd: number
): ProvenanceSummary {
  const targetCost = +expectedTotalCostUsd.toFixed(6)
  const costs: Record<ProvenanceBucket, number> = {
    orca: +acc.orca.costUsd.toFixed(6),
    external: +acc.external.costUsd.toFixed(6),
    cli: +acc.cli.costUsd.toFixed(6)
  }
  const bucketDiff = +(targetCost - (costs.orca + costs.external + costs.cli)).toFixed(6)
  if (bucketDiff !== 0) {
    const buckets: ProvenanceBucket[] = ['orca', 'external', 'cli']
    let largest: ProvenanceBucket | null = null
    for (const b of buckets) {
      if (acc[b].tokens > 0 && (!largest || acc[b].costUsd > acc[largest].costUsd)) {
        largest = b
      }
    }
    if (largest) {
      costs[largest] = Math.max(0, +(costs[largest] + bucketDiff).toFixed(6))
    }
  }

  const sortedRaw = Array.from(acc.clients.values())
    .filter((c) => c.tokens > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || a.label.localeCompare(b.label))

  const clients: ProvenanceClientBreakdownEntry[] = sortedRaw
    .slice(0, MAX_PROVENANCE_CLIENTS)
    .map((c) =>
      applyCostAvailabilityFlags<ProvenanceClientBreakdownEntry>(
        {
          client: c.client,
          bucket: c.bucket,
          label: c.label,
          tokens: c.tokens,
          costUsd: +c.costUsd.toFixed(6),
          sessionCount: c.sessionIds.size
        },
        c.hasPriced,
        c.hasUnpriced
      )
    )

  if (sortedRaw.length > MAX_PROVENANCE_CLIENTS) {
    const remainder = sortedRaw.slice(MAX_PROVENANCE_CLIENTS)
    let remTokens = 0
    let remCost = 0
    let remHasPriced = false
    let remHasUnpriced = false
    const remSessions = new Set<string>()
    for (const r of remainder) {
      remTokens += r.tokens
      remCost += r.costUsd
      if (r.hasPriced) remHasPriced = true
      if (r.hasUnpriced) remHasUnpriced = true
      for (const sid of r.sessionIds) remSessions.add(sid)
    }
    clients.push(
      applyCostAvailabilityFlags<ProvenanceClientBreakdownEntry>(
        {
          client: 'external-other',
          bucket: remainder[0].bucket,
          label: 'Other',
          tokens: remTokens,
          costUsd: +remCost.toFixed(6),
          sessionCount: remSessions.size
        },
        remHasPriced,
        remHasUnpriced
      )
    )
  }

  if (clients.length > 0) {
    const clientCostSum = clients.reduce((sum, c) => sum + c.costUsd, 0)
    const clientDiff = +(targetCost - clientCostSum).toFixed(6)
    if (clientDiff !== 0) {
      clients[0].costUsd = Math.max(0, +(clients[0].costUsd + clientDiff).toFixed(6))
    }
  }

  return {
    orca: applyCostAvailabilityFlags<ProvenanceBucketMetrics>(
      {
        tokens: acc.orca.tokens,
        costUsd: costs.orca,
        sessionCount: acc.orca.sessionIds.size
      },
      acc.orca.hasPriced,
      acc.orca.hasUnpriced
    ),
    external: applyCostAvailabilityFlags<ProvenanceBucketMetrics>(
      {
        tokens: acc.external.tokens,
        costUsd: costs.external,
        sessionCount: acc.external.sessionIds.size
      },
      acc.external.hasPriced,
      acc.external.hasUnpriced
    ),
    cli: applyCostAvailabilityFlags<ProvenanceBucketMetrics>(
      {
        tokens: acc.cli.tokens,
        costUsd: costs.cli,
        sessionCount: acc.cli.sessionIds.size
      },
      acc.cli.hasPriced,
      acc.cli.hasUnpriced
    ),
    clients
  }
}

interface EnrichedSession {
  state: SessionTranscriptState
  isSubagent: boolean
  title: string
  projectName: string | null
  workspacePath: string | null
  workspaceName: string
  botName: string | null
  provenance: ResolvedProvenance
  modelLabel: string
  reasoningLevels: string[]
  providerLabel: string
  tokens: TokenBreakdown
  tps: TpsStats
  sparkline: number[]
  maxTurnTimestampMs: number
  /** Precomputed 32-bit digest for O(1) historical period base fingerprinting across 18 period passes. */
  histDigest?: number
}

export function mapOrcaAgentKind(raw: string | null | undefined): AgentKind | null {
  switch (raw?.trim().toLowerCase()) {
    case 'claude':
    case 'claude-code':
    case 'claude code':
    case 'claude-agent-teams':
      return 'claude'
    case 'codex': case 'openai-codex': case 'openai codex': return 'codex'
    case 'antigravity': case 'agy': return 'antigravity'
    case 'gemini': case 'gemini-cli': case 'gemini cli': return 'gemini'
    case 'pi': return 'pi'
    default: return null
  }
}

function parentSessionKey(agent: AgentKind, parentId: string | null): string | null {
  const value = parentId?.trim() ?? ''
  if (!value) return null
  return value.includes(':') ? value : `${agent}:${value}`
}

function computeTurnSummary(
  agent: AgentKind,
  turns: Iterable<ParsedTurnUsage>,
  pricing: PricingEngine,
  fallbackModel: string | null
): {
  tokens: TokenBreakdown
  tps: TpsStats
  sparkline: number[]
  topModel: string
  maxTurnTimestampMs: number
} {
  const tokens = emptyTokenBreakdown()
  let hasPriced = false
  let hasUnpriced = false
  let weightedGenTokens = 0
  let weightedDurSec = 0
  let peakTps = 0
  let latestTps = 0
  let latestTs = 0
  let maxTurnTimestampMs = -Infinity
  const sparkPoints: Array<{ ts: number; tps: number }> = []
  const modelCounts = new Map<string, number>()

  for (const t of turns) {
    if (Number.isFinite(t.timestampMs) && t.timestampMs > maxTurnTimestampMs) {
      maxTurnTimestampMs = t.timestampMs
    }
    tokens.input += t.input
    tokens.output += t.output
    tokens.reasoning += t.reasoning
    tokens.cacheRead += t.cacheRead
    tokens.cacheWrite += t.cacheWrite
    tokens.total += t.total

    const turnModel = t.model || fallbackModel
    if (turnModel) {
      modelCounts.set(turnModel, (modelCounts.get(turnModel) ?? 0) + t.total)
    }

    const est = pricing.estimateCost(
      agent,
      turnModel,
      {
        input: t.input,
        output: t.output,
        reasoning: t.reasoning,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite
      },
      t.explicitCostUsd
    )
    tokens.costUsd += est.costUsd
    if (est.costUnavailable) {
      hasUnpriced = true
    } else if (t.total > 0) {
      hasPriced = true
    }

    if (t.tps !== null && t.durationSec !== null && t.tps > 0) {
      weightedGenTokens += t.output + t.reasoning
      weightedDurSec += t.durationSec
      if (t.tps > peakTps) peakTps = t.tps
      if (t.timestampMs >= latestTs) {
        latestTs = t.timestampMs
        latestTps = t.tps
      }
      sparkPoints.push({ ts: t.timestampMs, tps: t.tps })
    }
  }

  sparkPoints.sort((a, b) => a.ts - b.ts)
  const sparkline = sparkPoints.slice(-16).map((p) => +p.tps.toFixed(1))

  const avgTps = weightedDurSec > 0 ? +(weightedGenTokens / weightedDurSec).toFixed(1) : 0
  let topModel = fallbackModel || DEFAULT_MODEL_DISPLAY[agent]
  let bestCount = -1
  for (const [m, cnt] of modelCounts.entries()) {
    if (cnt > bestCount) {
      bestCount = cnt
      topModel = m
    }
  }

  const finalTokens = applyCostAvailabilityFlags(
    {
      ...tokens,
      costUsd: +tokens.costUsd.toFixed(6)
    },
    hasPriced,
    hasUnpriced
  )

  return {
    tokens: finalTokens,
    tps: {
      liveTps: +(latestTps || avgTps).toFixed(1),
      avgTps,
      peakTps: +peakTps.toFixed(1)
    },
    sparkline,
    topModel,
    maxTurnTimestampMs
  }
}

interface IndexedWorkspace extends KnownOrcaWorkspace {
  normPath: string
}

function indexKnownWorkspaces(known: KnownOrcaWorkspace[]): IndexedWorkspace[] {
  const seen = new Set<string>()
  const out: IndexedWorkspace[] = []
  for (const w of known) {
    const normPath = normalizeFsPath(w.path)
    if (!normPath || seen.has(normPath)) continue
    seen.add(normPath)
    out.push({
      ...w,
      project: w.project?.trim() || path.basename(normPath),
      name: w.name?.trim() || path.basename(normPath),
      branch: stripGitRefPrefix(w.branch),
      normPath
    })
  }
  out.sort((a, b) => b.normPath.length - a.normPath.length)
  return out
}

function resolveProjectAndWorktree(
  sessionPath: string | null,
  indexedWorkspaces: IndexedWorkspace[],
  homeNorm: string | null
): { projectName: string | null; workspaceName: string } {
  if (!sessionPath) {
    return { projectName: null, workspaceName: 'local' }
  }
  const sNorm = normalizeFsPath(sessionPath)
  if (sNorm) {
    for (const w of indexedWorkspaces) {
      if (sNorm === w.normPath || sNorm.startsWith(w.normPath + path.sep)) {
        return {
          projectName: w.project,
          workspaceName: w.name
        }
      }
    }
  }

  const base = path.basename(sNorm || sessionPath) || 'local'
  const parentDir = path.dirname(sNorm || sessionPath)
  const parentBase = path.basename(parentDir)
  const ignoredParents = new Set(['', '/', 'Users', 'home', 'var', 'tmp', 'private'])
  const isHomeDir = homeNorm && parentDir === homeNorm
  const projectName =
    !isHomeDir && parentBase && !ignoredParents.has(parentBase) ? parentBase : null

  return { projectName, workspaceName: base }
}

interface SpawnedSubagentIndex {
  byParentAndAgentId: Map<string, Map<string, SpawnedSubagentMeta>>
  fallbackByAgentId: Map<string, { updatedAtMs: number; meta: SpawnedSubagentMeta }>
}

/**
 * Indexes parent `Task`/`Agent` subagent spawn metadata by `(agent:parentSessionId, agentId)`
 * and maintains an `agent:agentId` fallback map for child transcripts missing `parentSessionId`.
 */
function indexSpawnedSubagents(sessions: Iterable<SessionTranscriptState>): SpawnedSubagentIndex {
  const byParentAndAgentId = new Map<string, Map<string, SpawnedSubagentMeta>>()
  const fallbackByAgentId = new Map<string, { updatedAtMs: number; meta: SpawnedSubagentMeta }>()

  for (const st of sessions) {
    if (st.isInternalHelper || !st.spawnedSubagentsByAgentId) continue
    const entries = Object.entries(st.spawnedSubagentsByAgentId)
    if (entries.length === 0) continue

    const pKey = `${st.agent}:${st.sessionId}`
    let byAgentId = byParentAndAgentId.get(pKey)
    if (!byAgentId) {
      byAgentId = new Map<string, SpawnedSubagentMeta>()
      byParentAndAgentId.set(pKey, byAgentId)
    }

    for (const [rawAgentId, meta] of entries) {
      const agentId = rawAgentId.trim()
      if (!agentId || !meta) continue
      const prev = byAgentId.get(agentId)
      const merged: SpawnedSubagentMeta = prev
        ? {
            name: meta.name ?? prev.name,
            role: meta.role ?? prev.role,
            description: meta.description ?? prev.description
          }
        : meta
      byAgentId.set(agentId, merged)

      const fallbackKey = `${st.agent}:${agentId}`
      const existingFallback = fallbackByAgentId.get(fallbackKey)
      if (!existingFallback || st.updatedAtMs >= existingFallback.updatedAtMs) {
        fallbackByAgentId.set(fallbackKey, { updatedAtMs: st.updatedAtMs, meta: merged })
      }
    }
  }

  return { byParentAndAgentId, fallbackByAgentId }
}

function lookupSpawnedSubagentMeta(
  st: SessionTranscriptState,
  index: SpawnedSubagentIndex
): SpawnedSubagentMeta | undefined {
  const rawSubagentId = st.subagentId?.trim() || null
  const strippedSessionId = st.sessionId.startsWith('agent-')
    ? st.sessionId.slice('agent-'.length).trim()
    : null
  const candidates = [rawSubagentId, strippedSessionId, st.sessionId.trim()].filter(
    (v, idx, arr): v is string => Boolean(v) && arr.indexOf(v) === idx
  )
  if (candidates.length === 0) return undefined

  const pKey = parentSessionKey(st.agent, st.parentSessionId)
  if (pKey) {
    const byAgentId = index.byParentAndAgentId.get(pKey)
    if (!byAgentId) return undefined
    for (const agentId of candidates) {
      const hit = byAgentId.get(agentId)
      if (hit) return hit
    }
    return undefined
  }

  for (const agentId of candidates) {
    const hit = index.fallbackByAgentId.get(`${st.agent}:${agentId}`)
    if (hit) return hit.meta
  }
  return undefined
}

function formatSpawnedSubagentTitle(meta: SpawnedSubagentMeta | undefined): string | null {
  if (!meta) return null
  const description = meta.description?.trim() || null
  const rawRole = meta.role?.trim() || null
  const role = rawRole && rawRole.toLowerCase() !== 'default' ? rawRole : null
  const name = meta.name?.trim() || null

  if (description) {
    return role && !description.toLowerCase().startsWith(role.toLowerCase())
      ? `${role}: ${description}`
      : description
  }
  return name || role || null
}

function formatLocalSubagentTitle(st: SessionTranscriptState): string | null {
  const rawRole = st.subagentRole?.trim() || null
  const role = rawRole && rawRole.toLowerCase() !== 'default' ? rawRole : null
  const name = st.subagentName?.trim() || null
  if (role && name && role.toLowerCase() !== name.toLowerCase()) {
    return `${role} · ${name}`
  }
  return role || name || null
}

const sessionTurnSummaryCache = new WeakMap<
  SessionTranscriptState,
  {
    sig: string
    result: {
      tokens: TokenBreakdown
      tps: TpsStats
      sparkline: number[]
      topModel: string
      maxTurnTimestampMs: number
    }
  }
>()

function computeSessionTurnSummaryCached(
  st: SessionTranscriptState,
  pricing: PricingEngine,
  fallbackModel: string | null
) {
  const sig = `${st.lastMtimeMs}|${st.lastSizeBytes}|${st.turnsByKey.size}|${pricing.getRateVersion()}|${fallbackModel ?? ''}`
  const hit = sessionTurnSummaryCache.get(st)
  if (hit && hit.sig === sig) {
    return hit.result
  }
  const result = computeTurnSummary(st.agent, st.turnsByKey.values(), pricing, fallbackModel)
  sessionTurnSummaryCache.set(st, { sig, result })
  return result
}

function enrichSessions(
  sessions: SessionTranscriptState[],
  journal: JournalIndex,
  pricing: PricingEngine,
  indexedWorkspaces: IndexedWorkspace[],
  liveBySessionKey: Map<string, OrcaLiveAgentInfo>,
  parentContextSessions: Iterable<SessionTranscriptState> = sessions,
  runtimeContext?: {
    botByWorkspacePath?: ReadonlyMap<string, string | null>
    liveAgents?: readonly OrcaLiveAgentInfo[]
    homeDir?: string
    orcaAppDirs?: readonly string[]
  }
): EnrichedSession[] {
  const effectiveHome = runtimeContext?.homeDir || process.env.TOKEN_PULSE_HOME_DIR || os.homedir()
  const homeNorm = normalizeFsPath(effectiveHome)
  const spawnedSubagentIndex = indexSpawnedSubagents(parentContextSessions)

  // Deduplicate/merge by `${agent}:${sessionId}` using the shared pure helper so Stats and Quotas
  // report identical totals for multi-rollout Codex sessions without double-counting copies.
  const dedupedStates = mergeSessionTranscriptStates(sessions)

  const out: EnrichedSession[] = []

  for (const st of dedupedStates) {
    const jMeta = sessionMetadata(journal, st)
    const liveAgent = liveBySessionKey.get(`${st.agent}:${st.sessionId}`)
    const workspacePath = liveAgent?.workspacePath || jMeta?.workspacePath || st.cwd || null
    const { projectName, workspaceName } = resolveProjectAndWorktree(
      workspacePath,
      indexedWorkspaces,
      homeNorm
    )
    const fallbackModel =
      jMeta?.model ||
      st.latestModel ||
      journal.cliConfiguredModels?.[st.agent] ||
      DEFAULT_MODEL_DISPLAY[st.agent]
    const summary = computeSessionTurnSummaryCached(st, pricing, fallbackModel)

    if (summary.tokens.total <= 0 && !jMeta) continue

    const agSummary =
      st.agent === 'antigravity' ? journal.antigravitySummaries?.get(st.sessionId) : undefined
    const agSummaryTitle = agSummary?.title ?? null
    const agSubagentName = agSummary?.agentName?.trim() || null

    const isSubagent = Boolean(st.isSubagent || agSummary?.isSubagent)
    const hostTitle = (title: string | null | undefined) => {
      const label = title?.trim().toLowerCase()
      const prefix = st.sessionId.slice(0, 8).toLowerCase()
      return label === `${st.agent} ${prefix}` || label === `${st.agent} · ${prefix}` ? null : title
    }
    const baseTitle = hostTitle(liveAgentTitle(liveAgent)) || st.cliCustomTitle || hostTitle(jMeta?.title)
    const fallbackIdTitle = `${providerLabelForAgent(st.agent, summary.topModel)} · ${st.sessionId.slice(0, 8)}`
    const title = isSubagent
      ? baseTitle ||
        agSummaryTitle ||
        agSubagentName ||
        formatSpawnedSubagentTitle(lookupSpawnedSubagentMeta(st, spawnedSubagentIndex)) ||
        formatLocalSubagentTitle(st) ||
        st.titleHint ||
        fallbackIdTitle
      : baseTitle ||
        agSummaryTitle ||
        st.titleHint ||
        fallbackIdTitle

    // Prefer Orca's journal model when present, otherwise use the session's latest active model
    // so mid-session `/model` switches are reflected immediately instead of sticking to an earlier
    // higher-token model (`summary.topModel`).
    const modelLabel = jMeta?.model || st.latestModel || summary.topModel || fallbackModel
    const providerLabel = providerLabelForAgent(st.agent, modelLabel)

    out.push({
      state: st,
      isSubagent,
      title,
      projectName,
      workspacePath,
      workspaceName,
      botName: null,
      provenance: { bucket: 'cli', client: 'cli', label: 'CLI' },
      modelLabel,
      reasoningLevels: st.reasoningLevels,
      providerLabel,
      tokens: summary.tokens,
      tps: summary.tps,
      sparkline: summary.sparkline,
      maxTurnTimestampMs: summary.maxTurnTimestampMs
    })
  }

  // Resolve botName (with parent inheritance) and honest 3-state provenance (memoized recursion with cycle guard)
  const botLookup = buildSessionBotLookup(out, runtimeContext?.liveAgents ?? [])
  for (const s of out) {
    const sKey = `${s.state.agent}:${s.state.sessionId}`
    const pKey = parentSessionKey(s.state.agent, s.state.parentSessionId)
    s.botName = resolveSessionBotName(
      sKey,
      s.workspacePath,
      pKey,
      runtimeContext?.botByWorkspacePath,
      botLookup
    )
  }

  const sessionByKey = new Map<string, EnrichedSession>(
    out.map((s) => [`${s.state.agent}:${s.state.sessionId}`, s])
  )
  const provenanceByKey = new Map<string, ResolvedProvenance>()
  const visiting = new Set<string>()
  const resolveRecursive = (s: EnrichedSession): ResolvedProvenance => {
    const sKey = `${s.state.agent}:${s.state.sessionId}`
    const cached = provenanceByKey.get(sKey)
    if (cached) return cached

    visiting.add(sKey)
    let parentProv: ResolvedProvenance | undefined
    const pKey = parentSessionKey(s.state.agent, s.state.parentSessionId)
    if (pKey && !visiting.has(pKey)) {
      const parentSession = sessionByKey.get(pKey)
      if (parentSession) {
        parentProv = resolveRecursive(parentSession)
      }
    }
    visiting.delete(sKey)

    const liveAgent = liveBySessionKey.get(sKey)

    const resolved = resolveSessionProvenance({
      state: s.state,
      workspacePath: s.workspacePath,
      botName: s.botName,
      liveAgent,
      indexedWorkspaces,
      homeDir: effectiveHome,
      orcaAppDirs: runtimeContext?.orcaAppDirs,
      parentProvenance: parentProv
    })
    s.provenance = resolved
    s.state.provenance = {
      bucket: resolved.bucket,
      client: resolved.client,
      ...(resolved.bucket === 'orca' ? {} : { clientLabel: resolved.label })
    }
    provenanceByKey.set(sKey, resolved)
    return resolved
  }

  for (const s of out) {
    resolveRecursive(s)
  }

  return out
}

function startOfLocalDay(ms: number): Date {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d
}

function buildDayBuckets(now: number): TimeBucket[] {
  const dayStart = startOfLocalDay(now)
  const buckets: TimeBucket[] = []
  for (let h = 0; h < 24; h++) {
    const start = new Date(dayStart)
    start.setHours(h, 0, 0, 0)
    const end = new Date(dayStart)
    end.setHours(h + 1, 0, 0, 0)
    buckets.push({
      key: `h-${h}`,
      label: `${String(h).padStart(2, '0')}:00`,
      startMs: start.getTime(),
      endMs: end.getTime(),
      totalTokens: 0,
      costUsd: 0,
      byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0, pi: 0 }
    })
  }
  return buckets
}

function buildMultiDayBuckets(now: number, days: number): TimeBucket[] {
  const todayStart = startOfLocalDay(now)
  const buckets: TimeBucket[] = []
  for (let offset = days - 1; offset >= 0; offset--) {
    const start = new Date(todayStart)
    start.setDate(start.getDate() - offset)
    const end = new Date(start)
    end.setDate(end.getDate() + 1)
    const mm = String(start.getMonth() + 1).padStart(2, '0')
    const dd = String(start.getDate()).padStart(2, '0')
    buckets.push({
      key: `${start.getFullYear()}-${mm}-${dd}`,
      label: `${mm}/${dd}`,
      startMs: start.getTime(),
      endMs: end.getTime(),
      totalTokens: 0,
      costUsd: 0,
      byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0, pi: 0 }
    })
  }
  return buckets
}

interface InlineTurnMetricAcc {
  tokens: TokenBreakdown
  hasPriced: boolean
  hasUnpriced: boolean
  weightedGenTokens: number
  weightedDurSec: number
  peakTps: number
  latestTps: number
  latestTs: number
  modelCounts: Map<string, number>
}

function createInlineTurnMetricAcc(): InlineTurnMetricAcc {
  return {
    tokens: emptyTokenBreakdown(),
    hasPriced: false,
    hasUnpriced: false,
    weightedGenTokens: 0,
    weightedDurSec: 0,
    peakTps: 0,
    latestTps: 0,
    latestTs: 0,
    modelCounts: new Map()
  }
}

function cloneInlineTurnMetricAcc(src: InlineTurnMetricAcc): InlineTurnMetricAcc {
  return {
    tokens: { ...src.tokens },
    hasPriced: src.hasPriced,
    hasUnpriced: src.hasUnpriced,
    weightedGenTokens: src.weightedGenTokens,
    weightedDurSec: src.weightedDurSec,
    peakTps: src.peakTps,
    latestTps: src.latestTps,
    latestTs: src.latestTs,
    modelCounts: new Map(src.modelCounts)
  }
}

function addTurnToInlineMetricAcc(
  acc: InlineTurnMetricAcc,
  turn: ParsedTurnUsage,
  turnModel: string | null,
  turnCost: number,
  turnCostUnavailable: boolean
): void {
  acc.tokens.input += turn.input
  acc.tokens.output += turn.output
  acc.tokens.reasoning += turn.reasoning
  acc.tokens.cacheRead += turn.cacheRead
  acc.tokens.cacheWrite += turn.cacheWrite
  acc.tokens.total += turn.total
  acc.tokens.costUsd += turnCost
  if (turnCostUnavailable) acc.hasUnpriced = true
  else if (turn.total > 0) acc.hasPriced = true

  if (turnModel) {
    acc.modelCounts.set(turnModel, (acc.modelCounts.get(turnModel) ?? 0) + turn.total)
  }

  if (turn.tps !== null && turn.durationSec !== null && turn.tps > 0) {
    acc.weightedGenTokens += turn.output + turn.reasoning
    acc.weightedDurSec += turn.durationSec
    if (turn.tps > acc.peakTps) acc.peakTps = turn.tps
    if (turn.timestampMs >= acc.latestTs) {
      acc.latestTs = turn.timestampMs
      acc.latestTps = turn.tps
    }
  }
}

function finalizeInlineTurnMetricAcc(
  acc: InlineTurnMetricAcc,
  agent: AgentKind,
  fallbackModel: string | null
): { tokens: TokenBreakdown; tps: TpsStats; topModel: string } {
  const avgTps =
    acc.weightedDurSec > 0 ? +(acc.weightedGenTokens / acc.weightedDurSec).toFixed(1) : 0
  let topModel = fallbackModel || DEFAULT_MODEL_DISPLAY[agent]
  let bestCount = -1
  for (const [m, cnt] of acc.modelCounts.entries()) {
    if (cnt > bestCount) {
      bestCount = cnt
      topModel = m
    }
  }
  const tokens = applyCostAvailabilityFlags(
    {
      ...acc.tokens,
      costUsd: +acc.tokens.costUsd.toFixed(6)
    },
    acc.hasPriced,
    acc.hasUnpriced
  )
  return {
    tokens,
    tps: {
      liveTps: +(acc.latestTps || avgTps).toFixed(1),
      avgTps,
      peakTps: +acc.peakTps.toFixed(1)
    },
    topModel
  }
}

function cloneProvenanceAccumulator(src: ProvenanceAccumulator): ProvenanceAccumulator {
  const clients = new Map<
    string,
    {
      client: ProvenanceClient
      bucket: ProvenanceBucket
      label: string
      tokens: number
      costUsd: number
      sessionIds: Set<string>
      hasPriced: boolean
      hasUnpriced: boolean
    }
  >()
  for (const [k, v] of src.clients.entries()) {
    clients.set(k, { ...v, sessionIds: new Set(v.sessionIds) })
  }
  return {
    orca: { ...src.orca, sessionIds: new Set(src.orca.sessionIds) },
    external: { ...src.external, sessionIds: new Set(src.external.sessionIds) },
    cli: { ...src.cli, sessionIds: new Set(src.cli.sessionIds) },
    clients
  }
}

interface PeriodAccumulator {
  rangeStartMs: number
  rangeEndMs: number
  prevStartMs: number
  prevEndMs: number
  buckets: TimeBucket[]
  bucketCostFlags: Array<{ hasPriced: boolean; hasUnpriced: boolean }>
  totalTokens: TokenBreakdown
  totalHasPriced: boolean
  totalHasUnpriced: boolean
  prevTotalTokens: number
  totalGenOut: number
  totalDurSec: number
  peakTps: number
  latestTps: number
  latestTs: number
  periodProv: ProvenanceAccumulator
  perAgentProv: Record<AgentKind, ProvenanceAccumulator>
  perAgentAcc: Record<AgentKind, InlineTurnMetricAcc>
  perModelMap: Map<
    string,
    { agent: AgentKind; modelLabel: string; acc: InlineTurnMetricAcc; prov: ProvenanceAccumulator }
  >
  perProjectMap: Map<
    string,
    {
      label: string
      tokens: TokenBreakdown
      hasPriced: boolean
      hasUnpriced: boolean
      sessionIds: Set<string>
      prov: ProvenanceAccumulator
    }
  >
  perBotMap: Map<
    string,
    {
      label: string
      isManual: boolean
      tokens: TokenBreakdown
      hasPriced: boolean
      hasUnpriced: boolean
      sessionIds: Set<string>
      prov: ProvenanceAccumulator
    }
  >
}

function createPeriodAccumulator(
  buckets: TimeBucket[],
  prevStartMs: number,
  prevEndMs: number
): PeriodAccumulator {
  return {
    rangeStartMs: buckets[0].startMs,
    rangeEndMs: buckets[buckets.length - 1].endMs,
    prevStartMs,
    prevEndMs,
    buckets,
    bucketCostFlags: buckets.map(() => ({ hasPriced: false, hasUnpriced: false })),
    totalTokens: emptyTokenBreakdown(),
    totalHasPriced: false,
    totalHasUnpriced: false,
    prevTotalTokens: 0,
    totalGenOut: 0,
    totalDurSec: 0,
    peakTps: 0,
    latestTps: 0,
    latestTs: 0,
    periodProv: createProvenanceAccumulator(),
    perAgentProv: {
      claude: createProvenanceAccumulator(),
      codex: createProvenanceAccumulator(),
      antigravity: createProvenanceAccumulator(),
      gemini: createProvenanceAccumulator(),
      pi: createProvenanceAccumulator()
    },
    perAgentAcc: {
      claude: createInlineTurnMetricAcc(),
      codex: createInlineTurnMetricAcc(),
      antigravity: createInlineTurnMetricAcc(),
      gemini: createInlineTurnMetricAcc(),
      pi: createInlineTurnMetricAcc()
    },
    perModelMap: new Map(),
    perProjectMap: new Map(),
    perBotMap: new Map()
  }
}

function clonePeriodAccumulator(src: PeriodAccumulator): PeriodAccumulator {
  const perModelMap: PeriodAccumulator['perModelMap'] = new Map()
  for (const [k, v] of src.perModelMap.entries()) {
    perModelMap.set(k, {
      agent: v.agent,
      modelLabel: v.modelLabel,
      acc: cloneInlineTurnMetricAcc(v.acc),
      prov: cloneProvenanceAccumulator(v.prov)
    })
  }
  const perProjectMap: PeriodAccumulator['perProjectMap'] = new Map()
  for (const [k, v] of src.perProjectMap.entries()) {
    perProjectMap.set(k, {
      label: v.label,
      tokens: { ...v.tokens },
      hasPriced: v.hasPriced,
      hasUnpriced: v.hasUnpriced,
      sessionIds: new Set(v.sessionIds),
      prov: cloneProvenanceAccumulator(v.prov)
    })
  }
  const perBotMap: PeriodAccumulator['perBotMap'] = new Map()
  for (const [k, v] of src.perBotMap.entries()) {
    perBotMap.set(k, {
      label: v.label,
      isManual: v.isManual,
      tokens: { ...v.tokens },
      hasPriced: v.hasPriced,
      hasUnpriced: v.hasUnpriced,
      sessionIds: new Set(v.sessionIds),
      prov: cloneProvenanceAccumulator(v.prov)
    })
  }
  return {
    rangeStartMs: src.rangeStartMs,
    rangeEndMs: src.rangeEndMs,
    prevStartMs: src.prevStartMs,
    prevEndMs: src.prevEndMs,
    buckets: src.buckets.map((b) => ({ ...b, byAgent: { ...b.byAgent } })),
    bucketCostFlags: src.bucketCostFlags.map((f) => ({ ...f })),
    totalTokens: { ...src.totalTokens },
    totalHasPriced: src.totalHasPriced,
    totalHasUnpriced: src.totalHasUnpriced,
    prevTotalTokens: src.prevTotalTokens,
    totalGenOut: src.totalGenOut,
    totalDurSec: src.totalDurSec,
    peakTps: src.peakTps,
    latestTps: src.latestTps,
    latestTs: src.latestTs,
    periodProv: cloneProvenanceAccumulator(src.periodProv),
    perAgentProv: {
      claude: cloneProvenanceAccumulator(src.perAgentProv.claude),
      codex: cloneProvenanceAccumulator(src.perAgentProv.codex),
      antigravity: cloneProvenanceAccumulator(src.perAgentProv.antigravity),
      gemini: cloneProvenanceAccumulator(src.perAgentProv.gemini),
      pi: cloneProvenanceAccumulator(src.perAgentProv.pi)
    },
    perAgentAcc: {
      claude: cloneInlineTurnMetricAcc(src.perAgentAcc.claude),
      codex: cloneInlineTurnMetricAcc(src.perAgentAcc.codex),
      antigravity: cloneInlineTurnMetricAcc(src.perAgentAcc.antigravity),
      gemini: cloneInlineTurnMetricAcc(src.perAgentAcc.gemini),
      pi: cloneInlineTurnMetricAcc(src.perAgentAcc.pi)
    },
    perModelMap,
    perProjectMap,
    perBotMap
  }
}

function findBucketIndexBinary(buckets: readonly TimeBucket[], ts: number): number {
  let lo = 0
  let hi = buckets.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const b = buckets[mid]
    if (ts < b.startMs) hi = mid - 1
    else if (ts >= b.endMs) lo = mid + 1
    else return mid
  }
  return -1
}

function foldSessionsIntoPeriodAccumulator(
  acc: PeriodAccumulator,
  sessions: readonly EnrichedSession[],
  pricing: PricingEngine
): void {
  const { rangeStartMs, rangeEndMs, prevStartMs, prevEndMs, buckets, bucketCostFlags } = acc

  for (const session of sessions) {
    const agent = session.state.agent
    const sessionKey = `${agent}:${session.state.sessionId}`
    const projectLabel =
      session.projectName && session.workspaceName && session.projectName !== session.workspaceName
        ? `${session.projectName} / ${session.workspaceName}`
        : session.projectName || session.workspaceName || 'Global'
    const projectKey = projectLabel.toLowerCase()
    const cleanBotName = session.botName?.trim() || null
    const botIsManual = !cleanBotName
    const botKey = botIsManual ? '__manual__' : cleanBotName.toLowerCase()
    const botLabel = cleanBotName ?? 'Manual workspace'

    for (const turn of session.state.turnsByKey.values()) {
      const ts = turn.timestampMs
      if (ts >= prevStartMs && ts < prevEndMs) {
        acc.prevTotalTokens += turn.total
      }
      if (ts < rangeStartMs || ts >= rangeEndMs) {
        continue
      }

      const resolvedTurnModel = turn.model || session.modelLabel
      const turnEst = pricing.estimateCost(
        agent,
        resolvedTurnModel,
        {
          input: turn.input,
          output: turn.output,
          reasoning: turn.reasoning,
          cacheRead: turn.cacheRead,
          cacheWrite: turn.cacheWrite
        },
        turn.explicitCostUsd
      )
      const turnCost = turnEst.costUsd
      const turnCostUnavailable = turnEst.costUnavailable

      acc.totalTokens.input += turn.input
      acc.totalTokens.output += turn.output
      acc.totalTokens.reasoning += turn.reasoning
      acc.totalTokens.cacheRead += turn.cacheRead
      acc.totalTokens.cacheWrite += turn.cacheWrite
      acc.totalTokens.total += turn.total
      acc.totalTokens.costUsd += turnCost
      if (turnCostUnavailable) acc.totalHasUnpriced = true
      else if (turn.total > 0) acc.totalHasPriced = true

      addToProvenanceAccumulator(
        acc.periodProv,
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )
      addToProvenanceAccumulator(
        acc.perAgentProv[agent],
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )

      addTurnToInlineMetricAcc(
        acc.perAgentAcc[agent],
        turn,
        resolvedTurnModel,
        turnCost,
        turnCostUnavailable
      )

      const modelLabel = baseModelLabel(agent, resolvedTurnModel)
      const modelKey = `${agent}::${modelLabel.toLowerCase()}`
      let modelBucket = acc.perModelMap.get(modelKey)
      if (!modelBucket) {
        modelBucket = {
          agent,
          modelLabel,
          acc: createInlineTurnMetricAcc(),
          prov: createProvenanceAccumulator()
        }
        acc.perModelMap.set(modelKey, modelBucket)
      }
      addTurnToInlineMetricAcc(
        modelBucket.acc,
        turn,
        resolvedTurnModel,
        turnCost,
        turnCostUnavailable
      )
      addToProvenanceAccumulator(
        modelBucket.prov,
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )

      let projBucket = acc.perProjectMap.get(projectKey)
      if (!projBucket) {
        projBucket = {
          label: projectLabel,
          tokens: emptyTokenBreakdown(),
          hasPriced: false,
          hasUnpriced: false,
          sessionIds: new Set(),
          prov: createProvenanceAccumulator()
        }
        acc.perProjectMap.set(projectKey, projBucket)
      }
      projBucket.tokens.input += turn.input
      projBucket.tokens.output += turn.output
      projBucket.tokens.reasoning += turn.reasoning
      projBucket.tokens.cacheRead += turn.cacheRead
      projBucket.tokens.cacheWrite += turn.cacheWrite
      projBucket.tokens.total += turn.total
      projBucket.tokens.costUsd += turnCost
      if (turnCostUnavailable) projBucket.hasUnpriced = true
      else if (turn.total > 0) projBucket.hasPriced = true
      projBucket.sessionIds.add(session.state.sessionId)
      addToProvenanceAccumulator(
        projBucket.prov,
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )

      let botBucket = acc.perBotMap.get(botKey)
      if (!botBucket) {
        botBucket = {
          label: botLabel,
          isManual: botIsManual,
          tokens: emptyTokenBreakdown(),
          hasPriced: false,
          hasUnpriced: false,
          sessionIds: new Set(),
          prov: createProvenanceAccumulator()
        }
        acc.perBotMap.set(botKey, botBucket)
      }
      botBucket.tokens.input += turn.input
      botBucket.tokens.output += turn.output
      botBucket.tokens.reasoning += turn.reasoning
      botBucket.tokens.cacheRead += turn.cacheRead
      botBucket.tokens.cacheWrite += turn.cacheWrite
      botBucket.tokens.total += turn.total
      botBucket.tokens.costUsd += turnCost
      if (turnCostUnavailable) botBucket.hasUnpriced = true
      else if (turn.total > 0) botBucket.hasPriced = true
      botBucket.sessionIds.add(sessionKey)
      addToProvenanceAccumulator(
        botBucket.prov,
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )

      if (turn.tps !== null && turn.durationSec !== null && turn.tps > 0) {
        acc.totalGenOut += turn.output + turn.reasoning
        acc.totalDurSec += turn.durationSec
        if (turn.tps > acc.peakTps) acc.peakTps = turn.tps
        if (ts >= acc.latestTs) {
          acc.latestTs = ts
          acc.latestTps = turn.tps
        }
      }

      const bIdx = findBucketIndexBinary(buckets, ts)
      if (bIdx >= 0) {
        const b = buckets[bIdx]
        b.totalTokens += turn.total
        b.costUsd += turnCost
        b.byAgent[agent] += turn.total
        if (turnCostUnavailable) bucketCostFlags[bIdx].hasUnpriced = true
        else if (turn.total > 0) bucketCostFlags[bIdx].hasPriced = true
      }
    }
  }
}

function finalizePeriodAccumulator(
  acc: PeriodAccumulator,
  agents: readonly AgentKind[],
  omitZeroAgents: boolean,
  includeProvenance: boolean,
  perAgentFallbackModel: Readonly<Record<AgentKind, string>>
): PeriodSummary {
  const { buckets, bucketCostFlags, totalTokens, prevTotalTokens } = acc
  totalTokens.costUsd = +totalTokens.costUsd.toFixed(6)
  applyCostAvailabilityFlags(totalTokens, acc.totalHasPriced, acc.totalHasUnpriced)
  for (let i = 0; i < buckets.length; i++) {
    buckets[i].costUsd = +buckets[i].costUsd.toFixed(6)
    applyCostAvailabilityFlags(
      buckets[i],
      bucketCostFlags[i].hasPriced,
      bucketCostFlags[i].hasUnpriced
    )
  }
  const avgTps = acc.totalDurSec > 0 ? +(acc.totalGenOut / acc.totalDurSec).toFixed(1) : 0

  const topModels = new Map<AgentKind, { label: string; tokens: number }>()
  for (const entry of acc.perModelMap.values()) {
    const tokens = entry.acc.tokens.total
    if (tokens > (topModels.get(entry.agent)?.tokens ?? 0)) {
      topModels.set(entry.agent, { label: entry.modelLabel, tokens })
    }
  }

  const byAgent: AgentSummaryRow[] = agents
    .map((agent) => {
      const sub = finalizeInlineTurnMetricAcc(
        acc.perAgentAcc[agent],
        agent,
        perAgentFallbackModel[agent]
      )
      const sharePercent =
        totalTokens.total > 0 ? +((sub.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      const topModel = topModels.get(agent)?.label ?? baseModelLabel(agent, sub.topModel)
      return {
        agent,
        providerLabel: providerLabelForAgent(agent, topModel),
        sharePercent,
        tokens: sub.tokens,
        tps: sub.tps,
        topModel,
        ...(includeProvenance
          ? { provenance: finalizeProvenanceSummary(acc.perAgentProv[agent], sub.tokens.costUsd) }
          : {})
      }
    })
    .filter((row) =>
      row.agent === 'pi' ? row.tokens.total > 0 : !omitZeroAgents || row.tokens.total > 0
    )
    .sort((a, b) => b.tokens.total - a.tokens.total)

  const sortedModelEntries = Array.from(acc.perModelMap.values())
    .map((entry) => ({
      entry,
      sub: finalizeInlineTurnMetricAcc(entry.acc, entry.agent, entry.modelLabel)
    }))
    .filter((item) => item.sub.tokens.total > 0)
    .sort(
      (a, b) =>
        b.sub.tokens.costUsd - a.sub.tokens.costUsd || b.sub.tokens.total - a.sub.tokens.total
    )

  const byModel: ModelSummaryRow[] = sortedModelEntries
    .slice(0, MAX_MODEL_ROWS)
    .map(({ entry, sub }) => {
      const sharePercent =
        totalTokens.total > 0 ? +((sub.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      return {
        modelLabel: entry.modelLabel,
        providerLabel: providerLabelForAgent(entry.agent, entry.modelLabel),
        agent: entry.agent,
        sharePercent,
        tokens: sub.tokens,
        tps: sub.tps,
        ...(includeProvenance
          ? { provenance: finalizeProvenanceSummary(entry.prov, sub.tokens.costUsd) }
          : {})
      }
    })

  if (sortedModelEntries.length > MAX_MODEL_ROWS) {
    const remainder = sortedModelEntries.slice(MAX_MODEL_ROWS)
    const otherTokens = emptyTokenBreakdown()
    const otherProv = createProvenanceAccumulator()
    let otherPeakTps = 0
    let weightedTpsNum = 0
    let weightedTpsDen = 0
    for (const { entry, sub } of remainder) {
      otherTokens.input += sub.tokens.input
      otherTokens.output += sub.tokens.output
      otherTokens.reasoning += sub.tokens.reasoning
      otherTokens.cacheRead += sub.tokens.cacheRead
      otherTokens.cacheWrite += sub.tokens.cacheWrite
      otherTokens.total += sub.tokens.total
      otherTokens.costUsd += sub.tokens.costUsd
      if (sub.tps.peakTps > otherPeakTps) otherPeakTps = sub.tps.peakTps
      const genOut = sub.tokens.output + sub.tokens.reasoning
      if (sub.tps.avgTps > 0 && genOut > 0) {
        weightedTpsNum += sub.tps.avgTps * genOut
        weightedTpsDen += genOut
      }
      if (includeProvenance) mergeProvenanceAccumulators(otherProv, entry.prov)
    }
    otherTokens.costUsd = +otherTokens.costUsd.toFixed(6)
    Object.assign(
      otherTokens,
      mergeCostAvailabilityState(
        remainder.map(({ sub }) => ({
          totalTokens: sub.tokens.total,
          costUnavailable: sub.tokens.costUnavailable,
          hasUnpricedCost: sub.tokens.hasUnpricedCost
        }))
      )
    )
    const otherAvgTps = weightedTpsDen > 0 ? +(weightedTpsNum / weightedTpsDen).toFixed(1) : 0
    const sharePercent =
      totalTokens.total > 0 ? +((otherTokens.total / totalTokens.total) * 100).toFixed(1) : 0
    byModel.push({
      modelLabel: `Other (+${remainder.length})`,
      providerLabel: 'Other',
      agent: remainder[0].entry.agent,
      sharePercent,
      tokens: otherTokens,
      tps: {
        liveTps: otherAvgTps,
        avgTps: otherAvgTps,
        peakTps: +otherPeakTps.toFixed(1)
      },
      ...(includeProvenance
        ? { provenance: finalizeProvenanceSummary(otherProv, otherTokens.costUsd) }
        : {})
    })
  }

  const sortedProjectEntries = Array.from(acc.perProjectMap.entries())
    .filter(([, entry]) => entry.tokens.total > 0)
    .sort(
      ([, a], [, b]) =>
        b.tokens.costUsd - a.tokens.costUsd || b.tokens.total - a.tokens.total
    )

  const byProject: ProjectSummaryRow[] = sortedProjectEntries
    .slice(0, MAX_PROJECT_ROWS)
    .map(([projectKey, entry]) => {
      entry.tokens.costUsd = +entry.tokens.costUsd.toFixed(6)
      applyCostAvailabilityFlags(entry.tokens, entry.hasPriced, entry.hasUnpriced)
      const sharePercent =
        totalTokens.total > 0 ? +((entry.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      return {
        projectKey,
        label: entry.label,
        sharePercent,
        tokens: entry.tokens,
        sessionCount: entry.sessionIds.size,
        ...(includeProvenance
          ? { provenance: finalizeProvenanceSummary(entry.prov, entry.tokens.costUsd) }
          : {})
      }
    })

  if (sortedProjectEntries.length > MAX_PROJECT_ROWS) {
    const remainder = sortedProjectEntries.slice(MAX_PROJECT_ROWS)
    const otherTokens = emptyTokenBreakdown()
    let otherHasPriced = false
    let otherHasUnpriced = false
    const otherSessionIds = new Set<string>()
    const otherProv = createProvenanceAccumulator()
    for (const [, entry] of remainder) {
      otherTokens.input += entry.tokens.input
      otherTokens.output += entry.tokens.output
      otherTokens.reasoning += entry.tokens.reasoning
      otherTokens.cacheRead += entry.tokens.cacheRead
      otherTokens.cacheWrite += entry.tokens.cacheWrite
      otherTokens.total += entry.tokens.total
      otherTokens.costUsd += entry.tokens.costUsd
      if (entry.hasPriced) otherHasPriced = true
      if (entry.hasUnpriced) otherHasUnpriced = true
      for (const sid of entry.sessionIds) otherSessionIds.add(sid)
      if (includeProvenance) mergeProvenanceAccumulators(otherProv, entry.prov)
    }
    otherTokens.costUsd = +otherTokens.costUsd.toFixed(6)
    applyCostAvailabilityFlags(otherTokens, otherHasPriced, otherHasUnpriced)
    const sharePercent =
      totalTokens.total > 0 ? +((otherTokens.total / totalTokens.total) * 100).toFixed(1) : 0
    byProject.push({
      projectKey: '__other__',
      label: `Other (+${remainder.length})`,
      sharePercent,
      tokens: otherTokens,
      sessionCount: otherSessionIds.size,
      ...(includeProvenance
        ? { provenance: finalizeProvenanceSummary(otherProv, otherTokens.costUsd) }
        : {})
    })
  }

  const sortedBotEntries = Array.from(acc.perBotMap.entries())
    .filter(([, entry]) => entry.tokens.total > 0)
    .sort(
      ([, a], [, b]) =>
        b.tokens.costUsd - a.tokens.costUsd ||
        b.tokens.total - a.tokens.total ||
        Number(a.isManual) - Number(b.isManual) ||
        a.label.localeCompare(b.label)
    )

  const byBot: BotSummaryRow[] = sortedBotEntries
    .slice(0, MAX_BOT_ROWS)
    .map(([botKey, entry]) => {
      entry.tokens.costUsd = +entry.tokens.costUsd.toFixed(6)
      applyCostAvailabilityFlags(entry.tokens, entry.hasPriced, entry.hasUnpriced)
      const sharePercent =
        totalTokens.total > 0 ? +((entry.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      return {
        botKey,
        label: entry.label,
        isManual: entry.isManual,
        sharePercent,
        tokens: entry.tokens,
        sessionCount: entry.sessionIds.size,
        ...(includeProvenance
          ? { provenance: finalizeProvenanceSummary(entry.prov, entry.tokens.costUsd) }
          : {})
      }
    })

  if (sortedBotEntries.length > MAX_BOT_ROWS) {
    const remainder = sortedBotEntries.slice(MAX_BOT_ROWS)
    const otherTokens = emptyTokenBreakdown()
    let otherHasPriced = false
    let otherHasUnpriced = false
    const otherSessionIds = new Set<string>()
    const otherProv = createProvenanceAccumulator()
    for (const [, entry] of remainder) {
      otherTokens.input += entry.tokens.input
      otherTokens.output += entry.tokens.output
      otherTokens.reasoning += entry.tokens.reasoning
      otherTokens.cacheRead += entry.tokens.cacheRead
      otherTokens.cacheWrite += entry.tokens.cacheWrite
      otherTokens.total += entry.tokens.total
      otherTokens.costUsd += entry.tokens.costUsd
      if (entry.hasPriced) otherHasPriced = true
      if (entry.hasUnpriced) otherHasUnpriced = true
      for (const sid of entry.sessionIds) otherSessionIds.add(sid)
      if (includeProvenance) mergeProvenanceAccumulators(otherProv, entry.prov)
    }
    otherTokens.costUsd = +otherTokens.costUsd.toFixed(6)
    applyCostAvailabilityFlags(otherTokens, otherHasPriced, otherHasUnpriced)
    const sharePercent =
      totalTokens.total > 0 ? +((otherTokens.total / totalTokens.total) * 100).toFixed(1) : 0
    byBot.push({
      botKey: '__other__',
      label: `Other (+${remainder.length})`,
      isManual: false,
      sharePercent,
      tokens: otherTokens,
      sessionCount: otherSessionIds.size,
      ...(includeProvenance
        ? { provenance: finalizeProvenanceSummary(otherProv, otherTokens.costUsd) }
        : {})
    })
  }

  const deltaPercent =
    prevTotalTokens > 0
      ? +(((totalTokens.total - prevTotalTokens) / prevTotalTokens) * 100).toFixed(1)
      : null

  return {
    tokens: totalTokens,
    tps: {
      liveTps: +(acc.latestTps || avgTps).toFixed(1),
      avgTps,
      peakTps: +acc.peakTps.toFixed(1)
    },
    previousTotalTokens: prevTotalTokens > 0 ? prevTotalTokens : null,
    deltaPercent,
    buckets: omitZeroAgents && totalTokens.total === 0 ? [] : buckets,
    byAgent,
    byModel,
    byProject,
    byBot,
    ...(includeProvenance
      ? { provenance: finalizeProvenanceSummary(acc.periodProv, totalTokens.costUsd) }
      : {})
  }
}

const MAX_HISTORICAL_PERIOD_BASE_CACHE = 32
const historicalPeriodBaseCache = new Map<string, PeriodAccumulator>()

interface HistoricalEnrichCacheEntry {
  key: string
  enriched: EnrichedSession[]
  periodsAllCacheKey?: string
  periodsAll?: ScopedPeriodsSnapshot['all']
  periodsOrcaAll?: ScopedPeriodsSnapshot['all']
  periodsExtAll?: ScopedPeriodsSnapshot['all']
  sessionsAllPreSorted?: WorktreeSessionItem[]
}

let historicalEnrichCache: HistoricalEnrichCacheEntry | null = null

interface FullPeriodsSnapshotMemo {
  key: string
  periods: ScopedPeriodsSnapshot
  periodsBySource?: {
    orca: ScopedPeriodsSnapshot
    external: ScopedPeriodsSnapshot
  }
  /** Top <=80 selected EnrichedSession refs (immutable order for this key); `toSessionItem` ALWAYS runs fresh with current `now` so `active` decays accurately. */
  selectedWorktreeSessions: EnrichedSession[]
  selectedAllSessions: EnrichedSession[]
}

interface RawHistDigestEntry {
  agent: AgentKind
  sessionId: string
  filePath: string
  cwd: string | null
  latestModel: string | null
  parentSessionId: string | null
  cliCustomTitle: string | null
  titleHint: string | null
  subagentName: string | null
  subagentRole: string | null
  isSubagent: boolean
  orcaObserved: boolean
  provDir: string | undefined
  provOriginator: string | null | undefined
  provSource: string | null | undefined
  provEntrypoint: string | null | undefined
  provPromptSource: string | null | undefined
  provTurnOrigin: string | null | undefined
  provOrcaMarker: boolean | undefined
  digest: number
}

let fullPeriodsMemo: FullPeriodsSnapshotMemo | null = null
const journalContentDigestCache = new WeakMap<JournalIndex, string>()
const rawHistSessionDigestCache = new WeakMap<SessionTranscriptState, RawHistDigestEntry>()

export function clearAggregatorCache(): void {
  historicalPeriodBaseCache.clear()
  historicalEnrichCache = null
  fullPeriodsMemo = null
}

function getJournalContentDigest(journal: JournalIndex): string {
  const cached = journalContentDigestCache.get(journal)
  if (cached !== undefined) return cached

  let h1 = 2166136261
  let h2 = 0x9e3779b9
  if (journal.cliConfiguredModels) {
    const entries = Object.entries(journal.cliConfiguredModels).sort(([a], [b]) => a.localeCompare(b))
    for (const [k, v] of entries) {
      h1 = hashStr32(h1, `${k}=${v ?? ''};`)
    }
  }
  for (const [id, meta] of journal.byNativeId.entries()) {
    let eh = 2166136261
    eh = hashStr32(eh, id)
    if (meta.provider) eh = hashStr32(eh, meta.provider)
    if (meta.title) eh = hashStr32(eh, meta.title)
    if (meta.workspacePath) eh = hashStr32(eh, meta.workspacePath)
    if (meta.model) eh = hashStr32(eh, meta.model)
    eh = (eh ^ (meta.updatedAt | 0)) >>> 0
    h1 = (h1 ^ eh) >>> 0
    h2 = (h2 + eh) >>> 0
  }
  if (journal.antigravitySummaries) {
    for (const [cid, s] of journal.antigravitySummaries.entries()) {
      let eh = 2166136261
      eh = hashStr32(eh, cid)
      if (s.title) eh = hashStr32(eh, s.title)
      if (s.agentName) eh = hashStr32(eh, s.agentName)
      if (s.parentConversationId) eh = hashStr32(eh, s.parentConversationId)
      if (s.workspacePath) eh = hashStr32(eh, s.workspacePath)
      eh = (eh ^ (s.isSubagent ? 1 : 0) ^ (s.updatedAtMs | 0)) >>> 0
      h1 = (h1 ^ eh) >>> 0
      h2 = (h2 + eh) >>> 0
    }
  }
  if (journal.antigravityHistoryByConversationId) {
    for (const [cid, ws] of journal.antigravityHistoryByConversationId.entries()) {
      const eh = hashStr32(hashStr32(2166136261, cid), ws)
      h1 = (h1 ^ eh) >>> 0
      h2 = (h2 + eh) >>> 0
    }
  }
  const digest = `${journal.byNativeId.size}:${journal.antigravitySummaries?.size ?? 0}:${h1.toString(36)}:${h2.toString(36)}`
  journalContentDigestCache.set(journal, digest)
  return digest
}

function computeRawHistoricalSessionsKey(
  pureHistorical: readonly SessionTranscriptState[],
  todayStartMs: number,
  pricing: PricingEngine,
  journal: JournalIndex,
  indexedWorkspaces: readonly IndexedWorkspace[],
  botMap: ReadonlyMap<string, string | null> | undefined,
  homeDir?: string,
  orcaAppDirs?: readonly string[]
): string {
  let h1 = 2166136261
  let h2 = 0x9e3779b9
  let totalTurns = 0

  for (let i = 0; i < pureHistorical.length; i++) {
    const s = pureHistorical[i]
    totalTurns += s.turnsByKey.size
    const prov = s.provenanceSignals
    const cached = rawHistSessionDigestCache.get(s)
    let sd: number
    if (
      cached &&
      cached.agent === s.agent &&
      cached.sessionId === s.sessionId &&
      cached.filePath === s.filePath &&
      cached.cwd === s.cwd &&
      cached.latestModel === s.latestModel &&
      cached.parentSessionId === s.parentSessionId &&
      cached.cliCustomTitle === s.cliCustomTitle &&
      cached.titleHint === s.titleHint &&
      cached.subagentName === s.subagentName &&
      cached.subagentRole === s.subagentRole &&
      cached.isSubagent === s.isSubagent &&
      cached.orcaObserved === Boolean(s.orcaObserved) &&
      cached.provDir === prov?.sourceDirKind &&
      cached.provOriginator === prov?.originator &&
      cached.provSource === prov?.source &&
      cached.provEntrypoint === prov?.entrypoint &&
      cached.provPromptSource === prov?.promptSource &&
      cached.provTurnOrigin === prov?.turnOrigin &&
      cached.provOrcaMarker === prov?.orcaMarker
    ) {
      sd = cached.digest
    } else {
      sd = 2166136261
      sd = hashStr32(sd, s.agent)
      sd = hashStr32(sd, s.sessionId)
      sd = hashStr32(sd, s.filePath)
      if (s.cwd) sd = hashStr32(sd, s.cwd)
      if (s.latestModel) sd = hashStr32(sd, s.latestModel)
      if (s.parentSessionId) sd = hashStr32(sd, s.parentSessionId)
      if (s.cliCustomTitle) sd = hashStr32(sd, s.cliCustomTitle)
      if (s.titleHint) sd = hashStr32(sd, s.titleHint)
      if (s.subagentName) sd = hashStr32(sd, s.subagentName)
      if (s.subagentRole) sd = hashStr32(sd, s.subagentRole)
      if (s.isSubagent) sd = (sd ^ 0x33333333) >>> 0
      if (s.orcaObserved) sd = (sd ^ 0x5a5a5a5a) >>> 0
      if (prov) {
        if (prov.sourceDirKind) sd = hashStr32(sd, prov.sourceDirKind)
        if (prov.originator) sd = hashStr32(sd, prov.originator)
        if (prov.source) sd = hashStr32(sd, prov.source)
        if (prov.entrypoint) sd = hashStr32(sd, prov.entrypoint)
        if (prov.promptSource) sd = hashStr32(sd, prov.promptSource)
        if (prov.turnOrigin) sd = hashStr32(sd, prov.turnOrigin)
        if (prov.orcaMarker) sd = (sd ^ 0x6c6c6c6c) >>> 0
      }
      rawHistSessionDigestCache.set(s, {
        agent: s.agent,
        sessionId: s.sessionId,
        filePath: s.filePath,
        cwd: s.cwd,
        latestModel: s.latestModel,
        parentSessionId: s.parentSessionId,
        cliCustomTitle: s.cliCustomTitle,
        titleHint: s.titleHint,
        subagentName: s.subagentName,
        subagentRole: s.subagentRole,
        isSubagent: s.isSubagent,
        orcaObserved: Boolean(s.orcaObserved),
        provDir: prov?.sourceDirKind,
        provOriginator: prov?.originator,
        provSource: prov?.source,
        provEntrypoint: prov?.entrypoint,
        provPromptSource: prov?.promptSource,
        provTurnOrigin: prov?.turnOrigin,
        provOrcaMarker: prov?.orcaMarker,
        digest: sd
      })
    }
    h1 = (Math.imul(h1 ^ sd, 16777619) + i) >>> 0
    h2 = (Math.imul(h2 ^ ((s.lastMtimeMs | 0) ^ (s.lastSizeBytes | 0) ^ s.turnsByKey.size), 2654435761) + i) >>> 0
  }

  let wsSig = ''
  for (const w of indexedWorkspaces) wsSig += `${w.id}:${w.normPath}:${w.project ?? ''}:${w.name ?? ''};`
  let botSig = ''
  if (botMap && botMap.size > 0) {
    for (const [k, v] of botMap) botSig += `${k}=${v ?? ''};`
  }
  const jSig = getJournalContentDigest(journal)
  const envSig = `${homeDir ?? ''}|${(orcaAppDirs ?? []).join(',')}`
  return `${todayStartMs}|${pricing.getRateVersion()}|${envSig}|${jSig}|${wsSig}|${botSig}|${pureHistorical.length}:${totalTurns}:${h1.toString(36)}:${h2.toString(36)}`
}

function hashStr32(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  }
  return h >>> 0
}

function computeHistoricalSessionsFingerprint(sessions: readonly EnrichedSession[]): string {
  let h1 = 2166136261
  let h2 = 0x9e3779b9
  let totalTurns = 0
  let totalTokens = 0
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i]
    totalTurns += s.state.turnsByKey.size
    totalTokens += s.tokens.total
    let d = s.histDigest
    if (d === undefined) {
      d = 2166136261
      d = hashStr32(d, s.state.agent)
      d = hashStr32(d, s.state.sessionId)
      d = hashStr32(d, s.modelLabel)
      if (s.projectName) d = hashStr32(d, s.projectName)
      if (s.workspaceName) d = hashStr32(d, s.workspaceName)
      if (s.botName) d = hashStr32(d, s.botName)
      d = hashStr32(d, s.provenance.bucket)
      d = hashStr32(d, s.provenance.client)
      if (s.provenance.label) d = hashStr32(d, s.provenance.label)
      d = hashStr32(d, String(s.tokens.costUsd))
      d = (d ^ (s.tokens.costUnavailable ? 1 : 0) ^ (s.tokens.hasUnpricedCost ? 2 : 0)) >>> 0
      s.histDigest = d
    }
    h1 = (Math.imul(h1 ^ d, 16777619) + i) >>> 0
    h2 = (Math.imul(h2 ^ ((s.state.lastMtimeMs | 0) ^ (s.state.lastSizeBytes | 0)), 2654435761) + i) >>> 0
  }
  return `${sessions.length}:${totalTurns}:${totalTokens}:${h1.toString(36)}:${h2.toString(36)}`
}

function aggregatePeriod(
  enriched: EnrichedSession[],
  buckets: TimeBucket[],
  prevStartMs: number,
  prevEndMs: number,
  pricing: PricingEngine,
  agents: readonly AgentKind[] = ALL_AGENTS,
  omitZeroAgents = false,
  includeProvenance = true,
  precomputedFallbackModel?: Readonly<Record<AgentKind, string>>,
  todayStartMs?: number
): PeriodSummary {
  if (buckets.length === 0) {
    return {
      tokens: emptyTokenBreakdown(),
      tps: emptyTpsStats(),
      previousTotalTokens: null,
      deltaPercent: null,
      buckets: [],
      byAgent: [],
      byModel: [],
      byProject: [],
      byBot: [],
      ...(includeProvenance ? { provenance: emptyProvenanceSummary() } : {})
    }
  }

  const perAgentFallbackModel: Record<AgentKind, string> = precomputedFallbackModel
    ? { ...precomputedFallbackModel }
    : { ...DEFAULT_MODEL_DISPLAY }
  if (!precomputedFallbackModel) {
    for (const session of enriched) {
      if (session.modelLabel) perAgentFallbackModel[session.state.agent] = session.modelLabel
    }
  }

  // Immutable historical base rollup cache: sessions whose file mtime & max turn are strictly
  // before local midnight never change during the day (invalidated on midnight/pricing/bot/focus/agent change).
  if (todayStartMs !== undefined && enriched.length >= 16) {
    const historical: EnrichedSession[] = []
    const mutable: EnrichedSession[] = []
    for (const s of enriched) {
      if (s.state.lastMtimeMs < todayStartMs && s.maxTurnTimestampMs < todayStartMs) {
        historical.push(s)
      } else {
        mutable.push(s)
      }
    }

    if (historical.length > 0) {
      const histFp = computeHistoricalSessionsFingerprint(historical)
      const cacheKey = `${buckets[0].startMs}|${buckets[buckets.length - 1].endMs}|${buckets.length}|${prevStartMs}|${prevEndMs}|${pricing.getRateVersion()}|${histFp}`
      let baseAcc = historicalPeriodBaseCache.get(cacheKey)
      if (!baseAcc) {
        const baseBuckets = buckets.map((b) => ({ ...b, byAgent: { ...b.byAgent } }))
        baseAcc = createPeriodAccumulator(baseBuckets, prevStartMs, prevEndMs)
        foldSessionsIntoPeriodAccumulator(baseAcc, historical, pricing)
        if (historicalPeriodBaseCache.size >= MAX_HISTORICAL_PERIOD_BASE_CACHE) {
          const oldest = historicalPeriodBaseCache.keys().next().value
          if (oldest !== undefined) historicalPeriodBaseCache.delete(oldest)
        }
        historicalPeriodBaseCache.set(cacheKey, baseAcc)
      } else {
        // Refresh LRU position
        historicalPeriodBaseCache.delete(cacheKey)
        historicalPeriodBaseCache.set(cacheKey, baseAcc)
      }

      const workingAcc = clonePeriodAccumulator(baseAcc)
      if (mutable.length > 0) {
        foldSessionsIntoPeriodAccumulator(workingAcc, mutable, pricing)
      }
      return finalizePeriodAccumulator(
        workingAcc,
        agents,
        omitZeroAgents,
        includeProvenance,
        perAgentFallbackModel
      )
    }
  }

  const acc = createPeriodAccumulator(buckets, prevStartMs, prevEndMs)
  foldSessionsIntoPeriodAccumulator(acc, enriched, pricing)
  return finalizePeriodAccumulator(
    acc,
    agents,
    omitZeroAgents,
    includeProvenance,
    perAgentFallbackModel
  )
}

export function buildDashboardSnapshot(
  rawSessions: SessionTranscriptState[],
  journal: JournalIndex,
  pricing: PricingEngine,
  runtime: WorkspaceRuntimeContext,
  now = Date.now()
): DashboardSnapshot {
  runtime = withoutDisabledLiveAgents(runtime)
  const disabledAgents = runtime.disabledAgents
  const enabledAgents = ALL_AGENTS.filter((a) => !disabledAgents?.has(a))
  const indexedWorkspaces = indexKnownWorkspaces(runtime.knownWorkspaces ?? [])
  const liveBySessionKey = indexLiveAgents(runtime.liveAgents)
  const todayStart = startOfLocalDay(now).getTime()

  let enrichedAll: EnrichedSession[]
  let matchedHistEnrichKey: string | null = null
  if (rawSessions.length >= 32) {
    const historicalCandidates: SessionTranscriptState[] = []
    const mutableRaw: SessionTranscriptState[] = []
    for (let i = 0; i < rawSessions.length; i++) {
      const s = rawSessions[i]
      if (s.lastMtimeMs < todayStart && s.updatedAtMs < todayStart) {
        historicalCandidates.push(s)
      } else {
        mutableRaw.push(s)
      }
    }

    // Partition out any historical session sharing a sessionId OR parent/child ancestry
    // with a today/live session (e.g. cross-midnight parent -> child subagent inheritance,
    // or multi-rollout Codex segments sharing one sessionId), so both sides of a cross-midnight
    // edge are enriched together with full provenance/bot/spawnedSubagents inheritance.
    const relatedToMutable = new Set<string>()
    for (const m of mutableRaw) {
      relatedToMutable.add(`${m.agent}:${m.sessionId}`)
      if (m.parentSessionId) relatedToMutable.add(`${m.agent}:${m.parentSessionId}`)
    }
    for (const k of liveBySessionKey.keys()) relatedToMutable.add(k)

    const straddlerSet = new Set<SessionTranscriptState>()
    for (let pass = 0; pass < 4; pass++) {
      let added = false
      for (const h of historicalCandidates) {
        if (straddlerSet.has(h)) continue
        const hKey = `${h.agent}:${h.sessionId}`
        const pKey = h.parentSessionId ? `${h.agent}:${h.parentSessionId}` : null
        if (relatedToMutable.has(hKey) || (pKey !== null && relatedToMutable.has(pKey))) {
          straddlerSet.add(h)
          if (!relatedToMutable.has(hKey)) {
            relatedToMutable.add(hKey)
            added = true
          }
          if (pKey !== null && !relatedToMutable.has(pKey)) {
            relatedToMutable.add(pKey)
            added = true
          }
        }
      }
      if (!added) break
    }

    const pureHistorical: SessionTranscriptState[] = []
    const effectiveMutable: SessionTranscriptState[] = [...mutableRaw]
    for (const h of historicalCandidates) {
      if (straddlerSet.has(h)) effectiveMutable.push(h)
      else pureHistorical.push(h)
    }

    if (pureHistorical.length >= 16) {
      const histKey = computeRawHistoricalSessionsKey(
        pureHistorical,
        todayStart,
        pricing,
        journal,
        indexedWorkspaces,
        runtime.botByWorkspacePath,
        runtime.homeDir,
        runtime.orcaAppDirs
      )
      let cachedHistEnriched: EnrichedSession[]
      if (historicalEnrichCache && historicalEnrichCache.key === histKey) {
        cachedHistEnriched = historicalEnrichCache.enriched
      } else {
        cachedHistEnriched = enrichSessions(
          pureHistorical,
          journal,
          pricing,
          indexedWorkspaces,
          new Map(),
          pureHistorical,
          {
            botByWorkspacePath: runtime.botByWorkspacePath,
            liveAgents: [],
            homeDir: runtime.homeDir,
            orcaAppDirs: runtime.orcaAppDirs
          }
        )
        historicalEnrichCache = { key: histKey, enriched: cachedHistEnriched }
      }
      matchedHistEnrichKey = histKey
      const mutableEnriched =
        effectiveMutable.length > 0
          ? enrichSessions(
              effectiveMutable,
              journal,
              pricing,
              indexedWorkspaces,
              liveBySessionKey,
              rawSessions,
              {
                botByWorkspacePath: runtime.botByWorkspacePath,
                liveAgents: runtime.liveAgents,
                homeDir: runtime.homeDir,
                orcaAppDirs: runtime.orcaAppDirs
              }
            )
          : []
      enrichedAll = [...cachedHistEnriched, ...mutableEnriched]
    } else {
      enrichedAll = enrichSessions(
        rawSessions,
        journal,
        pricing,
        indexedWorkspaces,
        liveBySessionKey,
        rawSessions,
        {
          botByWorkspacePath: runtime.botByWorkspacePath,
          liveAgents: runtime.liveAgents,
          homeDir: runtime.homeDir,
          orcaAppDirs: runtime.orcaAppDirs
        }
      )
    }
  } else {
    enrichedAll = enrichSessions(
      rawSessions,
      journal,
      pricing,
      indexedWorkspaces,
      liveBySessionKey,
      rawSessions,
      {
        botByWorkspacePath: runtime.botByWorkspacePath,
        liveAgents: runtime.liveAgents,
        homeDir: runtime.homeDir,
        orcaAppDirs: runtime.orcaAppDirs
      }
    )
  }
  const userSessions = enrichedAll.filter((s) => !s.isSubagent)

  const focusedPathNorm = normalizeFsPath(runtime.focusedPath)
  const matchedFocusedWs =
    (runtime.focusedId
      ? indexedWorkspaces.find((w) => w.id === runtime.focusedId)
      : undefined) ??
    (focusedPathNorm
      ? indexedWorkspaces.find(
          (w) => focusedPathNorm === w.normPath || focusedPathNorm.startsWith(w.normPath + path.sep)
        )
      : undefined)

  const effectivePathNorm = matchedFocusedWs?.normPath ?? focusedPathNorm
  const effectiveProject =
    matchedFocusedWs?.project ||
    runtime.focusedProject ||
    (effectivePathNorm
      ? resolveProjectAndWorktree(effectivePathNorm, indexedWorkspaces, null).projectName
      : null)

  const effectiveName =
    matchedFocusedWs?.name ??
    runtime.focusedName ??
    (effectivePathNorm ? path.basename(effectivePathNorm) : null)

  const effectiveBranch = stripGitRefPrefix(matchedFocusedWs?.branch ?? runtime.focusedBranch)

  const worktreeAllSessions = effectivePathNorm
    ? enrichedAll.filter((s) => isSameOrChildWorktreePath(s.workspacePath, effectivePathNorm))
    : runtime.focusedId ? [] : enrichedAll
  const worktreeUserSessions = worktreeAllSessions.filter((s) => !s.isSubagent)

  const activeParents = buildActiveParentIndex(enrichedAll, now, liveBySessionKey)

  // Compute fast memo key for periods + periodsBySource when historical enrich cache matched.
  // Note: `sessions` and `sessionsAll` are NEVER memoized here because `item.active` decays with `now`.
  const fullMemoKey = matchedHistEnrichKey
    ? (() => {
        let mh = 2166136261
        let todayCount = 0
        for (const s of enrichedAll) {
          if (s.state.lastMtimeMs >= todayStart || s.maxTurnTimestampMs >= todayStart) {
            todayCount++
            mh = hashStr32(
              mh,
              `${s.state.agent}:${s.state.sessionId}:${s.modelLabel}:${s.workspacePath ?? ''}:${s.projectName ?? ''}:${s.botName ?? ''}:${s.provenance.bucket}:${s.provenance.client}:${s.provenance.label ?? ''}:${s.tokens.costUsd}:${s.tokens.costUnavailable ? 1 : 0}:${s.tokens.hasUnpricedCost ? 1 : 0}:${s.state.lastEventState ?? ''}:${s.state.activeBackgroundTasks?.size ?? 0}`
            )
            mh = (Math.imul(mh ^ (s.tokens.total | 0) ^ ((s.state.updatedAtMs | 0) << 1), 16777619) ^ s.state.turnsByKey.size) >>> 0
          }
        }
        for (const la of runtime.liveAgents) {
          mh = hashStr32(mh, `${la.sessionId ?? ''}:${la.state}:${la.stateStartedAt}`)
        }
        return `${todayStart}|${pricing.getRateVersion()}|${effectivePathNorm ?? ''}|${runtime.focusedId ?? ''}|${enabledAgents.join(',')}|${enrichedAll.length}|${todayCount}|${mh.toString(36)}|${matchedHistEnrichKey}`
      })()
    : null

  const canReuseFullPeriodsMemo = Boolean(
    fullMemoKey !== null && fullPeriodsMemo && fullPeriodsMemo.key === fullMemoKey
  )

  const toSessionItem = (s: EnrichedSession): WorktreeSessionItem => {
    const sKey = `${s.state.agent}:${s.state.sessionId}`
    const matchedPty = liveBySessionKey.get(sKey)
    let runState = resolveSessionRunState(
      s.state,
      matchedPty?.state ?? null,
      now,
      matchedPty?.stateStartedAt ?? 0
    )
    if (
      runState === 'done' &&
      hasActiveChildInIndex(activeParents, s.state.agent, s.state.sessionId)
    ) {
      runState = 'waiting'
    }
    const active = runState === 'working' || runState === 'waiting' || runState === 'blocked'
    return {
      sessionId: s.state.sessionId,
      agent: s.state.agent,
      providerLabel: s.providerLabel,
      modelLabel: s.modelLabel,
      reasoningLevels: s.reasoningLevels,
      title: s.title,
      projectName: s.projectName,
      workspaceName: s.workspaceName,
      workspacePath: s.workspacePath,
      botName: s.botName ?? resolveWorkspaceBotName(s.workspacePath, runtime.botByWorkspacePath),
      provenanceBucket: s.provenance.bucket,
      provenanceClient: s.provenance.client,
      provenanceLabel: s.provenance.bucket === 'orca' ? null : s.provenance.label,
      updatedAt: s.state.updatedAtMs,
      createdAt: s.state.createdAtMs,
      active,
      tps: s.tps,
      tokens: s.tokens
    }
  }

  const selectDualAxisSessions = (
    sessions: readonly EnrichedSession[],
    limit: number
  ): EnrichedSession[] => {
    const newest = [...sessions]
      .sort((a, b) => b.state.updatedAtMs - a.state.updatedAtMs)
      .slice(0, limit)
    const highestCost = [...sessions]
      .sort(
        (a, b) =>
          b.tokens.costUsd - a.tokens.costUsd ||
          b.tokens.total - a.tokens.total ||
          b.state.updatedAtMs - a.state.updatedAtMs
      )
      .slice(0, limit)
    const deduped = new Map<string, EnrichedSession>()
    for (const s of [...newest, ...highestCost]) {
      const key = `${s.state.agent}:${s.state.sessionId}`
      if (!deduped.has(key)) deduped.set(key, s)
    }
    return Array.from(deduped.values()).sort((a, b) => b.state.updatedAtMs - a.state.updatedAtMs)
  }

  const selectedWorktreeSessions: EnrichedSession[] = canReuseFullPeriodsMemo
    ? fullPeriodsMemo!.selectedWorktreeSessions
    : selectDualAxisSessions(
        disabledAgents?.size
          ? worktreeUserSessions.filter((s) => !disabledAgents.has(s.state.agent))
          : worktreeUserSessions,
        MAX_SESSIONS_LIST
      )

  const selectedAllSessions: EnrichedSession[] = canReuseFullPeriodsMemo
    ? fullPeriodsMemo!.selectedAllSessions
    : selectDualAxisSessions(
        disabledAgents?.size
          ? userSessions.filter((s) => !disabledAgents.has(s.state.agent))
          : userSessions,
        MAX_SESSIONS_LIST
      )

  // Always map selected <=80 sessions fresh with current `now` and `activeParents` so `active` decays accurately!
  const sessionsList: WorktreeSessionItem[] = selectedWorktreeSessions.map(toSessionItem)
  const sessionsAllList: WorktreeSessionItem[] = selectedAllSessions.map(toSessionItem)

  // Route each exact host match to its transcript's group.
  const subagentSessions = enrichedAll.filter((s) => s.isSubagent)
  const childKeys = new Set<string>(subagentSessions.map((s) => `${s.state.agent}:${s.state.sessionId}`))
  const childAgents = runtime.liveAgents.filter((a) => childKeys.has(liveSessionKey(a) ?? ''))
  const mainAgents = runtime.liveAgents.filter((a) => !childKeys.has(liveSessionKey(a) ?? ''))
  const allMainCards = buildLiveAgentCards({
    userSessions,
    journal,
    runtime: { ...runtime, liveAgents: mainAgents },
    effectivePathNorm,
    now,
    allSessions: enrichedAll,
    activeParents,
    indexedWorkspaces
  })
  const recentCutoffMs = now - LIVE_RECENT_MS
  const allSubagentCards = buildLiveAgentCards({
    userSessions: subagentSessions.filter((s) =>
      liveBySessionKey.has(`${s.state.agent}:${s.state.sessionId}`) ||
      hasActiveChildInIndex(activeParents, s.state.agent, s.state.sessionId) ||
      Math.max(s.state.updatedAtMs, s.state.lastMtimeMs) >= recentCutoffMs ||
      !effectivePathNorm || isSameOrChildWorktreePath(s.workspacePath, effectivePathNorm)
    ),
    journal,
    runtime: { ...runtime, liveAgents: childAgents },
    effectivePathNorm,
    now,
    allSessions: enrichedAll,
    activeParents,
    indexedWorkspaces
  })

  // Keep the recent lists compact, but always show each producer and its parent chain.
  const allCards = [...allMainCards, ...allSubagentCards]
  const byKey = new Map(allCards.map((card) => [card.sessionKey, card]))
  const visible = new Set<LiveAgentCard>()
  const recentChildren = allSubagentCards.filter((card) =>
    card.state !== 'done' || !effectivePathNorm || isSameOrChildWorktreePath(card.workspacePath, effectivePathNorm)
  )
  for (const seed of [
    ...allMainCards.slice(0, 12),
    ...recentChildren.slice(0, 12),
    ...allCards.filter((card) =>
      card.state !== 'done' ||
      card.liveOutRate > 0 ||
      (card.backgroundTasks?.length ?? 0) > 0
    )
  ]) {
    let card: LiveAgentCard | undefined = seed
    while (card && !visible.has(card)) {
      visible.add(card)
      card = card.parentSessionKey ? byKey.get(card.parentSessionKey) : undefined
    }
  }
  const liveCards = allMainCards.filter((card) => visible.has(card))
  const subagentCards = allSubagentCards.filter((card) => visible.has(card))
  const liveTpsSum = [...visible].reduce((sum, card) => sum + card.liveOutRate, 0)

  const liveTokens = emptyTokenBreakdown()
  let maxPeakTps = 0
  let fallbackAvgSum = 0
  let fallbackAvgCount = 0

  for (const c of liveCards) {
    liveTokens.input += c.tokens.input
    liveTokens.output += c.tokens.output
    liveTokens.reasoning += c.tokens.reasoning
    liveTokens.cacheRead += c.tokens.cacheRead
    liveTokens.cacheWrite += c.tokens.cacheWrite
    liveTokens.total += c.tokens.total
    liveTokens.costUsd += c.tokens.costUsd

    if (c.tps.peakTps > maxPeakTps) maxPeakTps = c.tps.peakTps
    if (c.tps.avgTps > 0) {
      fallbackAvgSum += c.tps.avgTps
      fallbackAvgCount++
    }
  }
  liveTokens.costUsd = +liveTokens.costUsd.toFixed(6)
  Object.assign(
    liveTokens,
    mergeCostAvailabilityState(
      liveCards.map((c) => ({
        totalTokens: c.tokens.total,
        costUnavailable: c.tokens.costUnavailable,
        hasUnpricedCost: c.tokens.hasUnpricedCost
      }))
    )
  )

  const avgAcrossLive = fallbackAvgCount > 0 ? +(fallbackAvgSum / fallbackAvgCount).toFixed(1) : 0

  // 3. Day / Week / Month periods for both 'all' and 'worktree' scopes
  const yesterdayStart = todayStart - 86_400_000

  const buildScopePeriods = (
    scopeSessions: EnrichedSession[],
    omitZeroAgents = false,
    includeProvenance = true
  ) => {
    const dayBuckets = buildDayBuckets(now)
    const weekBuckets = buildMultiDayBuckets(now, 7)
    const monthBuckets = buildMultiDayBuckets(now, 30)

    const weekStart = weekBuckets[0].startMs
    const prevWeekStart = weekStart - 7 * 86_400_000
    const monthStart = monthBuckets[0].startMs
    const prevMonthStart = monthStart - 30 * 86_400_000

    const dayLowerBound = Math.min(yesterdayStart, dayBuckets[0].startMs)
    const weekLowerBound = Math.min(prevWeekStart, weekStart)
    const monthLowerBound = Math.min(prevMonthStart, monthStart)

    const scopeFallbackModel: Record<AgentKind, string> = { ...DEFAULT_MODEL_DISPLAY }
    const daySessions: EnrichedSession[] = []
    const weekSessions: EnrichedSession[] = []
    const monthSessions: EnrichedSession[] = []

    for (const s of scopeSessions) {
      if (s.modelLabel) {
        scopeFallbackModel[s.state.agent] = s.modelLabel
      }
      const maxTs = s.maxTurnTimestampMs
      if (maxTs >= monthLowerBound) {
        monthSessions.push(s)
        if (maxTs >= weekLowerBound) {
          weekSessions.push(s)
          if (maxTs >= dayLowerBound) {
            daySessions.push(s)
          }
        }
      }
    }

    return {
      day: aggregatePeriod(
        daySessions,
        dayBuckets,
        yesterdayStart,
        todayStart,
        pricing,
        enabledAgents,
        omitZeroAgents,
        includeProvenance,
        scopeFallbackModel,
        todayStart
      ),
      week: aggregatePeriod(
        weekSessions,
        weekBuckets,
        prevWeekStart,
        weekStart,
        pricing,
        enabledAgents,
        omitZeroAgents,
        includeProvenance,
        scopeFallbackModel,
        todayStart
      ),
      month: aggregatePeriod(
        monthSessions,
        monthBuckets,
        prevMonthStart,
        monthStart,
        pricing,
        enabledAgents,
        omitZeroAgents,
        includeProvenance,
        scopeFallbackModel,
        todayStart
      )
    }
  }

  const filterBySource = (
    scopeSessions: EnrichedSession[],
    source: 'orca' | 'external'
  ): EnrichedSession[] =>
    scopeSessions.filter((s) =>
      source === 'orca'
        ? s.provenance.bucket === 'orca'
        : s.provenance.bucket === 'external' || s.provenance.bucket === 'cli'
    )

  let periodsResult: ScopedPeriodsSnapshot
  let periodsBySourceResult: { orca: ScopedPeriodsSnapshot; external: ScopedPeriodsSnapshot } | undefined
  if (canReuseFullPeriodsMemo) {
    periodsResult = fullPeriodsMemo!.periods
    periodsBySourceResult = fullPeriodsMemo!.periodsBySource
  } else {
    const hasNonOrcaSessions = enrichedAll.some((s) => s.provenance.bucket !== 'orca')
    periodsResult = {
      all: buildScopePeriods(enrichedAll),
      worktree: buildScopePeriods(worktreeAllSessions)
    }
    periodsBySourceResult = hasNonOrcaSessions
      ? {
          orca: {
            all: buildScopePeriods(filterBySource(enrichedAll, 'orca'), true, false),
            worktree: buildScopePeriods(filterBySource(worktreeAllSessions, 'orca'), true, false)
          },
          external: {
            all: buildScopePeriods(filterBySource(enrichedAll, 'external'), true, true),
            worktree: buildScopePeriods(filterBySource(worktreeAllSessions, 'external'), true, true)
          }
        }
      : undefined
    if (fullMemoKey !== null) {
      fullPeriodsMemo = {
        key: fullMemoKey,
        periods: periodsResult,
        periodsBySource: periodsBySourceResult,
        selectedWorktreeSessions,
        selectedAllSessions
      }
    }
  }

  return {
    generatedAt: now,
    workspace: {
      id: matchedFocusedWs?.id ?? runtime.focusedId ?? null,
      project: effectiveProject,
      name: effectiveName,
      branch: effectiveBranch,
      path: effectivePathNorm ?? runtime.focusedPath
    },
    pricing: pricing.getStatus(),
    live: {
      tokens: liveTokens,
      tps: {
        liveTps: +liveTpsSum.toFixed(1),
        avgTps: avgAcrossLive,
        peakTps: +maxPeakTps.toFixed(1)
      },
      agents: liveCards,
      subagents: subagentCards
    },
    sessions: sessionsList,
    sessionsAll: sessionsAllList,
    periods: periodsResult,
    ...(periodsBySourceResult ? { periodsBySource: periodsBySourceResult } : {})
  }
}

export const LIVE_SERIES_SECONDS = 60
const LIVE_RATE_WINDOW_SECONDS = 8
const LIVE_RECENT_MS = 15 * 60_000
const BACKGROUND_TASK_ORPHAN_MAX_AGE_MS = 30 * 60_000
const STALE_WORKING_SILENCE_TIMEOUT_MS = 5 * 60_000

export function getActiveBackgroundTasks(
  st: SessionTranscriptState,
  ptyState: AgentRunState | null,
  now: number,
  ptyStateStartedAt = 0
): BackgroundTaskInfo[] {
  if (!st.activeBackgroundTasks || st.activeBackgroundTasks.size === 0) return []
  const tasks = Array.from(st.activeBackgroundTasks.values())
  let latestStartedAt = 0
  for (const t of tasks) {
    if (t.startedAt > latestStartedAt) latestStartedAt = t.startedAt
  }
  if (ptyState === 'done' && ptyStateStartedAt > 0 && ptyStateStartedAt >= latestStartedAt) {
    return []
  }
  const lastTouchMs = Math.max(st.updatedAtMs || 0, st.lastMtimeMs || 0)
  const filtered =
    ptyState === null
      ? tasks.filter(
          (t) =>
            now - t.startedAt <= BACKGROUND_TASK_ORPHAN_MAX_AGE_MS &&
            now - lastTouchMs <= BACKGROUND_TASK_ORPHAN_MAX_AGE_MS
        )
      : tasks
  if (filtered.length === 0) return []
  return filtered
    .map((t) => ({ id: t.id, label: t.label, startedAt: t.startedAt }))
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
}

export function resolveSessionRunState(
  st: SessionTranscriptState,
  ptyState: AgentRunState | null,
  now: number,
  ptyStateStartedAt = 0
): AgentRunState {
  if (ptyState === 'blocked') return 'blocked'
  const lastTouchMs = Math.max(st.updatedAtMs || 0, st.lastMtimeMs || 0)
  if ((ptyState === 'done' || ptyState === 'waiting') && ptyStateStartedAt >= st.updatedAtMs) return ptyState
  const activeBgTasks = getActiveBackgroundTasks(st, ptyState, now, ptyStateStartedAt)
  const hasActiveBgTasks = activeBgTasks.length > 0

  if (ptyState === 'working') {
    // If transcript explicitly finished (`done`) after `ptyStateStartedAt` (or has had no writes for >45s), it is already done
    // unless active background tasks are still running in this session.
    if (
      !hasActiveBgTasks &&
      st.lastEventState === 'done' &&
      ((ptyStateStartedAt > 0 && st.updatedAtMs >= ptyStateStartedAt + 500) ||
        (now - lastTouchMs > 45_000 &&
          (ptyStateStartedAt <= 0 || ptyStateStartedAt <= st.updatedAtMs + 2_000)))
    ) {
      return 'done'
    }
    if (st.lastEventState === 'waiting') {
      return 'waiting'
    }
    // Conservative 5-minute silence guard for stuck ptyState=working (e.g. a session interrupted
    // mid-turn before writing a terminal transcript event such as turn_aborted / task_complete).
    if (
      !hasActiveBgTasks &&
      lastTouchMs > 0 &&
      now - lastTouchMs > STALE_WORKING_SILENCE_TIMEOUT_MS &&
      (ptyStateStartedAt <= 0 || now - ptyStateStartedAt > STALE_WORKING_SILENCE_TIMEOUT_MS)
    ) {
      return 'done'
    }
    return 'working'
  }
  if (
    st.lastEventState === 'waiting' &&
    ptyState !== 'done' &&
    now - lastTouchMs <= 30 * 60_000
  ) {
    return 'waiting'
  }
  if (hasActiveBgTasks && ptyState !== 'done') {
    return 'working'
  }
  if (st.lastEventState === 'done') {
    return 'done'
  }
  if (ptyState === 'waiting' && (st.lastEventState === null || st.turnsByKey.size === 0)) {
    return 'waiting'
  }
  if (st.lastEventState === 'working' && now - lastTouchMs <= 90_000) {
    return 'working'
  }
  return 'done'
}

interface ActiveParentIndex {
  qualifiedKeys: Set<string>
  rawIds: Set<string>
  workingQualifiedKeys: Set<string>
  blockedQualifiedKeys: Set<string>
}

function buildActiveParentIndex(
  allSessions: Iterable<EnrichedSession> | undefined,
  now: number,
  liveBySessionKey?: ReadonlyMap<string, OrcaLiveAgentInfo>
): ActiveParentIndex {
  const qualifiedKeys = new Set<string>()
  const rawIds = new Set<string>()
  const workingQualifiedKeys = new Set<string>()
  const blockedQualifiedKeys = new Set<string>()
  if (!allSessions) {
    return {
      qualifiedKeys,
      rawIds,
      workingQualifiedKeys,
      blockedQualifiedKeys
    }
  }
  const sessionList = Array.isArray(allSessions) ? allSessions : Array.from(allSessions)
  const sessionByKey = new Map<string, EnrichedSession>()
  for (const s of sessionList) {
    sessionByKey.set(`${s.state.agent}:${s.state.sessionId}`, s)
  }

  for (const sub of sessionList) {
    if (!sub.isSubagent) continue
    const rawParent = sub.state.parentSessionId?.trim() ?? ''
    if (!rawParent) continue
    const subKey = `${sub.state.agent}:${sub.state.sessionId}`
    const matchedPty = liveBySessionKey?.get(subKey)
    const subState = resolveSessionRunState(
      sub.state,
      matchedPty?.state ?? null,
      now,
      matchedPty?.stateStartedAt ?? 0
    )
    if (subState !== 'working' && subState !== 'waiting' && subState !== 'blocked') continue

    // Recursively propagate active status up the full ancestor chain (with cycle guard)
    const visited = new Set<string>([subKey])
    let curAgent: AgentKind = sub.state.agent
    let curRawParent = rawParent
    while (curRawParent) {
      const normParent = parentSessionKey(curAgent, curRawParent)
      const visitKey = normParent ?? curRawParent
      if (visited.has(visitKey)) break
      visited.add(visitKey)

      rawIds.add(curRawParent)
      qualifiedKeys.add(curRawParent)
      if (normParent) qualifiedKeys.add(normParent)

      if (subState === 'working') {
        workingQualifiedKeys.add(curRawParent)
        if (normParent) workingQualifiedKeys.add(normParent)
      } else if (subState === 'blocked') {
        blockedQualifiedKeys.add(curRawParent)
        if (normParent) blockedQualifiedKeys.add(normParent)
      }

      const parentSession = normParent ? sessionByKey.get(normParent) : undefined
      if (!parentSession) break
      const nextRawParent = parentSession.state.parentSessionId?.trim() ?? ''
      if (!nextRawParent) break
      curAgent = parentSession.state.agent
      curRawParent = nextRawParent
    }
  }
  return {
    qualifiedKeys,
    rawIds,
    workingQualifiedKeys,
    blockedQualifiedKeys
  }
}

function hasActiveChildInIndex(
  activeParents: ActiveParentIndex,
  parentAgent: AgentKind,
  parentSessionId: string
): boolean {
  return (
    activeParents.qualifiedKeys.has(`${parentAgent}:${parentSessionId}`) ||
    activeParents.rawIds.has(parentSessionId)
  )
}

function sessionMetadata(journal: JournalIndex, state: SessionTranscriptState) {
  const byNativeId = journal?.byNativeId
  if (!byNativeId) return undefined
  const meta =
    byNativeId.get(`${state.agent}:${state.sessionId}`) ?? byNativeId.get(state.sessionId)
  return meta?.provider === state.agent ? meta : undefined
}

/** Drops live terminals of agents switched off in the settings (same identification as the rest of the module). */
export function withoutDisabledLiveAgents(runtime: WorkspaceRuntimeContext): WorkspaceRuntimeContext {
  const disabled = runtime.disabledAgents
  if (!disabled || disabled.size === 0) return runtime
  return {
    ...runtime,
    liveAgents: runtime.liveAgents.filter((a) => {
      const kind = liveAgentKind(a)
      return !(kind && disabled.has(kind))
    })
  }
}

export function liveAgentKind(agent: OrcaLiveAgentInfo): AgentKind | null {
  return agent.agent ? mapOrcaAgentKind(agent.agent) : inferAgentFromTerminalTitle(agent.title)
}

function liveAgentTitle(agent: OrcaLiveAgentInfo | undefined): string | null {
  return agent?.title && !isGenericTerminalTabLabel(agent.title) ? agent.title.trim() : null
}

function liveSessionKey(agent: OrcaLiveAgentInfo, kind = liveAgentKind(agent)): string | null {
  return kind && agent.sessionId ? `${kind}:${agent.sessionId}` : null
}

function indexLiveAgents(agents: OrcaLiveAgentInfo[]): Map<string, OrcaLiveAgentInfo> {
  const byKey = new Map<string, OrcaLiveAgentInfo>()
  for (const agent of agents) {
    const key = liveSessionKey(agent)
    if (!key) continue
    const previous = byKey.get(key)
    if (!previous || agent.stateStartedAt > previous.stateStartedAt ||
        (agent.stateStartedAt === previous.stateStartedAt && !previous.terminalId && agent.terminalId)) {
      byKey.set(key, agent)
    }
  }
  return byKey
}

export function compute60sIoSeries(
  turns: Iterable<ParsedTurnUsage>,
  isWorking: boolean,
  now: number
): {
  outSeries: number[]
  inSeries: number[]
  seriesEndSec: number
  liveOutRate: number
  liveInRate: number
} {
  const outRaw = new Float64Array(LIVE_SERIES_SECONDS)
  const inRaw = new Float64Array(LIVE_SERIES_SECONDS)
  const safeNow = Number.isFinite(now) && now > 0 ? now : Date.now()
  const endSec = Math.floor(safeNow / 1000)
  const startSec = endSec - (LIVE_SERIES_SECONDS - 1)

  const addGaussianBell = (
    arr: Float64Array,
    centerSec: number,
    sigmaSec: number,
    totalTokens: number
  ): void => {
    if (!(totalTokens > 0) || !Number.isFinite(totalTokens)) return
    const sigma = Math.max(0.85, sigmaSec)
    const radius = Math.ceil(sigma * 3.8)
    const firstSec = Math.floor(centerSec) - radius
    const lastSec = Math.ceil(centerSec) + radius
    if (lastSec < startSec || firstSec > endSec) return

    const count = lastSec - firstSec + 1
    const weights = new Float64Array(count)
    let weightSum = 0
    const invTwoVar = 0.5 / (sigma * sigma)
    for (let k = 0; k < count; k++) {
      const secMid = firstSec + k + 0.5
      const d = secMid - centerSec
      const w = Math.exp(-d * d * invTwoVar)
      weights[k] = w
      weightSum += w
    }
    if (!(weightSum > 0)) return

    const scale = totalTokens / weightSum
    const clipStart = Math.max(startSec, firstSec)
    const clipEnd = Math.min(endSec, lastSec)
    for (let s = clipStart; s <= clipEnd; s++) {
      arr[s - startSec] += weights[s - firstSec] * scale
    }
  }

  const addSmoothStreamWave = (
    arr: Float64Array,
    spanStartMs: number,
    spanEndMs: number,
    totalTokens: number
  ): void => {
    if (!(totalTokens > 0) || !Number.isFinite(totalTokens)) return
    const sMs = Math.min(spanStartMs, spanEndMs)
    const eMs = Math.max(sMs + 400, Math.max(spanStartMs, spanEndMs))
    const durSec = (eMs - sMs) / 1000
    const startS = sMs / 1000
    const endS = eMs / 1000

    // Short turns (< 2.8s): single silky Gaussian bell peak
    if (durSec <= 2.8) {
      const center = (startS + endS) * 0.5
      const sigma = Math.max(1.05, durSec * 0.48)
      addGaussianBell(arr, center, sigma, totalTokens)
      return
    }

    // Longer streaming turns: world-time-invariant overlapping Gaussian wavelets
    // Eliminates flat-topped square-wave plateaus while conserving 100% of tokens
    const numPulses = Math.max(2, Math.min(48, Math.round(durSec / 1.75)))
    const margin = Math.min(1.15, durSec * 0.2)
    const innerSpan = Math.max(0.2, durSec - margin * 2)
    const step = numPulses > 1 ? innerSpan / (numPulses - 1) : 0
    const sigma = Math.max(1.15, Math.min(1.75, Math.max(step * 0.88, 1.15)))
    const radius = Math.ceil(sigma * 3.6)

    const firstSec = Math.floor(startS) - radius
    const lastSec = Math.ceil(endS) + radius
    if (lastSec < startSec || firstSec > endSec) return

    const phase = (Math.abs(Math.floor(sMs / 100)) % 628) / 100
    const centers = new Float64Array(numPulses)
    const amps = new Float64Array(numPulses)
    for (let m = 0; m < numPulses; m++) {
      centers[m] = startS + margin + (numPulses > 1 ? m * step : innerSpan * 0.5)
      const arch = Math.pow(Math.sin((Math.PI * (m + 0.75)) / (numPulses + 0.5)), 0.58)
      const cadence = 1 + 0.19 * Math.sin(m * 2.13 + phase) + 0.1 * Math.cos(m * 3.37 - phase)
      amps[m] = Math.max(0.2, arch * cadence)
    }

    const count = lastSec - firstSec + 1
    const weights = new Float64Array(count)
    const invTwoVar = 0.5 / (sigma * sigma)
    let weightSum = 0

    for (let k = 0; k < count; k++) {
      const secMid = firstSec + k + 0.5
      let w = 0
      for (let m = 0; m < numPulses; m++) {
        const d = secMid - centers[m]
        if (Math.abs(d) <= sigma * 3.8) {
          w += amps[m] * Math.exp(-d * d * invTwoVar)
        }
      }
      weights[k] = w
      weightSum += w
    }
    if (!(weightSum > 0)) return

    const scale = totalTokens / weightSum
    const clipStart = Math.max(startSec, firstSec)
    const clipEnd = Math.min(endSec, lastSec)
    for (let s = clipStart; s <= clipEnd; s++) {
      arr[s - startSec] += weights[s - firstSec] * scale
    }
  }

  const sampleStartMs = safeNow - LIVE_RATE_WINDOW_SECONDS * 1000
  let outRate = 0
  let inRate = 0
  const relevanceCutoffMs = (startSec - 6) * 1000
  for (const turn of turns) {
    const turnEndMs = turn.timestampMs
    if (!Number.isFinite(turnEndMs) || turnEndMs < relevanceCutoffMs || turnEndMs > safeNow) continue
    const durMs =
      turn.durationSec !== null && Number.isFinite(turn.durationSec) && turn.durationSec > 0
        ? turn.durationSec * 1000
        : 1200
    const turnStartMs = turnEndMs - Math.min(120_000, Math.max(400, durMs))

    const outTokens = Math.max(0, (turn.output || 0) + (turn.reasoning || 0))
    if (outTokens > 0) {
      addSmoothStreamWave(outRaw, turnStartMs, turnEndMs, outTokens)
    }

    const inTokens = Math.max(
      0,
      (turn.input || 0) + (turn.cacheRead || 0) + (turn.cacheWrite || 0)
    )
    if (inTokens > 0) {
      addSmoothStreamWave(inRaw, turnStartMs, turnEndMs, inTokens)
    }

    if (isWorking && turnEndMs > sampleStartMs) {
      const fraction = Math.min(1, (turnEndMs - sampleStartMs) / durMs)
      outRate += outTokens * fraction / LIVE_RATE_WINDOW_SECONDS
      inRate += inTokens * fraction / LIVE_RATE_WINDOW_SECONDS
    }
  }

  const outSeries = Array.from(outRaw, (v) =>
    +(Number.isFinite(v) && v > 0.04 ? v : 0).toFixed(1)
  )
  const inSeries = Array.from(inRaw, (v) =>
    +(Number.isFinite(v) && v > 0.04 ? v : 0).toFixed(1)
  )

  return {
    outSeries,
    inSeries,
    seriesEndSec: endSec,
    liveOutRate: +outRate.toFixed(1),
    liveInRate: +inRate.toFixed(1)
  }
}

const STATE_SORT_WEIGHT: Record<AgentRunState, number> = {
  working: 0,
  blocked: 1,
  waiting: 2,
  done: 3
}

function liveCardTps(tps: TpsStats, liveOutRate: number): TpsStats {
  return { ...tps, liveTps: liveOutRate, peakTps: Math.max(tps.peakTps, liveOutRate) }
}

function buildLiveAgentCards(params: {
  userSessions: EnrichedSession[]
  journal: JournalIndex
  runtime: WorkspaceRuntimeContext
  effectivePathNorm: string | null
  now: number
  allSessions?: EnrichedSession[]
  activeParents?: ActiveParentIndex
  indexedWorkspaces?: IndexedWorkspace[]
}): LiveAgentCard[] {
  const {
    userSessions,
    journal,
    runtime,
    effectivePathNorm,
    now,
    allSessions,
    activeParents,
    indexedWorkspaces: preIndexedWorkspaces
  } = params
  const recentLiveCutoffMs = now - LIVE_RECENT_MS
  const claimedSessionKeys = new Set<string>()
  const cards: LiveAgentCard[] = []

  const liveByKey = indexLiveAgents(runtime.liveAgents)
  const activeParentIndex = activeParents ?? buildActiveParentIndex(allSessions, now, liveByKey)
  const indexedWorkspaces = preIndexedWorkspaces ?? indexKnownWorkspaces(runtime.knownWorkspaces ?? [])
  const homeNorm = normalizeFsPath(os.homedir())
  const sessionsByKey = new Map<string, EnrichedSession>()
  if (liveByKey.size > 0) {
    for (const session of userSessions) {
      const key = `${session.state.agent}:${session.state.sessionId}`
      if (liveByKey.has(key)) sessionsByKey.set(key, session)
    }
  }
  const hasBotMap = Boolean(runtime.botByWorkspacePath && runtime.botByWorkspacePath.size > 0)
  const sessionBotLookup = hasBotMap
    ? buildSessionBotLookup(allSessions ?? userSessions, runtime.liveAgents)
    : new Map<string, SessionBotLookupNode>()

  for (const la of runtime.liveAgents) {
    const mappedKind = liveAgentKind(la)
    if (!mappedKind) continue
    const publicKey = liveSessionKey(la, mappedKind)
    if (publicKey && liveByKey.get(publicKey) !== la) continue

    const termWsPath = la.workspacePath ?? null
    const matchedSession = publicKey ? sessionsByKey.get(publicKey) : undefined
    const hasMatchedActiveChild = matchedSession
      ? hasActiveChildInIndex(
          activeParentIndex,
          matchedSession.state.agent,
          matchedSession.state.sessionId
        )
      : false
    if (
      !hasMatchedActiveChild &&
      la.state === 'done' &&
      la.stateStartedAt > 0 &&
      la.stateStartedAt < recentLiveCutoffMs
    ) {
      continue
    }
    const publicTitle = liveAgentTitle(la)

    if (matchedSession) {
      const sKey = `${matchedSession.state.agent}:${matchedSession.state.sessionId}`
      if (claimedSessionKeys.has(sKey)) continue
      claimedSessionKeys.add(sKey)
      let resolvedState = resolveSessionRunState(
        matchedSession.state,
        la.state,
        now,
        la.stateStartedAt || 0
      )
      const activeBgTasks = getActiveBackgroundTasks(
        matchedSession.state,
        la.state,
        now,
        la.stateStartedAt || 0
      )
      const isWorking = resolvedState === 'working'
      if (hasMatchedActiveChild && resolvedState !== 'blocked') {
        resolvedState = 'waiting'
      }
      const io = compute60sIoSeries(
        matchedSession.state.turnsByKey.values(),
        isWorking,
        now
      )
      const backgroundTasks =
        resolvedState !== 'done' && activeBgTasks.length > 0 ? activeBgTasks : undefined
      const matchedParentKey = parentSessionKey(
        matchedSession.state.agent,
        matchedSession.state.parentSessionId
      )
      cards.push({
        id: la.terminalId || sKey,
        sessionKey: sKey,
        parentSessionKey: matchedParentKey,
        terminalId: la.terminalId,
        agent: matchedSession.state.agent,
        providerLabel: matchedSession.providerLabel,
        modelLabel: matchedSession.modelLabel,
        reasoningLevels: matchedSession.reasoningLevels,
        state: resolvedState,
        title: matchedSession.title,
        projectName: matchedSession.projectName,
        workspaceName: matchedSession.workspaceName,
        workspacePath: matchedSession.workspacePath,
        botName: resolveSessionBotName(
          sKey,
          matchedSession.workspacePath ?? termWsPath,
          matchedParentKey,
          runtime.botByWorkspacePath,
          sessionBotLookup
        ),
        provenanceBucket: matchedSession.provenance.bucket,
        provenanceClient: matchedSession.provenance.client,
        provenanceLabel:
          matchedSession.provenance.bucket === 'orca' ? null : matchedSession.provenance.label,
        updatedAt: Math.max(matchedSession.state.updatedAtMs, la.stateStartedAt || 0),
        tps: liveCardTps(matchedSession.tps, io.liveOutRate),
        sparkline: matchedSession.sparkline,
        outSeries: io.outSeries,
        inSeries: io.inSeries,
        seriesEndSec: io.seriesEndSec,
        liveOutRate: io.liveOutRate,
        liveInRate: io.liveInRate,
        ...(backgroundTasks ? { backgroundTasks } : {}),
        tokens: matchedSession.tokens
      })
    } else if (la.state !== 'done' && (publicKey || la.terminalId)) {
      const fallbackModel =
        journal.cliConfiguredModels?.[mappedKind] || DEFAULT_MODEL_DISPLAY[mappedKind]
      const resolvedWs = resolveProjectAndWorktree(
        termWsPath,
        indexedWorkspaces,
        homeNorm
      )
      const fallbackKey = publicKey ?? `terminal:${la.terminalId}`
      if (claimedSessionKeys.has(fallbackKey)) continue
      claimedSessionKeys.add(fallbackKey)
      const io = compute60sIoSeries([], false, now)
      const zeroTurnTitle = publicTitle || la.title?.trim() || `${mappedKind} session`
      cards.push({
        id: la.terminalId || fallbackKey,
        sessionKey: fallbackKey,
        parentSessionKey: null,
        terminalId: la.terminalId,
        agent: mappedKind,
        providerLabel: providerLabelForAgent(mappedKind, fallbackModel),
        modelLabel: fallbackModel,
        reasoningLevels: [],
        state: la.state,
        title: zeroTurnTitle,
        projectName: resolvedWs.projectName,
        workspaceName: resolvedWs.workspaceName,
        workspacePath: termWsPath,
        botName: resolveWorkspaceBotName(termWsPath, runtime.botByWorkspacePath),
        provenanceBucket: 'orca',
        provenanceClient: 'orca',
        provenanceLabel: null,
        updatedAt: la.stateStartedAt || now,
        tps: emptyTpsStats(),
        sparkline: [],
        outSeries: io.outSeries,
        inSeries: io.inSeries,
        seriesEndSec: io.seriesEndSec,
        liveOutRate: io.liveOutRate,
        liveInRate: io.liveInRate,
        tokens: emptyTokenBreakdown()
      })
    }
  }

  const recentCandidates: Array<{
    session: EnrichedSession
    sKey: string
    hasActiveChild: boolean
    activeBgTasks: BackgroundTaskInfo[]
  }> = []
  for (const s of userSessions) {
    const sKey = `${s.state.agent}:${s.state.sessionId}`
    if (claimedSessionKeys.has(sKey)) continue
    if (s.tokens.total <= 0) continue
    const hasActiveChild = hasActiveChildInIndex(
      activeParentIndex,
      s.state.agent,
      s.state.sessionId
    )
    const isRecent = s.state.updatedAtMs >= recentLiveCutoffMs
    const hasRawBgTasks = Boolean(s.state.activeBackgroundTasks && s.state.activeBackgroundTasks.size > 0)
    if (!isRecent && !hasActiveChild && !hasRawBgTasks) continue
    const activeBgTasks = hasRawBgTasks ? getActiveBackgroundTasks(s.state, null, now) : []
    if (!hasActiveChild && activeBgTasks.length === 0 && !isRecent) continue
    recentCandidates.push({ session: s, sKey, hasActiveChild, activeBgTasks })
  }
  recentCandidates.sort((a, b) => b.session.state.updatedAtMs - a.session.state.updatedAtMs)

  for (const { session: s, sKey, hasActiveChild, activeBgTasks } of recentCandidates) {
    if (claimedSessionKeys.has(sKey)) continue

    claimedSessionKeys.add(sKey)
    let state = resolveSessionRunState(s.state, null, now)
    const isWorking = state === 'working'
    if (hasActiveChild && state !== 'blocked') {
      state = 'waiting'
    }
    const io = compute60sIoSeries(s.state.turnsByKey.values(), isWorking, now)
    const backgroundTasks = state !== 'done' && activeBgTasks.length > 0 ? activeBgTasks : undefined
    const cardParentKey = parentSessionKey(s.state.agent, s.state.parentSessionId)
    cards.push({
      id: sKey,
      sessionKey: sKey,
      parentSessionKey: cardParentKey,
      terminalId: null,
      agent: s.state.agent,
      providerLabel: s.providerLabel,
      modelLabel: s.modelLabel,
      reasoningLevels: s.reasoningLevels,
      state,
      title: s.title,
      projectName: s.projectName,
      workspaceName: s.workspaceName,
      workspacePath: s.workspacePath,
      botName: resolveSessionBotName(
        sKey,
        s.workspacePath,
        cardParentKey,
        runtime.botByWorkspacePath,
        sessionBotLookup
      ),
      provenanceBucket: s.provenance.bucket,
      provenanceClient: s.provenance.client,
      provenanceLabel: s.provenance.bucket === 'orca' ? null : s.provenance.label,
      updatedAt: s.state.updatedAtMs,
      tps: liveCardTps(s.tps, io.liveOutRate),
      sparkline: s.sparkline,
      outSeries: io.outSeries,
      inSeries: io.inSeries,
      seriesEndSec: io.seriesEndSec,
      liveOutRate: io.liveOutRate,
      liveInRate: io.liveInRate,
      ...(backgroundTasks ? { backgroundTasks } : {}),
      tokens: s.tokens
    })
  }

  const effectiveSortWeight = (card: LiveAgentCard): number => {
    if (card.state === 'working' || activeParentIndex.workingQualifiedKeys.has(card.sessionKey)) {
      return STATE_SORT_WEIGHT.working
    }
    if (card.state === 'blocked' || activeParentIndex.blockedQualifiedKeys.has(card.sessionKey)) {
      return STATE_SORT_WEIGHT.blocked
    }
    return STATE_SORT_WEIGHT[card.state]
  }

  cards.sort((a, b) => {
    const sw = effectiveSortWeight(a) - effectiveSortWeight(b)
    if (sw !== 0) return sw
    const aFocused =
      effectivePathNorm && a.workspacePath
        ? isSameOrChildWorktreePath(a.workspacePath, effectivePathNorm)
        : false
    const bFocused =
      effectivePathNorm && b.workspacePath
        ? isSameOrChildWorktreePath(b.workspacePath, effectivePathNorm)
        : false
    if (aFocused !== bFocused) return aFocused ? -1 : 1
    return b.updatedAt - a.updatedAt
  })

  return cards
}

export function pollSingleLiveAgent(
  sessionKey: string,
  rawSessions: SessionTranscriptState[],
  journal: JournalIndex,
  pricing: PricingEngine,
  runtime: WorkspaceRuntimeContext,
  now = Date.now()
): LiveAgentCard | null {
  if (!sessionKey || typeof sessionKey !== 'string') return null
  runtime = withoutDisabledLiveAgents(runtime)
  const targetKeys = new Set<string>([sessionKey])
  const bareTargetIds = new Set<string>()
  const addTargetKey = (key: string) => {
    targetKeys.add(key)
    const idx = key.indexOf(':')
    bareTargetIds.add(idx > 0 ? key.slice(idx + 1) : key)
  }
  addTargetKey(sessionKey)

  const terminalLookupId = sessionKey.startsWith('terminal:')
    ? sessionKey.slice('terminal:'.length)
    : null
  for (const la of runtime.liveAgents) {
    const lk = liveSessionKey(la)
    if (
      (terminalLookupId && la.terminalId === terminalLookupId) ||
      la.terminalId === sessionKey ||
      (lk && lk === sessionKey)
    ) {
      if (lk) addTargetKey(lk)
      if (la.sessionId) bareTargetIds.add(la.sessionId)
    }
  }

  const rawByKey = new Map<string, SessionTranscriptState[]>()
  const childrenByParentKey = new Map<string, SessionTranscriptState[]>()
  const hotSet = new Set<SessionTranscriptState>()
  const parentQueue: SessionTranscriptState[] = []
  const childQueue: SessionTranscriptState[] = []

  // First pass: index keys and parent->children links, collecting target session(s)
  for (const st of rawSessions) {
    const k = `${st.agent}:${st.sessionId}`
    const list = rawByKey.get(k)
    if (list) list.push(st)
    else rawByKey.set(k, [st])

    const pKey = parentSessionKey(st.agent, st.parentSessionId)
    if (pKey) {
      const children = childrenByParentKey.get(pKey)
      if (children) children.push(st)
      else childrenByParentKey.set(pKey, [st])
    }

    const isTarget = targetKeys.has(k) || bareTargetIds.has(st.sessionId)
    const isDirectChild =
      Boolean(st.parentSessionId) &&
      (bareTargetIds.has(st.parentSessionId) ||
        targetKeys.has(st.parentSessionId) ||
        targetKeys.has(`${st.agent}:${st.parentSessionId}`))
    if (isTarget || isDirectChild) {
      hotSet.add(st)
      parentQueue.push(st)
      childQueue.push(st)
    }
  }
  // Walk descendant subagent chains (with cycle guard) so deep active subagents elevate the polled parent
  const visitedChildKeys = new Set<string>()
  while (childQueue.length > 0) {
    const cur = childQueue.pop()!
    const curKey = `${cur.agent}:${cur.sessionId}`
    if (visitedChildKeys.has(curKey)) continue
    visitedChildKeys.add(curKey)
    const children = childrenByParentKey.get(curKey)
    if (!children) continue
    for (const child of children) {
      if (!hotSet.has(child)) {
        hotSet.add(child)
        parentQueue.push(child)
        childQueue.push(child)
      }
    }
  }
  // Walk ancestor parentSessionId chains (with cycle guard) so subagent provenance inheritance
  // matches full dashboard snapshots even when the parent session was last updated >6h ago.
  const visitedParentKeys = new Set<string>()
  while (parentQueue.length > 0) {
    const cur = parentQueue.pop()!
    const pKey = parentSessionKey(cur.agent, cur.parentSessionId)
    if (!pKey || visitedParentKeys.has(pKey)) continue
    visitedParentKeys.add(pKey)
    const parents = rawByKey.get(pKey)
    if (!parents) continue
    for (const parent of parents) {
      if (!hotSet.has(parent)) {
        hotSet.add(parent)
        parentQueue.push(parent)
      }
    }
  }
  const hotRaw = Array.from(hotSet)
  const indexedWorkspaces = indexKnownWorkspaces(runtime.knownWorkspaces ?? [])
  const liveByKey = indexLiveAgents(runtime.liveAgents)
  const enrichedAll = enrichSessions(
    hotRaw,
    journal,
    pricing,
    indexedWorkspaces,
    liveByKey,
    hotRaw,
    {
      botByWorkspacePath: runtime.botByWorkspacePath,
      liveAgents: runtime.liveAgents,
      homeDir: runtime.homeDir,
      orcaAppDirs: runtime.orcaAppDirs
    }
  )
  const focusedPathNorm = normalizeFsPath(runtime.focusedPath)
  const activeParents = buildActiveParentIndex(enrichedAll, now, liveByKey)
  const liveCards = buildLiveAgentCards({
    userSessions: enrichedAll,
    journal,
    runtime,
    effectivePathNorm: focusedPathNorm,
    now,
    allSessions: enrichedAll,
    activeParents,
    indexedWorkspaces
  })

  const hit = liveCards.find(
    (c) =>
      c.sessionKey === sessionKey ||
      c.id === sessionKey ||
      (terminalLookupId !== null && c.id === terminalLookupId)
  )
  if (hit) return hit

  // Fallback if user keeps an agent detail view open after 15m idle cutoff
  const fallback = enrichedAll.find(
    (s) => `${s.state.agent}:${s.state.sessionId}` === sessionKey || s.state.sessionId === sessionKey
  )
  if (!fallback) return null

  let state = resolveSessionRunState(fallback.state, null, now)
  const activeBgTasks = getActiveBackgroundTasks(fallback.state, null, now)
  const isWorking = state === 'working'
  if (
    state !== 'blocked' &&
    hasActiveChildInIndex(
      activeParents,
      fallback.state.agent,
      fallback.state.sessionId
    )
  ) {
    state = 'waiting'
  }
  const io = compute60sIoSeries(
    fallback.state.turnsByKey.values(),
    isWorking,
    now
  )
  const backgroundTasks = state !== 'done' && activeBgTasks.length > 0 ? activeBgTasks : undefined
  const sKey = `${fallback.state.agent}:${fallback.state.sessionId}`
  const fallbackParentKey = parentSessionKey(fallback.state.agent, fallback.state.parentSessionId)
  const fallbackBotLookup = buildSessionBotLookup(enrichedAll, runtime.liveAgents)
  return {
    id: sKey,
    sessionKey: sKey,
    parentSessionKey: fallbackParentKey,
    terminalId: null,
    agent: fallback.state.agent,
    providerLabel: fallback.providerLabel,
    modelLabel: fallback.modelLabel,
    reasoningLevels: fallback.reasoningLevels,
    state,
    title: fallback.title,
    projectName: fallback.projectName,
    workspaceName: fallback.workspaceName,
    workspacePath: fallback.workspacePath,
    botName: resolveSessionBotName(
      sKey,
      fallback.workspacePath,
      fallbackParentKey,
      runtime.botByWorkspacePath,
      fallbackBotLookup
    ),
    provenanceBucket: fallback.provenance.bucket,
    provenanceClient: fallback.provenance.client,
    provenanceLabel: fallback.provenance.bucket === 'orca' ? null : fallback.provenance.label,
    updatedAt: fallback.state.updatedAtMs,
    tps: liveCardTps(fallback.tps, io.liveOutRate),
    sparkline: fallback.sparkline,
    outSeries: io.outSeries,
    inSeries: io.inSeries,
    seriesEndSec: io.seriesEndSec,
    liveOutRate: io.liveOutRate,
    liveInRate: io.liveInRate,
    ...(backgroundTasks ? { backgroundTasks } : {}),
    tokens: fallback.tokens
  }
}
