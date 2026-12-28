import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { initBrowserPanel, renderDashboardShellHtml } from './panel/app'
import { getMessages, type SupportedLocale } from './panel/i18n'
import {
  buildActiveRaceSquads,
  computeRaceTrackLayout,
  type FinishingRacerEntry,
  renderSessionRaceTrackHtml
} from './panel/race'
import type { DashboardSnapshot, LiveAgentCard, PeriodSummary } from './protocol'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RACE_CAR_3D_PATH = path.join(__dirname, 'panel', 'race-car-3d.ts')
const STYLES_CSS_PATH = path.join(__dirname, 'panel', 'styles.css')
const INDEX_HTML_PATH = path.join(__dirname, 'panel', 'index.html')
const I18N_TS_PATH = path.join(__dirname, 'panel', 'i18n.ts')
const APP_TS_PATH = path.join(__dirname, 'panel', 'app.ts')
const RACE_TS_PATH = path.join(__dirname, 'panel', 'race.ts')
const MANIFEST_PATH = path.join(__dirname, '..', 'orca-plugin.json')

// =============================================================================
// Locked Public Contract for `src/panel/race-car-3d.ts`
// =============================================================================

type RaceCar3DTheme =
  | 'orca-dark'
  | 'orca-light'
  | 'glass-dark'
  | 'glass-light'
  | 'terminal'
  | 'aaa'

type RaceCar3DState = 'working' | 'thinking' | 'waiting' | 'blocked'

interface RaceCar3DDimensions {
  readonly width: number
  readonly height: number
}

interface RaceCar3DThemePalette {
  readonly theme: RaceCar3DTheme
  readonly isLight: boolean
  readonly enableCarbonWeave: boolean
  readonly enableShadows: boolean
  readonly enableClearcoat: boolean
  readonly trackAsphaltBg: string
  readonly trackAsphaltStops: readonly [string, string, string]
  readonly kerbPrimary: string
  readonly kerbSecondary: string
  readonly wireframeStroke: string | null
  readonly wireframeBlockedStroke: string | null
  readonly suspensionAccent: string
  readonly haloAccent: string
  readonly contourStroke: string
  readonly disableAnimations: boolean
}

interface RaceCar3DPaintOptions {
  theme: RaceCar3DTheme | string
  color: string
  state: RaceCar3DState | string
  isWingman?: boolean
  isBraking?: boolean
  dpr?: number
}

interface TrackAsphalt3DPaintOptions {
  theme: RaceCar3DTheme | string
  width: number
  height: number
  laneCount?: number
  dpr?: number
}

interface RaceCar3DCacheKeyInput {
  theme: RaceCar3DTheme | string
  color: string
  state: RaceCar3DState | string
  isWingman?: boolean
  isBraking?: boolean
  dpr?: number
  width?: number
  height?: number
}

interface RaceCar3DSurface {
  width: number
  height: number
  style?: { width?: string; height?: string }
  getContext(type: '2d'): unknown
}

interface RaceCar3DSpriteCache {
  readonly maxEntries: number
  readonly size: number
  getOrPaint(
    options: RaceCar3DPaintOptions,
    createSurface?: (width: number, height: number) => RaceCar3DSurface
  ): { key: string; surface: RaceCar3DSurface; hit: boolean }
  has(key: string): boolean
  clear(): void
}

interface RaceCar3DModuleContract {
  readonly RACE_CAR_3D_DIMENSIONS: {
    readonly main: RaceCar3DDimensions
    readonly wingman: RaceCar3DDimensions
  }
  readonly RACE_CAR_3D_THEMES: readonly RaceCar3DTheme[]
  readonly DEFAULT_CAR_3D_CACHE_MAX_ENTRIES: number
  resolveRaceCar3DDimensions(isWingman: boolean): RaceCar3DDimensions
  clampRaceCar3DDpr(dpr: number | undefined | null): number
  resolveRaceCar3DThemePalette(theme: string | undefined | null): RaceCar3DThemePalette
  resolveAaaStateBadge(state: RaceCar3DState | string): 'RUN' | 'THK' | 'BLK' | 'IDL'
  buildRaceCar3DCacheKey(input: RaceCar3DCacheKeyInput): string
  paintRaceCar3D(
    canvas: RaceCar3DSurface,
    options: RaceCar3DPaintOptions
  ): { width: number; height: number; dpr: number; cacheKey: string }
  paintTrackAsphalt3D(
    canvas: RaceCar3DSurface,
    options: TrackAsphalt3DPaintOptions
  ): { width: number; height: number; dpr: number }
  createRaceCar3DSpriteCache(maxEntries?: number): RaceCar3DSpriteCache
  hydrateRaceTrack3DCanvases(
    root: unknown,
    options: { theme: RaceCar3DTheme | string; dpr?: number; cache?: RaceCar3DSpriteCache }
  ): { paintedCars: number; cacheHits: number; paintedAsphalt: boolean }
}

async function loadRaceCar3DModule(): Promise<RaceCar3DModuleContract> {
  if (!fs.existsSync(RACE_CAR_3D_PATH)) {
    assert.fail(
      'Missing required module src/panel/race-car-3d.ts (expected 3/4 realistic 3D F1 car renderer, 6-theme palette resolver, and bounded offscreen sprite cache)'
    )
  }
  const moduleSpecifier = './panel/race-car-3d'
  const mod = (await import(moduleSpecifier)) as Partial<RaceCar3DModuleContract>
  assert.ok(mod.RACE_CAR_3D_DIMENSIONS, 'race-car-3d.ts must export RACE_CAR_3D_DIMENSIONS')
  assert.ok(Array.isArray(mod.RACE_CAR_3D_THEMES), 'race-car-3d.ts must export RACE_CAR_3D_THEMES')
  assert.equal(typeof mod.DEFAULT_CAR_3D_CACHE_MAX_ENTRIES, 'number', 'race-car-3d.ts must export DEFAULT_CAR_3D_CACHE_MAX_ENTRIES')
  assert.equal(typeof mod.resolveRaceCar3DDimensions, 'function', 'race-car-3d.ts must export resolveRaceCar3DDimensions')
  assert.equal(typeof mod.clampRaceCar3DDpr, 'function', 'race-car-3d.ts must export clampRaceCar3DDpr')
  assert.equal(typeof mod.resolveRaceCar3DThemePalette, 'function', 'race-car-3d.ts must export resolveRaceCar3DThemePalette')
  assert.equal(typeof mod.resolveAaaStateBadge, 'function', 'race-car-3d.ts must export resolveAaaStateBadge')
  assert.equal(typeof mod.buildRaceCar3DCacheKey, 'function', 'race-car-3d.ts must export buildRaceCar3DCacheKey')
  assert.equal(typeof mod.paintRaceCar3D, 'function', 'race-car-3d.ts must export paintRaceCar3D')
  assert.equal(typeof mod.paintTrackAsphalt3D, 'function', 'race-car-3d.ts must export paintTrackAsphalt3D')
  assert.equal(typeof mod.createRaceCar3DSpriteCache, 'function', 'race-car-3d.ts must export createRaceCar3DSpriteCache')
  assert.equal(typeof mod.hydrateRaceTrack3DCanvases, 'function', 'race-car-3d.ts must export hydrateRaceTrack3DCanvases')
  return mod as RaceCar3DModuleContract
}

// =============================================================================
// Mock 2D Canvas, Color Contrast & Fixture Helpers
// =============================================================================

interface MockGradient {
  readonly kind: 'linear' | 'radial'
  readonly stops: Array<{ offset: number; color: string }>
  addColorStop(offset: number, color: string): void
}

interface RecordedDrawOp {
  readonly op: string
  readonly fillStyle: unknown
  readonly strokeStyle: unknown
  readonly shadowBlur: number
  readonly shadowColor: string
  readonly lineWidth: number
}

interface MockCanvas2D {
  width: number
  height: number
  style: { width?: string; height?: string }
  attrs: Record<string, string>
  dataset: Record<string, string>
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number }
  getContext(type: '2d'): unknown
  readonly recorder: {
    ops: RecordedDrawOp[]
    gradients: MockGradient[]
    patternsCreated: number
    ellipses: number
    arcs: number
    curves: number
    fillRects: number
    strokeRects: number
    drawImages: number
    maxShadowBlur: number
    hasNaN: boolean
    usedFillColors: string[]
    usedStrokeColors: string[]
    drawCallCount: number
  }
}

