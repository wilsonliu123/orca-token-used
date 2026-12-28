/**
 * Photorealistic 3/4 Elevated Broadcast Perspective 3D F1 Car Renderer (Scheme A).
 *
 * Pure Canvas 2D-PBR offscreen cached rendering (strict 0-rAF):
 * - 3x supersampled HiDPI sprites (`58x27` main car, `30x14` wingman LOD)
 * - 4 perspective wheels, deep-dish alloy rims, Pirelli sidewall rings, ceramic brake rotors
 * - 4x4 micro-twill 2x2 woven carbon fiber on floor, diffuser, front & rear DRS wings
 * - Sculpted metallic monocoque with top lit deck, undercut cavity, softbox clearcoat & arched Halo
 * - 6 visual themes: orca-dark, orca-light, glass-dark, glass-light, terminal, aaa
 * - Bounded LRU sprite cache shared across 2s live ticks for zero redundant offscreen bakes
 */

export type RaceCar3DTheme =
  | 'orca-dark'
  | 'orca-light'
  | 'glass-dark'
  | 'glass-light'
  | 'terminal'
  | 'aaa'

export type RaceCar3DState = 'working' | 'thinking' | 'waiting' | 'blocked'

export interface RaceCar3DDimensions {
  readonly width: number
  readonly height: number
}

export interface RaceCar3DThemePalette {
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

export interface RaceCar3DPaintOptions {
  theme: RaceCar3DTheme | string
  color: string
  state: RaceCar3DState | string
  isWingman?: boolean
  isBraking?: boolean
  dpr?: number
}

export interface TrackAsphalt3DPaintOptions {
  theme: RaceCar3DTheme | string
  width: number
  height: number
  laneCount?: number
  dpr?: number
}

export interface RaceCar3DCacheKeyInput {
  theme: RaceCar3DTheme | string
  color: string
  state: RaceCar3DState | string
  isWingman?: boolean
  isBraking?: boolean
  dpr?: number
  width?: number
  height?: number
}

export interface RaceCar3DSurface {
  width: number
  height: number
  style?: { width?: string; height?: string }
  getContext(type: '2d'): unknown
}

export interface RaceCar3DSpriteCache {
  readonly maxEntries: number
  readonly size: number
  getOrPaint(
    options: RaceCar3DPaintOptions,
    createSurface?: (width: number, height: number) => RaceCar3DSurface
  ): { key: string; surface: RaceCar3DSurface; hit: boolean }
  has(key: string): boolean
  clear(): void
}

export const RACE_CAR_3D_DIMENSIONS: {
  readonly main: RaceCar3DDimensions
  readonly wingman: RaceCar3DDimensions
} = {
  main: { width: 58, height: 27 },
  wingman: { width: 30, height: 14 }
}

export const RACE_CAR_3D_THEMES: readonly RaceCar3DTheme[] = [
  'orca-dark',
  'orca-light',
  'glass-dark',
  'glass-light',
  'terminal',
  'aaa'
]

export const DEFAULT_CAR_3D_CACHE_MAX_ENTRIES = 64

const DEFAULT_FALLBACK_HEX = '#3b82f6'

const SLOT_HEX_BY_THEME: Record<RaceCar3DTheme, readonly string[]> = {
  'orca-dark': [
    '#60a5fa',
    '#fb7185',
    '#fbbf24',
    '#34d399',
    '#c084fc',
    '#22d3ee',
    '#f472b6',
    '#fb923c'
  ],
  'orca-light': [
    '#1d4ed8',
    '#be123c',
    '#a16207',
    '#047857',
    '#7e22ce',
    '#0e7490',
    '#be185d',
    '#c2410c'
  ],
  'glass-dark': [
    '#60a5fa',
    '#fb7185',
    '#fbbf24',
    '#3ee6a8',
    '#c084fc',
    '#22d3ee',
    '#f472b6',
    '#fb923c'
  ],
  'glass-light': [
    '#1d4ed8',
    '#be123c',
    '#9a5805',
    '#047252',
    '#6d28d9',
    '#0c6b86',
    '#b51557',
    '#b83b0a'
  ],
  terminal: [
    '#60a5fa',
    '#fb7185',
    '#fbbf24',
    '#39ff88',
    '#c084fc',
    '#22d3ee',
    '#f472b6',
    '#fb923c'
  ],
  aaa: [
    '#60a5fa',
    '#fda4af',
    '#fde047',
    '#4ade80',
    '#d8b4fe',
    '#22d3ee',
    '#f472b6',
    '#fb923c'
  ]
}

const THEME_PALETTES: Record<RaceCar3DTheme, RaceCar3DThemePalette> = {
  'orca-dark': {
    theme: 'orca-dark',
    isLight: false,
    enableCarbonWeave: true,
    enableShadows: true,
    enableClearcoat: true,
    trackAsphaltBg: '#171c25',
    trackAsphaltStops: ['#141922', '#1b222e', '#121720'],
    kerbPrimary: '#dc2626',
    kerbSecondary: '#e2e8f0',
    wireframeStroke: null,
    wireframeBlockedStroke: null,
    suspensionAccent: '#94a3b8',
    haloAccent: '#1e2530',
    contourStroke: 'rgba(255, 255, 255, 0.22)',
    disableAnimations: false
  },
  'orca-light': {
    theme: 'orca-light',
    isLight: true,
    enableCarbonWeave: true,
    enableShadows: true,
    enableClearcoat: true,
    trackAsphaltBg: '#ced7e3',
    trackAsphaltStops: ['#c7d1df', '#d6dfe9', '#bec9d8'],
    kerbPrimary: '#dc2626',
    kerbSecondary: '#e2e8f0',
    wireframeStroke: null,
    wireframeBlockedStroke: null,
    suspensionAccent: '#64748b',
    haloAccent: '#1e2530',
    contourStroke: 'rgba(15, 23, 42, 0.28)',
    disableAnimations: false
  },
  'glass-dark': {
    theme: 'glass-dark',
    isLight: false,
    enableCarbonWeave: true,
    enableShadows: true,
    enableClearcoat: true,
    trackAsphaltBg: '#121a28',
    trackAsphaltStops: ['#101828', '#172235', '#0e1624'],
    kerbPrimary: '#f43f5e',
    kerbSecondary: '#e0f2fe',
    wireframeStroke: null,
    wireframeBlockedStroke: null,
    suspensionAccent: '#93c5fd',
    haloAccent: '#1e2530',
    contourStroke: 'rgba(219, 234, 254, 0.28)',
    disableAnimations: false
  },
  'glass-light': {
    theme: 'glass-light',
    isLight: true,
    enableCarbonWeave: true,
    enableShadows: true,
    enableClearcoat: true,
    trackAsphaltBg: '#d3deec',
    trackAsphaltStops: ['#cbd7e8', '#dbe5f2', '#c2cfe1'],
    kerbPrimary: '#e11d48',
    kerbSecondary: '#e2e8f0',
    wireframeStroke: null,
    wireframeBlockedStroke: null,
    suspensionAccent: '#475569',
    haloAccent: '#1e2530',
    contourStroke: 'rgba(15, 23, 42, 0.28)',
    disableAnimations: false
  },
  terminal: {
    theme: 'terminal',
    isLight: false,
    enableCarbonWeave: false,
    enableShadows: false,
    enableClearcoat: false,
    trackAsphaltBg: '#050906',
    trackAsphaltStops: ['#050906', '#050906', '#050906'],
    kerbPrimary: '#4ade80',
    kerbSecondary: '#050906',
    wireframeStroke: '#86efac',
    wireframeBlockedStroke: '#ff5a5f',
    suspensionAccent: '#4ade80',
    haloAccent: '#86efac',
    contourStroke: '#86efac',
    disableAnimations: false
  },
  aaa: {
    theme: 'aaa',
    isLight: false,
    enableCarbonWeave: false,
    enableShadows: false,
    enableClearcoat: false,
    trackAsphaltBg: '#000000',
    trackAsphaltStops: ['#000000', '#000000', '#000000'],
    kerbPrimary: '#ffffff',
    kerbSecondary: '#000000',
    wireframeStroke: null,
    wireframeBlockedStroke: null,
    suspensionAccent: '#ffe600',
    haloAccent: '#ffe600',
    contourStroke: '#ffffff',
    disableAnimations: true
  }
}

interface LiveryRamp {
  readonly hex: string
  readonly hi: string
  readonly mid: string
  readonly deep: string
  readonly stripe: string
}

interface Canvas2DLike {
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
  save(): void
  restore(): void
  scale(x: number, y: number): void
  clearRect(x: number, y: number, w: number, h: number): void
  beginPath(): void
  closePath(): void
  clip(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void
  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number
  ): void
  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rot: number,
    sa: number,
    ea: number
  ): void
  arc(x: number, y: number, r: number, sa: number, ea: number): void
  rect(x: number, y: number, w: number, h: number): void
  roundRect?(x: number, y: number, w: number, h: number, r?: number | number[]): void
  fill(): void
  stroke(): void
  fillRect(x: number, y: number, w: number, h: number): void
  strokeRect(x: number, y: number, w: number, h: number): void
  drawImage(img: unknown, dx: number, dy: number, dw?: number, dh?: number): void
  createLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number
  ): { addColorStop(offset: number, color: string): void }
  createRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number
  ): { addColorStop(offset: number, color: string): void }
  createPattern(img: unknown, rep: string): unknown
}

