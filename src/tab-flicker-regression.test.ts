import fs from 'node:fs'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  initBrowserPanel,
  THEME_STORAGE_KEY
} from './panel/app'
import type { DashboardSnapshot, LiveAgentCard, PanelTheme, PeriodSummary, ViewTab } from './protocol'

const CSS_PATH = path.join(path.dirname(new URL(import.meta.url).pathname), 'panel/styles.css')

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
  const now = Date.UTC(2026, 11, 25, 10, 0, 0)
  return {
    id: overrides.sessionKey,
    terminalId: 'term-1',
    agent: 'claude',
    providerLabel: 'Anthropic',
    modelLabel: 'claude-sonnet-4-6',
    reasoningLevels: ['high'],
    state: 'working',
    title: 'Tab flicker regression session',
    projectName: 'orca-token-used',
    workspaceName: 'fix-token-pulse-tab-flicker',
    workspacePath: '/repo/orca-token-used',
    botName: 'Atlas',
    updatedAt: now,
    tps: { liveTps: 36, avgTps: 24, peakTps: 50 },
    sparkline: [10, 20, 36],
    outSeries: [0, 10, 25, 36],
    inSeries: [0, 12, 10, 8],
    liveOutRate: 36,
    liveInRate: 8,
    tokens: { input: 5000, output: 1000, reasoning: 0, cacheRead: 1500, cacheWrite: 0, total: 7500, costUsd: 1.25 },
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  const now = overrides.generatedAt ?? Date.UTC(2026, 11, 25, 10, 0, 0)
  return {
    generatedAt: now,
    workspace: {
      id: 'ws-1',
      project: 'orca-token-used',
      name: 'fix-token-pulse-tab-flicker',
      branch: 'wilsonliu123/fix-token-pulse-tab-flicker',
      path: '/repo/orca-token-used'
    },
    pricing: { source: 'online', syncedAt: now - 30_000, modelCount: 150, lastError: null },
    live: {
      tokens: { input: 5000, output: 1000, reasoning: 0, cacheRead: 1500, cacheWrite: 0, total: 7500, costUsd: 1.25 },
      tps: { liveTps: 36, avgTps: 24, peakTps: 50 },
      agents: [makeLiveCard({ sessionKey: 'claude:live-1', updatedAt: now })],
      subagents: []
    },
    sessions: [
      {
        sessionId: 'claude:sess-1',
        agent: 'claude',
        providerLabel: 'Anthropic',
        modelLabel: 'claude-sonnet-4-6',
        reasoningLevels: ['high'],
        title: 'Initial session row',
        projectName: 'orca-token-used',
        workspaceName: 'fix-token-pulse-tab-flicker',
        workspacePath: '/repo/orca-token-used',
        createdAt: now - 120_000,
        updatedAt: now,
        active: false,
        tokens: { input: 4000, output: 800, reasoning: 0, cacheRead: 1000, cacheWrite: 0, total: 5800, costUsd: 0.95 },
        tps: { liveTps: 0, avgTps: 18, peakTps: 24 }
      }
    ],
    sessionsAll: [],
    periods: {
      all: { day: makeEmptyPeriod(), week: makeEmptyPeriod(), month: makeEmptyPeriod() },
      worktree: { day: makeEmptyPeriod(), week: makeEmptyPeriod(), month: makeEmptyPeriod() }
    },
    ...overrides
  }
}

interface MockClassList {
  add: (...tokens: string[]) => void
  remove: (...tokens: string[]) => void
  toggle: (token: string, force?: boolean) => boolean
  contains: (token: string) => boolean
}

interface MockElement {
  tagName: string
  id: string
  className: string
  classList: MockClassList
  attrs: Record<string, string>
  dataset: Record<string, string>
  styleProps: Record<string, string>
  style: Record<string, unknown> & {
    setProperty: (k: string, v: string) => void
    getPropertyValue: (k: string) => string
  }
  innerHTML: string
  textContent: string
  parent: MockElement | null
  children: MockElement[]
  offsetLeft: number
  offsetWidth: number
  scrollTop: number
  focusCalls: number
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  hasAttribute: (name: string) => boolean
  removeAttribute: (name: string) => void
  closest: (selector: string) => MockElement | null
  contains: (node: unknown) => boolean
  querySelector: (selector: string) => MockElement | null
  querySelectorAll: (selector: string) => MockElement[]
  matches: (selector: string) => boolean
  focus: () => void
  blur: () => void
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number }
}

