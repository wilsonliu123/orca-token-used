import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { buildDashboardSnapshot } from './aggregator'
import type { JournalIndex } from './journal'
import {
  applyCodexLines,
  createEmptySessionState,
  mergeSessionTranscriptStates,
  type SessionTranscriptState
} from './parsers'
import { PricingEngine } from './pricing'
import { computeLocalRollingUsage } from './quotas'
import { extractCodexUuidFromFilename } from './scanner'

function emptyJournal(): JournalIndex {
  return {
    byNativeId: new Map(),
    accountHomes: new Map()
  }
}

function makeCodexLine(params: {
  timestamp: string
  cumulativeTotal: number
  input: number
  output: number
  reasoning?: number
  cachedInput?: number
  cacheWrite?: number
}): string {
  const reasoning = params.reasoning ?? 0
  const cachedInput = params.cachedInput ?? 0
  const cacheWrite = params.cacheWrite ?? 0
  return JSON.stringify({
    timestamp: params.timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: params.cumulativeTotal },
        last_token_usage: {
          input_tokens: params.input + cachedInput,
          cached_input_tokens: cachedInput,
          cache_write_input_tokens: cacheWrite,
          output_tokens: params.output + reasoning,
          reasoning_output_tokens: reasoning
        }
      }
    }
  })
}

function makeCodexSessionMeta(sessionId: string, timestamp: string, cwd = '/repo/app'): string {
  return JSON.stringify({
    timestamp,
    type: 'session_meta',
    payload: { id: sessionId, cwd, originator: 'codex_cli_rs' }
  })
}

function makeCodexTurnContext(model: string, timestamp: string): string {
  return JSON.stringify({
    timestamp,
    type: 'turn_context',
    payload: { model }
  })
}

function buildCodexState(
  sessionId: string,
  filePath: string,
  lines: string[],
  opts?: { lastSizeBytes?: number; orcaObserved?: boolean }
): SessionTranscriptState {
  const st = createEmptySessionState(sessionId, 'codex', filePath)
  applyCodexLines(st, lines)
  st.lastSizeBytes = opts?.lastSizeBytes ?? lines.join('\n').length
  st.lastMtimeMs = st.updatedAtMs
  if (opts?.orcaObserved !== undefined) st.orcaObserved = opts.orcaObserved
  return st
}

