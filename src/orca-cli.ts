import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { posix, win32 } from 'node:path'
import { cleanConversationTitle, isGenericTerminalTabLabel } from './journal'

const MAC_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca'
const MAX_ANCESTOR_LEVELS = 4
const LINUX_FORBIDDEN_BINS = new Set(['/usr/bin/orca', '/bin/orca', '/sbin/orca', '/usr/sbin/orca'])
const LINUX_FORBIDDEN_ANCESTORS = new Set(['/', '/usr'])

export interface RunOrcaJsonDeps {
  platform?: NodeJS.Platform
  execPath?: string
  env?: NodeJS.ProcessEnv
  resourcesPath?: string
  existsSync?: (filePath: string) => boolean
  execFileJson?: (
    bin: string,
    args: readonly string[],
    signal: AbortSignal,
    timeoutMs: number
  ) => Promise<unknown>
}

function getEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  caseInsensitive: boolean
): string | undefined {
  const direct = env[name]?.trim()
  if (direct) return direct
  if (!caseInsensitive) return undefined
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value.trim()
  }
  return undefined
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function buildOrcaCliEnv(): Record<string, string | undefined> {
  if (process.platform !== 'win32') return process.env
  const hasUserDataPath = Boolean(process.env.ORCA_USER_DATA_PATH?.trim())
  const hasAppData = Object.entries(process.env).some(
    ([key, value]) => key.toUpperCase() === 'APPDATA' && Boolean(value?.trim())
  )
  if (hasUserDataPath || hasAppData) return process.env
  const home = os.homedir().trim() || process.env.USERPROFILE?.trim() || process.env.HOME?.trim()
  if (!home) return process.env
  return { ...process.env, APPDATA: win32.join(home, 'AppData', 'Roaming') }
}

export function resolveOrcaExecutable(
  override = process.env.ORCA_BIN?.trim() || process.env.ORCA_CLI_COMMAND,
  platform = process.platform,
  execPath = process.execPath
): string {
  if (override?.trim()) {
    return override.trim()
  }
  if (platform === 'win32') {
    const trimmedExecPath = execPath?.trim()
    if (!trimmedExecPath) {
      return 'orca.exe'
    }
    // Orca launches trusted workers via its desktop exe or resources\runtime\bun-aot\orca-runtime.exe.
    const normalized = win32.normalize(trimmedExecPath)
    const dir = win32.dirname(normalized)
    const match = dir.match(/^(.*\\resources)(?:\\runtime(?:\\.*)?$|$)/i)
    if (match) {
      return win32.join(match[1], 'bin', 'orca.exe')
    }
    return win32.join(dir, 'resources', 'bin', 'orca.exe')
  }
  return 'orca'
}