function createMockCanvas2D(initialWidth = 0, initialHeight = 0, attrs: Record<string, string> = {}): MockCanvas2D {
  const recorder = {
    ops: [] as RecordedDrawOp[],
    gradients: [] as MockGradient[],
    patternsCreated: 0,
    ellipses: 0,
    arcs: 0,
    curves: 0,
    fillRects: 0,
    strokeRects: 0,
    drawImages: 0,
    maxShadowBlur: 0,
    hasNaN: false,
    usedFillColors: [] as string[],
    usedStrokeColors: [] as string[],
    drawCallCount: 0
  }

  const checkNums = (...nums: number[]): void => {
    for (const n of nums) {
      if (typeof n !== 'number' || !Number.isFinite(n)) {
        recorder.hasNaN = true
      }
    }
  }

  const stateStack: Array<{
    fillStyle: unknown
    strokeStyle: unknown
    shadowBlur: number
    shadowColor: string
    shadowOffsetX: number
    shadowOffsetY: number
    lineWidth: number
    globalAlpha: number
    lineCap: string
    lineJoin: string
  }> = []

  const current = {
    fillStyle: '#000000' as unknown,
    strokeStyle: '#000000' as unknown,
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    lineWidth: 1,
    globalAlpha: 1,
    lineCap: 'butt',
    lineJoin: 'miter'
  }

  const collectStyleColors = (style: unknown, bucket: string[]): void => {
    if (typeof style === 'string') {
      bucket.push(style)
    } else if (style && typeof style === 'object' && Array.isArray((style as MockGradient).stops)) {
      for (const stop of (style as MockGradient).stops) {
        bucket.push(stop.color)
      }
    }
  }

  const recordDraw = (op: string, isFill: boolean, isStroke: boolean): void => {
    recorder.drawCallCount++
    if (Number.isFinite(current.shadowBlur) && current.shadowBlur > recorder.maxShadowBlur) {
      recorder.maxShadowBlur = current.shadowBlur
    }
    if (isFill) collectStyleColors(current.fillStyle, recorder.usedFillColors)
    if (isStroke) collectStyleColors(current.strokeStyle, recorder.usedStrokeColors)
    recorder.ops.push({
      op,
      fillStyle: current.fillStyle,
      strokeStyle: current.strokeStyle,
      shadowBlur: current.shadowBlur,
      shadowColor: current.shadowColor,
      lineWidth: current.lineWidth
    })
  }

  const ctx = {
    get fillStyle() { return current.fillStyle },
    set fillStyle(v: unknown) { current.fillStyle = v },
    get strokeStyle() { return current.strokeStyle },
    set strokeStyle(v: unknown) { current.strokeStyle = v },
    get shadowBlur() { return current.shadowBlur },
    set shadowBlur(v: number) { checkNums(v); current.shadowBlur = v },
    get shadowColor() { return current.shadowColor },
    set shadowColor(v: string) { current.shadowColor = v },
    get shadowOffsetX() { return current.shadowOffsetX },
    set shadowOffsetX(v: number) { checkNums(v); current.shadowOffsetX = v },
    get shadowOffsetY() { return current.shadowOffsetY },
    set shadowOffsetY(v: number) { checkNums(v); current.shadowOffsetY = v },
    get lineWidth() { return current.lineWidth },
    set lineWidth(v: number) { checkNums(v); current.lineWidth = v },
    get globalAlpha() { return current.globalAlpha },
    set globalAlpha(v: number) { checkNums(v); current.globalAlpha = v },
    get lineCap() { return current.lineCap },
    set lineCap(v: string) { current.lineCap = v },
    get lineJoin() { return current.lineJoin },
    set lineJoin(v: string) { current.lineJoin = v },
    save() {
      stateStack.push({ ...current })
    },
    restore() {
      const prev = stateStack.pop()
      if (prev) Object.assign(current, prev)
    },
    scale(x: number, y: number) { checkNums(x, y) },
    translate(x: number, y: number) { checkNums(x, y) },
    rotate(a: number) { checkNums(a) },
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) { checkNums(a, b, c, d, e, f) },
    clearRect(x: number, y: number, w: number, h: number) { checkNums(x, y, w, h) },
    beginPath() {},
    closePath() {},
    clip() {},
    moveTo(x: number, y: number) { checkNums(x, y) },
    lineTo(x: number, y: number) { checkNums(x, y) },
    quadraticCurveTo(cpx: number, cpy: number, x: number, y: number) {
      checkNums(cpx, cpy, x, y)
      recorder.curves++
    },
    bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number) {
      checkNums(cp1x, cp1y, cp2x, cp2y, x, y)
      recorder.curves++
    },
    ellipse(x: number, y: number, rx: number, ry: number, rot: number, sa: number, ea: number) {
      checkNums(x, y, rx, ry, rot, sa, ea)
      recorder.ellipses++
    },
    arc(x: number, y: number, r: number, sa: number, ea: number) {
      checkNums(x, y, r, sa, ea)
      recorder.arcs++
    },
    rect(x: number, y: number, w: number, h: number) { checkNums(x, y, w, h) },
    roundRect(x: number, y: number, w: number, h: number, r?: number | number[]) {
      checkNums(x, y, w, h)
      if (typeof r === 'number') checkNums(r)
    },
    fill() { recordDraw('fill', true, false) },
    stroke() { recordDraw('stroke', false, true) },
    fillRect(x: number, y: number, w: number, h: number) {
      checkNums(x, y, w, h)
      recorder.fillRects++
      recordDraw('fillRect', true, false)
    },
    strokeRect(x: number, y: number, w: number, h: number) {
      checkNums(x, y, w, h)
      recorder.strokeRects++
      recordDraw('strokeRect', false, true)
    },
    drawImage(_img: unknown, ...args: number[]) {
      checkNums(...args)
      recorder.drawImages++
    },
    createLinearGradient(x0: number, y0: number, x1: number, y1: number): MockGradient {
      checkNums(x0, y0, x1, y1)
      const grad: MockGradient = {
        kind: 'linear',
        stops: [],
        addColorStop(offset: number, color: string) {
          checkNums(offset)
          grad.stops.push({ offset, color })
        }
      }
      recorder.gradients.push(grad)
      return grad
    },
    createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): MockGradient {
      checkNums(x0, y0, r0, x1, y1, r1)
      const grad: MockGradient = {
        kind: 'radial',
        stops: [],
        addColorStop(offset: number, color: string) {
          checkNums(offset)
          grad.stops.push({ offset, color })
        }
      }
      recorder.gradients.push(grad)
      return grad
    },
    createPattern(_img: unknown, _rep: string) {
      recorder.patternsCreated++
      return { kind: 'pattern' }
    }
  }

  const dataset: Record<string, string> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase())
      dataset[camel] = v
    }
  }

  const canvas: MockCanvas2D = {
    width: initialWidth,
    height: initialHeight,
    style: {},
    attrs: { ...attrs },
    dataset,
    getAttribute(name: string) {
      return name in canvas.attrs ? canvas.attrs[name] : null
    },
    setAttribute(name: string, value: string) {
      canvas.attrs[name] = value
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase())
        canvas.dataset[camel] = value
      }
    },
    getBoundingClientRect() {
      const w = canvas.width || 360
      const h = canvas.height || 120
      return { left: 0, top: 0, right: w, bottom: h, width: w, height: h }
    },
    getContext(type: '2d') {
      return type === '2d' ? ctx : null
    },
    recorder
  }
  return canvas
}

function withMockDocumentCanvas<T>(fn: (getCreatedCount: () => number) => T): T {
  const prevDoc = (globalThis as Record<string, unknown>).document
  const prevPath2D = (globalThis as Record<string, unknown>).Path2D
  let createdCount = 0

  if (typeof prevPath2D === 'undefined') {
    ;(globalThis as Record<string, unknown>).Path2D = class MockPath2D {
      moveTo() {}
      lineTo() {}
      quadraticCurveTo() {}
      bezierCurveTo() {}
      ellipse() {}
      arc() {}
      rect() {}
      roundRect() {}
      closePath() {}
    }
  }

  ;(globalThis as Record<string, unknown>).document = {
    createElement(tag: string) {
      if (tag.toLowerCase() === 'canvas') {
        createdCount++
        return createMockCanvas2D()
      }
      return {}
    }
  }
  try {
    return fn(() => createdCount)
  } finally {
    ;(globalThis as Record<string, unknown>).document = prevDoc
    ;(globalThis as Record<string, unknown>).Path2D = prevPath2D
  }
}

