import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { win32 } from 'node:path'
import { cleanConversationTitle, isGenericTerminalTabLabel } from './journal'

const MAC_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca'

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
  override = process.env.ORCA_BIN,
  platform = process.platform,
  execPath = process.execPath
): string {
  if (override?.trim()) {
    return override.trim()
  }
  if (platform === 'win32') {
    // Orca forks trusted workers with its desktop executable.
    return win32.join(win32.dirname(execPath), 'resources', 'bin', 'orca.exe')
  }
  return 'orca'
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

export async function runOrcaJson(args: readonly string[], signal: AbortSignal, timeoutMs: number): Promise<unknown> {
  const primary = resolveOrcaExecutable()
  try {
    return await execFileJson(primary, args, signal, timeoutMs)
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (
      code === 'ENOENT' &&
      primary === 'orca' &&
      process.platform === 'darwin' &&
      fs.existsSync(MAC_ORCA_BIN)
    ) {
      return await execFileJson(MAC_ORCA_BIN, args, signal, timeoutMs)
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

export function normalizeWorktreePathForBotMap(
  rawPath: string | null | undefined,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (!trimmed) return null

  const isWindowsStyle =
    platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')
  let normalized = isWindowsStyle ? trimmed.replace(/\\/g, '/') : trimmed

  if (isWindowsStyle && normalized.startsWith('//')) {
    normalized = `//${normalized.slice(2).replace(/\/+/g, '/')}`
  } else {
    normalized = normalized.replace(/\/+/g, '/')
  }

  if (isWindowsStyle && /^[a-zA-Z]:\/+$/.test(normalized)) {
    normalized = `${normalized.slice(0, 2)}/`
  } else if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '') || '/'
  }

  return isWindowsStyle ? normalized.toLowerCase() : normalized
}

function isRemoteWorktreeEntry(node: Record<string, unknown>): boolean {
  const hostId = typeof node.hostId === 'string' ? node.hostId.trim().toLowerCase() : ''
  if (hostId && hostId !== 'local') return true

  const workspaceKind =
    typeof node.workspaceKind === 'string' ? node.workspaceKind.trim().toLowerCase() : ''
  if (workspaceKind === 'ssh' || workspaceKind === 'remote' || workspaceKind === 'wsl') {
    return true
  }

  if (node.identity && typeof node.identity === 'object' && !Array.isArray(node.identity)) {
    const execHost = (node.identity as Record<string, unknown>).executionHostId
    if (typeof execHost === 'string' && execHost.trim() && execHost.trim().toLowerCase() !== 'local') {
      return true
    }
  }

  return false
}

export function parseOrcaWorktreeBots(
  payload: unknown,
  platform: NodeJS.Platform = process.platform
): Map<string, string> {
  const botsByPath = new Map<string, string>()
  if (!payload || typeof payload !== 'object') return botsByPath

  if (!Array.isArray(payload) && (payload as Record<string, unknown>).ok === false) {
    return botsByPath
  }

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
    if (typeof node.path === 'string' && typeof node.bot === 'string' && !isRemoteWorktreeEntry(node)) {
      const botName = node.bot.trim()
      const normPath = normalizeWorktreePathForBotMap(node.path, platform)
      if (botName && normPath) {
        botsByPath.set(normPath, botName)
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

export function resolveBotNameForPath(
  candidatePath: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string> | undefined,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!candidatePath || !botByWorkspacePath || botByWorkspacePath.size === 0) return null
  const norm = normalizeWorktreePathForBotMap(candidatePath, platform)
  if (!norm) return null

  const exact = botByWorkspacePath.get(norm)
  if (exact) return exact

  let bestLen = -1
  let bestBot: string | null = null
  for (const [root, bot] of botByWorkspacePath.entries()) {
    if (!root || !bot) continue
    const matches = root.endsWith('/') ? norm.startsWith(root) : norm.startsWith(`${root}/`)
    if (matches && root.length > bestLen) {
      bestLen = root.length
      bestBot = bot
    }
  }
  return bestBot
}
