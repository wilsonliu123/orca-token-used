import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildDashboardSnapshot,
  pollSingleLiveAgent
} from './aggregator'
import type { JournalIndex } from './journal'
import { renderDashboardShellHtml } from './panel/app'
import { buildActiveRaceSquads, resolveRaceVisualState } from './panel/race'
import { createEmptySessionState } from './parsers'
import { PricingEngine } from './pricing'
import type { DashboardSnapshot, LiveAgentCard, PeriodSummary } from './protocol'
import * as workerModule from './worker'
import { boundDashboardSnapshotForIpc } from './worker'

function createEmptyJournalIndex(): JournalIndex {
  return {
    byNativeId: new Map(),
    byWorkspacePath: new Map(),
    cliConfiguredModels: {}
  }
}

function makeSession(params: {
  id: string
  agent?: 'antigravity' | 'codex' | 'claude'
  cwd: string
  title: string
  updatedAtMs: number
  lastEventState: 'working' | 'waiting' | 'done' | 'blocked'
  isSubagent: boolean
  parentSessionId: string | null
  input?: number
  output?: number
  turnTimestampMs?: number
}) {
  const agent = params.agent ?? 'antigravity'
  const st = createEmptySessionState(params.id, agent, `/tmp/${params.id}.jsonl`)
  st.cwd = params.cwd
  st.titleHint = params.title
  st.createdAtMs = params.updatedAtMs - 60_000
  st.updatedAtMs = params.updatedAtMs
  st.lastMtimeMs = params.updatedAtMs
  st.lastEventState = params.lastEventState
  st.isSubagent = params.isSubagent
  st.parentSessionId = params.parentSessionId
  const input = params.input ?? 1000
  const output = params.output ?? 200
  st.turnsByKey.set('t1', {
    turnKey: 't1',
    timestampMs: params.turnTimestampMs ?? params.updatedAtMs,
    input,
    output,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: input + output,
    durationSec: 2,
    tps: output / 2,
    model: agent === 'codex' ? 'gpt-6.1-sol' : 'gemini-4-neon',
    explicitCostUsd: null
  })
  return st
}

function makeEmptyPeriod(): PeriodSummary {
  return {
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0 },
    tps: { liveTps: 0, avgTps: 0, peakTps: 0 },
    previousTotalTokens: null,
    deltaPercent: null,
    buckets: [],
    byAgent: [],
    byModel: [],
    byProject: [],
    byBot: []
  }
}

function makeCard(
  sessionKey: string,
  state: LiveAgentCard['state'],
  title: string,
  liveOutRate: number,
  parentSessionKey: string | null = null,
  now = Date.UTC(2027, 0, 2, 10, 0, 0)
): LiveAgentCard {
  return {
    id: sessionKey,
    sessionKey,
    parentSessionKey,
    terminalId: null,
    agent: 'antigravity',
    providerLabel: 'Google',
    modelLabel: 'gemini-4-neon',
    reasoningLevels: ['high'],
    state,
    title,
    projectName: 'orca-token-used',
    workspaceName: 'main',
    workspacePath: '/tmp/teamwork-proj',
    botName: 'sipx agent',
    provenanceBucket: 'orca',
    provenanceClient: 'orca',
    provenanceLabel: null,
    updatedAt: now,
    tps: { liveTps: liveOutRate, avgTps: 20, peakTps: Math.max(20, liveOutRate) },
    sparkline: [0, liveOutRate],
    outSeries: [0, liveOutRate],
    inSeries: [0, 0],
    liveOutRate,
    liveInRate: 0,
    tokens: { input: 1000, output: 200, reasoning: 0, cacheRead: 500, cacheWrite: 0, total: 1700, costUsd: 0.05 }
  }
}

