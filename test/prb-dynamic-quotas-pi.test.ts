import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildDashboardSnapshot, mapOrcaAgentKind } from '../src/aggregator'
import type { JournalIndex } from '../src/journal'
import {
  AGENT_COLORS,
  renderDashboardShellHtml,
  renderQuotasView
} from '../src/panel/app'
import { buildProviderWindowReadings } from '../src/panel/cockpit-gauges'
import { getMessages } from '../src/panel/i18n'
import { PricingEngine } from '../src/pricing'
import type {
  AgentKind,
  DashboardSnapshot,
  QuotaAccountSummary,
  QuotaProviderKind,
  QuotaProviderSnapshot,
  QuotasSnapshot,
  QuotaWindow
} from '../src/protocol'
import { parseOrcaAccountListPayload, QuotaEngine } from '../src/quotas'
import { HISTORICAL_CACHE_STORAGE_KEY, TranscriptScanner } from '../src/scanner'
import * as workerModule from '../src/worker'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const MANIFEST_PATH = path.join(REPO_ROOT, 'orca-plugin.json')
const STYLES_CSS_PATH = path.join(REPO_ROOT, 'src', 'panel', 'styles.css')

const FIXED_NOW = new Date(2026, 11, 30, 12, 0, 0, 0).getTime()

const NON_PROVIDER_RATE_LIMIT_KEYS = [
  'grokAuthConfigured',
  'cursorAuthConfigured',
  'copilotAuthConfigured',
  'opencodeGoApiKeyConfigured',
  'deepseekApiKeyConfigured',
  'minimaxApiKeyConfigured',
  'minimaxCookieConfigured',
  'zcodePlanApiKeyConfigured',
  'cursorStatusRevision',
  'claudeTarget',
  'codexTarget',
  'antigravityTarget',
  'antigravityAccounts',
  'inactiveAntigravityReads',
  'inactiveClaudeAccounts',
  'inactiveCodexAccounts'
] as const

function makeWindow(
  usedPercent: number,
  windowMinutes: number,
  resetsAtOffsetMs: number,
  resetDescription: string | null = null
): QuotaWindow {
  return {
    usedPercent,
    windowMinutes,
    resetsAt: FIXED_NOW + resetsAtOffsetMs,
    resetDescription
  }
}

function makeUnavailableEntry(provider: string) {
  return {
    provider,
    status: 'unavailable',
    error: null,
    session: null,
    weekly: null,
    buckets: [],
    updatedAt: FIXED_NOW - 10_000
  }
}

function makeTwoPoolAntigravityBuckets(
  gemini5h: number,
  gemini7d: number,
  claude5h: number,
  claude7d: number
) {
  return [
    {
      name: 'Gemini Models · Five Hour Limit Remaining',
      group: 'Gemini Models',
      windowName: 'Five Hour Limit Remaining',
      usedPercent: gemini5h,
      windowMinutes: 300,
      resetsAt: FIXED_NOW + 3 * 3600_000,
      resetDescription: null
    },
    {
      name: 'Gemini Models · Weekly Limit Remaining',
      group: 'Gemini Models',
      windowName: 'Weekly Limit Remaining',
      usedPercent: gemini7d,
      windowMinutes: 10080,
      resetsAt: FIXED_NOW + 4 * 86_400_000,
      resetDescription: null
    },
    {
      name: 'Claude and GPT models · Five Hour Limit Remaining',
      group: 'Claude and GPT models',
      windowName: 'Five Hour Limit Remaining',
      usedPercent: claude5h,
      windowMinutes: 300,
      resetsAt: FIXED_NOW + 2 * 3600_000,
      resetDescription: null
    },
    {
      name: 'Claude and GPT models · Weekly Limit Remaining',
      group: 'Claude and GPT models',
      windowName: 'Weekly Limit Remaining',
      usedPercent: claude7d,
      windowMinutes: 10080,
      resetsAt: FIXED_NOW + 5 * 86_400_000,
      resetDescription: null
    }
  ]
}

interface Full30KeyOverrides {
  rateLimits?: Record<string, unknown>
  result?: Record<string, unknown>
}

/**
 * Builds an authentic 30-key `result.rateLimits` payload matching `orca account list --json`.
 * Defaults all 11 dynamic providers to `unavailable` and all 8 `*Configured` flags to `false`.
 */
function build30KeyAccountListPayload(overrides: Full30KeyOverrides = {}) {
  const defaultRateLimits: Record<string, unknown> = {
    // 14 providers
    claude: {
      provider: 'claude',
      status: 'ok',
      error: null,
      session: makeWindow(24, 300, 2 * 3600_000, 'in 2h'),
      weekly: makeWindow(37, 10080, 4 * 86_400_000, 'Sun 10:00 AM'),
      updatedAt: FIXED_NOW - 5_000
    },
    codex: {
      provider: 'codex',
      status: 'ok',
      error: null,
      session: null,
      weekly: makeWindow(41, 10080, 3 * 86_400_000, 'Fri 3:00 PM'),
      updatedAt: FIXED_NOW - 4_000
    },
    antigravity: {
      provider: 'antigravity',
      status: 'ok',
      error: null,
      session: makeWindow(15, 300, 3 * 3600_000),
      weekly: makeWindow(5, 10080, 4 * 86_400_000),
      buckets: makeTwoPoolAntigravityBuckets(15, 5, 31, 13),
      updatedAt: FIXED_NOW - 3_000
    },
    grok: makeUnavailableEntry('grok'),
    opencodeGo: makeUnavailableEntry('opencode-go'),
    gemini: makeUnavailableEntry('gemini'),
    cursor: makeUnavailableEntry('cursor'),
    copilot: makeUnavailableEntry('copilot'),
    kimi: makeUnavailableEntry('kimi'),
    minimax: makeUnavailableEntry('minimax'),
    deepseek: makeUnavailableEntry('deepseek'),
    zcode: makeUnavailableEntry('zcode'),
    muse: makeUnavailableEntry('muse'),
    mistralVibe: makeUnavailableEntry('mistral-vibe'),
    // 9 config / revision flags
    grokAuthConfigured: false,
    cursorAuthConfigured: false,
    copilotAuthConfigured: false,
    opencodeGoApiKeyConfigured: false,
    deepseekApiKeyConfigured: false,
    minimaxApiKeyConfigured: false,
    minimaxCookieConfigured: false,
    zcodePlanApiKeyConfigured: false,
    cursorStatusRevision: 7,
    // 3 target metadata keys
    claudeTarget: { accountId: 'cl-1', email: 'claude@example.test' },
    codexTarget: { accountId: 'cx-1', email: 'codex@example.test' },
    antigravityTarget: { accountId: 'ag-1', email: 'agy@example.test' },
    // 4 multi-account arrays
    antigravityAccounts: [
      {
        accountId: 'ag-1',
        email: 'agy@example.test',
        active: true,
        rateLimits: {
          status: 'ok',
          error: null,
          session: makeWindow(15, 300, 3 * 3600_000),
          weekly: makeWindow(5, 10080, 4 * 86_400_000),
          buckets: []
        }
      }
    ],
    inactiveAntigravityReads: [],
    inactiveClaudeAccounts: [],
    inactiveCodexAccounts: []
  }

  const rateLimits = {
    ...defaultRateLimits,
    ...(overrides.rateLimits ?? {})
  }

  const result: Record<string, unknown> = {
    claude: {
      accounts: [{ id: 'cl-1', email: 'claude@example.test', authKind: 'oauth' }],
      activeAccountId: 'cl-1'
    },
    codex: {
      accounts: [],
      activeAccountId: null,
      systemDefault: {
        hasAuth: true,
        authKind: 'oauth',
        email: 'codex@example.test',
        providerAccountId: 'cx-1'
      }
    },
    antigravity: {
      accounts: [{ id: 'ag-1', email: 'agy@example.test', authMethod: 'consumer' }],
      activeAccountId: 'ag-1',
      currentAccount: { id: 'ag-1', email: 'agy@example.test', authMethod: 'consumer' }
    },
    ...(overrides.result ?? {}),
    rateLimits
  }

  return { ok: true, result }
}

function emptyJournalIndex(): JournalIndex {
  return {
    titlesBySession: new Map(),
    accountHomes: new Map(),
    codexDefaultModel: null,
    claudeDefaultModel: null,
    geminiDefaultModel: null
  }
}

