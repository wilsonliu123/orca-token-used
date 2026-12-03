import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildDashboardSnapshot,
  type KnownOrcaWorkspace,
  type WorkspaceRuntimeContext
} from './aggregator'
import type { JournalIndex } from './journal'
import {
  renderDashboardShellHtml,
  patchLiveDetailProvenanceSlot
} from './panel/app'
import { getMessages, type SupportedLocale } from './panel/i18n'
import { PricingEngine } from './pricing'
import type { DashboardSnapshot, PeriodSummary, ProvenanceSummary } from './protocol'
import { HISTORICAL_CACHE_STORAGE_KEY, TranscriptScanner } from './scanner'
import * as workerModule from './worker'

function emptyJournal(): JournalIndex {
  return { byNativeId: new Map(), accountHomes: new Map() }
}

function writeCodexRollout(
  filePath: string,
  opts: {
    sessionId: string
    originator?: string
    source?: unknown
    cwd?: string
    tsIso: string
    inputTokens?: number
    outputTokens?: number
    model?: string
    userText?: string
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const metaPayload: Record<string, unknown> = {
    id: opts.sessionId
  }
  if (opts.cwd !== undefined) metaPayload.cwd = opts.cwd
  if (opts.originator !== undefined) metaPayload.originator = opts.originator
  if (opts.source !== undefined) metaPayload.source = opts.source

  const lines = [
    JSON.stringify({ timestamp: opts.tsIso, type: 'session_meta', payload: metaPayload }),
    JSON.stringify({
      timestamp: opts.tsIso,
      type: 'turn_context',
      payload: { model: opts.model ?? 'gpt-5.4', ...(opts.cwd ? { cwd: opts.cwd } : {}) }
    })
  ]
  if (opts.userText) {
    lines.push(
      JSON.stringify({
        timestamp: opts.tsIso,
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: opts.userText }] }
      })
    )
  }
  const input = opts.inputTokens ?? 2000
  const output = opts.outputTokens ?? 500
  lines.push(
    JSON.stringify({
      timestamp: opts.tsIso,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { total_tokens: input + output },
          last_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            output_tokens: output,
            reasoning_output_tokens: 0
          }
        }
      }
    }),
    JSON.stringify({
      timestamp: opts.tsIso,
      type: 'event_msg',
      payload: { type: 'task_complete' }
    })
  )
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
}

function writeAntigravityTranscript(
  filePath: string,
  opts: {
    tsStartIso: string
    tsEndIso: string
    userContent: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      source: 'USER',
      created_at: opts.tsStartIso,
      content: opts.userContent
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: opts.tsEndIso,
      model: opts.model ?? 'gemini-3-pro',
      input_tokens: opts.inputTokens ?? 3000,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: opts.outputTokens ?? 800,
      thoughts_tokens: 0,
      tool_calls: []
    })
  ]
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
}

function writeClaudeTranscript(
  filePath: string,
  opts: {
    sessionId: string
    cwd?: string
    entrypoint?: string
    tsStartIso: string
    tsEndIso: string
    userText?: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const userObj: Record<string, unknown> = {
    type: 'user',
    sessionId: opts.sessionId,
    uuid: `${opts.sessionId}-u1`,
    timestamp: opts.tsStartIso,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.entrypoint ? { entrypoint: opts.entrypoint } : {}),
    message: { role: 'user', content: opts.userText ?? 'Fix the login flow' }
  }
  const asstObj: Record<string, unknown> = {
    type: 'assistant',
    sessionId: opts.sessionId,
    uuid: `${opts.sessionId}-a1`,
    timestamp: opts.tsEndIso,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.entrypoint ? { entrypoint: opts.entrypoint } : {}),
    message: {
      id: `${opts.sessionId}-msg1`,
      model: opts.model ?? 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Done.' }],
      usage: {
        input_tokens: opts.inputTokens ?? 4000,
        output_tokens: opts.outputTokens ?? 1000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0
      }
    }
  }
  fs.writeFileSync(filePath, `${JSON.stringify(userObj)}\n${JSON.stringify(asstObj)}\n`, 'utf8')
}

