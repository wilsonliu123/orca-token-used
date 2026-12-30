import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildDashboardSnapshot,
  clearAggregatorCache,
  mapOrcaAgentKind,
  type WorkspaceRuntimeContext
} from './aggregator'
import {
  DISK_CACHE_JSON_FILENAME,
  DISK_CACHE_SQLITE_FILENAME,
  DiskIndexCache
} from './disk-cache'
import {
  clearAntigravitySummaryDbCache,
  discoverClaudeConfigHomes,
  drainDirtyAntigravitySummaryDbEntries,
  getAntigravitySummaryDbCacheStats,
  getAntigravitySummaryDbRowsReadTotal,
  inferAgentFromTerminalTitle,
  type JournalIndex,
  readOrcaJournalIndex
} from './journal'
import {
  computePanelRenderSignature,
  patchMainBodyPreservingCanvases,
  renderDashboardShellHtml,
  type PanelRenderSignatureInput
} from './panel/app'
import { PricingEngine } from './pricing'
import type { DashboardSnapshot } from './protocol'
import { TranscriptScanner } from './scanner'
import * as workerModule from './worker'

const req = createRequire(import.meta.url)
const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: any }

function writeClaudeJsonl(
  filePath: string,
  sessionId: string,
  cwd: string,
  turns: Array<{ tsMs: number; model: string; input: number; output: number; cacheRead?: number }>,
  mtimeMs: number
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = turns.map((t, i) =>
    JSON.stringify({
      type: 'assistant',
      sessionId,
      cwd,
      timestamp: new Date(t.tsMs).toISOString(),
      message: {
        id: `${sessionId}-m${i}`,
        model: t.model,
        usage: {
          input_tokens: t.input,
          output_tokens: t.output,
          cache_read_input_tokens: t.cacheRead ?? 0
        }
      }
    })
  )
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
  const sec = mtimeMs / 1000
  fs.utimesSync(filePath, sec, sec)
}