function buildFallbackCandidates(
  primary: string,
  platform: NodeJS.Platform,
  execPath: string,
  env: NodeJS.ProcessEnv,
  resourcesPath?: string
): string[] {
  const isWin = platform === 'win32'
  const normalize = (p: string) => (isWin ? win32.normalize(p) : posix.normalize(p))
  const keyOf = (p: string) => (isWin ? normalize(p).toLowerCase() : normalize(p))

  const seen = new Set<string>()
  const primaryTrimmed = primary.trim()
  if (primaryTrimmed) {
    seen.add(keyOf(primaryTrimmed))
  }

  const candidates: string[] = []
  const addCandidate = (raw: string | undefined) => {
    const trimmed = raw?.trim()
    if (!trimmed) return
    const normalized = normalize(trimmed)
    if (platform === 'linux' && LINUX_FORBIDDEN_BINS.has(normalized)) return
    const key = keyOf(normalized)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(normalized)
  }

  const envCliCmd = getEnvValue(env, 'ORCA_CLI_COMMAND', isWin)
  const trimmedExecPath = execPath?.trim()

  if (isWin) {
    addCandidate(envCliCmd)
    const binDir = getEnvValue(env, 'ORCA_CLI_BIN_DIR', true)
    if (binDir) {
      addCandidate(win32.join(binDir, 'orca.exe'))
    }
    if (resourcesPath?.trim()) {
      addCandidate(win32.join(resourcesPath.trim(), 'bin', 'orca.exe'))
    }
    if (trimmedExecPath) {
      const normalizedExec = win32.normalize(trimmedExecPath)
      if (win32.isAbsolute(normalizedExec)) {
        let dir = win32.dirname(normalizedExec)
        for (let depth = 0; depth <= MAX_ANCESTOR_LEVELS; depth += 1) {
          addCandidate(win32.join(dir, 'bin', 'orca.exe'))
          addCandidate(win32.join(dir, 'resources', 'bin', 'orca.exe'))
          const parent = win32.dirname(dir)
          if (parent === dir) break
          dir = parent
        }
      }
    }
    const localAppData = getEnvValue(env, 'LOCALAPPDATA', true)
    if (localAppData) {
      addCandidate(win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    }
    const programFiles = getEnvValue(env, 'ProgramFiles', true)
    if (programFiles) {
      addCandidate(win32.join(programFiles, 'orca', 'resources', 'bin', 'orca.exe'))
    }
    return candidates
  }

  if (platform === 'darwin') {
    addCandidate(envCliCmd)
    if (trimmedExecPath) {
      const normalizedExec = posix.normalize(trimmedExecPath)
      if (posix.isAbsolute(normalizedExec)) {
        let dir = posix.dirname(normalizedExec)
        while (dir && dir !== '/' && dir !== '.') {
          if (posix.basename(dir) === 'Contents') {
            addCandidate(posix.join(dir, 'Resources', 'bin', 'orca'))
          } else if (dir.endsWith('.app')) {
            addCandidate(posix.join(dir, 'Contents', 'Resources', 'bin', 'orca'))
          }
          const parent = posix.dirname(dir)
          if (parent === dir) break
          dir = parent
        }
      }
    }
    addCandidate(MAC_ORCA_BIN)
    return candidates
  }

  if (platform === 'linux') {
    addCandidate(envCliCmd)
    if (trimmedExecPath) {
      const normalizedExec = posix.normalize(trimmedExecPath)
      if (posix.isAbsolute(normalizedExec)) {
        let dir = posix.dirname(normalizedExec)
        for (let depth = 0; depth <= MAX_ANCESTOR_LEVELS; depth += 1) {
          if (!dir || dir === '.' || LINUX_FORBIDDEN_ANCESTORS.has(dir)) break
          addCandidate(posix.join(dir, 'bin', 'orca'))
          addCandidate(posix.join(dir, 'resources', 'bin', 'orca'))
          const parent = posix.dirname(dir)
          if (parent === dir) break
          dir = parent
        }
      }
    }
    return candidates
  }

  return candidates
}

function execFileJson(bin: string, args: readonly string[], signal: AbortSignal, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        signal,
        killSignal: 'SIGTERM',
        env: buildOrcaCliEnv()
      },
      (err, stdout) => {
        if (err) {
          reject(err)
          return
        }
        try {
          resolve(JSON.parse(stdout))
        } catch (parseErr) {
          reject(
            new Error(
              `Invalid JSON from Orca CLI: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
            )
          )
        }
      }
    )
  })
}

export async function runOrcaJson(
  args: readonly string[],
  signal: AbortSignal,
  timeoutMs: number,
  deps?: RunOrcaJsonDeps
): Promise<unknown> {
  const platform = deps?.platform ?? process.platform
  const execPath = deps?.execPath ?? process.execPath
  const env = deps?.env ?? process.env
  const resourcesPath =
    deps?.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const runExec = deps?.execFileJson ?? execFileJson
  const checkExists = deps?.existsSync ?? isExistingFile

  const explicitOrcaBin = getEnvValue(env, 'ORCA_BIN', platform === 'win32')
  const envOverride = explicitOrcaBin || getEnvValue(env, 'ORCA_CLI_COMMAND', platform === 'win32')
  const primary = resolveOrcaExecutable(envOverride ?? '', platform, execPath)

  try {
    return await runExec(primary, args, signal, timeoutMs)
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'ENOENT' && !explicitOrcaBin) {
      const candidates = buildFallbackCandidates(primary, platform, execPath, env, resourcesPath)
      const fallback = candidates.find((candidate) => checkExists(candidate))
      if (fallback) {
        return await runExec(fallback, args, signal, timeoutMs)
      }
    }
    throw err
  }
}

export function parseOrcaTabTitles(payload: unknown): Map<string, string> {
  const titles = new Map<string, string>()
  const ambiguous = new Set<string>()
  const response = payload as { ok?: boolean; result?: { visualLayouts?: unknown[] } } | null
  if (!response?.ok || !Array.isArray(response.result?.visualLayouts)) return titles

  function visit(value: unknown, tab?: { id: string; title: string }): void {
    if (typeof value !== 'object' || !value) return
    if (Array.isArray(value)) {
      for (const child of value) visit(child, tab)
      return
    }
    const node = value as Record<string, unknown>
    if ('panes' in node && typeof node.tabId === 'string') {
      const title = cleanConversationTitle(node.title)
      visit(node.panes, title && !isGenericTerminalTabLabel(title) ? { id: node.tabId, title } : undefined)
      return
    }
    if (node.type === 'terminal') {
      if (tab && node.tabId === tab.id && typeof node.handle === 'string' && node.connected === true) {
        if (titles.has(node.handle) && titles.get(node.handle) !== tab.title) ambiguous.add(node.handle)
        else titles.set(node.handle, tab.title)
      }
      return
    }
    for (const child of Object.values(node)) visit(child, tab)
  }

  for (const layout of response.result.visualLayouts) {
    if (layout && typeof layout === 'object' && 'root' in layout) visit(layout.root)
  }
  for (const handle of ambiguous) titles.delete(handle)
  return titles
}

export function isUncPath(rawPath: string | null | undefined): boolean {
  return typeof rawPath === 'string' && /^(?:\\\\|\/\/)/.test(rawPath.trim())
}

export function isOrcaCliErrorPayload(payload: unknown): boolean {
  return Boolean(
    payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      (payload as Record<string, unknown>).ok === false
  )
}

export function normalizeWorktreePathForBotMap(
  rawPath: string | null | undefined,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (!trimmed) return null

  const isWindowsStyle =
    platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')
  let normalized: string
  if (isWindowsStyle) {
    normalized = win32.normalize(trimmed).replace(/\\/g, '/')
    if (normalized.startsWith('//')) {
      normalized = `//${normalized.slice(2).replace(/\/+/g, '/')}`
    } else {
      normalized = normalized.replace(/\/+/g, '/')
    }
    if (/^[a-zA-Z]:\/+$/.test(normalized)) {
      normalized = `${normalized.slice(0, 2)}/`
    } else if (normalized.length > 1) {
      normalized = normalized.replace(/\/+$/, '') || '/'
    }
    return normalized.toLowerCase()
  }

  normalized = posix.normalize(trimmed).replace(/\/+/g, '/')
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '') || '/'
  }
  return normalized
}

