import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { assert, describe, test } from 'orca/testing'
import {
  clearAntigravitySummaryDbCache,
  getAntigravitySummaryDbCacheStats,
  readOrcaJournalIndex
} from './journal'
import { applyAntigravityLines, createEmptySessionState } from './parsers'
import {
  inferSourceDirKind,
  MAX_HISTORICAL_CACHE_BYTES,
  ORCA_STORAGE_VALUE_MAX_BYTES,
  TranscriptScanner
} from './scanner'
import { createHistoricalCachePersister } from './worker'

const ORCA_STORAGE_VALUE_LIMIT_BYTES = 262_144

type TestSqliteHandle = {
  exec(sql: string): void
  prepare(sql: string): { run(...args: unknown[]): void }
  close(): void
}

function openWritableTestSqlite(dbPath: string): TestSqliteHandle {
  const req = createRequire(import.meta.url)
  const sqliteMod = req('node:sqlite') as {
    Database?: new (p: string) => TestSqliteHandle
    DatabaseSync?: new (p: string) => TestSqliteHandle
  }
  const Ctor = sqliteMod.Database ?? sqliteMod.DatabaseSync
  if (!Ctor) throw new Error('node:sqlite constructor unavailable')
  return new Ctor(dbPath)
}

function writeSummaryDb(
  dbPath: string,
  rows: Array<{
    conversation_id: string
    title: string
    agent_name?: string | null
    workspace_uris?: string
    last_modified_time: string
    parent_conversation_id?: string
    nesting_depth?: number
  }>
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = openWritableTestSqlite(dbPath)
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, agent_name TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)'
    )
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, agent_name, workspace_uris, last_modified_time, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    for (const r of rows) {
      stmt.run(
        r.conversation_id,
        r.title,
        r.agent_name ?? null,
        r.workspace_uris ?? '[]',
        r.last_modified_time,
        r.parent_conversation_id ?? '',
        r.nesting_depth ?? 0
      )
    }
  } finally {
    db.close()
  }
}

function writeAgTranscript(
  filePath: string,
  options: {
    tsIso: string
    model?: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    userPrompt?: string
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: options.tsIso,
      content: options.userPrompt ?? 'Inspect token pulse status'
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: options.tsIso,
      model: options.model ?? 'gemini-4-neon-high',
      input_tokens: options.inputTokens,
      cache_read_tokens: options.cacheReadTokens ?? 0,
      output_tokens: options.outputTokens
    })
  ]
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
}