function writeSummaryDb(
  dbPath: string,
  rows: Array<{ conversation_id: string; title: string; workspace_uris?: string; last_modified_time: string }>
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT,
        last_modified_time TEXT
      );
      CREATE TABLE IF NOT EXISTS conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT
      );
    `)
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, workspace_uris, last_modified_time) VALUES (?, ?, ?, ?)'
    )
    for (const r of rows) {
      stmt.run(r.conversation_id, r.title, r.workspace_uris ?? '[]', r.last_modified_time)
    }
  } finally {
    db.close()
  }
}

describe('PR-A 100x Acceleration: DiskIndexCache (SQLite WAL + JSON fallback), differential parity & self-healing', () => {
  test('SQLite WAL and JSON fallback caches produce exact 0-diff day/week/month tokens, cost, sessions, and models vs uncached full scan (including today files)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pra-diskcache-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const wsPath = path.join(tmpRoot, 'repo-main')
    fs.mkdirSync(wsPath, { recursive: true })

    const now = Date.now()
    const dayMs = 86_400_000
    const claudeProj = path.join(homeDir, '.claude', 'projects', 'repo-main')

    // Populate today + 2d + 5d + 12d + 25d + 45d sessions (covering today, week, month, and previous-month windows)
    const fixtures = [
      { id: 'sess-today-1', ageMs: 30 * 60_000, model: 'claude-sonnet-4-6', input: 4200, output: 1300, cacheRead: 8000 },
      { id: 'sess-today-2', ageMs: 120 * 60_000, model: 'claude-opus-4-6', input: 1800, output: 950, cacheRead: 4000 },
      { id: 'sess-2d', ageMs: 2 * dayMs, model: 'claude-sonnet-4-6', input: 6100, output: 2400, cacheRead: 12000 },
      { id: 'sess-5d', ageMs: 5 * dayMs, model: 'claude-haiku-4-5', input: 3500, output: 1100, cacheRead: 5000 },
      { id: 'sess-12d', ageMs: 12 * dayMs, model: 'claude-sonnet-4-6', input: 9000, output: 3200, cacheRead: 15000 },
      { id: 'sess-25d', ageMs: 25 * dayMs, model: 'claude-opus-4-6', input: 7200, output: 2100, cacheRead: 9000 },
      { id: 'sess-45d', ageMs: 45 * dayMs, model: 'claude-sonnet-4-6', input: 5000, output: 1500, cacheRead: 6000 }
    ]
    for (const f of fixtures) {
      const ts = now - f.ageMs
      writeClaudeJsonl(
        path.join(claudeProj, `${f.id}.jsonl`),
        f.id,
        wsPath,
        [
          { tsMs: ts - 60_000, model: f.model, input: f.input, output: f.output, cacheRead: f.cacheRead },
          { tsMs: ts, model: f.model, input: Math.floor(f.input / 2), output: Math.floor(f.output / 2), cacheRead: f.cacheRead }
        ],
        ts
      )
    }

    try {
      const pricing = new PricingEngine()
      const runtime: WorkspaceRuntimeContext = {
        focusedId: 'ws-1',
        focusedProject: 'repo-main',
        focusedName: 'main',
        focusedBranch: 'main',
        focusedPath: wsPath,
        knownWorkspaces: [{ id: 'ws-1', project: 'repo-main', name: 'main', branch: 'main', path: wsPath }],
        liveAgents: [],
        homeDir,
        orcaAppDirs: [orcaDir]
      }

      // Reference: uncached full cold scan
      const refScanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      const refSessions = await refScanner.scanAsync({ forceFullDiscovery: true, now })
      clearAggregatorCache()
      const refSnap = buildDashboardSnapshot(refSessions, refScanner.getJournalIndex(), pricing, runtime, now)

      for (const forceJsonFallback of [false, true]) {
        const cacheDir = path.join(tmpRoot, forceJsonFallback ? 'cache-json' : 'cache-sqlite')
        const writerCache = new DiskIndexCache({ cacheDir, forceJsonFallback })
        writerCache.load(now - 65 * dayMs)
        assert.equal(writerCache.getEngine(), forceJsonFallback ? 'json' : 'sqlite')
        refScanner.markAllDiskEntriesDirty()
        const flushed = refScanner.flushToDiskCache(writerCache, now, refSnap)
        assert.equal(flushed, true, `Expected disk cache flush (${writerCache.getEngine()}) to succeed`)
        writerCache.close()

        // Verify POSIX permissions 0o700 on dir and 0o600 on backing file
        if (process.platform !== 'win32') {
          const dirMode = fs.statSync(cacheDir).mode & 0o777
          assert.equal(dirMode, 0o700, 'Cache directory must have 0o700 permissions')
          const backingPath = path.join(
            cacheDir,
            forceJsonFallback ? DISK_CACHE_JSON_FILENAME : DISK_CACHE_SQLITE_FILENAME
          )
          const fileMode = fs.statSync(backingPath).mode & 0o777
          assert.equal(fileMode, 0o600, 'Cache file must have 0o600 permissions')
        }

        // Cold boot with ONLY hydrated disk cache (including today's files!)
        const readerCache = new DiskIndexCache({ cacheDir, forceJsonFallback })
        const hydratedScanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
        const loaded = hydratedScanner.hydrateFromDiskCache(readerCache, now)
        assert.equal(loaded.transcripts.length, fixtures.length, 'All 7 fixtures (including today) must be cached')
        assert.ok(loaded.lastSnapshot?.snapshot, 'last_snapshot must be restored from disk cache')

        // Run scanAsync (must hit cache for all 7 files including today!)
        const cachedSessions = await hydratedScanner.scanAsync({ forceFullDiscovery: true, now })
        clearAggregatorCache()
        const cachedSnap = buildDashboardSnapshot(cachedSessions, hydratedScanner.getJournalIndex(), pricing, runtime, now)
        readerCache.close()

        for (const p of ['day', 'week', 'month'] as const) {
          assert.equal(
            cachedSnap.periods.all[p].tokens.total,
            refSnap.periods.all[p].tokens.total,
            `${forceJsonFallback ? 'JSON' : 'SQLite'} ${p} total tokens diff must be 0`
          )
          assert.equal(
            cachedSnap.periods.all[p].tokens.costUsd,
            refSnap.periods.all[p].tokens.costUsd,
            `${forceJsonFallback ? 'JSON' : 'SQLite'} ${p} costUsd diff must be 0`
          )
          assert.equal(
            cachedSnap.periods.all[p].previousTotalTokens,
            refSnap.periods.all[p].previousTotalTokens,
            `${forceJsonFallback ? 'JSON' : 'SQLite'} ${p} previousTotalTokens diff must be 0`
          )
          assert.deepEqual(
            cachedSnap.periods.all[p].byModel?.map((m) => [m.modelLabel, m.tokens.total, m.tokens.costUsd]),
            refSnap.periods.all[p].byModel?.map((m) => [m.modelLabel, m.tokens.total, m.tokens.costUsd]),
            `${forceJsonFallback ? 'JSON' : 'SQLite'} ${p} byModel diff must be 0`
          )
        }
        assert.equal(cachedSnap.sessions.length, refSnap.sessions.length)
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('Corrupted SQLite, schema version mismatch, and truncated JSON caches self-heal fail-open without throwing', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pra-corrupt-'))
    const now = Date.now()
    const cutoff = now - 65 * 86_400_000
    try {
      // 1) Corrupted SQLite binary garbage
      const dir1 = path.join(tmpRoot, 'bad-sqlite')
      fs.mkdirSync(dir1, { recursive: true })
      fs.writeFileSync(path.join(dir1, DISK_CACHE_SQLITE_FILENAME), 'NOT_A_VALID_SQLITE_FILE_CORRUPTED_BYTES')
      const c1 = new DiskIndexCache({ cacheDir: dir1 })
      const r1 = c1.load(cutoff)
      assert.equal(r1.recoveredFromCorruption, true)
      assert.equal(r1.transcripts.length, 0)
      assert.equal(c1.flush({ nowMs: now, cutoffMs: cutoff }), true)
      c1.close()

      // 2) Wrong schema_version in SQLite meta table
      const dir2 = path.join(tmpRoot, 'bad-ver-sqlite')
      fs.mkdirSync(dir2, { recursive: true })
      const db2 = new DatabaseSync(path.join(dir2, DISK_CACHE_SQLITE_FILENAME))
      db2.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '999');`)
      db2.close()
      const c2 = new DiskIndexCache({ cacheDir: dir2 })
      const r2 = c2.load(cutoff)
      assert.equal(r2.recoveredFromCorruption, true)
      c2.close()

      // 3) Truncated JSON fallback file
      const dir3 = path.join(tmpRoot, 'bad-json')
      fs.mkdirSync(dir3, { recursive: true })
      fs.writeFileSync(path.join(dir3, DISK_CACHE_JSON_FILENAME), '{"schemaVersion":1,"transcripts":{"a":')
      const c3 = new DiskIndexCache({ cacheDir: dir3, forceJsonFallback: true })
      const r3 = c3.load(cutoff)
      assert.equal(r3.recoveredFromCorruption, true)
      assert.equal(r3.transcripts.length, 0)
      assert.equal(c3.flush({ nowMs: now, cutoffMs: cutoff }), true)
      c3.close()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('purgeDisabledAgents immediately removes disabled provider transcripts, agy_summary_cache, and last_snapshot from disk', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pra-purge-'))
    const now = Date.now()
    const cutoff = now - 65 * 86_400_000
    try {
      for (const forceJsonFallback of [false, true]) {
        const cacheDir = path.join(tmpRoot, forceJsonFallback ? 'json' : 'sqlite')
        const cache = new DiskIndexCache({ cacheDir, forceJsonFallback })
        cache.load(cutoff)
        cache.flush({
          nowMs: now,
          cutoffMs: cutoff,
          upsertTranscripts: [
            {
              filePath: '/a/claude.jsonl',
              agent: 'claude',
              dev: 1,
              ino: 1,
              mtimeMs: now,
              sizeBytes: 100,
              updatedAtMs: now,
              isSkipped: false,
              payload: { sessionId: 'c1', agent: 'claude', sizeBytes: 100, mtimeMs: now, updatedAtMs: now, turns: [] }
            },
            {
              filePath: '/a/codex.jsonl',
              agent: 'codex',
              dev: 1,
              ino: 2,
              mtimeMs: now,
              sizeBytes: 100,
              updatedAtMs: now,
              isSkipped: false,
              payload: { sessionId: 'x1', agent: 'codex', sizeBytes: 100, mtimeMs: now, updatedAtMs: now, turns: [] }
            }
          ],
          upsertAgySummaries: [
            {
              dbPath: '/a/agy/conversation_summaries.db',
              mtimeMs: now,
              sizeBytes: 4096,
              walMtimeMs: 0,
              walSize: 0,
              shmHeaderHex: 'abcd',
              updatedAtMs: now,
              rows: []
            }
          ],
          lastSnapshot: { generatedAt: now } as unknown as DashboardSnapshot
        })

        cache.purgeDisabledAgents(new Set(['claude', 'antigravity']))
        cache.close()

        const verifyCache = new DiskIndexCache({ cacheDir, forceJsonFallback })
        const loaded = verifyCache.load(cutoff)
        verifyCache.close()
        assert.deepEqual(
          loaded.transcripts.map((t) => t.agent),
          ['codex'],
          'Only enabled codex transcripts may remain after purging claude & antigravity'
        )
        assert.equal(loaded.agySummaries.length, 0, 'agy_summary_cache must be wiped when antigravity is disabled')
        assert.equal(loaded.lastSnapshot, null, 'last_snapshot must be cleared when providers are disabled')
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('PR-A P0-1 & P0-2: AGY slot-scoped PK query, -shm guard, claude-agent-teams & multi-account', () => {
  test('AGY slot-scoped brain/<id> query reads only slot-owned rows (eliminates 98%+ duplicate rows) and torn -shm never poisons disk cache', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pra-agy-slot-'))
    clearAntigravitySummaryDbCache()
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const slotDir = path.join(orcaDir, 'agy-sessions', 'slot-hash-1')
      const dbPath = path.join(slotDir, 'conversation_summaries.db')
      const nowIso = new Date().toISOString()

      // Seed 158 inherited snapshot rows + 2 real conversations living in slotDir/brain/
      const rows = Array.from({ length: 158 }, (_, i) => ({
        conversation_id: `inherited-${i}`,
        title: `Inherited Snapshot ${i}`,
        workspace_uris: JSON.stringify(['file:///old/ws']),
        last_modified_time: nowIso
      }))
      rows.push(
        {
          conversation_id: 'own-conv-1',
          title: 'Own Conversation One',
          workspace_uris: JSON.stringify(['file:///proj/one']),
          last_modified_time: nowIso
        },
        {
          conversation_id: 'own-conv-2',
          title: 'Own Conversation Two',
          workspace_uris: JSON.stringify(['file:///proj/two']),
          last_modified_time: nowIso
        }
      )
      writeSummaryDb(dbPath, rows)
      fs.mkdirSync(path.join(slotDir, 'brain', 'own-conv-1'), { recursive: true })
      fs.mkdirSync(path.join(slotDir, 'brain', 'own-conv-2'), { recursive: true })

      const j1 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(getAntigravitySummaryDbRowsReadTotal(), 2, 'Slot-scoped WHERE IN query must read only 2 own rows, not 160')
      assert.equal(j1.antigravitySummaries?.get('own-conv-1')?.title, 'Own Conversation One')
      assert.equal(j1.antigravitySummaries?.get('own-conv-2')?.title, 'Own Conversation Two')
      assert.equal(j1.antigravitySummaries?.has('inherited-0'), false)

      const dirtyStable = drainDirtyAntigravitySummaryDbEntries()
      assert.equal(dirtyStable.upserts.length, 1, 'Stable DB read must enqueue for disk persistence')

      // Now simulate a torn/mismatched 96B -shm header on a second slot -> MUST NOT poison disk cache!
      const tornSlot = path.join(orcaDir, 'agy-sessions', 'slot-torn')
      const tornDb = path.join(tornSlot, 'conversation_summaries.db')
      writeSummaryDb(tornDb, [{ conversation_id: 'torn-1', title: 'Torn Title', last_modified_time: nowIso }])
      fs.mkdirSync(path.join(tornSlot, 'brain', 'torn-1'), { recursive: true })
      const tornShm = Buffer.alloc(96)
      tornShm.fill(0x11, 0, 48)
      tornShm.fill(0x22, 48, 96) // hdr1 !== hdr2 -> unstable!
      fs.writeFileSync(`${tornDb}-shm`, tornShm)

      const j2 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j2.antigravitySummaries?.get('torn-1')?.title, 'Torn Title', 'Fresh rows still returned on torn read')
      const dirtyAfterTorn = drainDirtyAntigravitySummaryDbEntries()
      assert.equal(
        dirtyAfterTorn.upserts.some((u) => u.dbPath === tornDb),
        false,
        'Unstable/torn -shm read must NEVER be persisted to disk cache'
      )

      // Remove torn slot so only stable cached slot remains -> hotOnly steady tick must have 0 SQLite misses!
      fs.rmSync(tornSlot, { recursive: true, force: true })
      readOrcaJournalIndex([orcaDir], homeDir)
      const statsBeforeHot = getAntigravitySummaryDbCacheStats()
      readOrcaJournalIndex([orcaDir], homeDir, undefined, new Set(), { hotOnly: true })
      const statsAfterHot = getAntigravitySummaryDbCacheStats()
      assert.equal(statsAfterHot.misses - statsBeforeHot.misses, 0, 'hotOnly steady tick must not reopen cold/unchanged DBs')
    } finally {
      clearAntigravitySummaryDbCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('P0-2: maps claude-agent-teams to claude and scans claude-accounts/* + claude-observed-config-dirs.json with inode deduplication', async () => {
    assert.equal(mapOrcaAgentKind('claude-agent-teams'), 'claude')
    assert.equal(inferAgentFromTerminalTitle('claude-agent-teams'), 'claude')
    assert.equal(inferAgentFromTerminalTitle('claude-agent-teams worker-1'), 'claude')

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pra-claude-multi-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const wsPath = path.join(tmpRoot, 'ws')
    const now = Date.now()
    try {
      const defaultClaude = path.join(homeDir, '.claude')
      const acct2Claude = path.join(orcaDir, 'claude-accounts', 'acct-2')
      const observedExtra = path.join(homeDir, 'custom-claude-cfg')
      const symlinkDup = path.join(homeDir, 'claude-symlink-dup')
      fs.mkdirSync(wsPath, { recursive: true })
      fs.mkdirSync(defaultClaude, { recursive: true })
      fs.mkdirSync(acct2Claude, { recursive: true })
      fs.mkdirSync(observedExtra, { recursive: true })
      fs.symlinkSync(defaultClaude, symlinkDup)

      fs.writeFileSync(
        path.join(orcaDir, 'claude-observed-config-dirs.json'),
        JSON.stringify([defaultClaude, observedExtra, symlinkDup, path.join(homeDir, 'non-existent')]),
        'utf8'
      )

      const discoveredHomes = discoverClaudeConfigHomes(homeDir, [orcaDir])
      assert.equal(discoveredHomes.length, 3, 'Must deduplicate default + symlink and keep 3 unique Claude homes')

      writeClaudeJsonl(
        path.join(defaultClaude, 'projects', 'p', 's-default.jsonl'),
        's-default',
        wsPath,
        [{ tsMs: now - 5000, model: 'claude-sonnet-4-6', input: 1000, output: 500 }],
        now - 5000
      )
      writeClaudeJsonl(
        path.join(acct2Claude, 'projects', 'p', 's-acct2.jsonl'),
        's-acct2',
        wsPath,
        [{ tsMs: now - 4000, model: 'claude-sonnet-4-6', input: 2000, output: 1000 }],
        now - 4000
      )
      writeClaudeJsonl(
        path.join(observedExtra, 'projects', 'p', 's-obs.jsonl'),
        's-obs',
        wsPath,
        [{ tsMs: now - 3000, model: 'claude-sonnet-4-6', input: 3000, output: 1500 }],
        now - 3000
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      const sessions = await scanner.scanAsync({ forceFullDiscovery: true, now })
      const claudeSessions = sessions.filter((s) => s.agent === 'claude')
      assert.equal(claudeSessions.length, 3, 'Must discover all 3 accounts without double-counting symlinked home')
      const totalTokens = claudeSessions.reduce(
        (sum, s) => sum + Array.from(s.turnsByKey.values()).reduce((a, t) => a + t.total, 0),
        0
      )
      assert.equal(totalTokens, 1500 + 3000 + 4500)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('PR-A Aggregator incremental rollup parity, IPC tab slicing, readTabTitles throttle & workspace.changed guard', () => {
  test('Incremental aggregator historical rollup cache produces exact 0-diff vs full uncached recompute', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pra-agg-parity-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const wsPath = path.join(tmpRoot, 'ws-a')
    fs.mkdirSync(wsPath, { recursive: true })
    const now = Date.now()
    const dayMs = 86_400_000
    try {
      // Create 25 historical sessions (>16 threshold to activate immutable base cache) + 2 today sessions
      for (let i = 0; i < 25; i++) {
        const ts = now - (i + 2) * dayMs
        writeClaudeJsonl(
          path.join(homeDir, '.claude', 'projects', 'ws-a', `hist-${i}.jsonl`),
          `hist-${i}`,
          wsPath,
          [{ tsMs: ts, model: i % 2 === 0 ? 'claude-sonnet-4-6' : 'claude-opus-4-6', input: 1000 + i * 100, output: 400 + i * 50, cacheRead: 2000 }],
          ts
        )
      }
      writeClaudeJsonl(
        path.join(homeDir, '.claude', 'projects', 'ws-a', 'today-1.jsonl'),
        'today-1',
        wsPath,
        [{ tsMs: now - 10_000, model: 'claude-sonnet-4-6', input: 5000, output: 2000 }],
        now - 10_000
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      const sessions = await scanner.scanAsync({ forceFullDiscovery: true, now })
      const journal = scanner.getJournalIndex()
      const pricing = new PricingEngine()
      const runtime: WorkspaceRuntimeContext = {
        focusedId: 'ws-a',
        focusedProject: 'proj-a',
        focusedName: 'ws-a',
        focusedBranch: 'main',
        focusedPath: wsPath,
        knownWorkspaces: [{ id: 'ws-a', project: 'proj-a', name: 'ws-a', branch: 'main', path: wsPath }],
        liveAgents: [],
        homeDir,
        orcaAppDirs: [orcaDir]
      }

      clearAggregatorCache()
      const snapCold = buildDashboardSnapshot(sessions, journal, pricing, runtime, now)
      // Second call hits historicalPeriodBaseCache
      const snapWarm = buildDashboardSnapshot(sessions, journal, pricing, runtime, now)
      // Mutate today session by adding a turn, compare warm-cache incremental vs cleared full recompute
      writeClaudeJsonl(
        path.join(homeDir, '.claude', 'projects', 'ws-a', 'today-1.jsonl'),
        'today-1',
        wsPath,
        [
          { tsMs: now - 10_000, model: 'claude-sonnet-4-6', input: 5000, output: 2000 },
          { tsMs: now - 2_000, model: 'claude-opus-4-6', input: 3000, output: 1200 }
        ],
        now - 2_000
      )
      const sessions2 = await scanner.scanAsync({ forceFullDiscovery: true, now: now + 2000 })
      const snapWarmAfterTodayEdit = buildDashboardSnapshot(sessions2, journal, pricing, runtime, now + 2000)
      clearAggregatorCache()
      const snapFullAfterTodayEdit = buildDashboardSnapshot(sessions2, journal, pricing, runtime, now + 2000)

      assert.deepEqual(snapWarm.periods, snapCold.periods, 'Warm cached snapshot must match cold snapshot with 0 diff')
      assert.deepEqual(
        snapWarmAfterTodayEdit.periods,
        snapFullAfterTodayEdit.periods,
        'Incremental today fold over cached historical base must match full recompute with 0 diff'
      )
      assert.deepEqual(snapWarmAfterTodayEdit.periodsBySource, snapFullAfterTodayEdit.periodsBySource)
    } finally {
      clearAggregatorCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('P1-3: sliceDashboardSnapshotForView enforces live <= 35 KiB & every tab <= 80 KiB while keeping legacy no-tab compatible', () => {
    const pricing = new PricingEngine()
    const now = Date.now()
    const emptyJournal: JournalIndex = { byNativeId: new Map(), accountHomes: new Map() }
    const base = buildDashboardSnapshot([], emptyJournal, pricing, {
      focusedId: 'ws-1',
      focusedProject: 'demo',
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: '/tmp/demo',
      knownWorkspaces: [],
      liveAgents: []
    }, now)

    // Inflate synthetic sessions, periods, and periodsBySource to simulate heavy >250 KiB snapshot
    const heavySession = (idx: number) => ({
      sessionId: `sess-${idx}-abcdef1234567890`,
      agent: 'antigravity' as const,
      providerLabel: 'Antigravity',
      modelLabel: 'gemini-4-neon',
      title: `Long realistic session title number ${idx} investigating performance bottlenecks`,
      projectName: `project-${idx % 12}`,
      workspaceName: `worktree-${idx % 12}`,
      workspacePath: `/Users/dev/workspaces/project-${idx % 12}/worktree-${idx % 12}`,
      updatedAt: now - idx * 60_000,
      createdAt: now - idx * 120_000,
      active: idx < 3,
      tps: { liveTps: 18.2, avgTps: 15.1, peakTps: 42.5 },
      tokens: { input: 50000, output: 12000, reasoning: 3000, cacheRead: 90000, cacheWrite: 5000, total: 160000, costUsd: 1.25 }
    })
    base.sessions = Array.from({ length: 40 }, (_, i) => heavySession(i))
    base.sessionsAll = Array.from({ length: 60 }, (_, i) => heavySession(i))
    base.periodsBySource = {
      orca: JSON.parse(JSON.stringify(base.periods)),
      external: JSON.parse(JSON.stringify(base.periods))
    }

    const byteSize = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8')
    const liveSlice = workerModule.sliceDashboardSnapshotForView(base, {
      tab: 'live',
      scope: 'all',
      sourceFilter: 'all',
      sessionsScope: 'worktree'
    })
    assert.ok(byteSize(liveSlice) <= workerModule.MAX_LIVE_SLICE_IPC_BYTES, `Live slice must be <= 35 KiB, got ${byteSize(liveSlice)}`)
    assert.equal(liveSlice.sessions.length, 0)
    assert.equal(liveSlice.sessionsAll, undefined)

    for (const tab of ['sessions', 'day', 'week', 'month', 'quotas'] as const) {
      const sliced = workerModule.sliceDashboardSnapshotForView(base, {
        tab,
        scope: 'all',
        sourceFilter: 'all',
        sessionsScope: 'all'
      })
      assert.ok(
        byteSize(sliced) <= workerModule.MAX_TAB_SLICE_IPC_BYTES,
        `${tab} slice must be <= 80 KiB, got ${byteSize(sliced)}`
      )
    }

    // Backward compatibility: omitting view returns full snapshot with sessionsAll & periodsBySource
    const legacy = workerModule.sliceDashboardSnapshotForView(base, null)
    assert.ok((legacy.sessionsAll?.length ?? 0) > 0, 'Legacy no-tab slice must retain sessionsAll')
    assert.ok(legacy.periodsBySource, 'Legacy no-tab slice must retain periodsBySource')
  })

  test('P1-2 & P1-3 & workspace.changed: 0 readTabTitles spawns when titles are non-generic, 60s background TTL, 0 idle panels.post, and workspace.changed never forces full scan', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pra-worker-'))
    const orcaDir = path.join(tmpHome, 'orca')
    const ws1 = path.join(tmpHome, 'ws-1')
    const ws2 = path.join(tmpHome, 'ws-2')
    fs.mkdirSync(ws1, { recursive: true })
    fs.mkdirSync(ws2, { recursive: true })

    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrca = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    process.env.TOKEN_PULSE_HOME_DIR = tmpHome
    process.env.TOKEN_PULSE_ORCA_DATA_DIR = orcaDir

    let tabTitleCalls = 0
    let genericBgTitle = false
    const now = Date.now()
    const scanCalls: Array<{ forceFullDiscovery?: boolean; minMtimeMs?: number }> = []
    const origScanAsync = TranscriptScanner.prototype.scanAsync
    const origNeedsSync = PricingEngine.prototype.needsSync
    PricingEngine.prototype.needsSync = () => false

    workerModule.setWorktreePsRunnerForTests(async () => ({ ok: true, result: { worktrees: [] } }))
    workerModule.setQuotaEngineOptionsForTests({ execCli: async () => '{}', warmupRetryDelaysMs: [] })
    workerModule.setTabTitleRunnerForTests(async () => {
      tabTitleCalls++
      return { ok: true, result: { visualLayouts: [] } }
    })

    TranscriptScanner.prototype.scanAsync = async function (opts = {}) {
      scanCalls.push({ forceFullDiscovery: opts.forceFullDiscovery, minMtimeMs: opts.minMtimeMs })
      return await origScanAsync.call(this, opts)
    }

    const host = mockHost({
      settings: { pricingSyncHours: 24, livePollSeconds: 1 },
      storage: {
        'pricingCatalog.v1': {
          version: 1,
          syncedAt: now,
          rates: { 'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }
        },
        'quotasCache.v1': { version: 1, syncedAt: now, providers: [] }
      },
      results: {
        'workspace.list': () => ({
          workspaces: [
            { id: 'ws-1', kind: 'worktree' as const, name: 'wt-1', project: 'proj', path: ws1, branch: 'main', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: now } },
            { id: 'ws-2', kind: 'worktree' as const, name: 'wt-2', project: 'proj', path: ws2, branch: 'feat', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: now } }
          ],
          truncated: false
        }),
        'workspace.readContext': () => ({
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'wt-1',
          terminals: [{ id: 't-1', title: 'Fix billing race condition' }]
        }),
        'agents.list': ({ workspaceId }: { workspaceId?: string }) => ({
          agents: [
            {
              terminalId: workspaceId === 'ws-2' ? 't-2' : 't-1',
              sessionId: workspaceId === 'ws-2' ? 's-2' : 's-1',
              agent: 'claude-agent-teams',
              title: workspaceId === 'ws-2' && genericBgTitle ? 'agy' : 'Fix billing race condition',
              state: 'working',
              stateStartedAt: now - 1000
            }
          ]
        }),
        'terminal.list': ({ workspaceId }: { workspaceId?: string }) => ({
          terminals: [
            { id: workspaceId === 'ws-2' ? 't-2' : 't-1', title: workspaceId === 'ws-2' && genericBgTitle ? 'agy' : 'Fix billing race condition' }
          ],
          truncated: false
        }),
        'agent.listSessions': () => ({ sessions: [], truncated: false }),
        'statusBar.update': () => ({ ok: true })
      }
    })

    try {
      const worker = await mountWorker(workerModule, { host })
      try {
        const snap = await worker.request('dashboard.get', {
          forceScan: false,
          tab: 'live',
          scope: 'all',
          sourceFilter: 'all',
          sessionsScope: 'worktree'
        })
        assert.ok(
          snap.live.agents.some((a) => a.agent === 'claude'),
          `claude-agent-teams live agent must map to claude (agents=${JSON.stringify(snap.live.agents)}, logs=${JSON.stringify(worker.logs)}, refusals=${JSON.stringify(worker.refusals)})`
        )
        assert.equal(tabTitleCalls, 0, 'Must spawn 0 readTabTitles CLIs when all agents have non-generic titles')

        // Wait for Phase 2 to settle, then verify idle polls emit 0 duplicate dashboard.updated posts
        await new Promise((r) => setTimeout(r, 150))
        const postsBefore = worker.posts.filter((p) => p.event === 'dashboard.updated')
        await new Promise((r) => setTimeout(r, 1200))
        const postsAfter = worker.posts.filter((p) => p.event === 'dashboard.updated')
        const extra = postsAfter.slice(postsBefore.length)
        const prevP = (postsBefore[postsBefore.length - 1]?.payload ?? snap) as Record<string, unknown>
        const nextP = (extra[0]?.payload ?? {}) as Record<string, unknown>
        const diffKeys = Object.keys(nextP).filter(
          (k) => k !== 'generatedAt' && JSON.stringify(prevP[k]) !== JSON.stringify(nextP[k])
        )
        assert.equal(
          extra.length,
          0,
          `Idle poll with identical content must send 0 panels.post events; diffKeys=${JSON.stringify(diffKeys)} prev=${JSON.stringify(diffKeys.map((k) => [k, prevP[k]]))} next=${JSON.stringify(diffKeys.map((k) => [k, nextP[k]]))}`
        )

        // Fire workspace.changed -> must NOT pass forceFullDiscovery: true
        const callsBeforeFocus = scanCalls.length
        await worker.emit('workspace.changed', {
          context: { workspaceId: 'ws-2', branch: 'feat', displayName: 'wt-2', terminals: [{ id: 't-2', title: 'Fix billing race condition' }] }
        })
        const focusScanCalls = scanCalls.slice(callsBeforeFocus)
        assert.ok(focusScanCalls.length >= 1)
        assert.equal(
          focusScanCalls.some((c) => c.forceFullDiscovery === true),
          false,
          'workspace.changed must NEVER trigger forceFullDiscovery: true'
        )
        assert.ok(
          focusScanCalls.every((c) => typeof c.minMtimeMs === 'number'),
          'workspace.changed must scan hotOnly (with minMtimeMs)'
        )

        // Enable generic title on background workspace ws-2 -> at most 1 CLI call within 60s TTL
        genericBgTitle = true
        await worker.emit('workspace.changed', {
          context: { workspaceId: 'ws-1', branch: 'main', displayName: 'wt-1', terminals: [{ id: 't-1', title: 'Fix billing race condition' }] }
        })
        await worker.request('dashboard.get', { forceScan: true })
        await worker.request('dashboard.get', { forceScan: true })
        assert.equal(tabTitleCalls, 1, 'Background workspace with generic title must hit 60s TTL (at most 1 spawn)')
      } finally {
        await worker.deactivate()
      }
    } finally {
      TranscriptScanner.prototype.scanAsync = origScanAsync
      PricingEngine.prototype.needsSync = origNeedsSync
      workerModule.setWorktreePsRunnerForTests(null)
      workerModule.setQuotaEngineOptionsForTests(null)
      workerModule.setTabTitleRunnerForTests(null)
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      if (prevOrca === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = prevOrca
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})

describe('PR-A Panel optimizations: Canvas preservation & Zero-CLS historyHydrating micro-states', () => {
  test('patchMainBodyPreservingCanvases preserves live cockpit, race asphalt, and 3D F1 car canvas instances across innerHTML updates', () => {
    const makeCanvas = (attrs: Record<string, string>, agentKey?: string) => {
      const map = new Map(Object.entries(attrs))
      const node: any = {
        getAttribute: (k: string) => map.get(k) ?? null,
        setAttribute: (k: string, v: string) => { map.set(k, v) },
        removeAttribute: (k: string) => { map.delete(k) },
        closest: (sel: string) =>
          sel === '[data-race-agent-key]' && agentKey
            ? { getAttribute: () => agentKey, dataset: { raceAgentKey: agentKey } }
            : null,
        replacedBy: null as any,
        replaceWith(replacement: any) {
          node.replacedBy = replacement
        }
      }
      return node
    }

    const oldCockpit = makeCanvas({ 'data-tp-cockpit-canvas': 'live', 'aria-label': 'old' })
    const oldAsphalt = makeCanvas({ 'data-tp-race-asphalt': '1', 'data-tp-lane-count': '2', 'data-tp-stage-height': '120' })
    const oldCar = makeCanvas({ 'data-tp-race-car-canvas': '1', 'data-tp-car-role': 'main', 'data-tp-car-slot': '1', 'data-tp-car-state': 'working' }, 'claude:s1')

    const freshCockpit = makeCanvas({ 'data-tp-cockpit-canvas': 'live', 'aria-label': 'new' })
    const freshAsphalt = makeCanvas({ 'data-tp-race-asphalt': '1', 'data-tp-lane-count': '3', 'data-tp-stage-height': '180' })
    const freshCar = makeCanvas({ 'data-tp-race-car-canvas': '1', 'data-tp-car-role': 'main', 'data-tp-car-slot': '1', 'data-tp-car-state': 'waiting' }, 'claude:s1')

    let patched = false
    const mockMain: any = {
      set innerHTML(_v: string) { patched = true },
      querySelector(sel: string) {
        if (sel === 'canvas[data-tp-cockpit-canvas="live"]') return patched ? freshCockpit : oldCockpit
        return null
      },
      querySelectorAll(sel: string) {
        if (sel === 'canvas[data-tp-race-asphalt="1"]') return [patched ? freshAsphalt : oldAsphalt]
        if (sel === 'canvas[data-tp-race-car-canvas="1"]') return [patched ? freshCar : oldCar]
        return []
      }
    }

    patchMainBodyPreservingCanvases(mockMain, '<div class="next"></div>')
    assert.equal(freshCockpit.replacedBy, oldCockpit, 'Live cockpit canvas instance must be preserved')
    assert.equal(freshAsphalt.replacedBy, oldAsphalt, 'Race asphalt canvas instance must be preserved')
    assert.equal(oldAsphalt.getAttribute('data-tp-lane-count'), '3', 'Preserved asphalt canvas must sync updated lane count')
    assert.equal(freshCar.replacedBy, oldCar, '3D F1 car canvas instance must be preserved')
    assert.equal(oldCar.getAttribute('data-tp-car-state'), 'waiting', 'Preserved car canvas must sync updated state')
  })

  test('Zero-CLS historyHydrating shows 2px top shimmer bar (no empty flash) on Week/Month and sync dot inside #btn-refresh', () => {
    const pricing = new PricingEngine()
    const emptyJournal: JournalIndex = { byNativeId: new Map(), accountHomes: new Map() }
    const snap = buildDashboardSnapshot([], emptyJournal, pricing, {
      focusedId: null,
      focusedProject: null,
      focusedName: null,
      focusedBranch: null,
      focusedPath: null,
      knownWorkspaces: [],
      liveAgents: []
    }, Date.now())
    snap.historyHydrating = true

    const weekHtml = renderDashboardShellHtml({
      snap,
      tab: 'week',
      scope: 'all',
      locale: 'en',
      showSyncDot: true
    })
    assert.ok(weekHtml.includes('data-tp-sync-dot="1"'), 'Must render .tp-sync-dot inside #btn-refresh when showSyncDot=true')
    assert.ok(weekHtml.includes('data-tp-hydrating-bar="1"'), 'Must render 2px top shimmer line on Week chart while historyHydrating')
    assert.equal(weekHtml.includes('No usage recorded for this period'), false, 'Must NOT flash noPeriodData empty state while hydrating Week/Month')

    // Signature ignores generatedAt, tracks showSyncDot & historyHydrating
    const baseInput: PanelRenderSignatureInput = {
      snap,
      tab: 'week',
      scope: 'all',
      locale: 'en',
      lastPeriodTab: 'week',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      selectedLiveAgentKey: null,
      liveDetailAgentKey: null,
      liveDetailGeneratedAt: 0,
      liveBotFilter: { kind: 'all' },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      showSyncDot: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      themeRevision: 0,
      quotasRevision: 0
    }
    const sig1 = computePanelRenderSignature(baseInput)
    const sig2 = computePanelRenderSignature({ ...baseInput, snap: { ...snap, generatedAt: snap.generatedAt + 5000 } })
    const sig3 = computePanelRenderSignature({ ...baseInput, showSyncDot: true })
    assert.equal(sig1, sig2, 'generatedAt-only bump must produce identical render signature')
    assert.notEqual(sig1, sig3, 'showSyncDot toggle must produce distinct render signature')
  })
})