function makeLiveSnapshot(
  agents: LiveAgentCard[],
  subagents: LiveAgentCard[],
  now = Date.UTC(2027, 0, 2, 10, 0, 0)
): DashboardSnapshot {
  const liveTps = [...agents, ...subagents].reduce((sum, c) => sum + c.liveOutRate, 0)
  return {
    generatedAt: now,
    workspace: {
      id: 'ws-1',
      project: 'orca-token-used',
      name: 'main',
      branch: 'main',
      path: '/tmp/teamwork-proj'
    },
    live: {
      tokens: { input: 1000, output: 200, reasoning: 0, cacheRead: 500, cacheWrite: 0, total: 1700, costUsd: 0.05 },
      tps: { liveTps, avgTps: 20, peakTps: Math.max(20, liveTps) },
      agents,
      subagents
    },
    periods: {
      all: { day: makeEmptyPeriod(), week: makeEmptyPeriod(), month: makeEmptyPeriod() },
      worktree: { day: makeEmptyPeriod(), week: makeEmptyPeriod(), month: makeEmptyPeriod() }
    },
    sessions: [],
    sessionsAll: [],
    pricing: {
      lastSyncedAt: now,
      source: 'builtin',
      modelCount: 1,
      stale: false
    }
  }
}

describe('Teamwork nested subagent active propagation & Live UI alignment (Scheme A)', () => {
  test('4-layer Antigravity Teamwork tree propagates active state to all ancestors >15m old, preserves Sessions active=true, survives IPC trim, and avoids double-counting history tokens', () => {
    const now = Date.UTC(2027, 0, 2, 10, 0, 0)
    const wtPath = '/tmp/teamwork-repo'
    const otherWtPath = '/tmp/other-focused-repo'

    // depth 0/1/2 finished spawning >15 minutes ago (past LIVE_RECENT_MS), depth 3 is actively working now
    const d0 = makeSession({
      id: 'db91c0df-root',
      cwd: wtPath,
      title: 'Teamwork Root Task',
      updatedAtMs: now - 25 * 60_000,
      lastEventState: 'done',
      isSubagent: false,
      parentSessionId: null,
      input: 1000,
      output: 200
    })
    const d1 = makeSession({
      id: '7c535dec-teamwork',
      cwd: wtPath,
      title: 'teamwork',
      updatedAtMs: now - 24 * 60_000,
      lastEventState: 'done',
      isSubagent: true,
      parentSessionId: d0.sessionId,
      input: 800,
      output: 150
    })
    const d2 = makeSession({
      id: 'b1a5a179-orchestrator',
      cwd: wtPath,
      title: 'teamwork_orchestrator',
      updatedAtMs: now - 20 * 60_000,
      lastEventState: 'done',
      isSubagent: true,
      parentSessionId: d1.sessionId,
      input: 600,
      output: 100
    })
    const d3 = makeSession({
      id: '7226d5fb-implementer',
      cwd: wtPath,
      title: 'teamwork_implementer',
      updatedAtMs: now - 2_000,
      lastEventState: 'working',
      isSubagent: true,
      parentSessionId: d2.sessionId,
      input: 400,
      output: 160
    })

    const journal = createEmptyJournalIndex()
    const pricing = new PricingEngine()

    // Focus on a DIFFERENT worktree to verify >15m intermediate subagents aren't dropped by worktree filter
    const snapOtherFocus = buildDashboardSnapshot(
      [d0, d1, d2, d3],
      journal,
      pricing,
      {
        focusedName: 'other',
        focusedBranch: 'main',
        focusedPath: otherWtPath,
        liveAgents: []
      },
      now
    )

    const rootCard = snapOtherFocus.live.agents.find((c) => c.sessionKey === `antigravity:${d0.sessionId}`)
    const d1Card = snapOtherFocus.live.subagents.find((c) => c.sessionKey === `antigravity:${d1.sessionId}`)
    const d2Card = snapOtherFocus.live.subagents.find((c) => c.sessionKey === `antigravity:${d2.sessionId}`)
    const d3Card = snapOtherFocus.live.subagents.find((c) => c.sessionKey === `antigravity:${d3.sessionId}`)

    assert.ok(rootCard, 'depth 0 root must stay in live.agents even >15m old')
    assert.ok(d1Card, 'depth 1 teamwork must stay in live.subagents even >15m old in another worktree')
    assert.ok(d2Card, 'depth 2 orchestrator must stay in live.subagents even >15m old in another worktree')
    assert.ok(d3Card, 'depth 3 implementer must be in live.subagents')

    assert.equal(rootCard?.state, 'waiting', 'depth 0 root must be kept active (not done)')
    assert.equal(d1Card?.state, 'waiting', 'depth 1 must be kept active (not done)')
    assert.equal(d2Card?.state, 'waiting', 'depth 2 must be kept active (not done)')
    assert.equal(d3Card?.state, 'working', 'depth 3 must remain working')

    const rootSessionAll = snapOtherFocus.sessionsAll?.find((s) => s.sessionId === d0.sessionId)
    assert.equal(rootSessionAll?.active, true, 'Sessions All tab must mark depth 0 root active=true')

    // Exact historical day token sum across all 4 sessions (zero double counting)
    const expectedDayTotal = (1000 + 200) + (800 + 150) + (600 + 100) + (400 + 160)
    assert.equal(snapOtherFocus.periods.all.day.tokens.total, expectedDayTotal)

    // Same worktree focus: sessions list also marks active=true, and pollSingleLiveAgent sees depth 3
    const snapSameFocus = buildDashboardSnapshot(
      [d0, d1, d2, d3],
      journal,
      pricing,
      {
        focusedName: 'main',
        focusedBranch: 'main',
        focusedPath: wtPath,
        liveAgents: []
      },
      now
    )
    assert.equal(snapSameFocus.sessions.find((s) => s.sessionId === d0.sessionId)?.active, true)

    const polledRoot = pollSingleLiveAgent(
      `antigravity:${d0.sessionId}`,
      [d0, d1, d2, d3],
      journal,
      pricing,
      {
        focusedName: 'main',
        focusedBranch: 'main',
        focusedPath: wtPath,
        liveAgents: []
      },
      now
    )
    assert.equal(polledRoot?.state, 'waiting', 'pollSingleLiveAgent must traverse deep descendants for root')

    // IPC trimming (even forced down to Stage 7 trimDoneLiveCards(..., 0)) must NOT drop any of the 4 active cards
    const donePad: LiveAgentCard[] = Array.from({ length: 12 }, (_, i) =>
      makeCard(`antigravity:done-pad-${i}`, 'done', `Done padding ${'x'.repeat(250)} ${i}`, 0, null, now - 60_000)
    )
    const bloatedSnap: DashboardSnapshot = {
      ...snapSameFocus,
      live: {
        ...snapSameFocus.live,
        subagents: [...snapSameFocus.live.subagents, ...donePad]
      }
    }
    const bounded = boundDashboardSnapshotForIpc(bloatedSnap, 8 * 1024)
    assert.ok(bounded.live.agents.some((c) => c.sessionKey === `antigravity:${d0.sessionId}`), 'IPC trim must keep depth 0 root')
    assert.ok(bounded.live.subagents.some((c) => c.sessionKey === `antigravity:${d1.sessionId}`), 'IPC trim must keep depth 1')
    assert.ok(bounded.live.subagents.some((c) => c.sessionKey === `antigravity:${d2.sessionId}`), 'IPC trim must keep depth 2')
    assert.ok(bounded.live.subagents.some((c) => c.sessionKey === `antigravity:${d3.sessionId}`), 'IPC trim must keep depth 3')
  })

  test('buildActiveParentIndex honors liveBySessionKey ptyState and blocked subagents across ancestor chain', () => {
    const now = Date.UTC(2027, 0, 2, 10, 0, 0)
    const wtPath = '/tmp/pty-sub-proj'
    const d0 = makeSession({
      id: 'pty-root',
      cwd: wtPath,
      title: 'Root',
      updatedAtMs: now - 20 * 60_000,
      lastEventState: 'done',
      isSubagent: false,
      parentSessionId: null
    })
    const d1 = makeSession({
      id: 'pty-mid',
      cwd: wtPath,
      title: 'Mid',
      updatedAtMs: now - 19 * 60_000,
      lastEventState: 'done',
      isSubagent: true,
      parentSessionId: d0.sessionId
    })
    const d2 = makeSession({
      id: 'pty-leaf',
      cwd: wtPath,
      title: 'Leaf blocked via PTY',
      updatedAtMs: now - 30_000,
      lastEventState: 'done',
      isSubagent: true,
      parentSessionId: d1.sessionId
    })

    const snap = buildDashboardSnapshot(
      [d0, d1, d2],
      createEmptyJournalIndex(),
      new PricingEngine(),
      {
        focusedName: 'main',
        focusedBranch: 'main',
        focusedPath: wtPath,
        liveAgents: [
          {
            terminalId: 'term-leaf',
            sessionId: d2.sessionId,
            agent: 'antigravity',
            title: 'Leaf blocked via PTY',
            state: 'blocked',
            stateStartedAt: now - 5_000,
            workspacePath: wtPath
          }
        ]
      },
      now
    )

    assert.equal(snap.live.agents.find((c) => c.sessionKey === `antigravity:${d0.sessionId}`)?.state, 'waiting')
    assert.equal(snap.live.subagents.find((c) => c.sessionKey === `antigravity:${d1.sessionId}`)?.state, 'waiting')
    assert.equal(snap.live.subagents.find((c) => c.sessionKey === `antigravity:${d2.sessionId}`)?.state, 'blocked')
    assert.equal(snap.sessions.find((s) => s.sessionId === d0.sessionId)?.active, true)
  })

  test('Live View groups 4-layer working Teamwork family under WORKING, counts 1 RUN, aligns car slot [1] 1:1 with Live Race, and auto-expands all nested drawers to depth 3', () => {
    const now = Date.UTC(2027, 0, 2, 10, 0, 0)
    const d0 = makeCard('antigravity:root', 'waiting', 'Teamwork Root', 0, null, now)
    const d1 = makeCard('antigravity:d1', 'waiting', 'teamwork', 0, 'antigravity:root', now)
    const d2 = makeCard('antigravity:d2', 'waiting', 'teamwork_orchestrator', 0, 'antigravity:d1', now)
    const d3 = makeCard('antigravity:d3', 'working', 'teamwork_implementer', 142.5, 'antigravity:d2', now)

    const snap = makeLiveSnapshot([d0], [d1, d2, d3], now)
    const { squads, slotByKey } = buildActiveRaceSquads(snap.live.agents, snap.live.subagents)
    assert.equal(squads.length, 1)
    assert.equal(squads[0].lead.sessionKey, 'antigravity:root')
    assert.equal(slotByKey.get('antigravity:root'), 1)

    const html = renderDashboardShellHtml({ snap, tab: 'live', scope: 'all', locale: 'en', nowMs: now })

    assert.ok(html.includes('data-tp-run-count="1"'), 'HUD RUN count must be 1 for root family with depth-3 working subagent')
    assert.ok(html.includes('● 1 RUN'), 'HUD pill must show active 1 RUN')
    assert.ok(html.includes('tp-brand-live'), 'Header brand emblem must pulse (tp-brand-live) when nested subagent is working')
    assert.ok(html.includes('data-collapse-key="live:working"'), 'Family must be grouped under live:working')
    assert.ok(!html.includes('data-collapse-key="live:waiting"'), 'Family must NOT be relegated to live:waiting')
    assert.ok(html.includes('data-race-agent-key="antigravity:root"'), 'Live Race lead car must bind root')
    assert.match(
      html,
      /data-live-agent-key="antigravity:root"[^>]*data-squad-key="antigravity:root"[^>]*data-car-slot="1"/,
      'List card must carry matching [1] car slot and data-live-agent-key'
    )

    // All three nested subagent drawers must default to `open` so depth 3 is visible immediately
    assert.match(html, /data-collapse-key="subagents:antigravity:root"\s+open>/)
    assert.match(html, /data-collapse-key="subagents:antigravity:d1"\s+open>/)
    assert.match(html, /data-collapse-key="subagents:antigravity:d2"\s+open>/)
    assert.ok(html.includes('data-live-agent-key="antigravity:d3"'))
  })

  test('pure waiting or blocked subagent families do NOT inflate HUD N RUN and group into waiting / blocked respectively', () => {
    const now = Date.UTC(2027, 0, 2, 10, 0, 0)

    // Waiting-only tree
    const waitRoot = makeCard('antigravity:wait-root', 'waiting', 'Waiting Root', 0, null, now)
    const waitChild = makeCard('antigravity:wait-child', 'waiting', 'Waiting Child', 0, 'antigravity:wait-root', now)
    const waitSnap = makeLiveSnapshot([waitRoot], [waitChild], now)
    const waitHtml = renderDashboardShellHtml({ snap: waitSnap, tab: 'live', scope: 'all', locale: 'en', nowMs: now })

    assert.ok(waitHtml.includes('data-tp-run-count="0"'), 'Waiting-only family must NOT count in RUN')
    assert.ok(waitHtml.includes('○ 0 RUN'))
    assert.ok(!waitHtml.includes('tp-brand-live'), 'Header brand emblem must NOT pulse for waiting-only family')
    assert.ok(waitHtml.includes('data-collapse-key="live:waiting"'))
    assert.ok(!waitHtml.includes('data-collapse-key="live:working"'))

    // Blocked-only descendant tree
    const blkRoot = makeCard('antigravity:blk-root', 'waiting', 'Blocked Root', 0, null, now)
    const blkChild = makeCard('antigravity:blk-child', 'blocked', 'Blocked Child', 0, 'antigravity:blk-root', now)
    const blkSnap = makeLiveSnapshot([blkRoot], [blkChild], now)
    const { squads: blkSquads } = buildActiveRaceSquads(blkSnap.live.agents, blkSnap.live.subagents)
    assert.equal(resolveRaceVisualState(blkSquads[0]), 'blocked', 'Live Race must classify waiting root + blocked child as blocked')

    const blkHtml = renderDashboardShellHtml({ snap: blkSnap, tab: 'live', scope: 'all', locale: 'en', nowMs: now })
    assert.ok(blkHtml.includes('data-tp-run-count="0"'), 'Blocked-only family must NOT count in RUN')
    assert.ok(!blkHtml.includes('tp-brand-live'), 'Header brand emblem must NOT pulse for blocked-only family')
    assert.ok(blkHtml.includes('data-collapse-key="live:blocked"'), 'Blocked descendant family must group under live:blocked')
    assert.ok(!blkHtml.includes('data-collapse-key="live:working"'))
  })

  test('cyclic parentSessionId chains (A -> B -> A and C -> A -> B -> A) terminate safely in aggregator and Live View', () => {
    const now = Date.UTC(2027, 0, 2, 10, 0, 0)
    const wtPath = '/tmp/cycle-proj'

    const cycA = makeSession({
      id: 'cyc-a',
      cwd: wtPath,
      title: 'Cycle A',
      updatedAtMs: now - 10_000,
      lastEventState: 'done',
      isSubagent: true,
      parentSessionId: 'cyc-b'
    })
    const cycB = makeSession({
      id: 'cyc-b',
      cwd: wtPath,
      title: 'Cycle B',
      updatedAtMs: now - 10_000,
      lastEventState: 'done',
      isSubagent: true,
      parentSessionId: 'cyc-a'
    })
    const cycC = makeSession({
      id: 'cyc-c',
      cwd: wtPath,
      title: 'Cycle Leaf Working',
      updatedAtMs: now - 1_000,
      lastEventState: 'working',
      isSubagent: true,
      parentSessionId: 'cyc-a'
    })

    const snap = buildDashboardSnapshot(
      [cycA, cycB, cycC],
      createEmptyJournalIndex(),
      new PricingEngine(),
      {
        focusedName: 'main',
        focusedBranch: 'main',
        focusedPath: wtPath,
        liveAgents: []
      },
      now
    )
    assert.equal(snap.live.subagents.find((c) => c.sessionKey === 'antigravity:cyc-a')?.state, 'waiting')
    assert.equal(snap.live.subagents.find((c) => c.sessionKey === 'antigravity:cyc-b')?.state, 'waiting')
    assert.equal(snap.live.subagents.find((c) => c.sessionKey === 'antigravity:cyc-c')?.state, 'working')

    const html = renderDashboardShellHtml({ snap, tab: 'live', scope: 'all', locale: 'en', nowMs: now })
    assert.ok(html.includes('data-tp-run-count="1"'))
    assert.ok(html.includes('data-live-agent-key="antigravity:cyc-c"'))
  })

  test('defensive broken-chain alignment promotes highest non-done node to visible live:working matching Live Race 1:1, and expands drawers across done intermediate nodes', () => {
    const now = Date.UTC(2027, 0, 2, 10, 0, 0)

    // Case A: root(done) -> d1(done) -> d2(waiting) -> d3(working)
    const rootA = makeCard('antigravity:a-root', 'done', 'Done Root', 0, null, now)
    const d1A = makeCard('antigravity:a-d1', 'done', 'Done Mid', 0, 'antigravity:a-root', now)
    const d2A = makeCard('antigravity:a-d2', 'waiting', 'Waiting Orchestrator', 0, 'antigravity:a-d1', now)
    const d3A = makeCard('antigravity:a-d3', 'working', 'Working Implementer', 88, 'antigravity:a-d2', now)
    const snapA = makeLiveSnapshot([rootA], [d1A, d2A, d3A], now)
    const htmlA = renderDashboardShellHtml({ snap: snapA, tab: 'live', scope: 'all', locale: 'en', nowMs: now })

    assert.ok(htmlA.includes('data-tp-run-count="1"'), 'Broken-chain active family must count in RUN')
    assert.ok(htmlA.includes('data-collapse-key="live:working"'), 'Promoted d2 must appear in visible live:working group')
    assert.ok(htmlA.includes('data-race-agent-key="antigravity:a-d2"'), 'Live Race promotes d2 as Squad Lead')
    assert.match(
      htmlA,
      /data-collapse-key="live:working"[\s\S]*data-live-agent-key="antigravity:a-d2"[^>]*data-squad-key="antigravity:a-d2"[^>]*data-car-slot="1"/,
      'Visible live:working card for d2 must carry matching [1] car slot'
    )
    assert.match(htmlA, /data-collapse-key="subagents:antigravity:a-d2"\s+open>/)
    assert.ok(htmlA.includes('↳ 1·a'), 'd3 must render as wingman under promoted d2')

    // Case B: root(done) -> d1(done) -> d2(done) -> d3(working)
    const rootB = makeCard('antigravity:b-root', 'done', 'Done Root', 0, null, now)
    const d1B = makeCard('antigravity:b-d1', 'done', 'Done D1', 0, 'antigravity:b-root', now)
    const d2B = makeCard('antigravity:b-d2', 'done', 'Done D2', 0, 'antigravity:b-d1', now)
    const d3B = makeCard('antigravity:b-d3', 'working', 'Working Leaf', 64, 'antigravity:b-d2', now)
    const snapB = makeLiveSnapshot([rootB], [d1B, d2B, d3B], now)
    const htmlB = renderDashboardShellHtml({ snap: snapB, tab: 'live', scope: 'all', locale: 'en', nowMs: now })

    assert.ok(htmlB.includes('data-tp-run-count="1"'))
    assert.ok(htmlB.includes('data-race-agent-key="antigravity:b-d3"'))
    assert.match(
      htmlB,
      /data-collapse-key="live:working"[\s\S]*data-live-agent-key="antigravity:b-d3"[^>]*data-squad-key="antigravity:b-d3"[^>]*data-car-slot="1"/
    )

    // Case C: root(waiting) -> d1(done) -> d2(working) -> intermediate done drawer & group must auto-open
    const rootC = makeCard('antigravity:c-root', 'waiting', 'Waiting Root', 0, null, now)
    const d1C = makeCard('antigravity:c-d1', 'done', 'Done Intermediate', 0, 'antigravity:c-root', now)
    const d2C = makeCard('antigravity:c-d2', 'working', 'Working Grandchild', 55, 'antigravity:c-d1', now)
    const snapC = makeLiveSnapshot([rootC], [d1C, d2C], now)
    const htmlC = renderDashboardShellHtml({ snap: snapC, tab: 'live', scope: 'all', locale: 'en', nowMs: now })

    assert.ok(htmlC.includes('data-tp-run-count="1"'))
    assert.ok(htmlC.includes('data-collapse-key="live:working"'))
    assert.match(htmlC, /data-collapse-key="subagents:antigravity:c-root"\s+open>/)
    assert.match(htmlC, /data-collapse-key="subagents:antigravity:c-root:done"\s+open>/)
    assert.match(htmlC, /data-collapse-key="subagents:antigravity:c-d1"\s+open>/)
  })

  test('worker statusBar.update stays active (icon=zap, tone=accent) when only a subagent is working at 0 tok/s thinking pause', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-subagent-statusbar-'))
    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrca = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    try {
      const orcaDir = path.join(tmpHome, 'orca-data')
      const wtPath = path.join(tmpHome, 'repo')
      const codexSessDir = path.join(tmpHome, '.codex', 'sessions', '2027', '01', '02')
      fs.mkdirSync(orcaDir, { recursive: true })
      fs.mkdirSync(wtPath, { recursive: true })
      fs.mkdirSync(codexSessDir, { recursive: true })

      const now = Date.now()
      const parentId = 'sb-parent-001'
      const childId = 'sb-child-001'

      // Parent finished 40s ago (done -> elevated to waiting by active child, 0 tok/s)
      const parentTs1 = new Date(now - 50_000).toISOString()
      const parentTs2 = new Date(now - 40_000).toISOString()
      fs.writeFileSync(
        path.join(codexSessDir, `rollout-${parentId}.jsonl`),
        [
          JSON.stringify({ timestamp: parentTs1, type: 'session_meta', payload: { id: parentId, cwd: wtPath } }),
          JSON.stringify({ timestamp: parentTs1, type: 'turn_context', payload: { cwd: wtPath, model: 'gpt-6.1-sol' } }),
          JSON.stringify({
            timestamp: parentTs2,
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: { total_tokens: 1200 },
                last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 }
              }
            }
          }),
          JSON.stringify({ timestamp: parentTs2, type: 'event_msg', payload: { type: 'task_complete' } })
        ].join('\n') + '\n',
        'utf8'
      )

      // Child subagent has a turn 20s ago (outside 8s live TPS window => 0 tok/s) and is still working (thinking pause < 90s)
      const childTs1 = new Date(now - 25_000).toISOString()
      const childTs2 = new Date(now - 20_000).toISOString()
      const childFile = path.join(codexSessDir, `rollout-${childId}.jsonl`)
      fs.writeFileSync(
        childFile,
        [
          JSON.stringify({
            timestamp: childTs1,
            type: 'session_meta',
            payload: { id: childId, cwd: wtPath, source: { subagent: { parent_id: parentId } } }
          }),
          JSON.stringify({ timestamp: childTs1, type: 'turn_context', payload: { cwd: wtPath, model: 'gpt-6.1-sol' } }),
          JSON.stringify({
            timestamp: childTs2,
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: { total_tokens: 600 },
                last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 }
              }
            }
          }),
          JSON.stringify({ timestamp: childTs2, type: 'event_msg', payload: { type: 'task_started' } })
        ].join('\n') + '\n',
        'utf8'
      )
      // Align mtime with event timestamp so live TPS stays 0 while working state remains within 90s window
      const childMtime = new Date(now - 20_000)
      fs.utimesSync(childFile, childMtime, childMtime)

      process.env.TOKEN_PULSE_HOME_DIR = tmpHome
      process.env.TOKEN_PULSE_ORCA_DATA_DIR = orcaDir

      const host = mockHost({
        settings: { pricingSyncHours: 6, livePollSeconds: 5, quotaAlertPercent: 0, dailyBudgetUsd: 0 },
        results: {
          'workspace.list': () => ({
            workspaces: [
              { id: 'ws-sb', kind: 'worktree', name: 'main', project: 'repo', path: wtPath, branch: 'refs/heads/main', hostId: 'local' }
            ],
            truncated: false
          }),
          'workspace.readContext': () => ({ workspaceId: 'ws-sb', branch: 'refs/heads/main', displayName: 'main', terminals: [] }),
          'agents.list': () => ({ agents: [] }),
          'agent.listSessions': () => ({ sessions: [], truncated: false }),
          'statusBar.update': () => ({ ok: true })
        }
      })

      const worker = await mountWorker(workerModule, { host })
      try {
        const snap = await worker.request('dashboard.get', { forceScan: true })
        assert.equal(snap.live.tps.liveTps, 0, 'Precondition: thinking pause must have 0 tok/s liveTps')
        assert.equal(snap.live.agents.find((c) => c.sessionKey === `codex:${parentId}`)?.state, 'waiting')
        assert.equal(snap.live.subagents.find((c) => c.sessionKey === `codex:${childId}`)?.state, 'working')

        await worker.request('view.set', { tab: 'live' })
        const sbCalls = host.callsOf('statusBar.update') as Array<{ icon?: string; tone?: string }>
        assert.ok(sbCalls.length >= 1, 'statusBar.update must be invoked')
        const lastCall = sbCalls[sbCalls.length - 1]
        assert.equal(lastCall.icon, 'zap', 'Status bar icon must stay active (zap) when subagent is working at 0 tok/s')
        assert.equal(lastCall.tone, 'accent', 'Status bar tone must stay accent when subagent is working at 0 tok/s')
      } finally {
        await worker.deactivate()
      }
    } finally {
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      if (prevOrca === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = prevOrca
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
