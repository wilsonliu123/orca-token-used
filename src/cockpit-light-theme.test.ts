import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { renderDashboardShellHtml } from './panel/app'
import type { DashboardSnapshot, PeriodSummary } from './protocol'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const COCKPIT_MODULE_PATH = path.join(__dirname, 'panel', 'cockpit-gauges.ts')
const CSS_PATH = path.join(__dirname, 'panel', 'styles.css')
const MANIFEST_PATH = path.join(REPO_ROOT, 'orca-plugin.json')

type Rgb = [number, number, number]

function parseColorToRgba(color: string): [number, number, number, number] {
  const trimmed = color.trim().toLowerCase()
  const hexMatch = trimmed.match(/^#([0-9a-f]{6})$/)
  if (hexMatch) {
    const h = hexMatch[1]
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
      1
    ]
  }
  const rgbaMatch = trimmed.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/
  )
  if (rgbaMatch) {
    return [
      Number(rgbaMatch[1]),
      Number(rgbaMatch[2]),
      Number(rgbaMatch[3]),
      rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1
    ]
  }
  throw new Error(`Unsupported color format in contrast check: ${color}`)
}

function compositeOver(fgColor: string, bgColor: string): Rgb {
  const [fr, fg, fb, fa] = parseColorToRgba(fgColor)
  const [br, bg, bb] = parseColorToRgba(bgColor)
  return [
    Math.round(fr * fa + br * (1 - fa)),
    Math.round(fg * fa + bg * (1 - fa)),
    Math.round(fb * fa + bb * (1 - fa))
  ]
}

function relativeLuminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function colorToRgb(color: string, backdrop = '#ffffff'): Rgb {
  return compositeOver(color, backdrop)
}

function extractCssVar(block: string, varName: string): string {
  const re = new RegExp(`${varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*([^;]+);`)
  const m = block.match(re)
  assert.ok(m && m[1], `Expected CSS variable ${varName}`)
  const val = m[1].trim()
  const fallback = val.match(/var\([^,]+,\s*([^)]+)\)/)
  return fallback ? fallback[1].trim() : val
}

function makeLightTestSnapshot(): DashboardSnapshot {
  const now = Date.UTC(2026, 11, 28, 14, 22, 10)
  const emptyPeriod: PeriodSummary = {
    tokens: { input: 1000, output: 500, reasoning: 0, cacheRead: 2000, cacheWrite: 0, total: 3500, costUsd: 14.86 },
    tps: { liveTps: 84.2, avgTps: 56.4, peakTps: 148.6 },
    previousTotalTokens: 3000,
    deltaPercent: 16.7,
    buckets: [],
    byAgent: [],
    byModel: [],
    byProject: [],
    byBot: []
  }
  return {
    generatedAt: now,
    workspace: { id: 'ws-1', project: 'orca-token-used', name: 'main', branch: 'main', path: '/repo' },
    pricing: { source: 'live', syncedAt: now, modelCount: 86, lastError: null },
    quotas: {
      source: 'live',
      syncedAt: now,
      refreshing: false,
      lastError: null,
      alertPercent: 85,
      providers: [
        {
          provider: 'claude',
          label: 'Claude',
          status: 'ok',
          error: null,
          accountEmail: 'dev@example.test',
          authKind: 'oauth',
          session: { usedPercent: 88, windowMinutes: 300, resetsAt: now + 3_600_000, resetDescription: 'in 1h' },
          weekly: { usedPercent: 61, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: 'in 1d' },
          pools: [],
          resetCredits: null,
          accounts: [],
          updatedAt: now,
          officialQuotaAvailable: true,
          hasLocalTracking: true,
          local: {
            window5h: { totalTokens: 640_000, inputTokens: 200_000, outputTokens: 100_000, reasoningTokens: 0, cacheReadTokens: 340_000, cacheWriteTokens: 0, costUsd: 2.34, turnCount: 12, sessionCount: 2, rateLimitHits: 0 },
            window7d: { totalTokens: 4_820_000, inputTokens: 1_200_000, outputTokens: 600_000, reasoningTokens: 0, cacheReadTokens: 3_020_000, cacheWriteTokens: 0, costUsd: 18.6, turnCount: 90, sessionCount: 8, rateLimitHits: 0 }
          }
        }
      ]
    },
    live: {
      tokens: { input: 122_400, output: 50_600, reasoning: 0, cacheRead: 506_400, cacheWrite: 0, total: 679_400, costUsd: 1.84 },
      tps: { liveTps: 84.2, avgTps: 56.4, peakTps: 148.6 },
      agents: [],
      subagents: []
    },
    sessions: [],
    sessionsAll: [],
    periods: { all: { day: emptyPeriod, week: emptyPeriod, month: emptyPeriod }, worktree: { day: emptyPeriod, week: emptyPeriod, month: emptyPeriod } }
  }
}

