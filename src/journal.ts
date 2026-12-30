import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DiskAgySummaryEntry } from './disk-cache'
import type { AgentKind } from './protocol'

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>
}

interface SqliteReadOnlyDb {
  prepare(sql: string): SqliteStatement
  close(): void
}

type SqliteDbConstructor = new (
  dbPath: string,
  options?: { readOnly?: boolean; timeout?: number }
) => SqliteReadOnlyDb

export interface JournalSessionMeta {
  provider: AgentKind
  title: string | null
  workspacePath: string | null
  model: string | null
  updatedAt: number
}

export interface AntigravityConversationSummaryMeta {
  conversationId: string
  parentConversationId: string | null
  title: string | null
  agentName: string | null
  workspacePath: string | null
  workspacePaths: string[]
  isSubagent: boolean
  updatedAtMs: number
}

export interface AntigravityHistoryEntry {
  timestampMs: number
  workspacePath: string
  conversationId: string | null
  displayPreview: string | null
}

export interface JournalIndex {
  byNativeId: Map<string, JournalSessionMeta>
  accountHomes: Map<AgentKind, Set<string>>
  /** Authoritative Antigravity workspace paths, titles, and subagent flags from conversation_summaries.db */
  antigravitySummaries?: Map<string, AntigravityConversationSummaryMeta>
  /** Explicit conversationId -> workspacePath mappings from history.jsonl */
  antigravityHistoryByConversationId?: Map<string, string>
  /** Recent Antigravity CLI prompt history entries for zero-latency turn-1 cwd matching */
  antigravityHistoryEntries?: AntigravityHistoryEntry[]
  /** Configured default model slugs read from local CLI settings (`agy`, `codex`, `claude`, `gemini`) */
  cliConfiguredModels?: Partial<Record<AgentKind, string>>
}

function loadSqliteConstructor(): SqliteDbConstructor | null {
  try {
    const req = createRequire(import.meta.url)
    const sqliteMod = req('node:sqlite') as {
      Database?: SqliteDbConstructor
      DatabaseSync?: SqliteDbConstructor
    }
    return sqliteMod.Database ?? sqliteMod.DatabaseSync ?? null
  } catch {
    return null
  }
}

function canonicalDirKey(dirPath: string): string | null {
  try {
    const st = fs.statSync(dirPath)
    if (st.dev || st.ino) {
      return `${st.dev}:${st.ino}`
    }
    return fs.realpathSync.native(dirPath)
  } catch {
    return null
  }
}

export function defaultOrcaAppDataDirs(homeDir = os.homedir()): string[] {
  const envOverride = process.env.TOKEN_PULSE_ORCA_DATA_DIR || process.env.ORCA_USER_DATA_PATH
  const rawCandidates: string[] = []
  if (envOverride && envOverride.trim()) {
    rawCandidates.push(envOverride.trim())
  } else if (process.platform === 'darwin') {
    rawCandidates.push(path.join(homeDir, 'Library', 'Application Support', 'orca'))
    rawCandidates.push(path.join(homeDir, 'Library', 'Application Support', 'Orca'))
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
    rawCandidates.push(path.join(appData, 'orca'))
    rawCandidates.push(path.join(appData, 'Orca'))
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config')
    rawCandidates.push(path.join(xdg, 'orca'))
    rawCandidates.push(path.join(xdg, 'Orca'))
  }

  // Deduplicate by (dev, ino) + native realpath so case-insensitive APFS/NTFS never scans `orca` and `Orca` twice
  const seenKeys = new Set<string>()
  const uniqueDirs: string[] = []
  for (const candidate of rawCandidates) {
    const key = canonicalDirKey(candidate)
    if (!key || seenKeys.has(key)) continue
    seenKeys.add(key)
    try {
      uniqueDirs.push(fs.realpathSync.native(candidate))
    } catch {
      uniqueDirs.push(candidate)
    }
  }
  return uniqueDirs
}

export function inferAgentFromTerminalTitle(rawTitle: unknown): AgentKind | null {
  if (typeof rawTitle !== 'string') return null
  const t = rawTitle.trim().toLowerCase()
  if (t === 'agy' || t.startsWith('agy ') || t === 'antigravity') return 'antigravity'
  if (
    t === 'claude' ||
    t.startsWith('claude ') ||
    t === 'claude-agent-teams' ||
    t.startsWith('claude-agent-teams ')
  ) {
    return 'claude'
  }
  if (t === 'codex' || t.startsWith('codex ')) return 'codex'
  if (t === 'gemini' || t.startsWith('gemini ')) return 'gemini'
  if (t === 'pi' || t.startsWith('pi ')) return 'pi'
  return null
}

function isWithinAllowedRoots(candidate: string, allowedRoots: readonly string[]): boolean {
  const resolvedCandidate = path.resolve(candidate)
  for (const root of allowedRoots) {
    const resolvedRoot = path.resolve(root)
    const rel = path.relative(resolvedRoot, resolvedCandidate)
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true
    }
  }
  return false
}

const MAX_OBSERVED_CLAUDE_CONFIG_BYTES = 256 * 1024
const MAX_OBSERVED_CLAUDE_CONFIG_ENTRIES = 64

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

function isDisallowedClaudeConfigRoot(resolvedDir: string, resolvedHome: string): boolean {
  if (!resolvedDir) return true
  if (path.parse(resolvedDir).root === resolvedDir) return true
  if (resolvedDir === resolvedHome) return true
  return false
}

/**
 * Discovers all valid, deduplicated Claude Code config directories:
 * 1. `<homeDir>/.claude`
 * 2. `CLAUDE_CONFIG_DIR` env var (when set)
 * 3. `<orcaDir>/claude-accounts/*` (Orca managed multi-account homes)
 * 4. `<orcaDir>/claude-observed-config-dirs.json` (JSON `string[]` of observed config dirs)
 */
export function discoverClaudeConfigHomes(
  homeDir = os.homedir(),
  orcaDirs: readonly string[] = defaultOrcaAppDataDirs(homeDir),
  envConfigDir = process.env.CLAUDE_CONFIG_DIR
): string[] {
  const resolvedHome = path.resolve(homeDir)
  const realHome = safeRealpath(resolvedHome)
  const scopedToCustomHome = resolvedHome !== path.resolve(os.homedir())
  const allowedRoots = scopedToCustomHome
    ? [resolvedHome, realHome, ...orcaDirs.map((d) => path.resolve(d)), ...orcaDirs.map(safeRealpath)]
    : []
  const rawCandidates: string[] = []

  const pushCandidate = (dir: unknown): void => {
    if (typeof dir !== 'string') return
    const trimmed = dir.trim()
    if (!trimmed || !path.isAbsolute(trimmed)) return
    const resolved = path.resolve(trimmed)
    if (isDisallowedClaudeConfigRoot(resolved, resolvedHome)) return
    rawCandidates.push(resolved)
  }

  // Prefer explicit env var first, then Orca multi-account homes, observed config dirs, and default ~/.claude
  pushCandidate(envConfigDir)

  for (const orcaDir of orcaDirs) {
    const accsDir = path.join(orcaDir, 'claude-accounts')
    try {
      if (fs.existsSync(accsDir)) {
        for (const ent of fs.readdirSync(accsDir, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            pushCandidate(path.join(accsDir, ent.name))
          }
        }
      }
    } catch {
      // Ignore unreadable claude-accounts dir
    }

    const observedPath = path.join(orcaDir, 'claude-observed-config-dirs.json')
    try {
      const obsStat = fs.statSync(observedPath)
      if (obsStat.isFile() && obsStat.size > 0 && obsStat.size <= MAX_OBSERVED_CLAUDE_CONFIG_BYTES) {
        const parsed = JSON.parse(fs.readFileSync(observedPath, 'utf8')) as unknown
        if (Array.isArray(parsed)) {
          const limit = Math.min(parsed.length, MAX_OBSERVED_CLAUDE_CONFIG_ENTRIES)
          for (let i = 0; i < limit; i++) {
            pushCandidate(parsed[i])
          }
        }
      }
    } catch {
      // Ignore unreadable or invalid claude-observed-config-dirs.json
    }
  }

  rawCandidates.push(path.join(homeDir, '.claude'))

  const seenKeys = new Set<string>()
  const uniqueDirs: string[] = []
  for (const candidate of rawCandidates) {
    let realCandidate: string
    try {
      const st = fs.statSync(candidate)
      if (!st.isDirectory()) continue
      realCandidate = safeRealpath(candidate)
    } catch {
      continue
    }
    if (isDisallowedClaudeConfigRoot(realCandidate, realHome)) continue
    if (scopedToCustomHome && !isWithinAllowedRoots(realCandidate, allowedRoots)) continue
    const key = canonicalDirKey(realCandidate)
    if (!key || seenKeys.has(key)) continue
    seenKeys.add(key)
    uniqueDirs.push(realCandidate)
  }
  return uniqueDirs
}