function parseHexToRgb(color: string): [number, number, number] | null {
  const clean = color.trim().toLowerCase()
  const m6 = clean.match(/^#([0-9a-f]{6})$/)
  if (m6) {
    const n = Number.parseInt(m6[1], 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const m3 = clean.match(/^#([0-9a-f]{3})$/)
  if (m3) {
    return [
      Number.parseInt(m3[1][0] + m3[1][0], 16),
      Number.parseInt(m3[1][1] + m3[1][1], 16),
      Number.parseInt(m3[1][2] + m3[1][2], 16)
    ]
  }
  const mRgb = clean.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
  if (mRgb) {
    return [Number(mRgb[1]), Number(mRgb[2]), Number(mRgb[3])]
  }
  return null
}

function relativeLuminance(color: string): number {
  const rgb = parseHexToRgb(color)
  assert.ok(rgb, `Expected valid hex/rgb color, received: ${color}`)
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function wcagContrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function normalizeColorList(colors: readonly string[]): string[] {
  return colors.map((c) => c.trim().toLowerCase().replace(/\s+/g, ''))
}

function isPureBlack(color: string): boolean {
  const norm = color.trim().toLowerCase().replace(/\s+/g, '')
  return norm === '#000' || norm === '#000000' || norm === 'rgb(0,0,0)' || norm === 'rgba(0,0,0,1)'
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

function makeLiveCard(overrides: Partial<LiveAgentCard> & { sessionKey: string }): LiveAgentCard {
  const now = Date.UTC(2026, 11, 24, 14, 0, 0)
  return {
    id: overrides.sessionKey,
    terminalId: 'term-3d-1',
    agent: 'claude',
    providerLabel: 'Anthropic',
    modelLabel: 'claude-sonnet-4-6',
    reasoningLevels: ['high'],
    state: 'working',
    title: '3D F1 Live Race Acceptance',
    projectName: 'orca-token-used',
    workspaceName: 'tp-live-race-3d',
    workspacePath: '/repo/orca-token-used',
    updatedAt: now,
    tps: { liveTps: 54.2, avgTps: 31.8, peakTps: 92.4 },
    sparkline: [18, 36, 54.2],
    outSeries: [0, 22, 41, 54.2],
    inSeries: [0, 35, 19, 12],
    liveOutRate: 54.2,
    liveInRate: 12,
    tokens: {
      input: 8200,
      output: 2100,
      reasoning: 0,
      cacheRead: 16400,
      cacheWrite: 0,
      total: 26700,
      costUsd: 0.78
    },
    ...overrides
  }
}

function makeSnapshot(agents: LiveAgentCard[], subagents: LiveAgentCard[] = [], now = Date.UTC(2026, 11, 24, 14, 0, 0)): DashboardSnapshot {
  return {
    generatedAt: now,
    workspace: {
      id: 'ws-3d',
      project: 'orca-token-used',
      name: 'tp-live-race-3d',
      branch: 'feat/live-race-3d-f1-cars',
      path: '/repo/orca-token-used'
    },
    pricing: { source: 'online', syncedAt: now - 30_000, modelCount: 150, lastError: null },
    live: {
      tokens: {
        input: 24_600,
        output: 6_300,
        reasoning: 0,
        cacheRead: 49_200,
        cacheWrite: 0,
        total: 80_100,
        costUsd: 2.34
      },
      tps: { liveTps: 84.6, avgTps: 44.1, peakTps: 118.2 },
      agents,
      subagents
    },
    sessions: [],
    sessionsAll: [],
    periods: {
      all: { day: makeEmptyPeriod(), week: makeEmptyPeriod(), month: makeEmptyPeriod() },
      worktree: { day: makeEmptyPeriod(), week: makeEmptyPeriod(), month: makeEmptyPeriod() }
    }
  }
}

function extractAllCssBlocksByHeader(css: string, headerSubstring: string): string[] {
  const results: string[] = []
  let cursor = 0
  while (cursor < css.length) {
    const idx = css.indexOf(headerSubstring, cursor)
    if (idx < 0) break
    const open = css.indexOf('{', idx)
    if (open < 0) break
    let depth = 0
    let end = open
    for (let i = open; i < css.length; i++) {
      if (css[i] === '{') depth++
      else if (css[i] === '}') {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    results.push(css.slice(open + 1, end))
    cursor = end + 1
  }
  return results
}

function collectLeafKeys(obj: unknown, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>()
  if (!obj || typeof obj !== 'object') return out
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const keyPath = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [nestedK, nestedV] of collectLeafKeys(v, keyPath).entries()) {
        out.set(nestedK, nestedV)
      }
    } else {
      out.set(keyPath, v)
    }
  }
  return out
}

// =============================================================================
// Area A: 3/4 Realistic 3D Car Rendering, Dimensions & Bounded Cache Contract
// =============================================================================

describe('Area A: 3/4 Realistic 3D F1 Car Rendering, Dimensions & Bounded Offscreen Cache', () => {
  test('A1: locks main 58x27 and wingman 30x14 dimensions without inflating existing lane height table', async () => {
    const car3d = await loadRaceCar3DModule()

    assert.deepEqual(car3d.RACE_CAR_3D_DIMENSIONS.main, { width: 58, height: 27 })
    assert.deepEqual(car3d.RACE_CAR_3D_DIMENSIONS.wingman, { width: 30, height: 14 })
    assert.deepEqual(car3d.resolveRaceCar3DDimensions(false), { width: 58, height: 27 })
    assert.deepEqual(car3d.resolveRaceCar3DDimensions(true), { width: 30, height: 14 })

    // Verify existing lane height table in race.ts is NOT inflated
    assert.equal(computeRaceTrackLayout(1, false).stageHeight, 46)
    assert.equal(computeRaceTrackLayout(1, true).stageHeight, 52)
    assert.equal(computeRaceTrackLayout(2, false).stageHeight, 60)
    assert.equal(computeRaceTrackLayout(2, true).stageHeight, 64)
    assert.equal(computeRaceTrackLayout(3, false).stageHeight, 80)
    assert.equal(computeRaceTrackLayout(3, true).stageHeight, 92)
    assert.equal(computeRaceTrackLayout(6, false).stageHeight, 152)
    assert.equal(computeRaceTrackLayout(7, false).stageHeight, 152)
    assert.equal(computeRaceTrackLayout(7, true).stageHeight, 184)
  })

  test('A2: exports 6-theme palette resolver and paintRaceCar3D draws 3/4 perspective 3D geometry', async () => {
    const car3d = await loadRaceCar3DModule()

    assert.deepEqual([...car3d.RACE_CAR_3D_THEMES], [
      'orca-dark',
      'orca-light',
      'glass-dark',
      'glass-light',
      'terminal',
      'aaa'
    ])

    for (const theme of car3d.RACE_CAR_3D_THEMES) {
      const palette = car3d.resolveRaceCar3DThemePalette(theme)
      assert.equal(palette.theme, theme)
      assert.equal(typeof palette.trackAsphaltBg, 'string')
      assert.equal(palette.trackAsphaltStops.length, 3)
    }

    withMockDocumentCanvas(() => {
      const canvas = createMockCanvas2D()
      const result = car3d.paintRaceCar3D(canvas, {
        theme: 'orca-dark',
        color: '#dc2626',
        state: 'working',
        isWingman: false,
        isBraking: false,
        dpr: 2
      })

      assert.equal(result.dpr, 2)
      assert.equal(canvas.width, 116)
      assert.equal(canvas.height, 54)
      assert.equal(canvas.recorder.hasNaN, false, 'paintRaceCar3D must never emit NaN coordinates')
      assert.ok(canvas.recorder.ellipses >= 6, '3/4 3D car must draw far+near wheels, rims, discs, cockpit & helmet ellipses')
      assert.ok(canvas.recorder.curves >= 8, '3/4 3D car must draw sculpted monocoque, swan-neck wing & arched 3D Halo curves')
      assert.ok(canvas.recorder.gradients.length >= 6, '3/4 3D car must layer metallic body, clearcoat, rim & helmet gradients')
      assert.ok(canvas.recorder.patternsCreated >= 1, 'Standard theme must bake 2x2 woven carbon CanvasPattern')
      assert.ok(canvas.recorder.maxShadowBlur > 0, 'Standard theme must paint multi-layer 3D contact/studio shadows')
    })
  })

  test('A3: paintTrackAsphalt3D renders procedural micro-grain asphalt and 3D chamfered kerbs per theme', async () => {
    const car3d = await loadRaceCar3DModule()

    withMockDocumentCanvas(() => {
      // Dark theme: non-pure-black graphite asphalt + micro-grain + kerbs
      const darkCanvas = createMockCanvas2D()
      const darkRes = car3d.paintTrackAsphalt3D(darkCanvas, {
        theme: 'orca-dark',
        width: 360,
        height: 152,
        laneCount: 4,
        dpr: 2
      })
      assert.equal(darkRes.dpr, 2)
      assert.equal(darkCanvas.width, 720)
      assert.equal(darkCanvas.height, 304)
      assert.equal(darkCanvas.recorder.hasNaN, false)
      assert.ok(darkCanvas.recorder.fillRects >= 25, 'Asphalt painter must render procedural micro-grain stone texture')
      assert.ok(darkCanvas.recorder.gradients.length >= 1, 'Dark asphalt must render gradient depth/racing grooves')

      // Terminal theme: dark phosphor grid without studio shadows
      const termCanvas = createMockCanvas2D()
      car3d.paintTrackAsphalt3D(termCanvas, {
        theme: 'terminal',
        width: 360,
        height: 120,
        laneCount: 3,
        dpr: 2
      })
      assert.equal(termCanvas.recorder.hasNaN, false)
      assert.equal(termCanvas.recorder.maxShadowBlur, 0, 'Terminal track must disable shadows')
      const termColors = normalizeColorList([
        ...termCanvas.recorder.usedFillColors,
        ...termCanvas.recorder.usedStrokeColors
      ])
      assert.ok(
        termColors.some((c) => c.includes('4ade80') || c.includes('86efac') || c.includes('74,222,128')),
        'Terminal track must render phosphor green markings'
      )

      // AAA theme: pure #000000 track background, zero shadows
      const aaaCanvas = createMockCanvas2D()
      car3d.paintTrackAsphalt3D(aaaCanvas, {
        theme: 'aaa',
        width: 360,
        height: 120,
        laneCount: 3,
        dpr: 2
      })
      assert.equal(aaaCanvas.recorder.hasNaN, false)
      assert.equal(aaaCanvas.recorder.maxShadowBlur, 0, 'AAA track must disable shadows')
      assert.ok(
        aaaCanvas.recorder.usedFillColors.some((c) => isPureBlack(c)),
        'AAA track must fill pure #000000 background'
      )
    })
  })

  test('A4: enforces deterministic cache keys, zero re-paint on cache hits, and bounded LRU eviction', async () => {
    const car3d = await loadRaceCar3DModule()

    assert.ok(
      Number.isInteger(car3d.DEFAULT_CAR_3D_CACHE_MAX_ENTRIES) &&
        car3d.DEFAULT_CAR_3D_CACHE_MAX_ENTRIES >= 16 &&
        car3d.DEFAULT_CAR_3D_CACHE_MAX_ENTRIES <= 256,
      'DEFAULT_CAR_3D_CACHE_MAX_ENTRIES must be a bounded positive integer in [16, 256]'
    )

    const base = {
      theme: 'orca-dark' as const,
      color: '#0284c7',
      state: 'working' as const,
      isWingman: false,
      isBraking: false,
      dpr: 2
    }
    const k1 = car3d.buildRaceCar3DCacheKey(base)
    const k1Repeat = car3d.buildRaceCar3DCacheKey({ ...base })
    assert.equal(k1, k1Repeat, 'Identical inputs must produce identical deterministic cache keys')

    const variants = [
      car3d.buildRaceCar3DCacheKey({ ...base, theme: 'glass-light' }),
      car3d.buildRaceCar3DCacheKey({ ...base, color: '#ea580c' }),
      car3d.buildRaceCar3DCacheKey({ ...base, state: 'blocked' }),
      car3d.buildRaceCar3DCacheKey({ ...base, isWingman: true }),
      car3d.buildRaceCar3DCacheKey({ ...base, isBraking: true }),
      car3d.buildRaceCar3DCacheKey({ ...base, dpr: 3 })
    ]
    assert.equal(new Set([k1, ...variants]).size, 7, 'Each cache key dimension must produce a distinct key')

    withMockDocumentCanvas(() => {
      const cache = car3d.createRaceCar3DSpriteCache(3)
      assert.equal(cache.maxEntries, 3)

      let surfaceCreations = 0
      const surfaces: MockCanvas2D[] = []
      const makeSurface = (w: number, h: number): RaceCar3DSurface => {
        surfaceCreations++
        const s = createMockCanvas2D(w, h)
        surfaces.push(s)
        return s
      }

      // First call misses and paints once
      const missA = cache.getOrPaint({ ...base, color: '#dc2626' }, makeSurface)
      assert.equal(missA.hit, false)
      assert.equal(surfaceCreations, 1)
      const drawCallsAfterMiss = surfaces[0].recorder.drawCallCount
      assert.ok(drawCallsAfterMiss > 0)

      // Repeated identical call MUST hit cache with ZERO re-paint
      const hitA = cache.getOrPaint({ ...base, color: '#dc2626' }, makeSurface)
      assert.equal(hitA.hit, true)
      assert.equal(hitA.surface, missA.surface)
      assert.equal(surfaceCreations, 1, 'Cache hit must not allocate a new surface')
      assert.equal(surfaces[0].recorder.drawCallCount, drawCallsAfterMiss, 'Cache hit must not re-invoke paint ops')

      // Fill to capacity 3: A (oldest -> refreshed), B, C
      const missB = cache.getOrPaint({ ...base, color: '#0284c7' }, makeSurface)
      const missC = cache.getOrPaint({ ...base, color: '#059669' }, makeSurface)
      assert.equal(cache.size, 3)

      // Touch A so B becomes least-recently-used
      const refreshA = cache.getOrPaint({ ...base, color: '#dc2626' }, makeSurface)
      assert.equal(refreshA.hit, true)

      // Insert D -> must keep size <= 3 and evict LRU entry B while retaining A and C
      const missD = cache.getOrPaint({ ...base, color: '#9333ea' }, makeSurface)
      assert.equal(missD.hit, false)
      assert.equal(cache.size, 3)
      assert.equal(cache.has(missB.key), false, 'Least-recently-used entry B must be evicted')
      assert.equal(cache.has(missA.key), true, 'Recently-accessed entry A must remain cached')
      assert.equal(cache.has(missC.key), true)
      assert.equal(cache.has(missD.key), true)

      // Stress-insert 15 more unique keys -> size never exceeds maxEntries
      for (let i = 0; i < 15; i++) {
        cache.getOrPaint({ ...base, color: `#${(0x203040 + i * 0x090503).toString(16).padStart(6, '0')}` }, makeSurface)
        assert.ok(cache.size <= 3, `Cache size ${cache.size} exceeded bounded maxEntries 3`)
      }
    })
  })

  test('A5: boundary & negative cases — dpr clamping [1..3], invalid color/state fallback, braking vs exhaust bidirectional check, wingman LOD', async () => {
    const car3d = await loadRaceCar3DModule()

    // 1) DPR clamping boundary matrix: 0, -2, NaN, Infinity, -Infinity, 0.5, 1, 2.5, 3, 8
    assert.equal(car3d.clampRaceCar3DDpr(0), 1)
    assert.equal(car3d.clampRaceCar3DDpr(-2), 1)
    assert.equal(car3d.clampRaceCar3DDpr(0.5), 1)
    assert.equal(car3d.clampRaceCar3DDpr(1), 1)
    assert.equal(car3d.clampRaceCar3DDpr(2.5), 2.5)
    assert.equal(car3d.clampRaceCar3DDpr(3), 3)
    assert.equal(car3d.clampRaceCar3DDpr(8), 3)

    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const clamped = car3d.clampRaceCar3DDpr(nonFinite)
      assert.ok(Number.isFinite(clamped) && clamped >= 1 && clamped <= 3, `Non-finite dpr ${nonFinite} must clamp into [1, 3], got ${clamped}`)
    }

    withMockDocumentCanvas(() => {
      for (const [inputDpr, expectedW, expectedH] of [
        [0, 58, 27],
        [-2, 58, 27],
        [0.5, 58, 27],
        [1, 58, 27],
        [2.5, 145, 68],
        [3, 174, 81],
        [8, 174, 81]
      ] as const) {
        const c = createMockCanvas2D()
        car3d.paintRaceCar3D(c, {
          theme: 'orca-dark',
          color: '#dc2626',
          state: 'working',
          dpr: inputDpr
        })
        assert.equal(c.width, expectedW, `dpr=${inputDpr} width must clamp to ${expectedW}`)
        assert.equal(c.height, expectedH, `dpr=${inputDpr} height must clamp to ${expectedH}`)
        assert.equal(c.recorder.hasNaN, false)
      }

      for (const badDpr of [Number.NaN, Number.POSITIVE_INFINITY]) {
        const c = createMockCanvas2D()
        const res = car3d.paintRaceCar3D(c, {
          theme: 'orca-dark',
          color: '#dc2626',
          state: 'working',
          dpr: badDpr
        })
        assert.ok(res.dpr >= 1 && res.dpr <= 3)
        assert.ok(c.width >= 58 && c.width <= 174 && Number.isFinite(c.width))
        assert.ok(c.height >= 27 && c.height <= 81 && Number.isFinite(c.height))
        assert.equal(c.recorder.hasNaN, false)
      }

      // 2) Unknown / empty / whitespace / malformed team colors and unknown states fall back safely
      const malformedInputs = [
        { color: '', state: 'working', theme: 'orca-dark' },
        { color: '   ', state: 'unknown-state', theme: 'unknown-theme' },
        { color: 'not-a-color', state: '', theme: 'orca-dark' },
        { color: '#zzzzzz', state: 'working', theme: 'glass-light' },
        { color: 'javascript:alert(1)', state: 'blocked', theme: 'orca-dark' }
      ]
      for (const bad of malformedInputs) {
        const c = createMockCanvas2D()
        assert.doesNotThrow(() => {
          car3d.paintRaceCar3D(c, {
            theme: bad.theme,
            color: bad.color,
            state: bad.state,
            dpr: 2
          })
        })
        assert.equal(c.recorder.hasNaN, false, `Malformed input ${JSON.stringify(bad)} must never emit NaN`)
        const allStyles = [...c.recorder.usedFillColors, ...c.recorder.usedStrokeColors]
        assert.equal(
          allStyles.some((s) => s.includes('javascript:') || s.includes('#zzzzzz') || s === 'not-a-color' || s.trim() === ''),
          false,
          `Malformed color ${bad.color} must not leak into canvas styles`
        )
      }

      // 3) Bidirectional braking vs exhaust flame check (anti-false-green)
      const normalWorking = createMockCanvas2D()
      car3d.paintRaceCar3D(normalWorking, {
        theme: 'orca-dark',
        color: '#0284c7',
        state: 'working',
        isWingman: false,
        isBraking: false,
        dpr: 2
      })
      const brakingWorking = createMockCanvas2D()
      car3d.paintRaceCar3D(brakingWorking, {
        theme: 'orca-dark',
        color: '#0284c7',
        state: 'working',
        isWingman: false,
        isBraking: true,
        dpr: 2
      })

      const normalColors = normalizeColorList([
        ...normalWorking.recorder.usedFillColors,
        ...normalWorking.recorder.usedStrokeColors
      ])
      const brakingColors = normalizeColorList([
        ...brakingWorking.recorder.usedFillColors,
        ...brakingWorking.recorder.usedStrokeColors
      ])

      const hasExhaustFlame = (colors: string[]) =>
        colors.some((c) => c.includes('251,146,60') || c.includes('239,68,68,0.45') || c.includes('125,211,252,0.82'))
      const hasBrakingRotorGlow = (colors: string[]) =>
        colors.some((c) => c === '#ff6b35' || c === '#b91c1c' || c === '#fb923c')
      const hasFiaBrakeLed = (colors: string[]) => colors.includes('#ff1e38')

      assert.equal(hasExhaustFlame(normalColors), true, 'working + isBraking=false MUST render volumetric exhaust flame')
      assert.equal(hasBrakingRotorGlow(normalColors), false, 'working + isBraking=false must NOT render red-hot braking rotor glow')
      assert.equal(hasFiaBrakeLed(normalColors), false, 'working + isBraking=false must NOT render FIA red braking LED')

      assert.equal(hasExhaustFlame(brakingColors), false, 'isBraking=true MUST suppress exhaust flame drawing')
      assert.equal(hasBrakingRotorGlow(brakingColors), true, 'isBraking=true MUST render red-hot glowing brake discs')
      assert.equal(hasFiaBrakeLed(brakingColors), true, 'isBraking=true MUST render FIA rear brake LED (#ff1e38)')

      // 4) Wingman LOD: 30x14 dimensions and measurably fewer detail passes than 58x27 main car
      const wingCanvas = createMockCanvas2D()
      car3d.paintRaceCar3D(wingCanvas, {
        theme: 'orca-dark',
        color: '#0284c7',
        state: 'working',
        isWingman: true,
        isBraking: false,
        dpr: 2
      })
      assert.equal(wingCanvas.width, 60)
      assert.equal(wingCanvas.height, 28)
      assert.equal(wingCanvas.recorder.hasNaN, false)
      assert.ok(
        wingCanvas.recorder.drawCallCount < normalWorking.recorder.drawCallCount,
        `Wingman LOD (${wingCanvas.recorder.drawCallCount} draw calls) must use measurably fewer detail passes than main car (${normalWorking.recorder.drawCallCount})`
      )
    })
  })
})

// =============================================================================
// Area B: 6-Theme Visual Material & Accessibility Contract
// =============================================================================

describe('Area B: 6-Theme Visual Material & Accessibility Contract', () => {
  test('B1: orca-dark, orca-light, glass-dark, glass-light enable 2x2 carbon, multi-layer shadows, clearcoat specular, and non-black dark graphite asphalt', async () => {
    const car3d = await loadRaceCar3DModule()
    const richThemes: readonly RaceCar3DTheme[] = ['orca-dark', 'orca-light', 'glass-dark', 'glass-light']

    withMockDocumentCanvas(() => {
      for (const theme of richThemes) {
        const pal = car3d.resolveRaceCar3DThemePalette(theme)
        assert.equal(pal.enableCarbonWeave, true, `${theme} must enable 2x2 woven carbon`)
        assert.equal(pal.enableShadows, true, `${theme} must enable multi-layer 3D shadows`)
        assert.equal(pal.enableClearcoat, true, `${theme} must enable softbox clearcoat specular`)
        assert.equal(pal.disableAnimations, false, `${theme} must not force-disable animations`)

        const c = createMockCanvas2D()
        car3d.paintRaceCar3D(c, {
          theme,
          color: '#ea580c',
          state: 'working',
          dpr: 2
        })
        assert.ok(c.recorder.patternsCreated >= 1, `${theme} must create 2x2 woven carbon CanvasPattern`)
        assert.ok(c.recorder.maxShadowBlur > 0, `${theme} must render multi-layer shadows`)
        assert.ok(c.recorder.gradients.length >= 5, `${theme} must render softbox clearcoat specular gradients`)
      }

      // Dark themes strictly lock track asphalt to non-pure-black graphite tones
      for (const darkTheme of ['orca-dark', 'glass-dark'] as const) {
        const pal = car3d.resolveRaceCar3DThemePalette(darkTheme)
        assert.equal(isPureBlack(pal.trackAsphaltBg), false, `${darkTheme} trackAsphaltBg must NOT be pure black`)
        const lum = relativeLuminance(pal.trackAsphaltBg)
        assert.ok(lum > 0.004 && lum < 0.12, `${darkTheme} trackAsphaltBg (${pal.trackAsphaltBg}) luminance ${lum.toFixed(4)} must be non-black dark graphite`)
        for (const stop of pal.trackAsphaltStops) {
          assert.equal(isPureBlack(stop), false, `${darkTheme} trackAsphaltStops must not use pure black`)
          assert.ok(relativeLuminance(stop) > 0.003, `${darkTheme} stop ${stop} luminance must be > 0`)
        }
      }
    })
  })

  test('B2: terminal theme renders phosphor wireframe (#86efac/#4ade80, blocked -> #ff5a5f) with zero shadows and zero clearcoat gradients', async () => {
    const car3d = await loadRaceCar3DModule()
    const pal = car3d.resolveRaceCar3DThemePalette('terminal')

    assert.equal(pal.enableShadows, false, 'terminal must disable shadows')
    assert.equal(pal.enableClearcoat, false, 'terminal must disable glossy clearcoat')
    assert.equal(pal.enableCarbonWeave, false, 'terminal must disable woven carbon fill')
    assert.ok(
      pal.wireframeStroke?.toLowerCase() === '#86efac' || pal.wireframeStroke?.toLowerCase() === '#4ade80',
      'terminal wireframeStroke must be phosphor green (#86efac or #4ade80)'
    )
    assert.equal(pal.wireframeBlockedStroke?.toLowerCase(), '#ff5a5f', 'terminal blocked stroke must be #ff5a5f')

    withMockDocumentCanvas(() => {
      const workingCanvas = createMockCanvas2D()
      car3d.paintRaceCar3D(workingCanvas, {
        theme: 'terminal',
        color: '#dc2626',
        state: 'working',
        dpr: 2
      })
      assert.equal(workingCanvas.recorder.maxShadowBlur, 0, 'terminal working car must emit zero shadows')
      assert.equal(workingCanvas.recorder.gradients.length, 0, 'terminal working car must emit zero glossy paint gradients')
      const workStrokes = normalizeColorList(workingCanvas.recorder.usedStrokeColors)
      assert.ok(
        workStrokes.includes('#86efac') || workStrokes.includes('#4ade80'),
        'terminal working car must stroke with phosphor green (#86efac/#4ade80)'
      )
      assert.equal(workStrokes.includes('#ff5a5f'), false, 'terminal working car must not use blocked red')

      const blockedCanvas = createMockCanvas2D()
      car3d.paintRaceCar3D(blockedCanvas, {
        theme: 'terminal',
        color: '#dc2626',
        state: 'blocked',
        dpr: 2
      })
      assert.equal(blockedCanvas.recorder.maxShadowBlur, 0, 'terminal blocked car must emit zero shadows')
      assert.equal(blockedCanvas.recorder.gradients.length, 0, 'terminal blocked car must emit zero glossy paint gradients')
      const blockedStrokes = normalizeColorList(blockedCanvas.recorder.usedStrokeColors)
      assert.ok(blockedStrokes.includes('#ff5a5f'), 'terminal blocked car MUST switch wireframe contour to #ff5a5f')
    })
  })

  test('B3: aaa theme enforces pure #000000 track, WCAG AAA >= 7:1 contrast, #ffe600 suspension/Halo, zero shadows/animations, and RUN/THK/BLK/IDL badges', async () => {
    const car3d = await loadRaceCar3DModule()
    const pal = car3d.resolveRaceCar3DThemePalette('aaa')

    assert.equal(isPureBlack(pal.trackAsphaltBg), true, 'aaa trackAsphaltBg must be pure black (#000000)')
    assert.equal(pal.enableShadows, false, 'aaa must strictly disable all shadows')
    assert.equal(pal.enableClearcoat, false, 'aaa must strictly disable glossy clearcoat')
    assert.equal(pal.disableAnimations, true, 'aaa must strictly disable vibration/blink animations')
    assert.equal(pal.suspensionAccent.toLowerCase(), '#ffe600', 'aaa suspension accent must be #ffe600')
    assert.equal(pal.haloAccent.toLowerCase(), '#ffe600', 'aaa Halo accent must be #ffe600')

    // Compute actual WCAG relative luminance contrast ratios against #000000
    const contourRatio = wcagContrastRatio(pal.contourStroke, '#000000')
    const haloRatio = wcagContrastRatio(pal.haloAccent, '#000000')
    assert.ok(contourRatio >= 7.0, `aaa contourStroke (${pal.contourStroke}) contrast ${contourRatio.toFixed(2)}:1 must be >= 7:1`)
    assert.ok(haloRatio >= 7.0, `aaa haloAccent (${pal.haloAccent}) contrast ${haloRatio.toFixed(2)}:1 must be >= 7:1`)

    // Text state badges
    assert.equal(car3d.resolveAaaStateBadge('working'), 'RUN')
    assert.equal(car3d.resolveAaaStateBadge('thinking'), 'THK')
    assert.equal(car3d.resolveAaaStateBadge('blocked'), 'BLK')
    assert.equal(car3d.resolveAaaStateBadge('waiting'), 'IDL')

    withMockDocumentCanvas(() => {
      const aaaCanvas = createMockCanvas2D()
      car3d.paintRaceCar3D(aaaCanvas, {
        theme: 'aaa',
        color: '#60a5fa',
        state: 'working',
        dpr: 2
      })
      assert.equal(aaaCanvas.recorder.maxShadowBlur, 0, 'aaa painted car must have zero shadows')
      assert.equal(aaaCanvas.recorder.hasNaN, false)
      const strokes = normalizeColorList(aaaCanvas.recorder.usedStrokeColors)
      assert.ok(strokes.includes('#ffe600'), 'aaa car must render #ffe600 suspension/Halo accent')
      const lightStrokes = strokes.filter((s) => s.startsWith('#') && !isPureBlack(s))
      assert.ok(lightStrokes.length > 0, 'aaa car must emit high-contrast foreground strokes')
      for (const strokeColor of lightStrokes) {
        const ratio = wcagContrastRatio(strokeColor, '#000000')
        assert.ok(ratio >= 7.0, `aaa stroke ${strokeColor} against #000000 has contrast ${ratio.toFixed(2)}:1 (< 7:1 WCAG AAA)`)
      }
    })
  })
})

// =============================================================================
// Area C: Live Race Track Integration, F1 Timing Plates & Interactions
// =============================================================================

describe('Area C: Live Race Track Integration, F1 Timing Plates & Interaction Compatibility', () => {
  test('C1: mounts 3D car <canvas> with perspective/state/role data-tp-* attrs, asphalt container, AAA badges & preserves festive hooks', () => {
    const workingLead = makeLiveCard({ sessionKey: 'claude:w1', state: 'working', liveOutRate: 86, title: 'Sprint Lead' })
    const wingman = makeLiveCard({
      sessionKey: 'claude:w1-sub',
      parentSessionKey: 'claude:w1',
      state: 'working',
      liveOutRate: 18,
      title: 'Wingman Alpha'
    })
    const thinkingLead = makeLiveCard({ sessionKey: 'codex:t1', agent: 'codex', state: 'working', liveOutRate: 0, title: 'Thinker' })
    const waitingLead = makeLiveCard({ sessionKey: 'gemini:wt1', agent: 'gemini', state: 'waiting', liveOutRate: 0, title: 'Waiter' })
    const blockedLead = makeLiveCard({ sessionKey: 'antigravity:b1', agent: 'antigravity', state: 'blocked', liveOutRate: 0, title: 'Blocker' })

    const built = buildActiveRaceSquads([workingLead, thinkingLead, waitingLead, blockedLead], [wingman])
    const finishingLead = makeLiveCard({ sessionKey: 'claude:fin-1', state: 'working', liveOutRate: 70, title: 'Finisher' })
    const finishingBuilt = buildActiveRaceSquads([finishingLead], [])
    const finishingEntry: FinishingRacerEntry = {
      squad: finishingBuilt.squads[0],
      mascot: finishingBuilt.mascotByKey.get('claude:fin-1')!,
      slot: 5,
      startPct: 72,
      laneIndex: 4,
      startedAtMs: 1000,
      reducedMotion: false
    }

    const html = renderSessionRaceTrackHtml(
      built.squads,
      built.mascotByKey,
      (r) => `${r.toFixed(1)} tok/s`,
      getMessages('en'),
      { kind: 'all' },
      null,
      [finishingEntry],
      2200,
      built.slotByKey,
      false
    )

    // Track asphalt / 3D chamfered kerbs container
    assert.ok(html.includes('data-tp-race-asphalt="1"'), 'Live Race stage must mount asphalt container with data-tp-race-asphalt="1"')

    // 3D car <canvas> tags with locked data-tp-* contract
    const canvasTags = html.match(/<canvas\b[^>]*data-tp-race-car-canvas="1"[^>]*>/g) ?? []
    assert.ok(
      canvasTags.length >= 6,
      `Expected >= 6 3D car canvases (4 active leads + 1 wingman + 1 finishing lead), found ${canvasTags.length}`
    )

    for (const tag of canvasTags) {
      assert.ok(tag.includes('data-tp-car-perspective="3q-3d"'), `Missing data-tp-car-perspective="3q-3d" on: ${tag}`)
      assert.match(tag, /data-tp-car-state="(working|thinking|waiting|blocked)"/, `Invalid data-tp-car-state on: ${tag}`)
      assert.match(tag, /data-tp-car-role="(main|wingman)"/, `Invalid data-tp-car-role on: ${tag}`)
    }

    // All 4 states + both main and wingman roles present
    for (const st of ['working', 'thinking', 'waiting', 'blocked']) {
      assert.ok(
        canvasTags.some((t) => t.includes(`data-tp-car-state="${st}"`)),
        `Expected at least one 3D car canvas with data-tp-car-state="${st}"`
      )
    }
    assert.ok(canvasTags.some((t) => t.includes('data-tp-car-role="main"')), 'Expected main 3D car canvas')
    assert.ok(canvasTags.some((t) => t.includes('data-tp-car-role="wingman"')), 'Expected wingman 3D car canvas')

    // Finishing deceleration/fade-out class preserved
    assert.ok(html.includes('tp-race-finishing') && html.includes('tp-race-phase-coast'), 'Finish-line deceleration class must remain intact')

    // AAA high-contrast text state badges (RUN / THK / BLK / IDL)
    for (const badge of ['RUN', 'THK', 'BLK', 'IDL']) {
      assert.ok(
        html.includes(`data-tp-aaa-state-badge="${badge}"`),
        `Live Race DOM must expose AAA state badge data-tp-aaa-state-badge="${badge}"`
      )
    }

    // Existing Christmas festive layer hooks must NOT be clobbered
    assert.ok(html.includes('tp-race-crown-festive'), 'Christmas festive reindeer crown hook must remain intact')
    assert.ok(html.includes('tp-f1-festive-hat'), 'Christmas festive Santa hat hook must remain intact')
    assert.ok(html.includes('tp-festive-finish-flake'), 'Christmas festive finish snowflake hook must remain intact')
  })

  test('C2: styles [1]-[8] as F1 timing plates (carbon bg + left accent bar + tabular-nums) and 9+ as hollow diagonal-stripe plates aligned 1:1 with Session rows', () => {
    const agents = Array.from({ length: 9 }, (_, i) =>
      makeLiveCard({
        sessionKey: `claude:plate-${i + 1}`,
        liveOutRate: 90 - i * 8,
        title: `Timing Plate Racer ${i + 1}`
      })
    )
    const html = renderDashboardShellHtml({
      snap: makeSnapshot(agents),
      tab: 'live',
      scope: 'all',
      locale: 'en',
      theme: 'orca'
    })

    // Slots 1..8 align 1:1 between track badges and session list rows
    for (let slot = 1; slot <= 8; slot++) {
      assert.ok(
        html.includes(`tp-car-badge-track`) && html.includes(`data-car-slot="${slot}"`),
        `Track must render zero-collision F1 timing plate for slot ${slot}`
      )
      const listMatch = new RegExp(`class="[^"]*tp-car-badge-list[^"]*"[^>]*data-car-slot="${slot}"`)
      const trackMatch = new RegExp(`class="[^"]*tp-car-badge-track[^"]*"[^>]*data-car-slot="${slot}"`)
      assert.match(html, trackMatch, `Missing track timing plate for slot ${slot}`)
      assert.match(html, listMatch, `Missing aligned session-row timing plate for slot ${slot}`)
    }

    // Slot 9+ retains overflow hollow styling on both track and session row
    assert.match(html, /class="[^"]*tp-car-badge-track[^"]*tp-car-badge-overflow[^"]*"[^>]*data-car-slot="9"/)
    assert.match(html, /class="[^"]*tp-car-badge-list[^"]*tp-car-badge-overflow[^"]*"[^>]*data-car-slot="9"/)

    // CSS F1 timing plate rules on .tp-car-badge and .tp-car-badge-overflow
    const css = fs.readFileSync(STYLES_CSS_PATH, 'utf8')
    const badgeBlocks = extractAllCssBlocksByHeader(css, '.tp-car-badge {')
    assert.ok(badgeBlocks.length > 0, 'Missing .tp-car-badge rule in styles.css')
    const baseBadgeCss = badgeBlocks.join('\n')

    assert.ok(baseBadgeCss.includes('font-variant-numeric: tabular-nums'), '.tp-car-badge must enforce tabular-nums')
    assert.equal(
      /background:\s*var\(--tp-slot-color\b/.test(baseBadgeCss),
      false,
      '.tp-car-badge must use deep carbon timing-plate background instead of flat full-bleed --tp-slot-color fill'
    )

    const hasLeftAccentBefore =
      /\.tp-car-badge::before\s*\{[^}]*left:\s*0[^}]*var\(--tp-slot-color/s.test(css) ||
      /\.tp-car-badge::before\s*\{[^}]*var\(--tp-slot-color[^}]*left:\s*0/s.test(css)
    const hasLeftAccentBorder = /border-left:\s*[234]px\s+solid\s+var\(--tp-slot-color/.test(baseBadgeCss)
    assert.ok(
      hasLeftAccentBefore || hasLeftAccentBorder,
      '.tp-car-badge must style a left-edge team color accent bar via ::before or border-left using var(--tp-slot-color)'
    )

    const overflowBlocks = extractAllCssBlocksByHeader(css, '.tp-car-badge-overflow {')
    assert.ok(overflowBlocks.length > 0, 'Missing .tp-car-badge-overflow rule in styles.css')
    const overflowCss = overflowBlocks.join('\n')
    assert.ok(
      /repeating-linear-gradient\(\s*-?45deg\b/.test(overflowCss),
      '.tp-car-badge-overflow (9+) must render high-contrast hollow double-diagonal-stripe background via repeating-linear-gradient(±45deg, ...)'
    )
    assert.ok(
      /border:\s*(1\.5|2)px\s+solid/.test(overflowCss),
      '.tp-car-badge-overflow (9+) must retain thick hollow border (>= 1.5px)'
    )
  })

  test('C3: styles.css disables all 3D car vibration/blink animations under prefers-reduced-motion and html[data-tp-theme="aaa"]', () => {
    const css = fs.readFileSync(STYLES_CSS_PATH, 'utf8')

    // Pure-CSS 3D car motion rules exist (0-rAF)
    assert.ok(
      css.includes('[data-tp-race-car-canvas="1"]') || css.includes('.tp-race-car-canvas'),
      'styles.css must define styling/motion rules for 3D race car canvas'
    )

    const reducedMotionBlocks = extractAllCssBlocksByHeader(css, '@media (prefers-reduced-motion: reduce)')
    assert.ok(reducedMotionBlocks.length > 0, 'Missing @media (prefers-reduced-motion: reduce) block')
    const combinedReduced = reducedMotionBlocks.join('\n')
    const disables3DInReduced =
      /(\[data-tp-race-car-canvas="1"\]|\.tp-race-car-canvas)[^{]*\{[^}]*animation:\s*none/s.test(combinedReduced)
    assert.ok(
      disables3DInReduced,
      '@media (prefers-reduced-motion: reduce) must strictly disable 3D car canvas animations (animation: none)'
    )

    const disables3DInAaa =
      /html\[data-tp-theme="aaa"\][^{]*(\[data-tp-race-car-canvas="1"\]|\.tp-race-car-canvas)[^{]*\{[^}]*animation:\s*none/s.test(css)
    assert.ok(
      disables3DInAaa,
      'html[data-tp-theme="aaa"] must strictly disable all 3D car vibration/blink animations (animation: none)'
    )
  })

  test('C4: initBrowserPanel hydrates 3D canvases on 2s push ticks with cache reuse, preserves festive hooks, and opens Live I/O detail on car click', async () => {
    await loadRaceCar3DModule()

    const t0 = Date.UTC(2026, 11, 24, 15, 0, 0)
    const car1 = makeLiveCard({ sessionKey: 'claude:live-3d-1', terminalId: 'term-1', liveOutRate: 64, title: 'Telemetry Sprint' })
    const snap0 = makeSnapshot([car1], [], t0)

    type Listener = (ev: unknown) => void
    const appListeners = new Map<string, Listener[]>()
    const winListeners = new Map<string, Listener[]>()
    const docListeners = new Map<string, Listener[]>()
    const pushHandlers: Array<(s: DashboardSnapshot) => void> = []

    const domCarCanvas = createMockCanvas2D(58, 27, {
      'data-tp-race-car-canvas': '1',
      'data-tp-car-perspective': '3q-3d',
      'data-tp-car-state': 'working',
      'data-tp-car-role': 'main',
      'data-tp-car-slot': '1',
      'data-tp-car-color': '#60a5fa',
      'data-tp-car-braking': '0'
    })
    const domAsphaltCanvas = createMockCanvas2D(360, 46, {
      'data-tp-race-asphalt': '1'
    })

    const runnerNode = {
      dataset: { raceAgentKey: 'claude:live-3d-1', laneIndex: '0', pct: '64' },
      classList: { add: () => {}, remove: () => {}, toggle: () => false, contains: () => false },
      closest(sel: string) {
        return sel.split(',').some((s) => s.trim() === '[data-race-agent-key]') ? runnerNode : null
      },
      querySelector: () => null
    }

    let renderedHtml = ''
    let offscreenCanvasCreated = 0
    const appRoot = {
      get innerHTML() { return renderedHtml },
      set innerHTML(v: string) { renderedHtml = v },
      addEventListener(type: string, fn: Listener) {
        const list = appListeners.get(type) ?? []
        list.push(fn)
        appListeners.set(type, list)
      },
      contains: () => false,
      querySelector(sel: string) {
        if (sel.includes('data-tp-race-asphalt')) return domAsphaltCanvas
        return null
      },
      querySelectorAll(sel: string) {
        if (sel.includes('data-tp-race-car-canvas')) return [domCarCanvas]
        if (sel.includes('data-tp-race-asphalt')) return [domAsphaltCanvas]
        if (sel === '[data-race-agent-key]') return [runnerNode]
        return []
      }
    }

    const prevDoc = (globalThis as Record<string, unknown>).document
    const prevWin = (globalThis as Record<string, unknown>).window
    const prevStorage = (globalThis as Record<string, unknown>).localStorage
    const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
    const prevCaf = (globalThis as Record<string, unknown>).cancelAnimationFrame
    const prevPath2D = (globalThis as Record<string, unknown>).Path2D

    if (typeof prevPath2D === 'undefined') {
      ;(globalThis as Record<string, unknown>).Path2D = class MockPath2D {
        moveTo() {}
        lineTo() {}
        quadraticCurveTo() {}
        bezierCurveTo() {}
        ellipse() {}
        arc() {}
        rect() {}
        roundRect() {}
        closePath() {}
      }
    }

    ;(globalThis as Record<string, unknown>).localStorage = { getItem: () => null, setItem: () => {} }
    ;(globalThis as Record<string, unknown>).requestAnimationFrame = () => 1
    ;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).document = {
      hidden: false,
      activeElement: null,
      documentElement: {
        lang: 'en',
        dataset: {} as Record<string, string>,
        classList: { contains: () => false, toggle: () => false },
        setAttribute: () => {},
        removeAttribute: () => {}
      },
      hasFocus: () => false,
      getElementById: (id: string) => (id === 'app' ? appRoot : null),
      createElement: (tag: string) => {
        if (tag.toLowerCase() === 'canvas') {
          offscreenCanvasCreated++
          return createMockCanvas2D()
        }
        return {}
      },
      addEventListener: (t: string, fn: Listener) => {
        const list = docListeners.get(t) ?? []
        list.push(fn)
        docListeners.set(t, list)
      },
      removeEventListener: () => {}
    }
    ;(globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 2,
      orca: {
        locale: 'en',
        on: () => () => {},
        plugin: {
          request: async (method: string) => {
            if (method === 'dashboard.get') return snap0
            if (method === 'agent.livePoll') return { agent: car1, generatedAt: t0 }
            return null
          },
          on: (event: string, fn: (s: DashboardSnapshot) => void) => {
            if (event === 'dashboard.updated') pushHandlers.push(fn)
            return () => {}
          }
        }
      },
      addEventListener: (t: string, fn: Listener) => {
        const list = winListeners.get(t) ?? []
        list.push(fn)
        winListeners.set(t, list)
      },
      removeEventListener: () => {},
      matchMedia: () => ({ matches: false }),
      getSelection: () => ({ toString: () => '' })
    }

    try {
      initBrowserPanel({ now: () => new Date(2026, 11, 24, 15, 0, 0) })
      assert.ok(pushHandlers.length > 0, 'initBrowserPanel must register dashboard.updated push listener')

      // Initial push tick paints 3D car + asphalt canvases
      pushHandlers.forEach((fn) => fn(snap0))
      assert.ok(renderedHtml.includes('data-tp-race-car-canvas="1"'), 'Live panel must mount 3D car canvas')
      assert.ok(renderedHtml.includes('data-tp-race-asphalt="1"'), 'Live panel must mount asphalt canvas')
      assert.ok(renderedHtml.includes('tp-festive-finish-flake'), 'Christmas festive layer must remain intact')
      assert.ok(
        domCarCanvas.recorder.drawImages >= 1 || domCarCanvas.recorder.drawCallCount >= 1,
        'Initial tick must hydrate/paint the 3D car canvas'
      )
      assert.ok(domAsphaltCanvas.recorder.drawCallCount >= 1, 'Initial tick must hydrate/paint the track asphalt canvas')

      const offscreenAfterTick1 = offscreenCanvasCreated

      // Repeated 2s push ticks with unchanged visual car inputs hit cache with zero errors and no new offscreen bakes
      assert.doesNotThrow(() => {
        pushHandlers.forEach((fn) => fn({ ...snap0, generatedAt: t0 + 2000 }))
        pushHandlers.forEach((fn) => fn({ ...snap0, generatedAt: t0 + 4000 }))
      })
      assert.equal(
        offscreenCanvasCreated,
        offscreenAfterTick1,
        'Repeated 2s ticks with unchanged visual car inputs must hit sprite cache instead of allocating/baking new offscreen canvases'
      )
      assert.ok(renderedHtml.includes('tp-festive-finish-flake'), 'Repeated 2s ticks must not clobber festive hooks')

      // Clicking track car still opens Live I/O detail view
      for (const fn of appListeners.get('click') ?? []) {
        fn({ target: runnerNode, stopPropagation: () => {} })
      }
      assert.ok(renderedHtml.includes('id="tp-live-detail-root"'), 'Clicking track car must open Live I/O detail view')
    } finally {
      for (const fn of winListeners.get('pagehide') ?? []) fn({})
      ;(globalThis as Record<string, unknown>).document = prevDoc
      ;(globalThis as Record<string, unknown>).window = prevWin
      ;(globalThis as Record<string, unknown>).localStorage = prevStorage
      ;(globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf
      ;(globalThis as Record<string, unknown>).cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).Path2D = prevPath2D
    }
  })
})

// =============================================================================
// Area D: Hard Security & Guardrail Static Locks
// =============================================================================

describe('Area D: Hard Security, 0-rAF, Backdrop-Filter, Manifest & 6-Locale i18n Static Locks', () => {
  test('D1: src/panel/race-car-3d.ts exists and forbids innerHTML/outerHTML/insertAdjacentHTML, requestAnimationFrame, local absolute paths & secrets', () => {
    assert.equal(
      fs.existsSync(RACE_CAR_3D_PATH),
      true,
      'src/panel/race-car-3d.ts must exist for static security and 0-rAF audit'
    )
    const src = fs.readFileSync(RACE_CAR_3D_PATH, 'utf8')

    assert.equal(/\binnerHTML\b/.test(src), false, 'race-car-3d.ts must never use innerHTML')
    assert.equal(/\bouterHTML\b/.test(src), false, 'race-car-3d.ts must never use outerHTML')
    assert.equal(/\binsertAdjacentHTML\b/.test(src), false, 'race-car-3d.ts must never use insertAdjacentHTML')
    assert.equal(/\brequestAnimationFrame\s*\(/.test(src), false, 'race-car-3d.ts must enforce 0-rAF (forbid requestAnimationFrame)')
    assert.equal(/\/Users\/|[A-Za-z]:\\/.test(src), false, 'race-car-3d.ts must not contain hardcoded local absolute paths')
    assert.equal(
      /(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{20,}|BEGIN [A-Z ]*PRIVATE KEY)/.test(src),
      false,
      'race-car-3d.ts must not contain hardcoded secrets or API tokens'
    )
  })

  test('D2: src/panel/styles.css forbids transition: all and restricts non-none backdrop-filter strictly to the 4 existing floating overlay selectors', () => {
    const css = fs.readFileSync(STYLES_CSS_PATH, 'utf8')
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')

    assert.equal(/\btransition\s*:\s*all\b/i.test(cssNoComments), false, 'styles.css must never declare transition: all')

    const allowedBackdropTargets = [
      '.tp-nav-sticky',
      '.tp-nav-refract-edge',
      '.tp-theme-menu',
      '.tp-race-tip.tp-race-tip-visible'
    ]
    const ruleRegex = /([^{}]+)\{([^{}]*)\}/g
    let match: RegExpExecArray | null
    while ((match = ruleRegex.exec(cssNoComments)) !== null) {
      const selectorGroup = match[1].trim()
      const body = match[2]
      const activeBackdrops = [...body.matchAll(/(?<![a-z-])backdrop-filter:\s*([^;]+);/g)]
        .map((hit) => hit[1].trim())
        .filter((val) => !val.startsWith('none'))
      if (activeBackdrops.length === 0) continue

      for (const sel of selectorGroup.split(',').map((s) => s.trim())) {
        assert.ok(
          allowedBackdropTargets.some((allowed) => sel.includes(allowed)),
          `Disallowed non-none backdrop-filter outside existing 4 floating overlay selectors: ${sel}`
        )
      }
    }
  })

  test('D3: index.html forbids inline <script>, orca-plugin.json preserves exact 6 capabilities, and 6-locale i18n has zero missing/extra/dead keys', () => {
    // 1) index.html forbids inline <script>
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8')
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    assert.ok(scriptTags.length >= 1, 'index.html must include module script entry')
    for (const [, attrs, body] of scriptTags) {
      assert.match(attrs, /\bsrc\s*=\s*"[^"]+"/, 'Every <script> in index.html must load an external src')
      assert.equal(body.trim(), '', 'index.html must forbid inline <script> bodies')
    }

    // 2) orca-plugin.json preserves exact original 6 capabilities
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      capabilities: Array<{ kind: string }>
    }
    const kinds = manifest.capabilities.map((c) => c.kind)
    assert.deepEqual(kinds, [
      'workspace:read',
      'workspace:write',
      'agent:read',
      'history:read',
      'storage:own',
      'settings:own'
    ])

    // 3) 6-locale i18n parity & zero dead keys
    const locales: readonly SupportedLocale[] = ['zh-TW', 'zh-CN', 'en', 'ja', 'ko', 'cs']
    const enLeaves = collectLeafKeys(getMessages('en'))
    const enSortedKeys = Array.from(enLeaves.keys()).sort()

    for (const loc of locales) {
      const leaves = collectLeafKeys(getMessages(loc))
      assert.deepEqual(
        Array.from(leaves.keys()).sort(),
        enSortedKeys,
        `Locale ${loc} keys must match en 1:1 with zero missing or extra keys`
      )
      for (const [k, v] of leaves.entries()) {
        if (typeof v === 'string') {
          assert.ok(v.trim().length > 0, `Locale ${loc} key ${k} must be non-empty`)
        }
      }
    }

    const i18nSrc = fs.readFileSync(I18N_TS_PATH, 'utf8')
    const ifaceMatch = i18nSrc.match(/export interface UiMessages \{([\s\S]*?)\n\}/)
    assert.ok(ifaceMatch, 'UiMessages interface must exist in src/panel/i18n.ts')
    const topKeys = [...ifaceMatch[1].matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1])
    const panelCorpus = [
      fs.readFileSync(APP_TS_PATH, 'utf8'),
      fs.readFileSync(RACE_TS_PATH, 'utf8'),
      i18nSrc,
      fs.existsSync(RACE_CAR_3D_PATH) ? fs.readFileSync(RACE_CAR_3D_PATH, 'utf8') : ''
    ].join('\n')
    const deadKeys = topKeys.filter((key) => !new RegExp(`\\.${key}\\b`).test(panelCorpus))
    assert.deepEqual(deadKeys, [], `Found unused/dead i18n keys in UiMessages: ${deadKeys.join(', ')}`)
  })
})
