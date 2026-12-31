import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import * as cockpitMod from './panel/cockpit-gauges'
import {
  createCockpitGaugeController,
  formatCockpitAaaStatusTag,
  resolveCockpitThemePalette,
  type CockpitLiveRenderData,
  type CockpitQuotaRenderData
} from './panel/cockpit-gauges'
import { renderDashboardShellHtml } from './panel/app'
import type { DashboardSnapshot, LocalQuotaUsageWindow, PeriodSummary } from './protocol'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const COCKPIT_PATH = path.join(__dirname, 'panel', 'cockpit-gauges.ts')
const CSS_PATH = path.join(__dirname, 'panel', 'styles.css')
const MANIFEST_PATH = path.join(REPO_ROOT, 'orca-plugin.json')

type Rgb = [number, number, number]

function parseColor(color: string): [number, number, number, number] {
  const s = color.trim().toLowerCase()
  const hex = s.match(/^#([0-9a-f]{6})$/)
  if (hex) {
    const h = hex[1]
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
      1
    ]
  }
  const rgba = s.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/
  )
  if (rgba) {
    return [
      Number(rgba[1]),
      Number(rgba[2]),
      Number(rgba[3]),
      rgba[4] !== undefined ? Number(rgba[4]) : 1
    ]
  }
  throw new Error(`Unsupported color: ${color}`)
}