function makeDashboardWithQuotas(quotas: QuotasSnapshot): DashboardSnapshot {
  const emptyTokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    costUsd: 0
  }
  const emptyTps = { liveTps: 0, avgTps: 0, peakTps: 0 }
  const emptyPeriod = {
    tokens: emptyTokens,
    tps: emptyTps,
    previousTotalTokens: null,
    deltaPercent: null,
    buckets: [],
    byAgent: []
  }
  return {
    generatedAt: FIXED_NOW,
    workspace: { id: null, project: null, name: null, branch: null, path: null },
    pricing: { source: 'builtin', syncedAt: null, modelCount: 0, lastError: null },
    quotas,
    live: { tokens: emptyTokens, tps: emptyTps, agents: [], subagents: [] },
    sessions: [],
    periods: {
      all: { day: emptyPeriod, week: emptyPeriod, month: emptyPeriod },
      worktree: { day: emptyPeriod, week: emptyPeriod, month: emptyPeriod }
    }
  }
}

interface ExtractedQuotaCard {
  label: string
  normalizedId: string
  html: string
}

function normalizeProviderIdFromLabel(label: string): string {
  const compact = label.toLowerCase().replace(/[^a-z0-9]+/g, '')
  switch (compact) {
    case 'claude':
    case 'claudecode':
      return 'claude'
    case 'codex':
    case 'openaicodex':
      return 'codex'
    case 'antigravity':
    case 'agy':
      return 'antigravity'
    case 'grok':
    case 'xai':
    case 'xaigrok':
      return 'grok'
    case 'opencodego':
      return 'opencode-go'
    case 'gemini':
    case 'geminicli':
      return 'gemini'
    case 'cursor':
      return 'cursor'
    case 'copilot':
    case 'githubcopilot':
      return 'copilot'
    case 'kimi':
    case 'kimicode':
    case 'moonshotkimi':
      return 'kimi'
    case 'minimax':
      return 'minimax'
    case 'deepseek':
      return 'deepseek'
    case 'zcode':
      return 'zcode'
    case 'muse':
      return 'muse'
    case 'mistralvibe':
      return 'mistral-vibe'
    default:
      return label.trim().toLowerCase()
  }
}

function extractQuotaCards(html: string): ExtractedQuotaCard[] {
  const cards: ExtractedQuotaCard[] = []
  const re = /<section\b[^>]*class="[^"]*\btp-quota-card\b[^"]*"[^>]*aria-label="([^"]+)"[^>]*>[\s\S]*?<\/section>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const label = match[1]
    cards.push({
      label,
      normalizedId: normalizeProviderIdFromLabel(label),
      html: match[0]
    })
  }
  return cards
}

function makeLocalUsageFixture(tokens5h: number, cost5h: number, tokens7d: number, cost7d: number) {
  return {
    window5h: {
      totalTokens: tokens5h,
      inputTokens: Math.round(tokens5h * 0.6),
      outputTokens: Math.round(tokens5h * 0.25),
      reasoningTokens: Math.round(tokens5h * 0.05),
      cacheReadTokens: Math.round(tokens5h * 0.08),
      cacheWriteTokens: Math.round(tokens5h * 0.02),
      costUsd: cost5h,
      turnCount: 14,
      sessionCount: 3,
      rateLimitHits: null
    },
    window7d: {
      totalTokens: tokens7d,
      inputTokens: Math.round(tokens7d * 0.6),
      outputTokens: Math.round(tokens7d * 0.25),
      reasoningTokens: Math.round(tokens7d * 0.05),
      cacheReadTokens: Math.round(tokens7d * 0.08),
      cacheWriteTokens: Math.round(tokens7d * 0.02),
      costUsd: cost7d,
      turnCount: 82,
      sessionCount: 11,
      rateLimitHits: null
    }
  }
}

function makeAccountSummary(
  id: string,
  email: string,
  active: boolean
): QuotaAccountSummary {
  return {
    id,
    email,
    label: null,
    authKind: 'consumer',
    active,
    status: 'ok',
    session: makeWindow(18, 300, 2 * 3600_000),
    weekly: makeWindow(9, 10080, 5 * 86_400_000),
    pools: [],
    error: null
  }
}

function extractCssBlock(css: string, selectorHeaderPattern: RegExp): string {
  const match = selectorHeaderPattern.exec(css)
  assert.ok(match, `Expected CSS block matching ${selectorHeaderPattern}`)
  const openBraceIdx = css.indexOf('{', match.index)
  assert.ok(openBraceIdx >= 0, 'Expected opening brace for CSS block')
  let depth = 0
  for (let i = openBraceIdx; i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}') {
      depth--
      if (depth === 0) {
        return css.slice(openBraceIdx + 1, i)
      }
    }
  }
  throw new Error('Unclosed CSS block')
}

