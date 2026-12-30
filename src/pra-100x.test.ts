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
  isGenericTerminalTabLabel,
  type JournalIndex,
  peekDirtyAntigravitySummaryDbEntries,
  readOrcaJournalIndex
} from './journal'
import {
  computePanelRenderSignature,
  mergeDashboardSnapshotSlice,
  patchMainBodyPreservingCanvases,
  renderDashboardShellHtml,
  type PanelRenderSignatureInput
} from './panel/app'
import {
  createCockpitGaugeController,
  resolveLiveQuotaGaugeSource
} from './panel/cockpit-gauges'
import { PricingEngine } from './pricing'
import type { DashboardSnapshot } from './protocol'
import { QuotaEngine } from './quotas'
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

function writeAgySummaryDb(
  dbPath: string,
  rows: Array<{ convId: string; title: string; wsPath: string; updatedMs: number }>
): void {
  writeSummaryDb(
    dbPath,
    rows.map((r) => ({
      conversation_id: r.convId,
      title: r.title,
      workspace_uris: JSON.stringify([`file://${r.wsPath}`]),
      last_modified_time: new Date(r.updatedMs).toISOString()
    }))
  )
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
      // Create 36 historical sessions (>=32 threshold to activate historicalEnrichCache + fullPeriodsMemo + immutable base cache) + today sessions
      for (let i = 0; i < 36; i++) {
        const ts = now - (i + 2) * dayMs
        writeClaudeJsonl(
          path.join(homeDir, '.claude', 'projects', 'ws-a', `hist-${i}.jsonl`),
          `hist-${i}`,
          wsPath,
          [{ tsMs: ts, model: i % 2 === 0 ? 'claude-sonnet-4-6' : 'claude-opus-4-6', input: 1000 + i * 100, output: 400 + i * 50, cacheRead: 2000 }],
          ts
        )
      }
      // Cross-midnight parent (historical yesterday) -> child subagent (today) to verify inheritance across split boundary
      const yesterdayTs = now - dayMs - 3600_000
      writeClaudeJsonl(
        path.join(homeDir, '.claude', 'projects', 'ws-a', 'cross-parent.jsonl'),
        'cross-parent',
        wsPath,
        [{ tsMs: yesterdayTs, model: 'claude-sonnet-4-6', input: 2000, output: 800 }],
        yesterdayTs
      )
      const childPath = path.join(homeDir, '.claude', 'projects', 'ws-a', 'cross-parent', 'subagents', 'agent-sub1.jsonl')
      fs.mkdirSync(path.dirname(childPath), { recursive: true })
      fs.writeFileSync(
        childPath,
        `${JSON.stringify({
          type: 'assistant',
          sessionId: 'cross-parent',
          isSidechain: true,
          agentId: 'sub1',
          cwd: wsPath,
          timestamp: new Date(now - 15_000).toISOString(),
          message: { id: 'msg-sub1', model: 'claude-sonnet-4-6', usage: { input_tokens: 900, output_tokens: 300 } }
        })}\n`,
        'utf8'
      )
      fs.utimesSync(childPath, (now - 15_000) / 1000, (now - 15_000) / 1000)

      writeClaudeJsonl(
        path.join(homeDir, '.claude', 'projects', 'ws-a', 'today-1.jsonl'),
        'today-1',
        wsPath,
        [{ tsMs: now - 10_000, model: 'claude-sonnet-4-6', input: 5000, output: 2000 }],
        now - 10_000
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      const sessions = await scanner.scanAsync({ forceFullDiscovery: true, now })
      // Mark cross-midnight parent as Orca-observed so today's subagent must inherit Orca provenance
      const parentState = sessions.find((s) => s.sessionId === 'cross-parent' && !s.isSubagent)
      assert.ok(parentState, 'Cross-midnight parent session must exist')
      parentState!.orcaObserved = true
      assert.ok(sessions.length >= 38, `Expected >=38 sessions to exercise >=32 cache path, got ${sessions.length}`)
      const journal = scanner.getJournalIndex()
      // Populate non-empty journal.byNativeId (real JournalSessionMeta shape) to verify getJournalContentDigest never crashes & invalidates on title/workspace change
      const journalWithMeta: JournalIndex = {
        ...journal,
        byNativeId: new Map([
          [
            'hist-0',
            {
              provider: 'claude',
              title: 'Journal Initial Title',
              workspacePath: wsPath,
              model: 'claude-sonnet-4-6',
              updatedAt: now - 2 * dayMs
            }
          ]
        ])
      }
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
      const snapCold = buildDashboardSnapshot(sessions, journalWithMeta, pricing, runtime, now)
      // Second call hits BOTH historicalEnrichCache and fullPeriodsMemo
      const snapWarm = buildDashboardSnapshot(sessions, journalWithMeta, pricing, runtime, now)
      assert.equal(
        snapWarm.sessionsAll?.find((s) => s.sessionId === 'hist-0')?.title,
        'Journal Initial Title',
        'Journal metadata must enrich historical session'
      )

      // Mutating journal.byNativeId title (same Map size!) must invalidate historicalEnrichCache
      const journalUpdatedTitle: JournalIndex = {
        ...journal,
        byNativeId: new Map([
          [
            'hist-0',
            {
              provider: 'claude',
              title: 'Journal Renamed Title',
              workspacePath: wsPath,
              model: 'claude-sonnet-4-6',
              updatedAt: now - 2 * dayMs + 1000
            }
          ]
        ])
      }
      const snapAfterJournalTitleChange = buildDashboardSnapshot(sessions, journalUpdatedTitle, pricing, runtime, now)
      assert.equal(
        snapAfterJournalTitleChange.sessionsAll?.find((s) => s.sessionId === 'hist-0')?.title,
        'Journal Renamed Title',
        'Changing journal.byNativeId title (same map size) must invalidate historicalEnrichCache'
      )

      // Verify sessions.active decays when `now` advances past 5m silence timeout (never frozen by fullPeriodsMemo)
      const todayItemBefore = snapWarm.sessions.find((s) => s.sessionId === 'today-1')
      assert.ok(todayItemBefore, 'today-1 must appear in sessions list')
      // Simulate working state right now, then advance 10 minutes without modifying turns
      const todayState = sessions.find((s) => s.sessionId === 'today-1')!
      todayState.lastEventState = 'working'
      const snapActiveNow = buildDashboardSnapshot(sessions, journalWithMeta, pricing, runtime, now)
      const snapDecayedLater = buildDashboardSnapshot(sessions, journalWithMeta, pricing, runtime, now + 10 * 60_000)
      assert.equal(
        snapActiveNow.sessions.find((s) => s.sessionId === 'today-1')?.active,
        true,
        'today-1 must be active while within silence window'
      )
      assert.equal(
        snapDecayedLater.sessions.find((s) => s.sessionId === 'today-1')?.active,
        false,
        'today-1 active flag must decay to false once silence timeout passes even on warm memo'
      )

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
      const snapWarmAfterTodayEdit = buildDashboardSnapshot(sessions2, journalWithMeta, pricing, runtime, now + 2000)
      clearAggregatorCache()
      const snapFullAfterTodayEdit = buildDashboardSnapshot(sessions2, journalWithMeta, pricing, runtime, now + 2000)

      assert.deepEqual(snapWarm.periods, snapCold.periods, 'Warm cached snapshot must match cold snapshot with 0 diff')
      assert.deepEqual(
        snapWarmAfterTodayEdit.periods,
        snapFullAfterTodayEdit.periods,
        'Incremental today fold over cached historical base must match full recompute with 0 diff'
      )
      assert.deepEqual(
        snapWarmAfterTodayEdit.periodsBySource,
        snapFullAfterTodayEdit.periodsBySource,
        'Cross-midnight parent->child provenance inheritance must match full recompute with 0 diff'
      )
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

describe('PR-A R2 Review Fixes: SQLite handle reuse, inode swap, livePoll non-starvation, WAL mtime, multi-wingman & slice merge', () => {
  test('R2-1: DiskIndexCache warm boot reuses single SQLite handle across loadLastSnapshotOnly() -> load()', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r2-sqlite-reuse-'))
    const cacheDir = path.join(tmpRoot, 'cache')
    const now = Date.now()
    try {
      const writer = new DiskIndexCache({ cacheDir })
      writer.load(now - 65 * 86_400_000)
      const emptySnap = buildDashboardSnapshot([], { byNativeId: new Map(), accountHomes: new Map() }, new PricingEngine(), {
        focusedId: null,
        focusedProject: null,
        focusedName: null,
        focusedBranch: null,
        focusedPath: null,
        knownWorkspaces: [],
        liveAgents: []
      }, now)
      writer.flush({ nowMs: now, cutoffMs: now - 65 * 86_400_000, lastSnapshot: emptySnap })
      writer.close()

      const reader = new DiskIndexCache({ cacheDir })
      const fast = reader.loadLastSnapshotOnly()
      assert.ok(fast?.snapshot, 'Warm boot must read last_snapshot')
      const full = reader.load(now - 65 * 86_400_000)
      assert.equal(full.engine, 'sqlite')
      assert.equal(
        reader.getSqliteOpenCountForTests(),
        1,
        'loadLastSnapshotOnly() followed by load() must reuse the single SQLite handle without leaking'
      )
      reader.close()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R2-2: Atomic file replacement (inode change with size >= oldOffset) resets offset and parses full new turns', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r2-inode-swap-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const wsPath = path.join(tmpRoot, 'ws')
    fs.mkdirSync(wsPath, { recursive: true })
    const now = Date.now()
    try {
      const filePath = path.join(homeDir, '.claude', 'projects', 'ws', 'rot-1.jsonl')
      writeClaudeJsonl(
        filePath,
        'rot-1',
        wsPath,
        [{ tsMs: now - 10_000, model: 'claude-sonnet-4-6', input: 1000, output: 200 }],
        now - 10_000
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      const s1 = await scanner.scanAsync({ forceFullDiscovery: true, now })
      assert.equal(s1.length, 1)
      assert.equal(s1[0].turnsByKey.size, 1)

      // Atomically replace file via temp + rename with DIFFERENT inode and size >= old offset
      // Keep the EXACT same mtime to prove inode detection works even without mtime change!
      const origStat = fs.statSync(filePath)
      const tmpSwap = path.join(path.dirname(filePath), 'rot-1.jsonl.swap')
      writeClaudeJsonl(
        tmpSwap,
        'rot-1',
        wsPath,
        [
          { tsMs: now - 9_000, model: 'claude-opus-4-6', input: 7777, output: 3333 },
          { tsMs: now - 8_000, model: 'claude-opus-4-6', input: 2222, output: 1111 }
        ],
        origStat.mtimeMs
      )
      fs.renameSync(tmpSwap, filePath)
      fs.utimesSync(filePath, origStat.mtimeMs / 1000, origStat.mtimeMs / 1000)

      // Both pollHotFiles and full scan must detect inode change and parse BOTH turns from byte 0
      const s2 = scanner.pollHotFiles(now + 2000)
      const updated = s2.find((s) => s.sessionId === 'rot-1')
      assert.ok(updated, 'Session must exist after atomic file replacement')
      const totalIn = Array.from(updated!.turnsByKey.values()).reduce((sum, t) => sum + t.input, 0)
      assert.equal(
        totalIn,
        9999,
        `Atomic file replacement must reset offset to 0 and read all turns (expected 9999, got ${totalIn})`
      )

      // R3 regression: Atomic replacement where new file > maxBytesPerSlice MUST terminate across slices (no infinite while(true) loop!)
      const multiSwap = path.join(path.dirname(filePath), 'rot-1.jsonl.multiswap')
      const multiTurns = Array.from({ length: 12 }, (_, idx) => ({
        tsMs: now - 7_000 + idx * 100,
        model: 'claude-opus-4-6',
        input: 1000,
        output: 200
      }))
      writeClaudeJsonl(multiSwap, 'rot-1', wsPath, multiTurns, origStat.mtimeMs)
      fs.renameSync(multiSwap, filePath)
      fs.utimesSync(filePath, origStat.mtimeMs / 1000, origStat.mtimeMs / 1000)
      const multiSize = fs.statSync(filePath).size
      const smallSliceBytes = Math.max(300, Math.floor(multiSize / 3))
      assert.ok(multiSize > smallSliceBytes, 'Replaced file must span multiple scanAsync slices')

      const s3 = await scanner.scanAsync({
        forceFullDiscovery: true,
        now: now + 4000,
        maxBytesPerSlice: smallSliceBytes
      })
      const multiUpdated = s3.find((s) => s.sessionId === 'rot-1')
      assert.ok(multiUpdated, 'Session must finish multi-slice atomic replacement cleanly')
      const multiTotalIn = Array.from(multiUpdated!.turnsByKey.values()).reduce((sum, t) => sum + t.input, 0)
      assert.equal(
        multiTotalIn,
        12_000,
        `Multi-slice atomic replacement must parse all 12 turns without looping (expected 12000, got ${multiTotalIn})`
      )
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R2-3: Repeated 800ms refreshJournalForLiveAgent does not starve general 2s journal refresh or lose newly created AGY slots', () => {
    clearAntigravitySummaryDbCache()
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r2-livepoll-starve-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const wsPath = path.join(tmpRoot, 'ws')
    fs.mkdirSync(wsPath, { recursive: true })
    const now = Date.now()
    try {
      const slot1 = path.join(orcaDir, 'agy-sessions', 'slot-live-1')
      writeAgySummaryDb(path.join(slot1, 'conversation_summaries.db'), [
        { convId: 'conv-live-1', title: 'Live Slot 1', wsPath, updatedMs: now - 5_000 }
      ])
      fs.mkdirSync(path.join(slot1, 'brain', 'conv-live-1', '.system_generated', 'logs'), { recursive: true })
      fs.writeFileSync(
        path.join(slot1, 'brain', 'conv-live-1', '.system_generated', 'logs', 'transcript.jsonl'),
        `${JSON.stringify({ timestamp: new Date(now - 5_000).toISOString(), model: 'gemini-4-neon', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 } })}\n`,
        'utf8'
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      scanner.scan({ forceFullDiscovery: true, now })
      assert.equal(scanner.getJournalIndex().antigravitySummaries?.get('conv-live-1')?.title, 'Live Slot 1')

      // Create a brand new 2nd AGY slot while livePoll ticks every 800ms on slot-live-1
      const slot2 = path.join(orcaDir, 'agy-sessions', 'slot-new-2')
      writeAgySummaryDb(path.join(slot2, 'conversation_summaries.db'), [
        { convId: 'conv-new-2', title: 'Brand New Slot 2', wsPath, updatedMs: now + 500 }
      ])
      fs.mkdirSync(path.join(slot2, 'brain', 'conv-new-2'), { recursive: true })
      // Touch agy-sessions root dir mtime to ensure new slot triggers root-dir change
      fs.utimesSync(path.join(orcaDir, 'agy-sessions'), (now + 1000) / 1000, (now + 1000) / 1000)

      scanner.refreshJournalForLiveAgent(now + 900, 'antigravity:conv-live-1', 800)
      scanner.refreshJournalForLiveAgent(now + 1700, 'antigravity:conv-live-1', 800)

      // At now + 2200 (>= 2000ms since last general scan), scan() MUST NOT be starved and MUST discover slot-new-2!
      scanner.scan({ now: now + 2200 })
      assert.equal(
        scanner.getJournalIndex().antigravitySummaries?.get('conv-new-2')?.title,
        'Brand New Slot 2',
        'General 2s journal refresh must not be starved by 800ms livePoll and must discover newly created AGY slot'
      )
    } finally {
      clearAntigravitySummaryDbCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R2-4: WAL-only mtimeMs keeps active DBs from cutoff pruning, unstable -shm bypasses stale hot memo, and scopedIdsKey change triggers re-query', () => {
    clearAntigravitySummaryDbCache()
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r2-wal-shm-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const wsPath = path.join(tmpRoot, 'ws')
    const cacheDir = path.join(tmpRoot, 'cache')
    fs.mkdirSync(wsPath, { recursive: true })
    const now = Date.now()
    const oldMs = now - 90 * 86_400_000 // older than 65d cutoff!
    try {
      const slotDir = path.join(orcaDir, 'agy-sessions', 'slot-wal-active')
      const dbPath = path.join(slotDir, 'conversation_summaries.db')
      writeAgySummaryDb(dbPath, [
        { convId: 'conv-wal-1', title: 'Initial WAL Title', wsPath, updatedMs: now - 10_000 },
        { convId: 'conv-wal-2', title: 'Second Brain Conv', wsPath, updatedMs: now - 5_000 }
      ])
      fs.mkdirSync(path.join(slotDir, 'brain', 'conv-wal-1'), { recursive: true })

      // Put the DB into real SQLite WAL mode and write a WAL commit while keeping main .db mtime >65d old!
      const walWriter = new DatabaseSync(dbPath)
      try {
        walWriter.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;')
        walWriter
          .prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?')
          .run('Initial WAL Title', 'conv-wal-1')
        // Keep walWriter open while setting old mtime on main .db and fresh mtime on -wal
        fs.utimesSync(dbPath, oldMs / 1000, oldMs / 1000)
        if (fs.existsSync(`${dbPath}-wal`)) {
          fs.utimesSync(`${dbPath}-wal`, now / 1000, now / 1000)
        }

        const cutoffMs = now - 65 * 86_400_000
        const idx1 = readOrcaJournalIndex([orcaDir], homeDir, [wsPath], new Set(), { cutoffMs, now })
        assert.equal(
          idx1.antigravitySummaries?.get('conv-wal-1')?.title,
          'Initial WAL Title',
          'Active WAL mtime must keep DB inside 65d cutoff even when main .db mtime is >65d old'
        )

        // Persist into DiskIndexCache and verify cutoff pruning retains WAL-active entry
        const diskCache = new DiskIndexCache({ cacheDir })
        diskCache.load(cutoffMs)
        const delta = peekDirtyAntigravitySummaryDbEntries()
        assert.ok(delta.upserts.length >= 1, 'WAL-active DB must be marked dirty')
        diskCache.flush({ nowMs: now, cutoffMs, upsertAgySummaries: delta.upserts })
        const reloaded = diskCache.load(cutoffMs)
        const realDbPath = fs.realpathSync.native(dbPath)
        assert.ok(
          reloaded.agySummaries.some((a) => a.dbPath === dbPath || a.dbPath === realDbPath),
          'DiskIndexCache must retain AGY DB whose walMtimeMs is inside cutoff'
        )
        diskCache.close()

        // Now add a second brain/<id> dir WITHOUT changing DB mtime: scopedIdsKey check must re-query and find conv-wal-2
        fs.mkdirSync(path.join(slotDir, 'brain', 'conv-wal-2'), { recursive: true })
        const idx2 = readOrcaJournalIndex([orcaDir], homeDir, [wsPath], new Set(), { hotOnly: true, cutoffMs, now: now + 1000 })
        assert.equal(
          idx2.antigravitySummaries?.get('conv-wal-2')?.title,
          'Second Brain Conv',
          'Adding a brain/<id> subdir must invalidate cached scopedIdsKey and fetch the new conversation row'
        )

        // Now update DB title AND write a torn/unstable -shm header: hotOnly MUST bypass stale memo and return fresh title!
        walWriter
          .prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?')
          .run('Fresh Under Torn SHM', 'conv-wal-1')
        fs.utimesSync(dbPath, oldMs / 1000, oldMs / 1000)
        if (fs.existsSync(`${dbPath}-wal`)) {
          fs.utimesSync(`${dbPath}-wal`, (now + 2000) / 1000, (now + 2000) / 1000)
        }
      } finally {
        walWriter.close()
      }
      // After close, write a torn 96-byte -shm (two differing 48B copies) to trigger unstable read on hotOnly
      const tornShm = Buffer.alloc(96)
      tornShm.fill(0x11, 0, 48)
      tornShm.fill(0x22, 48, 96)
      fs.writeFileSync(`${dbPath}-shm`, tornShm)

      const idx3 = readOrcaJournalIndex([orcaDir], homeDir, [wsPath], new Set(), {
        hotOnly: true,
        cutoffMs: now - 65 * 86_400_000,
        now: now + 2000
      })
      assert.equal(
        idx3.antigravitySummaries?.get('conv-wal-1')?.title,
        'Fresh Under Torn SHM',
        'hotOnly must bypass stale journalHotMemo when -shm header is unstable'
      )
    } finally {
      clearAntigravitySummaryDbCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R2-6 & R2-7: Multi-wingman (>=2) canvases stay preserved without detachment, render sig tracks KPI/breakdown fields, and slice merge avoids empty flash', () => {
    const makeFakeCanvas = (attrs: Record<string, string>) => {
      const map = new Map<string, string>(Object.entries(attrs))
      const el: any = {
        attrs: map,
        replacedBy: null as any,
        parentNode: null as any,
        getAttribute: (k: string) => map.get(k) ?? null,
        setAttribute: (k: string, v: string) => map.set(k, v),
        removeAttribute: (k: string) => map.delete(k),
        closest: (sel: string) =>
          sel === '[data-race-agent-key]'
            ? { getAttribute: () => attrs['data-owner'] ?? 'claude:lead-1' }
            : null,
        replaceWith: (replacement: any) => {
          el.replacedBy = replacement
          replacement.replaceCount = (replacement.replaceCount ?? 0) + 1
        }
      }
      return el
    }

    const oldLead = makeFakeCanvas({ 'data-tp-race-car-canvas': '1', 'data-tp-car-role': 'main', 'data-tp-car-slot': '0', 'data-tp-car-state': 'working' })
    const oldWing1 = makeFakeCanvas({ 'data-tp-race-car-canvas': '1', 'data-tp-car-role': 'wingman', 'data-tp-car-slot': '0', 'data-tp-car-wingman-key': 'claude:sub-1', 'data-tp-car-state': 'working' })
    const oldWing2 = makeFakeCanvas({ 'data-tp-race-car-canvas': '1', 'data-tp-car-role': 'wingman', 'data-tp-car-slot': '0', 'data-tp-car-wingman-key': 'claude:sub-2', 'data-tp-car-state': 'working' })

    const freshLead = makeFakeCanvas({ 'data-tp-race-car-canvas': '1', 'data-tp-car-role': 'main', 'data-tp-car-slot': '0', 'data-tp-car-state': 'waiting' })
    const freshWing1 = makeFakeCanvas({ 'data-tp-race-car-canvas': '1', 'data-tp-car-role': 'wingman', 'data-tp-car-slot': '0', 'data-tp-car-wingman-key': 'claude:sub-1', 'data-tp-car-state': 'waiting' })
    const freshWing2 = makeFakeCanvas({ 'data-tp-race-car-canvas': '1', 'data-tp-car-role': 'wingman', 'data-tp-car-slot': '0', 'data-tp-car-wingman-key': 'claude:sub-2', 'data-tp-car-state': 'waiting' })

    let swapped = false
    const fakeMain: any = {
      _html: 'old',
      get innerHTML() { return this._html },
      set innerHTML(v: string) { this._html = v; swapped = true },
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        if (sel === 'canvas[data-tp-race-car-canvas="1"]') {
          return swapped ? [freshLead, freshWing1, freshWing2] : [oldLead, oldWing1, oldWing2]
        }
        return []
      }
    }

    patchMainBodyPreservingCanvases(fakeMain, 'next-multi-wingman')
    assert.equal(freshLead.replacedBy, oldLead, 'Lead car canvas must be preserved')
    assert.equal(freshWing1.replacedBy, oldWing1, 'First wingman canvas must be preserved')
    assert.equal(freshWing2.replacedBy, oldWing2, 'Second wingman canvas must be preserved distinctly')
    assert.equal(oldWing1.replaceCount, 1, 'First wingman canvas must be placed exactly once (never detached)')
    assert.equal(oldWing2.replaceCount, 1, 'Second wingman canvas must be placed exactly once (never detached)')

    // Test mergeDashboardSnapshotSlice + Stats provenance retention across slices
    const pricing = new PricingEngine()
    const now = Date.now()
    const full = buildDashboardSnapshot([], { byNativeId: new Map(), accountHomes: new Map() }, pricing, {
      focusedId: 'ws-1',
      focusedProject: 'demo',
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: '/tmp/demo',
      knownWorkspaces: [],
      liveAgents: []
    }, now)
    full.periods.all.week.tokens.total = 9999
    full.periods.all.week.provenance = {
      orca: { tokens: 5000, costUsd: 0.5 },
      external: { tokens: 4999, costUsd: 0.4 },
      cli: { tokens: 0, costUsd: 0 }
    }
    full.periodsBySource = {
      orca: JSON.parse(JSON.stringify(full.periods)),
      external: JSON.parse(JSON.stringify(full.periods))
    }
    full.sessions = [{
      sessionId: 's1', agent: 'claude', providerLabel: 'Anthropic', modelLabel: 'claude-sonnet-4-6',
      title: 'Test', projectName: 'demo', workspaceName: 'main', workspacePath: '/tmp/demo',
      updatedAt: now, createdAt: now, active: true,
      tps: { liveTps: 10, avgTps: 10, peakTps: 10 },
      tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 20, cacheWrite: 0, total: 170, costUsd: 0.01 }
    }]

    const daySlice = workerModule.sliceDashboardSnapshotForView(full, {
      tab: 'day', scope: 'all', sourceFilter: 'all', sessionsScope: 'worktree'
    })
    // Even on 'day' slice, week's provenance metadata must be preserved so source filter bar stays visible
    const dayHtml = renderDashboardShellHtml({ snap: daySlice, tab: 'day', scope: 'all', locale: 'en' })
    assert.ok(dayHtml.includes('data-source-filter="orca"'), 'Stats source filter bar must stay visible on day slice when week has external tokens')

    // Merging a live slice over a previously loaded full snapshot must NOT wipe week/sessions data
    const liveSlice = workerModule.sliceDashboardSnapshotForView(
      { ...full, generatedAt: now + 2000 },
      { tab: 'live', scope: 'all', sourceFilter: 'all', sessionsScope: 'worktree' }
    )
    const merged = mergeDashboardSnapshotSlice(full, liveSlice, {
      tab: 'live', scope: 'all', sourceFilter: 'all', sessionsScope: 'worktree'
    })
    assert.equal(merged.periods.all.week.tokens.total, 9999, 'Live slice merge must preserve previously loaded week data')
    assert.equal(merged.sessions.length, 1, 'Live slice merge must preserve previously loaded sessions list')

    // Signature completeness: mutating Today KPI on Live tab or modelLabel on Sessions tab must change signature
    const baseSigInput: PanelRenderSignatureInput = {
      snap: full,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      sessionsScope: 'worktree',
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
    const liveSig1 = computePanelRenderSignature(baseSigInput)
    const fullDayCostBump: DashboardSnapshot = JSON.parse(JSON.stringify(full))
    fullDayCostBump.periods.all.day.tokens.costUsd = 12.34
    const liveSig2 = computePanelRenderSignature({ ...baseSigInput, snap: fullDayCostBump })
    assert.notEqual(liveSig1, liveSig2, 'Live tab render signature must change when Today KPI costUsd updates')

    const sessSig1 = computePanelRenderSignature({ ...baseSigInput, tab: 'sessions' })
    const fullModelBump: DashboardSnapshot = JSON.parse(JSON.stringify(full))
    fullModelBump.sessions[0].modelLabel = 'claude-opus-4-6'
    const sessSig2 = computePanelRenderSignature({ ...baseSigInput, tab: 'sessions', snap: fullModelBump })
    assert.notEqual(sessSig1, sessSig2, 'Sessions tab render signature must change when modelLabel updates')

    // R3 regression: Stats tab render signature must track TimeBucket.totalTokens, ModelSummaryRow.modelLabel, ProjectSummaryRow.label, and BotSummaryRow.label
    const statsBaseSnap: DashboardSnapshot = JSON.parse(JSON.stringify(full))
    statsBaseSnap.periods.all.day.buckets = [
      { key: '00', label: '00:00', startMs: now - 3600_000, endMs: now, totalTokens: 1000, costUsd: 0.1, byAgent: { claude: 1000, codex: 0, antigravity: 0, gemini: 0 } }
    ]
    statsBaseSnap.periods.all.day.byModel = [
      { modelLabel: 'claude-sonnet-4-6', providerLabel: 'Anthropic', agent: 'claude', sharePercent: 100, tokens: { input: 600, output: 400, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1000, costUsd: 0.1 }, tps: { liveTps: 0, avgTps: 10, peakTps: 10 } }
    ]
    statsBaseSnap.periods.all.day.byProject = [
      { projectKey: 'proj-a', label: 'Project A', sharePercent: 100, tokens: { input: 600, output: 400, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1000, costUsd: 0.1 }, sessionCount: 1 }
    ]
    statsBaseSnap.periods.all.day.byBot = [
      { botKey: '__manual__', label: 'Manual workspace', isManual: true, sharePercent: 100, tokens: { input: 600, output: 400, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1000, costUsd: 0.1 }, sessionCount: 1 }
    ]
    const statsSigBase = computePanelRenderSignature({ ...baseSigInput, tab: 'day', snap: statsBaseSnap })

    const statsBotRenamed: DashboardSnapshot = JSON.parse(JSON.stringify(statsBaseSnap))
    statsBotRenamed.periods.all.day.byBot![0].botKey = 'bot-alpha'
    statsBotRenamed.periods.all.day.byBot![0].label = 'Bot Alpha'
    assert.notEqual(
      statsSigBase,
      computePanelRenderSignature({ ...baseSigInput, tab: 'day', snap: statsBotRenamed }),
      'Stats signature must change when byBot label/botKey changes with identical totals'
    )

    const statsModelRenamed: DashboardSnapshot = JSON.parse(JSON.stringify(statsBaseSnap))
    statsModelRenamed.periods.all.day.byModel![0].modelLabel = 'claude-opus-4-6'
    assert.notEqual(
      statsSigBase,
      computePanelRenderSignature({ ...baseSigInput, tab: 'day', snap: statsModelRenamed }),
      'Stats signature must change when byModel modelLabel changes'
    )

    const statsProjRenamed: DashboardSnapshot = JSON.parse(JSON.stringify(statsBaseSnap))
    statsProjRenamed.periods.all.day.byProject![0].label = 'Project B'
    assert.notEqual(
      statsSigBase,
      computePanelRenderSignature({ ...baseSigInput, tab: 'day', snap: statsProjRenamed }),
      'Stats signature must change when byProject label changes'
    )

    const statsBucketChanged: DashboardSnapshot = JSON.parse(JSON.stringify(statsBaseSnap))
    statsBucketChanged.periods.all.day.buckets[0].totalTokens = 2000
    assert.notEqual(
      statsSigBase,
      computePanelRenderSignature({ ...baseSigInput, tab: 'day', snap: statsBucketChanged }),
      'Stats signature must change when TimeBucket.totalTokens changes'
    )
  })

  test('R2-8: Claude config dir rejects relative/root/homeDir/symlink-escape, isGenericTerminalTabLabel recognizes claude-agent-teams, and failed flush preserves dirty AGY delta', () => {
    clearAntigravitySummaryDbCache()
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r2-bounds-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const outsideDir = path.join(tmpRoot, 'outside-secret')
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true })
    fs.mkdirSync(orcaDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    try {
      const symlinkEscape = path.join(homeDir, 'escape-claude')
      fs.symlinkSync(outsideDir, symlinkEscape)
      fs.writeFileSync(
        path.join(orcaDir, 'claude-observed-config-dirs.json'),
        JSON.stringify(['relative/dir', '/', homeDir, symlinkEscape]),
        'utf8'
      )
      const discovered = discoverClaudeConfigHomes(homeDir, [orcaDir], 'relative-env')
      assert.equal(discovered.length, 1, `Only ~/.claude should survive boundary checks, got ${JSON.stringify(discovered)}`)
      assert.ok(discovered[0].endsWith('.claude'))

      assert.equal(isGenericTerminalTabLabel('claude-agent-teams'), true)

      // Failed diskCache.flush (memory-only) must NOT clear dirty AGY delta!
      const slotDir = path.join(orcaDir, 'agy-sessions', 'slot-flush-retry')
      writeAgySummaryDb(path.join(slotDir, 'conversation_summaries.db'), [
        { convId: 'conv-retry', title: 'Retry Title', wsPath: tmpRoot, updatedMs: Date.now() }
      ])
      readOrcaJournalIndex([orcaDir], homeDir, [tmpRoot])
      assert.equal(peekDirtyAntigravitySummaryDbEntries().upserts.length, 1)

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      const failingCache = new DiskIndexCache({ cacheDir: null }) // memory-only -> flush returns false
      const okFail = scanner.flushToDiskCache(failingCache, Date.now())
      assert.equal(okFail, false)
      assert.equal(
        peekDirtyAntigravitySummaryDbEntries().upserts.length,
        1,
        'Dirty AGY entries must NOT be lost when diskCache.flush() returns false'
      )

      const realCache = new DiskIndexCache({ cacheDir: path.join(tmpRoot, 'real-cache') })
      const okReal = scanner.flushToDiskCache(realCache, Date.now())
      assert.equal(okReal, true)
      assert.equal(
        peekDirtyAntigravitySummaryDbEntries().upserts.length,
        0,
        'Dirty AGY entries must be cleared after diskCache.flush() succeeds'
      )
      realCache.close()
    } finally {
      clearAntigravitySummaryDbCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R2-7b: view.set with only liveAgentKey switches from month to live and immediately posts live slice', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r2-viewset-livekey-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const wsPath = path.join(tmpRoot, 'ws')
    const cacheDir = path.join(tmpRoot, 'cache')
    fs.mkdirSync(wsPath, { recursive: true })
    const now = Date.now()
    const origHome = process.env.TOKEN_PULSE_HOME_DIR
    const origOrca = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    const origCache = process.env.TOKEN_PULSE_CACHE_DIR
    const origNeedsSync = PricingEngine.prototype.needsSync
    PricingEngine.prototype.needsSync = () => false
    try {
      process.env.TOKEN_PULSE_HOME_DIR = homeDir
      process.env.TOKEN_PULSE_ORCA_DATA_DIR = orcaDir
      process.env.TOKEN_PULSE_CACHE_DIR = cacheDir
      writeClaudeJsonl(
        path.join(homeDir, '.claude', 'projects', 'ws', 'sess-live-focus.jsonl'),
        'sess-live-focus',
        wsPath,
        [{ tsMs: now - 5_000, model: 'claude-sonnet-4-6', input: 1500, output: 500 }],
        now - 5_000
      )
      workerModule.setWorktreePsRunnerForTests(async () => ({ ok: true, result: { worktrees: [] } }))
      workerModule.setTabTitleRunnerForTests(async () => ({ ok: true, result: { visualLayouts: [] } }))
      workerModule.setQuotaEngineOptionsForTests({
        execCli: async () => '{}',
        warmupRetryDelaysMs: []
      })
      const host = mockHost({
        settings: { pricingSyncHours: 24, livePollSeconds: 10 },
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
              { id: 'ws-1', kind: 'worktree' as const, name: 'ws', project: 'demo', branch: 'main', path: wsPath, hostId: 'local' }
            ],
            truncated: false
          }),
          'workspace.readContext': () => ({
            workspaceId: 'ws-1',
            branch: 'main',
            displayName: 'ws',
            terminals: []
          }),
          'agents.list': () => ({ agents: [] }),
          'terminal.list': () => ({ terminals: [] })
        }
      })
      const worker = await mountWorker(workerModule, { host })
      try {
        // Start on 'month' tab
        await worker.request('dashboard.get', {
          forceScan: true,
          tab: 'month',
          scope: 'all',
          sourceFilter: 'all',
          sessionsScope: 'worktree'
        })
        const postsBefore = worker.posts.filter((e: any) => e.event === 'dashboard.updated').length

        // Call view.set with ONLY liveAgentKey (no explicit tab) -> must switch to 'live' AND push live slice immediately
        const res = await worker.request('view.set', { liveAgentKey: 'claude:sess-live-focus' })
        assert.equal(res.tab, 'live')
        const postsAfter = worker.posts.filter((e: any) => e.event === 'dashboard.updated')
        assert.ok(
          postsAfter.length > postsBefore,
          'view.set switching from month to live via liveAgentKey alone must push dashboard.updated live slice'
        )
        const lastPayload = postsAfter[postsAfter.length - 1].payload as DashboardSnapshot
        assert.ok(
          lastPayload.live.agents.some((a) => a.sessionKey === 'claude:sess-live-focus'),
          'Pushed live slice must contain the active live agent'
        )
      } finally {
        await worker.deactivate()
      }
    } finally {
      PricingEngine.prototype.needsSync = origNeedsSync
      workerModule.setWorktreePsRunnerForTests(null)
      workerModule.setTabTitleRunnerForTests(null)
      workerModule.setQuotaEngineOptionsForTests(null)
      if (origHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = origHome
      if (origOrca === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = origOrca
      if (origCache === undefined) delete process.env.TOKEN_PULSE_CACHE_DIR
      else process.env.TOKEN_PULSE_CACHE_DIR = origCache
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('PR-A + PR-B integration: SQLite WAL DiskIndexCache persists/purges Pi on enablePi:false, view slices keep dynamic quotas, and render signature tracks Pi + monthly quotas', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pra-prb-int-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaDir = path.join(tmpRoot, 'orca')
    const cacheDir = path.join(tmpRoot, 'cache')
    const wsPath = path.join(tmpRoot, 'ws-pi')
    fs.mkdirSync(wsPath, { recursive: true })
    const now = Date.now()
    const origHome = process.env.TOKEN_PULSE_HOME_DIR
    const origOrca = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    const origCache = process.env.TOKEN_PULSE_CACHE_DIR
    const origNeedsSync = PricingEngine.prototype.needsSync
    PricingEngine.prototype.needsSync = () => false
    try {
      process.env.TOKEN_PULSE_HOME_DIR = homeDir
      process.env.TOKEN_PULSE_ORCA_DATA_DIR = orcaDir
      process.env.TOKEN_PULSE_CACHE_DIR = cacheDir

      // Write a Pi v3 JSONL session
      const piFile = path.join(homeDir, '.pi', 'agent', 'sessions', '--ws-pi--', '2026-12-30T01-00-00-000Z_pi-sess-1.jsonl')
      fs.mkdirSync(path.dirname(piFile), { recursive: true })
      fs.writeFileSync(
        piFile,
        [
          JSON.stringify({ type: 'session', version: 3, id: 'pi-sess-1', timestamp: new Date(now - 20_000).toISOString(), cwd: wsPath }),
          JSON.stringify({
            type: 'message',
            id: 'pi-m1',
            timestamp: new Date(now - 10_000).toISOString(),
            message: {
              role: 'assistant',
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              usage: { input: 2000, output: 800, cacheRead: 100, cacheWrite: 0, totalTokens: 2900, cost: { total: 0.018 } }
            }
          })
        ].join('\n') + '\n',
        'utf8'
      )

      // 1. Direct DiskIndexCache round-trip for 'pi'
      const scanner1 = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      scanner1.scan({ now })
      assert.ok(scanner1.getSessions().some((s) => s.agent === 'pi' && s.sessionId === 'pi-sess-1'))
      const dc1 = new DiskIndexCache({ cacheDir })
      dc1.load(now - 65 * 86_400_000)
      assert.equal(dc1.getEngine(), 'sqlite')
      scanner1.markAllDiskEntriesDirty()
      assert.equal(scanner1.flushToDiskCache(dc1, now), true)
      dc1.close()

      const dc2 = new DiskIndexCache({ cacheDir })
      const loaded = dc2.load(now - 65 * 86_400_000)
      assert.ok(
        loaded.transcripts.some((t) => t.agent === 'pi' && t.filePath.endsWith('pi-sess-1.jsonl')),
        'SQLite WAL DiskIndexCache must persist and reload Pi transcript entries'
      )
      dc2.close()

      // 2. Worker settings enablePi: false must purge 'pi' from SQLite WAL on disk,
      // and view slices must preserve dynamic monthly-only providers (grok)
      workerModule.setWorktreePsRunnerForTests(async () => ({ ok: true, result: { worktrees: [] } }))
      workerModule.setTabTitleRunnerForTests(async () => ({ ok: true, result: { visualLayouts: [] } }))
      workerModule.setQuotaEngineOptionsForTests({
        execCli: async () => ({
          ok: true,
          result: {
            rateLimits: {
              grok: {
                status: 'ok',
                monthly: { usedPercent: 42, resetsAt: now + 86_400_000 }
              }
            }
          }
        }),
        warmupRetryDelaysMs: []
      })
      const host = mockHost({
        settings: { pricingSyncHours: 24, livePollSeconds: 10, enablePi: true },
        storage: {
          'pricingCatalog.v1': {
            version: 1,
            syncedAt: now,
            rates: { 'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }
          }
        },
        results: {
          'workspace.list': () => ({
            workspaces: [
              { id: 'ws-pi', kind: 'worktree' as const, name: 'ws-pi', project: 'demo', branch: 'main', path: wsPath, hostId: 'local' }
            ],
            truncated: false
          }),
          'workspace.readContext': () => ({
            workspaceId: 'ws-pi',
            branch: 'main',
            displayName: 'ws-pi',
            terminals: []
          }),
          'agents.list': () => ({ agents: [] }),
          'terminal.list': () => ({ terminals: [] })
        }
      })
      const worker = await mountWorker(workerModule, { host })
      try {
        await worker.request('quotas.refresh', {})
        const snapLive = (await worker.request('dashboard.get', {
          forceScan: true,
          tab: 'live',
          scope: 'all',
          sourceFilter: 'all',
          sessionsScope: 'worktree'
        })) as DashboardSnapshot
        const liveGrok = snapLive.quotas?.providers.find((p) => p.provider === 'grok')
        assert.ok(liveGrok, 'live view slice must contain dynamic grok provider')
        assert.equal(liveGrok.monthly?.usedPercent, 42)

        // Switch to quotas view slice and verify monthly/dynamic quota + signature sensitivity
        const snapQuotas = (await worker.request('dashboard.get', {
          forceScan: false,
          tab: 'quotas',
          scope: 'all',
          sourceFilter: 'all',
          sessionsScope: 'worktree'
        })) as DashboardSnapshot
        const quotasGrok = snapQuotas.quotas?.providers.find((p) => p.provider === 'grok')
        assert.ok(quotasGrok, 'quotas view slice must contain dynamic grok provider')
        assert.equal(quotasGrok.monthly?.usedPercent, 42)

        // 2b. Monthly-only provider consistency: Status Bar quota alert + Live Cockpit 30d label
        const monthlyAlertSnap = structuredClone(snapLive)
        const grokForAlert = monthlyAlertSnap.quotas!.providers.find((p) => p.provider === 'grok')!
        grokForAlert.monthly = { usedPercent: 90, resetsAt: now + 86_400_000, resetDescription: null }
        const alertRes = workerModule.evaluateStatusBarQuotaAlert(monthlyAlertSnap.quotas, 85)
        assert.equal(alertRes.severity, 'warn', 'Status bar alert must evaluate monthly-only provider >= alertPercent')
        assert.equal(alertRes.maxPercent, 90)
        assert.equal(alertRes.maxProviderLabel, 'Grok')
        assert.ok(
          alertRes.summaryParts.some((s) => s.includes('Grok 30d: 90%')),
          `Expected status bar tooltip to include "Grok 30d: 90%", got ${JSON.stringify(alertRes.summaryParts)}`
        )

        const resolvedLive = resolveLiveQuotaGaugeSource(monthlyAlertSnap, 'grok')
        assert.equal(resolvedLive.provider, 'grok')
        assert.equal(resolvedLive.q7Title, '30d', 'Live cockpit resolved source must carry q7Title="30d" for monthly-only provider')
        const drawnTexts: string[] = []
        const stubGrad = { addColorStop() {} }
        const stubCtx = {
          save() {},
          restore() {},
          scale() {},
          clearRect() {},
          fillRect() {},
          strokeRect() {},
          beginPath() {},
          closePath() {},
          moveTo() {},
          lineTo() {},
          arc() {},
          ellipse() {},
          roundRect() {},
          clip() {},
          fill() {},
          stroke() {},
          translate() {},
          rotate() {},
          setLineDash() {},
          createLinearGradient: () => stubGrad,
          createRadialGradient: () => stubGrad,
          createConicGradient: () => stubGrad,
          createPattern: () => null,
          measureText: (t: string) => ({ width: t.length * 6 }),
          strokeText() {},
          rect() {},
          quadraticCurveTo() {},
          bezierCurveTo() {},
          fillText: (t: string) => {
            drawnTexts.push(String(t))
          }
        }
        const stubCanvas = {
          width: 420,
          height: 150,
          clientWidth: 420,
          clientHeight: 150,
          getBoundingClientRect: () => ({ width: 420, height: 150 }),
          getContext: () => stubCtx
        } as unknown as HTMLCanvasElement
        const ctrl = createCockpitGaugeController({
          canvas: stubCanvas,
          mode: 'live',
          prefersReducedMotion: true,
          liveData: {
            q5Mode: resolvedLive.window5h.mode,
            q7Mode: resolvedLive.window7d.mode,
            q5LocalText: 'LOC',
            q7LocalText: 'LOC',
            q5SubText: '',
            q7SubText: '1d',
            q7Title: resolvedLive.q7Title,
            alertPercent: 85,
            liveCostText: '$0.00',
            todayCostText: '$0.00',
            avgTpsText: '0.0/s',
            peakTpsText: '0.0/s',
            activeTokensText: '0',
            activeAgentsText: '0 RUN',
            cacheHitText: '—',
            avgLabel: 'AVG',
            peakLabel: 'PEAK',
            liveCostLabel: 'LIVE',
            todayLabel: 'TODAY',
            tokensLabel: 'TOK',
            cacheLabel: 'CACHE',
            sparkline: []
          }
        })
        ctrl.setTargets({ tps: 0, q5: 0, q7: 90 })
        ctrl.renderNow()
        ctrl.dispose()
        assert.ok(drawnTexts.includes('30d'), `Live cockpit must draw "30d" sub-label for monthly-only provider, got ${JSON.stringify(drawnTexts)}`)
        assert.equal(drawnTexts.includes('7d'), false, 'Live cockpit must not mislabel monthly-only provider as "7d"')

        // 2c. Disabling all core quota providers must clear cached dynamic provider state & toStorableCache()
        const qe = new QuotaEngine({
          execCli: async () => ({
            ok: true,
            result: {
              rateLimits: {
                claude: { status: 'ok', session: { usedPercent: 10, resetsAt: now + 3600_000 } },
                grok: { status: 'ok', monthly: { usedPercent: 42, resetsAt: now + 86_400_000 } }
              }
            }
          }),
          warmupRetryDelaysMs: []
        })
        await qe.refresh(true, now)
        assert.ok(qe.toStorableCache()?.providers.some((p) => p.provider === 'grok'))
        qe.setDisabledProviders(['codex', 'antigravity', 'claude'])
        assert.equal(qe.toStorableCache(), null, 'toStorableCache() must return null when all core providers are disabled')
        // Re-enabling a core provider before refresh must report loading (not stale live + stale grok)
        qe.setDisabledProviders(['codex', 'antigravity'])
        const snapAfterReenable = qe.getSnapshot([], undefined, now + 1000)
        assert.equal(snapAfterReenable.source, 'loading')
        assert.equal(
          snapAfterReenable.providers.some((p) => p.provider === 'grok'),
          false,
          'Stale dynamic provider must not flash after disabling all core providers and re-enabling one'
        )

        // 3. computePanelRenderSignature reacts to b.byAgent.pi and p.monthly?.usedPercent
        const daySnap = (await worker.request('dashboard.get', {
          forceScan: false,
          tab: 'day',
          scope: 'all',
          sourceFilter: 'all',
          sessionsScope: 'worktree'
        })) as DashboardSnapshot
        const snapWithPi = structuredClone(daySnap)
        snapWithPi.periods.all.day.buckets = [
          {
            key: 'b0',
            label: '00:00',
            startMs: now - 3600_000,
            endMs: now,
            totalTokens: 100,
            costUsd: 0.01,
            byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0, pi: 100 }
          }
        ]
        const snapWithPi2 = structuredClone(snapWithPi)
        snapWithPi2.periods.all.day.buckets[0].byAgent.pi = 250
        const baseInput: PanelRenderSignatureInput = {
          snap: snapWithPi,
          tab: 'day',
          scope: 'all',
          sourceFilter: 'all',
          sessionsScope: 'worktree',
          sessionsSort: 'newest',
          statsBreakdown: 'agent',
          locale: 'en',
          theme: 'orca',
          isRefreshing: false,
          isRefreshingQuotas: false,
          quotasError: null,
          quotasRevision: 0,
          selectedLiveAgentKey: null,
          liveBotFilter: { kind: 'all' },
          collapsedGroups: {},
          themeMenuOpen: false
        }
        assert.notEqual(
          computePanelRenderSignature({ ...baseInput, snap: snapWithPi }),
          computePanelRenderSignature({ ...baseInput, snap: snapWithPi2 }),
          'computePanelRenderSignature must detect byAgent.pi bucket changes'
        )
        const qSnap1 = structuredClone(snapQuotas)
        qSnap1.quotas = {
          ...(qSnap1.quotas ?? { fetchedAt: now, source: 'live', providers: [] }),
          providers: [
            {
              provider: 'grok',
              label: 'Grok',
              status: 'ok',
              source: 'orca',
              accountEmail: null,
              plan: 'SuperGrok',
              session: null,
              weekly: null,
              monthly: { usedPercent: 20, resetsAt: now + 86_400_000, resetDescription: null },
              resetCredits: null,
              pools: [],
              accounts: [],
              local: {
                window5h: { totalTokens: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, turnCount: 0, rateLimitHits: null },
                window7d: { totalTokens: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, turnCount: 0, rateLimitHits: null },
                cacheHitRate7d: null
              },
              error: null
            }
          ]
        }
        const qSnap2 = structuredClone(qSnap1)
        qSnap2.quotas!.providers[0].monthly!.usedPercent = 55
        assert.notEqual(
          computePanelRenderSignature({ ...baseInput, tab: 'quotas', snap: qSnap1 }),
          computePanelRenderSignature({ ...baseInput, tab: 'quotas', snap: qSnap2 }),
          'computePanelRenderSignature must detect monthly quota percent changes'
        )
      } finally {
        await worker.deactivate()
      }

      // 4. Mounting worker with enablePi: false immediately purges Pi rows from SQLite WAL DiskIndexCache
      const hostDisabled = mockHost({
        settings: { pricingSyncHours: 24, livePollSeconds: 10, enablePi: false },
        storage: {
          'pricingCatalog.v1': {
            version: 1,
            syncedAt: now,
            rates: { 'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }
          }
        },
        results: {
          'workspace.list': () => ({
            workspaces: [
              { id: 'ws-pi', kind: 'worktree' as const, name: 'ws-pi', project: 'demo', branch: 'main', path: wsPath, hostId: 'local' }
            ],
            truncated: false
          }),
          'workspace.readContext': () => ({
            workspaceId: 'ws-pi',
            branch: 'main',
            displayName: 'ws-pi',
            terminals: []
          }),
          'agents.list': () => ({ agents: [] }),
          'terminal.list': () => ({ terminals: [] })
        }
      })
      const workerDisabled = await mountWorker(workerModule, { host: hostDisabled })
      try {
        const snapDisabled = (await workerDisabled.request('dashboard.get', {
          forceScan: true,
          tab: 'day',
          scope: 'all',
          sourceFilter: 'all',
          sessionsScope: 'worktree'
        })) as DashboardSnapshot
        assert.ok(snapDisabled.disabledAgents?.includes('pi'))
      } finally {
        await workerDisabled.deactivate()
      }
      const dcVerify = new DiskIndexCache({ cacheDir })
      try {
        const afterPurge = dcVerify.load(now - 65 * 86_400_000)
        assert.equal(
          afterPurge.transcripts.some((t) => t.agent === 'pi'),
          false,
          'Disabling enablePi must immediately purge Pi rows from SQLite WAL DiskIndexCache'
        )
      } finally {
        dcVerify.close()
      }
    } finally {
      PricingEngine.prototype.needsSync = origNeedsSync
      workerModule.setWorktreePsRunnerForTests(null)
      workerModule.setTabTitleRunnerForTests(null)
      workerModule.setQuotaEngineOptionsForTests(null)
      if (origHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = origHome
      if (origOrca === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = origOrca
      if (origCache === undefined) delete process.env.TOKEN_PULSE_CACHE_DIR
      else process.env.TOKEN_PULSE_CACHE_DIR = origCache
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