describe('Cockpit Light-Mode Surface Polish (Scheme A: Pure White Micro-Stepped Flat Surfaces, Zero Black Slabs)', () => {
  test('L1: orca-light and glass-light expose bright flat HUD/Quotas card surfaces with >=5.0:1 WARN/OK/CRIT and >=14:1 primary contrast', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    const orcaLightVars = css.match(/html\.light\[data-tp-theme="orca"\],\s*html\.light:not\(\[data-tp-theme\]\)\s*\{([^}]+)\}/)?.[1] ?? ''
    const glassLightVars = css.match(/html\[data-tp-theme="glass-light"\]\s*\{([^}]+)\}/)?.[1] ?? ''
    assert.ok(orcaLightVars.length > 0 && glassLightVars.length > 0)

    const orcaCard = extractCssVar(orcaLightVars, '--tp-hud-card')
    assert.equal(orcaCard.toLowerCase(), '#ffffff', 'orca-light --tp-hud-card must be pure #ffffff')
    const orcaCardRgb = colorToRgb(orcaCard)
    assert.ok(relativeLuminance(orcaCardRgb) >= 0.99)

    const orcaFg = colorToRgb(extractCssVar(orcaLightVars, '--tp-fg'))
    const orcaMuted = colorToRgb(extractCssVar(orcaLightVars, '--tp-muted'))
    const orcaOk = colorToRgb(extractCssVar(orcaLightVars, '--tp-quota-ok'))
    const orcaWarn = colorToRgb(extractCssVar(orcaLightVars, '--tp-quota-warn'))
    const orcaCrit = colorToRgb(extractCssVar(orcaLightVars, '--tp-quota-crit'))

    assert.ok(contrastRatio(orcaFg, orcaCardRgb) >= 14, 'orca-light fg on #ffffff must be >= 14:1')
    assert.ok(contrastRatio(orcaMuted, orcaCardRgb) >= 7, 'orca-light muted on #ffffff must be >= 7:1')
    assert.ok(contrastRatio(orcaOk, orcaCardRgb) >= 5.0, 'orca-light OK on #ffffff must be >= 5.0:1')
    assert.ok(contrastRatio(orcaWarn, orcaCardRgb) >= 5.0, 'orca-light WARN (#b45309) on #ffffff must be >= 5.02:1')
    assert.ok(contrastRatio(orcaCrit, orcaCardRgb) >= 6.0, 'orca-light CRIT on #ffffff must be >= 6.0:1')

    // glass-light: translucent frosted card composited over #e6eef9 sky backdrop
    const glassBg = extractCssVar(glassLightVars, '--tp-bg')
    const glassCardRgb = compositeOver(extractCssVar(glassLightVars, '--tp-hud-card'), glassBg)
    assert.ok(relativeLuminance(glassCardRgb) >= 0.85, 'glass-light card surface must remain bright daylight')
    for (const [role, minCr] of [
      ['--tp-fg', 12],
      ['--tp-muted', 7],
      ['--tp-quota-ok', 5.5],
      ['--tp-quota-warn', 5.5],
      ['--tp-quota-crit', 5.5]
    ] as const) {
      const cr = contrastRatio(colorToRgb(extractCssVar(glassLightVars, role)), glassCardRgb)
      assert.ok(cr >= minCr, `glass-light ${role} contrast must be >= ${minCr}:1, got ${cr.toFixed(2)}:1`)
    }
  })

  test('L2: glass-light and glass-dark provider dropdown menus use >=0.96 opaque surfaces with zero backdrop-filter', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    const glMatches = [...css.matchAll(/html\[data-tp-theme="glass-light"\]\s+\.tp-cockpit-prov-menu\s*\{([^}]+)\}/g)]
    const gdMatches = [...css.matchAll(/html\[data-tp-theme="glass-dark"\]\s+\.tp-cockpit-prov-menu\s*\{([^}]+)\}/g)]
    assert.ok(glMatches.length > 0 && gdMatches.length > 0, 'Both glass-light and glass-dark must override .tp-cockpit-prov-menu')
    for (const [label, matches] of [['glass-light', glMatches], ['glass-dark', gdMatches]] as const) {
      let sawExplicitNoneBackdrop = false
      for (const m of matches) {
        const body = m[1]
        const bgMatch = body.match(/background:\s*([^;]+);/)
        assert.ok(bgMatch, `${label} .tp-cockpit-prov-menu block must declare background`)
        const bgVal = bgMatch[1].trim()
        const rgbaAlpha = bgVal.match(/rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/)?.[1]
        const isHex = /#[0-9a-fA-F]{6}\b/.test(bgVal)
        assert.ok(isHex || (rgbaAlpha !== undefined && Number(rgbaAlpha) >= 0.96), `${label} menu background must be hex or >=0.96 alpha, got ${bgVal}`)
        if (/backdrop-filter:\s*none/.test(body)) sawExplicitNoneBackdrop = true
        const bfDecls = body.match(/backdrop-filter:\s*([^;]+);/g) ?? []
        assert.deepEqual(bfDecls.filter((d) => !/:\s*none\b/.test(d)), [], `${label} menu must never use non-none backdrop-filter`)
      }
      assert.equal(sawExplicitNoneBackdrop, true, `${label} base .tp-cockpit-prov-menu must explicitly set backdrop-filter: none`)
    }
  })

  test('L3: Rendering Live and Quotas in light themes emits flat DOM meters with zero 3D canvas black slabs', () => {
    const snap = makeLightTestSnapshot()
    for (const theme of ['orca', 'glass-light'] as const) {
      const liveHtml = renderDashboardShellHtml({ snap, tab: 'live', scope: 'all', locale: 'en', theme })
      const quotasHtml = renderDashboardShellHtml({ snap, tab: 'quotas', scope: 'all', locale: 'en', theme })
      assert.ok(liveHtml.includes('class="tp-live-hud"'))
      assert.equal(liveHtml.includes('<canvas class="tp-cockpit-canvas"'), false)
      assert.ok(quotasHtml.includes('role="progressbar"'))
      assert.equal(quotasHtml.includes('<canvas class="tp-quota-3d-canvas"'), false)
    }
  })

  test('L4: Dark, Glass-Dark, Terminal, and AAA card & semantic variables remain calibrated and distinct', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    const darkVars = css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? ''
    const glassDarkVars = css.match(/html\[data-tp-theme="glass-dark"\]\s*\{([^}]+)\}/)?.[1] ?? ''
    const termVars = css.match(/html\[data-tp-theme="terminal"\]\s*\{([^}]+)\}/)?.[1] ?? ''
    const aaaVars = css.match(/html\[data-tp-theme="aaa"\]\s*\{([^}]+)\}/)?.[1] ?? ''

    assert.equal(extractCssVar(darkVars, '--tp-hud-card'), '#141720')
    assert.equal(extractCssVar(termVars, '--tp-hud-card'), '#10161c')
    assert.equal(extractCssVar(aaaVars, '--tp-hud-card'), '#0f0f12')
    assert.ok(extractCssVar(glassDarkVars, '--tp-hud-card').startsWith('rgba('))

    // AAA semantic contrast on #0f0f12 card >= 7.0:1
    const aaaCard = colorToRgb('#0f0f12')
    for (const role of ['--tp-fg', '--tp-muted', '--tp-quota-ok', '--tp-quota-warn', '--tp-quota-crit', '--tp-accent']) {
      const cr = contrastRatio(colorToRgb(extractCssVar(aaaVars, role)), aaaCard)
      assert.ok(cr >= 7.0, `AAA ${role} on #0f0f12 must be >= 7.0:1, got ${cr.toFixed(2)}:1`)
    }
  })

  test('L5: Static guardrails — zero innerHTML in cockpit-gauges.ts, zero transition: all, zero new capabilities', () => {
    const cockpitSrc = fs.readFileSync(COCKPIT_MODULE_PATH, 'utf8')
    assert.equal(/\binnerHTML\b/.test(cockpitSrc), false, 'cockpit-gauges.ts must never use innerHTML')

    const css = fs.readFileSync(CSS_PATH, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.deepEqual(
      css.match(/transition(?:-property)?\s*:\s*[^;]*\ball\b/gi) ?? [],
      [],
      'styles.css must have zero transition: all'
    )

    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      capabilities: Array<{ kind: string }>
    }
    assert.deepEqual(
      manifest.capabilities.map((c) => c.kind),
      ['workspace:read', 'workspace:write', 'agent:read', 'history:read', 'storage:own', 'settings:own']
    )
  })

  test('L6: Light-mode Live Race F1 timing badges (.tp-car-badge) use frosted white-silver surfaces with >=7:1 charcoal ink while dark/terminal/AAA remain untouched', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')

    const extractBlock = (selectorRe: RegExp): string => {
      const m = css.match(selectorRe)
      assert.ok(m && m[1], `Expected CSS block matching ${selectorRe}`)
      return m[1]
    }

    const orcaLightVars = extractBlock(/html\.light\[data-tp-theme="orca"\],\s*html\.light:not\(\[data-tp-theme\]\)\s*\{([^}]+)\}/)
    const glassLightVars = extractBlock(/html\[data-tp-theme="glass-light"\]\s*\{([^}]+)\}/)
    const orcaDarkVars = extractBlock(/:root\s*\{([^}]+)\}/)
    const glassDarkVars = extractBlock(/html\[data-tp-theme="glass-dark"\]\s*\{([^}]+)\}/)
    const terminalVars = extractBlock(/html\[data-tp-theme="terminal"\]\s*\{([^}]+)\}/)
    const aaaVars = extractBlock(/html\[data-tp-theme="aaa"\]\s*\{([^}]+)\}/)

    for (const [label, block] of [
      ['orca-light', orcaLightVars],
      ['glass-light', glassLightVars]
    ] as const) {
      const bgMatch = block.match(/--tp-badge-bg:\s*([^;]+);/)
      const fgMatch = block.match(/--tp-badge-fg:\s*([^;]+);/)
      const borderMatch = block.match(/--tp-badge-border:\s*([^;]+);/)
      assert.ok(bgMatch, `${label} must define --tp-badge-bg`)
      assert.ok(fgMatch, `${label} must define --tp-badge-fg`)
      assert.ok(borderMatch, `${label} must define --tp-badge-border`)

      const badgeBg = bgMatch[1].trim()
      const badgeFg = fgMatch[1].trim()
      assert.equal(
        /var\(--tp-slot-color\b/.test(badgeBg),
        false,
        `${label} --tp-badge-bg must not use var(--tp-slot-color)`
      )
      assert.equal(
        /#(?:0f172a|1e293b|0b0f17)\b/i.test(badgeBg),
        false,
        `${label} --tp-badge-bg must not be a dark slab (got ${badgeBg})`
      )
      assert.ok(
        /rgba\(\s*255\s*,\s*255\s*,\s*255\b|#f8fafc/i.test(badgeBg),
        `${label} --tp-badge-bg must use frosted white-silver surface (got ${badgeBg})`
      )

      const fgRgb = colorToRgb(badgeFg)
      const badgeBottomBg = compositeOver('rgba(241, 245, 250, 0.94)', '#dbe5f4')
      const numCr = contrastRatio(fgRgb, badgeBottomBg)
      assert.ok(
        numCr >= 10,
        `${label} --tp-badge-fg (${badgeFg}) must achieve >=10:1 contrast on frosted badge, got ${numCr.toFixed(2)}:1`
      )
    }

    assert.match(
      css,
      /html\.light\[data-tp-theme="orca"\]\s+\.tp-car-badge:not\(\.tp-car-badge-done\):not\(\.tp-car-badge-done-track\):not\(\.tp-car-badge-wing\):not\(\.tp-car-badge-state-blocked\)[\s\S]*?box-shadow:\s*0 1px 2px rgba\(15,\s*23,\s*42,\s*0\.14\)/,
      'Light themes must apply subtle elevation shadow to non-blocked .tp-car-badge without overriding blocked ring'
    )
    assert.match(
      css,
      /html\[data-tp-theme="glass-light"\]\s+\.tp-car-badge:not\(\.tp-car-badge-done\):not\(\.tp-car-badge-done-track\):not\(\.tp-car-badge-wing\):not\(\.tp-car-badge-state-blocked\)\s*\{/,
      'glass-light base badge elevation shadow selector must exclude .tp-car-badge-state-blocked'
    )
    assert.match(
      css,
      /html\[data-tp-theme="glass-light"\]\s+\.tp-car-badge[\s\S]*?\.tp-badge-sym[\s\S]*?color:\s*#334155/,
      'Light themes must style .tp-badge-sym (thinking/waiting symbols) with high-contrast #334155'
    )
    const symCr = contrastRatio(colorToRgb('#334155'), compositeOver('rgba(241, 245, 250, 0.94)', '#dbe5f4'))
    assert.ok(symCr >= 7, `Light badge symbol #334155 must achieve >=7:1 contrast, got ${symCr.toFixed(2)}:1`)

    assert.match(orcaDarkVars, /--tp-badge-bg:\s*#0b0f17;/)
    assert.match(orcaDarkVars, /--tp-badge-fg:\s*#f8fafc;/)
    assert.match(glassDarkVars, /--tp-badge-bg:\s*#08101e;/)
    assert.match(glassDarkVars, /--tp-badge-fg:\s*#f8fafc;/)
    assert.match(terminalVars, /--tp-badge-bg:\s*#050906;/)
    assert.match(terminalVars, /--tp-badge-fg:\s*#86efac;/)
    assert.match(aaaVars, /--tp-badge-bg:\s*#000000;/)
    assert.match(aaaVars, /--tp-badge-fg:\s*#ffffff;/)
  })
})
