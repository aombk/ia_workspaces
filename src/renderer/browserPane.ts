/**
 * A web page, in a pane — or several, in tabs.
 *
 * The thing you want next to a terminal is the dev server the terminal is
 * building — watch it reload without alt-tabbing to a window that then covers
 * the output you were reading. Docs and a dashboard are the other two.
 *
 * This file is the chrome: the tab strip, the address bar, the navigation
 * buttons, find in page, the zoom badge. How a page is actually shown differs
 * so much between hosts that it lives behind `BrowserView` in
 * `browserView.ts` — an element in our own document, so the split layout
 * handles it like any other pane. Nothing here knows which it got.
 *
 * ## Tabs
 *
 * Every tab is its own page, kept loaded underneath the one on show, so going
 * back to a tab does not reload it. The strip only appears once there are two:
 * a pane with one page looks the way it always did. A link that opens a new
 * tab (`target=_blank`, a middle click) gets one here; Ctrl+T, Ctrl+W and
 * Ctrl+Tab work as in a browser while the pane has the keyboard, and with a
 * single tab Ctrl+W and Ctrl+Tab are the app's again. `iaw browser` drives the
 * tab on show.
 */
import { backend } from '../backend'
import { DomBrowserView, type BrowserShortcut } from './browserView'
import { stepZoom, ZOOM_DEFAULT, type AuxPane, type PaneZoom } from './auxPane'
import type { BrowserTabInfo, BrowserTabsReply, BrowserTabsRequest } from '../shared/browserTabs'

/** The panes an agent's `iaw browser tabs` can reach, by pane id. */
const panes = new Map<string, BrowserPane>()
let answering = false
function answerAgents(): void {
  if (answering) return
  answering = true
  backend().onBrowserTabs?.((req) => {
    const pane = panes.get(req.paneId)
    // Another window's pane: that window answers.
    if (pane) backend().browserTabsReply?.(pane.forAgent(req))
  })
}

/** Where a new browser pane starts. */
export const DEFAULT_URL = 'https://github.com/aombk/ia_workspaces'

/** More than this is a pane nobody can read the strip of. */
export const MAX_TABS = 30

export interface BrowserPaneHooks {
  /**
   * Records the pane's tabs, so reopening comes back to them: every tab's
   * page, and which one was on show.
   */
  onTabsChange(paneId: string, urls: string[], active: number): void
}

interface Tab {
  view: DomBrowserView
  url: string
  title: string
  loading: boolean
  status: string
  button: HTMLButtonElement
  label: HTMLSpanElement
}

export class BrowserPane implements AuxPane {
  readonly element: HTMLDivElement
  private readonly strip: HTMLDivElement
  private readonly views: HTMLDivElement
  private readonly address: HTMLInputElement
  private readonly back: HTMLButtonElement
  private readonly forward: HTMLButtonElement
  private readonly reload: HTMLButtonElement
  private readonly status: HTMLSpanElement
  private readonly zoomBadge: HTMLButtonElement
  private readonly findBar: HTMLDivElement
  private readonly findInput: HTMLInputElement
  private readonly findCount: HTMLSpanElement
  private readonly tabs: Tab[] = []
  private active = 0
  /** Page zoom, as a factor. Per pane, every tab alike, and kept across navigation. */
  private zoomFactor = ZOOM_DEFAULT
  /** Set while we are writing the address bar, so we do not fight typing. */
  private editing = false