function writeGeminiSession(
  filePath: string,
  opts: {
    sessionId: string
    cwd?: string
    tsStartIso: string
    tsEndIso: string
    userText?: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const doc = {
    sessionId: opts.sessionId,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    startTime: opts.tsStartIso,
    lastUpdated: opts.tsEndIso,
    messages: [
      { type: 'user', timestamp: opts.tsStartIso, content: opts.userText ?? 'Explain this file' },
      {
        id: `${opts.sessionId}-g1`,
        type: 'gemini',
        timestamp: opts.tsEndIso,
        model: opts.model ?? 'gemini-2.5-pro',
        tokens: {
          input: opts.inputTokens ?? 1500,
          cached: 0,
          output: opts.outputTokens ?? 400,
          thoughts: 0
        }
      }
    ]
  }
  fs.writeFileSync(filePath, JSON.stringify(doc), 'utf8')
}

function assertProvenanceConservation(
  label: string,
  totalTokens: number,
  totalCostUsd: number,
  prov: ProvenanceSummary | undefined
): void {
  assert.ok(prov, `${label}: provenance summary must be defined`)
  const bucketTokSum = prov.orca.tokens + prov.external.tokens + prov.cli.tokens
  assert.equal(bucketTokSum, totalTokens, `${label}: bucket tokens must sum to total`)
  const bucketCostSum = +(prov.orca.costUsd + prov.external.costUsd + prov.cli.costUsd).toFixed(6)
  assert.equal(bucketCostSum, +totalCostUsd.toFixed(6), `${label}: bucket costUsd must sum to total`)

  const clients = prov.clients ?? []
  const clientTokSum = clients.reduce((sum, c) => sum + c.tokens, 0)
  assert.equal(clientTokSum, totalTokens, `${label}: client tokens must sum to total`)
  const clientCostSum = +clients.reduce((sum, c) => sum + c.costUsd, 0).toFixed(6)
  assert.equal(clientCostSum, +totalCostUsd.toFixed(6), `${label}: client costUsd must sum to total`)
}

function assertPeriodConservation(label: string, period: PeriodSummary): void {
  assertProvenanceConservation(`${label}.total`, period.tokens.total, period.tokens.costUsd, period.provenance)
  for (const row of period.byAgent) {
    assertProvenanceConservation(`${label}.byAgent.${row.agent}`, row.tokens.total, row.tokens.costUsd, row.provenance)
  }
  for (const row of period.byModel ?? []) {
    assertProvenanceConservation(`${label}.byModel.${row.modelLabel}`, row.tokens.total, row.tokens.costUsd, row.provenance)
  }
  for (const row of period.byProject ?? []) {
    assertProvenanceConservation(`${label}.byProject.${row.projectKey}`, row.tokens.total, row.tokens.costUsd, row.provenance)
  }
}

describe('Usage Source Provenance Attribution (Option 2)', () => {
  test('1. Codex hardlink trap + originator classification (Codex Desktop, orca_desktop, VS Code, external GUI, CLI)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-codex-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaAppDir = path.join(tmpRoot, 'orca-app')
      const managedRepo = path.join(tmpRoot, 'projects', 'app-a')
      const unregisteredRepo = path.join(tmpRoot, 'other', 'side-project')
      const orcaWorktreeRepo = path.join(homeDir, 'orca', 'workspaces', 'app-a', 'feat-1')
      fs.mkdirSync(managedRepo, { recursive: true })
      fs.mkdirSync(unregisteredRepo, { recursive: true })
      fs.mkdirSync(orcaWorktreeRepo, { recursive: true })

      const now = Date.now()
      const tsIso = new Date(now - 60_000).toISOString()

      // Hardlink trap: Codex Desktop session inside ~/.codex/sessions hardlinked into codex-runtime-home/home/sessions
      const codexDesktopGlobal = path.join(
        homeDir,
        '.codex',
        'sessions',
        '2026',
        '12',
        '03',
        'rollout-desktop-11111111-1111-4111-8111-111111111111.jsonl'
      )
      const codexDesktopRuntime = path.join(
        orcaAppDir,
        'codex-runtime-home',
        'home',
        'sessions',
        '2026',
        '12',
        '03',
        'rollout-desktop-11111111-1111-4111-8111-111111111111.jsonl'
      )
      writeCodexRollout(codexDesktopRuntime, {
        sessionId: '11111111-1111-4111-8111-111111111111',
        originator: 'Codex Desktop',
        source: 'vscode',
        cwd: managedRepo,
        tsIso,
        inputTokens: 5000,
        outputTokens: 1000
      })
      fs.mkdirSync(path.dirname(codexDesktopGlobal), { recursive: true })
      fs.linkSync(codexDesktopRuntime, codexDesktopGlobal)

      // Subagent of Codex Desktop inside codex-runtime-home (carries originator: "Codex Desktop")
      writeCodexRollout(
        path.join(
          orcaAppDir,
          'codex-runtime-home',
          'home',
          'sessions',
          '2026',
          '12',
          '03',
          'rollout-sub-22222222-2222-4222-8222-222222222222.jsonl'
        ),
        {
          sessionId: '22222222-2222-4222-8222-222222222222',
          originator: 'Codex Desktop',
          source: { subagent: { thread_spawn: { parent_thread_id: '11111111-1111-4111-8111-111111111111' } } },
          cwd: managedRepo,
          tsIso,
          inputTokens: 1000,
          outputTokens: 200
        }
      )

      // Orca Desktop Codex session (originator: "orca_desktop", source: "vscode")
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-orca-33333333-3333-4333-8333-333333333333.jsonl'),
        {
          sessionId: '33333333-3333-4333-8333-333333333333',
          originator: 'orca_desktop',
          source: 'vscode',
          cwd: managedRepo,
          tsIso,
          inputTokens: 4000,
          outputTokens: 800
        }
      )

      // VS Code extension (`originator: "codex_cli_rs"`)
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-vsc-44444444-4444-4444-8444-444444444444.jsonl'),
        {
          sessionId: '44444444-4444-4444-8444-444444444444',
          originator: 'codex_cli_rs',
          source: 'vscode',
          cwd: managedRepo,
          tsIso,
          inputTokens: 3000,
          outputTokens: 600
        }
      )

      // Unknown external GUI originator
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-ext-55555555-5555-4555-8555-555555555555.jsonl'),
        {
          sessionId: '55555555-5555-4555-8555-555555555555',
          originator: 'Cursor IDE',
          source: 'ide',
          cwd: managedRepo,
          tsIso,
          inputTokens: 2000,
          outputTokens: 400
        }
      )

      // Codex CLI in managed workspace (no observation -> honest 'cli')
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-cli-66666666-6666-4666-8666-666666666666.jsonl'),
        {
          sessionId: '66666666-6666-4666-8666-666666666666',
          originator: 'codex-tui',
          source: 'cli',
          cwd: managedRepo,
          tsIso,
          inputTokens: 1500,
          outputTokens: 300
        }
      )

      // Codex CLI outside registered workspaces -> 'external-cli'
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-extcli-77777777-7777-4777-8777-777777777777.jsonl'),
        {
          sessionId: '77777777-7777-4777-8777-777777777777',
          originator: 'codex_exec',
          source: 'cli',
          cwd: unregisteredRepo,
          tsIso,
          inputTokens: 1200,
          outputTokens: 200
        }
      )

      // Codex CLI inside ~/orca/workspaces/* -> 'orca'
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-wt-88888888-8888-4888-8888-888888888888.jsonl'),
        {
          sessionId: '88888888-8888-4888-8888-888888888888',
          originator: 'codex-tui',
          source: 'cli',
          cwd: orcaWorktreeRepo,
          tsIso,
          inputTokens: 1800,
          outputTokens: 200
        }
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaAppDir] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      const knownWorkspaces: KnownOrcaWorkspace[] = [
        { id: 'ws-a', project: 'app-a', name: 'main', path: managedRepo, branch: 'main' }
      ]
      const snap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces,
          liveAgents: [],
          homeDir,
          orcaAppDirs: [orcaAppDir]
        },
        now
      )

      const byId = new Map(sessions.map((s) => [s.sessionId, s.provenance]))
      assert.deepEqual(byId.get('11111111-1111-4111-8111-111111111111'), {
        bucket: 'external',
        client: 'codex-app',
        clientLabel: 'Codex App'
      })
      assert.deepEqual(byId.get('22222222-2222-4222-8222-222222222222'), {
        bucket: 'external',
        client: 'codex-app',
        clientLabel: 'Codex App'
      })
      assert.deepEqual(byId.get('33333333-3333-4333-8333-333333333333'), {
        bucket: 'orca',
        client: 'orca'
      })
      assert.deepEqual(byId.get('44444444-4444-4444-8444-444444444444'), {
        bucket: 'external',
        client: 'vscode',
        clientLabel: 'VS Code'
      })
      assert.deepEqual(byId.get('55555555-5555-4555-8555-555555555555'), {
        bucket: 'external',
        client: 'external-other',
        clientLabel: 'Cursor IDE'
      })
      assert.deepEqual(byId.get('66666666-6666-4666-8666-666666666666'), {
        bucket: 'cli',
        client: 'cli',
        clientLabel: 'CLI'
      })
      assert.deepEqual(byId.get('77777777-7777-4777-8777-777777777777'), {
        bucket: 'external',
        client: 'external-cli',
        clientLabel: 'External CLI'
      })
      assert.deepEqual(byId.get('88888888-8888-4888-8888-888888888888'), {
        bucket: 'orca',
        client: 'orca'
      })

      assertPeriodConservation('codex.day', snap.periods.all.day)
      // Verify hardlinked Codex Desktop session + its subagent counted under external, NEVER orca
      assert.equal(snap.periods.all.day.provenance?.orca.tokens, 4800 + 2000)
      assert.equal(snap.periods.all.day.provenance?.cli.tokens, 1800)
      assert.equal(snap.periods.all.day.provenance?.external.tokens, 6000 + 1200 + 3600 + 2400 + 1400)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('2. Antigravity 3-directory split (antigravity-chat -> orca, antigravity/brain -> AGY IDE, antigravity-cli -> marker/bot/external-cli/cli)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-agy-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaAppDir = path.join(tmpRoot, 'orca-app')
      const managedRepo = path.join(tmpRoot, 'projects', 'web-app')
      const outsideRepo = path.join(tmpRoot, 'scratch', 'play')
      const botRepo = path.join(homeDir, '.orca', 'bots', 'helper-bot', 'repo')
      fs.mkdirSync(managedRepo, { recursive: true })
      fs.mkdirSync(outsideRepo, { recursive: true })
      fs.mkdirSync(botRepo, { recursive: true })

      const now = Date.now()
      const tsStartIso = new Date(now - 90_000).toISOString()
      const tsEndIso = new Date(now - 60_000).toISOString()

      // 1) Orca antigravity-chat/antigravity-acp -> orca
      writeAntigravityTranscript(
        path.join(orcaAppDir, 'antigravity-chat', 'antigravity-acp', 'brain', 'ag-orca-acp', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${managedRepo}\nHello ACP` }
      )
      // 2) ~/.gemini/antigravity/brain -> AGY IDE (external)
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity', 'brain', 'ag-ide-1', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${managedRepo}\nIDE edit` }
      )
      // 3) ~/.gemini/antigravity-cli/brain with Orca system marker -> orca
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-cli-marker', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${managedRepo}\n[Orca: dispatched task] Run tests` }
      )
      // 4) ~/.gemini/antigravity-cli/brain with Orcabot cwd -> orca
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-cli-bot', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${botRepo}\nCheck queue` }
      )
      // 5) ~/.gemini/antigravity-cli/brain outside managed workspaces -> external-cli
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-cli-ext', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${outsideRepo}\nQuick script` }
      )
      // 6) ~/.gemini/antigravity-cli/brain inside managed workspace without marker/observation -> cli
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-cli-ambig', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${managedRepo}\nPlain cli question` }
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaAppDir] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      const snap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces: [{ id: 'ws-web', project: 'web-app', name: 'main', path: managedRepo, branch: 'main' }],
          liveAgents: [],
          homeDir,
          orcaAppDirs: [orcaAppDir]
        },
        now
      )

      const byId = new Map(sessions.map((s) => [s.sessionId, s.provenance]))
      assert.deepEqual(byId.get('ag-orca-acp'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('ag-ide-1'), { bucket: 'external', client: 'agy-ide', clientLabel: 'AGY IDE' })
      assert.deepEqual(byId.get('ag-cli-marker'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('ag-cli-bot'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('ag-cli-ext'), { bucket: 'external', client: 'external-cli', clientLabel: 'External CLI' })
      assert.deepEqual(byId.get('ag-cli-ambig'), { bucket: 'cli', client: 'cli', clientLabel: 'CLI' })

      assertPeriodConservation('agy.day', snap.periods.all.day)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('3. Claude Code & Gemini CLI honest 3-state classification', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-cg-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const managedRepo = path.join(tmpRoot, 'projects', 'core')
      const outsideRepo = path.join(tmpRoot, 'external', 'blog')
      const botRepo = path.join(homeDir, '.orca', 'bots', 'reviewer', 'core')
      fs.mkdirSync(managedRepo, { recursive: true })
      fs.mkdirSync(outsideRepo, { recursive: true })
      fs.mkdirSync(botRepo, { recursive: true })

      const now = Date.now()
      const tsStartIso = new Date(now - 90_000).toISOString()
      const tsEndIso = new Date(now - 60_000).toISOString()

      // Claude: Orcabot cwd -> orca
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'p-bot', 'cl-bot.jsonl'), {
        sessionId: 'cl-bot',
        cwd: botRepo,
        entrypoint: 'cli',
        tsStartIso,
        tsEndIso
      })
      // Claude: outside managed workspaces -> external-cli
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'p-ext', 'cl-ext.jsonl'), {
        sessionId: 'cl-ext',
        cwd: outsideRepo,
        entrypoint: 'cli',
        tsStartIso,
        tsEndIso
      })
      // Claude: inside shared managed workspace with entrypoint 'cli' or 'sdk-cli' without observation -> cli
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'p-shared', 'cl-cli.jsonl'), {
        sessionId: 'cl-cli',
        cwd: managedRepo,
        entrypoint: 'sdk-cli',
        tsStartIso,
        tsEndIso
      })
      // Claude: explicit Orca handoff prompt marker -> orca
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'p-shared', 'cl-marker.jsonl'), {
        sessionId: 'cl-marker',
        cwd: managedRepo,
        entrypoint: 'cli',
        userText: 'Continue work from the prior Orca session\nSession: Fix auth',
        tsStartIso,
        tsEndIso
      })

      // Gemini CLI: Orcabot cwd -> orca
      writeGeminiSession(path.join(homeDir, '.gemini', 'tmp', 'h-bot', 'chats', 'session-gem-bot.json'), {
        sessionId: 'gem-bot',
        cwd: botRepo,
        tsStartIso,
        tsEndIso
      })
      // Gemini CLI: outside managed workspaces -> external-cli
      writeGeminiSession(path.join(homeDir, '.gemini', 'tmp', 'h-ext', 'chats', 'session-gem-ext.json'), {
        sessionId: 'gem-ext',
        cwd: outsideRepo,
        tsStartIso,
        tsEndIso
      })
      // Gemini CLI: inside shared managed workspace without observation -> cli
      writeGeminiSession(path.join(homeDir, '.gemini', 'tmp', 'h-shared', 'chats', 'session-gem-cli.json'), {
        sessionId: 'gem-cli',
        cwd: managedRepo,
        tsStartIso,
        tsEndIso
      })

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      const snap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces: [{ id: 'ws-core', project: 'core', name: 'main', path: managedRepo, branch: 'main' }],
          liveAgents: [],
          homeDir
        },
        now
      )

      const byId = new Map(sessions.map((s) => [s.sessionId, s.provenance]))
      assert.deepEqual(byId.get('cl-bot'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('cl-marker'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('cl-ext'), { bucket: 'external', client: 'external-cli', clientLabel: 'External CLI' })
      assert.deepEqual(byId.get('cl-cli'), { bucket: 'cli', client: 'cli', clientLabel: 'CLI' })
      assert.deepEqual(byId.get('gem-bot'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('gem-ext'), { bucket: 'external', client: 'external-cli', clientLabel: 'External CLI' })
      assert.deepEqual(byId.get('gem-cli'), { bucket: 'cli', client: 'cli', clientLabel: 'CLI' })

      assertPeriodConservation('claude-gemini.day', snap.periods.all.day)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('4. Runtime agents.list terminalId observation persists in historicalSessions.v7 and survives terminal exit + reload', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-obs-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const managedRepo = path.join(tmpRoot, 'projects', 'svc')
      fs.mkdirSync(managedRepo, { recursive: true })

      const now = Date.now()
      const tsStartIso = new Date(now - 120_000).toISOString()
      const tsEndIso = new Date(now - 60_000).toISOString()

      // Today's Claude CLI session in a registered workspace (starts as 'cli')
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'svc', 'obs-claude-1.jsonl'), {
        sessionId: 'obs-claude-1',
        cwd: managedRepo,
        entrypoint: 'cli',
        tsStartIso,
        tsEndIso
      })
      // Workspace+agent fallback candidate (no sessionId reported on liveAgent)
      writeGeminiSession(path.join(homeDir, '.gemini', 'tmp', 'svc', 'chats', 'session-obs-gem-1.json'), {
        sessionId: 'obs-gem-1',
        cwd: managedRepo,
        tsStartIso,
        tsEndIso
      })
      // Codex Desktop session in same workspace MUST NOT be corrupted by workspace+agent fallback
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-desk-99999999-9999-4999-8999-999999999999.jsonl'),
        {
          sessionId: '99999999-9999-4999-8999-999999999999',
          originator: 'Codex Desktop',
          source: 'vscode',
          cwd: managedRepo,
          tsIso: tsEndIso
        }
      )

      const knownWorkspaces: KnownOrcaWorkspace[] = [
        { id: 'ws-svc', project: 'svc', name: 'main', path: managedRepo, branch: 'main' }
      ]
      const pricing = new PricingEngine()

      // Step A: Before observation, claude & gemini CLI sessions are 'cli'
      const scanner1 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      let sessions1 = scanner1.scan({ forceFullDiscovery: true, now })
      buildDashboardSnapshot(sessions1, emptyJournal(), pricing, {
        focusedId: null, focusedName: null, focusedBranch: null, focusedPath: null,
        knownWorkspaces, liveAgents: [], homeDir
      }, now)
      assert.equal(sessions1.find((s) => s.sessionId === 'obs-claude-1')?.provenance?.bucket, 'cli')
      assert.equal(sessions1.find((s) => s.sessionId === 'obs-gem-1')?.provenance?.bucket, 'cli')

      // Step B: agents.list reports running terminals with non-null terminalId
      const observed = scanner1.recordObservedOrcaAgents(
        [
          {
            terminalId: 'term-claude-1',
            sessionId: 'obs-claude-1',
            agent: 'claude',
            title: 'claude',
            state: 'working',
            stateStartedAt: now - 30_000,
            workspacePath: managedRepo
          },
          {
            terminalId: 'term-gem-1',
            sessionId: null,
            agent: 'gemini',
            title: 'gemini',
            state: 'working',
            stateStartedAt: now - 30_000,
            workspacePath: managedRepo
          },
          {
            terminalId: 'term-codex-1',
            sessionId: null,
            agent: 'codex',
            title: 'codex',
            state: 'working',
            stateStartedAt: now - 30_000,
            workspacePath: managedRepo
          }
        ],
        now
      )
      assert.equal(observed, true)
      assert.equal(HISTORICAL_CACHE_STORAGE_KEY, 'historicalSessions.v7')
      const persisted = scanner1.consumeHistoricalCacheSnapshot(now)
      assert.ok(persisted)
      assert.ok(persisted.observedOrca?.includes('claude:obs-claude-1'))
      assert.ok(persisted.observedOrca?.includes('gemini:obs-gem-1'))
      assert.ok(!persisted.observedOrca?.includes('codex:99999999-9999-4999-8999-999999999999'))

      // Step C: Terminals exit (liveAgents: []) and a brand-new scanner hydrates from v7 cache
      const scanner2 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner2.hydrateHistoricalCache(persisted)
      const sessions2 = scanner2.scan({ forceFullDiscovery: true, now: now + 30_000 })
      const snapAfterExit = buildDashboardSnapshot(sessions2, emptyJournal(), pricing, {
        focusedId: null, focusedName: null, focusedBranch: null, focusedPath: null,
        knownWorkspaces, liveAgents: [], homeDir
      }, now + 30_000)

      assert.equal(sessions2.find((s) => s.sessionId === 'obs-claude-1')?.provenance?.bucket, 'orca')
      assert.equal(sessions2.find((s) => s.sessionId === 'obs-gem-1')?.provenance?.bucket, 'orca')
      assert.equal(sessions2.find((s) => s.sessionId === '99999999-9999-4999-8999-999999999999')?.provenance?.client, 'codex-app')
      assert.equal(snapAfterExit.periods.all.day.provenance?.cli.tokens, 0)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('5. Dynamic workspace.list resolution updates external-cli vs cli without re-reading unchanged files', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-dynws-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const repoX = path.join(tmpRoot, 'repos', 'repo-x')
      fs.mkdirSync(repoX, { recursive: true })

      const now = Date.now()
      const archivedTs = now - 3 * 86_400_000
      const archivedPath = path.join(homeDir, '.claude', 'projects', 'repo-x', 'dyn-sess-1.jsonl')
      writeClaudeTranscript(archivedPath, {
        sessionId: 'dyn-sess-1',
        cwd: repoX,
        entrypoint: 'cli',
        tsStartIso: new Date(archivedTs - 10_000).toISOString(),
        tsEndIso: new Date(archivedTs).toISOString()
      })
      fs.utimesSync(archivedPath, new Date(archivedTs), new Date(archivedTs))

      const scanner1 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner1.scan({ forceFullDiscovery: true, now })
      const cachePayload = scanner1.consumeHistoricalCacheSnapshot(now)
      assert.ok(cachePayload && Object.keys(cachePayload.files).length === 1)

      // Hydrate into a fresh scanner and delete the file on disk to PROVE it is never re-read!
      const scanner2 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner2.hydrateHistoricalCache(cachePayload)
      fs.rmSync(archivedPath)
      const hydratedSessions = scanner2.getSessions()
      assert.equal(hydratedSessions.length, 1)

      const pricing = new PricingEngine()
      const baseRuntime = (knownWorkspaces: KnownOrcaWorkspace[]): WorkspaceRuntimeContext => ({
        focusedId: null,
        focusedName: null,
        focusedBranch: null,
        focusedPath: null,
        knownWorkspaces,
        liveAgents: [],
        homeDir
      })

      // Not registered in workspace.list -> external-cli
      const snapUnregistered = buildDashboardSnapshot(hydratedSessions, emptyJournal(), pricing, baseRuntime([]), now)
      assert.equal(snapUnregistered.periods.all.week.provenance?.external.tokens, 5000)
      assert.equal(snapUnregistered.periods.all.week.provenance?.cli.tokens, 0)

      // Added to workspace.list -> dynamically resolves to cli
      const snapRegistered = buildDashboardSnapshot(
        hydratedSessions,
        emptyJournal(),
        pricing,
        baseRuntime([{ id: 'ws-x', project: 'repo-x', name: 'main', path: repoX, branch: 'main' }]),
        now
      )
      assert.equal(snapRegistered.periods.all.week.provenance?.cli.tokens, 5000)
      assert.equal(snapRegistered.periods.all.week.provenance?.external.tokens, 0)

      // Removed from workspace.list -> dynamically reverts to external-cli
      const snapRemoved = buildDashboardSnapshot(hydratedSessions, emptyJournal(), pricing, baseRuntime([]), now)
      assert.equal(snapRemoved.periods.all.week.provenance?.external.tokens, 5000)
      assert.equal(snapRemoved.periods.all.week.provenance?.cli.tokens, 0)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('6 & 7. 100% conservation invariant, Option 2 filter modes, UI restraint, multi-client tooltip, 6 locales & Quotas untouched', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-ui-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaAppDir = path.join(tmpRoot, 'orca-app')
      const repoA = path.join(tmpRoot, 'projects', 'alpha')
      const outsideRepo = path.join(tmpRoot, 'outside', 'sandbox')
      fs.mkdirSync(repoA, { recursive: true })
      fs.mkdirSync(outsideRepo, { recursive: true })

      const now = Date.now()
      const tsIso = new Date(now - 30_000).toISOString()
      const tsStartIso = new Date(now - 60_000).toISOString()

      // Multi-client on same model (gpt-5.4): Orca + Codex App + VS Code + External CLI + CLI
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-a-10000000-0000-4000-8000-000000000001.jsonl'),
        { sessionId: '10000000-0000-4000-8000-000000000001', originator: 'orca_desktop', source: 'vscode', cwd: repoA, tsIso, model: 'gpt-5.4', inputTokens: 10000, outputTokens: 2000 }
      )
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-b-10000000-0000-4000-8000-000000000002.jsonl'),
        { sessionId: '10000000-0000-4000-8000-000000000002', originator: 'Codex Desktop', source: 'vscode', cwd: repoA, tsIso, model: 'gpt-5.4', inputTokens: 6000, outputTokens: 1000 }
      )
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-c-10000000-0000-4000-8000-000000000003.jsonl'),
        { sessionId: '10000000-0000-4000-8000-000000000003', originator: 'codex_cli_rs', source: 'vscode', cwd: repoA, tsIso, model: 'gpt-5.4', inputTokens: 3000, outputTokens: 500 }
      )
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-d-10000000-0000-4000-8000-000000000004.jsonl'),
        { sessionId: '10000000-0000-4000-8000-000000000004', originator: 'codex-tui', source: 'cli', cwd: repoA, tsIso, model: 'gpt-5.4', inputTokens: 2000, outputTokens: 500 }
      )
      // Single external client on gemini-3-pro: Orca ACP + AGY IDE
      writeAntigravityTranscript(
        path.join(orcaAppDir, 'antigravity-chat', 'antigravity-acp', 'brain', 'ag-pure-orca', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso: tsIso, userContent: `Command Working Directory: ${repoA}\nBuild UI`, model: 'gemini-3-pro', inputTokens: 4000, outputTokens: 1000 }
      )
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity', 'brain', 'ag-ide-mix', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso: tsIso, userContent: `Command Working Directory: ${repoA}\nIDE review`, model: 'gemini-3-pro', inputTokens: 4000, outputTokens: 1000 }
      )
      // 100% Orca model (claude-sonnet-4-6)
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'alpha', 'cl-pure-orca.jsonl'), {
        sessionId: 'cl-pure-orca',
        cwd: repoA,
        entrypoint: 'cli',
        userText: '[Orca: main] Implement feature',
        tsStartIso,
        tsEndIso: tsIso,
        model: 'claude-sonnet-4-6',
        inputTokens: 5000,
        outputTokens: 1000
      })

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaAppDir] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      const snap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: 'ws-a',
          focusedProject: 'alpha',
          focusedName: 'main',
          focusedBranch: 'main',
          focusedPath: repoA,
          knownWorkspaces: [{ id: 'ws-a', project: 'alpha', name: 'main', path: repoA, branch: 'main' }],
          liveAgents: [],
          homeDir,
          orcaAppDirs: [orcaAppDir]
        },
        now
      )

      // Conservation invariant across all scopes & periods
      for (const scope of ['all', 'worktree'] as const) {
        for (const p of ['day', 'week', 'month'] as const) {
          assertPeriodConservation(`${scope}.${p}`, snap.periods[scope][p])
          const orcaP = snap.periodsBySource!.orca[scope][p]
          const extP = snap.periodsBySource!.external[scope][p]
          assertPeriodConservation(`orca.${scope}.${p}`, orcaP)
          assertPeriodConservation(`external.${scope}.${p}`, extP)
          assert.equal(
            orcaP.tokens.total + extP.tokens.total,
            snap.periods[scope][p].tokens.total,
            `${scope}.${p}: orca + external filtered totals must equal all total`
          )
          assert.equal(
            +(orcaP.tokens.costUsd + extP.tokens.costUsd).toFixed(6),
            snap.periods[scope][p].tokens.costUsd,
            `${scope}.${p}: orca + external filtered cost must equal all cost`
          )
        }
      }

      // Render Stats -> By Model under All:
      const htmlAllModels = renderDashboardShellHtml({
        snap,
        tab: 'day',
        scope: 'all',
        locale: 'en',
        statsBreakdown: 'model',
        sourceFilter: 'all',
        nowMs: now
      })
      // 3-segment source filter present
      assert.ok(htmlAllModels.includes('data-source-filter="all"'))
      assert.ok(htmlAllModels.includes('data-source-filter="orca"'))
      assert.ok(htmlAllModels.includes('data-source-filter="external"'))
      // KPI stacked provenance strip present
      assert.ok(htmlAllModels.includes('data-provenance-summary="1"'))
      assert.ok(htmlAllModels.includes('tp-prov-seg-orca'))
      assert.ok(htmlAllModels.includes('tp-prov-seg-external'))
      assert.ok(htmlAllModels.includes('tp-prov-seg-cli'))
      // Multi-external-client model (gpt-5.4) shows compact 'External X%' inline + detailed tooltip with Codex App & VS Code
      assert.ok(htmlAllModels.includes('External '))
      assert.ok(htmlAllModels.includes('Codex App:'))
      assert.ok(htmlAllModels.includes('VS Code:'))
      // Single-external-client model (gemini-3-pro) shows concrete 'AGY IDE' inline
      assert.ok(htmlAllModels.includes('AGY IDE '))
      // Honest CLI tooltip present
      assert.ok(htmlAllModels.includes(getMessages('en').provenanceCliTooltip))

      // Render Stats -> By Model under Orca filter: zero provenance clutter!
      const htmlOrcaOnly = renderDashboardShellHtml({
        snap,
        tab: 'day',
        scope: 'all',
        locale: 'en',
        statsBreakdown: 'model',
        sourceFilter: 'orca',
        nowMs: now
      })
      assert.equal(htmlOrcaOnly.includes('data-provenance-summary="1"'), false)
      assert.equal(htmlOrcaOnly.includes('data-provenance-subline="1"'), false)
      assert.ok(htmlOrcaOnly.includes('claude-sonnet-4-6'))

      // Render Stats -> By Model under External & CLI filter: omits 100% Orca claude-sonnet-4-6!
      const htmlExternalOnly = renderDashboardShellHtml({
        snap,
        tab: 'day',
        scope: 'all',
        locale: 'en',
        statsBreakdown: 'model',
        sourceFilter: 'external',
        nowMs: now
      })
      assert.equal(htmlExternalOnly.includes('claude-sonnet-4-6'), false)
      assert.ok(htmlExternalOnly.includes('gpt-5.4'))
      assert.ok(htmlExternalOnly.includes('gemini-3-pro'))

      // 100% Orca-only snapshot stays completely quiet under 'All' too!
      const orcaOnlySnap: DashboardSnapshot = {
        ...snap,
        periods: snap.periodsBySource!.orca,
        sessions: snap.sessions.filter((s) => s.provenanceBucket === 'orca'),
        live: {
          ...snap.live,
          agents: snap.live.agents.filter((a) => a.provenanceBucket === 'orca')
        }
      }
      const htmlPureOrcaStats = renderDashboardShellHtml({
        snap: orcaOnlySnap,
        tab: 'day',
        scope: 'all',
        locale: 'en',
        statsBreakdown: 'model',
        sourceFilter: 'all',
        nowMs: now
      })
      assert.equal(htmlPureOrcaStats.includes('data-provenance-summary="1"'), false)
      assert.equal(htmlPureOrcaStats.includes('data-provenance-subline="1"'), false)

      // Live & Sessions cards: External/CLI only quiet badge rule (ZERO 'Orca' badge on Orca cards!)
      const htmlPureOrcaLive = renderDashboardShellHtml({
        snap: orcaOnlySnap,
        tab: 'live',
        scope: 'all',
        locale: 'en',
        nowMs: now
      })
      assert.equal(htmlPureOrcaLive.includes('tp-prov-badge'), false)

      const htmlMixedLive = renderDashboardShellHtml({
        snap,
        tab: 'live',
        scope: 'all',
        locale: 'en',
        nowMs: now
      })
      assert.ok(htmlMixedLive.includes('tp-prov-badge-external'))
      assert.ok(htmlMixedLive.includes('Codex App'))
      assert.ok(htmlMixedLive.includes('AGY IDE'))
      assert.ok(htmlMixedLive.includes('tp-prov-badge-cli'))

      // Sessions tab filtering
      const htmlSessionsExternal = renderDashboardShellHtml({
        snap,
        tab: 'sessions',
        scope: 'worktree',
        locale: 'en',
        sourceFilter: 'external',
        nowMs: now
      })
      assert.ok(htmlSessionsExternal.includes('Codex App'))
      assert.equal(htmlSessionsExternal.includes('Implement feature'), false)

      // patchLiveDetailProvenanceSlot in-place DOM patching
      const fakeSlot = {
        dataset: { ioProvKey: '' } as Record<string, string>,
        innerHTML: ''
      }
      const fakeRoot = {
        querySelector: (sel: string) => (sel === '[data-io-prov-slot]' ? fakeSlot : null)
      } as unknown as ParentNode
      const msgEn = getMessages('en')
      assert.equal(
        patchLiveDetailProvenanceSlot(
          fakeRoot,
          { provenanceBucket: 'external', provenanceClient: 'codex-app', provenanceLabel: 'Codex App' },
          msgEn
        ),
        true
      )
      assert.ok(fakeSlot.innerHTML.includes('Codex App'))
      // Same provenance -> no-op
      assert.equal(
        patchLiveDetailProvenanceSlot(
          fakeRoot,
          { provenanceBucket: 'external', provenanceClient: 'codex-app', provenanceLabel: 'Codex App' },
          msgEn
        ),
        false
      )
      // Switch to orca -> clears badge quietly
      assert.equal(
        patchLiveDetailProvenanceSlot(
          fakeRoot,
          { provenanceBucket: 'orca', provenanceClient: 'orca', provenanceLabel: null },
          msgEn
        ),
        true
      )
      assert.equal(fakeSlot.innerHTML, '')

      // All 6 locales have complete provenance messages
      const locales: SupportedLocale[] = ['zh-TW', 'zh-CN', 'en', 'ja', 'ko', 'cs']
      for (const loc of locales) {
        const m = getMessages(loc)
        assert.ok(m.sourceFilterAll.trim().length > 0, `${loc}: sourceFilterAll`)
        assert.equal(m.sourceFilterOrca, 'Orca', `${loc}: sourceFilterOrca`)
        assert.ok(m.sourceFilterExternal.trim().length > 0, `${loc}: sourceFilterExternal`)
        assert.ok(m.provenanceExternalCli.trim().length > 0, `${loc}: provenanceExternalCli`)
        assert.ok(m.provenanceCliTooltip.trim().length > 10, `${loc}: provenanceCliTooltip`)
      }

      // Quotas tab renders official gauges cleanly without any provenance filter/split
      const htmlQuotas = renderDashboardShellHtml({
        snap: {
          ...snap,
          quotas: {
            source: 'live',
            syncedAt: now,
            refreshing: false,
            lastError: null,
            providers: [
              {
                provider: 'codex',
                label: 'Codex',
                status: 'ok',
                error: null,
                accountEmail: 'user@example.com',
                authKind: 'oauth',
                session: { usedPercent: 42, windowMinutes: 300, resetsAt: now + 3600_000, resetDescription: null },
                weekly: { usedPercent: 25, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: null },
                pools: [],
                resetCredits: null,
                accounts: [],
                updatedAt: now,
                local: {
                  window5h: { totalTokens: 1000, inputTokens: 800, outputTokens: 200, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01, turnCount: 1, sessionCount: 1, rateLimitHits: 0 },
                  window7d: { totalTokens: 2000, inputTokens: 1600, outputTokens: 400, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02, turnCount: 2, sessionCount: 2, rateLimitHits: 0 }
                }
              }
            ]
          }
        },
        tab: 'quotas',
        scope: 'all',
        locale: 'en',
        sourceFilter: 'orca',
        nowMs: now
      })
      assert.ok(htmlQuotas.includes('42%'))
      assert.equal(htmlQuotas.includes('data-source-filter='), false)
      assert.equal(htmlQuotas.includes('data-provenance-summary='), false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('8. Issue #16 non-blocking startup guardrail (v6 -> v7 upgrade) & Entity Delta +0 manifest capabilities check', async () => {
    // Verify orca-plugin.json capabilities & settings count unchanged
    const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'orca-plugin.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      capabilities: Array<{ kind: string }>
      contributes: { settings: Array<{ key: string }> }
    }
    assert.deepEqual(
      manifest.capabilities.map((c) => c.kind),
      ['workspace:read', 'workspace:write', 'agent:read', 'history:read', 'storage:own', 'settings:own']
    )
    assert.equal(manifest.contributes.settings.length, 8)
    assert.equal(HISTORICAL_CACHE_STORAGE_KEY, 'historicalSessions.v7')

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-v6v7-'))
    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrcaData = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    try {
      const repoDir = path.join(tmpHome, 'proj', 'main')
      fs.mkdirSync(repoDir, { recursive: true })
      const now = Date.now()
      // Create 80 archived files (>2d old) + 1 hot file (today)
      for (let i = 0; i < 80; i++) {
        const ts = now - (3 + (i % 10)) * 86_400_000
        const fp = path.join(tmpHome, '.claude', 'projects', 'p', `arch-${i}.jsonl`)
        writeClaudeTranscript(fp, {
          sessionId: `arch-${i}`,
          cwd: repoDir,
          entrypoint: 'cli',
          tsStartIso: new Date(ts - 5000).toISOString(),
          tsEndIso: new Date(ts).toISOString()
        })
        fs.utimesSync(fp, new Date(ts), new Date(ts))
      }
      writeClaudeTranscript(path.join(tmpHome, '.claude', 'projects', 'p', 'hot-today.jsonl'), {
        sessionId: 'hot-today',
        cwd: repoDir,
        entrypoint: 'cli',
        userText: '[Orca: hot] today work',
        tsStartIso: new Date(now - 20_000).toISOString(),
        tsEndIso: new Date(now - 5_000).toISOString()
      })

      process.env.TOKEN_PULSE_HOME_DIR = tmpHome
      process.env.TOKEN_PULSE_ORCA_DATA_DIR = path.join(tmpHome, 'orca-app')

      // Pre-populate legacy historicalSessions.v6 in storage to verify v6 never blocks activate()
      const host = mockHost({
        storage: {
          'historicalSessions.v6': { files: { '/legacy/stale.jsonl': { sessionId: 'stale', agent: 'claude', sizeBytes: 10, mtimeMs: now - 5 * 86_400_000, updatedAtMs: now - 5 * 86_400_000, turns: [] } } }
        },
        handlers: {
          'workspace.list': () => ({
            workspaces: [{ id: 'ws-1', name: 'main', branch: 'main', path: repoDir, project: 'proj', hostId: 'local' }],
            truncated: false
          }),
          'workspace.readContext': () => ({ workspaceId: 'ws-1', branch: 'main', displayName: 'main', terminals: [] }),
          'agents.list': () => ({ agents: [] }),
          'statusBar.update': () => ({ ok: true })
        }
      })

      const t0 = performance.now()
      const worker = await mountWorker(workerModule, { host })
      const activateMs = performance.now() - t0
      try {
        assert.ok(activateMs < 500, `activate() must remain non-blocking, took ${activateMs.toFixed(1)}ms`)
        const snap = await worker.request('dashboard.get', { forceScan: false })
        assert.equal(snap.periods.all.day.provenance?.orca.tokens, 5000)
        // Wait briefly for Phase 2 background backfill to finish and persist v7
        for (let attempt = 0; attempt < 40; attempt++) {
          if (host.data().storage[HISTORICAL_CACHE_STORAGE_KEY]) break
          await new Promise((r) => setTimeout(r, 25))
        }
        await worker.deactivate()
        const savedV7 = host.data().storage[HISTORICAL_CACHE_STORAGE_KEY] as { files?: Record<string, unknown> } | undefined
        assert.ok(savedV7 && savedV7.files && Object.keys(savedV7.files).length >= 80, 'Expected v7 cache persisted after backfill')
      } finally {
        await worker.deactivate().catch(() => {})
      }
    } finally {
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      if (prevOrcaData === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = prevOrcaData
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