const WSL_UNC_PATH_RE = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)(?:[\\/]|$)/i

function isRemoteWorktreeEntry(node: Record<string, unknown>): boolean {
  const hostId = typeof node.hostId === 'string' ? node.hostId.trim().toLowerCase() : ''
  if (hostId && hostId !== 'local') return true

  const workspaceKind =
    typeof node.workspaceKind === 'string' ? node.workspaceKind.trim().toLowerCase() : ''
  if (workspaceKind === 'ssh' || workspaceKind === 'remote' || workspaceKind === 'wsl') {
    return true
  }

  if (typeof node.wslDistro === 'string' && node.wslDistro.trim()) return true
  if (typeof node.connectionId === 'string' && node.connectionId.trim()) return true

  if (typeof node.path === 'string' && WSL_UNC_PATH_RE.test(node.path.trim())) {
    return true
  }

  if (node.identity && typeof node.identity === 'object' && !Array.isArray(node.identity)) {
    const idObj = node.identity as Record<string, unknown>
    const execHost = idObj.executionHostId
    if (typeof execHost === 'string' && execHost.trim() && execHost.trim().toLowerCase() !== 'local') {
      return true
    }
    if (typeof idObj.wslDistro === 'string' && idObj.wslDistro.trim()) return true
    if (typeof idObj.connectionId === 'string' && idObj.connectionId.trim()) return true
  }

  return false
}