  constructor(
    readonly paneId: string,
    urls: string[],
    active: number,
    /** Where a new tab starts. */
    private readonly home: string,
    private readonly hooks: BrowserPaneHooks
  ) {
    this.element = document.createElement('div')
    this.element.className = 'browser-pane'
    // Ctrl+F is this pane's find, not the app's terminal find (see app.ts).
    this.element.dataset.ownFind = ''

    this.strip = document.createElement('div')
    this.strip.className = 'browser-tabs'
    this.strip.hidden = true
    this.element.appendChild(this.strip)

    const bar = document.createElement('div')
    bar.className = 'browser-bar'

    this.back = navButton('‹', 'Back', () => this.current.view.back())
    this.forward = navButton('›', 'Forward', () => this.current.view.forward())
    this.reload = navButton('⟳', 'Reload', () => {
      if (this.current.loading) this.current.view.stop()
      else this.current.view.reload()
    })
    bar.append(this.back, this.forward, this.reload)

    this.address = document.createElement('input')
    this.address.className = 'browser-address'
    this.address.spellcheck = false
    this.address.placeholder = 'Address'
    this.address.addEventListener('focus', () => {
      this.editing = true
      this.address.select()
    })
    this.address.addEventListener('blur', () => {
      this.editing = false
      this.address.value = this.current.view.currentUrl() || this.current.url
    })
    this.address.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this.navigate(this.address.value)
        this.address.blur()
      } else if (e.key === 'Escape') {
        this.address.value = this.current.view.currentUrl()
        this.address.blur()
      }
      // A pane's shortcuts are the app's, and this is a text field — Ctrl+W
      // here should not close the tab out from under what you are typing.
      e.stopPropagation()
    })
    bar.appendChild(this.address)

    // Only there when the page is not at 100%, like a browser's own indicator,
    // and clicking it puts things back — which is what you want after zooming
    // past what you meant to.
    this.zoomBadge = document.createElement('button')
    this.zoomBadge.className = 'browser-zoom'
    this.zoomBadge.hidden = true
    this.zoomBadge.title = 'Reset zoom (Ctrl+0)'
    this.zoomBadge.addEventListener('click', () => this.setZoom(ZOOM_DEFAULT))
    bar.appendChild(this.zoomBadge)

    bar.appendChild(navButton('⌕', 'Find in page (Ctrl+F)', () => this.openFind()))
    bar.appendChild(navButton('+', 'New tab (Ctrl+T)', () => this.newTab()))

    const external = navButton('↗', 'Open in your real browser', () => {
      const current = this.current.view.currentUrl()
      if (current) void backend().openExternal(current)
    })
    bar.appendChild(external)
    this.element.appendChild(bar)

    // Find in page.
    this.findBar = document.createElement('div')
    this.findBar.className = 'browser-find'
    this.findBar.hidden = true
    this.findInput = document.createElement('input')
    this.findInput.className = 'browser-find-input'
    this.findInput.placeholder = 'Find in page'
    this.findInput.spellcheck = false
    this.findInput.addEventListener('input', () => {
      this.findCount.textContent = ''
      this.current.view.find(this.findInput.value, true, false)
    })
    this.findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        this.current.view.find(this.findInput.value, !e.shiftKey, true)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.closeFind()
      }
      e.stopPropagation()
    })
    this.findCount = document.createElement('span')
    this.findCount.className = 'browser-find-count'
    this.findBar.append(
      this.findInput,
      this.findCount,
      navButton('↑', 'Previous (Shift+Enter)', () => this.current.view.find(this.findInput.value, false, true)),
      navButton('↓', 'Next (Enter)', () => this.current.view.find(this.findInput.value, true, true)),
      navButton('×', 'Close (Escape)', () => this.closeFind())
    )
    this.element.appendChild(this.findBar)

    this.views = document.createElement('div')
    this.views.className = 'browser-views'
    this.element.appendChild(this.views)

    this.status = document.createElement('span')
    this.status.className = 'browser-status'
    this.element.appendChild(this.status)

    // The browser's shortcuts, while the pane's own chrome has the keyboard.
    // Capture, because the address bar stops every key it sees.
    this.element.addEventListener(
      'keydown',
      (e) => {
        if (e.defaultPrevented) return
        const name = shortcutFor(e)
        if (name && this.shortcut(name)) {
          e.preventDefault()
          e.stopPropagation()
        }
      },
      { capture: true }
    )

    panes.set(paneId, this)
    answerAgents()

    const start = urls.map(normalise).filter(Boolean).slice(0, MAX_TABS)
    if (!start.length) start.push(normalise(home) || DEFAULT_URL)
    for (const url of start) this.addTab(url)
    this.select(Math.min(Math.max(0, active), this.tabs.length - 1))
  }

  /**
   * The page zooms itself rather than being scaled from outside.
   *
   * A `<webview>` reflows at a new zoom the way a browser window does — text
   * rewraps, media queries re-evaluate, images resample. Scaling the element
   * around it would enlarge a bitmap of a page that could have redrawn itself
   * properly, which is why this is the one pane that does not take `DomZoom`.
   */
  readonly zoom: PaneZoom = {
    step: (direction) => this.setZoom(stepZoom(this.zoom.factor(), direction)),
    reset: () => this.setZoom(ZOOM_DEFAULT),
    factor: () => this.zoomFactor,
  }

  /** No-op for a `<webview>`, which the layout has already moved. */
  sync(): void {
    for (const tab of this.tabs) tab.view.sync()
  }

  dispose(): void {
    if (panes.get(this.paneId) === this) panes.delete(this.paneId)
    for (const tab of this.tabs) tab.view.dispose()
    this.element.remove()
  }

  /** Sends the tab on show somewhere, from the address bar or from a caller. */
  navigate(raw: string): void {
    const url = normalise(raw)
    if (!url) return
    this.current.view.navigate(url)
    this.address.value = url
  }

  /** An agent's `iaw browser tabs` / `tab`. Counted from 1, as the strip reads. */
  forAgent(req: BrowserTabsRequest): BrowserTabsReply {
    const list = (): BrowserTabInfo[] =>
      this.tabs.map((t, i) => ({ index: i + 1, url: t.view.currentUrl() || t.url, title: t.title, active: i === this.active }))
    const i = (req.index ?? 0) - 1
    switch (req.op) {
      case 'list':
        break
      case 'new': {
        const url = req.url === undefined ? normalise(this.home) || DEFAULT_URL : normalise(req.url)
        if (!url) return { id: req.id, ok: false, error: 'not a web address' }
        if (this.addTab(url, this.active + 1) === null) return { id: req.id, ok: false, error: `a pane holds at most ${MAX_TABS} tabs` }
        this.select(this.active + 1)
        break
      }
      case 'select':
        if (!this.tabs[i]) return { id: req.id, ok: false, error: `no tab ${req.index}; there are ${this.tabs.length}` }
        this.select(i)
        break
      case 'close':
        if (!this.tabs[i]) return { id: req.id, ok: false, error: `no tab ${req.index}; there are ${this.tabs.length}` }
        if (this.tabs.length < 2) return { id: req.id, ok: false, error: 'that is the only tab; a pane keeps one' }
        this.closeTab(i)
        break
      default:
        return { id: req.id, ok: false, error: 'unknown tab action' }
    }
    return { id: req.id, ok: true, tabs: list() }
  }

  private get current(): Tab {
    return this.tabs[this.active]
  }

  /** A browser shortcut; false when it is not this pane's to take. */
  private shortcut(name: BrowserShortcut): boolean {
    switch (name) {
      case 'new-tab':
        this.newTab()
        return true
      case 'close-tab':
        if (this.tabs.length < 2) return false
        this.closeTab(this.active)
        return true
      case 'next-tab':
      case 'previous-tab':
        if (this.tabs.length < 2) return false
        this.select((this.active + (name === 'next-tab' ? 1 : -1) + this.tabs.length) % this.tabs.length)
        return true
      case 'find':
        this.openFind()
        return true
      case 'address':
        this.address.focus()
        return true
    }
  }

  /** A blank-ish new tab at the home page, with the address bar ready to type into. */
  private newTab(): void {
    if (this.addTab(normalise(this.home) || DEFAULT_URL, this.active + 1) === null) return
    this.select(this.active + 1)
    this.address.focus()
  }

  /** Opens a tab; null when the pane already has as many as it takes. */
  private addTab(url: string, at = this.tabs.length): Tab | null {
    if (this.tabs.length >= MAX_TABS) {
      this.setStatus(`A pane holds at most ${MAX_TABS} tabs; close one first`)
      return null
    }
    const button = document.createElement('button')
    button.className = 'browser-tab'
    const label = document.createElement('span')
    label.className = 'browser-tab-label'
    label.textContent = hostOf(url)
    const close = document.createElement('span')
    close.className = 'browser-tab-close'
    close.textContent = '×'
    close.title = 'Close tab (Ctrl+W)'
    button.append(label, close)

    // Hooks before the view, which can call them while it is being made.
    const hooks = {
      onNavigate: (next: string) => {
        tab.url = next
        tab.label.textContent = tab.title || hostOf(next)
        if (tab === this.current) {
          if (!this.editing) this.address.value = next
          this.refreshNav()
        }
        this.saveTabs()
      },
      onLoadingChange: (loading: boolean) => {
        tab.loading = loading
        tab.button.classList.toggle('loading', loading)
        if (loading) tab.status = ''
        if (tab === this.current) this.showTab()
      },
      onFail: (message: string) => {
        tab.status = message
        if (tab === this.current) this.setStatus(message)
      },
      onTitle: (title: string) => {
        tab.title = title
        tab.label.textContent = title
        tab.button.title = title
        if (tab === this.current) this.element.title = title
      },
      onZoomGesture: (what: 'in' | 'out' | 'reset') => {
        this.setZoom(what === 'reset' ? ZOOM_DEFAULT : stepZoom(this.zoomFactor, what))
      },
      onNewTab: (next: string, background: boolean) => {
        const url = normalise(next)
        if (!url) return
        const at = this.tabs.indexOf(tab) + 1
        if (this.addTab(url, at) === null) return
        if (!background) this.select(at)
        else if (at <= this.active) this.select(this.active + 1)
        else this.saveTabs()
      },
      onShortcut: (name: BrowserShortcut) => {
        if (tab === this.current) this.shortcut(name)
      },
      onFound: (active: number, matches: number) => {
        if (tab === this.current && !this.findBar.hidden) {
          this.findCount.textContent = matches ? `${active}/${matches}` : 'no matches'
        }
      },
    }
    const tab: Tab = { view: null as unknown as DomBrowserView, url, title: '', loading: false, status: '', button, label }
    tab.view = new DomBrowserView(this.paneId, url, hooks)
    tab.view.setActive(false)
    tab.view.setZoom(this.zoomFactor)

    button.addEventListener('click', (e) => {
      const i = this.tabs.indexOf(tab)
      if ((e.target as HTMLElement).classList.contains('browser-tab-close')) this.closeTab(i)
      else this.select(i)
    })
    // A middle click closes, as in a browser.
    button.addEventListener('auxclick', (e) => {
      if (e.button === 1) this.closeTab(this.tabs.indexOf(tab))
    })

    this.tabs.splice(at, 0, tab)
    this.strip.insertBefore(button, this.strip.children[at] ?? null)
    this.views.appendChild(tab.view.element)
    this.strip.hidden = this.tabs.length < 2
    this.element.dataset.ownTabs = this.tabs.length < 2 ? 'new' : 'all'
    return tab
  }

  private closeTab(index: number): void {
    if (this.tabs.length < 2 || index < 0 || index >= this.tabs.length) return
    const [tab] = this.tabs.splice(index, 1)
    tab.view.dispose()
    tab.button.remove()
    this.strip.hidden = this.tabs.length < 2
    this.element.dataset.ownTabs = this.tabs.length < 2 ? 'new' : 'all'
    this.select(tabAfterClose(this.active, index, this.tabs.length))
  }

  private select(index: number): void {
    const changed = index !== this.active
    this.active = index
    this.tabs.forEach((tab, i) => {
      tab.view.setActive(i === index)
      tab.button.classList.toggle('active', i === index)
    })
    if (changed) this.closeFind()
    this.current.button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    this.showTab()
    this.saveTabs()
  }

  /** The chrome, showing the tab on show. */
  private showTab(): void {
    const tab = this.current
    if (!this.editing) this.address.value = tab.view.currentUrl() || tab.url
    this.reload.textContent = tab.loading ? '×' : '⟳'
    this.reload.title = tab.loading ? 'Stop' : 'Reload'
    this.element.title = tab.title
    this.setStatus(tab.status)
    this.refreshNav()
  }

  private saveTabs(): void {
    this.hooks.onTabsChange(
      this.paneId,
      this.tabs.map((t) => t.url),
      this.active
    )
  }

  private openFind(): void {
    this.findBar.hidden = false
    this.findInput.focus()
    this.findInput.select()
    if (this.findInput.value) this.current.view.find(this.findInput.value, true, false)
  }

  private closeFind(): void {
    if (this.findBar.hidden) return
    this.findBar.hidden = true
    this.findCount.textContent = ''
    for (const tab of this.tabs) tab.view.stopFind()
  }

  private setZoom(factor: number): void {
    this.zoomFactor = factor
    for (const tab of this.tabs) tab.view.setZoom(factor)
    this.zoomBadge.hidden = factor === ZOOM_DEFAULT
    this.zoomBadge.textContent = `${Math.round(factor * 100)}%`
  }

  private setStatus(text: string): void {
    this.status.textContent = text
    this.status.classList.toggle('visible', Boolean(text))
  }

  private refreshNav(): void {
    const history = this.current.view.history()
    this.back.disabled = !history.back
    this.forward.disabled = !history.forward
  }
}

