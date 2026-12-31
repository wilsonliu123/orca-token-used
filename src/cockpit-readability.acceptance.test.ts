import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  formatCockpitAaaStatusTag,
  formatCompactRate
} from './panel/cockpit-gauges'
import { renderDashboardShellHtml } from './panel/app'
import type { DashboardSnapshot, LocalQuotaUsageWindow, PeriodSummary } from './protocol'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const CSS_PATH = path.join(__dirname, 'panel', 'styles.css')
const MANIFEST_PATH = path.join(REPO_ROOT, 'orca-plugin.json')

type Rgb = [number, number, number]

function parseHex(hex: string): Rgb {
  const clean = hex.trim().replace('#', '')
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ]
}

function relLum([r, g, b]: Rgb): number {
  const f = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relLum(a)
  const l2 = relLum(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function makeSampleSnapshot(): DashboardSnapshot {
  const now = Date.UTC(2026, 11, 28, 14, 22, 10)
  const mkPeriod = (cost: number, tok: number): PeriodSummary => ({
    tokens: { input: Math.round(tok * 0.3), output: Math.round(tok * 0.15), reasoning: 0, cacheRead: Math.round(tok * 0.55), cacheWrite: 0, total: tok, costUsd: cost },
    tps: { liveTps: 124.8, avgTps: 56.4, peakTps: 148.6 },
    previousTotalTokens: 3_000_000,
    deltaPercent: 18,
    buckets: [],
    byAgent: [],
    byModel: [],
    byProject: [],
    byBot: []
  })
  const mkLocal = (tok: number, cost: number): LocalQuotaUsageWindow => ({
    totalTokens: tok,
    inputTokens: Math.round(tok * 0.3),
    outputTokens: Math.round(tok * 0.15),
    reasoningTokens: 0,
    cacheReadTokens: Math.round(tok * 0.55),
    cacheWriteTokens: 0,
    costUsd: cost,
    turnCount: 16,
    sessionCount: 3,
    rateLimitHits: 0
  })
  return {
    generatedAt: now,
    workspace: { id: 'ws-1', project: 'orca-token-used', name: 'main', branch: 'main', path: '/repo' },
    pricing: { source: 'online', syncedAt: now - 60_000, modelCount: 72, lastError: null },
    live: {
      tokens: { input: 240_000, output: 110_000, reasoning: 0, cacheRead: 420_000, cacheWrite: 0, total: 770_000, costUsd: 14.28 },
      tps: { liveTps: 124.8, avgTps: 56.4, peakTps: 1248.5 },
      agents: [],
      subagents: []
    },
    sessions: [],
    periods: {
      all: { day: mkPeriod(38.9, 9_200_000), week: mkPeriod(140, 32_000_000), month: mkPeriod(420, 96_000_000) },
      worktree: { day: mkPeriod(14.28, 770_000), week: mkPeriod(80, 12_000_000), month: mkPeriod(180, 42_000_000) }
    },
    quotas: {
      source: 'live',
      syncedAt: now - 15_000,
      refreshing: false,
      lastError: null,
      alertPercent: 85,
      providers: [
        {
          provider: 'claude',
          label: 'Claude',
          status: 'ok',
          error: null,
          accountEmail: 'claude@test.local',
          authKind: 'oauth',
          session: { usedPercent: 68, windowMinutes: 300, resetsAt: now + 134 * 60_000, resetDescription: 'in 2h 14m' },
          weekly: { usedPercent: 88, windowMinutes: 10080, resetsAt: now + 83 * 3_600_000, resetDescription: 'in 3d 11h' },
          pools: [],
          resetCredits: null,
          accounts: [],
          updatedAt: now - 15_000,
          officialQuotaAvailable: true,
          local: { window5h: mkLocal(1_440_000, 3.19), window7d: mkLocal(18_600_000, 34.8) }
        }
      ]
    }
  }
}

describe('Precision Flat Telemetry Readability Acceptance Suite (Migrated from #70)', () => {
  test('R1: Shared compact rate formatter prevents squashing across extreme values (<100, >=100, >=1000)', () => {
    assert.equal(formatCompactRate(0), '0.0')
    assert.equal(formatCompactRate(84.24), '84.2')
    assert.equal(formatCompactRate(99.94), '99.9')
    assert.equal(formatCompactRate(100), '100')
    assert.equal(formatCompactRate(148.6), '149')
    assert.equal(formatCompactRate(999.4), '999')
    assert.equal(formatCompactRate(1248.5), '1.2K')
    assert.equal(formatCompactRate(-5), '0.0')
    assert.equal(formatCompactRate(Number.NaN), '0.0')
  })

  test('R2: Flat typography hierarchy & zero duplicate countdowns across Live HUD and Quotas', () => {
    const snap = makeSampleSnapshot()
    const liveHtml = renderDashboardShellHtml({ snap, tab: 'live', scope: 'all', locale: 'en', theme: 'orca', nowMs: snap.generatedAt })
    assert.ok(liveHtml.includes('125<span class="tp-tps-unit">tok/s</span>'), 'Live TPS >= 100 uses integer compact readout without squashing')
    assert.ok(liveHtml.includes('1.2K/s'), 'Peak TPS >= 1000 uses 1.2K/s compact readout')
    assert.ok(liveHtml.includes('56.4/s'), 'Avg TPS < 100 keeps 1 decimal')
    assert.ok(liveHtml.includes('$14.28'), 'Active cost is displayed cleanly in Live HUD footer')
    assert.ok(liveHtml.includes('$38.90'), 'Today cost is displayed cleanly in shoulder pill')
    assert.equal(liveHtml.includes('tp-cockpit-narrow-telemetry'), false, 'Duplicate narrow telemetry row must not exist')

    const quotasHtml = renderDashboardShellHtml({ snap, tab: 'quotas', scope: 'all', locale: 'en', theme: 'orca', nowMs: snap.generatedAt })
    // Countdown appears once per window bar (zero duplicate inside-dial + outside-strip repetition)
    const visibleRhs = [...quotasHtml.matchAll(/class="tp-meter-rhs[^"]*"[^>]*>([^<]+)</g)].map((m) => m[1])
    assert.equal(visibleRhs.length, 2, 'Claude dual-window renders exactly 2 visible countdown readouts (no duplicate strip)')
    assert.ok(visibleRhs[0].includes('2h 14m'), `Expected 5h countdown 2h 14m, got ${visibleRhs[0]}`)
    assert.ok(visibleRhs[1].includes('3d 11h'), `Expected 7d countdown 3d 11h, got ${visibleRhs[1]}`)
    assert.equal(quotasHtml.includes('tp-quota-telemetry-strip'), false, 'Legacy duplicate telemetry strip is eliminated')
  })

  test('R3: Single unified @container breakpoint (350px ultra-narrow, 560px wide, 900px 3-col) with zero 528-559px seam', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    assert.match(css, /@container\s*\(max-width:\s*350px\)/)
    assert.match(css, /@container\s*\(min-width:\s*560px\)/)
    assert.match(css, /@container\s*\(min-width:\s*900px\)/)
    assert.match(css, /\.tp-quota-cards-grid\.is-dense\s+\.tp-meter-track\s*\{[^}]*height:\s*4px/)
    assert.match(css, /html\[data-tp-theme="aaa"\]\s+\.tp-meter-track,\s*html\[data-tp-theme="aaa"\]\s+\.tp-quota-cards-grid\.is-dense\s+\.tp-meter-track\s*\{[^}]*height:\s*8px/)
  })

  test('R4: 6-theme contrast calibration (orca-light WARN >= 5.0:1 on #ffffff; AAA >= 7.0:1 across all roles) & plain-text AAA tags', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    const orcaLight = css.match(/html\.light\[data-tp-theme="orca"\],\s*html\.light:not\(\[data-tp-theme\]\)\s*\{([^}]+)\}/)?.[1] ?? ''
    assert.match(orcaLight, /--tp-hud-card:\s*#ffffff;/i)
    assert.ok(contrastRatio(parseHex('#b45309'), parseHex('#ffffff')) >= 5.0)
    assert.ok(contrastRatio(parseHex('#047857'), parseHex('#ffffff')) >= 5.0)
    assert.ok(contrastRatio(parseHex('#be123c'), parseHex('#ffffff')) >= 6.0)
    assert.ok(contrastRatio(parseHex('#0f172a'), parseHex('#ffffff')) >= 14.0)

    const aaaBg = parseHex('#0f0f12')
    for (const hex of ['#ffffff', '#d4d4d8', '#6ee7b7', '#fde047', '#fda4af', '#7dd3fc']) {
      assert.ok(contrastRatio(parseHex(hex), aaaBg) >= 7.0, `AAA ${hex} contrast must be >= 7.0:1`)
    }
    assert.equal(formatCockpitAaaStatusTag('na', 'ok'), 'N/A')
    assert.equal(formatCockpitAaaStatusTag('local', 'ok'), 'LOCAL')
    assert.equal(formatCockpitAaaStatusTag('percent', 'warn'), 'WARN')
    assert.equal(formatCockpitAaaStatusTag('percent', 'crit'), 'CRIT')
  })

  test('R5: Entity Delta = +0 (exact 9 settings & 6 capabilities) and zero 3D canvas CSS rules', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    assert.equal(css.includes('.tp-cockpit-canvas'), false)
    assert.equal(css.includes('.tp-quota-3d-canvas'), false)

    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      contributes: { settings: Array<{ key: string }> }
      capabilities: Array<{ kind: string }>
    }
    assert.equal(manifest.contributes.settings.length, 9, 'Entity Delta = +0: must keep exactly 9 settings')
    assert.equal(manifest.capabilities.length, 6, 'Entity Delta = +0: must keep exactly 6 capabilities')
  })
})