function readCssVarFromBlock(block: string, varName: string): string | null {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\s*:\\s*([^;]+);`).exec(block)
  return match ? match[1].trim() : null
}

function parseHexColorRgb(color: string): [number, number, number] | null {
  const trimmed = color.trim().toLowerCase()
  const hex6 = /^#([0-9a-f]{6})$/.exec(trimmed)
  if (hex6) {
    const h = hex6[1]
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16)
    ]
  }
  const hex3 = /^#([0-9a-f]{3})$/.exec(trimmed)
  if (hex3) {
    const h = hex3[1]
    return [
      parseInt(h[0] + h[0], 16),
      parseInt(h[1] + h[1], 16),
      parseInt(h[2] + h[2], 16)
    ]
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(trimmed)
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  }
  return null
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

// ============================================================================
// Block 1 | 14-Provider Official Dynamic Quotas Consumption
// ============================================================================

describe('PR-B Block 1 | 14-provider dynamic quotas consumption, zero-fake-zero, and Scheme A sorting', () => {
  test('30-key rateLimits contract: parses active/configured/account-backed dynamic providers, normalizes opencodeGo/mistralVibe, filters unavailable/empty, and never emits any of the 16 non-provider keys', async () => {
    const payload = build30KeyAccountListPayload({
      rateLimits: {
        grok: {
          provider: 'grok',
          status: 'ok',
          error: null,
          session: null,
          weekly: makeWindow(64, 10080, 3 * 86_400_000, 'Fri 9:00 AM'),
          updatedAt: FIXED_NOW - 2_000
        },
        opencodeGo: {
          provider: 'opencode-go',
          status: 'ok',
          error: null,
          session: makeWindow(28, 300, 3 * 3600_000),
          weekly: makeWindow(52, 10080, 5 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        gemini: {
          provider: 'gemini',
          status: 'ok',
          error: null,
          session: makeWindow(18, 300, 4 * 3600_000),
          weekly: makeWindow(29, 10080, 6 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        cursor: {
          provider: 'cursor',
          status: 'ok',
          error: null,
          session: null,
          weekly: makeWindow(73, 10080, 2 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        copilot: {
          provider: 'copilot',
          status: 'ok',
          error: null,
          session: makeWindow(19, 300, 2 * 3600_000),
          weekly: makeWindow(44, 10080, 4 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        mistralVibe: {
          provider: 'mistral-vibe',
          status: 'ok',
          error: null,
          session: makeWindow(35, 300, 1 * 3600_000),
          weekly: makeWindow(49, 10080, 3 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        // Configured flags + non-unavailable states -> MUST display
        deepseek: {
          provider: 'deepseek',
          status: 'error',
          error: 'DeepSeek quota endpoint HTTP 429',
          session: null,
          weekly: null,
          updatedAt: FIXED_NOW - 2_000
        },
        minimax: {
          provider: 'minimax',
          status: 'loading',
          error: null,
          session: null,
          weekly: null,
          updatedAt: null
        },
        // Account-backed dynamic provider in error state -> MUST display
        zcode: {
          provider: 'zcode',
          status: 'error',
          error: 'Session expired',
          session: null,
          weekly: null,
          accounts: [{ id: 'zc-1', email: 'dev@zcode.test', active: true }],
          updatedAt: FIXED_NOW - 2_000
        },
        // Negative cases -> MUST stay hidden
        kimi: makeUnavailableEntry('kimi'),
        muse: {
          provider: 'muse',
          status: 'ok',
          error: null,
          session: null,
          weekly: null,
          buckets: [],
          updatedAt: FIXED_NOW - 2_000
        },
        grokAuthConfigured: true,
        cursorAuthConfigured: true,
        copilotAuthConfigured: true,
        opencodeGoApiKeyConfigured: true,
        deepseekApiKeyConfigured: true,
        minimaxCookieConfigured: true
      },
      result: {
        zcode: {
          accounts: [{ id: 'zc-1', email: 'dev@zcode.test', authKind: 'oauth' }],
          activeAccountId: 'zc-1'
        }
      }
    })

    assert.equal(
      Object.keys(payload.result.rateLimits as Record<string, unknown>).length,
      30,
      'Fixture must carry all 30 official rateLimits keys'
    )

    const parsed = parseOrcaAccountListPayload(payload)
    const parsedIds = parsed.map((p) => p.provider as string)

    for (const forbiddenKey of NON_PROVIDER_RATE_LIMIT_KEYS) {
      assert.equal(
        parsedIds.includes(forbiddenKey),
        false,
        `Non-provider key "${forbiddenKey}" must never be parsed as a provider`
      )
    }

    const opencodeGoSnap = parsed.find((p) => (p.provider as string) === 'opencode-go')
    assert.ok(opencodeGoSnap, 'opencodeGo must be parsed with canonical provider id "opencode-go"')
    assert.equal(opencodeGoSnap.session?.usedPercent, 28)
    assert.equal(opencodeGoSnap.weekly?.usedPercent, 52)
    assert.equal(parsedIds.includes('opencodeGo'), false, 'camelCase key "opencodeGo" must be normalized to "opencode-go"')

    const mistralSnap = parsed.find((p) => (p.provider as string) === 'mistral-vibe')
    assert.ok(mistralSnap, 'mistralVibe must be parsed with canonical provider id "mistral-vibe"')
    assert.equal(mistralSnap.session?.usedPercent, 35)
    assert.equal(mistralSnap.weekly?.usedPercent, 49)
    assert.equal(parsedIds.includes('mistralVibe'), false, 'camelCase key "mistralVibe" must be normalized to "mistral-vibe"')

    const engine = new QuotaEngine({ execCli: async () => payload, nowFn: () => FIXED_NOW })
    const quotasSnap = await engine.refresh(true, FIXED_NOW)
    const html = renderQuotasView(makeDashboardWithQuotas(quotasSnap), getMessages('en'), FIXED_NOW)
    const cards = extractQuotaCards(html)
    const renderedIds = cards.map((c) => c.normalizedId)

    for (const expectedId of [
      'claude',
      'codex',
      'antigravity',
      'grok',
      'opencode-go',
      'gemini',
      'cursor',
      'copilot',
      'minimax',
      'deepseek',
      'zcode',
      'mistral-vibe'
    ]) {
      assert.ok(
        renderedIds.includes(expectedId),
        `Expected "${expectedId}" to be rendered in Quotas view (rendered: ${renderedIds.join(', ')})`
      )
    }

    assert.equal(renderedIds.includes('kimi'), false, 'Unavailable dynamic provider "kimi" must be hidden')
    assert.equal(
      renderedIds.includes('muse'),
      false,
      'Dynamic provider "muse" with status=ok but no windows/pools/config/accounts must be hidden'
    )

    for (const forbiddenKey of NON_PROVIDER_RATE_LIMIT_KEYS) {
      assert.equal(
        html.includes(forbiddenKey),
        false,
        `Non-provider key "${forbiddenKey}" must never be rendered in Quotas HTML`
      )
    }
  })

  test('Whitelist & core settings guard: all 11 dynamic providers unavailable renders only enabled core providers (including error & local-only), and disabling a core provider hides it', async () => {
    const allDynamicUnavailablePayload = build30KeyAccountListPayload({
      rateLimits: {
        claude: {
          provider: 'claude',
          status: 'error',
          error: 'OAuth refresh failed',
          session: null,
          weekly: null,
          updatedAt: FIXED_NOW - 5_000
        },
        codex: {
          provider: 'codex',
          status: 'ok',
          error: null,
          session: null,
          weekly: makeWindow(41, 10080, 3 * 86_400_000),
          updatedAt: FIXED_NOW - 4_000
        },
        antigravity: {
          provider: 'antigravity',
          status: 'unavailable',
          error: null,
          session: null,
          weekly: null,
          buckets: [],
          updatedAt: FIXED_NOW - 3_000
        },
        antigravityAccounts: []
      }
    })

    const engineAllCore = new QuotaEngine({
      execCli: async () => allDynamicUnavailablePayload,
      nowFn: () => FIXED_NOW
    })
    const snapAllCore = await engineAllCore.refresh(true, FIXED_NOW)
    const htmlAllCore = renderQuotasView(
      makeDashboardWithQuotas(snapAllCore),
      getMessages('en'),
      FIXED_NOW
    )
    const coreCards = extractQuotaCards(htmlAllCore)
    assert.equal(
      coreCards.length,
      3,
      `When all 11 dynamic providers are unavailable, only 3 core cards should render (got ${coreCards.map((c) => c.normalizedId).join(', ')})`
    )
    assert.deepEqual(
      coreCards.map((c) => c.normalizedId).sort(),
      ['antigravity', 'claude', 'codex']
    )

    // Now enable one dynamic provider (deepseek ok) while disabling core claude via Settings,
    // and verify a dynamic provider in status='unavailable' stays hidden even if *Configured=true
    const mixedPayload = build30KeyAccountListPayload({
      rateLimits: {
        deepseek: {
          provider: 'deepseek',
          status: 'ok',
          error: null,
          session: makeWindow(22, 300, 2 * 3600_000),
          weekly: makeWindow(38, 10080, 4 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        deepseekApiKeyConfigured: true,
        zcode: makeUnavailableEntry('zcode'),
        zcodePlanApiKeyConfigured: true
      }
    })
    const engineNoClaude = new QuotaEngine({
      execCli: async () => mixedPayload,
      nowFn: () => FIXED_NOW
    })
    engineNoClaude.setDisabledProviders(['claude'])
    const snapNoClaude = await engineNoClaude.refresh(true, FIXED_NOW)
    const htmlNoClaude = renderQuotasView(
      makeDashboardWithQuotas(snapNoClaude),
      getMessages('en'),
      FIXED_NOW
    )
    const noClaudeIds = extractQuotaCards(htmlNoClaude).map((c) => c.normalizedId)
    assert.equal(noClaudeIds.includes('claude'), false, 'Disabled core provider claude must stay hidden')
    assert.ok(noClaudeIds.includes('codex'), 'Enabled core provider codex must remain visible')
    assert.ok(noClaudeIds.includes('antigravity'), 'Enabled core provider antigravity must remain visible')
    assert.ok(noClaudeIds.includes('deepseek'), 'Active dynamic provider deepseek must be visible')
    assert.equal(noClaudeIds.includes('kimi'), false, 'Unavailable dynamic provider kimi must remain hidden')
    assert.equal(
      noClaudeIds.includes('zcode'),
      false,
      'Unavailable dynamic provider zcode must stay hidden even when zcodePlanApiKeyConfigured is true'
    )
  })

  test('Zero-fake-zero rule: providers without local tracking omit .tp-quota-local-strip and grok weekly-only renders 5h · N/A + Weekly-only without 5h-LOC', async () => {
    const payload = build30KeyAccountListPayload({
      rateLimits: {
        grok: {
          provider: 'grok',
          status: 'ok',
          error: null,
          session: null,
          weekly: makeWindow(64, 10080, 3 * 86_400_000, 'Fri 9:00 AM'),
          updatedAt: FIXED_NOW - 2_000
        },
        cursor: {
          provider: 'cursor',
          status: 'ok',
          error: null,
          session: makeWindow(22, 300, 2 * 3600_000),
          weekly: makeWindow(58, 10080, 4 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        copilot: {
          provider: 'copilot',
          status: 'ok',
          error: null,
          session: makeWindow(14, 300, 3 * 3600_000),
          weekly: makeWindow(31, 10080, 5 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        deepseek: {
          provider: 'deepseek',
          status: 'error',
          error: 'DeepSeek quota fetch failed',
          session: null,
          weekly: null,
          updatedAt: FIXED_NOW - 2_000
        },
        grokAuthConfigured: true,
        cursorAuthConfigured: true,
        copilotAuthConfigured: true,
        deepseekApiKeyConfigured: true
      }
    })

    const engine = new QuotaEngine({ execCli: async () => payload, nowFn: () => FIXED_NOW })
    const quotasSnap = await engine.refresh(true, FIXED_NOW)
    const html = renderQuotasView(makeDashboardWithQuotas(quotasSnap), getMessages('en'), FIXED_NOW)
    const cardsById = new Map(extractQuotaCards(html).map((c) => [c.normalizedId, c]))

    for (const noLocalId of ['grok', 'cursor', 'copilot', 'deepseek']) {
      const snap = quotasSnap.providers.find((p) => (p.provider as string) === noLocalId)
      assert.ok(snap, `Expected "${noLocalId}" snapshot in QuotasSnapshot`)
      const snapHasLocalTracking = (snap as unknown as { hasLocalTracking?: boolean }).hasLocalTracking
      if (snapHasLocalTracking !== undefined) {
        assert.equal(
          snapHasLocalTracking,
          false,
          `${noLocalId}.hasLocalTracking must be false`
        )
      }
      const card = cardsById.get(noLocalId)
      assert.ok(card, `Expected rendered card for "${noLocalId}"`)
      assert.equal(
        card.html.includes('tp-quota-local-strip'),
        false,
        `${noLocalId} without local tracking must not render .tp-quota-local-strip`
      )
      assert.equal(
        card.html.includes('tp-quota-local-grid'),
        false,
        `${noLocalId} without local tracking must not render .tp-quota-local-grid fake zero tiles`
      )
      assert.equal(
        /Local 5h|本機 5h/i.test(card.html),
        false,
        `${noLocalId} must not display fake 0 Local 5h usage`
      )
    }

    // Specific Grok weekly-only assertions: must render single 7d bar + Weekly-only hint, NO 5h bar, NO 5h·LOC
    const grokSnap = quotasSnap.providers.find((p) => (p.provider as string) === 'grok')!
    const grokReadings = buildProviderWindowReadings(grokSnap, null, 85)
    assert.notEqual(
      grokReadings.window5h.mode,
      'local',
      'Grok weekly-only without local tracking must not fall back to window5h.mode="local"'
    )
    assert.notEqual(grokReadings.window5h.localTag, 'LOC')

    const grokCard = cardsById.get('grok')!
    assert.equal(
      (grokCard.html.match(/role="progressbar"/g) ?? []).length,
      1,
      'Grok weekly-only card must render exactly 1 progressbar (7d only, no empty 5h bar)'
    )
    assert.equal(
      /5h[\s·-]*LOC|5h local est\./i.test(grokCard.html),
      false,
      'Grok weekly-only card must never mislabel 5h as 5h-LOC / 5h local est.'
    )
    assert.equal(
      grokCard.html.includes('data-tp-meter-window="5h"'),
      false,
      'Grok weekly-only card must not render an empty 5h window bar'
    )
    assert.match(grokCard.html, /Official:\s*weekly only/i, 'Grok weekly-only card must show Official: weekly only')

    // Contrast: Codex still keeps local tracking strip and 5h-LOC fallback
    const codexSnap = quotasSnap.providers.find((p) => p.provider === 'codex')!
    assert.equal(buildProviderWindowReadings(codexSnap, null, 85).window5h.mode, 'local')
    assert.ok(
      cardsById.get('codex')?.html.includes('tp-quota-local-strip'),
      'Codex with local tracking must retain .tp-quota-local-strip'
    )
  })

  test('Scheme A stable sorting (anti-jitter): status tier -> single-pool before multi-pool -> fixed provider order even with inverted usage percentages', async () => {
    // Case A: Adversarial inverted usage (11% -> 19% -> 33% -> 72% -> 96%), claude downgraded to error, antigravity multi-pool ok
    const adversarialPayload = build30KeyAccountListPayload({
      rateLimits: {
        claude: {
          provider: 'claude',
          status: 'error',
          error: 'Auth token expired',
          session: null,
          weekly: null,
          updatedAt: FIXED_NOW - 5_000
        },
        codex: {
          provider: 'codex',
          status: 'ok',
          error: null,
          session: null,
          weekly: makeWindow(11, 10080, 3 * 86_400_000),
          updatedAt: FIXED_NOW - 4_000
        },
        antigravity: {
          provider: 'antigravity',
          status: 'ok',
          error: null,
          session: makeWindow(14, 300, 3 * 3600_000),
          weekly: makeWindow(8, 10080, 4 * 86_400_000),
          buckets: makeTwoPoolAntigravityBuckets(14, 8, 22, 12),
          updatedAt: FIXED_NOW - 3_000
        },
        grok: {
          provider: 'grok',
          status: 'ok',
          error: null,
          session: null,
          weekly: makeWindow(19, 10080, 3 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        opencodeGo: {
          provider: 'opencode-go',
          status: 'ok',
          error: null,
          session: makeWindow(33, 300, 2 * 3600_000),
          weekly: makeWindow(27, 10080, 4 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        cursor: {
          provider: 'cursor',
          status: 'ok',
          error: null,
          session: null,
          weekly: makeWindow(72, 10080, 4 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        mistralVibe: {
          provider: 'mistral-vibe',
          status: 'ok',
          error: null,
          session: makeWindow(96, 300, 1 * 3600_000),
          weekly: makeWindow(91, 10080, 2 * 86_400_000),
          updatedAt: FIXED_NOW - 2_000
        },
        minimax: {
          provider: 'minimax',
          status: 'loading',
          error: null,
          session: null,
          weekly: null,
          updatedAt: null
        },
        deepseek: {
          provider: 'deepseek',
          status: 'error',
          error: 'DeepSeek timeout',
          session: null,
          weekly: null,
          updatedAt: FIXED_NOW - 2_000
        },
        minimaxCookieConfigured: true,
        deepseekApiKeyConfigured: true
      }
    })

    const engineA = new QuotaEngine({ execCli: async () => adversarialPayload, nowFn: () => FIXED_NOW })
    const snapA = await engineA.refresh(true, FIXED_NOW)
    const idsA = extractQuotaCards(
      renderQuotasView(makeDashboardWithQuotas(snapA), getMessages('en'), FIXED_NOW)
    ).map((c) => c.normalizedId)

    assert.deepEqual(
      idsA.slice(0, 6),
      ['codex', 'grok', 'opencode-go', 'cursor', 'mistral-vibe', 'antigravity'],
      `Single-pool ok cards must follow fixed Scheme A order (not usage%), followed by multi-pool antigravity; got ${idsA.join(', ')}`
    )
    const nonOkTail = idsA.slice(6)
    assert.deepEqual(
      [...nonOkTail].sort(),
      ['claude', 'deepseek', 'minimax'],
      `All loading/error cards must appear after ok tier; got tail=${nonOkTail.join(', ')}`
    )
    assert.ok(
      nonOkTail.indexOf('claude') < nonOkTail.indexOf('deepseek'),
      `Within error tier, core claude must sort before dynamic deepseek (got ${nonOkTail.join(', ')})`
    )

    // Case B: All 14 providers ok with inverted usage -> full Scheme A fixed order with multi-pool antigravity at end of ok tier
    const all14OkPayload = build30KeyAccountListPayload({
      rateLimits: {
        claude: { provider: 'claude', status: 'ok', error: null, session: makeWindow(12, 300, 3600_000), weekly: makeWindow(14, 10080, 86_400_000), updatedAt: FIXED_NOW },
        codex: { provider: 'codex', status: 'ok', error: null, session: null, weekly: makeWindow(87, 10080, 86_400_000), updatedAt: FIXED_NOW },
        antigravity: { provider: 'antigravity', status: 'ok', error: null, session: makeWindow(15, 300, 3600_000), weekly: makeWindow(9, 10080, 86_400_000), buckets: makeTwoPoolAntigravityBuckets(15, 9, 30, 18), updatedAt: FIXED_NOW },
        grok: { provider: 'grok', status: 'ok', error: null, session: null, weekly: makeWindow(95, 10080, 86_400_000), updatedAt: FIXED_NOW },
        opencodeGo: { provider: 'opencode-go', status: 'ok', error: null, session: makeWindow(80, 300, 3600_000), weekly: makeWindow(75, 10080, 86_400_000), updatedAt: FIXED_NOW },
        gemini: { provider: 'gemini', status: 'ok', error: null, session: makeWindow(70, 300, 3600_000), weekly: makeWindow(65, 10080, 86_400_000), updatedAt: FIXED_NOW },
        cursor: { provider: 'cursor', status: 'ok', error: null, session: null, weekly: makeWindow(60, 10080, 86_400_000), updatedAt: FIXED_NOW },
        copilot: { provider: 'copilot', status: 'ok', error: null, session: makeWindow(50, 300, 3600_000), weekly: makeWindow(45, 10080, 86_400_000), updatedAt: FIXED_NOW },
        kimi: { provider: 'kimi', status: 'ok', error: null, session: makeWindow(40, 300, 3600_000), weekly: makeWindow(35, 10080, 86_400_000), updatedAt: FIXED_NOW },
        minimax: { provider: 'minimax', status: 'ok', error: null, session: makeWindow(30, 300, 3600_000), weekly: makeWindow(25, 10080, 86_400_000), updatedAt: FIXED_NOW },
        deepseek: { provider: 'deepseek', status: 'ok', error: null, session: makeWindow(25, 300, 3600_000), weekly: makeWindow(20, 10080, 86_400_000), updatedAt: FIXED_NOW },
        zcode: { provider: 'zcode', status: 'ok', error: null, session: makeWindow(20, 300, 3600_000), weekly: makeWindow(15, 10080, 86_400_000), updatedAt: FIXED_NOW },
        muse: { provider: 'muse', status: 'ok', error: null, session: makeWindow(15, 300, 3600_000), weekly: makeWindow(10, 10080, 86_400_000), updatedAt: FIXED_NOW },
        mistralVibe: { provider: 'mistral-vibe', status: 'ok', error: null, session: makeWindow(98, 300, 3600_000), weekly: makeWindow(94, 10080, 86_400_000), updatedAt: FIXED_NOW }
      }
    })
    const engineB = new QuotaEngine({ execCli: async () => all14OkPayload, nowFn: () => FIXED_NOW })
    const snapB = await engineB.refresh(true, FIXED_NOW)
    const idsB = extractQuotaCards(
      renderQuotasView(makeDashboardWithQuotas(snapB), getMessages('en'), FIXED_NOW)
    ).map((c) => c.normalizedId)

    assert.deepEqual(idsB, [
      'claude',
      'codex',
      'grok',
      'opencode-go',
      'gemini',
      'cursor',
      'copilot',
      'kimi',
      'minimax',
      'deepseek',
      'zcode',
      'muse',
      'mistral-vibe',
      'antigravity'
    ])

    // Case C: local-only Antigravity stays in the ok/local-only tier ahead of error Claude
    const localOnlyPayload = build30KeyAccountListPayload({
      rateLimits: {
        claude: { provider: 'claude', status: 'error', error: 'Expired', session: null, weekly: null, updatedAt: FIXED_NOW },
        codex: { provider: 'codex', status: 'ok', error: null, session: null, weekly: makeWindow(44, 10080, 86_400_000), updatedAt: FIXED_NOW },
        antigravity: { provider: 'antigravity', status: 'unavailable', error: null, session: null, weekly: null, buckets: [], updatedAt: FIXED_NOW },
        antigravityAccounts: []
      }
    })
    const engineC = new QuotaEngine({ execCli: async () => localOnlyPayload, nowFn: () => FIXED_NOW })
    const snapC = await engineC.refresh(true, FIXED_NOW)
    const idsC = extractQuotaCards(
      renderQuotasView(makeDashboardWithQuotas(snapC), getMessages('en'), FIXED_NOW)
    ).map((c) => c.normalizedId)

    assert.deepEqual(idsC, ['codex', 'antigravity', 'claude'])
  })
})

// ============================================================================
// Block 2 | Pi Agent Full Integration (No OpenCode)
// ============================================================================

describe('PR-B Block 2 | Pi Agent integration, incremental tail read, manifest red lines, disable cleanup, and brand tokens', () => {
  test('mapOrcaAgentKind maps Pi identifiers to "pi" and strictly rejects OpenCode', () => {
    assert.equal(mapOrcaAgentKind('pi') as string | null, 'pi')
    assert.equal(mapOrcaAgentKind('PI') as string | null, 'pi')
    assert.equal(mapOrcaAgentKind('opencode'), null)
    assert.equal(mapOrcaAgentKind('opencode-go'), null)
  })

  test('TranscriptScanner + buildDashboardSnapshot: parses Pi v3 JSONL with native cost, aggregates Day/Week/Month & Sessions, and incrementally tail-reads appended turns without double-counting', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prb-pi-scan-'))
    try {
      const piSessionId = '7f9c4e2a-1b3d-4c5e-8a9b-0123456789ab'
      const piCwd = '/Users/alice/projects/pi-demo'
      const encodedDir = '--Users-alice-projects-pi-demo--'
      const sessionDir = path.join(tmpHome, '.pi', 'agent', 'sessions', encodedDir)
      fs.mkdirSync(sessionDir, { recursive: true })
      const jsonlPath = path.join(sessionDir, `2026-12-30T01-15-00-000Z_${piSessionId}.jsonl`)

      const t1Ms = FIXED_NOW - 10 * 60_000
      const t2Ms = FIXED_NOW - 9 * 60_000
      const t3Ms = FIXED_NOW - 8 * 60_000
      const t4Ms = FIXED_NOW - 2 * 60_000

      const initialLines = [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: piSessionId,
          timestamp: new Date(t1Ms).toISOString(),
          cwd: piCwd
        }),
        JSON.stringify({
          type: 'message',
          id: 'msg-user-1',
          parentId: null,
          timestamp: new Date(t1Ms + 1000).toISOString(),
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Refactor the telemetry pipeline' }],
            timestamp: t1Ms + 1000
          }
        }),
        JSON.stringify({
          type: 'message',
          id: 'msg-asst-1',
          parentId: 'msg-user-1',
          timestamp: new Date(t2Ms).toISOString(),
          message: {
            role: 'assistant',
            api: 'anthropic-messages',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            timestamp: t2Ms,
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Telemetry pipeline updated.' }],
            usage: {
              input: 1357,
              output: 429,
              cacheRead: 812,
              cacheWrite: 263,
              reasoning: 197,
              totalTokens: 3058,
              cost: {
                input: 0.00407,
                output: 0.00644,
                cacheRead: 0.00024,
                cacheWrite: 0.00099,
                total: 0.04321
              }
            }
          }
        }),
        // Non-usage aborted assistant message & toolResult message -> must be safely ignored
        JSON.stringify({
          type: 'message',
          id: 'msg-asst-aborted',
          parentId: 'msg-asst-1',
          timestamp: new Date(t3Ms).toISOString(),
          message: {
            role: 'assistant',
            api: 'anthropic-messages',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            timestamp: t3Ms,
            stopReason: 'aborted',
            content: []
          }
        }),
        JSON.stringify({
          type: 'message',
          id: 'msg-tool-1',
          parentId: 'msg-asst-1',
          timestamp: new Date(t3Ms + 500).toISOString(),
          message: {
            role: 'toolResult',
            toolName: 'bash',
            content: [{ type: 'text', text: 'ok' }],
            timestamp: t3Ms + 500
          }
        })
      ]
      fs.writeFileSync(jsonlPath, `${initialLines.join('\n')}\n`, 'utf8')
      const mtime1 = new Date(t3Ms + 1000)
      fs.utimesSync(jsonlPath, mtime1, mtime1)

      const scanner = new TranscriptScanner({ homeDir: tmpHome, orcaAppDirs: [] })
      const scanned1 = scanner.scan({ forceFullDiscovery: true, now: FIXED_NOW })

      const piState1 = scanned1.find((s) => (s.agent as string) === 'pi')
      assert.ok(piState1, 'TranscriptScanner must discover and parse Pi JSONL under ~/.pi/agent/sessions')
      assert.equal(piState1.sessionId, piSessionId)
      assert.equal(piState1.cwd, piCwd)
      assert.equal(piState1.latestModel, 'claude-sonnet-4-6')
      assert.equal(piState1.turnsByKey.size, 1, 'Only usage-bearing assistant turns should be recorded')

      const pricing = new PricingEngine()
      const runtime = {
        focusedId: 'ws-pi',
        focusedProject: 'pi-demo',
        focusedName: 'pi-demo',
        focusedBranch: 'main',
        focusedPath: piCwd,
        knownWorkspaces: [
          { id: 'ws-pi', project: 'pi-demo', name: 'pi-demo', path: piCwd, branch: 'main' }
        ],
        liveAgents: [],
        homeDir: tmpHome,
        orcaAppDirs: []
      }

      const snap1 = buildDashboardSnapshot(scanned1, emptyJournalIndex(), pricing, runtime, FIXED_NOW)
      for (const periodKey of ['day', 'week', 'month'] as const) {
        const p = snap1.periods.all[periodKey]
        assert.equal(p.tokens.input, 1357, `${periodKey} input tokens`)
        assert.equal(p.tokens.output, 429, `${periodKey} output tokens`)
        assert.equal(p.tokens.reasoning, 197, `${periodKey} reasoning tokens`)
        assert.equal(p.tokens.cacheRead, 812, `${periodKey} cacheRead tokens`)
        assert.equal(p.tokens.cacheWrite, 263, `${periodKey} cacheWrite tokens`)
        assert.equal(p.tokens.total, 3058, `${periodKey} total tokens`)
        assert.ok(
          Math.abs(p.tokens.costUsd - 0.04321) < 1e-6,
          `${periodKey} must use native Pi usage.cost.total (0.04321), got ${p.tokens.costUsd}`
        )
        const piRow = p.byAgent.find((r) => (r.agent as string) === 'pi')
        assert.ok(piRow, `${periodKey}.byAgent must include a "pi" row`)
        assert.equal(piRow.tokens.total, 3058)
        assert.ok(Math.abs(piRow.tokens.costUsd - 0.04321) < 1e-6)
      }

      const piSessionItem1 = snap1.sessions.find((s) => (s.agent as string) === 'pi')
      assert.ok(piSessionItem1, 'Sessions list must include the Pi session')
      assert.equal(piSessionItem1.sessionId, piSessionId)
      assert.equal(piSessionItem1.tokens.total, 3058)
      assert.ok(Math.abs(piSessionItem1.tokens.costUsd - 0.04321) < 1e-6)

      // Incremental tail read: append a second turn and rescan without forceFullDiscovery
      const appendedLines = [
        JSON.stringify({
          type: 'message',
          id: 'msg-user-2',
          parentId: 'msg-asst-1',
          timestamp: new Date(t4Ms - 30_000).toISOString(),
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Add incremental tail-read tests' }],
            timestamp: t4Ms - 30_000
          }
        }),
        JSON.stringify({
          type: 'message',
          id: 'msg-asst-2',
          parentId: 'msg-user-2',
          timestamp: new Date(t4Ms).toISOString(),
          message: {
            role: 'assistant',
            api: 'anthropic-messages',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            timestamp: t4Ms,
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Added tests.' }],
            usage: {
              input: 511,
              output: 284,
              cacheRead: 340,
              cacheWrite: 95,
              reasoning: 73,
              totalTokens: 1303,
              cost: {
                input: 0.00153,
                output: 0.00426,
                cacheRead: 0.0001,
                cacheWrite: 0.00036,
                total: 0.01987
              }
            }
          }
        })
      ]
      fs.appendFileSync(jsonlPath, `${appendedLines.join('\n')}\n`, 'utf8')
      const mtime2 = new Date(t4Ms + 1000)
      fs.utimesSync(jsonlPath, mtime2, mtime2)

      const scanned2 = scanner.scan({ now: FIXED_NOW + 3_000 })
      const piStates2 = scanned2.filter((s) => (s.agent as string) === 'pi')
      assert.equal(piStates2.length, 1, 'Incremental tail read must update the single Pi session in place')
      assert.equal(piStates2[0].sessionId, piSessionId, 'Header sessionId must be preserved across tail read')
      assert.equal(piStates2[0].cwd, piCwd, 'Header cwd must be preserved across tail read')
      assert.equal(piStates2[0].turnsByKey.size, 2, 'Incremental tail read must accumulate Turn 2 without duplicating Turn 1')

      const snap2 = buildDashboardSnapshot(scanned2, emptyJournalIndex(), pricing, runtime, FIXED_NOW + 3_000)
      const day2 = snap2.periods.all.day.tokens
      assert.equal(day2.input, 1357 + 511)
      assert.equal(day2.output, 429 + 284)
      assert.equal(day2.reasoning, 197 + 73)
      assert.equal(day2.cacheRead, 812 + 340)
      assert.equal(day2.cacheWrite, 263 + 95)
      assert.equal(day2.total, 3058 + 1303)
      assert.ok(
        Math.abs(day2.costUsd - (0.04321 + 0.01987)) < 1e-6,
        `Expected exact accumulated cost 0.06308, got ${day2.costUsd}`
      )
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('orca-plugin.json manifest contract: adds enablePi (default true) and strictly forbids enableOpencode, 11 dynamic quota switches, and extra capabilities', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      contributes: {
        settings: Array<{ key: string; type: string; default?: unknown }>
      }
      capabilities: Array<{ kind: string }>
    }

    const settings = manifest.contributes.settings
    const enablePi = settings.find((s) => s.key === 'enablePi')
    assert.ok(enablePi, 'orca-plugin.json must define setting "enablePi"')
    assert.equal(enablePi.type, 'boolean')
    assert.equal(enablePi.default, true)

    assert.equal(
      settings.some((s) => /opencode/i.test(s.key)),
      false,
      'orca-plugin.json must never add enableOpencode or any opencode setting'
    )

    const enableSettingKeys = settings
      .map((s) => s.key)
      .filter((k) => k.startsWith('enable'))
      .sort()
    assert.deepEqual(
      enableSettingKeys,
      ['enableAntigravity', 'enableClaude', 'enableCodex', 'enableGemini', 'enablePi'],
      'orca-plugin.json must not add 11 per-provider dynamic quota switches'
    )

    const capabilityKinds = manifest.capabilities.map((c) => c.kind).sort()
    assert.deepEqual(
      capabilityKinds,
      ['agent:read', 'history:read', 'settings:own', 'storage:own', 'workspace:read', 'workspace:write'],
      'orca-plugin.json capabilities must remain unchanged'
    )
  })

  test('Disabling Pi (enablePi: false / disabledAgents includes "pi") immediately clears Pi stats, sessions, and persisted historical cache', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prb-pi-disable-'))
    const prevHomeEnv = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrcaBin = process.env.ORCA_BIN
    try {
      const piSessionId = '9a8b7c6d-5e4f-4321-abcd-fedcba987654'
      const piDir = path.join(tmpHome, '.pi', 'agent', 'sessions', '--Users-alice-pi-off--')
      fs.mkdirSync(piDir, { recursive: true })
      const piFile = path.join(piDir, `2026-12-27T01-00-00-000Z_${piSessionId}.jsonl`)
      const archivedMs = FIXED_NOW - 3 * 86_400_000

      fs.writeFileSync(
        piFile,
        [
          JSON.stringify({
            type: 'session',
            version: 3,
            id: piSessionId,
            timestamp: new Date(archivedMs).toISOString(),
            cwd: '/Users/alice/pi-off'
          }),
          JSON.stringify({
            type: 'message',
            id: 'pi-arch-1',
            parentId: null,
            timestamp: new Date(archivedMs + 5_000).toISOString(),
            message: {
              role: 'assistant',
              api: 'anthropic-messages',
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              timestamp: archivedMs + 5_000,
              stopReason: 'stop',
              usage: {
                input: 777,
                output: 333,
                cacheRead: 111,
                cacheWrite: 44,
                reasoning: 55,
                totalTokens: 1320,
                cost: { total: 0.025 }
              }
            }
          })
        ].join('\n') + '\n',
        'utf8'
      )
      const archDate = new Date(archivedMs + 6_000)
      fs.utimesSync(piFile, archDate, archDate)

      // Part A: Scanner + Historical Cache + Aggregator
      const scanner = new TranscriptScanner({ homeDir: tmpHome, orcaAppDirs: [] })
      scanner.hydrateHistoricalCache({
        files: {
          '/nonexistent/claude-keep.jsonl': {
            sessionId: 'claude-keep-1',
            agent: 'claude',
            sizeBytes: 120,
            mtimeMs: archivedMs,
            cwd: '/Users/alice/keep',
            updatedAtMs: archivedMs,
            turns: [{ k: 'c1', ts: archivedMs, in: 200, out: 100, tot: 300 }]
          }
        }
      })
      const beforeDisable = scanner.scan({ forceFullDiscovery: true, now: FIXED_NOW })
      assert.ok(
        beforeDisable.some((s) => (s.agent as string) === 'pi'),
        'Precondition: Pi session must be scanned while enabled'
      )

      scanner.setDisabledAgents(['pi' as unknown as AgentKind])
      assert.equal(
        scanner.getSessions().some((s) => (s.agent as string) === 'pi'),
        false,
        'setDisabledAgents(["pi"]) must drop Pi from active scanner sessions immediately'
      )
      assert.equal(scanner.hasDirtyHistoricalCache(), true)
      const persistedAfterDisable = scanner.consumeHistoricalCacheSnapshot(FIXED_NOW)
      const cachedAgents = Object.values(persistedAfterDisable?.files ?? {}).map((f) => f.agent as string)
      assert.equal(cachedAgents.includes('pi'), false, 'Historical cache snapshot must purge Pi entries')
      assert.equal(cachedAgents.includes('claude'), true, 'Historical cache must preserve enabled agents')

      const aggFiltered = buildDashboardSnapshot(
        beforeDisable,
        emptyJournalIndex(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedProject: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          liveAgents: [],
          disabledAgents: new Set(['pi' as unknown as AgentKind])
        },
        FIXED_NOW
      )
      assert.equal(
        aggFiltered.periods.all.week.byAgent.some((row) => (row.agent as string) === 'pi'),
        false,
        'Aggregator must exclude disabled Pi from byAgent'
      )
      assert.equal(
        (aggFiltered.sessionsAll ?? aggFiltered.sessions).some((s) => (s.agent as string) === 'pi'),
        false,
        'Aggregator must exclude disabled Pi from sessions'
      )

      // Part B: Worker mount with enablePi: false cleans pre-existing persisted cache
      process.env.TOKEN_PULSE_HOME_DIR = tmpHome
      process.env.ORCA_BIN = '/nonexistent/orca-for-tests'

      const host = mockHost({
        settings: { enablePi: false },
        storage: {
          [HISTORICAL_CACHE_STORAGE_KEY]: {
            files: {
              [piFile]: {
                sessionId: piSessionId,
                agent: 'pi',
                sizeBytes: 512,
                mtimeMs: archivedMs,
                cwd: '/Users/alice/pi-off',
                updatedAtMs: archivedMs,
                turns: [{ k: 'p1', ts: archivedMs, in: 777, out: 333, tot: 1110 }]
              },
              '/nonexistent/claude-keep.jsonl': {
                sessionId: 'claude-keep-1',
                agent: 'claude',
                sizeBytes: 120,
                mtimeMs: archivedMs,
                cwd: '/Users/alice/keep',
                updatedAtMs: archivedMs,
                turns: [{ k: 'c1', ts: archivedMs, in: 200, out: 100, tot: 300 }]
              }
            }
          }
        },
        handlers: {
          'workspace.list': () => ({ workspaces: [], truncated: false }),
          'workspace.readContext': () => ({ branch: 'main', displayName: 'main', terminals: [] }),
          'agents.list': () => ({ agents: [] }),
          'statusBar.update': () => ({ ok: true })
        }
      })

      const worker = await mountWorker(workerModule, { host })
      let deactivated = false
      try {
        const snap = await worker.request('dashboard.get', { forceScan: true })
        assert.ok(
          (snap.disabledAgents as string[] | undefined)?.includes('pi'),
          'Worker with enablePi=false must report "pi" in snapshot.disabledAgents'
        )
        assert.equal(
          snap.periods.all.month.byAgent.some((r) => (r.agent as string) === 'pi'),
          false,
          'Worker stats must omit Pi when enablePi=false'
        )
        assert.equal(
          (snap.sessionsAll ?? snap.sessions).some((s) => (s.agent as string) === 'pi'),
          false,
          'Worker sessions must omit Pi when enablePi=false'
        )
        // Deactivate flushes historical cache synchronously into host storage
        await worker.deactivate()
        deactivated = true
        let storedPiCount = 0
        for (const value of Object.values(host.data().storage)) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue
          const files = (value as { files?: Record<string, { agent?: string }> }).files
          if (!files || typeof files !== 'object') continue
          for (const entry of Object.values(files)) {
            if (entry?.agent === 'pi') storedPiCount++
          }
        }
        assert.equal(
          storedPiCount,
          0,
          'Persisted historical cache in host storage must drop all Pi entries when enablePi=false'
        )
      } finally {
        if (!deactivated) await worker.deactivate()
      }
    } finally {
      if (prevHomeEnv === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHomeEnv
      if (prevOrcaBin === undefined) delete process.env.ORCA_BIN
      else process.env.ORCA_BIN = prevOrcaBin
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('Panel brand tokens & light-mode anti-black-slab guard: defines --tp-pi, --tp-agent-txt-pi, short label Pi, and --tp-provider-grok safely across dark and light themes', () => {
    const css = fs.readFileSync(STYLES_CSS_PATH, 'utf8')

    // 1. Dark :root tokens
    const rootBlock = extractCssBlock(css, /:root\s*\{/)
    const rootPi = readCssVarFromBlock(rootBlock, '--tp-pi')
    const rootAgentTxtPi = readCssVarFromBlock(rootBlock, '--tp-agent-txt-pi')
    const rootGrok = readCssVarFromBlock(rootBlock, '--tp-provider-grok')
    assert.ok(rootPi, ':root must define --tp-pi')
    assert.ok(rootAgentTxtPi, ':root must define --tp-agent-txt-pi')
    assert.ok(rootGrok, ':root must define --tp-provider-grok')

    // 2. Light theme blocks (orca-light & glass-light) must define readable non-black-slab tokens
    const orcaLightBlock = extractCssBlock(css, /html\.light\[data-tp-theme="orca"\]/)
    const glassLightBlock = extractCssBlock(css, /html\[data-tp-theme="glass-light"\]/)

    const lightChecks: Array<{ theme: string; block: string; surfaceBg: [number, number, number] }> = [
      { theme: 'orca-light', block: orcaLightBlock, surfaceBg: [248, 250, 252] },
      { theme: 'glass-light', block: glassLightBlock, surfaceBg: [230, 238, 249] }
    ]

    for (const { theme, block, surfaceBg } of lightChecks) {
      // Text token (--tp-agent-txt-pi) must meet AA >= 4.5:1 text contrast on light surfaces
      const piTxt = readCssVarFromBlock(block, '--tp-agent-txt-pi')
      assert.ok(piTxt, `${theme} must define --tp-agent-txt-pi`)
      const piTxtRgb = parseHexColorRgb(piTxt)
      assert.ok(piTxtRgb, `${theme} --tp-agent-txt-pi must be a valid hex/rgb color (got ${piTxt})`)
      assert.ok(
        contrastRatio(piTxtRgb, surfaceBg) >= 4.5,
        `${theme} --tp-agent-txt-pi (${piTxt}) must pass AA >=4.5:1 on light surface`
      )

      // Brand accent tokens (--tp-pi, --tp-provider-grok) only need non-black-slab / non-white validity
      const piAccent = readCssVarFromBlock(block, '--tp-pi') ?? rootPi
      const piAccentRgb = parseHexColorRgb(piAccent)
      assert.ok(piAccentRgb, `${theme} effective --tp-pi must be a valid hex/rgb color (got ${piAccent})`)
      assert.equal(
        piAccentRgb[0] === 0 && piAccentRgb[1] === 0 && piAccentRgb[2] === 0,
        false,
        `${theme} --tp-pi must not degenerate into pure #000000 black slab`
      )

      const grokColor = readCssVarFromBlock(block, '--tp-provider-grok')
      assert.ok(grokColor, `${theme} must override --tp-provider-grok for light surfaces`)
      const grokRgb = parseHexColorRgb(grokColor)
      assert.ok(grokRgb, `${theme} --tp-provider-grok must be a valid hex/rgb color (got ${grokColor})`)
      assert.equal(
        grokRgb[0] === 0 && grokRgb[1] === 0 && grokRgb[2] === 0,
        false,
        `${theme} --tp-provider-grok must not degenerate into pure #000000 black slab`
      )
      assert.equal(
        grokRgb[0] === 255 && grokRgb[1] === 255 && grokRgb[2] === 255,
        false,
        `${theme} --tp-provider-grok must not stay pure #ffffff invisible white on light surface`
      )
    }

    // Ensure no light-theme rule sets a pure-black solid background on Pi or Grok badges/pills/logos
    const pureBlackLightRuleRe =
      /(?:html\.light|data-tp-theme="glass-light")[^{}]*(?:pi|grok)[^{]*\{[^}]*background(?:-color)?\s*:\s*(?:#000(?:000)?\b|rgb\(\s*0\s*,\s*0\s*,\s*0\s*\)|black\b)/i
    assert.equal(
      pureBlackLightRuleRe.test(css),
      false,
      'Light theme styles for Pi/Grok must not render solid pure-black background slabs'
    )

    // 3. Panel runtime AGENT_COLORS & Stats chart short label "Pi"
    assert.equal(
      (AGENT_COLORS as Record<string, string>).pi,
      'var(--tp-pi)',
      'AGENT_COLORS must map pi -> var(--tp-pi)'
    )
    const statsHtml = renderDashboardShellHtml({
      snap: makeDashboardWithQuotas({
        source: 'live',
        syncedAt: FIXED_NOW,
        refreshing: false,
        lastError: null,
        providers: []
      }),
      tab: 'day',
      scope: 'all',
      locale: 'en',
      nowMs: FIXED_NOW
    })
    assert.match(
      statsHtml,
      /tp-chart-agent-legend[\s\S]*?--tp-pi[\s\S]*?>\s*Pi\s*</,
      'Stats chart legend must display Pi brand color (--tp-pi) and short label "Pi"'
    )
  })
})