/** Which tab is on show after closing one: the one after it, or the last. */
export function tabAfterClose(active: number, closed: number, left: number): number {
  if (left <= 0) return 0
  if (closed < active) return active - 1
  if (closed > active) return active
  return Math.min(closed, left - 1)
}

/** The browser shortcut a key press in the pane's chrome stands for. */
function shortcutFor(e: KeyboardEvent): BrowserShortcut | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null
  const key = e.key.toLowerCase()
  if (e.key === 'Tab') return e.shiftKey ? 'previous-tab' : 'next-tab'
  if (e.shiftKey) return null
  if (key === 't') return 'new-tab'
  if (key === 'w') return 'close-tab'
  if (key === 'f') return 'find'
  if (key === 'l') return 'address'
  return null
}

/** A tab's name until its page has a title: the site. */
function hostOf(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

function navButton(glyph: string, title: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button')
  button.className = 'browser-btn'
  button.textContent = glyph
  button.title = title
  button.addEventListener('click', onClick)
  return button
}

/**
 * Turns what someone typed into something to navigate to.
 *
 * A bare `localhost:5173` is the overwhelmingly common input here and is not a
 * URL — it parses as the `localhost:` scheme with `5173` as its path. Anything
 * with a dot or a colon is treated as an address and given `http://`; the rest
 * is not guessed at, because silently turning a typo into a web search is how a
 * browser leaks what you typed to a search engine.
 *
 * `file:` and `data:` are refused. A pane that can be pointed at the local disk
 * or at arbitrary inline markup is a different security proposition from one
 * that shows web pages, and nothing here needs it.
 */
export function normalise(raw: string): string {
  const text = raw.trim()
  if (!text) return ''

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)
  if (scheme) {
    const name = scheme[1].toLowerCase()
    if (name === 'http' || name === 'https') return text
    if (name === 'about') return text
    // A bare host:port, which is the common case and only looks like a scheme.
    if (/^[a-z0-9.-]+:\d+(\/|$)/i.test(text)) return `http://${text}`
    return ''
  }

  if (/^[^\s/]+\.[^\s/]+/.test(text) || text.startsWith('localhost')) return `http://${text}`
  return ''
}