/**
 * Normalizes a conversation/tab title while strictly preserving user-written `#` prefixes
 * (e.g. `# 优化 skills`, `# orca plugins init`, `#QA`, `# Wilson`).
 */
export function cleanConversationTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  return cleaned.length > 0 ? cleaned.slice(0, 120) : null
}

const RAW_UUID_PATTERN =
  /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$|^[0-9a-f]{32}$/i

/**
 * Normalizes an Antigravity subagent `agent_name`, discarding empty strings or raw UUID-like values.
 */
export function cleanAgentName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (!cleaned || RAW_UUID_PATTERN.test(cleaned)) return null
  return cleaned.slice(0, 120)
}

/**
 * Returns true if `raw` is a generic terminal/shell/process placeholder or boilerplate header
 * rather than a meaningful conversation or user-assigned tab title.
 */
export function isGenericTerminalTabLabel(raw: unknown, defaultTitle?: unknown): boolean {
  const s = cleanConversationTitle(raw)
  if (!s) return true
  const def = cleanConversationTitle(defaultTitle)
  if (def && s.toLowerCase() === def.toLowerCase()) return true

  if (/^terminal(?:\s+\d+)?$/i.test(s)) return true
  if (
    /^(agy|antigravity|claude|claude code|claude-agent-teams|codex|openai codex|gemini|gemini cli|zsh|bash|fish|sh|dash|ksh|csh|tcsh|tmux|screen|pwsh|powershell|cmd|cmd\.exe|node|python|python3)$/i.test(
      s
    )
  ) {
    return true
  }
  if (/^(codex|claude|claude code|antigravity|gemini|agent|new)\s+(chat|session|terminal)$/i.test(s)) {
    return true
  }
  if (
    s === '~' ||
    s.startsWith('~/') ||
    s.startsWith('~\\') ||
    s.startsWith('/') ||
    s.startsWith('..') ||
    /^[A-Za-z]:[\\/]/.test(s)
  ) {
    return true
  }
  if (/^continue work from the prior orca\b/i.test(s)) return true
  if (s.includes("Name this chat from the user's first request.") || s.includes('<USER_REQUEST>')) {
    return true
  }
  return false
}

/**
 * Normalizes human-readable CLI setting model names (e.g. `"Gemini 4 Carbon (Medium)"` or
 * `"openai-codex/gpt-6.1-sol"`) into clean canonical display slugs (`"gemini-4-carbon"`, `"gpt-6.1-sol"`).
 */
export function normalizeConfiguredModelSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (!s) return null
  const slashIdx = s.lastIndexOf('/')
  if (slashIdx >= 0) {
    s = s.slice(slashIdx + 1).trim()
  }
  // Strip trailing reasoning/tier parentheses such as " (Medium)", " (High)", " (Thinking)"
  s = s.replace(/\s*\([^)]+\)\s*$/, '').trim()
  if (!s) return null
  if (/\s/.test(s)) {
    s = s.toLowerCase().replace(/\s+/g, '-')
  }
  return s
}

export function normalizeReasoningLevel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase().replace(/[_-]+/g, ' ')
  if (!value) return null
  const aliases: Record<string, string> = {
    xhigh: 'XHigh',
    'extra high': 'XHigh',
    high: 'High',
    medium: 'Medium',
    med: 'Medium',
    low: 'Low',
    minimal: 'Minimal',
    none: 'None',
    adaptive: 'Adaptive',
    max: 'Max'
  }
  return aliases[value] ?? value.replace(/\b\w/g, (ch) => ch.toUpperCase())
}

function readLocalCliConfiguredModels(
  homeDir: string,
  orcaDirs: string[],
  accountHomes: Map<AgentKind, Set<string>>,
  disabled: ReadonlySet<AgentKind> = new Set()
): Partial<Record<AgentKind, string>> {
  const out: Partial<Record<AgentKind, string>> = {}

  // 1) Antigravity CLI (`~/.gemini/antigravity-cli/settings.json`)
  if (!disabled.has('antigravity')) try {
    const agSettingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')
    if (fs.existsSync(agSettingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(agSettingsPath, 'utf8')) as { model?: unknown }
      const m = normalizeConfiguredModelSlug(parsed?.model)
      if (m) out.antigravity = m
    }
  } catch {
    // Ignore
  }

  // 2) Codex CLI (`~/.codex/config.toml` or Orca `codex-runtime-home/home/config.toml`)
  const codexConfigs = [
    ...Array.from(accountHomes.get('codex') ?? [], (home) => path.join(home, 'config.toml')),
    path.join(homeDir, '.codex', 'config.toml'),
    ...orcaDirs.map((d) => path.join(d, 'codex-runtime-home', 'home', 'config.toml'))
  ]
  for (const cfgPath of disabled.has('codex') ? [] : codexConfigs) {
    try {
      if (!fs.existsSync(cfgPath)) continue
      const text = fs.readFileSync(cfgPath, 'utf8')
      const match = text.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m)
      const m = normalizeConfiguredModelSlug(match?.[1])
      if (m) {
        out.codex = m
        break
      }
    } catch {
      // Ignore
    }
  }

  // 3) Claude Code (including Orca claude-accounts/* and claude-observed-config-dirs.json)
  const claudeHomes = disabled.has('claude')
    ? []
    : Array.from(
        new Set([
          ...(accountHomes.get('claude') ?? []),
          ...discoverClaudeConfigHomes(homeDir, orcaDirs),
          path.join(homeDir, '.claude')
        ])
      )
  for (const claudeHome of claudeHomes) {
    try {
      const claudeSettingsPath = path.join(claudeHome, 'settings.json')
      if (!fs.existsSync(claudeSettingsPath)) continue
      const parsed = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')) as { model?: unknown }
      const model = normalizeConfiguredModelSlug(parsed?.model)
      if (model) {
        out.claude = model
        break
      }
    } catch {
      // Try the default settings file.
    }
  }

  // 4) Gemini CLI (`~/.gemini/settings.json`)
  if (!disabled.has('gemini')) try {
    const gemSettingsPath = path.join(homeDir, '.gemini', 'settings.json')
    if (fs.existsSync(gemSettingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(gemSettingsPath, 'utf8')) as {
        model?: string | { name?: unknown }
      }
      const rawModel =
        typeof parsed?.model === 'string'
          ? parsed.model
          : parsed?.model && typeof parsed.model === 'object'
            ? parsed.model.name
            : null
      const m = normalizeConfiguredModelSlug(rawModel)
      if (m) out.gemini = m
    }
  } catch {
    // Ignore
  }

  return out
}

function parseJournalTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw)
    if (Number.isFinite(num) && num > 0) {
      return num > 1e12 ? num : num * 1000
    }
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0
}

function decodeFileUriOrPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null
  let decoded = s
  if (s.startsWith('file://')) {
    try {
      decoded = fileURLToPath(s)
    } catch {
      try {
        decoded = decodeURIComponent(s.replace(/^file:\/\/(?:localhost)?/i, ''))
      } catch {
        decoded = s.replace(/^file:\/\/(?:localhost)?/i, '')
      }
    }
  }
  const cleaned = decoded.trim().replace(/[\\/]+$/, '')
  return cleaned.length > 0 ? cleaned : null
}

function normalizePathForMatch(p: string, cache?: Map<string, string>): string {
  const trimmed = p.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  const cached = cache?.get(trimmed)
  if (cached !== undefined) return cached
  let normalized: string
  try {
    normalized = fs.realpathSync.native(trimmed)
  } catch {
    normalized = path.resolve(trimmed)
  }
  cache?.set(trimmed, normalized)
  return normalized
}

function pickPreferredWorkspacePath(
  candidates: readonly string[],
  preferredNormPaths: Set<string>,
  normCache?: Map<string, string>
): string | null {
  if (candidates.length === 0) return null
  if (preferredNormPaths.size > 0 && candidates.length > 1) {
    for (const c of candidates) {
      const cNorm = normalizePathForMatch(c, normCache)
      for (const pref of preferredNormPaths) {
        if (cNorm === pref || cNorm.startsWith(pref + path.sep)) {
          return c
        }
      }
    }
  }
  return candidates[0]
}