describe('P0: Orca 1.4.296 agy-sessions discovery, provenance, journal & label sanitization', () => {
  test('TranscriptScanner discovers agy-sessions and cross-drive fallback transcripts, classifies as orca-managed, and aggregates tokens', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-sessions-scan-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const now = Date.now()
      const tsIso = new Date(now - 5_000).toISOString()

      // 1. Primary Orca 1.4.296 per-session slot: <orcaDir>/agy-sessions/<hash>/brain/<convId>/.system_generated/logs/transcript.jsonl
      const primaryTranscript = path.join(
        orcaDir,
        'agy-sessions',
        '367b3d963e502fa056cbf9ca1211ba1d',
        'brain',
        '3f3fbe8a-929c-4e35-bdf5-118f81f44ab5',
        '.system_generated',
        'logs',
        'transcript.jsonl'
      )
      writeAgTranscript(primaryTranscript, {
        tsIso,
        inputTokens: 40_000,
        outputTokens: 1_200,
        cacheReadTokens: 120_000
      })

      // 2. Cross-drive fallback slot: <homeDir>/.gemini/antigravity-cli/sessions/<hash>/brain/<convId>/.system_generated/logs/transcript.jsonl
      const fallbackTranscript = path.join(
        homeDir,
        '.gemini',
        'antigravity-cli',
        'sessions',
        'aece05ea3e46408681000a4f4a615ce7',
        'brain',
        'eac09e2e-300e-4cf7-9570-c6433ae83486',
        '.system_generated',
        'logs',
        'transcript.jsonl'
      )
      writeAgTranscript(fallbackTranscript, {
        tsIso,
        inputTokens: 20_000,
        outputTokens: 800,
        cacheReadTokens: 50_000
      })

      // Stray non-directory file inside agy-sessions must be ignored safely
      fs.writeFileSync(path.join(orcaDir, 'agy-sessions', '.DS_Store'), 'junk', 'utf8')

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })

      const primary = sessions.find(
        (s) => s.sessionId === '3f3fbe8a-929c-4e35-bdf5-118f81f44ab5'
      )
      const fallback = sessions.find(
        (s) => s.sessionId === 'eac09e2e-300e-4cf7-9570-c6433ae83486'
      )

      assert.ok(primary, 'Expected primary agy-sessions transcript to be discovered')
      assert.ok(fallback, 'Expected cross-drive sessions fallback transcript to be discovered')
      assert.equal(primary!.provenanceSignals?.sourceDirKind, 'orca-managed')
      assert.equal(fallback!.provenanceSignals?.sourceDirKind, 'orca-managed')

      const primaryTurn = Array.from(primary!.turnsByKey.values())[0]
      assert.equal(primaryTurn.input, 40_000)
      assert.equal(primaryTurn.output, 1_200)
      assert.equal(primaryTurn.cacheRead, 120_000)

      const fallbackTurn = Array.from(fallback!.turnsByKey.values())[0]
      assert.equal(fallbackTurn.input, 20_000)
      assert.equal(fallbackTurn.output, 800)
      assert.equal(fallbackTurn.cacheRead, 50_000)

      // When antigravity is disabled, agy-sessions slots must NOT be scanned
      const disabledScanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      disabledScanner.setDisabledAgents(new Set(['antigravity']))
      assert.equal(disabledScanner.scan({ forceFullDiscovery: true, now }).length, 0)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('inferSourceDirKind classifies /agy-sessions/ and /antigravity-cli/sessions/<slot>/brain/ as orca-managed without orcaAppDirs and avoids false positives', () => {
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/Library/Application Support/orca/agy-sessions/367b3d96/brain/3f3f/.system_generated/logs/transcript.jsonl'
      ),
      'orca-managed'
    )
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions\\367b3d96\\brain\\3f3f\\.system_generated\\logs\\transcript.jsonl'
      ),
      'orca-managed'
    )
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/.gemini/antigravity-cli/sessions/367b3d96/brain/3f3f/.system_generated/logs/transcript.jsonl',
        '/Users/alice'
      ),
      'orca-managed'
    )
    // Regular external CLI and IDE directories must remain agy-cli / agy-ide
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/.gemini/antigravity-cli/brain/3f3f/.system_generated/logs/transcript.jsonl',
        '/Users/alice'
      ),
      'agy-cli'
    )
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/.gemini/antigravity/brain/3f3f/.system_generated/logs/transcript.jsonl',
        '/Users/alice'
      ),
      'agy-ide'
    )
    // Unrelated external path containing "sessions" must NOT be misclassified as orca-managed
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/projects/sessions/abc/brain/3f3f/transcript.jsonl',
        '/Users/alice'
      ),
      'unknown'
    )
  })

  test('readOrcaJournalIndex reads agy-sessions conversation_summaries.db and picks newest last_modified_time across slots', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-journal-merge-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const now = Date.UTC(2026, 11, 8, 3, 40, 0)
      const wsPath = path.join(tmpRoot, 'workspaces', 'token-pulse')
      fs.mkdirSync(wsPath, { recursive: true })

      // Slot A (sorted earlier lexicographically): has NEWER title for conv-1 and OLDER inherited row for conv-2
      writeSummaryDb(
        path.join(orcaDir, 'agy-sessions', 'aaaa1111', 'conversation_summaries.db'),
        [
          {
            conversation_id: 'conv-1',
            title: 'Token Pulse Plugin Investigation',
            workspace_uris: JSON.stringify([`file://${wsPath}`]),
            last_modified_time: new Date(now).toISOString()
          },
          {
            conversation_id: 'conv-2',
            title: 'Stale Inherited Title',
            workspace_uris: JSON.stringify(['file:///stale/path']),
            last_modified_time: new Date(now - 3600_000).toISOString()
          }
        ]
      )

      // Slot B (sorted later lexicographically): has OLDER inherited row for conv-1 and NEWER title for conv-2
      writeSummaryDb(
        path.join(orcaDir, 'agy-sessions', 'zzzz9999', 'conversation_summaries.db'),
        [
          {
            conversation_id: 'conv-1',
            title: 'Old Inherited Slot Title',
            workspace_uris: JSON.stringify(['file:///old/path']),
            last_modified_time: new Date(now - 60_000).toISOString()
          },
          {
            conversation_id: 'conv-2',
            title: 'Fresh Slot B Title',
            workspace_uris: JSON.stringify([`file://${wsPath}`]),
            last_modified_time: new Date(now + 10_000).toISOString()
          }
        ]
      )

      const journal = readOrcaJournalIndex([orcaDir], homeDir, [wsPath])
      const s1 = journal.antigravitySummaries?.get('conv-1')
      const s2 = journal.antigravitySummaries?.get('conv-2')

      assert.ok(s1, 'Expected conv-1 from agy-sessions conversation_summaries.db')
      assert.equal(s1!.title, 'Token Pulse Plugin Investigation')
      assert.equal(s1!.workspacePath, wsPath)

      assert.ok(s2, 'Expected conv-2 from agy-sessions conversation_summaries.db')
      assert.equal(s2!.title, 'Fresh Slot B Title')
      assert.equal(s2!.workspacePath, wsPath)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('readOrcaJournalIndex caches conversation_summaries.db by mtimeMs + size, invalidates on update, and prunes deleted slots', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-journal-cache-'))
    clearAntigravitySummaryDbCache()
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const now = Date.UTC(2026, 11, 8, 3, 50, 0)

      const slotADir = path.join(orcaDir, 'agy-sessions', 'slot-a')
      const slotBDir = path.join(orcaDir, 'agy-sessions', 'slot-b')
      const dbA = path.join(slotADir, 'conversation_summaries.db')
      const dbB = path.join(slotBDir, 'conversation_summaries.db')

      writeSummaryDb(dbA, [
        {
          conversation_id: 'conv-a',
          title: 'Initial Title A',
          last_modified_time: new Date(now).toISOString()
        }
      ])
      writeSummaryDb(dbB, [
        {
          conversation_id: 'conv-b',
          title: 'Initial Title B',
          last_modified_time: new Date(now).toISOString()
        }
      ])

      // 1st read: both DBs are cold misses
      const j1 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j1.antigravitySummaries?.get('conv-a')?.title, 'Initial Title A')
      assert.equal(j1.antigravitySummaries?.get('conv-b')?.title, 'Initial Title B')
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 2, hits: 0, misses: 2 })

      // 2nd read with unchanged files: 2 cache hits, 0 new SQLite opens
      const j2 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j2.antigravitySummaries?.get('conv-a')?.title, 'Initial Title A')
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 2, hits: 2, misses: 2 })

      // Update slot A DB (changes size/mtimeMs): 1 miss (slot A) + 1 hit (slot B)
      writeSummaryDb(dbA, [
        {
          conversation_id: 'conv-a',
          title: 'Updated Title A After Turn Two',
          last_modified_time: new Date(now + 10_000).toISOString()
        }
      ])
      const bumpedSec = Math.floor(Date.now() / 1000) + 5
      ;(fs as unknown as { utimesSync(p: string, a: number, m: number): void }).utimesSync(
        dbA,
        bumpedSec,
        bumpedSec
      )
      const j3 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j3.antigravitySummaries?.get('conv-a')?.title, 'Updated Title A After Turn Two')
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 2, hits: 3, misses: 3 })

      // Remove slot B completely: cache must prune deleted slot B and keep slot A hit
      fs.rmSync(slotBDir, { recursive: true, force: true })
      const j4 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j4.antigravitySummaries?.get('conv-a')?.title, 'Updated Title A After Turn Two')
      assert.equal(j4.antigravitySummaries?.has('conv-b'), false)
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 1, hits: 4, misses: 3 })
    } finally {
      clearAntigravitySummaryDbCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('applyAntigravityLines sanitizes agy-sessions and cross-drive sessions scratch paths in background task labels', () => {
    const state = createEmptySessionState(
      'bg-sanitize-1',
      'antigravity',
      '/Users/alice/Library/Application Support/orca/agy-sessions/367b3d96/brain/bg-sanitize-1/.system_generated/logs/transcript.jsonl'
    )
    const now = Date.UTC(2026, 11, 8, 3, 45, 0)
    applyAntigravityLines(state, [
      JSON.stringify({
        step_index: 5,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now).toISOString(),
        content:
          'Tool is running as a background task with task id: ag-bg/cmd-1\n' +
          'Task Description: python3 "/Users/alice/Library/Application Support/orca/agy-sessions/367b3d96/brain/bg-sanitize-1/scratch/probe.py" --flag'
      }),
      JSON.stringify({
        step_index: 6,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now + 1000).toISOString(),
        content:
          'Tool is running as a background task with task id: ag-bg/cmd-2\n' +
          'Task Description: bash /Users/alice/.gemini/antigravity-cli/sessions/aece05ea/brain/bg-sanitize-1/scratch/check.sh'
      }),
      JSON.stringify({
        step_index: 7,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now + 2000).toISOString(),
        content:
          'Tool is running as a background task with task id: ag-bg/cmd-3\n' +
          'Task Description: node /home/bob/.config/orca/agy-sessions/deadbeef/brain/bg-sanitize-1/scratch/worker.mjs'
      })
    ])

    const t1 = state.activeBackgroundTasks?.get('ag-bg/cmd-1')
    const t2 = state.activeBackgroundTasks?.get('ag-bg/cmd-2')
    const t3 = state.activeBackgroundTasks?.get('ag-bg/cmd-3')
    assert.ok(t1, 'Expected background task ag-bg/cmd-1')
    assert.ok(t2, 'Expected background task ag-bg/cmd-2')
    assert.ok(t3, 'Expected background task ag-bg/cmd-3')
    assert.equal(t1!.label, 'python3 "scratch/probe.py" --flag')
    assert.equal(t2!.label, 'bash scratch/check.sh')
    assert.equal(t3!.label, 'node scratch/worker.mjs')
  })
})