function makeMockElement(
  tagName: string,
  opts: {
    id?: string
    className?: string
    attrs?: Record<string, string>
    innerHTML?: string
    textContent?: string
    offsetLeft?: number
    offsetWidth?: number
    onEvent?: (ev: string) => void
  } = {}
): MockElement {
  const attrs: Record<string, string> = { ...(opts.attrs ?? {}) }
  const classes = new Set<string>(
    (opts.className ?? '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean)
  )
  const dataset: Record<string, string> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      dataset[camel] = v
    }
  }
  const styleProps: Record<string, string> = {}
  const styleTarget: Record<string, unknown> = {
    setProperty(k: string, v: string) {
      styleProps[k] = v
      opts.onEvent?.(`style:${k}=${v}`)
    },
    getPropertyValue(k: string) {
      return styleProps[k] ?? ''
    }
  }
  const style = new Proxy(styleTarget, {
    get(target, prop: string) {
      if (prop in target) return target[prop]
      return styleProps[prop] ?? ''
    },
    set(_target, prop: string, val: string) {
      styleProps[prop] = val
      opts.onEvent?.(`style:${prop}=${val}`)
      return true
    }
  }) as MockElement['style']

  const el: MockElement = {
    tagName: tagName.toUpperCase(),
    id: opts.id ?? '',
    get className() {
      return [...classes].join(' ')
    },
    set className(v: string) {
      classes.clear()
      for (const tok of String(v).split(/\s+/).filter(Boolean)) classes.add(tok)
    },
    classList: {
      add(...tokens: string[]) {
        for (const t of tokens) classes.add(t)
      },
      remove(...tokens: string[]) {
        for (const t of tokens) classes.delete(t)
      },
      toggle(token: string, force?: boolean) {
        const next = force !== undefined ? Boolean(force) : !classes.has(token)
        if (next) classes.add(token)
        else classes.delete(token)
        return next
      },
      contains(token: string) {
        return classes.has(token)
      }
    },
    attrs,
    dataset,
    styleProps,
    style,
    innerHTML: opts.innerHTML ?? '',
    textContent: opts.textContent ?? '',
    parent: null,
    children: [],
    offsetLeft: opts.offsetLeft ?? 0,
    get offsetWidth() {
      opts.onEvent?.(`reflow:${tagName.toLowerCase()}.offsetWidth`)
      return opts.offsetWidth ?? 0
    },
    set offsetWidth(v: number) {
      opts.offsetWidth = v
    },
    scrollTop: 0,
    focusCalls: 0,
    setAttribute(name: string, value: string) {
      attrs[name] = value
      if (name === 'class') {
        classes.clear()
        for (const tok of value.split(/\s+/).filter(Boolean)) classes.add(tok)
      } else if (name === 'id') {
        el.id = value
      } else if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
        dataset[camel] = value
      }
      opts.onEvent?.(`attr:${tagName.toLowerCase()}.${name}=${value}`)
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null
    },
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name)
    },
    removeAttribute(name: string) {
      delete attrs[name]
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
        delete dataset[camel]
      }
      opts.onEvent?.(`attr-del:${tagName.toLowerCase()}.${name}`)
    },
    matches(selector: string): boolean {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
      return parts.some((part) => matchesSimpleSelector(el, part))
    },
    closest(selector: string): MockElement | null {
      let cur: MockElement | null = el
      while (cur) {
        if (cur.matches(selector)) return cur
        cur = cur.parent
      }
      return null
    },
    contains(node: unknown): boolean {
      let cur = node as MockElement | null
      while (cur) {
        if (cur === el) return true
        cur = cur.parent
      }
      return false
    },
    querySelector(selector: string): MockElement | null {
      return el.querySelectorAll(selector)[0] ?? null
    },
    querySelectorAll(selector: string): MockElement[] {
      const out: MockElement[] = []
      const walk = (node: MockElement) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
      walk(el)
      return out
    },
    focus() {
      el.focusCalls++
    },
    blur() {},
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 320, height: 36 }
    }
  }
  return el
}

function matchesSimpleSelector(el: MockElement, sel: string): boolean {
  let rest = sel.trim()
  if (!rest) return false
  // Tag prefix (e.g. main.tp-main)
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/)
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false
    rest = rest.slice(tagMatch[0].length)
  }
  // IDs, classes, and [attr] / [attr="val"]
  const tokenRe = /#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g
  let matchedLen = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(rest)) !== null) {
    matchedLen += m[0].length
    if (m[1]) {
      if (el.id !== m[1]) return false
    } else if (m[2]) {
      if (!el.classList.contains(m[2])) return false
    } else if (m[3]) {
      if (!el.hasAttribute(m[3])) return false
      if (m[4] !== undefined && el.getAttribute(m[3]) !== m[4]) return false
    }
  }
  return matchedLen === rest.length
}