function isArchivedOrRemovingWorktreeEntry(node: Record<string, unknown>): boolean {
  if (node.isArchived === true || node.archived === true || node.removing === true) return true
  const status = typeof node.status === 'string' ? node.status.trim().toLowerCase() : ''
  const wsStatus =
    typeof node.workspaceStatus === 'string' ? node.workspaceStatus.trim().toLowerCase() : ''
  return (
    status === 'archived' ||
    status === 'removing' ||
    wsStatus === 'archived' ||
    wsStatus === 'removing'
  )
}

function isWorktreeRecordNode(node: Record<string, unknown>): boolean {
  if (typeof node.path !== 'string') return false
  return (
    'bot' in node ||
    'workspaceKind' in node ||
    'worktreeId' in node ||
    'branch' in node ||
    'hostId' in node ||
    'isArchived' in node ||
    'workspaceStatus' in node
  )
}

export function parseOrcaWorktreeBots(
  payload: unknown,
  platform: NodeJS.Platform = process.platform
): Map<string, string | null> {
  const botsByPath = new Map<string, string | null>()
  if (!payload || typeof payload !== 'object' || isOrcaCliErrorPayload(payload)) return botsByPath

  const priorityByPath = new Map<string, number>()
  const visited = new WeakSet<object>()
  const containerKeys = ['result', 'worktrees', 'repos', 'repositories', 'workspaces', 'items']

  function visit(value: unknown, depth: number): void {
    if (!value || typeof value !== 'object' || depth > 8) return
    if (visited.has(value)) return
    visited.add(value)

    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }

    const node = value as Record<string, unknown>
    if (isWorktreeRecordNode(node) && !isRemoteWorktreeEntry(node)) {
      const normPath = normalizeWorktreePathForBotMap(node.path as string, platform)
      if (normPath) {
        const rawBot = typeof node.bot === 'string' ? node.bot.trim() : ''
        const botName = rawBot ? rawBot : null
        const prio = isArchivedOrRemovingWorktreeEntry(node) ? 1 : 2
        const prevPrio = priorityByPath.get(normPath) ?? 0
        const prevVal = botsByPath.get(normPath)
        if (prio > prevPrio || (prio === prevPrio && (prevVal === undefined || (prevVal === null && botName !== null)))) {
          priorityByPath.set(normPath, prio)
          botsByPath.set(normPath, botName)
        }
      }
    }

    for (const key of containerKeys) {
      if (key in node && node[key] && typeof node[key] === 'object') {
        visit(node[key], depth + 1)
      }
    }
  }

  visit(payload, 0)
  return botsByPath
}

export function resolveBotEntryForPath(
  candidatePath: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string | null> | undefined,
  platform: NodeJS.Platform = process.platform
): { matched: boolean; botName: string | null } {
  if (!candidatePath || !botByWorkspacePath || botByWorkspacePath.size === 0) {
    return { matched: false, botName: null }
  }
  const norm = normalizeWorktreePathForBotMap(candidatePath, platform)
  if (!norm) return { matched: false, botName: null }

  if (botByWorkspacePath.has(norm)) {
    return { matched: true, botName: botByWorkspacePath.get(norm) ?? null }
  }

  let bestLen = -1
  let bestBot: string | null = null
  for (const [root, bot] of botByWorkspacePath.entries()) {
    if (!root) continue
    const matches = root.endsWith('/') ? norm.startsWith(root) : norm.startsWith(`${root}/`)
    if (matches && root.length > bestLen) {
      bestLen = root.length
      bestBot = bot ?? null
    }
  }
  return bestLen >= 0 ? { matched: true, botName: bestBot } : { matched: false, botName: null }
}

export function resolveBotNameForPath(
  candidatePath: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string | null> | undefined,
  platform: NodeJS.Platform = process.platform
): string | null {
  return resolveBotEntryForPath(candidatePath, botByWorkspacePath, platform).botName
}