function decodeWorkspaceUris(
  rawUris: unknown,
  preferredNormPaths: Set<string>,
  normCache?: Map<string, string>
): { primary: string | null; all: string[] } {
  const candidates: string[] = []
  if (Array.isArray(rawUris)) {
    for (const item of rawUris) {
      const dec = decodeFileUriOrPath(item)
      if (dec && !candidates.includes(dec)) candidates.push(dec)
    }
  } else if (typeof rawUris === 'string' && rawUris.trim()) {
    const trimmed = rawUris.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const dec = decodeFileUriOrPath(item)
            if (dec && !candidates.includes(dec)) candidates.push(dec)
          }
        }
      } catch {
        // Fall through to regex extraction
      }
    }
    if (candidates.length === 0) {
      const matches = trimmed.match(/file:\/\/[^\s"',\]]+/g)
      if (matches) {
        for (const m of matches) {
          const dec = decodeFileUriOrPath(m)
          if (dec && !candidates.includes(dec)) candidates.push(dec)
        }
      } else {
        const single = decodeFileUriOrPath(trimmed)
        if (single) candidates.push(single)
      }
    }
  }

  return {
    primary: pickPreferredWorkspacePath(candidates, preferredNormPaths, normCache),
    all: candidates
  }
}

function collectAntigravityDataDirs(
  homeDir: string,
  orcaDirs: string[]
): string[] {
  const pushSessionSlots = (sessionsRoot: string): void => {
    try {
      if (!fs.existsSync(sessionsRoot)) return
      for (const slot of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (slot.isDirectory()) {
          rawDirs.push(path.join(sessionsRoot, slot.name))
        }
      }
    } catch {
      // Ignore unreadable session slot root
    }
  }

  const rawDirs: string[] = [
    path.join(homeDir, '.gemini', 'antigravity-cli'),
    path.join(homeDir, '.gemini', 'antigravity')
  ]
  // Cross-drive fallback slots (`<antigravity-cli>/sessions/<hash>`) created by Orca >=1.4.296
  pushSessionSlots(path.join(homeDir, '.gemini', 'antigravity-cli', 'sessions'))

  for (const orcaDir of orcaDirs) {
    // Orca >=1.4.296 per-session isolated Antigravity directories (`<orcaDir>/agy-sessions/<hash>`)
    pushSessionSlots(path.join(orcaDir, 'agy-sessions'))
    rawDirs.push(path.join(orcaDir, 'antigravity-chat', 'antigravity-cli'))
    rawDirs.push(path.join(orcaDir, 'antigravity-chat', 'antigravity-acp'))
    pushSessionSlots(path.join(orcaDir, 'antigravity-chat', 'antigravity-cli', 'sessions'))
    const agAccs = path.join(orcaDir, 'antigravity-accounts')
    try {
      if (fs.existsSync(agAccs)) {
        for (const ent of fs.readdirSync(agAccs, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            rawDirs.push(path.join(agAccs, ent.name))
            rawDirs.push(path.join(agAccs, ent.name, 'antigravity-cli'))
            rawDirs.push(path.join(agAccs, ent.name, 'antigravity-acp'))
            pushSessionSlots(path.join(agAccs, ent.name, 'antigravity-cli', 'sessions'))
          }
        }
      }
    } catch {
      // Ignore unreadable account dir
    }
  }
  const seenKeys = new Set<string>()
  const out: string[] = []
  for (const d of rawDirs) {
    const key = canonicalDirKey(d)
    if (!key || seenKeys.has(key)) continue
    seenKeys.add(key)
    try {
      out.push(fs.realpathSync.native(d))
    } catch {
      out.push(d)
    }
  }
  return out
}

interface CachedSummaryDbRow {
  conversationId: string
  parentConversationId: string | null
  title: string | null
  agentName: string | null
  workspacePaths: string[]
  isSubagent: boolean
  updatedAtMs: number
}

interface CachedSummaryDbEntry {
  mtimeMs: number
  size: number
  walMtimeMs: number
  walSize: number
  shmHeaderHex: string
  scopedIdsKey?: string
  updatedAtMs?: number
  rows: CachedSummaryDbRow[]
}

export interface ReadOrcaJournalOptions {
  /** Hot-poll mode: only check root dir mtime + recent/target slots instead of stat'ing all cold DBs. */
  hotOnly?: boolean
  /** Specific slot directories or DB paths that must always be checked (e.g. active live agents). */
  targetSlotDirs?: ReadonlySet<string>
  /** Skip opening uncached overflow DBs beyond cache hard limit unless explicitly targeted. */
  skipOverflowReads?: boolean
  /** Hot slot recency window in ms for `hotOnly` mode (defaults to 6 hours). */
  hotWindowMs?: number
  /** Cutoff timestamp (ms) below which cold DBs may be skipped/pruned when not targeted. */
  cutoffMs?: number
  /** Current epoch ms override (defaults to `Date.now()`). */
  now?: number
  /** When hydrated from disk cache on cold boot, trust cold slots (< hotWindowMs) without stat'ing all 2,400+ DBs synchronously. */
  trustHydratedColdCache?: boolean
  /** When true with `hotOnly` + `targetSlotDirs`, check ONLY the explicitly targeted slot dirs (e.g. 800ms livePoll). */
  onlyTargetSlotDirs?: boolean
}

const DEFAULT_SUMMARY_DB_CACHE_BASE_LIMIT = 256
const DEFAULT_SUMMARY_DB_CACHE_HARD_LIMIT = 8192
const DEFAULT_HOT_SLOT_WINDOW_MS = 6 * 3600_000
const WAL_INDEX_HDR_BYTES = 48
const WAL_INDEX_HDR_DOUBLE_BYTES = WAL_INDEX_HDR_BYTES * 2
const SQLITE_IN_CHUNK_SIZE = 400

let summaryDbCacheBaseLimit = DEFAULT_SUMMARY_DB_CACHE_BASE_LIMIT
let summaryDbCacheHardLimit = DEFAULT_SUMMARY_DB_CACHE_HARD_LIMIT
const antigravitySummaryDbCache = new Map<string, CachedSummaryDbEntry>()
const dirtySummaryDbPaths = new Set<string>()
const deletedSummaryDbPaths = new Set<string>()
const knownDbMtimeByPath = new Map<string, number>()
let summaryDbCacheHits = 0
let summaryDbCacheMisses = 0
let summaryDbRowsReadTotal = 0
let summaryDbCacheVersion = 0

interface AgDirsDiscoveryMemo {
  scopeKey: string
  rootMtimes: Map<string, number>
  allDirs: string[]
  slotDirs: Set<string>
  nonSlotDirs: string[]
  historyDirCandidates: string[]
}

interface JournalHotMemo {
  scopeKey: string
  preferredKey: string
  disabledKey: string
  accountHomesKey: string
  dbCacheVersion: number
  historyStamp: string
  index: JournalIndex
}

let agDirsMemo: AgDirsDiscoveryMemo | null = null
let journalHotMemo: JournalHotMemo | null = null

export function getAntigravitySummaryDbCacheStats(): {
  entries: number
  hits: number
  misses: number
} {
  return {
    entries: antigravitySummaryDbCache.size,
    hits: summaryDbCacheHits,
    misses: summaryDbCacheMisses
  }
}

export function getAntigravitySummaryDbRowsReadTotal(): number {
  return summaryDbRowsReadTotal
}

export function clearAntigravitySummaryDbCache(): void {
  antigravitySummaryDbCache.clear()
  dirtySummaryDbPaths.clear()
  deletedSummaryDbPaths.clear()
  knownDbMtimeByPath.clear()
  summaryDbCacheHits = 0
  summaryDbCacheMisses = 0
  summaryDbRowsReadTotal = 0
  summaryDbCacheVersion++
  agDirsMemo = null
  journalHotMemo = null
}

/**
 * Hydrates in-memory `conversation_summaries.db` cache from the persistent disk cache.
 * Only call with entries persisted after a verified `shmStableAcrossRead === true` read.
 */