// ============================================================================
// Block 3 | P1-4 Multi-Account Local 5h/7d Aggregate Scope Pill (Zero Prose)
// ============================================================================

describe('PR-B Block 3 | P1-4 multi-account local 5h/7d aggregate scope pill (zero prose)', () => {
  test('Positive (accounts.length > 1): renders .tp-quota-acct-scope-pill to the left of local 5h/7d stats with ×N, dual-user SVG icon, quotas:accounts:<provider> action, tooltip/aria-label, and zero verbose prose', () => {
    const agProvider: QuotaProviderSnapshot = {
      provider: 'antigravity',
      label: 'Antigravity',
      status: 'ok',
      error: null,
      accountEmail: 'acct1@example.test',
      authKind: 'consumer',
      session: makeWindow(15, 300, 3 * 3600_000),
      weekly: makeWindow(5, 10080, 4 * 86_400_000),
      pools: [
        {
          id: 'gemini-models',
          label: 'Gemini Models',
          session: makeWindow(15, 300, 3 * 3600_000),
          weekly: makeWindow(5, 10080, 4 * 86_400_000)
        },
        {
          id: 'claude-and-gpt-models',
          label: 'Claude and GPT models',
          session: makeWindow(31, 300, 2 * 3600_000),
          weekly: makeWindow(13, 10080, 5 * 86_400_000)
        }
      ],
      resetCredits: null,
      accounts: [
        makeAccountSummary('ag-1', 'acct1@example.test', true),
        makeAccountSummary('ag-2', 'acct2@example.test', false),
        makeAccountSummary('ag-3', 'acct3@example.test', false)
      ],
      updatedAt: FIXED_NOW - 1_000,
      officialQuotaAvailable: true,
      local: makeLocalUsageFixture(542_000, 3.21, 4_810_000, 27.64)
    }

    const codexProvider: QuotaProviderSnapshot = {
      provider: 'codex',
      label: 'Codex',
      status: 'ok',
      error: null,
      accountEmail: 'work@example.test',
      authKind: 'oauth',
      session: null,
      weekly: makeWindow(37, 10080, 3 * 86_400_000),
      pools: [],
      resetCredits: null,
      accounts: [
        makeAccountSummary('cx-1', 'work@example.test', true),
        makeAccountSummary('cx-2', 'personal@example.test', false)
      ],
      updatedAt: FIXED_NOW - 1_000,
      officialQuotaAvailable: true,
      local: makeLocalUsageFixture(189_000, 1.42, 1_940_000, 11.88)
    }

    const quotasSnap: QuotasSnapshot = {
      source: 'live',
      syncedAt: FIXED_NOW,
      refreshing: false,
      lastError: null,
      providers: [agProvider, codexProvider]
    }

    const enHtml = renderQuotasView(makeDashboardWithQuotas(quotasSnap), getMessages('en'), FIXED_NOW)
    const cardsById = new Map(extractQuotaCards(enHtml).map((c) => [c.normalizedId, c]))

    // Antigravity (3 accounts)
    const agCard = cardsById.get('antigravity')
    assert.ok(agCard, 'Expected Antigravity quota card')

    const stripStartIdx = agCard.html.indexOf('tp-quota-local-strip')
    assert.ok(stripStartIdx >= 0, 'Expected .tp-quota-local-strip in Antigravity card')
    const agFromStrip = agCard.html.slice(stripStartIdx)

    const pillMatch =
      /<(button|span|a)\b([^>]*class="[^"]*\btp-quota-acct-scope-pill\b[^"]*"[^>]*)>([\s\S]*?)<\/\1>/.exec(
        agFromStrip
      )
    assert.ok(pillMatch, 'Antigravity with 3 accounts must render .tp-quota-acct-scope-pill inside .tp-quota-local-strip')

    const pillAttrs = pillMatch[2]
    const pillBody = pillMatch[3]

    const pillPos = agFromStrip.indexOf('tp-quota-acct-scope-pill')
    const local5hPos = agFromStrip.indexOf(getMessages('en').quotaLocalUsage5h)
    assert.ok(
      pillPos >= 0 && local5hPos > pillPos,
      '.tp-quota-acct-scope-pill must appear to the left of the local 5h/7d usage stats'
    )

    assert.ok(pillBody.includes('×3'), `Scope pill must display "×3" (got: ${pillBody})`)
    assert.match(pillBody, /<svg\b/i, 'Scope pill must include a dual-user SVG icon')
    assert.ok(
      pillAttrs.includes('quotas:accounts:antigravity'),
      `Scope pill must expose toggle target "quotas:accounts:antigravity" (attrs: ${pillAttrs})`
    )

    const tooltipMatch = /\bdata-tooltip="([^"]+)"/.exec(pillAttrs)
    const ariaLabelMatch = /\baria-label="([^"]+)"/.exec(pillAttrs)
    assert.ok(tooltipMatch && tooltipMatch[1].trim().length > 0, 'Scope pill must carry non-empty data-tooltip')
    assert.ok(ariaLabelMatch && ariaLabelMatch[1].trim().length > 0, 'Scope pill must carry non-empty aria-label')
    const scopeSemanticRe = /all|total|combined|sum|aggregate|accounts?|across|local|machine|device|shared|合計|總計|總和|全部|本機|本地|所有|帳號|账号/i
    assert.match(
      tooltipMatch[1],
      scopeSemanticRe,
      `data-tooltip must explain all-account local aggregate (got: ${tooltipMatch[1]})`
    )
    assert.match(
      ariaLabelMatch[1],
      scopeSemanticRe,
      `aria-label must explain all-account local aggregate (got: ${ariaLabelMatch[1]})`
    )

    // Zero verbose explanatory prose inside the card
    assert.equal(/<p\b/i.test(agCard.html), false, 'Card must not inject explanatory prose <p> paragraphs')

    // Codex (2 accounts)
    const cxCard = cardsById.get('codex')
    assert.ok(cxCard, 'Expected Codex quota card')
    const cxPillMatch =
      /<(button|span|a)\b([^>]*class="[^"]*\btp-quota-acct-scope-pill\b[^"]*"[^>]*)>([\s\S]*?)<\/\1>/.exec(
        cxCard.html
      )
    assert.ok(cxPillMatch, 'Codex with 2 accounts must render .tp-quota-acct-scope-pill')
    assert.ok(cxPillMatch[3].includes('×2'), `Codex scope pill must display "×2" (got: ${cxPillMatch[3]})`)
    assert.match(cxPillMatch[3], /<svg\b/i)
    assert.ok(
      cxPillMatch[2].includes('quotas:accounts:codex'),
      `Codex scope pill must reference "quotas:accounts:codex" (attrs: ${cxPillMatch[2]})`
    )
  })

  test('Negative (accounts.length <= 1): single account (1) and zero accounts (0) completely omit .tp-quota-acct-scope-pill', () => {
    const singleAccountAg: QuotaProviderSnapshot = {
      provider: 'antigravity',
      label: 'Antigravity',
      status: 'ok',
      error: null,
      accountEmail: 'solo@example.test',
      authKind: 'consumer',
      session: makeWindow(20, 300, 3 * 3600_000),
      weekly: makeWindow(10, 10080, 4 * 86_400_000),
      pools: [
        {
          id: 'gemini-models',
          label: 'Gemini Models',
          session: makeWindow(20, 300, 3 * 3600_000),
          weekly: makeWindow(10, 10080, 4 * 86_400_000)
        }
      ],
      resetCredits: null,
      accounts: [makeAccountSummary('ag-solo', 'solo@example.test', true)],
      updatedAt: FIXED_NOW - 1_000,
      officialQuotaAvailable: true,
      local: makeLocalUsageFixture(120_000, 0.85, 890_000, 5.12)
    }

    const zeroAccountCodex: QuotaProviderSnapshot = {
      provider: 'codex',
      label: 'Codex',
      status: 'ok',
      error: null,
      accountEmail: 'sys@example.test',
      authKind: 'oauth',
      session: null,
      weekly: makeWindow(29, 10080, 3 * 86_400_000),
      pools: [],
      resetCredits: null,
      accounts: [],
      updatedAt: FIXED_NOW - 1_000,
      officialQuotaAvailable: true,
      local: makeLocalUsageFixture(85_000, 0.55, 620_000, 3.91)
    }

    const html = renderQuotasView(
      makeDashboardWithQuotas({
        source: 'live',
        syncedAt: FIXED_NOW,
        refreshing: false,
        lastError: null,
        providers: [singleAccountAg, zeroAccountCodex]
      }),
      getMessages('en'),
      FIXED_NOW
    )

    assert.ok(html.includes('tp-quota-local-strip'), 'Precondition: local usage strips must render')
    assert.equal(
      html.includes('tp-quota-acct-scope-pill'),
      false,
      '.tp-quota-acct-scope-pill must never render when accounts.length <= 1'
    )
  })
})
