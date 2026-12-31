import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  createCockpitGaugeController,
  resolveCockpitThemePalette,
  type CockpitLiveRenderData,
  type CockpitQuotaRenderData,
  type CockpitThemePalette
} from './panel/cockpit-gauges'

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

interface RecordedGradient {
  kind: 'linear' | 'radial' | 'conic'
  stops: Array<{ offset: number; color: string }>
  addColorStop: (offset: number, color: string) => void
}

function createRecordingCanvas(width: number, height: number) {
  const fillOperations: Array<{ fillStyle: unknown; kind: 'fill' | 'fillRect' }> = []
  const textDraws: Array<{ text: string; fillStyle: unknown }> = []
  const gradients: RecordedGradient[] = []

  const makeGrad = (kind: 'linear' | 'radial' | 'conic'): RecordedGradient => {
    const g: RecordedGradient = {
      kind,
      stops: [],
      addColorStop(offset: number, color: string) {
        g.stops.push({ offset, color })
      }
    }
    gradients.push(g)
    return g
  }

  const ctx = {
    fillStyle: '#000000' as unknown,
    strokeStyle: '#000000' as unknown,
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save() {},
    restore() {},
    scale() {},
    translate() {},
    rotate() {},
    setTransform() {},
    resetTransform() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    ellipse() {},
    rect() {},
    roundRect() {},
    clip() {},
    fill() {
      fillOperations.push({ fillStyle: ctx.fillStyle, kind: 'fill' })
    },
    stroke() {},
    fillRect() {
      fillOperations.push({ fillStyle: ctx.fillStyle, kind: 'fillRect' })
    },
    strokeRect() {},
    clearRect() {},
    fillText(text: string) {
      textDraws.push({ text: String(text), fillStyle: ctx.fillStyle })
    },
    strokeText() {},
    measureText(text: string) {
      return { width: String(text).length * 7 }
    },
    createLinearGradient: () => makeGrad('linear'),
    createRadialGradient: () => makeGrad('radial'),
    createConicGradient: () => makeGrad('conic'),
    createPattern: () => ({})
  }

  const canvas = {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    parentElement: { clientWidth: width, clientHeight: height },
    style: { height: `${height}px` },
    setAttribute() {},
    getContext(kind: string) {
      return kind === '2d' ? ctx : null
    }
  } as unknown as HTMLCanvasElement

  return { canvas, fillOperations, textDraws, gradients }
}

function makeSampleLiveData(): CockpitLiveRenderData {
  return {
    q5Mode: 'percent',
    q7Mode: 'percent',
    q5LocalText: '420K',
    q7LocalText: '8.9M',
    q5SubText: '4h 47m',
    q7SubText: '5d 14h',
    alertPercent: 85,
    liveCostText: '$40.73',
    todayCostText: '$85.77',
    avgTpsText: '104.7/s',
    peakTpsText: '238.4/s',
    activeTokensText: '77.92M',
    activeAgentsText: '2 RUN',
    cacheHitText: '83%',
    avgLabel: 'AVG',
    peakLabel: 'PEAK',
    liveCostLabel: 'LIVE',
    todayLabel: 'TODAY',
    tokensLabel: 'TOKENS',
    cacheLabel: 'Cache',
    sparkline: [58, 72, 66, 84, 91, 88, 94.2]
  }
}

function makeSampleQuotaData(): CockpitQuotaRenderData {
  return {
    q5Mode: 'local',
    q7Mode: 'percent',
    q5LocalText: '420K',
    q7LocalText: '8.9M',
    q5SubText: '$2.10',
    q7SubText: '2d 14h',
    q5Title: '5h',
    q7Title: '7d',
    alertPercent: 85
  }
}