export function hydrateAntigravitySummaryDbCache(entries: readonly DiskAgySummaryEntry[]): void {
  const limit = Math.max(summaryDbCacheHardLimit, summaryDbCacheBaseLimit)
  for (const e of entries) {
    if (!e || typeof e.dbPath !== 'string' || !e.dbPath || !Array.isArray(e.rows)) continue
    if (antigravitySummaryDbCache.size >= limit && !antigravitySummaryDbCache.has(e.dbPath)) {
      break
    }
    const effectiveMtimeMs = Math.max(e.mtimeMs, e.walMtimeMs, e.updatedAtMs)
    antigravitySummaryDbCache.set(e.dbPath, {
      mtimeMs: e.mtimeMs,
      size: e.sizeBytes,
      walMtimeMs: e.walMtimeMs,
      walSize: e.walSize,
      shmHeaderHex: e.shmHeaderHex,
      scopedIdsKey: e.scopedIdsKey,
      updatedAtMs: effectiveMtimeMs,
      rows: e.rows
    })
    knownDbMtimeByPath.set(e.dbPath, effectiveMtimeMs)
  }
  summaryDbCacheVersion++
  journalHotMemo = null
}

/**
 * Peeks newly updated (stable) and deleted `conversation_summaries.db` cache entries
 * without clearing dirty tracking, so callers only clear after disk flush succeeds.
 */
export function peekDirtyAntigravitySummaryDbEntries(): {
  upserts: DiskAgySummaryEntry[]
  deletes: string[]
} {
  const upserts: DiskAgySummaryEntry[] = []
  for (const dbPath of dirtySummaryDbPaths) {
    const entry = antigravitySummaryDbCache.get(dbPath)
    if (!entry) continue
    upserts.push({
      dbPath,
      mtimeMs: entry.mtimeMs,
      sizeBytes: entry.size,
      walMtimeMs: entry.walMtimeMs,
      walSize: entry.walSize,
      shmHeaderHex: entry.shmHeaderHex,
      scopedIdsKey: entry.scopedIdsKey,
      updatedAtMs: Math.max(entry.mtimeMs, entry.walMtimeMs, entry.updatedAtMs ?? 0),
      rows: entry.rows
    })
  }
  const deletes = Array.from(deletedSummaryDbPaths)
  return { upserts, deletes }
}

/**
 * Clears previously peeked dirty AGY summary DB entries after a confirmed disk flush.
 * Keeps entries whose in-memory stamp has advanced since the peek snapshot.
 */
export function clearDirtyAntigravitySummaryDbEntries(flushed: {
  upserts: readonly DiskAgySummaryEntry[]
  deletes: readonly string[]
}): void {
  for (const u of flushed.upserts) {
    const cur = antigravitySummaryDbCache.get(u.dbPath)
    if (
      !cur ||
      (cur.mtimeMs === u.mtimeMs &&
        cur.size === u.sizeBytes &&
        cur.walMtimeMs === u.walMtimeMs &&
        cur.walSize === u.walSize &&
        cur.shmHeaderHex === u.shmHeaderHex &&
        cur.scopedIdsKey === u.scopedIdsKey)
    ) {
      dirtySummaryDbPaths.delete(u.dbPath)
    }
  }
  for (const d of flushed.deletes) {
    deletedSummaryDbPaths.delete(d)
  }
}

/**
 * Drains newly updated (stable) and deleted `conversation_summaries.db` cache entries
 * for incremental persistence into `DiskIndexCache`.
 */
export function drainDirtyAntigravitySummaryDbEntries(): {
  upserts: DiskAgySummaryEntry[]
  deletes: string[]
} {
  const delta = peekDirtyAntigravitySummaryDbEntries()
  clearDirtyAntigravitySummaryDbEntries(delta)
  return delta
}

export function setAntigravitySummaryDbCacheLimitsForTests(
  limits: { base?: number; hard?: number } | null
): void {
  if (!limits) {
    summaryDbCacheBaseLimit = DEFAULT_SUMMARY_DB_CACHE_BASE_LIMIT
    summaryDbCacheHardLimit = DEFAULT_SUMMARY_DB_CACHE_HARD_LIMIT
    return
  }
  const base = Math.max(1, Math.floor(limits.base ?? DEFAULT_SUMMARY_DB_CACHE_BASE_LIMIT))
  const hard = Math.max(base, Math.floor(limits.hard ?? DEFAULT_SUMMARY_DB_CACHE_HARD_LIMIT))
  summaryDbCacheBaseLimit = base
  summaryDbCacheHardLimit = hard
}

function statFileStamp(filePath: string): { mtimeMs: number; size: number } | null {
  try {
    const st = fs.statSync(filePath)
    const maybeIsFile = (st as { isFile?: () => boolean }).isFile
    if (typeof maybeIsFile === 'function' && !maybeIsFile.call(st)) return null
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

type ShmHeaderCheck =
  | { status: 'absent'; fingerprint: '' }
  | { status: 'stable'; fingerprint: string }
  | { status: 'unstable' }

/**
 * Reads the first 96 bytes (two 48-byte WalIndexHdr copies) of a SQLite `-shm` file.
 * When both copies match, the 48-byte hex digest captures WAL commit / checkpoint reuse even
 * if `-wal` mtime/size stayed unchanged; when truncated or mismatched, reports `unstable` so
 * callers still return freshly queried rows without caching a torn snapshot.
 */
function readWalIndexShmHeader(shmPath: string): ShmHeaderCheck {
  let fd: number | null = null
  try {
    fd = fs.openSync(shmPath, 'r')
    const buf = Buffer.allocUnsafe(WAL_INDEX_HDR_DOUBLE_BYTES)
    let totalRead = 0
    while (totalRead < WAL_INDEX_HDR_DOUBLE_BYTES) {
      const n = fs.readSync(
        fd,
        buf,
        totalRead,
        WAL_INDEX_HDR_DOUBLE_BYTES - totalRead,
        totalRead
      )
      if (n <= 0) break
      totalRead += n
    }
    if (totalRead < WAL_INDEX_HDR_DOUBLE_BYTES) {
      return { status: 'unstable' }
    }
    const hdr1 = buf.subarray(0, WAL_INDEX_HDR_BYTES).toString('hex')
    const hdr2 = buf.subarray(WAL_INDEX_HDR_BYTES, WAL_INDEX_HDR_DOUBLE_BYTES).toString('hex')
    if (hdr1 !== hdr2) {
      return { status: 'unstable' }
    }
    return { status: 'stable', fingerprint: hdr1 }
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (code === 'ENOENT') {
      return { status: 'absent', fingerprint: '' }
    }
    return { status: 'unstable' }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close error
      }
    }
  }
}

function evictSummaryDbCacheIfNeeded(
  effectiveLimit: number,
  protectedPaths: ReadonlySet<string>
): boolean {
  if (antigravitySummaryDbCache.size < effectiveLimit) return true
  for (const key of Array.from(antigravitySummaryDbCache.keys())) {
    if (antigravitySummaryDbCache.size < effectiveLimit) break
    if (!protectedPaths.has(key)) {
      antigravitySummaryDbCache.delete(key)
    }
  }
  return antigravitySummaryDbCache.size < effectiveLimit
}

function isIsolatedAgySessionSlotDir(agDir: string): boolean {
  const parentName = path.basename(path.dirname(agDir)).toLowerCase()
  return parentName === 'agy-sessions' || parentName === 'sessions'
}

/**
 * Returns the conversation IDs living under `<slotDir>/brain/<convId>` when `agDir` is an
 * isolated per-session slot directory that actually contains a populated `brain/` folder.
 * Returns `null` for shared DB directories or test fixtures without `brain/` subdirs (full-table fallback).
 */
function readIsolatedSlotBrainConvIds(agDir: string): string[] | null {
  if (!isIsolatedAgySessionSlotDir(agDir)) return null
  const brainDir = path.join(agDir, 'brain')
  try {
    const ents = fs.readdirSync(brainDir, { withFileTypes: true })
    const ids: string[] = []
    for (const ent of ents) {
      if (ent.isDirectory() && ent.name && !ent.name.startsWith('.')) {
        ids.push(ent.name)
      }
    }
    if (ids.length === 0) return null
    ids.sort()
    return ids
  } catch {
    return null
  }
}

function queryTableRowsByIdChunks(
  db: SqliteReadOnlyDb,
  sqlPrefix: string,
  ids: readonly string[]
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (let i = 0; i < ids.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQLITE_IN_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db.prepare(`${sqlPrefix} (${placeholders})`).all(...chunk)
    for (const r of rows) out.push(r)
  }
  return out
}