describe('P1: historicalSessions.v7 UTF-8 byte cap strictly below Orca 256 KiB host limit', () => {
  test('MAX_HISTORICAL_CACHE_BYTES is strictly below 262,144 bytes and Chinese UTF-8 titles never exceed cap', () => {
    assert.equal(ORCA_STORAGE_VALUE_MAX_BYTES, ORCA_STORAGE_VALUE_LIMIT_BYTES)
    assert.ok(
      MAX_HISTORICAL_CACHE_BYTES < ORCA_STORAGE_VALUE_LIMIT_BYTES,
      `MAX_HISTORICAL_CACHE_BYTES (${MAX_HISTORICAL_CACHE_BYTES}) must be < ${ORCA_STORAGE_VALUE_LIMIT_BYTES}`
    )

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hist-utf8-cap-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const now = Date.UTC(2026, 11, 8, 4, 0, 0)
      const archivedTs = now - 2 * 86_400_000

      // Populate 450 archived sessions with multi-byte UTF-8 Chinese titles & paths (> 300 KiB raw)
      const files: Record<string, any> = {}
      for (let i = 0; i < 450; i++) {
        const fp = `/Users/测试用户/项目工作区/历史会话记录_${String(i).padStart(4, '0')}_中文路径验证.jsonl`
        files[fp] = {
          sessionId: `cn-session-${i}`,
          agent: 'antigravity',
          sizeBytes: 12_345,
          mtimeMs: archivedTs - i * 60_000,
          updatedAtMs: archivedTs - i * 60_000,
          cwd: '/Users/测试用户/项目工作区/令牌脉冲监控插件',
          titleHint: `排查本机令牌脉冲插件状态异常与历史缓存超限问题_${i}_中文标题三字节测试`,
          latestModel: 'gemini-4-neon-high',
          orcaObs: 1,
          turns: Array.from({ length: 6 }, (_, j) => ({
            k: `ag-step-${j * 2}`,
            ts: archivedTs - i * 60_000 - j * 5_000,
            in: 20_000 + j,
            out: 600 + j,
            cr: 80_000,
            tot: 100_600 + 2 * j,
            dur: 4,
            tps: 150
          }))
        }
      }

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner.hydrateHistoricalCache({
        files,
        observedOrca: ['antigravity:live-today-1', 'codex:live-today-2']
      })
      scanner.markHistoricalCacheDirty()

      const payload = scanner.consumeHistoricalCacheSnapshot(now)
      assert.ok(payload, 'Expected non-null historical cache payload')
      const actualUtf8Bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
      assert.ok(
        actualUtf8Bytes <= MAX_HISTORICAL_CACHE_BYTES,
        `Serialized UTF-8 bytes (${actualUtf8Bytes}) exceeded MAX_HISTORICAL_CACHE_BYTES (${MAX_HISTORICAL_CACHE_BYTES})`
      )
      assert.ok(
        actualUtf8Bytes < ORCA_STORAGE_VALUE_LIMIT_BYTES,
        `Serialized UTF-8 bytes (${actualUtf8Bytes}) must stay strictly below Orca 256 KiB limit (${ORCA_STORAGE_VALUE_LIMIT_BYTES})`
      )
      // Must preserve observedOrca and substantial number of newest archived files
      assert.ok(payload!.observedOrca?.includes('antigravity:live-today-1'))
      assert.ok(Object.keys(payload!.files).length >= 50, 'Expected newest archived files preserved under cap')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('createHistoricalCachePersister applies exponential backoff on transient failures, logs sanitized errors, and resets on recovery', async () => {
    let clock = 1_000_000
    let dirty = true
    let writeCalls = 0
    let failRemaining = 2
    let legacyCleaned = 0
    const logs: string[] = []
    const payload = { files: { '/a.jsonl': { sessionId: 's1', turns: [] } } }

    const persister = createHistoricalCachePersister({
      hasDirty: () => dirty,
      consumeSnapshot: () => {
        if (!dirty) return null
        dirty = false
        return payload
      },
      markDirty: () => {
        dirty = true
      },
      writeStorage: async () => {
        writeCalls++
        if (failRemaining > 0) {
          failRemaining--
          throw new Error('EIO: temporary write error at /Users/alice/secret-path')
        }
      },
      cleanupLegacy: () => {
        legacyCleaned++
      },
      log: (msg) => logs.push(msg),
      now: () => clock,
      minIntervalMs: 30_000,
      baseBackoffMs: 60_000,
      maxBackoffMs: 30 * 60_000,
      maxIdenticalFailures: 3
    })

    // Attempt 1 fails -> backoff 60s, logs sanitized error with byte size
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 1)
    assert.equal(dirty, true)
    assert.equal(logs.length, 1)
    assert.ok(logs[0].includes('historicalSessions.v7 persist failed'))
    assert.ok(logs[0].includes('B, attempt 1, retry in 60s'))
    assert.ok(!logs[0].includes('/Users/alice'), 'Home path must be sanitized in error log')
    assert.ok(logs[0].includes('<home>'))

    // At +35s (inside 60s backoff window): must NOT retry
    clock += 35_000
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 1)

    // At +60s total: Attempt 2 fails -> backoff doubles to 120s, log rate-limited (same msg)
    clock += 25_000
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 2)
    assert.equal(persister.getState().consecutiveFailures, 2)
    assert.equal(persister.getState().backoffUntilMs, clock + 120_000)
    assert.equal(logs.length, 1, 'Identical transient error should not spam logs')

    // At +90s (inside 120s backoff): must NOT retry
    clock += 90_000
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 2)

    // At +120s total: Attempt 3 succeeds -> resets failure state and cleans legacy v6 key
    clock += 30_000
    assert.equal(await persister.flush(), true)
    assert.equal(writeCalls, 3)
    assert.equal(legacyCleaned, 1)
    assert.equal(persister.getState().consecutiveFailures, 0)
    assert.equal(persister.getState().backoffUntilMs, 0)
    assert.equal(persister.getState().trippedPayloadHash, null)
  })

  test('createHistoricalCachePersister immediately trips circuit breaker on host size-limit error and resumes only when payload changes', async () => {
    let clock = 2_000_000
    let dirty = true
    let writeCalls = 0
    let shouldFail = true
    let version = 1
    const logs: string[] = []

    const persister = createHistoricalCachePersister({
      hasDirty: () => dirty,
      consumeSnapshot: () => {
        if (!dirty) return null
        dirty = false
        return { files: { [`/s${version}.jsonl`]: { sessionId: `s${version}`, turns: [] } } }
      },
      markDirty: () => {
        dirty = true
      },
      writeStorage: async () => {
        writeCalls++
        if (shouldFail) throw new Error('value exceeds 262144 bytes')
      },
      log: (msg) => logs.push(msg),
      now: () => clock,
      minIntervalMs: 30_000,
      baseBackoffMs: 60_000
    })

    // First failure is a permanent host limit error -> trips circuit immediately, does NOT re-dirty
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 1)
    assert.equal(dirty, false, 'Permanent limit failure must not re-dirty identical payload')
    assert.ok(persister.getState().trippedPayloadHash !== null)
    assert.equal(logs.length, 1)
    assert.ok(logs[0].includes('circuit open until data changes'))

    // Even if forced later with the exact same payload hash, circuit stays open (0 extra writes)
    clock += 120_000
    dirty = true
    assert.equal(await persister.flush(true), false)
    assert.equal(writeCalls, 1)

    // Once genuinely new scanner data changes the payload hash, flush resumes and succeeds
    version = 2
    shouldFail = false
    dirty = true
    clock += 120_000
    assert.equal(await persister.flush(), true)
    assert.equal(writeCalls, 2)
    assert.equal(persister.getState().trippedPayloadHash, null)
    assert.equal(persister.getState().consecutiveFailures, 0)
  })
})