export function resolveRaceCar3DDimensions(isWingman: boolean): RaceCar3DDimensions {
  return isWingman ? RACE_CAR_3D_DIMENSIONS.wingman : RACE_CAR_3D_DIMENSIONS.main
}

export function clampRaceCar3DDpr(dpr: number | undefined | null): number {
  if (dpr === Number.POSITIVE_INFINITY) return 3
  if (dpr === Number.NEGATIVE_INFINITY) return 1
  if (typeof dpr !== 'number' || !Number.isFinite(dpr)) return 2
  if (dpr < 1) return 1
  if (dpr > 3) return 3
  return dpr
}

export function resolveRaceCar3DThemePalette(
  theme: string | undefined | null
): RaceCar3DThemePalette {
  const key = typeof theme === 'string' ? theme.trim().toLowerCase() : ''
  if (
    key === 'orca-dark' ||
    key === 'orca-light' ||
    key === 'glass-dark' ||
    key === 'glass-light' ||
    key === 'terminal' ||
    key === 'aaa'
  ) {
    return THEME_PALETTES[key]
  }
  return THEME_PALETTES['orca-dark']
}

export function resolveRaceCar3DSlotHex(
  theme: RaceCar3DTheme | string,
  slot: number
): string {
  const pal = resolveRaceCar3DThemePalette(theme)
  const list = SLOT_HEX_BY_THEME[pal.theme]
  const safeSlot = Number.isFinite(slot) && slot >= 1 ? Math.floor(slot) : 1
  return list[(safeSlot - 1) % list.length]
}

export function resolveAaaStateBadge(
  state: RaceCar3DState | string
): 'RUN' | 'THK' | 'BLK' | 'IDL' {
  switch (normalizeCarState(state)) {
    case 'working':
      return 'RUN'
    case 'thinking':
      return 'THK'
    case 'blocked':
      return 'BLK'
    case 'waiting':
      return 'IDL'
  }
}