function readSummaryDbRowsCached(
  dbPath: string,
  DatabaseCtor: SqliteDbConstructor,
  options: {
    allowCacheWrite: boolean
    effectiveLimit: number
    protectedPaths: ReadonlySet<string>
    agDir?: string
  }
): { rows: CachedSummaryDbRow[]; unstable: boolean } | null {
  const dbStamp = statFileStamp(dbPath)
  if (!dbStamp) {
    if (antigravitySummaryDbCache.delete(dbPath)) {
      dirtySummaryDbPaths.delete(dbPath)
      deletedSummaryDbPaths.add(dbPath)
      summaryDbCacheVersion++
    }
    knownDbMtimeByPath.delete(dbPath)
    return null
  }
  const walStamp = statFileStamp(`${dbPath}-wal`)
  const walMtimeMs = walStamp?.mtimeMs ?? 0
  const walSize = walStamp?.size ?? 0
  const effectiveMtimeMs = Math.max(dbStamp.mtimeMs, walMtimeMs)
  knownDbMtimeByPath.set(dbPath, effectiveMtimeMs)
  const shmPath = `${dbPath}-shm`
  const shmBefore = readWalIndexShmHeader(shmPath)
  const scopedIds = options.agDir ? readIsolatedSlotBrainConvIds(options.agDir) : null
  const scopedIdsKey = scopedIds ? scopedIds.join(',') : ''

  const cached = antigravitySummaryDbCache.get(dbPath)
  const scopedIdsMatch =
    cached !== undefined &&
    (cached.scopedIdsKey !== undefined ? cached.scopedIdsKey === scopedIdsKey : scopedIdsKey === '')
  if (
    shmBefore.status !== 'unstable' &&
    cached &&
    scopedIdsMatch &&
    cached.mtimeMs === dbStamp.mtimeMs &&
    cached.size === dbStamp.size &&
    cached.walMtimeMs === walMtimeMs &&
    cached.walSize === walSize &&
    cached.shmHeaderHex === shmBefore.fingerprint
  ) {
    summaryDbCacheHits++
    // Refresh LRU position
    antigravitySummaryDbCache.delete(dbPath)
    antigravitySummaryDbCache.set(dbPath, cached)
    return { rows: cached.rows, unstable: false }
  }

  summaryDbCacheMisses++

  let db: SqliteReadOnlyDb | null = null
  try {
    db = new DatabaseCtor(dbPath, { readOnly: true, timeout: 300 })

    const parentByChildId = new Map<string, string>()
    try {
      let pRows: Array<Record<string, unknown>>
      if (scopedIds && scopedIds.length > 0) {
        const pCols = db.prepare('PRAGMA table_info(conversation_parents)').all()
        const pColNames = new Set(
          pCols
            .map((c) => (typeof c.name === 'string' ? c.name : ''))
            .filter((n) => n.length > 0)
        )
        const childCol = pColNames.has('conversation_id')
          ? 'conversation_id'
          : pColNames.has('child_conversation_id')
            ? 'child_conversation_id'
            : pColNames.has('child_id')
              ? 'child_id'
              : null
        pRows = childCol
          ? queryTableRowsByIdChunks(
              db,
              `SELECT * FROM conversation_parents WHERE ${childCol} IN`,
              scopedIds
            )
          : db.prepare('SELECT * FROM conversation_parents').all()
      } else {
        pRows = db.prepare('SELECT * FROM conversation_parents').all()
      }
      for (const pr of pRows) {
        const childId = pr.conversation_id ?? pr.child_conversation_id ?? pr.child_id
        const parentId = pr.parent_conversation_id ?? pr.parent_id
        if (
          typeof childId === 'string' &&
          childId.trim() &&
          typeof parentId === 'string' &&
          parentId.trim()
        ) {
          parentByChildId.set(childId.trim(), parentId.trim())
        }
      }
    } catch {
      // Optional table
    }

    const colRows = db.prepare('PRAGMA table_info(conversation_summaries)').all()
    const availableCols = new Set(
      colRows
        .map((c) => (typeof c.name === 'string' ? c.name : ''))
        .filter((n) => n.length > 0)
    )
    if (!availableCols.has('conversation_id')) return null

    const wantedCols = [
      'conversation_id',
      'title',
      'agent_name',
      'workspace_uris',
      'last_modified_time',
      'updated_at',
      'parent_conversation_id',
      'nesting_depth'
    ].filter((c) => availableCols.has(c))

    const sRows =
      scopedIds && scopedIds.length > 0
        ? queryTableRowsByIdChunks(
            db,
            `SELECT ${wantedCols.join(', ')} FROM conversation_summaries WHERE conversation_id IN`,
            scopedIds
          )
        : db.prepare(`SELECT ${wantedCols.join(', ')} FROM conversation_summaries`).all()

    summaryDbRowsReadTotal += sRows.length

    const emptyPref = new Set<string>()
    const rows: CachedSummaryDbRow[] = []
    for (const r of sRows) {
      const convId = typeof r.conversation_id === 'string' ? r.conversation_id.trim() : ''
      if (!convId) continue

      const cleanTitle = cleanConversationTitle(r.title)
      const cleanedAgentName = cleanAgentName(r.agent_name)
      const decoded = decodeWorkspaceUris(r.workspace_uris, emptyPref)
      const rowUpdatedMs = parseJournalTimestampMs(r.last_modified_time ?? r.updated_at)
      const parentCol =
        typeof r.parent_conversation_id === 'string' ? r.parent_conversation_id.trim() : ''
      const parentConversationId = parentCol || parentByChildId.get(convId) || null
      const depthNum = Number(r.nesting_depth) || 0
      const rowIsSubagent = Boolean(parentConversationId || depthNum > 0)

      rows.push({
        conversationId: convId,
        parentConversationId,
        title: cleanTitle,
        agentName: cleanedAgentName,
        workspacePaths: decoded.all,
        isSubagent: rowIsSubagent,
        updatedAtMs: rowUpdatedMs
      })
    }

    const shmAfter = shmBefore.status === 'unstable' ? null : readWalIndexShmHeader(shmPath)
    const shmStableAcrossRead =
      shmBefore.status !== 'unstable' &&
      shmAfter !== null &&
      shmAfter.status === shmBefore.status &&
      shmAfter.fingerprint === shmBefore.fingerprint

    if (options.allowCacheWrite && shmStableAcrossRead) {
      const entry: CachedSummaryDbEntry = {
        mtimeMs: dbStamp.mtimeMs,
        size: dbStamp.size,
        walMtimeMs,
        walSize,
        shmHeaderHex: shmBefore.fingerprint,
        scopedIdsKey,
        updatedAtMs: effectiveMtimeMs,
        rows
      }
      const alreadyCached = antigravitySummaryDbCache.has(dbPath)
      if (alreadyCached) {
        antigravitySummaryDbCache.delete(dbPath)
        antigravitySummaryDbCache.set(dbPath, entry)
        dirtySummaryDbPaths.add(dbPath)
        deletedSummaryDbPaths.delete(dbPath)
        summaryDbCacheVersion++
      } else if (evictSummaryDbCacheIfNeeded(options.effectiveLimit, options.protectedPaths)) {
        antigravitySummaryDbCache.set(dbPath, entry)
        dirtySummaryDbPaths.add(dbPath)
        deletedSummaryDbPaths.delete(dbPath)
        summaryDbCacheVersion++
      }
    } else if (!shmStableAcrossRead) {
      // Never poison disk cache with unstable/torn WAL reads
      dirtySummaryDbPaths.delete(dbPath)
    }
    return { rows, unstable: !shmStableAcrossRead }
  } catch {
    // Ignore locked/uninitialized conversation_summaries.db (keep stale cache if any)
    return cached ? { rows: cached.rows, unstable: shmBefore.status === 'unstable' } : null
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error
    }
  }
}

function pruneDeletedSummaryDbCache(activeDbPaths: ReadonlySet<string>): void {
  for (const cachedPath of Array.from(antigravitySummaryDbCache.keys())) {
    if (activeDbPaths.has(cachedPath)) continue
    if (!fs.existsSync(cachedPath)) {
      antigravitySummaryDbCache.delete(cachedPath)
      dirtySummaryDbPaths.delete(cachedPath)
      deletedSummaryDbPaths.add(cachedPath)
      knownDbMtimeByPath.delete(cachedPath)
      summaryDbCacheVersion++
    }
  }
}

