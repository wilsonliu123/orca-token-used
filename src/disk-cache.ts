import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { AgentKind, DashboardSnapshot } from './protocol'

export const DISK_CACHE_SCHEMA_VERSION = 1
export const DEFAULT_DISK_CACHE_MAX_BYTES = 16 * 1024 * 1024 // 16 MiB hard ceiling
export const DISK_CACHE_SQLITE_FILENAME = 'index-cache.v1.sqlite'
export const DISK_CACHE_JSON_FILENAME = 'index-cache.v1.json'

interface SqliteStatementLike {
  all(...params: unknown[]): Array<Record<string, unknown>>
  get(...params: unknown[]): Record<string, unknown> | undefined
  run(...params: unknown[]): unknown
}

interface SqliteDbLike {
  exec(sql: string): void
  prepare(sql: string): SqliteStatementLike
  close(): void
}

type SqliteDbCtor = new (
  dbPath: string,
  options?: { readOnly?: boolean; timeout?: number }
) => SqliteDbLike

export interface DiskTranscriptEntry {
  filePath: string
  agent: AgentKind
  dev: number
  ino: number
  mtimeMs: number
  sizeBytes: number
  updatedAtMs: number
  isSkipped: boolean
  /** Serialized CachedFileSummary (when !isSkipped) or CachedSkippedEntry (when isSkipped) */
  payload: unknown
}

export interface DiskAgySummaryRow {
  conversationId: string
  parentConversationId: string | null
  title: string | null
  agentName: string | null
  workspacePaths: string[]
  isSubagent: boolean
  updatedAtMs: number
}

export interface DiskAgySummaryEntry {
  dbPath: string
  mtimeMs: number
  sizeBytes: number
  walMtimeMs: number
  walSize: number
  shmHeaderHex: string
  scopedIdsKey?: string
  updatedAtMs: number
  rows: DiskAgySummaryRow[]
}

export interface DiskCacheLoadResult {
  engine: 'sqlite' | 'json' | 'memory-only'
  lastSavedAtMs: number
  transcripts: DiskTranscriptEntry[]
  agySummaries: DiskAgySummaryEntry[]
  observedOrca: Array<{ sessionKey: string; agent: AgentKind; seenAtMs: number }>
  lastSnapshot: { savedAtMs: number; snapshot: DashboardSnapshot } | null
  recoveredFromCorruption: boolean
}

export interface DiskCacheFlushBatch {
  nowMs: number
  cutoffMs: number
  upsertTranscripts?: readonly DiskTranscriptEntry[]
  deleteTranscriptPaths?: readonly string[]
  upsertAgySummaries?: readonly DiskAgySummaryEntry[]
  deleteAgyDbPaths?: readonly string[]
  upsertObservedOrca?: ReadonlyArray<{ sessionKey: string; agent: AgentKind; seenAtMs: number }>
  lastSnapshot?: DashboardSnapshot | null
  pruneMissingFiles?: boolean
}

export interface DiskIndexCacheOptions {
  cacheDir?: string | null
  homeDir?: string
  maxBytes?: number
  forceJsonFallback?: boolean
  log?: (msg: string) => void
}

function loadSqliteCtor(): SqliteDbCtor | null {
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as {
      DatabaseSync?: SqliteDbCtor
      Database?: SqliteDbCtor
    }
    return mod.DatabaseSync ?? mod.Database ?? null
  } catch {
    return null
  }
}

/**
 * Resolves the cross-platform plugin-owned cache directory:
 * - `process.env.TOKEN_PULSE_CACHE_DIR` override (empty or `'none'`/`'disabled'` disables disk persistence)
 * - Isolated test `homeDir` (`homeDir !== os.homedir()`) -> `<homeDir>/.cache/orca-token-pulse`
 * - macOS: `~/Library/Caches/orca-token-pulse`
 * - Windows: `%LOCALAPPDATA%/orca-token-pulse/Cache` (fallback `~/AppData/Local/orca-token-pulse/Cache`)
 * - Linux/POSIX: `$XDG_CACHE_HOME/orca-token-pulse` (fallback `~/.cache/orca-token-pulse`)
 */
export function resolveDiskCacheDir(homeDir = os.homedir()): string | null {
  const envRaw = process.env.TOKEN_PULSE_CACHE_DIR
  if (envRaw !== undefined) {
    const trimmed = envRaw.trim()
    if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'disabled') {
      return null
    }
    return path.resolve(trimmed)
  }

  const resolvedHome = path.resolve(homeDir)
  const osHome = path.resolve(os.homedir())
  if (resolvedHome !== osHome) {
    return path.join(resolvedHome, '.cache', 'orca-token-pulse')
  }

  if (process.platform === 'darwin') {
    return path.join(resolvedHome, 'Library', 'Caches', 'orca-token-pulse')
  }
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() || path.join(resolvedHome, 'AppData', 'Local')
    return path.join(localAppData, 'orca-token-pulse', 'Cache')
  }
  const xdgCache = process.env.XDG_CACHE_HOME?.trim() || path.join(resolvedHome, '.cache')
  return path.join(xdgCache, 'orca-token-pulse')
}