describe('Issue #46: Codex multi-rollout session merging across Stats and Quotas', () => {
  const now = Date.parse('2026-04-15T12:00:00.000Z')
  const pricing = new PricingEngine()
  const runtime = {
    focusedId: null,
    focusedProject: null,
    focusedName: null,
    focusedBranch: null,
    focusedPath: null,
    liveAgents: []
  }

  test('#46 Positive 1: merges non-overlapping multi-rollout segments consistently in Stats and Quotas', () => {
    const sid = '01961234-5678-7abc-def0-1234567890ab'
    const fileA = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}_seg1.jsonl`, [
      makeCodexSessionMeta(sid, '2026-04-15T10:00:00.000Z'),
      makeCodexTurnContext('gpt-5-codex', '2026-04-15T10:00:01.000Z'),
      makeCodexLine({ timestamp: '2026-04-15T10:00:10.000Z', cumulativeTotal: 100, input: 80, output: 20 }),
      JSON.stringify({ timestamp: '2026-04-15T10:00:11.000Z', type: 'event_msg', payload: { type: 'task_complete' } })
    ])
    const fileB = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-30-00-${sid}_seg2.jsonl`, [
      makeCodexSessionMeta(sid, '2026-04-15T10:30:00.000Z'),
      makeCodexTurnContext('gpt-5.2-codex', '2026-04-15T10:30:01.000Z'),
      JSON.stringify({ timestamp: '2026-04-15T10:30:02.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
      makeCodexLine({ timestamp: '2026-04-15T10:30:10.000Z', cumulativeTotal: 160, input: 40, output: 20 })
    ], { orcaObserved: true })

    const origASize = fileA.turnsByKey.size
    const origBSize = fileB.turnsByKey.size

    const merged = mergeSessionTranscriptStates([fileA, fileB])
    assert.equal(merged.length, 1)
    assert.equal(merged[0].latestModel, 'gpt-5.2-codex')
    assert.equal(merged[0].lastEventState, 'working')
    assert.equal(merged[0].createdAtMs, Date.parse('2026-04-15T10:00:00.000Z'))
    assert.equal(merged[0].updatedAtMs, Date.parse('2026-04-15T10:30:10.000Z'))

    const dash = buildDashboardSnapshot([fileA, fileB], emptyJournal(), pricing, runtime, now)
    const quota = computeLocalRollingUsage([fileA, fileB], pricing, now)

    assert.equal(dash.periods.all.day.tokens.total, 160)
    assert.equal(quota.codex.window7d.totalTokens, 160)
    assert.equal(quota.codex.window5h.totalTokens, 160)
    assert.equal(dash.sessionsAll?.[0]?.modelLabel, 'gpt-5.2-codex')
    assert.equal(dash.periods.all.day.provenance?.orca.tokens, 160)
    // Pure merge: must not mutate input states
    assert.equal(fileA.turnsByKey.size, origASize)
    assert.equal(fileB.turnsByKey.size, origBSize)
    assert.equal(fileA.orcaObserved, undefined)
  })

  test('#46 Positive 2: deduplicates overlapping prefix across multi-rollout files', () => {
    const sid = '01961234-5678-7abc-def0-1234567890ac'
    const fileA = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}_seg1.jsonl`, [
      makeCodexSessionMeta(sid, '2026-04-15T10:00:00.000Z'),
      makeCodexTurnContext('gpt-5-codex', '2026-04-15T10:00:01.000Z'),
      makeCodexLine({ timestamp: '2026-04-15T10:00:10.000Z', cumulativeTotal: 100, input: 80, output: 20 })
    ])
    const fileB = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-15-00-${sid}_seg2.jsonl`, [
      makeCodexSessionMeta(sid, '2026-04-15T10:00:00.000Z'),
      makeCodexTurnContext('gpt-5-codex', '2026-04-15T10:00:01.000Z'),
      makeCodexLine({ timestamp: '2026-04-15T10:00:10.000Z', cumulativeTotal: 100, input: 80, output: 20 }),
      makeCodexLine({ timestamp: '2026-04-15T10:15:10.000Z', cumulativeTotal: 160, input: 40, output: 20 })
    ])

    const dash = buildDashboardSnapshot([fileA, fileB], emptyJournal(), pricing, runtime, now)
    const quota = computeLocalRollingUsage([fileA, fileB], pricing, now)

    assert.equal(dash.periods.all.day.tokens.total, 160)
    assert.equal(quota.codex.window7d.totalTokens, 160)
  })

  test('#46 Positive 3: deduplicates cross-file replayed heartbeat with +90s timestamp', () => {
    const sid = '01961234-5678-7abc-def0-1234567890ad'
    const fileA = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}_seg1.jsonl`, [
      makeCodexSessionMeta(sid, '2026-04-15T10:00:00.000Z'),
      makeCodexTurnContext('gpt-5-codex', '2026-04-15T10:00:01.000Z'),
      makeCodexLine({ timestamp: '2026-04-15T10:00:10.000Z', cumulativeTotal: 100, input: 80, output: 20 })
    ])
    const fileB = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-01-40-${sid}_seg2.jsonl`, [
      makeCodexSessionMeta(sid, '2026-04-15T10:01:40.000Z'),
      makeCodexTurnContext('gpt-5-codex', '2026-04-15T10:01:40.000Z'),
      // Same cumulativeTotal and last_token_usage replayed 90 seconds later
      makeCodexLine({ timestamp: '2026-04-15T10:01:40.000Z', cumulativeTotal: 100, input: 80, output: 20 })
    ])

    const dash = buildDashboardSnapshot([fileA, fileB], emptyJournal(), pricing, runtime, now)
    const quota = computeLocalRollingUsage([fileA, fileB], pricing, now)
    const merged = mergeSessionTranscriptStates([fileB, fileA])

    assert.equal(dash.periods.all.day.tokens.total, 100)
    assert.equal(quota.codex.window7d.totalTokens, 100)
    assert.equal(merged.length, 1)
    assert.equal(merged[0].turnsByKey.size, 1)
    assert.equal(
      merged[0].turnsByKey.get('codex-100')?.timestampMs,
      Date.parse('2026-04-15T10:00:10.000Z'),
      'Deduplicated replayed heartbeat must keep the earlier original event timestamp'
    )
    assert.equal(merged[0].createdAtMs, Date.parse('2026-04-15T10:00:00.000Z'))
    assert.equal(merged[0].updatedAtMs, Date.parse('2026-04-15T10:01:40.000Z'))
  })

  test('#46 Positive 4: preserves colliding cumulativeTotal after reset when usage fingerprint differs', () => {
    const sid = '01961234-5678-7abc-def0-1234567890ae'
    const fileA = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}_seg1.jsonl`, [
      makeCodexSessionMeta(sid, '2026-04-15T10:00:00.000Z'),
      makeCodexTurnContext('gpt-5-codex', '2026-04-15T10:00:01.000Z'),
      makeCodexLine({ timestamp: '2026-04-15T10:00:10.000Z', cumulativeTotal: 100, input: 80, output: 20 }),
      makeCodexLine({ timestamp: '2026-04-15T10:05:10.000Z', cumulativeTotal: 500, input: 300, output: 100 })
    ])
    const fileB = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T11-00-00-${sid}_seg2.jsonl`, [
      makeCodexSessionMeta(sid, '2026-04-15T11:00:00.000Z'),
      makeCodexTurnContext('gpt-5-codex', '2026-04-15T11:00:01.000Z'),
      // Cumulative counter reset to 100, but different input/output composition
      makeCodexLine({ timestamp: '2026-04-15T11:00:10.000Z', cumulativeTotal: 100, input: 60, output: 40 })
    ])

    const dashAB = buildDashboardSnapshot([fileA, fileB], emptyJournal(), pricing, runtime, now)
    const quotaAB = computeLocalRollingUsage([fileA, fileB], pricing, now)
    const dashBA = buildDashboardSnapshot([fileB, fileA], emptyJournal(), pricing, runtime, now)
    const quotaBA = computeLocalRollingUsage([fileB, fileA], pricing, now)

    assert.equal(dashAB.periods.all.day.tokens.total, 600)
    assert.equal(quotaAB.codex.window7d.totalTokens, 600)
    assert.equal(dashBA.periods.all.day.tokens.total, 600)
    assert.equal(quotaBA.codex.window7d.totalTokens, 600)
  })

  test('#46 Negative 1: exact duplicate copy of the same rollout file does not double-count', () => {
    const sid = '01961234-5678-7abc-def0-1234567890af'
    const lines = [
      makeCodexSessionMeta(sid, '2026-04-15T10:00:00.000Z'),
      makeCodexTurnContext('gpt-5-codex', '2026-04-15T10:00:01.000Z'),
      makeCodexLine({ timestamp: '2026-04-15T10:00:10.000Z', cumulativeTotal: 100, input: 80, output: 20 })
    ]
    const copy1 = buildCodexState(sid, `/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}.jsonl`, lines)
    const copy2 = buildCodexState(sid, `/orca/codex-accounts/a1/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}.jsonl`, lines)

    const dash = buildDashboardSnapshot([copy1, copy2], emptyJournal(), pricing, runtime, now)
    const quota = computeLocalRollingUsage([copy1, copy2], pricing, now)

    assert.equal(dash.periods.all.day.tokens.total, 100)
    assert.equal(quota.codex.window7d.totalTokens, 100)
  })

  test('#46 Negative 2: preserves I-5 compacted single-winner protection while keeping non-overlapping distinct Codex compacted segments', () => {
    // Part A: Compacted copy (50,000) vs partial copy (1,500) must stay 50,000 (including for Codex same-rollout copy)
    const sameSid = '01961234-5678-7abc-def0-1234567890b0'
    const compactedSame = createEmptySessionState(
      sameSid,
      'codex',
      `/archive/rollout-2026-04-10T10-00-00-${sameSid}.jsonl`
    )
    compactedSame.createdAtMs = now - 5 * 86_400_000 - 3600_000
    compactedSame.updatedAtMs = now - 5 * 86_400_000
    compactedSame.lastSizeBytes = 100_000
    compactedSame.isCompacted = true
    compactedSame.turnsByKey.set('d0', {
      turnKey: 'd0',
      timestampMs: now - 5 * 86_400_000,
      input: 40_000,
      output: 10_000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 50_000,
      durationSec: 100,
      tps: 100,
      model: 'gpt-5-codex',
      explicitCostUsd: null,
      turnCount: 50
    })

    const partialSame = createEmptySessionState(
      sameSid,
      'codex',
      `/partial/rollout-2026-04-10T10-00-00-${sameSid}.jsonl`
    )
    partialSame.createdAtMs = now - 4 * 86_400_000 - 10_000
    partialSame.updatedAtMs = now - 4 * 86_400_000
    partialSame.lastSizeBytes = 2000
    partialSame.turnsByKey.set('codex-1500', {
      turnKey: 'codex-1500',
      timestampMs: now - 4 * 86_400_000,
      input: 1200,
      output: 300,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 1500,
      durationSec: 2,
      tps: 150,
      model: 'gpt-5-codex',
      explicitCostUsd: null
    })

    const dashSame = buildDashboardSnapshot([partialSame, compactedSame], emptyJournal(), pricing, runtime, now)
    const quotaSame = computeLocalRollingUsage([partialSame, compactedSame], pricing, now)
    assert.equal(dashSame.periods.all.week.tokens.total, 50_000)
    assert.equal(quotaSame.codex.window7d.totalTokens, 50_000)

    // Part B: Two distinct Codex rollout segments on the same day with strictly non-overlapping intervals
    // both compacted to key `d0` must NOT overwrite each other
    const splitSid = '01961234-5678-7abc-def0-1234567890b1'
    const seg1 = createEmptySessionState(
      splitSid,
      'codex',
      `/home/.codex/sessions/2026/04/12/rollout-2026-04-12T08-00-00-${splitSid}_0196aaaa-1111-7111-8111-111111111111.jsonl`
    )
    seg1.createdAtMs = Date.parse('2026-04-12T08:00:00.000Z')
    seg1.updatedAtMs = Date.parse('2026-04-12T08:30:00.000Z')
    seg1.lastSizeBytes = 20_000
    seg1.isCompacted = true
    seg1.turnsByKey.set('d0', {
      turnKey: 'd0',
      timestampMs: Date.parse('2026-04-12T08:30:00.000Z'),
      input: 8_000,
      output: 2_000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 10_000,
      durationSec: 20,
      tps: 100,
      model: 'gpt-5-codex',
      explicitCostUsd: null,
      turnCount: 10
    })

    const seg2 = createEmptySessionState(
      splitSid,
      'codex',
      `/home/.codex/sessions/2026/04/12/rollout-2026-04-12T14-00-00-${splitSid}_0196bbbb-2222-7222-8222-222222222222.jsonl`
    )
    seg2.createdAtMs = Date.parse('2026-04-12T14:00:00.000Z')
    seg2.updatedAtMs = Date.parse('2026-04-12T14:45:00.000Z')
    seg2.lastSizeBytes = 30_000
    seg2.isCompacted = true
    seg2.turnsByKey.set('d0', {
      turnKey: 'd0',
      timestampMs: Date.parse('2026-04-12T14:45:00.000Z'),
      input: 12_000,
      output: 3_000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 15_000,
      durationSec: 30,
      tps: 100,
      model: 'gpt-5-codex',
      explicitCostUsd: null,
      turnCount: 15
    })

    const dashSplit = buildDashboardSnapshot([seg1, seg2], emptyJournal(), pricing, runtime, now)
    const quotaSplit = computeLocalRollingUsage([seg1, seg2], pricing, now)
    assert.equal(dashSplit.periods.all.week.tokens.total, 25_000)
    assert.equal(quotaSplit.codex.window7d.totalTokens, 25_000)
    assert.equal(quotaSplit.codex.window7d.turnCount, 25)

    // Part C: Overlapping distinct compacted segments must fall back to single-winner
    const seg2Overlap = createEmptySessionState(splitSid, 'codex', seg2.filePath)
    seg2Overlap.createdAtMs = Date.parse('2026-04-12T08:15:00.000Z')
    seg2Overlap.updatedAtMs = Date.parse('2026-04-12T09:00:00.000Z')
    seg2Overlap.lastSizeBytes = 30_000
    seg2Overlap.isCompacted = true
    seg2Overlap.turnsByKey.set('d0', {
      ...seg2.turnsByKey.get('d0')!,
      timestampMs: Date.parse('2026-04-12T09:00:00.000Z')
    })

    const dashOverlap = buildDashboardSnapshot([seg1, seg2Overlap], emptyJournal(), pricing, runtime, now)
    const quotaOverlap = computeLocalRollingUsage([seg1, seg2Overlap], pricing, now)
    assert.equal(dashOverlap.periods.all.week.tokens.total, 15_000)
    assert.equal(quotaOverlap.codex.window7d.totalTokens, 15_000)
  })

  test('#46 Filename parsing: extracts sessionId from .jsonl, .jsonl.zst, and <sessionId>_<rolloutId> names', () => {
    const sid = '01961234-5678-7abc-def0-1234567890ab'
    const rid = '01969999-aaaa-7bbb-cccc-fedcba987654'
    assert.equal(
      extractCodexUuidFromFilename(`/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}.jsonl`),
      sid
    )
    assert.equal(
      extractCodexUuidFromFilename(`/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}.jsonl.zst`),
      sid
    )
    assert.equal(
      extractCodexUuidFromFilename(`/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}_${rid}.jsonl`),
      sid
    )
    assert.equal(
      extractCodexUuidFromFilename(`/home/.codex/sessions/2026/04/15/rollout-2026-04-15T10-00-00-${sid}_${rid}.jsonl.zst`),
      sid
    )
    assert.equal(
      extractCodexUuidFromFilename(`C:\\Users\\alice\\.codex\\sessions\\2026\\04\\15\\rollout-2026-04-15T10-00-00-${sid}_${rid}.jsonl.zst`),
      sid
    )
  })
})