function mergeSummaryRowsIntoMap(
  rows: readonly CachedSummaryDbRow[],
  summaries: Map<string, AntigravityConversationSummaryMeta>,
  preferredNormPaths: Set<string>,
  normCache?: Map<string, string>
): void {
  for (const r of rows) {
    const primary = pickPreferredWorkspacePath(r.workspacePaths, preferredNormPaths, normCache)
    const existing = summaries.get(r.conversationId)
    if (!existing) {
      summaries.set(r.conversationId, {
        conversationId: r.conversationId,
        parentConversationId: r.parentConversationId,
        title: r.title,
        agentName: r.agentName,
        workspacePath: primary,
        workspacePaths: [...r.workspacePaths],
        isSubagent: r.isSubagent,
        updatedAtMs: r.updatedAtMs
      })
    } else {
      const isStrictlyNewer = r.updatedAtMs > existing.updatedAtMs
      const mergedPaths = Array.from(
        new Set(
          isStrictlyNewer
            ? [...r.workspacePaths, ...existing.workspacePaths]
            : [...existing.workspacePaths, ...r.workspacePaths]
        )
      )
      const mergedPrimary = pickPreferredWorkspacePath(mergedPaths, preferredNormPaths, normCache)
      summaries.set(r.conversationId, {
        conversationId: r.conversationId,
        parentConversationId: isStrictlyNewer
          ? r.parentConversationId || existing.parentConversationId
          : existing.parentConversationId || r.parentConversationId,
        title: isStrictlyNewer ? r.title || existing.title : existing.title || r.title,
        agentName: isStrictlyNewer
          ? r.agentName || existing.agentName
          : existing.agentName || r.agentName,
        workspacePath: mergedPrimary,
        workspacePaths: mergedPaths,
        isSubagent: Boolean(existing.isSubagent || r.isSubagent),
        updatedAtMs: Math.max(existing.updatedAtMs, r.updatedAtMs)
      })
    }
  }
}

function getSlotRootDirs(homeDir: string, orcaDirs: readonly string[]): string[] {
  const roots: string[] = [path.join(homeDir, '.gemini', 'antigravity-cli', 'sessions')]
  for (const orcaDir of orcaDirs) {
    roots.push(path.join(orcaDir, 'agy-sessions'))
    roots.push(path.join(orcaDir, 'antigravity-chat', 'antigravity-cli', 'sessions'))
    const agAccs = path.join(orcaDir, 'antigravity-accounts')
    roots.push(agAccs)
    try {
      if (fs.existsSync(agAccs)) {
        for (const ent of fs.readdirSync(agAccs, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            roots.push(path.join(agAccs, ent.name, 'antigravity-cli', 'sessions'))
          }
        }
      }
    } catch {
      // Ignore unreadable antigravity-accounts directory
    }
  }
  return roots
}

function getDirMtimeMs(dirPath: string): number {
  try {
    return fs.statSync(dirPath).mtimeMs
  } catch {
    return 0
  }
}

function collectAntigravityDataDirsCached(
  homeDir: string,
  orcaDirs: string[],
  hotOnly: boolean
): { memo: AgDirsDiscoveryMemo; newlyDiscoveredDirs: string[] } {
  const scopeKey = `${homeDir}\0${orcaDirs.join('\0')}`
  const slotRoots = getSlotRootDirs(homeDir, orcaDirs)

  if (hotOnly && agDirsMemo && agDirsMemo.scopeKey === scopeKey) {
    let rootChanged = false
    for (const root of slotRoots) {
      const mtime = getDirMtimeMs(root)
      if ((agDirsMemo.rootMtimes.get(root) ?? 0) !== mtime) {
        rootChanged = true
        break
      }
    }
    if (!rootChanged) {
      return { memo: agDirsMemo, newlyDiscoveredDirs: [] }
    }
    // Only re-read slot roots whose mtime changed to discover newly added slots
    const prevSet = new Set(agDirsMemo.allDirs)
    const freshDirs = collectAntigravityDataDirs(homeDir, orcaDirs)
    const newlyDiscoveredDirs = freshDirs.filter((d) => !prevSet.has(d))
    const rootMtimes = new Map<string, number>()
    for (const root of slotRoots) rootMtimes.set(root, getDirMtimeMs(root))
    const slotDirs = new Set<string>()
    const nonSlotDirs: string[] = []
    const historyDirCandidates: string[] = []
    for (const d of freshDirs) {
      if (isIsolatedAgySessionSlotDir(d)) {
        slotDirs.add(d)
      } else {
        nonSlotDirs.push(d)
        historyDirCandidates.push(d)
      }
    }
    agDirsMemo = {
      scopeKey,
      rootMtimes,
      allDirs: freshDirs,
      slotDirs,
      nonSlotDirs,
      historyDirCandidates
    }
    return { memo: agDirsMemo, newlyDiscoveredDirs }
  }

  const allDirs = collectAntigravityDataDirs(homeDir, orcaDirs)
  const rootMtimes = new Map<string, number>()
  for (const root of slotRoots) rootMtimes.set(root, getDirMtimeMs(root))
  const slotDirs = new Set<string>()
  const nonSlotDirs: string[] = []
  const historyDirCandidates: string[] = []
  for (const d of allDirs) {
    if (isIsolatedAgySessionSlotDir(d)) {
      slotDirs.add(d)
    } else {
      nonSlotDirs.push(d)
      historyDirCandidates.push(d)
    }
  }
  agDirsMemo = {
    scopeKey,
    rootMtimes,
    allDirs,
    slotDirs,
    nonSlotDirs,
    historyDirCandidates
  }
  return { memo: agDirsMemo, newlyDiscoveredDirs: [] }
}

function readHistoryJsonlStamp(dirs: readonly string[]): string {
  const parts: string[] = []
  for (const dir of dirs) {
    const histPath = path.join(dir, 'history.jsonl')
    const st = statFileStamp(histPath)
    if (st) parts.push(`${histPath}:${st.mtimeMs}:${st.size}`)
  }
  return parts.join('|')
}