function appendChild(parent: MockElement, child: MockElement): MockElement {
  child.parent = parent
  parent.children.push(child)
  return child
}

/**
 * Lightweight structural DOM harness that parses the shell regions produced by
 * renderDashboardShellHtml() into real persistent child element instances,
 * so `appRoot.innerHTML = ...` creates brand-new element references while
 * slot-level updates (`mainEl.innerHTML = ...`, in-place nav mutations) preserve
 * the exact header/nav/thumb/button object identities (`===`).
 */
function createPersistentShellHarness(opts: {
  initialTab: ViewTab
  initialTheme: PanelTheme
  initialLocale?: string
  initialSnapshot?: DashboardSnapshot
}) {
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage
  const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
  const prevCaf = (globalThis as Record<string, unknown>).cancelAnimationFrame

  const storage = new Map<string, string>([
    [THEME_STORAGE_KEY, opts.initialTheme],
    ['tp.activeTab', opts.initialTab]
  ])
  const appListeners = new Map<string, Array<(ev: unknown) => unknown>>()
  const winListeners = new Map<string, Array<(ev: unknown) => void>>()
  const docListeners = new Map<string, Array<(ev: unknown) => void>>()
  const pluginListeners = new Map<string, Array<(payload: unknown) => void>>()
  const rafQueue: Array<() => void> = []
  const requests: Array<{ method: string; params: unknown }> = []
  const navEvents: string[] = []
  const thumbEvents: string[] = []

  let currentLocale = opts.initialLocale ?? 'zh-CN'
  let appInnerHtmlWrites = 0
  let rawAppHtml = ''
  let activeElement: MockElement | null = null

  const root = makeMockElement('div', { id: 'app', className: 'tp-shell' })

  const parseShellHtmlIntoRoot = (html: string) => {
    rawAppHtml = html
    appInnerHtmlWrites++
    root.children = []

    // <header class="tp-header">
    const header = appendChild(root, makeMockElement('header', { className: 'tp-header' }))
    const emblemLive = html.includes('tp-brand-emblem tp-brand-live')
    appendChild(
      header,
      makeMockElement('span', {
        className: emblemLive ? 'tp-brand-emblem tp-brand-live' : 'tp-brand-emblem'
      })
    )
    const titleMatch = html.match(/<h1 class="tp-title">([\s\S]*?)<\/h1>/)
    appendChild(
      header,
      makeMockElement('h1', {
        className: 'tp-title',
        textContent: titleMatch ? titleMatch[1] : ''
      })
    )
    const themeWrapMatch = html.match(/<div class="tp-theme-menu-wrap" data-theme-menu-wrap="1">([\s\S]*?)<\/div>\s*<button/)
    const themeWrap = appendChild(
      header,
      makeMockElement('div', {
        className: 'tp-theme-menu-wrap',
        attrs: { 'data-theme-menu-wrap': '1' },
        innerHTML: themeWrapMatch ? themeWrapMatch[1] : ''
      })
    )
    const refreshSpinning = /id="btn-refresh"[\s\S]*?tp-spinning/.test(html)
    appendChild(
      header,
      makeMockElement('button', {
        id: 'btn-refresh',
        className: refreshSpinning ? 'tp-icon-btn tp-spinning' : 'tp-icon-btn'
      })
    )
    void themeWrap

    // <div class="tp-nav-sticky" data-glass-nav="1">
    const navSticky = appendChild(
      root,
      makeMockElement('div', {
        className: 'tp-nav-sticky',
        attrs: { 'data-glass-nav': '1' }
      })
    )
    appendChild(navSticky, makeMockElement('span', { className: 'tp-nav-refract-edge' }))
    const nav = appendChild(
      navSticky,
      makeMockElement('nav', {
        className: 'tp-nav',
        attrs: { role: 'tablist' },
        onEvent: (ev) => navEvents.push(ev)
      })
    )
    appendChild(
      nav,
      makeMockElement('span', {
        className: 'tp-tab-thumb',
        attrs: { 'data-tab-thumb': '1' },
        offsetWidth: 96,
        onEvent: (ev) => thumbEvents.push(ev)
      })
    )

    // Parse the 4 <button ... data-nav-tab="1" ...>...</button> elements
    const btnRe = /<button([^>]*data-nav-tab="1"[^>]*)>([\s\S]*?)<\/button>/g
    const offsets = [
      { left: 4, width: 92 },
      { left: 100, width: 104 },
      { left: 208, width: 88 },
      { left: 300, width: 84 }
    ]
    let btnIdx = 0
    let bm: RegExpExecArray | null
    while ((bm = btnRe.exec(html)) !== null) {
      const attrStr = bm[1]
      const inner = bm[2]
      const btnAttrs: Record<string, string> = {}
      const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g
      let am: RegExpExecArray | null
      while ((am = attrRe.exec(attrStr)) !== null) {
        btnAttrs[am[1]] = am[2]
      }
      const pos = offsets[btnIdx] ?? { left: btnIdx * 90, width: 80 }
      appendChild(
        nav,
        makeMockElement('button', {
          className: btnAttrs.class ?? 'tp-nav-btn',
          attrs: btnAttrs,
          innerHTML: inner,
          offsetLeft: pos.left,
          offsetWidth: pos.width
        })
      )
      btnIdx++
    }

    // <main class="tp-main">
    const mainMatch = html.match(/<main class="tp-main">([\s\S]*?)<\/main>/)
    appendChild(
      root,
      makeMockElement('main', {
        className: 'tp-main',
        innerHTML: mainMatch ? mainMatch[1] : ''
      })
    )

    // Footer slot (present after fix; absent before fix)
    const footerSlotMatch = html.match(/<div[^>]*data-tp-footer-slot="1"[^>]*>([\s\S]*?)<\/div>\s*<div id="tp-live-status"/)
    if (footerSlotMatch) {
      appendChild(
        root,
        makeMockElement('div', {
          className: 'tp-footer-slot',
          attrs: { 'data-tp-footer-slot': '1' },
          innerHTML: footerSlotMatch[1]
        })
      )
    }

    // <div id="tp-live-status">
    appendChild(
      root,
      makeMockElement('div', {
        id: 'tp-live-status',
        className: 'tp-sr-only'
      })
    )
  }

  const appRoot = Object.assign(root, {
    addEventListener(type: string, fn: (ev: unknown) => unknown) {
      const list = appListeners.get(type) ?? []
      list.push(fn)
      appListeners.set(type, list)
    }
  })

  Object.defineProperty(appRoot, 'innerHTML', {
    get() {
      return rawAppHtml
    },
    set(v: string) {
      parseShellHtmlIntoRoot(v)
    }
  })

  const docEl = {
    lang: currentLocale,
    dataset: {} as Record<string, string>,
    classList: {
      toggle: () => false
    }
  }

  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v)
  }
  ;(globalThis as Record<string, unknown>).document = {
    hidden: false,
    get activeElement() {
      return activeElement
    },
    hasFocus: () => activeElement !== null,
    documentElement: docEl,
    getElementById: (id: string) => (id === 'app' ? appRoot : null),
    querySelector: (sel: string) => appRoot.querySelector(sel),
    addEventListener: (t: string, fn: (ev: unknown) => void) => {
      const list = docListeners.get(t) ?? []
      list.push(fn)
      docListeners.set(t, list)
    },
    removeEventListener: () => {}
  }
  ;(globalThis as Record<string, unknown>).window = {
    matchMedia: () => ({ matches: false }),
    getSelection: () => ({ toString: () => '' }),
    addEventListener: (t: string, fn: (ev: unknown) => void) => {
      const list = winListeners.get(t) ?? []
      list.push(fn)
      winListeners.set(t, list)
    },
    removeEventListener: () => {},
    orca: {
      get locale() {
        return currentLocale
      },
      on: () => {},
      plugin: {
        on: (event: string, fn: (payload: unknown) => void) => {
          const list = pluginListeners.get(event) ?? []
          list.push(fn)
          pluginListeners.set(event, list)
        },
        request: async (method: string, params: unknown) => {
          requests.push({ method, params })
          if (method === 'dashboard.get') {
            return opts.initialSnapshot ?? makeSnapshot({ theme: opts.initialTheme })
          }
          return { ok: true }
        }
      }
    }
  }
  ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
    thumbEvents.push('raf:schedule')
    rafQueue.push(cb)
    return rafQueue.length
  }
  ;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}

  return {
    appRoot,
    docEl,
    storage,
    requests,
    navEvents,
    thumbEvents,
    get appInnerHtmlWrites() {
      return appInnerHtmlWrites
    },
    setLocale(next: string) {
      currentLocale = next
    },
    setActiveElement(el: MockElement | null) {
      activeElement = el
    },
    flushRaf() {
      while (rafQueue.length > 0) rafQueue.shift()!()
    },
    emitPlugin(event: string, payload: unknown) {
      for (const fn of pluginListeners.get(event) ?? []) {
        fn(payload)
      }
    },
    async click(target: MockElement, extra: Record<string, unknown> = {}) {
      for (const fn of appListeners.get('click') ?? []) {
        await fn({ target, detail: 1, stopPropagation: () => {}, ...extra })
      }
    },
    pointermove(target: MockElement, clientX: number, clientY: number) {
      for (const fn of appListeners.get('pointermove') ?? []) {
        fn({ target, clientX, clientY })
      }
    },
    cleanup() {
      for (const fn of winListeners.get('pagehide') ?? []) fn({})
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
      ;(globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf
      ;(globalThis as Record<string, unknown>).cancelAnimationFrame = prevCaf
    }
  }
}