function ensureSecureDir(dirPath: string): boolean {
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(dirPath, 0o700)
      } catch {
        // Ignore chmod errors on restricted filesystems
      }
    }
    return true
  } catch {
    return false
  }
}

function chmodFile0600(filePath: string): void {
  if (process.platform === 'win32') return
  try {
    if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o600)
  } catch {
    // Ignore
  }
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath)
  } catch {
    // Ignore ENOENT or transient unlink errors
  }
}

function safeFileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size
  } catch {
    return 0
  }
}

function atomicWriteJsonFile(targetPath: string, data: unknown): number {
  const serialized = JSON.stringify(data)
  const dir = path.dirname(targetPath)
  ensureSecureDir(dir)
  const tmpName = `${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  const tmpPath = path.join(dir, tmpName)
  let fd: number | null = null
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600)
    const buf = Buffer.from(serialized, 'utf8')
    let offset = 0
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset)
      if (written <= 0) break
      offset += written
    }
    try {
      fs.fsyncSync(fd)
    } catch {
      // Some virtual filesystems do not support fsync
    }
    fs.closeSync(fd)
    fd = null
    chmodFile0600(tmpPath)
    fs.renameSync(tmpPath, targetPath)
    chmodFile0600(targetPath)
    return buf.length
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore
      }
    }
    safeUnlink(tmpPath)
    throw err
  }
}

function isValidAgentKind(v: unknown): v is AgentKind {
  return v === 'claude' || v === 'codex' || v === 'antigravity' || v === 'gemini' || v === 'pi'
}

interface JsonStoreShape {
  schemaVersion: number
  lastSavedAtMs: number
  transcripts: Record<string, DiskTranscriptEntry>
  agySummaries: Record<string, DiskAgySummaryEntry>
  observedOrca: Record<string, { agent: AgentKind; seenAtMs: number }>
  lastSnapshot: { savedAtMs: number; snapshot: DashboardSnapshot } | null
}

function emptyJsonStore(): JsonStoreShape {
  return {
    schemaVersion: DISK_CACHE_SCHEMA_VERSION,
    lastSavedAtMs: 0,
    transcripts: {},
    agySummaries: {},
    observedOrca: {},
    lastSnapshot: null
  }
}

export class DiskIndexCache {
  private readonly cacheDir: string | null
  private readonly maxBytes: number
  private readonly forceJsonFallback: boolean
  private readonly log?: (msg: string) => void

  private engine: 'sqlite' | 'json' | 'memory-only' = 'memory-only'
  private db: SqliteDbLike | null = null
  private jsonState: JsonStoreShape = emptyJsonStore()
  private sqlitePath: string | null = null
  private jsonPath: string | null = null
  private opened = false
  private sqliteOpenCount = 0

  constructor(options: DiskIndexCacheOptions = {}) {
    this.cacheDir =
      options.cacheDir !== undefined
        ? options.cacheDir
        : resolveDiskCacheDir(options.homeDir ?? os.homedir())
    this.maxBytes = Math.max(256 * 1024, Math.floor(options.maxBytes ?? DEFAULT_DISK_CACHE_MAX_BYTES))
    this.forceJsonFallback = Boolean(options.forceJsonFallback)
    this.log = options.log
  }

  getSqliteOpenCountForTests(): number {
    return this.sqliteOpenCount
  }

  getCacheDir(): string | null {
    return this.cacheDir
  }

  getEngine(): 'sqlite' | 'json' | 'memory-only' {
    return this.engine
  }

  getBackingFilePath(): string | null {
    if (this.engine === 'sqlite') return this.sqlitePath
    if (this.engine === 'json') return this.jsonPath
    return null
  }

  private removeSqliteFiles(): void {
    if (!this.sqlitePath) return
    safeUnlink(this.sqlitePath)
    safeUnlink(`${this.sqlitePath}-wal`)
    safeUnlink(`${this.sqlitePath}-shm`)
  }

  private initSqliteSchema(db: SqliteDbLike): void {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 1000;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transcript_index (
        file_path TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        dev INTEGER NOT NULL DEFAULT 0,
        ino INTEGER NOT NULL DEFAULT 0,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER NOT NULL,
        updated_at_ms REAL NOT NULL,
        is_skipped INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_transcript_agent ON transcript_index(agent);
      CREATE INDEX IF NOT EXISTS idx_transcript_mtime ON transcript_index(mtime_ms);
      CREATE INDEX IF NOT EXISTS idx_transcript_updated ON transcript_index(updated_at_ms);
      CREATE TABLE IF NOT EXISTS agy_summary_cache (
        db_path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER NOT NULL,
        wal_mtime_ms REAL NOT NULL,
        wal_size INTEGER NOT NULL,
        shm_header_hex TEXT NOT NULL,
        scoped_ids_key TEXT NOT NULL DEFAULT '',
        updated_at_ms REAL NOT NULL,
        rows_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agy_updated ON agy_summary_cache(updated_at_ms);
      CREATE TABLE IF NOT EXISTS observed_orca (
        session_key TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        seen_at_ms REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS last_snapshot (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        saved_at_ms REAL NOT NULL,
        payload_json TEXT NOT NULL
      );
    `)
    const agyCols = db.prepare('PRAGMA table_info(agy_summary_cache)').all()
    const hasScopedIdsKey = agyCols.some((c) => c.name === 'scoped_ids_key')
    if (!hasScopedIdsKey) {
      db.exec("ALTER TABLE agy_summary_cache ADD COLUMN scoped_ids_key TEXT NOT NULL DEFAULT ''")
    }
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`).run(
      String(DISK_CACHE_SCHEMA_VERSION)
    )
    if (this.sqlitePath) {
      chmodFile0600(this.sqlitePath)
      chmodFile0600(`${this.sqlitePath}-wal`)
      chmodFile0600(`${this.sqlitePath}-shm`)
    }
  }

  private openOrRecoverSqlite(SqliteCtor: SqliteDbCtor): { ok: boolean; recovered: boolean } {
    if (!this.sqlitePath) return { ok: false, recovered: false }
    if (this.db) {
      // Reuse already-open handle (e.g. warm boot loadLastSnapshotOnly() followed by load())
      return { ok: true, recovered: false }
    }
    let recovered = false

    const tryOpen = (allowReset: boolean): boolean => {
      let handle: SqliteDbLike | null = null
      try {
        handle = new SqliteCtor(this.sqlitePath!, { timeout: 1000 })
        this.sqliteOpenCount++
        // Check integrity quickly on existing DB
        const checkRow = handle.prepare('PRAGMA quick_check(1)').get()
        const checkVal = checkRow ? String(Object.values(checkRow)[0] ?? '') : ''
        if (checkVal.toLowerCase() !== 'ok') {
          throw new Error(`sqlite quick_check failed: ${checkVal}`)
        }
        // Check schema_version if meta table already exists
        const metaTable = handle
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'")
          .get()
        if (metaTable) {
          const verRow = handle
            .prepare("SELECT value FROM meta WHERE key='schema_version'")
            .get()
          const verNum = Number(verRow?.value ?? NaN)
          if (verNum !== DISK_CACHE_SCHEMA_VERSION) {
            throw new Error(`schema_version mismatch: ${String(verRow?.value)}`)
          }
        }
        this.initSqliteSchema(handle)
        this.db = handle
        return true
      } catch (err) {
        try {
          handle?.close()
        } catch {
          // Ignore
        }
        this.db = null
        if (allowReset) {
          recovered = true
          this.log?.(
            `disk cache sqlite recovery triggered: ${err instanceof Error ? err.message : String(err)}`
          )
          this.removeSqliteFiles()
          return tryOpen(false)
        }
        return false
      }
    }

    const ok = tryOpen(true)
    return { ok, recovered }
  }

  /**
   * Fast-path (<3ms) boot reader: opens the cache and reads ONLY the single `last_snapshot`
   * row without parsing thousands of `transcript_index` or `agy_summary_cache` rows.
   * Call `load(cutoffMs)` later asynchronously during Phase 1 to hydrate the full index.
   */
  loadLastSnapshotOnly(): { savedAtMs: number; snapshot: DashboardSnapshot; hasIndexData: boolean } | null {
    if (!this.cacheDir) {
      this.engine = 'memory-only'
      return null
    }
    if (!ensureSecureDir(this.cacheDir)) {
      this.engine = 'memory-only'
      return null
    }
    this.sqlitePath = path.join(this.cacheDir, DISK_CACHE_SQLITE_FILENAME)
    this.jsonPath = path.join(this.cacheDir, DISK_CACHE_JSON_FILENAME)

    const SqliteCtor = this.forceJsonFallback ? null : loadSqliteCtor()
    if (SqliteCtor && fs.existsSync(this.sqlitePath)) {
      const opened = this.openOrRecoverSqlite(SqliteCtor)
      if (opened.ok && this.db) {
        this.engine = 'sqlite'
        this.opened = true
        try {
          const snapRow = this.db
            .prepare('SELECT saved_at_ms, payload_json FROM last_snapshot WHERE id = 1')
            .get()
          const countRow = this.db
            .prepare('SELECT 1 AS ok FROM transcript_index LIMIT 1')
            .get()
          const hasIndexData = Boolean(countRow)
          if (snapRow && typeof snapRow.payload_json === 'string') {
            const parsedSnap = JSON.parse(snapRow.payload_json) as DashboardSnapshot
            if (parsedSnap && typeof parsedSnap === 'object' && typeof parsedSnap.generatedAt === 'number') {
              return {
                savedAtMs: Number(snapRow.saved_at_ms) || parsedSnap.generatedAt,
                snapshot: parsedSnap,
                hasIndexData
              }
            }
          }
        } catch {
          // Fall through cleanly; full load() will handle recovery
        }
        return null
      }
    }

    if (this.jsonPath && fs.existsSync(this.jsonPath)) {
      const loaded = this.load(0)
      if (loaded.lastSnapshot) {
        return {
          ...loaded.lastSnapshot,
          hasIndexData: loaded.transcripts.length > 0 || loaded.agySummaries.length > 0
        }
      }
    }
    return null
  }

  /**
   * Opens the cache and loads all valid entries within `cutoffMs`.
   * Automatically recovers from corrupted/truncated/outdated files (fail-open).
   */
  load(cutoffMs: number, options?: { pruneMissingFiles?: boolean }): DiskCacheLoadResult {
    const empty: DiskCacheLoadResult = {
      engine: 'memory-only',
      lastSavedAtMs: 0,
      transcripts: [],
      agySummaries: [],
      observedOrca: [],
      lastSnapshot: null,
      recoveredFromCorruption: false
    }
    if (!this.cacheDir) {
      this.engine = 'memory-only'
      this.opened = true
      return empty
    }
    if (!ensureSecureDir(this.cacheDir)) {
      this.engine = 'memory-only'
      this.opened = true
      return empty
    }

    this.sqlitePath = path.join(this.cacheDir, DISK_CACHE_SQLITE_FILENAME)
    this.jsonPath = path.join(this.cacheDir, DISK_CACHE_JSON_FILENAME)
    const pruneMissing = Boolean(options?.pruneMissingFiles)

    const SqliteCtor = this.forceJsonFallback ? null : loadSqliteCtor()
    if (SqliteCtor) {
      const opened = this.openOrRecoverSqlite(SqliteCtor)
      if (opened.ok && this.db) {
        this.engine = 'sqlite'
        this.opened = true
        return this.loadFromSqlite(cutoffMs, pruneMissing, opened.recovered)
      }
    }

    // Fallback to atomic JSON file
    this.engine = 'json'
    this.opened = true
    return this.loadFromJson(cutoffMs, pruneMissing)
  }

  private loadFromSqlite(
    cutoffMs: number,
    pruneMissing: boolean,
    alreadyRecovered: boolean
  ): DiskCacheLoadResult {
    const db = this.db!
    try {
      const savedRow = db.prepare("SELECT value FROM meta WHERE key='last_saved_at'").get()
      const lastSavedAtMs = Number(savedRow?.value ?? 0) || 0

      // Prune entries older than cutoffMs on load (WAL-aware for agy_summary_cache)
      if (cutoffMs > 0) {
        db.prepare('DELETE FROM transcript_index WHERE mtime_ms < ?').run(cutoffMs)
        db.prepare('DELETE FROM agy_summary_cache WHERE MAX(mtime_ms, wal_mtime_ms, updated_at_ms) < ?').run(cutoffMs)
      }

      const transcripts: DiskTranscriptEntry[] = []
      const stalePaths: string[] = []
      const tRows = db
        .prepare(
          'SELECT file_path, agent, dev, ino, mtime_ms, size_bytes, updated_at_ms, is_skipped, payload_json FROM transcript_index ORDER BY updated_at_ms DESC'
        )
        .all()
      for (const r of tRows) {
        const filePath = typeof r.file_path === 'string' ? r.file_path : ''
        const agent = r.agent
        if (!filePath || !isValidAgentKind(agent)) continue
        if (pruneMissing && !fs.existsSync(filePath)) {
          stalePaths.push(filePath)
          continue
        }
        let payload: unknown
        try {
          payload = JSON.parse(String(r.payload_json ?? 'null'))
        } catch {
          stalePaths.push(filePath)
          continue
        }
        transcripts.push({
          filePath,
          agent,
          dev: Number(r.dev) || 0,
          ino: Number(r.ino) || 0,
          mtimeMs: Number(r.mtime_ms) || 0,
          sizeBytes: Number(r.size_bytes) || 0,
          updatedAtMs: Number(r.updated_at_ms) || 0,
          isSkipped: Number(r.is_skipped) === 1,
          payload
        })
      }
      if (stalePaths.length > 0) {
        const delStmt = db.prepare('DELETE FROM transcript_index WHERE file_path = ?')
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const p of stalePaths) delStmt.run(p)
          db.exec('COMMIT')
        } catch {
          try {
            db.exec('ROLLBACK')
          } catch {
            // Ignore
          }
        }
      }

      const agySummaries: DiskAgySummaryEntry[] = []
      const staleDbs: string[] = []
      const aRows = db
        .prepare(
          'SELECT db_path, mtime_ms, size_bytes, wal_mtime_ms, wal_size, shm_header_hex, scoped_ids_key, updated_at_ms, rows_json FROM agy_summary_cache ORDER BY MAX(mtime_ms, wal_mtime_ms, updated_at_ms) DESC'
        )
        .all()
      for (const r of aRows) {
        const dbPath = typeof r.db_path === 'string' ? r.db_path : ''
        if (!dbPath) continue
        if (pruneMissing && !fs.existsSync(dbPath)) {
          staleDbs.push(dbPath)
          continue
        }
        let rows: DiskAgySummaryRow[]
        try {
          const parsed = JSON.parse(String(r.rows_json ?? '[]'))
          if (!Array.isArray(parsed)) throw new Error('not array')
          rows = parsed as DiskAgySummaryRow[]
        } catch {
          staleDbs.push(dbPath)
          continue
        }
        agySummaries.push({
          dbPath,
          mtimeMs: Number(r.mtime_ms) || 0,
          sizeBytes: Number(r.size_bytes) || 0,
          walMtimeMs: Number(r.wal_mtime_ms) || 0,
          walSize: Number(r.wal_size) || 0,
          shmHeaderHex: typeof r.shm_header_hex === 'string' ? r.shm_header_hex : '',
          scopedIdsKey: typeof r.scoped_ids_key === 'string' ? r.scoped_ids_key : undefined,
          updatedAtMs: Number(r.updated_at_ms) || 0,
          rows
        })
      }
      if (staleDbs.length > 0) {
        const delDbStmt = db.prepare('DELETE FROM agy_summary_cache WHERE db_path = ?')
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const p of staleDbs) delDbStmt.run(p)
          db.exec('COMMIT')
        } catch {
          try {
            db.exec('ROLLBACK')
          } catch {
            // Ignore
          }
        }
      }

      const observedOrca: Array<{ sessionKey: string; agent: AgentKind; seenAtMs: number }> = []
      const oRows = db
        .prepare('SELECT session_key, agent, seen_at_ms FROM observed_orca ORDER BY seen_at_ms DESC LIMIT 2000')
        .all()
      for (const r of oRows) {
        const sessionKey = typeof r.session_key === 'string' ? r.session_key : ''
        if (!sessionKey || !isValidAgentKind(r.agent)) continue
        observedOrca.push({
          sessionKey,
          agent: r.agent,
          seenAtMs: Number(r.seen_at_ms) || 0
        })
      }

      let lastSnapshot: { savedAtMs: number; snapshot: DashboardSnapshot } | null = null
      const snapRow = db
        .prepare('SELECT saved_at_ms, payload_json FROM last_snapshot WHERE id = 1')
        .get()
      if (snapRow && typeof snapRow.payload_json === 'string') {
        try {
          const parsedSnap = JSON.parse(snapRow.payload_json) as DashboardSnapshot
          if (parsedSnap && typeof parsedSnap === 'object' && typeof parsedSnap.generatedAt === 'number') {
            lastSnapshot = {
              savedAtMs: Number(snapRow.saved_at_ms) || parsedSnap.generatedAt,
              snapshot: parsedSnap
            }
          }
        } catch {
          db.prepare('DELETE FROM last_snapshot WHERE id = 1').run()
        }
      }

      return {
        engine: 'sqlite',
        lastSavedAtMs,
        transcripts,
        agySummaries,
        observedOrca,
        lastSnapshot,
        recoveredFromCorruption: alreadyRecovered
      }
    } catch (err) {
      // Mid-read corruption -> wipe & reset fail-open
      this.log?.(
        `disk cache sqlite read error, resetting: ${err instanceof Error ? err.message : String(err)}`
      )
      this.close()
      this.removeSqliteFiles()
      const SqliteCtor = loadSqliteCtor()
      if (SqliteCtor) {
        const reopened = this.openOrRecoverSqlite(SqliteCtor)
        if (reopened.ok) {
          this.engine = 'sqlite'
        } else {
          this.engine = 'memory-only'
        }
      } else {
        this.engine = 'memory-only'
      }
      return {
        engine: this.engine,
        lastSavedAtMs: 0,
        transcripts: [],
        agySummaries: [],
        observedOrca: [],
        lastSnapshot: null,
        recoveredFromCorruption: true
      }
    }
  }

  private loadFromJson(cutoffMs: number, pruneMissing: boolean): DiskCacheLoadResult {
    this.jsonState = emptyJsonStore()
    let recovered = false
    if (this.jsonPath && fs.existsSync(this.jsonPath)) {
      try {
        const raw = fs.readFileSync(this.jsonPath, 'utf8')
        const parsed = JSON.parse(raw) as Partial<JsonStoreShape>
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          parsed.schemaVersion !== DISK_CACHE_SCHEMA_VERSION
        ) {
          throw new Error(`invalid json cache schemaVersion: ${String(parsed?.schemaVersion)}`)
        }
        this.jsonState = {
          schemaVersion: DISK_CACHE_SCHEMA_VERSION,
          lastSavedAtMs: Number(parsed.lastSavedAtMs) || 0,
          transcripts:
            parsed.transcripts && typeof parsed.transcripts === 'object'
              ? { ...parsed.transcripts }
              : {},
          agySummaries:
            parsed.agySummaries && typeof parsed.agySummaries === 'object'
              ? { ...parsed.agySummaries }
              : {},
          observedOrca:
            parsed.observedOrca && typeof parsed.observedOrca === 'object'
              ? { ...parsed.observedOrca }
              : {},
          lastSnapshot:
            parsed.lastSnapshot &&
            typeof parsed.lastSnapshot === 'object' &&
            parsed.lastSnapshot.snapshot &&
            typeof parsed.lastSnapshot.snapshot.generatedAt === 'number'
              ? parsed.lastSnapshot
              : null
        }
      } catch (err) {
        recovered = true
        this.log?.(
          `disk cache json recovery triggered: ${err instanceof Error ? err.message : String(err)}`
        )
        safeUnlink(this.jsonPath)
        this.jsonState = emptyJsonStore()
      }
    }

    const transcripts: DiskTranscriptEntry[] = []
    for (const [fp, entry] of Object.entries(this.jsonState.transcripts)) {
      if (!entry || !isValidAgentKind(entry.agent)) {
        delete this.jsonState.transcripts[fp]
        continue
      }
      if (cutoffMs > 0 && entry.mtimeMs < cutoffMs) {
        delete this.jsonState.transcripts[fp]
        continue
      }
      if (pruneMissing && !fs.existsSync(fp)) {
        delete this.jsonState.transcripts[fp]
        continue
      }
      transcripts.push(entry)
    }

    const agySummaries: DiskAgySummaryEntry[] = []
    for (const [dbPath, entry] of Object.entries(this.jsonState.agySummaries)) {
      if (!entry || !Array.isArray(entry.rows)) {
        delete this.jsonState.agySummaries[dbPath]
        continue
      }
      if (cutoffMs > 0 && Math.max(entry.mtimeMs, entry.walMtimeMs, entry.updatedAtMs) < cutoffMs) {
        delete this.jsonState.agySummaries[dbPath]
        continue
      }
      if (pruneMissing && !fs.existsSync(dbPath)) {
        delete this.jsonState.agySummaries[dbPath]
        continue
      }
      agySummaries.push(entry)
    }
    agySummaries.sort(
      (a, b) =>
        Math.max(b.mtimeMs, b.walMtimeMs, b.updatedAtMs) -
        Math.max(a.mtimeMs, a.walMtimeMs, a.updatedAtMs)
    )

    const observedOrca: Array<{ sessionKey: string; agent: AgentKind; seenAtMs: number }> = []
    for (const [sessionKey, rec] of Object.entries(this.jsonState.observedOrca)) {
      if (!rec || !isValidAgentKind(rec.agent)) continue
      observedOrca.push({ sessionKey, agent: rec.agent, seenAtMs: Number(rec.seenAtMs) || 0 })
    }

    return {
      engine: 'json',
      lastSavedAtMs: this.jsonState.lastSavedAtMs,
      transcripts,
      agySummaries,
      observedOrca,
      lastSnapshot: this.jsonState.lastSnapshot,
      recoveredFromCorruption: recovered
    }
  }

  /**
   * Incrementally persists modified transcripts, stable AGY DB summaries, observed Orca keys,
   * and optional last snapshot, enforcing cutoff pruning and `maxBytes` hard ceiling.
   */
  flush(batch: DiskCacheFlushBatch): boolean {
    if (!this.opened) {
      this.load(batch.cutoffMs)
    }
    if (this.engine === 'memory-only') return false

    if (this.engine === 'sqlite' && this.db) {
      return this.flushToSqlite(batch)
    }
    if (this.engine === 'json' && this.jsonPath) {
      return this.flushToJson(batch)
    }
    return false
  }

  private flushToSqlite(batch: DiskCacheFlushBatch): boolean {
    const db = this.db
    if (!db) return false
    try {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (batch.cutoffMs > 0) {
          db.prepare('DELETE FROM transcript_index WHERE mtime_ms < ?').run(batch.cutoffMs)
          db.prepare('DELETE FROM agy_summary_cache WHERE MAX(mtime_ms, wal_mtime_ms, updated_at_ms) < ?').run(batch.cutoffMs)
        }

        if (batch.deleteTranscriptPaths && batch.deleteTranscriptPaths.length > 0) {
          const delT = db.prepare('DELETE FROM transcript_index WHERE file_path = ?')
          for (const fp of batch.deleteTranscriptPaths) delT.run(fp)
        }

        if (batch.upsertTranscripts && batch.upsertTranscripts.length > 0) {
          const upT = db.prepare(`
            INSERT OR REPLACE INTO transcript_index
              (file_path, agent, dev, ino, mtime_ms, size_bytes, updated_at_ms, is_skipped, payload_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          for (const e of batch.upsertTranscripts) {
            if (batch.cutoffMs > 0 && e.mtimeMs < batch.cutoffMs) continue
            upT.run(
              e.filePath,
              e.agent,
              e.dev,
              e.ino,
              e.mtimeMs,
              e.sizeBytes,
              e.updatedAtMs,
              e.isSkipped ? 1 : 0,
              JSON.stringify(e.payload)
            )
          }
        }

        if (batch.deleteAgyDbPaths && batch.deleteAgyDbPaths.length > 0) {
          const delA = db.prepare('DELETE FROM agy_summary_cache WHERE db_path = ?')
          for (const p of batch.deleteAgyDbPaths) delA.run(p)
        }

        if (batch.upsertAgySummaries && batch.upsertAgySummaries.length > 0) {
          const upA = db.prepare(`
            INSERT OR REPLACE INTO agy_summary_cache
              (db_path, mtime_ms, size_bytes, wal_mtime_ms, wal_size, shm_header_hex, scoped_ids_key, updated_at_ms, rows_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          for (const a of batch.upsertAgySummaries) {
            const effectiveMtime = Math.max(a.mtimeMs, a.walMtimeMs, a.updatedAtMs)
            if (batch.cutoffMs > 0 && effectiveMtime < batch.cutoffMs) continue
            upA.run(
              a.dbPath,
              a.mtimeMs,
              a.sizeBytes,
              a.walMtimeMs,
              a.walSize,
              a.shmHeaderHex,
              a.scopedIdsKey ?? '',
              a.updatedAtMs,
              JSON.stringify(a.rows)
            )
          }
        }

        if (batch.upsertObservedOrca && batch.upsertObservedOrca.length > 0) {
          const upO = db.prepare(`
            INSERT OR REPLACE INTO observed_orca (session_key, agent, seen_at_ms)
            VALUES (?, ?, ?)
          `)
          for (const o of batch.upsertObservedOrca) {
            upO.run(o.sessionKey, o.agent, o.seenAtMs)
          }
          // Bound observed_orca to newest 2000 keys
          db.exec(`
            DELETE FROM observed_orca
            WHERE session_key NOT IN (
              SELECT session_key FROM observed_orca ORDER BY seen_at_ms DESC LIMIT 2000
            )
          `)
        }

        if (batch.lastSnapshot !== undefined) {
          if (batch.lastSnapshot === null) {
            db.prepare('DELETE FROM last_snapshot WHERE id = 1').run()
          } else {
            db.prepare(
              'INSERT OR REPLACE INTO last_snapshot (id, saved_at_ms, payload_json) VALUES (1, ?, ?)'
            ).run(batch.nowMs, JSON.stringify(batch.lastSnapshot))
          }
        }

        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_saved_at', ?)").run(
          String(batch.nowMs)
        )
        db.exec('COMMIT')
      } catch (innerErr) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // Ignore
        }
        throw innerErr
      }

      this.enforceSqliteSizeCap()
      if (this.sqlitePath) {
        chmodFile0600(this.sqlitePath)
        chmodFile0600(`${this.sqlitePath}-wal`)
        chmodFile0600(`${this.sqlitePath}-shm`)
      }
      return true
    } catch (err) {
      this.log?.(
        `disk cache sqlite flush failed: ${err instanceof Error ? err.message : String(err)}`
      )
      return false
    }
  }

  private enforceSqliteSizeCap(): void {
    if (!this.db || !this.sqlitePath) return
    const totalSize = () =>
      safeFileSize(this.sqlitePath!) + safeFileSize(`${this.sqlitePath!}-wal`)
    if (totalSize() <= this.maxBytes) return

    // Trim oldest transcript_index and agy_summary_cache rows in batches, then vacuum/checkpoint
    try {
      for (let round = 0; round < 5 && totalSize() > this.maxBytes; round++) {
        this.db.exec(`
          DELETE FROM transcript_index WHERE file_path IN (
            SELECT file_path FROM transcript_index ORDER BY updated_at_ms ASC LIMIT 250
          );
          DELETE FROM agy_summary_cache WHERE db_path IN (
            SELECT db_path FROM agy_summary_cache ORDER BY updated_at_ms ASC LIMIT 250
          );
          PRAGMA wal_checkpoint(TRUNCATE);
        `)
        if (totalSize() > this.maxBytes) {
          this.db.exec('VACUUM;')
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
        }
      }
    } catch {
      // Ignore best-effort cap enforcement error
    }
  }

  private flushToJson(batch: DiskCacheFlushBatch): boolean {
    if (!this.jsonPath) return false
    try {
      const state = this.jsonState
      if (batch.cutoffMs > 0) {
        for (const [fp, entry] of Object.entries(state.transcripts)) {
          if (entry.mtimeMs < batch.cutoffMs) delete state.transcripts[fp]
        }
        for (const [dbPath, entry] of Object.entries(state.agySummaries)) {
          if (Math.max(entry.mtimeMs, entry.walMtimeMs, entry.updatedAtMs) < batch.cutoffMs) {
            delete state.agySummaries[dbPath]
          }
        }
      }
      for (const fp of batch.deleteTranscriptPaths ?? []) {
        delete state.transcripts[fp]
      }
      for (const e of batch.upsertTranscripts ?? []) {
        if (batch.cutoffMs > 0 && e.mtimeMs < batch.cutoffMs) continue
        state.transcripts[e.filePath] = e
      }
      for (const p of batch.deleteAgyDbPaths ?? []) {
        delete state.agySummaries[p]
      }
      for (const a of batch.upsertAgySummaries ?? []) {
        if (batch.cutoffMs > 0 && Math.max(a.mtimeMs, a.walMtimeMs, a.updatedAtMs) < batch.cutoffMs) continue
        state.agySummaries[a.dbPath] = a
      }
      for (const o of batch.upsertObservedOrca ?? []) {
        state.observedOrca[o.sessionKey] = { agent: o.agent, seenAtMs: o.seenAtMs }
      }
      if (batch.lastSnapshot !== undefined) {
        state.lastSnapshot =
          batch.lastSnapshot === null
            ? null
            : { savedAtMs: batch.nowMs, snapshot: batch.lastSnapshot }
      }
      state.lastSavedAtMs = batch.nowMs

      // Enforce hard byte cap by evicting oldest transcripts & AGY summaries first
      this.enforceJsonSizeCap(state)
      atomicWriteJsonFile(this.jsonPath, state)
      return true
    } catch (err) {
      this.log?.(
        `disk cache json flush failed: ${err instanceof Error ? err.message : String(err)}`
      )
      return false
    }
  }

  private enforceJsonSizeCap(state: JsonStoreShape): void {
    const byteLen = () => Buffer.byteLength(JSON.stringify(state), 'utf8')
    if (byteLen() <= this.maxBytes) return

    const sortedTranscripts = Object.values(state.transcripts).sort(
      (a, b) => a.updatedAtMs - b.updatedAtMs
    )
    let tIdx = 0
    while (tIdx < sortedTranscripts.length && byteLen() > this.maxBytes) {
      // Evict in chunks of 50 to avoid O(N^2) JSON.stringify
      const end = Math.min(sortedTranscripts.length, tIdx + 50)
      for (; tIdx < end; tIdx++) {
        delete state.transcripts[sortedTranscripts[tIdx].filePath]
      }
    }

    if (byteLen() > this.maxBytes) {
      const sortedAgy = Object.values(state.agySummaries).sort(
        (a, b) => a.updatedAtMs - b.updatedAtMs
      )
      let aIdx = 0
      while (aIdx < sortedAgy.length && byteLen() > this.maxBytes) {
        const end = Math.min(sortedAgy.length, aIdx + 50)
        for (; aIdx < end; aIdx++) {
          delete state.agySummaries[sortedAgy[aIdx].dbPath]
        }
      }
    }

    if (byteLen() > this.maxBytes) {
      state.lastSnapshot = null
    }
  }

  /**
   * Immediately purges all persisted entries belonging to disabled agents and clears
   * cached `last_snapshot` so disabled provider data never lingers on disk.
   */
  purgeDisabledAgents(disabledAgents: ReadonlySet<AgentKind>): void {
    if (disabledAgents.size === 0 || !this.opened) return
    if (this.engine === 'sqlite' && this.db) {
      try {
        this.db.exec('BEGIN IMMEDIATE')
        try {
          const delT = this.db.prepare('DELETE FROM transcript_index WHERE agent = ?')
          const delO = this.db.prepare('DELETE FROM observed_orca WHERE agent = ?')
          for (const agent of disabledAgents) {
            delT.run(agent)
            delO.run(agent)
          }
          if (disabledAgents.has('antigravity')) {
            this.db.exec('DELETE FROM agy_summary_cache')
          }
          this.db.prepare('DELETE FROM last_snapshot WHERE id = 1').run()
          this.db.exec('COMMIT')
        } catch (inner) {
          try {
            this.db.exec('ROLLBACK')
          } catch {
            // Ignore
          }
          throw inner
        }
        try {
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
        } catch {
          // Ignore
        }
      } catch (err) {
        this.log?.(
          `disk cache sqlite purgeDisabledAgents failed: ${err instanceof Error ? err.message : String(err)}`
        )
      }
      return
    }

    if (this.engine === 'json' && this.jsonPath) {
      for (const [fp, e] of Object.entries(this.jsonState.transcripts)) {
        if (disabledAgents.has(e.agent)) delete this.jsonState.transcripts[fp]
      }
      for (const [k, o] of Object.entries(this.jsonState.observedOrca)) {
        if (disabledAgents.has(o.agent)) delete this.jsonState.observedOrca[k]
      }
      if (disabledAgents.has('antigravity')) {
        this.jsonState.agySummaries = {}
      }
      this.jsonState.lastSnapshot = null
      try {
        atomicWriteJsonFile(this.jsonPath, this.jsonState)
      } catch {
        // Ignore
      }
    }
  }

  /** Persists only `last_snapshot` without rewriting index tables. */
  saveLastSnapshot(snapshot: DashboardSnapshot, nowMs = Date.now()): boolean {
    if (!this.opened) return false
    if (this.engine === 'sqlite' && this.db) {
      try {
        this.db
          .prepare('INSERT OR REPLACE INTO last_snapshot (id, saved_at_ms, payload_json) VALUES (1, ?, ?)')
          .run(nowMs, JSON.stringify(snapshot))
        return true
      } catch {
        return false
      }
    }
    if (this.engine === 'json' && this.jsonPath) {
      this.jsonState.lastSnapshot = { savedAtMs: nowMs, snapshot }
      try {
        atomicWriteJsonFile(this.jsonPath, this.jsonState)
        return true
      } catch {
        return false
      }
    }
    return false
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // Ignore
      }
      this.db = null
    }
  }
}