function readAntigravityMetadata(
  agDirs: string[],
  DatabaseCtor: SqliteDbConstructor | null,
  preferredNormPaths: Set<string>,
  normCache?: Map<string, string>,
  options?: {
    hotOnly?: boolean
    hotDirsToCheck?: ReadonlySet<string>
    preReadHotRows?: ReadonlyMap<string, CachedSummaryDbRow[]>
    skipOverflowReads?: boolean
    targetSlotDirs?: ReadonlySet<string>
    cutoffMs?: number
    historyDirs?: readonly string[]
  }
): {
  summaries: Map<string, AntigravityConversationSummaryMeta>
  historyByConvId: Map<string, string>
  historyEntries: AntigravityHistoryEntry[]
} {
  const summaries = new Map<string, AntigravityConversationSummaryMeta>()
  const historyByConvId = new Map<string, string>()
  const historyEntries: AntigravityHistoryEntry[] = []

  if (DatabaseCtor) {
    if (options?.hotOnly && options.hotDirsToCheck) {
      // Hot tier: ONLY stat/read the small set of hot/target/non-slot DBs, and reuse cached rows for all cold slots in this scope (0 syscalls)
      const activeScopeDbPaths = new Set<string>(
        agDirs.map((d) => path.join(d, 'conversation_summaries.db'))
      )
      const effectiveLimit = Math.min(
        summaryDbCacheHardLimit,
        Math.max(summaryDbCacheBaseLimit, agDirs.length)
      )
      const protectedPaths = new Set<string>()
      for (const d of options.hotDirsToCheck) {
        protectedPaths.add(path.join(d, 'conversation_summaries.db'))
      }
      const checkedDbPaths = new Set<string>()
      for (const agDir of options.hotDirsToCheck) {
        const dbPath = path.join(agDir, 'conversation_summaries.db')
        checkedDbPaths.add(dbPath)
        const preRead = options.preReadHotRows?.get(dbPath)
        if (preRead) {
          mergeSummaryRowsIntoMap(preRead, summaries, preferredNormPaths, normCache)
          continue
        }
        const readRes = readSummaryDbRowsCached(dbPath, DatabaseCtor, {
          allowCacheWrite: true,
          effectiveLimit,
          protectedPaths,
          agDir
        })
        if (readRes) mergeSummaryRowsIntoMap(readRes.rows, summaries, preferredNormPaths, normCache)
      }
      // Merge cached rows from untouched cold slots directly from memory without touching disk
      for (const [dbPath, entry] of antigravitySummaryDbCache.entries()) {
        if (checkedDbPaths.has(dbPath) || !activeScopeDbPaths.has(dbPath)) continue
        const effectiveMtimeMs = Math.max(entry.mtimeMs, entry.walMtimeMs, entry.updatedAtMs ?? 0)
        if (options.cutoffMs && effectiveMtimeMs < options.cutoffMs) continue
        mergeSummaryRowsIntoMap(entry.rows, summaries, preferredNormPaths, normCache)
      }
    } else {
      const activeDbs: Array<{
        agDir: string
        dbPath: string
        effectiveMtimeMs: number
        isNonSlot: boolean
      }> = []
      const activeDbPaths = new Set<string>()
      for (const agDir of agDirs) {
        const dbPath = path.join(agDir, 'conversation_summaries.db')
        const stamp = statFileStamp(dbPath)
        if (!stamp) continue
        const walStamp = statFileStamp(`${dbPath}-wal`)
        const effectiveMtimeMs = Math.max(stamp.mtimeMs, walStamp?.mtimeMs ?? 0)
        knownDbMtimeByPath.set(dbPath, effectiveMtimeMs)
        const isNonSlot = !isIsolatedAgySessionSlotDir(agDir)
        if (
          options?.cutoffMs &&
          effectiveMtimeMs < options.cutoffMs &&
          !isNonSlot &&
          !options.targetSlotDirs?.has(agDir) &&
          !options.targetSlotDirs?.has(dbPath)
        ) {
          continue
        }
        activeDbs.push({ agDir, dbPath, effectiveMtimeMs, isNonSlot })
        activeDbPaths.add(dbPath)
      }

      // Prune deleted slots BEFORE reading so removed entries cannot evict surviving slots.
      pruneDeletedSummaryDbCache(activeDbPaths)

      const effectiveLimit = Math.min(
        summaryDbCacheHardLimit,
        Math.max(summaryDbCacheBaseLimit, activeDbPaths.size)
      )
      const cacheableActivePaths: ReadonlySet<string> =
        activeDbs.length <= effectiveLimit
          ? activeDbPaths
          : new Set(
              [...activeDbs]
                .sort((a, b) => {
                  if (a.isNonSlot !== b.isNonSlot) return a.isNonSlot ? -1 : 1
                  return b.effectiveMtimeMs - a.effectiveMtimeMs
                })
                .slice(0, effectiveLimit)
                .map((entry) => entry.dbPath)
            )

      for (const { agDir, dbPath } of activeDbs) {
        const isCacheable = cacheableActivePaths.has(dbPath)
        const isTargeted = Boolean(
          options?.targetSlotDirs?.has(agDir) || options?.targetSlotDirs?.has(dbPath)
        )
        if (!isCacheable && options?.skipOverflowReads && !isTargeted) {
          const cached = antigravitySummaryDbCache.get(dbPath)
          if (cached) mergeSummaryRowsIntoMap(cached.rows, summaries, preferredNormPaths, normCache)
          continue
        }
        const readRes = readSummaryDbRowsCached(dbPath, DatabaseCtor, {
          allowCacheWrite: isCacheable,
          effectiveLimit,
          protectedPaths: cacheableActivePaths,
          agDir
        })
        if (readRes) mergeSummaryRowsIntoMap(readRes.rows, summaries, preferredNormPaths, normCache)
      }
    }
  }

  // Read trailing 64 KiB of history.jsonl for zero-latency turn-1 workspace resolution
  const HISTORY_TAIL_BYTES = 64 * 1024
  const histCandidates = options?.historyDirs ?? agDirs
  for (const agDir of histCandidates) {
    const histPath = path.join(agDir, 'history.jsonl')
    if (!fs.existsSync(histPath)) continue
    let fd: number | null = null
    try {
      const stat = fs.statSync(histPath)
      if (stat.size <= 0) continue
      const startOffset = Math.max(0, stat.size - HISTORY_TAIL_BYTES)
      const toRead = stat.size - startOffset
      const buf = Buffer.allocUnsafe(toRead)
      fd = fs.openSync(histPath, 'r')
      const bytesRead = fs.readSync(fd, buf, 0, toRead, startOffset)
      if (bytesRead <= 0) continue

      let sliceStart = 0
      if (startOffset > 0) {
        const firstNl = buf.subarray(0, bytesRead).indexOf(0x0a)
        if (firstNl < 0) continue
        sliceStart = firstNl + 1
      }
      const text = buf.subarray(sliceStart, bytesRead).toString('utf8')
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim()
        if (!line) continue
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        const wsPath = decodeFileUriOrPath(obj.workspace ?? obj.cwd ?? obj.project)
        if (!wsPath) continue

        const rawConvId = obj.conversationId ?? obj.conversation_id ?? obj.sessionId
        const convId =
          typeof rawConvId === 'string' && rawConvId.trim() ? rawConvId.trim() : null
        if (convId) {
          historyByConvId.set(convId, wsPath)
        }
        const tsMs = parseJournalTimestampMs(
          obj.timestamp ?? obj.createdAt ?? obj.created_at ?? obj.time
        )
        const rawDisplay =
          typeof obj.display === 'string'
            ? obj.display
            : typeof obj.prompt === 'string'
              ? obj.prompt
              : null
        const displayPreview = rawDisplay
          ? cleanConversationTitle(rawDisplay.replace(/<[^>]+>/g, ' '))
          : null
        if (tsMs > 0) {
          historyEntries.push({
            timestampMs: tsMs,
            workspacePath: wsPath,
            conversationId: convId,
            displayPreview
          })
        }
      }
    } catch {
      // Ignore unreadable history.jsonl
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {
          // Ignore
        }
      }
    }
  }

  historyEntries.sort((a, b) => b.timestampMs - a.timestampMs)
  if (historyEntries.length > 200) {
    historyEntries.length = 200
  }

  return { summaries, historyByConvId, historyEntries }
}