describe('Token Pulse top tab bar flicker regression', () => {
  test('preserves persistent nav DOM identities and pointer glint across repeated dashboard.updated polls on sessions/live/day/quotas in glass-dark and glass-light', async () => {
    const scenarios: Array<{ tab: ViewTab; theme: PanelTheme }> = [
      { tab: 'sessions', theme: 'glass-dark' },
      { tab: 'live', theme: 'glass-dark' },
      { tab: 'day', theme: 'glass-light' },
      { tab: 'quotas', theme: 'glass-dark' }
    ]

    for (const { tab, theme } of scenarios) {
      const t0 = Date.UTC(2026, 11, 25, 10, 0, 0)
      const h = createPersistentShellHarness({
        initialTab: tab,
        initialTheme: theme,
        initialSnapshot: makeSnapshot({ generatedAt: t0, theme })
      })

      try {
        initBrowserPanel()
        await Promise.resolve()
        await Promise.resolve()

        const initialWrites = h.appInnerHtmlWrites
        const stickyNav = h.appRoot.querySelector('[data-glass-nav]')!
        const refractEdge = h.appRoot.querySelector('.tp-nav-refract-edge')!
        const navEl = h.appRoot.querySelector('.tp-nav')!
        const thumbEl = h.appRoot.querySelector('[data-tab-thumb]')!
        const headerEl = h.appRoot.querySelector('.tp-header')!
        const emblemEl = h.appRoot.querySelector('.tp-brand-emblem')!
        const navButtons = h.appRoot.querySelectorAll('[data-nav-tab]')
        const mainEl = h.appRoot.querySelector('main.tp-main')!
        const footerSlot = h.appRoot.querySelector('[data-tp-footer-slot]')!

        assert.ok(stickyNav && refractEdge && navEl && thumbEl && headerEl && mainEl && footerSlot, `${tab}/${theme}: shell elements must exist`)
        assert.equal(navButtons.length, 4, `${tab}/${theme}: expected 4 nav buttons`)

        // Simulate pointermove over the glass capsule so --mx/--my are set
        h.pointermove(stickyNav, 94, 34)
        h.flushRaf()
        assert.equal(stickyNav.styleProps['--mx'], '84.0px')
        assert.equal(stickyNav.styleProps['--my'], '14.0px')

        // Clear recorded nav/thumb events before background polling starts
        h.navEvents.length = 0
        h.thumbEvents.length = 0

        // Push 3 consecutive background dashboard.updated snapshots with new generatedAt & changing data
        for (let i = 1; i <= 3; i++) {
          const nextGen = t0 + i * 2000
          const isWorking = i % 2 === 1
          h.emitPlugin(
            'dashboard.updated',
            makeSnapshot({
              generatedAt: nextGen,
              theme,
              pricing: { source: 'online', syncedAt: nextGen - 5_000, modelCount: 150 + i, lastError: null },
              live: {
                tokens: { input: 5000 + i * 1000, output: 1000 + i * 200, reasoning: 0, cacheRead: 1500, cacheWrite: 0, total: 7500 + i * 1200, costUsd: 1.25 + i },
                tps: { liveTps: isWorking ? 40 + i : 0, avgTps: 25, peakTps: 60 },
                agents: [
                  makeLiveCard({
                    sessionKey: 'claude:live-1',
                    state: isWorking ? 'working' : 'done',
                    title: `Poll update #${i}`,
                    updatedAt: nextGen
                  })
                ],
                subagents: []
              },
              sessions: [
                {
                  sessionId: 'claude:sess-1',
                  agent: 'claude',
                  providerLabel: 'Anthropic',
                  modelLabel: 'claude-sonnet-4-6',
                  reasoningLevels: ['high'],
                  title: `Updated session row #${i}`,
                  projectName: 'orca-token-used',
                  workspaceName: 'fix-token-pulse-tab-flicker',
                  workspacePath: '/repo/orca-token-used',
                  createdAt: nextGen - 120_000,
                  updatedAt: nextGen,
                  active: false,
                  tokens: { input: 4000, output: 800, reasoning: 0, cacheRead: 1000, cacheWrite: 0, total: 5800 + i * 100, costUsd: 1.0 + i },
                  tps: { liveTps: 0, avgTps: 18, peakTps: 24 }
                }
              ]
            })
          )
        }

        // Core invariant: zero full-shell teardown and strict object identity (===)
        assert.equal(h.appInnerHtmlWrites, initialWrites, `${tab}/${theme}: background polls must not rewrite appRoot.innerHTML`)
        assert.equal(h.appRoot.querySelector('[data-glass-nav]'), stickyNav, `${tab}/${theme}: .tp-nav-sticky identity must persist`)
        assert.equal(h.appRoot.querySelector('.tp-nav-refract-edge'), refractEdge, `${tab}/${theme}: .tp-nav-refract-edge identity must persist`)
        assert.equal(h.appRoot.querySelector('.tp-nav'), navEl, `${tab}/${theme}: .tp-nav identity must persist`)
        assert.equal(h.appRoot.querySelector('[data-tab-thumb]'), thumbEl, `${tab}/${theme}: .tp-tab-thumb identity must persist`)
        assert.equal(h.appRoot.querySelector('.tp-header'), headerEl, `${tab}/${theme}: .tp-header identity must persist`)

        const afterButtons = h.appRoot.querySelectorAll('[data-nav-tab]')
        assert.equal(afterButtons.length, 4)
        for (let i = 0; i < 4; i++) {
          assert.equal(afterButtons[i], navButtons[i], `${tab}/${theme}: nav button #${i} identity must persist`)
        }

        // Pointer glint coordinates must not be reset by polls
        assert.equal(stickyNav.styleProps['--mx'], '84.0px', `${tab}/${theme}: --mx must survive polls`)
        assert.equal(stickyNav.styleProps['--my'], '14.0px', `${tab}/${theme}: --my must survive polls`)

        // Neither data-thumb-ready nor thumb inline transitions should be re-triggered during data-only polls
        assert.equal(h.navEvents.length, 0, `${tab}/${theme}: nav attributes must not be touched on data-only polls`)
        assert.equal(h.thumbEvents.length, 0, `${tab}/${theme}: thumb styles must not be rewritten on data-only polls`)

        // Dynamic main, footer, and header emblem state must still update properly
        assert.ok(footerSlot.innerHTML.includes('153'), `${tab}/${theme}: footer must reflect latest modelCount=153`)
        assert.equal(emblemEl.classList.contains('tp-brand-live'), true, `${tab}/${theme}: header emblem live state must sync in place`)
        if (tab === 'sessions') {
          assert.ok(mainEl.innerHTML.includes('Updated session row #3'), 'sessions main body must update')
        } else if (tab === 'live') {
          assert.ok(mainEl.innerHTML.includes('Poll update #3'), 'live main body must update')
        }
      } finally {
        h.cleanup()
      }
    }
  })

  test('updates tab buttons, lastPeriodTab, locale, theme, and sliding thumb in place without rebuilding nav shell', async () => {
    const t0 = Date.UTC(2026, 11, 25, 10, 0, 0)
    const h = createPersistentShellHarness({
      initialTab: 'live',
      initialTheme: 'glass-dark',
      initialLocale: 'en',
      initialSnapshot: makeSnapshot({ generatedAt: t0, theme: 'glass-dark' })
    })

    try {
      initBrowserPanel()
      await Promise.resolve()
      await Promise.resolve()

      const stickyNav = h.appRoot.querySelector('[data-glass-nav]')!
      const navEl = h.appRoot.querySelector('.tp-nav')!
      const thumbEl = h.appRoot.querySelector('[data-tab-thumb]')!
      const navButtons = h.appRoot.querySelectorAll('[data-nav-tab]')
      const initialWrites = h.appInnerHtmlWrites

      // 1. Switch primary tab live -> sessions and verify sliding reflow + rAF animation
      h.thumbEvents.length = 0
      await h.click(navButtons[1])

      assert.equal(h.appInnerHtmlWrites, initialWrites, 'tab switch must update in place without appRoot.innerHTML teardown')
      assert.equal(h.appRoot.querySelector('[data-glass-nav]'), stickyNav)
      assert.equal(h.appRoot.querySelector('[data-tab-thumb]'), thumbEl)
      assert.equal(navButtons[0].classList.contains('active'), false)
      assert.equal(navButtons[0].getAttribute('aria-selected'), 'false')
      assert.equal(navButtons[1].classList.contains('active'), true)
      assert.equal(navButtons[1].getAttribute('aria-selected'), 'true')
      assert.ok(navButtons[1].innerHTML.includes('tp-nav-label'), 'active tab must display short label')
      assert.equal(navButtons[0].innerHTML.includes('tp-nav-label'), false, 'inactive tab must hide short label')

      const oldXIdx = h.thumbEvents.indexOf('style:transform=translateX(4px)')
      const oldWIdx = h.thumbEvents.indexOf('style:width=92px')
      const reflowIdx = h.thumbEvents.indexOf('reflow:span.offsetWidth')
      const rafIdx = h.thumbEvents.indexOf('raf:schedule')
      assert.ok(oldXIdx >= 0 && oldWIdx > oldXIdx, 'tab switch must commit starting thumb rect before reflow')
      assert.ok(reflowIdx > oldWIdx && rafIdx > reflowIdx, 'tab switch must force reflow before rAF')

      h.flushRaf()
      assert.equal(thumbEl.styleProps.transition, '')
      assert.equal(thumbEl.styleProps.transform, 'translateX(100px)')
      assert.equal(thumbEl.styleProps.width, '104px')

      // 2. Switch to Stats (day) then switch period sub-tab day -> week (updates lastPeriodTab)
      await h.click(navButtons[2])
      h.flushRaf()
      assert.equal(navButtons[2].classList.contains('active'), true)
      assert.equal(navButtons[2].dataset.tab, 'day')

      const weekBtn = makeMockElement('button', { attrs: { 'data-tab': 'week' } })
      await h.click(weekBtn)
      assert.equal(navButtons[2].dataset.tab, 'week', 'Stats nav button must track lastPeriodTab=week')

      // 3. Switch host locale + view.changed and verify nav label & header title update in place
      h.setLocale('zh-CN')
      h.emitPlugin('view.changed', { tab: 'sessions', locale: 'zh-CN' })
      assert.equal(h.appInnerHtmlWrites, initialWrites)
      assert.equal(h.appRoot.querySelector('[data-glass-nav]'), stickyNav)
      assert.ok(navButtons[1].innerHTML.includes('对话'), 'locale change must update active tab label in place')
      assert.ok(h.appRoot.querySelector('.tp-title')!.textContent.includes('Token'), 'header title must update')

      // 4. Switch theme via theme option click (glass-dark -> orca -> glass-light) without duplicating listeners
      const orcaOpt = makeMockElement('button', { attrs: { 'data-theme-option': 'orca' } })
      await h.click(orcaOpt)
      assert.equal(h.docEl.dataset.tpTheme, 'orca')
      assert.equal(navEl.hasAttribute('data-thumb-ready'), false, 'non-glass theme must clear data-thumb-ready')
      assert.equal(h.appRoot.querySelector('[data-glass-nav]'), stickyNav)

      const glassLightOpt = makeMockElement('button', { attrs: { 'data-theme-option': 'glass-light' } })
      await h.click(glassLightOpt)
      assert.equal(h.docEl.dataset.tpTheme, 'glass-light')
      assert.equal(navEl.getAttribute('data-thumb-ready'), '1', 'switching back to glass theme must restore thumb')
      assert.equal(h.appRoot.querySelector('[data-glass-nav]'), stickyNav)

      // 5. Refresh button works cleanly and fires exactly one dashboard.get per click
      const refreshBtn = h.appRoot.querySelector('#btn-refresh')!
      const beforeReqCount = h.requests.filter((r) => r.method === 'dashboard.get').length
      await h.click(refreshBtn)
      const afterReqCount = h.requests.filter((r) => r.method === 'dashboard.get').length
      assert.equal(afterReqCount - beforeReqCount, 1, 'refresh click must fire exactly once (no duplicate listeners)')
    } finally {
      h.cleanup()
    }
  })

  test('eliminates 140ms fallback background flash in Liquid Glass CSS and sets thumb transition=none before data-thumb-ready', async () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8')
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')

    // Glass active buttons must never transition background (blocks 140ms fallback white flash)
    // and glass nav buttons must not delay flex geometry measurement for persistent thumb tracking
    const glassBtnRules: string[] = []
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g
    let m: RegExpExecArray | null
    while ((m = ruleRe.exec(cssNoComments)) !== null) {
      const sel = m[1].trim()
      const body = m[2]
      if (
        (sel.includes('data-tp-theme="glass-dark"') || sel.includes('data-tp-theme="glass-light"')) &&
        sel.includes('.tp-nav-btn') &&
        body.includes('transition:')
      ) {
        glassBtnRules.push(`${sel} { ${body.trim()} }`)
      }
    }
    const joined = glassBtnRules.join('\n')
    assert.ok(
      joined.includes('.tp-nav-btn.active') && !/\.tp-nav-btn\.active[^{]*\{[^}]*transition:[^;]*background/.test(joined),
      'Liquid Glass .tp-nav-btn.active must explicitly disable background transition to prevent 140ms fallback flash'
    )
    assert.ok(
      !/transition:[^;]*flex/.test(joined),
      'Liquid Glass .tp-nav-btn must not transition flex so persistent tab width measurement matches settled geometry'
    )

    // Runtime order on initial mount: thumb transition='none' committed before data-thumb-ready='1'
    const order: string[] = []
    const h = createPersistentShellHarness({
      initialTab: 'sessions',
      initialTheme: 'glass-dark',
      initialSnapshot: makeSnapshot({ theme: 'glass-dark' })
    })
    const origNavPush = h.navEvents.push.bind(h.navEvents)
    const origThumbPush = h.thumbEvents.push.bind(h.thumbEvents)
    h.navEvents.push = (...items: string[]) => {
      for (const it of items) order.push(`nav:${it}`)
      return origNavPush(...items)
    }
    h.thumbEvents.push = (...items: string[]) => {
      for (const it of items) order.push(`thumb:${it}`)
      return origThumbPush(...items)
    }

    try {
      initBrowserPanel()
      await Promise.resolve()
      await Promise.resolve()

      const transNoneIdx = order.indexOf('thumb:style:transition=none')
      const readyIdx = order.indexOf('nav:attr:nav.data-thumb-ready=1')
      assert.ok(transNoneIdx >= 0 && readyIdx >= 0, 'Initial mount must set both transition=none and data-thumb-ready=1')
      assert.ok(transNoneIdx < readyIdx, 'thumb.style.transition=none must be set before data-thumb-ready=1')
    } finally {
      h.cleanup()
    }
  })

  test('remains compatible with lightweight innerHTML-only appRoot mocks lacking persistent slot elements', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window
    const prevDocument = (globalThis as Record<string, unknown>).document
    const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage

    const storage = new Map<string, string>([
      [THEME_STORAGE_KEY, 'glass-dark'],
      ['tp.activeTab', 'sessions']
    ])
    const winListeners = new Map<string, Array<(ev: unknown) => void>>()
    const pluginListeners = new Map<string, Array<(payload: unknown) => void>>()
    let html = ''
    const t0 = Date.UTC(2026, 11, 25, 10, 0, 0)

    const appRoot = {
      get innerHTML() {
        return html
      },
      set innerHTML(v: string) {
        html = v
      },
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {}
    }

    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v)
    }
    ;(globalThis as Record<string, unknown>).document = {
      hidden: false,
      activeElement: null,
      hasFocus: () => false,
      documentElement: { lang: 'en', dataset: {}, classList: { toggle: () => false } },
      getElementById: (id: string) => (id === 'app' ? appRoot : null),
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {}
    }
    ;(globalThis as Record<string, unknown>).window = {
      matchMedia: () => ({ matches: false }),
      getSelection: () => ({ toString: () => '' }),
      addEventListener: (t: string, fn: (ev: unknown) => void) => {
        const list = winListeners.get(t) ?? []
        list.push(fn)
        winListeners.set(t, list)
      },
      removeEventListener: () => {},
      orca: {
        locale: 'en',
        on: () => {},
        plugin: {
          on: (event: string, fn: (payload: unknown) => void) => {
            const list = pluginListeners.get(event) ?? []
            list.push(fn)
            pluginListeners.set(event, list)
          },
          request: async (method: string) =>
            method === 'dashboard.get' ? makeSnapshot({ generatedAt: t0, theme: 'glass-dark' }) : { ok: true }
        }
      }
    }

    try {
      initBrowserPanel()
      await Promise.resolve()
      await Promise.resolve()
      assert.ok(html.includes('Initial session row'))

      for (const fn of pluginListeners.get('dashboard.updated') ?? []) {
        fn(
          makeSnapshot({
            generatedAt: t0 + 2000,
            theme: 'glass-dark',
            sessions: [
              {
                sessionId: 'claude:sess-1',
                agent: 'claude',
                providerLabel: 'Anthropic',
                modelLabel: 'claude-sonnet-4-6',
                reasoningLevels: ['high'],
                title: 'Fallback mock updated row',
                projectName: 'orca-token-used',
                workspaceName: 'fix-token-pulse-tab-flicker',
                workspacePath: '/repo/orca-token-used',
                createdAt: t0 - 60_000,
                updatedAt: t0 + 2000,
                active: false,
                tokens: { input: 4000, output: 800, reasoning: 0, cacheRead: 1000, cacheWrite: 0, total: 5800, costUsd: 1.5 },
                tps: { liveTps: 0, avgTps: 20, peakTps: 26 }
              }
            ]
          })
        )
      }
      assert.ok(html.includes('Fallback mock updated row'))
    } finally {
      for (const fn of winListeners.get('pagehide') ?? []) fn({})
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
    }
  })
})