describe('Cockpit Light-Mode Surface Polish (Scheme A: All-Light Zero Black Slabs)', () => {
  test('L1: orca-light and glass-light expose bright recessed silver-LCD dial windows with >=10:1 primary and >=7:1 secondary contrast', () => {
    const lightThemes: Array<{ label: string; pal: CockpitThemePalette }> = [
      { label: 'orca-light', pal: resolveCockpitThemePalette('orca', true) },
      { label: 'glass-light', pal: resolveCockpitThemePalette('glass-light', true) }
    ]

    for (const { label, pal } of lightThemes) {
      assert.equal(pal.isLight, true, `${label} must be flagged isLight`)
      assert.ok(pal.oledTop && pal.oledBot, `${label} must define silver-LCD oledTop/oledBot`)
      assert.ok(pal.oledFg, `${label} must define high-contrast oledFg`)
      assert.ok(pal.oledSubFg, `${label} must define high-contrast oledSubFg`)

      const lcdTopRgb = colorToRgb(pal.oledTop)
      const lcdBotRgb = colorToRgb(pal.oledBot)
      assert.ok(
        relativeLuminance(lcdTopRgb) >= 0.72 && relativeLuminance(lcdBotRgb) >= 0.84,
        `${label} dial LCD surface must be bright reflective daylight silver (got ${pal.oledTop} -> ${pal.oledBot})`
      )

      const primaryRgb = colorToRgb(pal.oledFg)
      const subRgb = colorToRgb(pal.oledSubFg)

      for (const [edgeName, bgRgb] of [
        ['oledTop', lcdTopRgb],
        ['oledBot', lcdBotRgb]
      ] as const) {
        const primaryCr = contrastRatio(primaryRgb, bgRgb)
        const subCr = contrastRatio(subRgb, bgRgb)
        assert.ok(
          primaryCr >= 10,
          `${label} LCD primary digits (${pal.oledFg}) on ${edgeName} (${pal[edgeName]}) must be >=10:1, got ${primaryCr.toFixed(2)}:1`
        )
        assert.ok(
          subCr >= 7,
          `${label} LCD secondary units/countdown (${pal.oledSubFg}) on ${edgeName} (${pal[edgeName]}) must be >=7:1, got ${subCr.toFixed(2)}:1`
        )

        // Semantic warning/critical/ok readouts inside light dial LCD must all pass AA >= 4.5:1
        for (const [role, hex] of [
          ['ok', pal.ok],
          ['warn', pal.warn],
          ['crit', pal.crit]
        ] as const) {
          const semCr = contrastRatio(colorToRgb(hex), bgRgb)
          assert.ok(
            semCr >= 4.5,
            `${label} LCD ${role} (${hex}) on ${edgeName} must pass AA >=4.5:1, got ${semCr.toFixed(2)}:1`
          )
        }
      }
    }
  })

  test('L2: orca-light and glass-light side telemetry wings use recessed frosted aluminum inset with AA >=4.5:1 text contrast', () => {
    const lightThemes: Array<{ label: string; pal: CockpitThemePalette }> = [
      { label: 'orca-light', pal: resolveCockpitThemePalette('orca', true) },
      { label: 'glass-light', pal: resolveCockpitThemePalette('glass-light', true) }
    ]

    for (const { label, pal } of lightThemes) {
      assert.ok(pal.wingTop && pal.wingBot, `${label} must define frosted wing gradient stops`)
      assert.ok(pal.wingInsetShadow, `${label} must define top inner recess shadow`)
      assert.ok(pal.wingBottomSpecular, `${label} must define bottom specular lip`)
      assert.ok(pal.wingBorder, `${label} must define slate wing border`)

      // Composite translucent frosted wing over faceplate bg
      const topBg = compositeOver(pal.wingTop, pal.bg)
      const botBg = compositeOver(pal.wingBot, pal.bg)
      assert.ok(
        relativeLuminance(topBg) >= 0.85 && relativeLuminance(botBg) >= 0.82,
        `${label} frosted wing surface must be bright daylight aluminum (got ${pal.wingTop} -> ${pal.wingBot})`
      )

      const textRoles: Array<[string, string, number]> = [
        ['wingTitleFg', pal.wingTitleFg, 4.5],
        ['wingLabelFg', pal.wingLabelFg, 4.5],
        ['wingValueFg', pal.wingValueFg, 10.0],
        ['wingAccentFg', pal.wingAccentFg, 4.5],
        ['warn (LIVE cost)', pal.warn, 4.5],
        ['ok (ACTIVE)', pal.ok, 4.5],
        ['crit', pal.crit, 4.5]
      ]

      for (const [role, color, minCr] of textRoles) {
        const crTop = contrastRatio(colorToRgb(color), topBg)
        const crBot = contrastRatio(colorToRgb(color), botBg)
        assert.ok(
          crTop >= minCr && crBot >= minCr,
          `${label} wing ${role} (${color}) must achieve >=${minCr}:1 on frosted surface (got top=${crTop.toFixed(2)}:1, bot=${crBot.toFixed(2)}:1)`
        )
      }

      // Sparkline non-text UI graphic contrast >= 3.0:1 (WCAG 1.4.11)
      const sparkCr = contrastRatio(colorToRgb(pal.wingSparkline), botBg)
      assert.ok(
        sparkCr >= 3.0,
        `${label} wing sparkline (${pal.wingSparkline}) must achieve >=3.0:1 non-text contrast, got ${sparkCr.toFixed(2)}:1`
      )
    }
  })

  test('L3: Rendering wide Live (760px) and Quotas (360px) in light themes draws zero pitch-black OLED/wing boxes and uses dark readable ink', () => {
    const darkBlackSlabs = new Set(['#0f172a', '#161b24', '#212836', '#141c2b', '#1f2b40', '#101722'])

    for (const cfg of [
      { theme: 'orca' as const, isLight: true, label: 'orca-light' },
      { theme: 'glass-light' as const, isLight: true, label: 'glass-light' }
    ]) {
      // Wide Live cluster (draws both wings + 3 dials)
      const liveRec = createRecordingCanvas(760, 216)
      const liveCtrl = createCockpitGaugeController({
        canvas: liveRec.canvas,
        mode: 'live',
        theme: cfg.theme,
        isLight: cfg.isLight,
        prefersReducedMotion: true,
        liveData: makeSampleLiveData()
      })
      liveCtrl.setTargets({ tps: 142.6, q5: 62, q7: 88 })
      liveCtrl.renderNow()
      liveCtrl.dispose()

      const liveTexts = liveRec.textDraws.map((d) => d.text)
      assert.ok(liveTexts.includes('TELEMETRY'), `${cfg.label} wide live must render TELEMETRY wing`)
      assert.ok(liveTexts.includes('SESSION'), `${cfg.label} wide live must render SESSION wing`)
      assert.ok(liveTexts.includes('142.6'), `${cfg.label} wide live must render main TPS readout`)
      assert.ok(liveTexts.includes('tok/s'), `${cfg.label} wide live must render tok/s unit`)

      // Verify zero dark slab gradients were used for wings or dial LCDs
      for (const g of liveRec.gradients) {
        for (const s of g.stops) {
          assert.ok(
            !darkBlackSlabs.has(s.color.toLowerCase()),
            `${cfg.label} Live must not paint dark OLED/wing gradient stop ${s.color}`
          )
        }
      }

      // Verify unit/countdown text is dark slate, never pale light-gray '#cbd5e1' / '#e2e8f0'
      const tokUnitDraw = liveRec.textDraws.find((d) => d.text === 'tok/s')
      assert.ok(tokUnitDraw, `${cfg.label} must draw tok/s text`)
      assert.equal(
        String(tokUnitDraw.fillStyle).toLowerCase(),
        '#334155',
        `${cfg.label} main dial unit text must use dark slate #334155 on light LCD`
      )
      const subCountdownDraw = liveRec.textDraws.find((d) => d.text === '4h 47m')
      assert.ok(subCountdownDraw, `${cfg.label} must draw sub-dial countdown text`)
      assert.equal(
        String(subCountdownDraw.fillStyle).toLowerCase(),
        '#334155',
        `${cfg.label} sub-dial countdown text must use dark slate #334155 on light LCD`
      )

      // Quotas cluster (draws 5h·LOC + 7d official dials)
      const quotaRec = createRecordingCanvas(360, 154)
      const quotaCtrl = createCockpitGaugeController({
        canvas: quotaRec.canvas,
        mode: 'quota',
        theme: cfg.theme,
        isLight: cfg.isLight,
        prefersReducedMotion: true,
        quotaData: makeSampleQuotaData()
      })
      quotaCtrl.setTargets({ tps: 0, q5: 40, q7: 88 })
      quotaCtrl.renderNow()
      quotaCtrl.dispose()

      for (const g of quotaRec.gradients) {
        for (const s of g.stops) {
          assert.ok(
            !darkBlackSlabs.has(s.color.toLowerCase()),
            `${cfg.label} Quotas must not paint dark OLED gradient stop ${s.color}`
          )
        }
      }
      const quotaLocalVal = quotaRec.textDraws.find((d) => d.text === '420K')
      assert.ok(quotaLocalVal, `${cfg.label} Quotas 5h·LOC must draw single-line local token readout`)
      assert.equal(String(quotaLocalVal.fillStyle).toLowerCase(), '#0f172a')
      assert.equal(
        quotaRec.textDraws.some((d) => d.text === '2d 14h' || d.text === '$2.10'),
        false,
        `${cfg.label} Quotas twin-barrels must omit inside-dial topSub duplication`
      )
    }
  })

  test('L4: Dark, Glass-Dark, Terminal, and AAA palettes remain 100% visually unchanged', () => {
    const orcaDark = resolveCockpitThemePalette('orca', false)
    assert.equal(orcaDark.oledTop, '#06080c')
    assert.equal(orcaDark.oledBot, '#0d1119')
    assert.equal(orcaDark.oledBorder, '#2a3242')
    assert.equal(orcaDark.oledFg, null)
    assert.equal(orcaDark.wingTop, '#06080c')
    assert.equal(orcaDark.wingBot, '#06080c')
    assert.equal(orcaDark.wingInsetShadow, null)
    assert.equal(orcaDark.wingBottomSpecular, null)
    assert.equal(orcaDark.ok, '#22d3a0')
    assert.equal(orcaDark.warn, '#fb923c')
    assert.equal(orcaDark.crit, '#ff4d6d')
    assert.equal(orcaDark.accent, '#38bdf8')

    const glassDark = resolveCockpitThemePalette('glass-dark', false)
    assert.equal(glassDark.oledTop, '#050811')
    assert.equal(glassDark.oledBot, '#0c1324')
    assert.equal(glassDark.oledBorder, 'rgba(165, 200, 248, 0.32)')
    assert.equal(glassDark.oledFg, null)
    assert.equal(glassDark.wingTop, '#050811')
    assert.equal(glassDark.wingBot, '#050811')
    assert.equal(glassDark.wingInsetShadow, null)
    assert.equal(glassDark.wingBottomSpecular, null)

    const terminal = resolveCockpitThemePalette('terminal', false)
    assert.equal(terminal.oledTop, '#030604')
    assert.equal(terminal.oledBot, '#030604')
    assert.equal(terminal.oledBorder, '#388e56')
    assert.equal(terminal.oledFg, null)
    assert.equal(terminal.wingTop, '#030604')
    assert.equal(terminal.wingBot, '#030604')
    assert.equal(terminal.wingInsetShadow, null)
    assert.equal(terminal.wingBottomSpecular, null)

    const aaa = resolveCockpitThemePalette('aaa', false)
    assert.equal(aaa.oledTop, '#000000')
    assert.equal(aaa.oledBot, '#000000')
    assert.equal(aaa.oledBorder, '#ffffff')
    assert.equal(aaa.oledFg, '#ffffff')
    assert.equal(aaa.wingTop, '#000000')
    assert.equal(aaa.wingBot, '#000000')
    assert.equal(aaa.wingInsetShadow, null)
    assert.equal(aaa.wingBottomSpecular, null)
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

    // Light-mode symbol ink & elevation shadow rules exist for both orca-light and glass-light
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

    // Non-light themes remain 100% unchanged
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