function toRgb(color: string, bg = '#ffffff'): Rgb {
  const [r, g, b, a] = parseColor(color)
  const [br, bgc, bb] = parseColor(bg)
  return [
    Math.round(r * a + br * (1 - a)),
    Math.round(g * a + bgc * (1 - a)),
    Math.round(b * a + bb * (1 - a))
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

function parseFontPx(font: string): number {
  const m = font.match(/(\d+(?:\.\d+)?)px/)
  return m ? Number(m[1]) : 12
}

interface RecordedText {
  text: string
  x: number
  y: number
  maxWidthArg: number | undefined
  argCount: number
  font: string
  fontPx: number
  fillStyle: unknown
  measuredWidth: number
}

interface RecordedRoundRect {
  x: number
  y: number
  w: number
  h: number
  r: number
}

interface RecordedArc {
  x: number
  y: number
  r: number
  start: number
  end: number
  lineWidth: number
  strokeStyle: unknown
  fillStyle: unknown
  globalAlpha: number
  op: 'arc'
}

interface RecordedRectClip {
  x: number
  y: number
  w: number
  h: number
}

interface RecordedGradient {
  kind: 'linear' | 'radial' | 'conic'
  args: number[]
  stops: Array<{ offset: number; color: string }>
  addColorStop: (offset: number, color: string) => void
}

function createInspectingCanvas(
  width: number,
  height: number,
  options?: { rectHeight?: number; dpr?: number }
) {
  const texts: RecordedText[] = []
  const roundRects: RecordedRoundRect[] = []
  const arcs: RecordedArc[] = []
  const strokeOps: Array<{ lineWidth: number; strokeStyle: unknown; globalAlpha: number; lastArc?: RecordedArc }> = []
  const fillRectOps: Array<{ x: number; y: number; w: number; h: number; fillStyle: unknown; globalAlpha: number }> = []
  const gradients: RecordedGradient[] = []
  const clipRects: RecordedRectClip[] = []
  const styleObj: { height: string } = { height: '' }
  let styleHeightWriteCount = 0
  const styleProxy = new Proxy(styleObj, {
    set(target, prop, value) {
      if (prop === 'height') {
        styleHeightWriteCount++
        target.height = String(value)
        return true
      }
      ;(target as Record<PropertyKey, unknown>)[prop] = value
      return true
    }
  })

  let lastArc: RecordedArc | undefined
  let lastRect: RecordedRectClip | undefined

  const makeGrad = (kind: 'linear' | 'radial' | 'conic', args: number[]): RecordedGradient => {
    const g: RecordedGradient = {
      kind,
      args,
      stops: [],
      addColorStop(offset: number, color: string) {
        g.stops.push({ offset, color })
      }
    }
    gradients.push(g)
    return g
  }

  const stateStack: Array<{ globalAlpha: number; font: string; lineWidth: number; fillStyle: unknown; strokeStyle: unknown }> = []

  const measureWidth = (text: string, font: string): number => {
    const px = parseFontPx(font)
    const isMono = /monospace|menlo|sfmono/i.test(font)
    const factor = isMono ? 0.6 : 0.56
    return String(text).length * px * factor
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
    save() {
      stateStack.push({
        globalAlpha: ctx.globalAlpha,
        font: ctx.font,
        lineWidth: ctx.lineWidth,
        fillStyle: ctx.fillStyle,
        strokeStyle: ctx.strokeStyle
      })
    },
    restore() {
      const prev = stateStack.pop()
      if (prev) {
        ctx.globalAlpha = prev.globalAlpha
        ctx.font = prev.font
        ctx.lineWidth = prev.lineWidth
        ctx.fillStyle = prev.fillStyle
        ctx.strokeStyle = prev.strokeStyle
      }
    },
    scale() {},
    translate() {},
    rotate() {},
    setTransform() {},
    resetTransform() {},
    beginPath() {
      lastArc = undefined
      lastRect = undefined
    },
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc(x: number, y: number, r: number, start: number, end: number) {
      lastArc = {
        x,
        y,
        r,
        start,
        end,
        lineWidth: ctx.lineWidth,
        strokeStyle: ctx.strokeStyle,
        fillStyle: ctx.fillStyle,
        globalAlpha: ctx.globalAlpha,
        op: 'arc'
      }
      arcs.push(lastArc)
    },
    ellipse() {},
    rect(x: number, y: number, w: number, h: number) {
      lastRect = { x, y, w, h }
    },
    roundRect(x: number, y: number, w: number, h: number, r: number) {
      roundRects.push({ x, y, w, h, r: typeof r === 'number' ? r : 0 })
    },
    clip() {
      if (lastRect) clipRects.push({ ...lastRect })
    },
    fill() {},
    stroke() {
      strokeOps.push({
        lineWidth: ctx.lineWidth,
        strokeStyle: ctx.strokeStyle,
        globalAlpha: ctx.globalAlpha,
        lastArc
      })
    },
    fillRect(x: number, y: number, w: number, h: number) {
      fillRectOps.push({ x, y, w, h, fillStyle: ctx.fillStyle, globalAlpha: ctx.globalAlpha })
    },
    strokeRect() {},
    clearRect() {},
    fillText(text: string, x: number, y: number, maxWidth?: number) {
      const s = String(text)
      texts.push({
        text: s,
        x,
        y,
        maxWidthArg: maxWidth,
        argCount: arguments.length,
        font: ctx.font,
        fontPx: parseFontPx(ctx.font),
        fillStyle: ctx.fillStyle,
        measuredWidth: measureWidth(s, ctx.font)
      })
    },
    strokeText() {},
    measureText(text: string) {
      return { width: measureWidth(String(text), ctx.font) }
    },
    createLinearGradient: (...args: number[]) => makeGrad('linear', args),
    createRadialGradient: (...args: number[]) => makeGrad('radial', args),
    createConicGradient: (...args: number[]) => makeGrad('conic', args),
    createPattern: () => ({ __pattern: true })
  }

  const canvas = {
    width,
    height,
    clientWidth: width,
    clientHeight: options?.rectHeight ?? height,
    parentElement: { clientWidth: width, clientHeight: options?.rectHeight ?? height },
    style: styleProxy,
    getBoundingClientRect() {
      return {
        width,
        height: options?.rectHeight ?? height,
        top: 0,
        left: 0,
        right: width,
        bottom: options?.rectHeight ?? height
      }
    },
    setAttribute() {},
    getContext(kind: string) {
      return kind === '2d' ? ctx : null
    }
  } as unknown as HTMLCanvasElement

  return {
    canvas,
    ctx,
    texts,
    roundRects,
    arcs,
    strokeOps,
    fillRectOps,
    gradients,
    clipRects,
    getStyleHeightWriteCount: () => styleHeightWriteCount,
    getStyleHeight: () => styleObj.height
  }
}

function makeLiveData(overrides: Partial<CockpitLiveRenderData> = {}): CockpitLiveRenderData {
  return {
    q5Mode: 'percent',
    q7Mode: 'percent',
    q5LocalText: '420K',
    q7LocalText: '12.4M',
    q5SubText: '2h 14m',
    q7SubText: '3d 11h',
    alertPercent: 85,
    liveCostText: '$14.28',
    todayCostText: '$42.90',
    avgTpsText: '76.2/s',
    peakTpsText: '218.4/s',
    activeTokensText: '4.82M',
    activeAgentsText: '2 RUN',
    cacheHitText: '81%',
    avgLabel: 'AVG',
    peakLabel: 'PEAK',
    liveCostLabel: 'LIVE',
    todayLabel: 'TODAY',
    tokensLabel: 'TOKENS',
    cacheLabel: 'Cache',
    sparkline: [34, 48, 62, 71, 88, 102, 124.8],
    ...overrides
  }
}

function makeQuotaData(overrides: Partial<CockpitQuotaRenderData> = {}): CockpitQuotaRenderData {
  return {
    q5Mode: 'percent',
    q7Mode: 'percent',
    q5LocalText: '420K',
    q7LocalText: '12.4M',
    q5SubText: '2h 14m',
    q7SubText: '2d 14h',
    q5Title: '5h',
    q7Title: '7d',
    alertPercent: 85,
    ...overrides
  }
}

function makeSampleSnapshot(): DashboardSnapshot {
  const now = Date.UTC(2026, 11, 28, 14, 22, 10)
  const mkPeriod = (cost: number, total: number): PeriodSummary => ({
    tokens: {
      input: Math.round(total * 0.25),
      output: Math.round(total * 0.15),
      reasoning: 0,
      cacheRead: Math.round(total * 0.6),
      cacheWrite: 0,
      total,
      costUsd: cost
    },
    tps: { liveTps: 0, avgTps: 76.2, peakTps: 218.4 },
    previousTotalTokens: Math.round(total * 0.8),
    deltaPercent: 25,
    buckets: [],
    byAgent: [],
    byModel: [],
    byProject: [],
    byBot: []
  })
  const mkLocal = (totalTokens: number, costUsd: number): LocalQuotaUsageWindow => ({
    totalTokens,
    inputTokens: Math.round(totalTokens * 0.3),
    outputTokens: Math.round(totalTokens * 0.2),
    reasoningTokens: 0,
    cacheReadTokens: Math.round(totalTokens * 0.5),
    cacheWriteTokens: 0,
    costUsd,
    turnCount: 15,
    sessionCount: 2,
    rateLimitHits: 0
  })

  return {
    generatedAt: now,
    workspace: {
      id: 'ws-1',
      project: 'aurora-demo',
      name: 'main',
      branch: 'demo',
      path: '/demo/aurora'
    },
    pricing: { source: 'online', syncedAt: now - 60_000, modelCount: 120, lastError: null },
    live: {
      tokens: {
        input: 642_000,
        output: 284_000,
        reasoning: 0,
        cacheRead: 3_894_000,
        cacheWrite: 0,
        total: 4_820_000,
        costUsd: 14.28
      },
      tps: { liveTps: 124.8, avgTps: 76.2, peakTps: 218.4 },
      agents: [],
      subagents: []
    },
    sessions: [],
    sessionsAll: [],
    periods: {
      all: { day: mkPeriod(42.9, 14_820_000), week: mkPeriod(181.5, 61_200_000), month: mkPeriod(514.9, 198_400_000) },
      worktree: { day: mkPeriod(14.3, 4_820_000), week: mkPeriod(69.8, 21_700_000), month: mkPeriod(177.2, 66_100_000) }
    },
    quotas: {
      source: 'live',
      syncedAt: now - 30_000,
      refreshing: false,
      lastError: null,
      alertPercent: 85,
      providers: [
        {
          provider: 'claude',
          label: 'Claude',
          status: 'ok',
          error: null,
          accountEmail: 'dev@aurora-demo.test',
          authKind: 'oauth',
          session: { usedPercent: 68, windowMinutes: 300, resetsAt: now + 134 * 60_000, resetDescription: 'in 2h 14m' },
          weekly: { usedPercent: 88, windowMinutes: 10080, resetsAt: now + 83 * 3_600_000, resetDescription: 'in 3d 11h' },
          pools: [],
          resetCredits: null,
          accounts: [],
          updatedAt: now - 30_000,
          officialQuotaAvailable: true,
          local: { window5h: mkLocal(1_440_000, 3.19), window7d: mkLocal(18_600_000, 34.8) }
        }
      ]
    }
  }
}

describe('Issue #70 — 3D Cockpit Gauge Readability Acceptance Suite', () => {
  test('R1: fitFontPx pure step-down helper & zero fillText 4th-argument horizontal squashing across extreme strings', () => {
    const maybeFit = (cockpitMod as Record<string, unknown>).fitFontPx
    assert.equal(typeof maybeFit, 'function', 'cockpit-gauges.ts must export pure fitFontPx(ctx, text, weight, family, idealPx, minPx, maxWidth)')
    const fitFontPx = maybeFit as (
      ctx: CanvasRenderingContext2D,
      text: string,
      weight: number | string,
      family: string,
      idealPx: number,
      minPx: number,
      maxWidth: number
    ) => number

    const probe = createInspectingCanvas(340, 198)
    const family = 'ui-monospace, SFMono-Regular, Menlo, monospace'
    // 4 chars at 20px mono = 4 * 20 * 0.6 = 48px -> fits inside 50px
    assert.equal(fitFontPx(probe.ctx as unknown as CanvasRenderingContext2D, '100%', 700, family, 20, 12, 50), 20)
    // 5 chars at 20px mono = 60px -> must step down in 0.5px increments to 16.5px (5*16.5*0.6=49.5 <= 50)
    const stepped = fitFontPx(probe.ctx as unknown as CanvasRenderingContext2D, '999.9', 700, family, 20, 12, 50)
    assert.equal(stepped, 16.5, `Expected 0.5px step-down to 16.5px, got ${stepped}`)
    assert.ok(probe.ctx.measureText('999.9').width <= 50)

    // Extreme strings on Live narrow (340px) & Quotas dense (132px): ZERO 4th-arg maxWidth in fillText!
    const liveRec = createInspectingCanvas(340, 198)
    const liveCtrl = createCockpitGaugeController({
      canvas: liveRec.canvas,
      mode: 'live',
      theme: 'orca',
      isLight: true,
      prefersReducedMotion: true,
      liveData: makeLiveData({ q5Mode: 'percent', q7Mode: 'local', q7LocalText: '12.4M' })
    })
    liveCtrl.setTargets({ tps: 999.9, q5: 100, q7: 80 })
    liveCtrl.renderNow()
    liveCtrl.dispose()

    for (const draw of liveRec.texts) {
      assert.equal(
        draw.maxWidthArg,
        undefined,
        `fillText("${draw.text}") must NEVER pass 4th maxWidth argument (got ${draw.maxWidthArg})`
      )
    }

    // Also test N/A and 12.4M in Quotas dense
    const quotaRec = createInspectingCanvas(340, 132, { rectHeight: 132 })
    const quotaCtrl = createCockpitGaugeController({
      canvas: quotaRec.canvas,
      mode: 'quota',
      theme: 'orca',
      isLight: false,
      prefersReducedMotion: true,
      quotaData: makeQuotaData({ q5Mode: 'na', q7Mode: 'local', q7LocalText: '12.4M' })
    })
    quotaCtrl.setTargets({ tps: 0, q5: 0, q7: 60 })
    quotaCtrl.renderNow()
    quotaCtrl.dispose()

    for (const draw of quotaRec.texts) {
      assert.equal(
        draw.maxWidthArg,
        undefined,
        `Quotas fillText("${draw.text}") must NEVER pass 4th maxWidth argument`
      )
    }

    // Static check: zero 4-arg ctx.fillText calls in cockpit-gauges.ts
    const src = fs.readFileSync(COCKPIT_PATH, 'utf8')
    const fourArgMatches = [...src.matchAll(/\.fillText\s*\(([^;)]+)\)/g)].filter((m) => {
      // Count top-level commas outside quotes/parens
      const args = m[1]
      let depth = 0
      let commas = 0
      for (const ch of args) {
        if (ch === '(') depth++
        else if (ch === ')') depth--
        else if (ch === ',' && depth === 0) commas++
      }
      return commas >= 3
    })
    assert.equal(fourArgMatches.length, 0, 'cockpit-gauges.ts must have zero 4-arg fillText calls')
  })

  test('R2: Typography uplift & information hierarchy — Live narrow/wide & Quotas normal/dense', () => {
    // 1. Live Narrow (340px)
    const narrowRec = createInspectingCanvas(340, 198)
    const narrowCtrl = createCockpitGaugeController({
      canvas: narrowRec.canvas,
      mode: 'live',
      theme: 'orca',
      isLight: true,
      prefersReducedMotion: true,
      liveData: makeLiveData()
    })
    narrowCtrl.setTargets({ tps: 124.8, q5: 68, q7: 88 })
    narrowCtrl.renderNow()
    narrowCtrl.dispose()

    assert.equal(narrowRec.canvas.height, 198, 'Narrow Live canvas height must be 198px')

    const tpsDraw = narrowRec.texts.find((t) => t.text === '124.8')
    assert.ok(tpsDraw, 'Narrow Live must draw pure TPS readout 124.8')
    assert.ok(tpsDraw.fontPx >= 20, `Narrow Live main TPS fontPx must be >= 20px, got ${tpsDraw.fontPx}px`)

    const unitDraw = narrowRec.texts.find((t) => t.text === 'tok/s')
    assert.ok(unitDraw, 'Narrow Live main OLED line 2 must be strictly "tok/s" (no cost suffix)')
    assert.ok(unitDraw.fontPx >= 10.5, `Narrow Live unit fontPx must be >= 10.5px, got ${unitDraw.fontPx}px`)
    assert.equal(
      narrowRec.texts.some((t) => t.text.includes('tok/s ·')),
      false,
      'Narrow Live main OLED must NOT concatenate "· $X.XX" onto "tok/s"'
    )

    const q5Draw = narrowRec.texts.find((t) => t.text === '68%')
    const q7Draw = narrowRec.texts.find((t) => t.text === '88%')
    assert.ok(q5Draw && q5Draw.fontPx >= 15.5, `Narrow Live 5h sub-dial fontPx must be >= 15.5px, got ${q5Draw?.fontPx}`)
    assert.ok(q7Draw && q7Draw.fontPx >= 15.5, `Narrow Live 7d sub-dial fontPx must be >= 15.5px, got ${q7Draw?.fontPx}`)

    // Sub-dial countdowns moved to bottom engraved faceplate slot (y > 165, fontPx >= 10.5)
    const sub5Countdown = narrowRec.texts.find((t) => t.text === '2h 14m')
    const sub7Countdown = narrowRec.texts.find((t) => t.text === '3d 11h')
    assert.ok(sub5Countdown, 'Narrow Live must render 5h countdown below sub-dial')
    assert.ok(sub7Countdown, 'Narrow Live must render 7d countdown below sub-dial')
    assert.ok(sub5Countdown.fontPx >= 10.5, `Sub-dial bottom label must be >= 10.5px, got ${sub5Countdown.fontPx}`)
    assert.ok(sub5Countdown.y > q5Draw.y + 24, `Sub-dial countdown (y=${sub5Countdown.y}) must sit below the sub-dial bezel, outside OLED (y=${q5Draw.y})`)

    // Narrow Live cost ($14.28) relocated to .tp-cockpit-narrow-telemetry in HTML
    const liveHtml = renderDashboardShellHtml({
      snap: makeSampleSnapshot(),
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'orca'
    })
    const narrowTelMatch = liveHtml.match(/<div class="tp-cockpit-narrow-telemetry">([\s\S]*?)<\/div>/)
    assert.ok(narrowTelMatch, 'Live HTML must render .tp-cockpit-narrow-telemetry')
    assert.ok(
      narrowTelMatch[1].includes('$14.28'),
      `Relocated live cost $14.28 must appear in .tp-cockpit-narrow-telemetry, got: ${narrowTelMatch[1]}`
    )

    // 2. Live Wide (640px)
    const wideRec = createInspectingCanvas(640, 216)
    const wideCtrl = createCockpitGaugeController({
      canvas: wideRec.canvas,
      mode: 'live',
      theme: 'orca',
      isLight: true,
      prefersReducedMotion: true,
      liveData: makeLiveData()
    })
    wideCtrl.setTargets({ tps: 124.8, q5: 68, q7: 88 })
    wideCtrl.renderNow()
    wideCtrl.dispose()

    const wideTps = wideRec.texts.find((t) => t.text === '124.8')
    const wideQ5 = wideRec.texts.find((t) => t.text === '68%')
    assert.ok(wideTps && wideTps.fontPx >= 23.5, `Wide Live main TPS fontPx must be >= 23.5px, got ${wideTps?.fontPx}`)
    assert.ok(wideQ5 && wideQ5.fontPx >= 18, `Wide Live sub-dial fontPx must be >= 18px, got ${wideQ5?.fontPx}`)
    const wingRects = wideRec.roundRects.filter((rr) => rr.h === 118)
    assert.equal(wingRects.length >= 2, true, 'Wide Live (640px) must draw left & right telemetry wings')
    for (const wRect of wingRects) {
      assert.ok(wRect.w >= 95, `Wide Live wing width must be >= 95px, got ${wRect.w}px`)
    }

    // 3. Quotas Normal (154px) & Dense (132px) — ZERO topSub duplication inside dials!
    const qNormRec = createInspectingCanvas(340, 154, { rectHeight: 154 })
    const qNormCtrl = createCockpitGaugeController({
      canvas: qNormRec.canvas,
      mode: 'quota',
      theme: 'orca',
      isLight: true,
      prefersReducedMotion: true,
      quotaData: makeQuotaData()
    })
    qNormCtrl.setTargets({ tps: 0, q5: 68, q7: 88 })
    qNormCtrl.renderNow()
    qNormCtrl.dispose()

    const qNorm5 = qNormRec.texts.find((t) => t.text === '68%')
    assert.ok(qNorm5 && qNorm5.fontPx >= 17.5, `Quotas normal fontPx must be >= 17.5px, got ${qNorm5?.fontPx}`)
    assert.equal(
      qNormRec.texts.some((t) => t.text === '2h 14m' || t.text === '2d 14h'),
      false,
      'Quotas twin-barrels must NOT render duplicate countdown topSub inside the dial'
    )

    const qDenseRec = createInspectingCanvas(340, 132, { rectHeight: 132 })
    const qDenseCtrl = createCockpitGaugeController({
      canvas: qDenseRec.canvas,
      mode: 'quota',
      theme: 'orca',
      isLight: false,
      prefersReducedMotion: true,
      quotaData: makeQuotaData()
    })
    qDenseCtrl.setTargets({ tps: 0, q5: 68, q7: 88 })
    qDenseCtrl.renderNow()
    qDenseCtrl.dispose()

    const qDense5 = qDenseRec.texts.find((t) => t.text === '68%')
    assert.ok(qDense5 && qDense5.fontPx >= 15.5, `Quotas dense fontPx must be >= 15.5px, got ${qDense5?.fontPx}`)
    assert.equal(qDenseRec.canvas.height, 132, 'Quotas .is-dense must size backing store from getBoundingClientRect().height (132px)')
    assert.equal(
      qDenseRec.getStyleHeightWriteCount(),
      0,
      'Quotas controller must NOT overwrite inline canvas.style.height (breaks CSS .is-dense!)'
    )
  })

  test('R3: Slimmer bezel/barrel geometry, frame area ratio (<=23%/22%/8%), OLED corner <=0.96*dialR, hub clearance >=1.8px', () => {
    // 1. Live Narrow 340px (3D theme)
    const rec = createInspectingCanvas(340, 198)
    const ctrl = createCockpitGaugeController({
      canvas: rec.canvas,
      mode: 'live',
      theme: 'orca',
      isLight: false,
      prefersReducedMotion: true,
      liveData: makeLiveData()
    })
    ctrl.setTargets({ tps: 124.8, q5: 68, q7: 88 })
    ctrl.renderNow()
    ctrl.dispose()

    // Find main gauge (cx = 170) outer bezel arc (r = 66) and dial face clip arc
    const mainBezelArc = rec.arcs.find((a) => Math.abs(a.x - 170) < 1 && Math.abs(a.r - 66) < 0.5)
    assert.ok(mainBezelArc, 'Narrow Live (340px) mainR must be 66')
    const mainDialArcs = rec.arcs.filter(
      (a) => Math.abs(a.x - 170) < 1 && Math.abs(a.y - mainBezelArc.y) < 1 && a.r > 54 && a.r < 62
    )
    assert.ok(mainDialArcs.length > 0, 'Main dial clip arc must reflect slimmer bezel+barrel (dialR ~58.08)')
    const mainDialR = mainDialArcs[0].r
    const mainFrameAreaRatio = 1 - Math.pow(mainDialR / 66, 2)
    assert.ok(
      mainFrameAreaRatio <= 0.23,
      `3D main gauge frame area ratio must be <= 23%, got ${(mainFrameAreaRatio * 100).toFixed(2)}% (dialR=${mainDialR.toFixed(2)})`
    )

    // Sub-dial (cx = 170 - 104 = 66, r = 46; 3D narrow subOff = mainR + subR - 8)
    const subBezelArc = rec.arcs.find((a) => Math.abs(a.x - 66) < 1 && Math.abs(a.r - 46) < 0.5)
    assert.ok(subBezelArc, 'Narrow Live (340px) subR must be 46 at subOff = 104 (cx = 66)')
    const subDialArcs = rec.arcs.filter(
      (a) => Math.abs(a.x - 66) < 1 && Math.abs(a.y - subBezelArc.y) < 1 && a.r > 38 && a.r < 43
    )
    assert.ok(subDialArcs.length > 0, 'Sub dial clip arc must reflect slimmer bezel+barrel (dialR ~40.85)')
    const subDialR = subDialArcs[0].r
    const subFrameAreaRatio = 1 - Math.pow(subDialR / 46, 2)
    assert.ok(
      subFrameAreaRatio <= 0.22,
      `3D sub gauge frame area ratio must be <= 22%, got ${(subFrameAreaRatio * 100).toFixed(2)}%`
    )

    // Center hub radius & OLED corner / hub clearance checks
    const mainHubArc = rec.arcs.find(
      (a) => Math.abs(a.x - 170) < 0.5 && Math.abs(a.y - mainBezelArc.y) < 0.5 && a.r >= 7.0 && a.r <= 8.0
    )
    assert.ok(mainHubArc && Math.abs(mainHubArc.r - 7.5) < 0.1, `Narrow main hubR must be 7.5px, found ${mainHubArc?.r}`)

    const subHubArc = rec.arcs.find(
      (a) => Math.abs(a.x - 66) < 0.5 && Math.abs(a.y - subBezelArc.y) < 0.5 && a.r >= 4.5 && a.r <= 5.5
    )
    assert.ok(subHubArc && Math.abs(subHubArc.r - 5.0) < 0.1, `Sub hubR must be 5.0px, found ${subHubArc?.r}`)

    // Main OLED rect centered at x=170
    const mainOled = rec.roundRects.find((rr) => Math.abs(rr.x + rr.w / 2 - 170) < 1 && rr.w > 60)
    assert.ok(mainOled, 'Main OLED rounded rect must be rendered')
    const mainHubGap = mainOled.y - (mainBezelArc.y + 7.5)
    assert.ok(mainHubGap >= 1.8, `Main hub-to-OLED gap must be >= 1.8px, got ${mainHubGap.toFixed(2)}px`)
    const mainCornerDist = Math.hypot(mainOled.w / 2, mainOled.y + mainOled.h - mainBezelArc.y)
    assert.ok(
      mainCornerDist <= 0.96 * mainDialR,
      `Main OLED corner distance (${mainCornerDist.toFixed(2)}) must be <= 0.96 * dialR (${(0.96 * mainDialR).toFixed(2)})`
    )

    // Sub OLED rect centered at x=66
    const subOled = rec.roundRects.find((rr) => Math.abs(rr.x + rr.w / 2 - 66) < 1 && rr.w > 40 && rr.h > 15)
    assert.ok(subOled, 'Sub OLED rounded rect must be rendered')
    const subHubGap = subOled.y - (subBezelArc.y + 5.0)
    assert.ok(subHubGap >= 2.8, `Sub hub-to-OLED gap must be >= 2.8px (counterweight tail clearance), got ${subHubGap.toFixed(2)}px`)
    const subCornerDist = Math.hypot(subOled.w / 2, subOled.y + subOled.h - subBezelArc.y)
    assert.ok(
      subCornerDist <= 0.96 * subDialR,
      `Sub OLED corner distance (${subCornerDist.toFixed(2)}) must be <= 0.96 * dialR (${(0.96 * subDialR).toFixed(2)})`
    )

    // 2. Terminal & AAA thin frame (wide main r=76 -> terminal outerBezelW=3 <=8% area, aaa outerBezelW=3.5, barrelDepthW=0)
    for (const [theme, expectedBezel] of [
      ['terminal', 3],
      ['aaa', 3.5]
    ] as const) {
      const tRec = createInspectingCanvas(640, 216)
      const tCtrl = createCockpitGaugeController({
        canvas: tRec.canvas,
        mode: 'live',
        theme,
        isLight: false,
        prefersReducedMotion: true,
        liveData: makeLiveData()
      })
      tCtrl.setTargets({ tps: 124.8, q5: 68, q7: 88 })
      tCtrl.renderNow()
      tCtrl.dispose()

      const tDialArc = tRec.arcs.find(
        (a) => Math.abs(a.x - 320) < 1 && Math.abs(a.r - (76 - expectedBezel)) < 0.25
      )
      assert.ok(
        tDialArc,
        `${theme} wide main (r=76) must use outerBezelW=${expectedBezel}, barrelDepthW=0 (expected dialR=${76 - expectedBezel})`
      )
      if (theme === 'terminal') {
        const areaRatio = 1 - Math.pow(tDialArc.r / 76, 2)
        assert.ok(areaRatio <= 0.08, `terminal frame area ratio must be <= 8%, got ${(areaRatio * 100).toFixed(2)}%`)
      }
    }
  })

  test('R7: Flat-ring themes (terminal & aaa) keep >= 3px separation and render telemetry wings continuously from 530px+', () => {
    const cases: Array<{ w: number; h: number }> = [
      { w: 316, h: 198 },
      { w: 340, h: 198 },
      { w: 530, h: 216 },
      { w: 540, h: 216 },
      { w: 610, h: 216 }
    ]

    for (const theme of ['terminal', 'aaa'] as const) {
      for (const { w, h } of cases) {
        const rec = createInspectingCanvas(w, h)
        const ctrl = createCockpitGaugeController({
          canvas: rec.canvas,
          mode: 'live',
          theme,
          isLight: false,
          prefersReducedMotion: true,
          liveData: makeLiveData()
        })
        ctrl.setTargets({ tps: 124.8, q5: 68, q7: 88 })
        ctrl.renderNow()
        ctrl.dispose()

        const cx = w / 2
        // Outer rings are the largest arc drawn at main cx and at left sub cx (< cx)
        const mainOuter = rec.arcs
          .filter((a) => Math.abs(a.x - cx) < 0.5)
          .reduce((best, cur) => (cur.r > best.r ? cur : best))
        const leftSubOuter = rec.arcs
          .filter((a) => a.x < cx - 30)
          .reduce((best, cur) => (cur.r > best.r ? cur : best))
        const subOff = cx - leftSubOuter.x
        const gap = subOff - mainOuter.r - leftSubOuter.r
        assert.ok(
          gap >= 3,
          `${theme} @ ${w}px must keep >= 3px gap between main & sub rings (subOff=${subOff}, mainR=${mainOuter.r}, subR=${leftSubOuter.r}, gap=${gap})`
        )
        assert.ok(
          leftSubOuter.x - leftSubOuter.r >= 10,
          `${theme} @ ${w}px left sub-dial must keep >= 10px canvas edge margin (got ${leftSubOuter.x - leftSubOuter.r}px)`
        )
        if (w >= 530) {
          const wingRects = rec.roundRects.filter((rr) => rr.h === 118)
          assert.ok(
            wingRects.length >= 2,
            `${theme} @ ${w}px must draw both TELEMETRY & SESSION wings once @container (min-width: 560px) hides narrow telemetry (found ${wingRects.length})`
          )
        }
      }
    }
  })

  test('R4: Dial matte reduction, sapphire reflection strictly in upper arc (y < cy - 0.15*dialR, softAlpha <= 0.055), progress arc & light needle outline', () => {
    const rec = createInspectingCanvas(640, 216)
    const ctrl = createCockpitGaugeController({
      canvas: rec.canvas,
      mode: 'live',
      theme: 'orca',
      isLight: true,
      prefersReducedMotion: true,
      liveData: makeLiveData()
    })
    ctrl.setTargets({ tps: 124.8, q5: 68, q7: 88 })
    ctrl.renderNow()
    ctrl.dispose()

    // Upper-arc clip rect for sapphire reflection (h <= 0.85 * dialR, bottom <= cy - 0.15 * dialR)
    assert.ok(
      rec.clipRects.length >= 3,
      'Sapphire reflection must clip to upper crescent region (y < cy - 0.15 * dialR) for all 3 gauges'
    )

    // Progress arc thickness: 5.6px main, 4.6px sub
    const hasMainArc56 = rec.strokeOps.some((s) => Math.abs(s.lineWidth - 5.6) < 0.05)
    const hasSubArc46 = rec.strokeOps.some((s) => Math.abs(s.lineWidth - 4.6) < 0.05)
    assert.ok(hasMainArc56, 'Main progress arc / track must use lineWidth 5.6px')
    assert.ok(hasSubArc46, 'Sub progress arc / track must use lineWidth 4.6px')

    // Light-mode sub-dial needle 0.7px dark outline
    const hasLightNeedleOutline = rec.strokeOps.some(
      (s) => Math.abs(s.lineWidth - 0.7) < 0.05 && String(s.strokeStyle).includes('rgba(15, 23, 42')
    )
    assert.ok(hasLightNeedleOutline, 'Light-mode sub-dial needle must draw a 0.7px dark outline')

    // Static check on sapphire softAlpha cap <= 0.055 & matte alpha 0.22/0.16
    const src = fs.readFileSync(COCKPIT_PATH, 'utf8')
    assert.match(src, /Math\.min\(\s*0\.055/, 'Sapphire reflection softAlpha must be capped at <= 0.055')
    assert.match(src, /pal\.isLight\s*\?\s*0\.16\s*:\s*0\.22/, 'Dial interior matte texture alpha must be 0.16 (light) / 0.22 (dark)')
  })

  test('R5: 6-theme contrast calibration (orca-light/glass-light warn & crit >= 5.5:1, ok >= 5.0:1, fg >= 14:1, L > 0.78; AAA >= 7.0:1)', () => {
    for (const cfg of [
      { label: 'orca-light', theme: 'orca' as const, isLight: true, expectedTop: '#f1f5f9', expectedBot: '#ffffff' },
      { label: 'glass-light', theme: 'glass-light' as const, isLight: true, expectedTop: '#eef4fb', expectedBot: '#ffffff' }
    ]) {
      const pal = resolveCockpitThemePalette(cfg.theme, cfg.isLight)
      assert.equal(pal.oledTop.toLowerCase(), cfg.expectedTop)
      assert.equal(pal.oledBot.toLowerCase(), cfg.expectedBot)
      assert.equal(pal.ok.toLowerCase(), '#046c4e')
      assert.equal(pal.warn.toLowerCase(), '#9a3412')
      assert.equal(pal.crit.toLowerCase(), '#991b1b')
      assert.equal(pal.fg.toLowerCase(), '#0f172a')
      if (cfg.label === 'glass-light') {
        assert.equal(pal.accent.toLowerCase(), '#025c8f')
      }

      const lcdTop = toRgb(pal.oledTop)
      const lcdBot = toRgb(pal.oledBot)
      const avgL = (relLum(lcdTop) + relLum(lcdBot)) / 2
      assert.ok(avgL > 0.78, `${cfg.label} average LCD luminance must be > 0.78, got ${avgL.toFixed(3)}`)

      for (const bg of [lcdTop, lcdBot]) {
        assert.ok(contrastRatio(toRgb(pal.warn), bg) >= 5.5, `${cfg.label} warn contrast must be >= 5.5:1`)
        assert.ok(contrastRatio(toRgb(pal.crit), bg) >= 5.5, `${cfg.label} crit contrast must be >= 5.5:1`)
        assert.ok(contrastRatio(toRgb(pal.ok), bg) >= 5.0, `${cfg.label} ok contrast must be >= 5.0:1`)
        assert.ok(contrastRatio(toRgb(pal.fg), bg) >= 14.0, `${cfg.label} fg contrast must be >= 14:1`)
      }
    }

    // AAA palette >= 7.0:1 across all roles + pure black + N/A tag
    const aaa = resolveCockpitThemePalette('aaa', false)
    assert.equal(aaa.bg.toLowerCase(), '#000000')
    assert.equal(aaa.oledBorder.toLowerCase(), '#ffffff')
    const black = toRgb('#000000')
    for (const [role, color] of [
      ['fg', aaa.fg],
      ['ok', aaa.ok],
      ['warn', aaa.warn],
      ['crit', aaa.crit],
      ['accent', aaa.accent],
      ['muted', aaa.muted]
    ] as const) {
      const cr = contrastRatio(toRgb(color), black)
      assert.ok(cr >= 7.0, `AAA ${role} contrast must be >= 7.0:1, got ${cr.toFixed(2)}:1`)
    }
    assert.equal(formatCockpitAaaStatusTag('na', 'ok'), 'N/A')
    assert.equal(formatCockpitAaaStatusTag('local', 'ok'), 'LOCAL')
  })

  test('R6: CSS telemetry strip 11.5px, narrow canvas 198px, Quotas 0.27w/0.73w centers, Entity Delta +0 & 0-rAF idle', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    assert.match(css, /\.tp-cockpit-canvas\s*\{[^}]*height:\s*198px/, 'Narrow .tp-cockpit-canvas CSS height must be 198px')
    assert.match(
      css,
      /\.tp-quota-telemetry-strip\s+\.tp-quota-reset-meta\s*\{[^}]*font-size:\s*11\.5px/,
      '.tp-quota-telemetry-strip .tp-quota-reset-meta must be 11.5px'
    )
    assert.match(
      css,
      /html\[data-tp-theme="aaa"\]\s+\.tp-quota-cards-grid\.is-dense\s+\.tp-quota-3d-canvas\s*\{[^}]*height:\s*154px/,
      'AAA .is-dense quota canvas must stay locked at 154px'
    )

    // Quotas twin-barrel alignment: 0.27w / 0.73w
    const qRec = createInspectingCanvas(340, 154, { rectHeight: 154 })
    const qCtrl = createCockpitGaugeController({
      canvas: qRec.canvas,
      mode: 'quota',
      theme: 'orca',
      isLight: false,
      prefersReducedMotion: true,
      quotaData: makeQuotaData()
    })
    qCtrl.setTargets({ tps: 0, q5: 50, q7: 80 })
    qCtrl.renderNow()
    assert.equal(qCtrl.isAnimating(), false, 'Settled/reduced-motion controller must hold 0-rAF idle')
    qCtrl.dispose()

    const expectedR = Math.min(58, Math.floor(Math.min(340 * 0.215, (154 - 28) * 0.44)))
    const leftArc = qRec.arcs.find((a) => Math.abs(a.x - Math.round(340 * 0.27)) <= 1 && Math.abs(a.r - expectedR) < 0.5)
    const rightArc = qRec.arcs.find((a) => Math.abs(a.x - Math.round(340 * 0.73)) <= 1 && Math.abs(a.r - expectedR) < 0.5)
    assert.ok(leftArc, `Quotas left barrel must align at 0.27w (${Math.round(340 * 0.27)}) with r=${expectedR}`)
    assert.ok(rightArc, `Quotas right barrel must align at 0.73w (${Math.round(340 * 0.73)}) with r=${expectedR}`)

    // Entity Delta = +0: exact 9 settings & 6 capabilities in orca-plugin.json
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      contributes: { settings: Array<{ key: string }> }
      capabilities: Array<{ kind: string }>
    }
    assert.equal(manifest.contributes.settings.length, 9, 'Entity Delta = +0: must keep exactly 9 settings')
    assert.equal(manifest.capabilities.length, 6, 'Entity Delta = +0: must keep exactly 6 capabilities')
  })
})