/** Reads agent-owned settings, summaries, and transcript metadata. */
export function readOrcaJournalIndex(
  orcaDirs = defaultOrcaAppDataDirs(),
  homeDir = os.homedir(),
  extraKnownPaths?: Iterable<string>,
  disabledAgents: ReadonlySet<AgentKind> = new Set(),
  options?: ReadOrcaJournalOptions
): JournalIndex {
  const accountHomes = new Map<AgentKind, Set<string>>()
  if (!disabledAgents.has('claude')) {
    const discoveredClaudeHomes = discoverClaudeConfigHomes(
      homeDir,
      orcaDirs,
      process.env.CLAUDE_CONFIG_DIR
    )
    if (discoveredClaudeHomes.length > 0) {
      accountHomes.set('claude', new Set(discoveredClaudeHomes))
    }
  }
  const codexEnvHome = process.env.CODEX_HOME?.trim()
  if (codexEnvHome && path.isAbsolute(codexEnvHome) && !disabledAgents.has('codex')) {
    const resolvedHome = path.resolve(homeDir)
    const scopedToCustomHome = resolvedHome !== path.resolve(os.homedir())
    const realCodexHome = safeRealpath(codexEnvHome)
    if (
      !scopedToCustomHome ||
      isWithinAllowedRoots(realCodexHome, [resolvedHome, safeRealpath(resolvedHome)])
    ) {
      accountHomes.set('codex', new Set([realCodexHome]))
    }
  }

  const normCache = new Map<string, string>()
  const preferredNormPaths = new Set<string>()
  for (const kp of extraKnownPaths ?? []) {
    if (kp) preferredNormPaths.add(normalizePathForMatch(kp, normCache))
  }
  preferredNormPaths.delete('')

  const now = options?.now ?? Date.now()
  const scopeKey = `${homeDir}\0${orcaDirs.join('\0')}`
  const preferredKey = Array.from(preferredNormPaths).sort().join('\0')
  const disabledKey = Array.from(disabledAgents).sort().join(',')
  const accountHomesKey = Array.from(accountHomes.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, set]) => `${k}=${Array.from(set).sort().join(',')}`)
    .join('|')

  if (disabledAgents.has('antigravity')) {
    return {
      byNativeId: new Map(),
      accountHomes,
      antigravitySummaries: new Map(),
      antigravityHistoryByConversationId: new Map(),
      antigravityHistoryEntries: [],
      cliConfiguredModels: readLocalCliConfiguredModels(homeDir, orcaDirs, accountHomes, disabledAgents)
    }
  }

  const canRunHotOnly = Boolean(
    options?.hotOnly &&
      agDirsMemo &&
      agDirsMemo.scopeKey === scopeKey &&
      journalHotMemo &&
      journalHotMemo.scopeKey === scopeKey &&
      journalHotMemo.preferredKey === preferredKey &&
      journalHotMemo.disabledKey === disabledKey &&
      journalHotMemo.accountHomesKey === accountHomesKey
  )

  // In `onlyTargetSlotDirs` mode (800ms livePoll), do NOT advance `agDirsMemo.rootMtimes`
  // or consume `newlyDiscoveredDirs`, so newly created AGY slots remain visible to the next 2s poll.
  const { memo: dirsMemo, newlyDiscoveredDirs } =
    canRunHotOnly && options?.onlyTargetSlotDirs && agDirsMemo
      ? { memo: agDirsMemo, newlyDiscoveredDirs: [] as string[] }
      : collectAntigravityDataDirsCached(homeDir, orcaDirs, canRunHotOnly)

  if (canRunHotOnly && journalHotMemo) {
    const hotDirsToCheck = new Set<string>()
    if (options?.onlyTargetSlotDirs) {
      if (options.targetSlotDirs) {
        for (const td of options.targetSlotDirs) {
          const normalizedDir = td.endsWith('conversation_summaries.db') ? path.dirname(td) : td
          if (dirsMemo.slotDirs.has(normalizedDir) || fs.existsSync(normalizedDir)) {
            hotDirsToCheck.add(normalizedDir)
          }
        }
      }
    } else {
      const hotWindowMs = options?.hotWindowMs ?? DEFAULT_HOT_SLOT_WINDOW_MS
      const hotCutoff = now - hotWindowMs
      for (const d of dirsMemo.nonSlotDirs) hotDirsToCheck.add(d)
      for (const d of newlyDiscoveredDirs) hotDirsToCheck.add(d)
      if (options?.targetSlotDirs) {
        for (const td of options.targetSlotDirs) {
          const normalizedDir = td.endsWith('conversation_summaries.db') ? path.dirname(td) : td
          if (dirsMemo.slotDirs.has(normalizedDir) || fs.existsSync(normalizedDir)) {
            hotDirsToCheck.add(normalizedDir)
          }
        }
      }
      for (const slotDir of dirsMemo.slotDirs) {
        const dbPath = path.join(slotDir, 'conversation_summaries.db')
        const knownMtime = knownDbMtimeByPath.get(dbPath)
        if (knownMtime !== undefined && knownMtime >= hotCutoff) {
          hotDirsToCheck.add(slotDir)
        }
      }
    }

    const versionBefore = summaryDbCacheVersion
    const DatabaseCtor = loadSqliteConstructor()
    const preReadHotRows = new Map<string, CachedSummaryDbRow[]>()
    let hadUnstableRead = false
    if (DatabaseCtor) {
      const effectiveLimit = Math.min(
        summaryDbCacheHardLimit,
        Math.max(summaryDbCacheBaseLimit, dirsMemo.allDirs.length)
      )
      const protectedPaths = new Set<string>()
      for (const d of hotDirsToCheck) protectedPaths.add(path.join(d, 'conversation_summaries.db'))
      for (const agDir of hotDirsToCheck) {
        const dbPath = path.join(agDir, 'conversation_summaries.db')
        const readRes = readSummaryDbRowsCached(dbPath, DatabaseCtor, {
          allowCacheWrite: true,
          effectiveLimit,
          protectedPaths,
          agDir
        })
        if (readRes) {
          preReadHotRows.set(dbPath, readRes.rows)
          if (readRes.unstable) hadUnstableRead = true
        }
      }
    }

    const historyStamp = readHistoryJsonlStamp(dirsMemo.historyDirCandidates)
    if (
      !hadUnstableRead &&
      versionBefore === summaryDbCacheVersion &&
      newlyDiscoveredDirs.length === 0 &&
      historyStamp === journalHotMemo.historyStamp
    ) {
      // Zero DBs changed, zero unstable WAL reads, and zero history.jsonl changed: return memoized JournalIndex in <0.5ms!
      return journalHotMemo.index
    }

    // At least one hot DB changed, was read under unstable -shm, or history.jsonl changed:
    // rebuild summaries from memory cache + already-read fresh hot rows (zero duplicate SQLite reads).
    const agMeta = readAntigravityMetadata(
      dirsMemo.allDirs,
      DatabaseCtor,
      preferredNormPaths,
      normCache,
      {
        hotOnly: true,
        hotDirsToCheck,
        preReadHotRows,
        cutoffMs: options?.cutoffMs,
        historyDirs: dirsMemo.historyDirCandidates
      }
    )
    const freshIndex: JournalIndex = {
      byNativeId: new Map(),
      accountHomes,
      antigravitySummaries: agMeta.summaries,
      antigravityHistoryByConversationId: agMeta.historyByConvId,
      antigravityHistoryEntries: agMeta.historyEntries,
      cliConfiguredModels: readLocalCliConfiguredModels(homeDir, orcaDirs, accountHomes, disabledAgents)
    }
    if (!hadUnstableRead) {
      journalHotMemo = {
        scopeKey,
        preferredKey,
        disabledKey,
        accountHomesKey,
        dbCacheVersion: summaryDbCacheVersion,
        historyStamp,
        index: freshIndex
      }
    }
    return freshIndex
  }

  // Fast cold-start path when disk cache hydrated `antigravitySummaryDbCache`:
  // only stat/read non-slot dirs, uncached new slots, recent slots (< hotWindowMs), and targeted slots!
  if (options?.trustHydratedColdCache && antigravitySummaryDbCache.size > 0) {
    const hotWindowMs = options.hotWindowMs ?? DEFAULT_HOT_SLOT_WINDOW_MS
    const hotCutoff = now - hotWindowMs
    const hotDirsToCheck = new Set<string>(dirsMemo.nonSlotDirs)
    if (options.targetSlotDirs) {
      for (const td of options.targetSlotDirs) {
        hotDirsToCheck.add(td.endsWith('conversation_summaries.db') ? path.dirname(td) : td)
      }
    }
    for (const slotDir of dirsMemo.slotDirs) {
      const dbPath = path.join(slotDir, 'conversation_summaries.db')
      const cached = antigravitySummaryDbCache.get(dbPath)
      const cachedEffectiveMtime = cached
        ? Math.max(cached.mtimeMs, cached.walMtimeMs, cached.updatedAtMs ?? 0)
        : 0
      if (!cached || cachedEffectiveMtime >= hotCutoff) {
        hotDirsToCheck.add(slotDir)
      }
    }
    const agMeta = readAntigravityMetadata(
      dirsMemo.allDirs,
      loadSqliteConstructor(),
      preferredNormPaths,
      normCache,
      {
        hotOnly: true,
        hotDirsToCheck,
        cutoffMs: options.cutoffMs,
        historyDirs: dirsMemo.historyDirCandidates
      }
    )
    const fastIndex: JournalIndex = {
      byNativeId: new Map(),
      accountHomes,
      antigravitySummaries: agMeta.summaries,
      antigravityHistoryByConversationId: agMeta.historyByConvId,
      antigravityHistoryEntries: agMeta.historyEntries,
      cliConfiguredModels: readLocalCliConfiguredModels(homeDir, orcaDirs, accountHomes, disabledAgents)
    }
    journalHotMemo = {
      scopeKey,
      preferredKey,
      disabledKey,
      accountHomesKey,
      dbCacheVersion: summaryDbCacheVersion,
      historyStamp: readHistoryJsonlStamp(dirsMemo.historyDirCandidates),
      index: fastIndex
    }
    return fastIndex
  }

  const agMeta = readAntigravityMetadata(
    dirsMemo.allDirs,
    loadSqliteConstructor(),
    preferredNormPaths,
    normCache,
    {
      skipOverflowReads: options?.skipOverflowReads,
      targetSlotDirs: options?.targetSlotDirs,
      cutoffMs: options?.cutoffMs,
      historyDirs: dirsMemo.historyDirCandidates.length > 0 ? dirsMemo.historyDirCandidates : dirsMemo.allDirs
    }
  )
  const fullIndex: JournalIndex = {
    byNativeId: new Map(),
    accountHomes,
    antigravitySummaries: agMeta.summaries,
    antigravityHistoryByConversationId: agMeta.historyByConvId,
    antigravityHistoryEntries: agMeta.historyEntries,
    cliConfiguredModels: readLocalCliConfiguredModels(homeDir, orcaDirs, accountHomes, disabledAgents)
  }
  journalHotMemo = {
    scopeKey,
    preferredKey,
    disabledKey,
    accountHomesKey,
    dbCacheVersion: summaryDbCacheVersion,
    historyStamp: readHistoryJsonlStamp(dirsMemo.historyDirCandidates),
    index: fullIndex
  }
  return fullIndex
}