function normalizeCarState(state: string | undefined | null): RaceCar3DState {
  if (state === 'working' || state === 'thinking' || state === 'waiting' || state === 'blocked') {
    return state
  }
  return 'waiting'
}

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(255, Math.round(n)))
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${clampByte(r).toString(16).padStart(2, '0')}${clampByte(g)
    .toString(16)
    .padStart(2, '0')}${clampByte(b).toString(16).padStart(2, '0')}`
}

function parseSafeHexRgb(raw: string | undefined | null): [number, number, number] | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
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
  const mRgb = clean.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[0-9.]+)?\s*\)$/)
  if (mRgb) {
    const r = Number(mRgb[1])
    const g = Number(mRgb[2])
    const b = Number(mRgb[3])
    if (r <= 255 && g <= 255 && b <= 255) return [r, g, b]
  }
  return null
}

function sanitizeColorHex(raw: string | undefined | null): string {
  const rgb = parseSafeHexRgb(raw)
  if (!rgb) return DEFAULT_FALLBACK_HEX
  return rgbToHex(rgb[0], rgb[1], rgb[2])
}

function mixRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number
): string {
  const k = Math.max(0, Math.min(1, t))
  return rgbToHex(
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k
  )
}

function buildLiveryRamp(rawColor: string): LiveryRamp {
  const hex = sanitizeColorHex(rawColor)
  const rgb = parseSafeHexRgb(hex) ?? [59, 130, 246]
  return {
    hex,
    hi: mixRgb(rgb, [255, 255, 255], 0.42),
    mid: mixRgb(rgb, [15, 23, 42], 0.22),
    deep: mixRgb(rgb, [6, 10, 18], 0.62),
    stripe: mixRgb(rgb, [255, 255, 255], 0.72)
  }
}

export function buildRaceCar3DCacheKey(input: RaceCar3DCacheKeyInput): string {
  const pal = resolveRaceCar3DThemePalette(input.theme)
  const color = sanitizeColorHex(input.color)
  const state = normalizeCarState(input.state)
  const isWingman = Boolean(input.isWingman)
  const isBraking = Boolean(input.isBraking)
  const dpr = clampRaceCar3DDpr(input.dpr)
  const defaultDim = resolveRaceCar3DDimensions(isWingman)
  const w =
    typeof input.width === 'number' && Number.isFinite(input.width) && input.width > 0
      ? Math.round(input.width)
      : defaultDim.width
  const h =
    typeof input.height === 'number' && Number.isFinite(input.height) && input.height > 0
      ? Math.round(input.height)
      : defaultDim.height
  return `${pal.theme}|${color}|${state}|${isWingman ? 'w' : 'm'}|${isBraking ? 'b1' : 'b0'}|${dpr}|${w}x${h}`
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const carbonTileCache: { light?: RaceCar3DSurface; dark?: RaceCar3DSurface } = {}

function getCarbonPattern(ctx: Canvas2DLike, isLight: boolean): unknown {
  const key = isLight ? 'light' : 'dark'
  if (!carbonTileCache[key]) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return isLight ? '#1b222e' : '#10141c'
    }
    const tile = document.createElement('canvas') as unknown as RaceCar3DSurface
    tile.width = 4
    tile.height = 4
    const g = tile.getContext('2d') as Canvas2DLike | null
    if (g) {
      g.fillStyle = isLight ? '#1b222e' : '#10141c'
      g.fillRect(0, 0, 4, 4)
      const hi = isLight ? '#364154' : '#272f3d'
      const mid = isLight ? '#242d3b' : '#181e28'
      const lo = isLight ? '#131822' : '#0b0e14'
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const diag = (x + y) % 4
          g.fillStyle = diag === 0 ? hi : diag === 1 ? mid : lo
          g.fillRect(x, y, 1, 1)
        }
      }
    }
    carbonTileCache[key] = tile
  }
  const pat = ctx.createPattern(carbonTileCache[key], 'repeat')
  return pat ?? (isLight ? '#1b222e' : '#10141c')
}

function traceChassisPath(ctx: Canvas2DLike): void {
  ctx.beginPath()
  ctx.moveTo(40, 58)
  ctx.quadraticCurveTo(56, 46, 86, 41)
  ctx.lineTo(106, 39)
  ctx.quadraticCurveTo(116, 44, 134, 48)
  ctx.quadraticCurveTo(174, 54, 218, 67)
  ctx.quadraticCurveTo(224, 70, 220, 74)
  ctx.lineTo(166, 75)
  ctx.quadraticCurveTo(150, 76, 136, 76)
  ctx.lineTo(68, 73)
  ctx.quadraticCurveTo(46, 71, 40, 65)
  ctx.closePath()
}

function traceFrontWingPath(ctx: Canvas2DLike): void {
  ctx.beginPath()
  ctx.moveTo(192, 69)
  ctx.quadraticCurveTo(209, 69.5, 223, 71.5)
  ctx.quadraticCurveTo(228, 76, 227.5, 82)
  ctx.lineTo(196, 85)
  ctx.closePath()
}

function drawRoundedRectPath(
  ctx: Canvas2DLike,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath()
    ctx.roundRect(x, y, w, h, r)
    return
  }
  ctx.beginPath()
  ctx.rect(x, y, w, h)
}

function draw3DFarWheel(
  ctx: Canvas2DLike,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  isAAA: boolean,
  isWingman = false
): void {
  ctx.save()
  if (isAAA) {
    ctx.fillStyle = '#a1a1aa'
  } else {
    const g = ctx.createLinearGradient(cx, cy - ry, cx, cy + ry)
    g.addColorStop(0, '#64748b')
    g.addColorStop(0.28, '#28303e')
    g.addColorStop(1, '#090c11')
    ctx.fillStyle = g
  }
  ctx.beginPath()
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.strokeStyle = isAAA ? '#ffffff' : 'rgba(148, 163, 184, 0.55)'
  ctx.lineWidth = isAAA ? (isWingman ? 3.4 : 2.2) : 1.2
  ctx.stroke()
  ctx.restore()
}

function draw3DNearWheel(
  ctx: Canvas2DLike,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  depth: number,
  accentColor: string,
  isLight: boolean,
  isAAA: boolean,
  isWingman: boolean,
  isBraking: boolean
): void {
  ctx.save()

  // 1. 3D Extruded Rubber Tire Tread Barrel
  if (isAAA) {
    ctx.fillStyle = '#d4d4d8'
  } else {
    const treadG = ctx.createLinearGradient(cx - depth, cy - ry - depth * 0.5, cx, cy + ry)
    treadG.addColorStop(0, '#6d788c')
    treadG.addColorStop(0.22, '#323a4a')
    treadG.addColorStop(0.56, '#171c25')
    treadG.addColorStop(1, '#06080c')
    ctx.fillStyle = treadG
  }
  ctx.beginPath()
  ctx.ellipse(cx - depth * 0.55, cy - depth * 0.45, rx + 0.6, ry + 0.35, -0.06, 0, Math.PI * 2)
  ctx.fill()
  if (isAAA) {
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = isWingman ? 3.8 : 2.4
    ctx.stroke()
  } else {
    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.72)' : 'rgba(148, 163, 184, 0.34)'
    ctx.lineWidth = 1.0
    ctx.stroke()
    if (!isWingman) {
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)'
      ctx.lineWidth = 1.65
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.ellipse(
        cx - depth * 0.52,
        cy - depth * 0.42,
        rx * 0.92,
        ry * 0.9,
        -0.06,
        -Math.PI * 0.88,
        -Math.PI * 0.24
      )
      ctx.stroke()
    }
  }

  // 2. Near Rubber Sidewall Face
  if (isAAA) {
    ctx.fillStyle = '#71717a'
  } else {
    const faceG = ctx.createRadialGradient(cx - 3.5, cy - 4.5, 2, cx, cy, rx)
    faceG.addColorStop(0, '#313948')
    faceG.addColorStop(0.62, '#161b23')
    faceG.addColorStop(1, '#090c10')
    ctx.fillStyle = faceG
  }
  ctx.beginPath()
  ctx.ellipse(cx, cy, rx * 0.94, ry * 0.94, 0, 0, Math.PI * 2)
  ctx.fill()
  if (isAAA) {
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2.2
    ctx.stroke()
  } else {
    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.65)' : 'rgba(148, 163, 184, 0.36)'
    ctx.lineWidth = 0.95
    ctx.stroke()
  }

  // 3. Colored Pirelli Compound Sidewall Ring
  ctx.strokeStyle = isAAA ? '#000000' : accentColor
  ctx.lineWidth = isAAA ? 2.2 : 1.8
  ctx.beginPath()
  ctx.ellipse(cx, cy, rx * 0.72, ry * 0.72, 0, 0, Math.PI * 2)
  ctx.stroke()

  // 4. Deep-Dish Alloy Wheel Rim Cavity
  const rimRx = rx * 0.54
  const rimRy = ry * 0.54
  if (isAAA) {
    ctx.fillStyle = isBraking ? '#ff6b35' : '#000000'
  } else {
    const dishG = ctx.createRadialGradient(cx + 1.5, cy + 1.5, 1, cx, cy, rimRx)
    dishG.addColorStop(0, isBraking ? '#ff6b35' : isLight ? '#05070b' : '#0b0e14')
    dishG.addColorStop(0.55, isBraking ? '#b91c1c' : isLight ? '#111622' : '#181f2b')
    dishG.addColorStop(1, isLight ? '#334155' : '#475569')
    ctx.fillStyle = dishG
  }
  ctx.beginPath()
  ctx.ellipse(cx, cy, rimRx, rimRy, 0, 0, Math.PI * 2)
  ctx.fill()

  // 5. Ceramic Brake Disc + Brembo Caliper peeking inside rim (main car LOD only)
  if (!isWingman && !isAAA) {
    ctx.fillStyle = isBraking ? '#fb923c' : isLight ? 'rgba(148, 163, 184, 0.48)' : 'rgba(148, 163, 184, 0.35)'
    ctx.beginPath()
    ctx.ellipse(cx - 0.8, cy, rimRx * 0.72, rimRy * 0.72, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = isBraking ? '#fef08a' : isLight ? '#dc2626' : '#ef4444'
    ctx.lineWidth = isLight ? 2.3 : 2.0
    ctx.beginPath()
    ctx.ellipse(cx - 0.8, cy, rimRx * 0.76, rimRy * 0.76, 0, -0.7, 0.7)
    ctx.stroke()
  }

  // 6. Metallic Multi-Spoke BBS Wheel Spokes + Machined Lip + Center Lock Nut
  if (!isWingman) {
    ctx.strokeStyle = isAAA ? '#ffe600' : '#cbd5e1'
    ctx.lineWidth = isAAA ? 1.8 : 1.15
    for (let i = 0; i < 6; i++) {
      const ang = (i * Math.PI) / 3 + 0.25
      ctx.beginPath()
      ctx.moveTo(cx, cy)
      ctx.lineTo(cx + Math.cos(ang) * rimRx * 0.92, cy + Math.sin(ang) * rimRy * 0.92)
      ctx.stroke()
    }
  }
  ctx.strokeStyle = isAAA ? '#ffffff' : '#e2e8f0'
  ctx.lineWidth = 1.2
  ctx.beginPath()
  ctx.ellipse(cx, cy, rimRx, rimRy, 0, 0, Math.PI * 2)
  ctx.stroke()

  ctx.fillStyle = isAAA ? '#ffe600' : accentColor
  ctx.beginPath()
  ctx.arc(cx, cy, 2.2, 0, Math.PI * 2)
  ctx.fill()

  ctx.restore()
}

function drawTerminal3DPerspective(
  ctx: Canvas2DLike,
  carState: RaceCar3DState,
  palette: RaceCar3DThemePalette,
  isWingman: boolean,
  isBraking: boolean
): void {
  const strokeMain =
    carState === 'blocked'
      ? (palette.wireframeBlockedStroke ?? '#ff5a5f')
      : (palette.wireframeStroke ?? '#86efac')
  const strokeSub = carState === 'blocked' ? '#ff5a5f' : isWingman ? '#86efac' : '#4ade80'
  const wMul = isWingman ? 2.15 : 1

  ctx.shadowBlur = 0
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  // Crisp vector speed streaks for working state (zero blur)
  if (carState === 'working' && !isBraking) {
    ctx.strokeStyle = strokeSub
    ctx.lineWidth = 1.6 * wMul
    ctx.beginPath()
    ctx.moveTo(4, 58)
    ctx.lineTo(22, 58)
    ctx.moveTo(10, 64)
    ctx.lineTo(26, 64)
    ctx.stroke()
  }

  // Far wheels
  ctx.strokeStyle = strokeSub
  ctx.lineWidth = 1.8 * wMul
  ctx.beginPath()
  ctx.ellipse(57, 47, 13, 10, 0, 0, Math.PI * 2)
  ctx.stroke()
  ctx.beginPath()
  ctx.ellipse(167, 51, 12, 9, 0, 0, Math.PI * 2)
  ctx.stroke()

  // Rear wing wireframe
  ctx.strokeStyle = strokeMain
  ctx.lineWidth = 2.1 * wMul
  ctx.strokeRect(23, 25, 22, 16)
  ctx.strokeRect(27, 39, 22, 21)

  // Monocoque wireframe
  ctx.fillStyle = '#050906'
  ctx.beginPath()
  ctx.moveTo(40, 58)
  ctx.quadraticCurveTo(56, 46, 106, 39)
  ctx.quadraticCurveTo(155, 50, 220, 69)
  ctx.lineTo(220, 74)
  ctx.lineTo(68, 73)
  ctx.lineTo(40, 65)
  ctx.closePath()
  ctx.fill()
  ctx.stroke()

  // Helmet + arched 3D Halo + T-Cam vector marker
  ctx.beginPath()
  ctx.ellipse(119, 49, 8, 7, 0, 0, Math.PI * 2)
  ctx.stroke()
  if (!isWingman) {
    ctx.beginPath()
    ctx.moveTo(108, 45)
    ctx.quadraticCurveTo(126, 39, 141, 54)
    ctx.stroke()
    if (carState === 'thinking') {
      // Crisp vector T-cam beacon bracket (zero raster blur)
      ctx.strokeStyle = '#5ce1ff'
      ctx.lineWidth = 2.0
      ctx.strokeRect(100, 31, 9, 4)
      ctx.strokeStyle = strokeMain
    }
  }

  // Near wheels (pure phosphor wireframe — vector cross-hatch on braking, zero red blur)
  const wheels: ReadonlyArray<readonly [number, number, number]> = [
    [66, 73, 15],
    [176, 76, 13.5]
  ]
  for (const [cx, cy, r] of wheels) {
    ctx.fillStyle = '#050906'
    ctx.lineWidth = 2.1 * wMul
    ctx.beginPath()
    ctx.ellipse(cx, cy, r, r * 0.88, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    ctx.strokeStyle = strokeSub
    ctx.lineWidth = 1.6 * wMul
    ctx.beginPath()
    ctx.ellipse(cx, cy, r * 0.52, r * 0.46, 0, 0, Math.PI * 2)
    ctx.stroke()
    if (isBraking && !isWingman) {
      ctx.beginPath()
      ctx.moveTo(cx - r * 0.35, cy - r * 0.3)
      ctx.lineTo(cx + r * 0.35, cy + r * 0.3)
      ctx.moveTo(cx + r * 0.35, cy - r * 0.3)
      ctx.lineTo(cx - r * 0.35, cy + r * 0.3)
      ctx.stroke()
    }
    ctx.strokeStyle = strokeMain
  }

  // Front wing wireframe
  ctx.lineWidth = 2.1 * wMul
  ctx.beginPath()
  ctx.moveTo(194, 70)
  ctx.lineTo(225, 72)
  ctx.lineTo(227, 85)
  ctx.lineTo(195, 85)
  ctx.closePath()
  ctx.fill()
  ctx.stroke()

  // Crisp vector blocked barrier bars
  if (carState === 'blocked' && !isWingman) {
    ctx.strokeStyle = '#ff5a5f'
    ctx.lineWidth = 2.2
    ctx.strokeRect(231, 61, 5, 22)
  }

  // Sharp vector FIA rear box (no glow)
  ctx.fillStyle = carState === 'blocked' ? '#ff5a5f' : isBraking ? '#86efac' : strokeSub
  ctx.fillRect(36, 61, 4.2, 6.2)
}

function draw3DF1CarPerspective(
  ctx: Canvas2DLike,
  liv: LiveryRamp,
  carState: RaceCar3DState,
  palette: RaceCar3DThemePalette,
  isWingman: boolean,
  isBraking: boolean
): void {
  const isLight = palette.isLight
  const isTerm = palette.theme === 'terminal'
  const isAAA = palette.theme === 'aaa'

  ctx.save()

  if (isTerm) {
    drawTerminal3DPerspective(ctx, carState, palette, isWingman, isBraking)
    ctx.restore()
    return
  }

  const carbonFill = palette.enableCarbonWeave ? getCarbonPattern(ctx, isLight) : '#18181b'

  // Slight visual idle dim on waiting cars in standard themes (never dims AAA contrast)
  if (carState === 'waiting' && !isAAA) {
    ctx.globalAlpha = 0.84
  }

  // --- 1. MULTI-LAYER GAUSSIAN CONTACT & DIRECTIONAL STUDIO SHADOW ---
  if (palette.enableShadows) {
    ctx.save()
    ctx.shadowColor = isLight ? 'rgba(15, 23, 42, 0.36)' : 'rgba(0, 0, 0, 0.78)'
    ctx.shadowBlur = 13
    ctx.shadowOffsetX = 4
    ctx.shadowOffsetY = 7
    ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.24)' : 'rgba(0, 0, 0, 0.65)'
    ctx.beginPath()
    ctx.ellipse(122, 81, 96, 17, 0.02, 0, Math.PI * 2)
    ctx.fill()

    ctx.shadowBlur = 5
    ctx.shadowOffsetX = 1
    ctx.shadowOffsetY = 2
    ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.45)' : 'rgba(0, 0, 0, 0.88)'
    ctx.beginPath()
    ctx.ellipse(120, 80, 74, 10, 0.02, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  // --- 2. VOLUMETRIC EXHAUST PLUME & TITANIUM SKID SPARKS (working & not braking) ---
  if (carState === 'working' && !isBraking && !isAAA) {
    ctx.save()
    const exOut = ctx.createLinearGradient(42, 62, 2, 62)
    exOut.addColorStop(0, 'rgba(251, 146, 60, 0.92)')
    exOut.addColorStop(0.45, 'rgba(239, 68, 68, 0.45)')
    exOut.addColorStop(1, 'rgba(239, 68, 68, 0)')
    ctx.fillStyle = exOut
    ctx.beginPath()
    ctx.moveTo(42, 57)
    ctx.quadraticCurveTo(22, 59, 4, 63)
    ctx.quadraticCurveTo(22, 67, 42, 68)
    ctx.closePath()
    ctx.fill()

    const exIn = ctx.createLinearGradient(42, 62, 16, 62)
    exIn.addColorStop(0, 'rgba(255, 255, 255, 0.98)')
    exIn.addColorStop(0.5, 'rgba(125, 211, 252, 0.82)')
    exIn.addColorStop(1, 'rgba(56, 189, 248, 0)')
    ctx.fillStyle = exIn
    ctx.beginPath()
    ctx.moveTo(42, 59.5)
    ctx.lineTo(15, 62.5)
    ctx.lineTo(42, 65.5)
    ctx.closePath()
    ctx.fill()

    if (!isWingman) {
      // Crisp aerodynamic slipstream wake streaks differentiating active working speed
      const slipGrad = ctx.createLinearGradient(28, 34, 0, 34)
      slipGrad.addColorStop(0, isLight ? 'rgba(15, 23, 42, 0.34)' : 'rgba(186, 230, 253, 0.52)')
      slipGrad.addColorStop(1, 'rgba(186, 230, 253, 0)')
      ctx.strokeStyle = slipGrad
      ctx.lineWidth = 1.5
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(26, 30)
      ctx.lineTo(3, 30)
      ctx.moveTo(30, 44)
      ctx.lineTo(7, 44)
      ctx.stroke()

      ctx.strokeStyle = 'rgba(254, 240, 138, 0.85)'
      ctx.lineWidth = 1.4
      ctx.lineCap = 'round'
      const sparks: ReadonlyArray<readonly [number, number, number, number]> = [
        [32, 74, 16, 75],
        [27, 77, 11, 79],
        [38, 76, 24, 78]
      ]
      for (const [x1, y1, x2, y2] of sparks) {
        ctx.beginPath()
        ctx.moveTo(x1, y1)
        ctx.lineTo(x2, y2)
        ctx.stroke()
      }
    }
    ctx.restore()
  }

  // --- 3. FAR-SIDE WHEELS (Behind chassis — 3D occlusion depth) ---
  draw3DFarWheel(ctx, 57, 47, 14.5, 11.2, isAAA, isWingman)
  draw3DFarWheel(ctx, 167, 51, 13.0, 10.0, isAAA, isWingman)

  // Far-side front double-wishbone carbon suspension rods
  if (!isWingman) {
    ctx.strokeStyle = isAAA ? palette.suspensionAccent : '#64748b'
    ctx.lineWidth = isAAA ? 2.4 : 1.9
    ctx.beginPath()
    ctx.moveTo(168, 52)
    ctx.lineTo(175, 62)
    ctx.moveTo(161, 51)
    ctx.lineTo(157, 60)
    ctx.stroke()
  }

  // --- 4. FAR HALF OF FRONT WING ---
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(192, 51)
  ctx.quadraticCurveTo(208, 52, 222, 56)
  ctx.lineTo(225, 65)
  ctx.lineTo(194, 62)
  ctx.closePath()
  ctx.fillStyle = carbonFill
  ctx.fill()
  if (isAAA) {
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2
    ctx.stroke()
  } else {
    const fwFarShade = ctx.createLinearGradient(192, 51, 225, 65)
    fwFarShade.addColorStop(0, 'rgba(255,255,255,0.14)')
    fwFarShade.addColorStop(1, 'rgba(0,0,0,0.55)')
    ctx.fillStyle = fwFarShade
    ctx.fill()
  }
  ctx.restore()

  // --- 5. FAR ENDPLATE & RAISED MODERN CURVED REAR WING + DRS FLAP ---
  ctx.save()
  ctx.fillStyle = isAAA ? '#27272a' : liv.deep
  ctx.beginPath()
  ctx.moveTo(23, 25)
  ctx.quadraticCurveTo(33, 23, 44, 25)
  ctx.lineTo(47, 44)
  ctx.lineTo(26, 44)
  ctx.closePath()
  ctx.fill()

  // Twin carbon swan-neck rear wing pylons
  ctx.strokeStyle = isAAA ? palette.suspensionAccent : '#151a22'
  ctx.lineWidth = 3.2
  ctx.beginPath()
  ctx.moveTo(41, 34)
  ctx.quadraticCurveTo(46, 43, 47, 56)
  ctx.moveTo(35, 36)
  ctx.quadraticCurveTo(39, 46, 41, 58)
  ctx.stroke()

  // Curved spoon-profile DRS top airfoil
  if (isAAA) {
    ctx.fillStyle = '#27272a'
  } else {
    const rwGrad = ctx.createLinearGradient(22, 23, 38, 45)
    rwGrad.addColorStop(0, '#4b5563')
    rwGrad.addColorStop(0.28, '#1e2430')
    rwGrad.addColorStop(0.68, '#0e1219')
    rwGrad.addColorStop(1, '#070a0f')
    ctx.fillStyle = rwGrad
  }
  ctx.beginPath()
  ctx.moveTo(22, 26)
  ctx.quadraticCurveTo(33, 24, 44, 26)
  ctx.lineTo(50, 41)
  ctx.quadraticCurveTo(39, 42.5, 27, 42)
  ctx.closePath()
  ctx.fill()

  if (!isAAA && !isWingman) {
    ctx.save()
    ctx.clip()
    ctx.globalAlpha = 0.42
    ctx.fillStyle = carbonFill
    ctx.fillRect(18, 22, 36, 24)
    ctx.restore()
  }

  // Crisp curved top-leading-edge highlight on DRS flap
  ctx.strokeStyle = isAAA ? '#ffffff' : 'rgba(241, 245, 249, 0.78)'
  ctx.lineWidth = isAAA ? 2.2 : 1.3
  ctx.beginPath()
  ctx.moveTo(23, 26.2)
  ctx.quadraticCurveTo(33, 24.4, 44, 26.2)
  ctx.stroke()

  if (!isWingman) {
    ctx.strokeStyle = isAAA ? '#000000' : 'rgba(0,0,0,0.88)'
    ctx.lineWidth = 1.6
    ctx.beginPath()
    ctx.moveTo(24, 33.5)
    ctx.lineTo(46, 33.5)
    ctx.stroke()
  }
  ctx.restore()

  // --- 6. EXPOSED 2x2 WOVEN CARBON VENTURI FLOOR PLANK & DIFFUSER ---
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(36, 67)
  ctx.lineTo(156, 70)
  ctx.lineTo(164, 77)
  ctx.lineTo(150, 81)
  ctx.lineTo(42, 77)
  ctx.closePath()
  ctx.fillStyle = carbonFill
  ctx.fill()
  if (isAAA) {
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2
    ctx.stroke()
  } else {
    const flShade = ctx.createLinearGradient(40, 67, 40, 81)
    flShade.addColorStop(0, 'rgba(0,0,0,0.35)')
    flShade.addColorStop(0.7, 'rgba(0,0,0,0.12)')
    flShade.addColorStop(1, 'rgba(0,0,0,0.55)')
    ctx.fillStyle = flShade
    ctx.fill()
    if (!isWingman) {
      ctx.strokeStyle = 'rgba(203, 213, 225, 0.42)'
      ctx.lineWidth = 1.0
      ctx.beginPath()
      ctx.moveTo(46, 76.8)
      ctx.lineTo(150, 80.5)
      ctx.stroke()
    }
  }
  ctx.restore()

  // --- 7. SCULPTED 3D MONOCOQUE: TOP LIT DECK + SHARK FIN + SIDEPOD UNDERCUT ---
  ctx.save()
  traceChassisPath(ctx)

  if (isAAA) {
    ctx.fillStyle = liv.hex
  } else {
    const bodyGrad = ctx.createLinearGradient(120, 39, 126, 78)
    bodyGrad.addColorStop(0, liv.hi)
    bodyGrad.addColorStop(0.26, liv.hex)
    bodyGrad.addColorStop(0.55, liv.mid)
    bodyGrad.addColorStop(0.84, liv.deep)
    bodyGrad.addColorStop(1, '#090b10')
    ctx.fillStyle = bodyGrad
  }
  ctx.fill()

  ctx.save()
  traceChassisPath(ctx)
  ctx.clip()

  if (palette.enableClearcoat) {
    const topLight = ctx.createLinearGradient(95, 38, 125, 62)
    topLight.addColorStop(0, 'rgba(255, 255, 255, 0.42)')
    topLight.addColorStop(0.45, 'rgba(255, 255, 255, 0.10)')
    topLight.addColorStop(1, 'rgba(255, 255, 255, 0)')
    ctx.fillStyle = topLight
    ctx.fillRect(36, 36, 192, 28)

    const undercut = ctx.createLinearGradient(110, 56, 114, 78)
    undercut.addColorStop(0, 'rgba(0, 0, 0, 0)')
    undercut.addColorStop(0.35, 'rgba(0, 0, 0, 0.44)')
    undercut.addColorStop(0.72, 'rgba(0, 0, 0, 0.62)')
    undercut.addColorStop(1, 'rgba(0, 0, 0, 0.25)')
    ctx.fillStyle = undercut
    ctx.beginPath()
    ctx.moveTo(64, 60)
    ctx.quadraticCurveTo(106, 56, 150, 61)
    ctx.lineTo(152, 79)
    ctx.lineTo(62, 77)
    ctx.closePath()
    ctx.fill()

    // Liquid studio softbox clearcoat reflection ribbon along nose & sidepod shoulder
    const ribbon = ctx.createLinearGradient(58, 46, 212, 68)
    ribbon.addColorStop(0, 'rgba(255, 255, 255, 0.08)')
    ribbon.addColorStop(0.28, 'rgba(255, 255, 255, 0.72)')
    ribbon.addColorStop(0.58, 'rgba(255, 255, 255, 0.88)')
    ribbon.addColorStop(0.88, 'rgba(255, 255, 255, 0.65)')
    ribbon.addColorStop(1, 'rgba(255, 255, 255, 0.08)')
    ctx.strokeStyle = ribbon
    ctx.lineWidth = palette.theme === 'glass-dark' || palette.theme === 'glass-light' ? 3.2 : 2.5
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(68, 54)
    ctx.quadraticCurveTo(114, 51, 152, 57)
    ctx.quadraticCurveTo(186, 61, 214, 68)
    ctx.stroke()

    if (!isWingman) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)'
      ctx.lineWidth = 1.6
      ctx.beginPath()
      ctx.moveTo(56, 49)
      ctx.quadraticCurveTo(80, 42, 105, 40.5)
      ctx.stroke()

      ctx.strokeStyle = liv.stripe
      ctx.globalAlpha = 0.78
      ctx.lineWidth = 2.0
      ctx.beginPath()
      ctx.moveTo(76, 62)
      ctx.quadraticCurveTo(116, 59, 146, 63)
      ctx.stroke()
      ctx.globalAlpha = 1

      ctx.strokeStyle = isLight ? 'rgba(255,255,255,0.48)' : 'rgba(148, 197, 255, 0.34)'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(72, 71.5)
      ctx.quadraticCurveTo(114, 72.5, 148, 72.5)
      ctx.stroke()
    }
  }

  // Recessed dark sidepod radiator intake mouth
  if (!isWingman) {
    ctx.fillStyle = '#06080d'
    ctx.beginPath()
    ctx.moveTo(143, 57.5)
    ctx.quadraticCurveTo(152, 58.5, 151, 65.5)
    ctx.quadraticCurveTo(148, 69.5, 141, 68.5)
    ctx.quadraticCurveTo(139, 62, 143, 57.5)
    ctx.closePath()
    ctx.fill()
    ctx.strokeStyle = isAAA ? '#ffffff' : 'rgba(226, 232, 240, 0.55)'
    ctx.lineWidth = 1.2
    ctx.stroke()

    // Engine cover dark cooling gills (louvers)
    if (!isAAA) {
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.58)'
      ctx.lineWidth = 1.3
      for (let i = 0; i < 4; i++) {
        const gx = 84 + i * 5.2
        ctx.beginPath()
        ctx.moveTo(gx, 49)
        ctx.lineTo(gx - 2.5, 53.5)
        ctx.stroke()
      }
    }
  }

  ctx.restore() // end chassis clip

  traceChassisPath(ctx)
  ctx.strokeStyle = palette.contourStroke
  ctx.lineWidth = isAAA ? (isWingman ? 3.8 : 2.2) : 0.9
  ctx.stroke()

  // Overhead Airbox Roll-Hoop Intake + T-Cam Broadcast Pod
  ctx.fillStyle = '#080b10'
  ctx.beginPath()
  ctx.ellipse(105, 42.5, 4.2, 3.2, -0.15, 0, Math.PI * 2)
  ctx.fill()
  if (!isWingman) {
    ctx.strokeStyle = isAAA ? '#ffffff' : 'rgba(203, 213, 225, 0.55)'
    ctx.lineWidth = 1.1
    ctx.stroke()
  }
  ctx.fillStyle = isAAA ? palette.haloAccent : '#1e293b'
  ctx.fillRect(101.5, 34, 2.6, 5.5)
  ctx.fillStyle = carState === 'thinking' ? '#22d3ee' : isAAA ? palette.haloAccent : '#facc15'
  ctx.fillRect(98.5, 33, 8.6, 2.4)
  ctx.restore()

  // --- 8. RECESSED COCKPIT, GLOSSY 3D HELMET + IRIDIUM VISOR & ARCHED 3D HALO ---
  ctx.save()
  ctx.fillStyle = '#070a0f'
  ctx.beginPath()
  ctx.ellipse(122, 51.5, 16, 6.2, 0.08, 0, Math.PI * 2)
  ctx.fill()

  if (isAAA) {
    ctx.fillStyle = '#ffffff'
  } else {
    const helmGrad = ctx.createRadialGradient(115.5, 45.5, 1.2, 118, 49.5, 9.5)
    helmGrad.addColorStop(0, '#ffffff')
    helmGrad.addColorStop(0.28, '#f1f5f9')
    helmGrad.addColorStop(0.65, '#94a3b8')
    helmGrad.addColorStop(1, '#1e293b')
    ctx.fillStyle = helmGrad
  }
  ctx.beginPath()
  ctx.ellipse(118.5, 49.0, 8.8, 7.6, -0.08, 0, Math.PI * 2)
  ctx.fill()

  if (isAAA) {
    ctx.fillStyle = '#000000'
  } else {
    const visGrad = ctx.createLinearGradient(118, 46, 127, 52)
    visGrad.addColorStop(0, '#0ea5e9')
    visGrad.addColorStop(0.45, '#f59e0b')
    visGrad.addColorStop(0.75, '#ec4899')
    visGrad.addColorStop(1, '#0f172a')
    ctx.fillStyle = visGrad
  }
  ctx.beginPath()
  ctx.moveTo(120, 45.5)
  ctx.quadraticCurveTo(127.5, 46.5, 127.2, 51.2)
  ctx.quadraticCurveTo(124, 52.8, 119.5, 51.6)
  ctx.quadraticCurveTo(121.5, 48.5, 120, 45.5)
  ctx.closePath()
  ctx.fill()

  if (!isAAA && !isWingman) {
    ctx.strokeStyle = 'rgba(255,255,255,0.88)'
    ctx.lineWidth = 1.1
    ctx.beginPath()
    ctx.moveTo(121.5, 46.8)
    ctx.lineTo(125.5, 47.7)
    ctx.stroke()
  }

  // 3D Arched Carbon-Fiber Halo Protection Structure (main car LOD)
  if (!isWingman) {
    if (!isAAA) {
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
      ctx.lineWidth = 3.2
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(110, 48)
      ctx.quadraticCurveTo(126, 46.5, 141, 56.5)
      ctx.stroke()
    }
    ctx.strokeStyle = isAAA ? palette.haloAccent : '#1e2530'
    ctx.lineWidth = isAAA ? 3.2 : 2.9
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(107, 45.5)
    ctx.quadraticCurveTo(125, 39.5, 137.5, 46.5)
    ctx.lineTo(143, 55)
    ctx.moveTo(137.5, 46.5)
    ctx.quadraticCurveTo(126, 51.5, 112, 54.5)
    ctx.stroke()

    ctx.strokeStyle = isAAA ? '#ffffff' : 'rgba(226, 232, 240, 0.85)'
    ctx.lineWidth = 1.05
    ctx.beginPath()
    ctx.moveTo(108, 44.5)
    ctx.quadraticCurveTo(125, 38.7, 137.2, 45.6)
    ctx.stroke()
  }
  ctx.restore()

  // --- 9. NEAR REAR WING ENDPLATE + RECESSED FIA RAIN/BRAKE LED ---
  ctx.save()
  if (isAAA) {
    ctx.fillStyle = liv.hex
  } else {
    const epGrad = ctx.createLinearGradient(25, 38, 36, 62)
    epGrad.addColorStop(0, liv.hi)
    epGrad.addColorStop(0.32, liv.hex)
    epGrad.addColorStop(0.75, liv.mid)
    epGrad.addColorStop(1, liv.deep)
    ctx.fillStyle = epGrad
  }
  ctx.beginPath()
  ctx.moveTo(26, 39)
  ctx.quadraticCurveTo(38, 38, 48, 39.5)
  ctx.lineTo(52, 60.5)
  ctx.quadraticCurveTo(40, 62, 31, 60.5)
  ctx.closePath()
  ctx.fill()
  if (isAAA) {
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2.0
    ctx.stroke()
  } else {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.68)'
    ctx.lineWidth = 1.1
    ctx.beginPath()
    ctx.moveTo(26.5, 39.2)
    ctx.quadraticCurveTo(38, 38.2, 47.5, 39.7)
    ctx.stroke()
  }

  if (!isWingman && !isAAA) {
    ctx.strokeStyle = 'rgba(0,0,0,0.65)'
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.moveTo(31, 45)
    ctx.lineTo(44, 45)
    ctx.moveTo(32, 49)
    ctx.lineTo(44, 49)
    ctx.stroke()
  }

  // FIA Rear Rain / Braking LED (high-contrast housing in light mode + amber thinking cue)
  const ledColor = isBraking
    ? '#ff1e38'
    : carState === 'blocked'
      ? isLight
        ? '#dc2626'
        : '#ef4444'
      : carState === 'working'
        ? isLight
          ? '#0284c7'
          : '#38bdf8'
        : carState === 'thinking'
          ? '#f59e0b'
          : '#64748b'
  ctx.save()
  if (isLight && !isAAA) {
    ctx.fillStyle = '#0f172a'
    ctx.fillRect(35.2, 60.2, 5.8, 7.8)
  }
  if (palette.enableShadows && (isBraking || carState === 'blocked' || carState === 'working' || carState === 'thinking')) {
    ctx.shadowColor = ledColor
    ctx.shadowBlur = isBraking ? 12 : carState === 'thinking' ? 9 : 7
  }
  ctx.fillStyle = ledColor
  ctx.fillRect(36, 61, 4.2, 6.2)
  ctx.restore()
  ctx.restore()

  // --- 10. NEAR DOUBLE-WISHBONE CARBON SUSPENSION & BRAKE DUCTS ---
  if (!isWingman) {
    ctx.strokeStyle = isAAA ? palette.suspensionAccent : '#94a3b8'
    ctx.lineWidth = isAAA ? 2.6 : 2.1
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(164, 66)
    ctx.lineTo(176, 76)
    ctx.moveTo(186, 68)
    ctx.lineTo(176, 76)
    ctx.moveTo(76, 65)
    ctx.lineTo(66, 74)
    ctx.stroke()
  }

  // --- 11. NEAR-SIDE 3D SLICK WHEELS ---
  draw3DNearWheel(ctx, 66, 73, 17.5, 15.2, 7.2, liv.hex, isLight, isAAA, isWingman, isBraking)
  draw3DNearWheel(ctx, 176, 76, 15.8, 13.6, 5.8, liv.hex, isLight, isAAA, isWingman, isBraking)

  // --- 12. NEAR MULTI-ELEMENT 3D FRONT WING + PAINTED DIVEPLANE ENDPLATE ---
  ctx.save()
  traceFrontWingPath(ctx)
  ctx.fillStyle = carbonFill
  ctx.fill()
  if (isAAA) {
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2.2
    ctx.stroke()
  } else {
    const fwShade = ctx.createLinearGradient(196, 69, 218, 85)
    fwShade.addColorStop(0, 'rgba(255,255,255,0.16)')
    fwShade.addColorStop(0.45, 'rgba(15,23,42,0.38)')
    fwShade.addColorStop(1, 'rgba(0,0,0,0.65)')
    ctx.fillStyle = fwShade
    traceFrontWingPath(ctx)
    ctx.fill()
  }

  if (!isWingman) {
    ctx.strokeStyle = isAAA ? palette.haloAccent : 'rgba(226, 232, 240, 0.62)'
    ctx.lineWidth = 1.05
    ctx.beginPath()
    ctx.moveTo(195, 70.2)
    ctx.quadraticCurveTo(210, 70.8, 222.5, 72.2)
    ctx.moveTo(197, 74.8)
    ctx.quadraticCurveTo(211, 75.0, 224.5, 76.0)
    ctx.moveTo(198, 79.4)
    ctx.quadraticCurveTo(212, 79.4, 226.0, 80.2)
    ctx.stroke()
  }

  if (isAAA) {
    ctx.fillStyle = liv.hex
  } else {
    const fepG = ctx.createLinearGradient(194, 74, 196, 87)
    fepG.addColorStop(0, liv.hi)
    fepG.addColorStop(0.4, liv.hex)
    fepG.addColorStop(1, liv.deep)
    ctx.fillStyle = fepG
  }
  ctx.beginPath()
  ctx.moveTo(194, 74.5)
  ctx.quadraticCurveTo(210, 74.5, 224, 80.2)
  ctx.lineTo(225, 86.2)
  ctx.lineTo(194, 86.2)
  ctx.closePath()
  ctx.fill()
  if (isAAA) {
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2.0
    ctx.stroke()
  } else {
    ctx.strokeStyle = 'rgba(255,255,255,0.65)'
    ctx.lineWidth = 1.0
    ctx.beginPath()
    ctx.moveTo(194.5, 74.8)
    ctx.quadraticCurveTo(210, 74.8, 223.5, 80.4)
    ctx.stroke()
  }
  ctx.restore()

  // --- 13. BLOCKED STATE: FRONT TRACK HAZARD CHEVRON CONE ---
  if (carState === 'blocked') {
    ctx.save()
    ctx.fillStyle = isAAA ? '#ff859b' : '#ef4444'
    drawRoundedRectPath(ctx, 231, 61, 5.5, 22, 1.5)
    ctx.fill()
    ctx.strokeStyle = '#000000'
    ctx.lineWidth = 1.8
    ctx.beginPath()
    ctx.moveTo(231.5, 65)
    ctx.lineTo(236, 69)
    ctx.moveTo(231.5, 72)
    ctx.lineTo(236, 76)
    ctx.moveTo(231.5, 79)
    ctx.lineTo(236, 82)
    ctx.stroke()
    ctx.restore()
  }

  ctx.restore()
}

function canPaintRaceCar3DContext(ctx: Canvas2DLike | null): ctx is Canvas2DLike {
  return (
    ctx !== null &&
    typeof ctx.save === 'function' &&
    typeof ctx.restore === 'function' &&
    typeof ctx.scale === 'function' &&
    typeof ctx.clearRect === 'function' &&
    typeof ctx.beginPath === 'function' &&
    typeof ctx.moveTo === 'function' &&
    typeof ctx.lineTo === 'function' &&
    typeof ctx.quadraticCurveTo === 'function' &&
    typeof ctx.ellipse === 'function' &&
    typeof ctx.fill === 'function' &&
    typeof ctx.stroke === 'function' &&
    typeof ctx.createLinearGradient === 'function' &&
    typeof ctx.createRadialGradient === 'function'
  )
}

export function paintRaceCar3D(
  canvas: RaceCar3DSurface,
  options: RaceCar3DPaintOptions
): { width: number; height: number; dpr: number; cacheKey: string } {
  const palette = resolveRaceCar3DThemePalette(options.theme)
  const isWingman = Boolean(options.isWingman)
  const isBraking = Boolean(options.isBraking)
  const safeState = normalizeCarState(options.state)
  const safeColor = sanitizeColorHex(options.color)
  const dpr = clampRaceCar3DDpr(options.dpr)
  const dim = resolveRaceCar3DDimensions(isWingman)
  const pixelW = Math.round(dim.width * dpr)
  const pixelH = Math.round(dim.height * dpr)

  canvas.width = pixelW
  canvas.height = pixelH
  if (canvas.style) {
    canvas.style.width = `${dim.width}px`
    canvas.style.height = `${dim.height}px`
  }

  const ctx = canvas.getContext('2d') as Canvas2DLike | null
  if (canPaintRaceCar3DContext(ctx)) {
    ctx.save()
    ctx.clearRect(0, 0, pixelW, pixelH)
    ctx.scale((dim.width * dpr) / 240, (dim.height * dpr) / 110)
    const livery = buildLiveryRamp(safeColor)
    draw3DF1CarPerspective(ctx, livery, safeState, palette, isWingman, isBraking)
    ctx.restore()
  }

  const cacheKey = buildRaceCar3DCacheKey({
    theme: palette.theme,
    color: safeColor,
    state: safeState,
    isWingman,
    isBraking,
    dpr,
    width: dim.width,
    height: dim.height
  })
  return { width: dim.width, height: dim.height, dpr, cacheKey }
}

function drawChamferedKerbStrip(
  ctx: Canvas2DLike,
  y: number,
  w: number,
  h: number,
  primary: string,
  secondary: string,
  isAAA: boolean,
  isTerm: boolean,
  isLight = false
): void {
  if (isAAA) {
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, y, w, h)
    return
  }
  if (isTerm) {
    ctx.fillStyle = primary
    for (let x = 0; x < w; x += 14) {
      ctx.fillRect(x, y, 8, h)
    }
    return
  }
  const segW = 11
  let idx = 0
  for (let x = -4; x < w + segW; x += segW) {
    ctx.fillStyle = idx % 2 === 0 ? primary : secondary
    ctx.beginPath()
    ctx.moveTo(x + 2, y)
    ctx.lineTo(x + segW + 2, y)
    ctx.lineTo(x + segW, y + h)
    ctx.lineTo(x, y + h)
    ctx.closePath()
    ctx.fill()
    if (isLight && idx % 2 !== 0) {
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.24)'
      ctx.lineWidth = 0.6
      ctx.stroke()
    }
    idx++
  }
  ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.55)' : 'rgba(255, 255, 255, 0.28)'
  ctx.fillRect(0, y, w, 0.75)
  ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.32)' : 'rgba(0, 0, 0, 0.42)'
  ctx.fillRect(0, y + h - 0.75, w, 0.75)
}

export function paintTrackAsphalt3D(
  canvas: RaceCar3DSurface,
  options: TrackAsphalt3DPaintOptions
): { width: number; height: number; dpr: number } {
  const palette = resolveRaceCar3DThemePalette(options.theme)
  const dpr = clampRaceCar3DDpr(options.dpr)
  const w = Math.max(
    1,
    Math.round(typeof options.width === 'number' && Number.isFinite(options.width) ? options.width : 360)
  )
  const h = Math.max(
    1,
    Math.round(typeof options.height === 'number' && Number.isFinite(options.height) ? options.height : 120)
  )
  const laneCount =
    typeof options.laneCount === 'number' && Number.isFinite(options.laneCount) && options.laneCount >= 1
      ? Math.min(16, Math.floor(options.laneCount))
      : 4

  const pixelW = Math.round(w * dpr)
  const pixelH = Math.round(h * dpr)
  canvas.width = pixelW
  canvas.height = pixelH

  const ctx = canvas.getContext('2d') as Canvas2DLike | null
  if (!ctx) {
    return { width: w, height: h, dpr }
  }

  ctx.save()
  ctx.clearRect(0, 0, pixelW, pixelH)
  ctx.scale(dpr, dpr)
  ctx.shadowBlur = 0

  if (palette.theme === 'terminal') {
    ctx.fillStyle = palette.trackAsphaltBg
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = 'rgba(74, 222, 128, 0.09)'
    ctx.lineWidth = 1
    for (let x = 0; x < w; x += 18) {
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, h)
      ctx.stroke()
    }
    drawChamferedKerbStrip(ctx, 0, w, 2, palette.kerbPrimary, palette.kerbSecondary, false, true)
    drawChamferedKerbStrip(
      ctx,
      Math.max(0, h - 2),
      w,
      2,
      palette.kerbPrimary,
      palette.kerbSecondary,
      false,
      true
    )
    ctx.restore()
    return { width: w, height: h, dpr }
  }

  if (palette.theme === 'aaa') {
    ctx.fillStyle = '#000000'
    ctx.fillRect(0, 0, w, h)
    drawChamferedKerbStrip(ctx, 0, w, 2, '#ffffff', '#000000', true, false)
    drawChamferedKerbStrip(ctx, Math.max(0, h - 2), w, 2, '#ffffff', '#000000', true, false)
    ctx.restore()
    return { width: w, height: h, dpr }
  }

  // Base racing asphalt gradient with stadium light sweep
  const baseGrad = ctx.createLinearGradient(0, 0, 0, h)
  baseGrad.addColorStop(0, palette.trackAsphaltStops[0])
  baseGrad.addColorStop(0.5, palette.trackAsphaltStops[1])
  baseGrad.addColorStop(1, palette.trackAsphaltStops[2])
  ctx.fillStyle = baseGrad
  ctx.fillRect(0, 0, w, h)

  // Subtle dark rubber racing-line grooves per lane
  for (let i = 0; i < laneCount; i++) {
    const cy = ((i + 0.5) / laneCount) * h
    const bandHalf = Math.min(12, Math.max(5, h / (laneCount * 2.4)))
    const g = ctx.createLinearGradient(0, cy - bandHalf, 0, cy + bandHalf)
    g.addColorStop(0, 'rgba(0, 0, 0, 0)')
    g.addColorStop(0.5, palette.isLight ? 'rgba(15, 23, 42, 0.065)' : 'rgba(0, 0, 0, 0.22)')
    g.addColorStop(1, 'rgba(0, 0, 0, 0)')
    ctx.fillStyle = g
    ctx.fillRect(0, cy - bandHalf, w, bandHalf * 2)
  }

  // Deterministic procedural aggregate asphalt micro-grain stone texture
  const rand = mulberry32(3319)
  const grainCount = Math.min(1600, Math.max(80, Math.round((w * h) / 28)))
  for (let i = 0; i < grainCount; i++) {
    const gx = rand() * w
    const gy = rand() * h
    const bright = rand() > 0.52
    ctx.fillStyle = bright
      ? palette.isLight
        ? 'rgba(255, 255, 255, 0.22)'
        : 'rgba(255, 255, 255, 0.055)'
      : palette.isLight
        ? 'rgba(15, 23, 42, 0.10)'
        : 'rgba(0, 0, 0, 0.18)'
    ctx.fillRect(gx, gy, 1, 1)
  }

  // 3D beveled red/white F1 chamfered curbs along top and bottom borders
  const kerbH = h >= 44 ? 2.5 : 2
  drawChamferedKerbStrip(ctx, 0, w, kerbH, palette.kerbPrimary, palette.kerbSecondary, false, false, palette.isLight)
  drawChamferedKerbStrip(
    ctx,
    Math.max(0, h - kerbH),
    w,
    kerbH,
    palette.kerbPrimary,
    palette.kerbSecondary,
    false,
    false,
    palette.isLight
  )

  ctx.restore()
  return { width: w, height: h, dpr }
}

function createDefaultOffscreenSurface(width: number, height: number): RaceCar3DSurface {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas') as unknown as RaceCar3DSurface
    c.width = width
    c.height = height
    return c
  }
  return {
    width,
    height,
    getContext: () => null
  }
}

export function createRaceCar3DSpriteCache(
  maxEntries: number = DEFAULT_CAR_3D_CACHE_MAX_ENTRIES
): RaceCar3DSpriteCache {
  const limit =
    Number.isFinite(maxEntries) && maxEntries >= 1
      ? Math.floor(maxEntries)
      : DEFAULT_CAR_3D_CACHE_MAX_ENTRIES
  const entries = new Map<string, RaceCar3DSurface>()

  return {
    get maxEntries() {
      return limit
    },
    get size() {
      return entries.size
    },
    getOrPaint(
      options: RaceCar3DPaintOptions,
      createSurface?: (width: number, height: number) => RaceCar3DSurface
    ) {
      const key = buildRaceCar3DCacheKey(options)
      const existing = entries.get(key)
      if (existing) {
        entries.delete(key)
        entries.set(key, existing)
        return { key, surface: existing, hit: true }
      }

      const dpr = clampRaceCar3DDpr(options.dpr)
      const dim = resolveRaceCar3DDimensions(Boolean(options.isWingman))
      const pixelW = Math.round(dim.width * dpr)
      const pixelH = Math.round(dim.height * dpr)
      const surface = createSurface
        ? createSurface(pixelW, pixelH)
        : createDefaultOffscreenSurface(pixelW, pixelH)
      paintRaceCar3D(surface, options)

      while (entries.size >= limit) {
        const oldestKey = entries.keys().next().value
        if (oldestKey === undefined) break
        entries.delete(oldestKey)
      }
      entries.set(key, surface)
      return { key, surface, hit: false }
    },
    has(key: string) {
      return entries.has(key)
    },
    clear() {
      entries.clear()
    }
  }
}

interface HydrateCanvasNode extends RaceCar3DSurface {
  dataset?: Record<string, string | undefined>
  parentElement?: { getBoundingClientRect?(): { width: number; height: number } } | null
  getAttribute?(name: string): string | null
  setAttribute?(name: string, value: string): void
  getBoundingClientRect?(): { width: number; height: number }
}

interface HydrateRootLike {
  querySelector?(selector: string): unknown
  querySelectorAll?(selector: string): Iterable<unknown> | ArrayLike<unknown>
}

function readNodeAttr(node: HydrateCanvasNode, attr: string, dataKey: string): string | null {
  if (typeof node.getAttribute === 'function') {
    const val = node.getAttribute(attr)
    if (val !== null && val !== undefined) return val
  }
  const ds = node.dataset?.[dataKey]
  return typeof ds === 'string' ? ds : null
}

function resolveAsphaltCssSize(
  node: HydrateCanvasNode,
  dpr: number
): { width: number; height: number } {
  const prevCssW = Number.parseFloat(
    readNodeAttr(node, 'data-tp-asphalt-css-w', 'tpAsphaltCssW') ?? ''
  )
  const prevCssH = Number.parseFloat(
    readNodeAttr(node, 'data-tp-asphalt-css-h', 'tpAsphaltCssH') ?? ''
  )
  const attrH = Number.parseFloat(readNodeAttr(node, 'data-tp-stage-height', 'tpStageHeight') ?? '')
  const parentRect =
    typeof node.parentElement?.getBoundingClientRect === 'function'
      ? node.parentElement.getBoundingClientRect()
      : null
  const selfRect =
    typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
  const rect =
    parentRect && Number.isFinite(parentRect.width) && parentRect.width > 0 ? parentRect : selfRect

  let w = rect && Number.isFinite(rect.width) && rect.width > 0 ? rect.width : node.width || 360
  let h =
    rect && Number.isFinite(rect.height) && rect.height > 0
      ? rect.height
      : Number.isFinite(attrH) && attrH > 0
        ? attrH
        : node.height || 120

  // Guard against mock canvases whose getBoundingClientRect() mirrors pixel width/height
  if (
    !parentRect &&
    Number.isFinite(prevCssW) &&
    prevCssW > 0 &&
    Math.abs(node.width - Math.round(prevCssW * dpr)) <= 1 &&
    Math.abs(w - node.width) <= 1 &&
    dpr > 1
  ) {
    w = prevCssW
  }
  if (
    !parentRect &&
    Number.isFinite(prevCssH) &&
    prevCssH > 0 &&
    Math.abs(node.height - Math.round(prevCssH * dpr)) <= 1 &&
    Math.abs(h - node.height) <= 1 &&
    dpr > 1
  ) {
    h = prevCssH
  }
  return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) }
}

export function hydrateRaceTrack3DCanvases(
  root: unknown,
  options: { theme: RaceCar3DTheme | string; dpr?: number; cache?: RaceCar3DSpriteCache }
): { paintedCars: number; cacheHits: number; paintedAsphalt: boolean } {
  if (!root || typeof root !== 'object') {
    return { paintedCars: 0, cacheHits: 0, paintedAsphalt: false }
  }
  const host = root as HydrateRootLike
  const palette = resolveRaceCar3DThemePalette(options.theme)
  const dpr = clampRaceCar3DDpr(options.dpr)

  let paintedAsphalt = false
  const asphaltNodes: HydrateCanvasNode[] = []
  if (typeof host.querySelectorAll === 'function') {
    for (const item of Array.from(host.querySelectorAll('[data-tp-race-asphalt="1"]'))) {
      if (item && typeof (item as HydrateCanvasNode).getContext === 'function') {
        asphaltNodes.push(item as HydrateCanvasNode)
      }
    }
  } else if (typeof host.querySelector === 'function') {
    const single = host.querySelector('[data-tp-race-asphalt="1"]') as HydrateCanvasNode | null
    if (single && typeof single.getContext === 'function') {
      asphaltNodes.push(single)
    }
  }

  for (const asphaltCanvas of asphaltNodes) {
    const { width, height } = resolveAsphaltCssSize(asphaltCanvas, dpr)
    const laneCountRaw = Number.parseInt(
      readNodeAttr(asphaltCanvas, 'data-tp-lane-count', 'tpLaneCount') ?? '',
      10
    )
    const laneCount = Number.isFinite(laneCountRaw) && laneCountRaw > 0 ? laneCountRaw : 4
    const asphaltKey = `${palette.theme}|${width}x${height}|${laneCount}|${dpr}`
    const prevKey = readNodeAttr(asphaltCanvas, 'data-tp-asphalt-key', 'tpAsphaltKey')
    if (prevKey !== asphaltKey) {
      paintTrackAsphalt3D(asphaltCanvas, {
        theme: palette.theme,
        width,
        height,
        laneCount,
        dpr
      })
      if (typeof asphaltCanvas.setAttribute === 'function') {
        asphaltCanvas.setAttribute('data-tp-asphalt-key', asphaltKey)
        asphaltCanvas.setAttribute('data-tp-asphalt-css-w', String(width))
        asphaltCanvas.setAttribute('data-tp-asphalt-css-h', String(height))
      }
    }
    paintedAsphalt = true
  }

  let paintedCars = 0
  let cacheHits = 0
  const carNodes: HydrateCanvasNode[] = []
  if (typeof host.querySelectorAll === 'function') {
    for (const item of Array.from(host.querySelectorAll('[data-tp-race-car-canvas="1"]'))) {
      if (item && typeof (item as HydrateCanvasNode).getContext === 'function') {
        carNodes.push(item as HydrateCanvasNode)
      }
    }
  }

  for (const carCanvas of carNodes) {
    const rawState = readNodeAttr(carCanvas, 'data-tp-car-state', 'tpCarState') ?? 'working'
    const role = readNodeAttr(carCanvas, 'data-tp-car-role', 'tpCarRole') ?? 'main'
    const isWingman = role === 'wingman'
    const brakingAttr = readNodeAttr(carCanvas, 'data-tp-car-braking', 'tpCarBraking')
    const isBraking = brakingAttr === '1' || brakingAttr === 'true'
    const slotRaw = Number.parseInt(
      readNodeAttr(carCanvas, 'data-tp-car-slot', 'tpCarSlot') ?? '1',
      10
    )
    const slot = Number.isFinite(slotRaw) && slotRaw >= 1 ? slotRaw : 1
    const autoColor = readNodeAttr(carCanvas, 'data-tp-car-color-auto', 'tpCarColorAuto') === '1'
    const rawColor = autoColor
      ? resolveRaceCar3DSlotHex(palette.theme, slot)
      : (readNodeAttr(carCanvas, 'data-tp-car-color', 'tpCarColor') ??
        resolveRaceCar3DSlotHex(palette.theme, slot))

    const paintOpts: RaceCar3DPaintOptions = {
      theme: palette.theme,
      color: rawColor,
      state: rawState,
      isWingman,
      isBraking,
      dpr
    }

    if (options.cache) {
      const dim = resolveRaceCar3DDimensions(isWingman)
      const targetW = Math.round(dim.width * dpr)
      const targetH = Math.round(dim.height * dpr)
      const entry = options.cache.getOrPaint(paintOpts)
      if (entry.hit) cacheHits++

      const prevPaintedKey = readNodeAttr(carCanvas, 'data-tp-car-painted-key', 'tpCarPaintedKey')
      if (
        prevPaintedKey !== entry.key ||
        carCanvas.width !== targetW ||
        carCanvas.height !== targetH
      ) {
        carCanvas.width = targetW
        carCanvas.height = targetH
        const ctx = carCanvas.getContext('2d') as Canvas2DLike | null
        if (ctx && typeof ctx.drawImage === 'function') {
          if (typeof ctx.clearRect === 'function') {
            ctx.clearRect(0, 0, targetW, targetH)
          }
          ctx.drawImage(entry.surface, 0, 0, targetW, targetH)
        }
        if (typeof carCanvas.setAttribute === 'function') {
          carCanvas.setAttribute('data-tp-car-painted-key', entry.key)
        }
      }
      paintedCars++
    } else {
      paintRaceCar3D(carCanvas, paintOpts)
      paintedCars++
    }
  }

  return { paintedCars, cacheHits, paintedAsphalt }
}
