/**
 * Putting a web page inside a pane.
 *
 * Electron's `<webview>` is an element in our own document, so the split
 * layout, clipping and stacking all apply to it for free and this file is
 * thin. It was not always: the other implementation here was a native view
 * composited over the window, which knew nothing about the layout and had to be
 * told its rectangle on every render, and told to hide whenever a menu or a
 * toast might cover it. That is the runtime that got dropped.
 *
 * `BrowserPane` owns the address bar and the buttons and talks to the
 * `BrowserView` interface below, so a host that could only offer the harder
 * kind again would slot in here rather than anywhere else.
 */
import { backend } from '../backend'
import { readPicked, type PickedElement } from '../shared/pickedElement'

export interface BrowserViewHooks {
  /** The page went somewhere — a link, a redirect, the address bar. */
  onNavigate(url: string): void
  onLoadingChange(loading: boolean): void
  /** A main-frame load that failed, with something worth putting on screen. */
  onFail(message: string): void
  onTitle(title: string): void
  /** The guest asked to zoom. The host decides what a step means. */
  onZoomGesture(what: 'in' | 'out' | 'reset'): void
  /** A link or script asked for a new tab (`target=_blank`, a middle click). */
  onNewTab(url: string, background: boolean): void
  /** A browser shortcut pressed inside the page (see `webviewPreload.ts`). */
  onShortcut(name: BrowserShortcut): void
  /** Where a find in the page got to: match `active` of `matches`. */
  onFound(active: number, matches: number): void
  /** A right-click in the page, with what was under the pointer. */
  onContextMenu(params: BrowserMenuParams): void
  /** A press anywhere in the page (which this document never sees). */
  onPress(): void
  /** The page has its WebContents (again, after a crash): main can now act on it. */
  onAttached?(guestId: number): void
  /** The element clicked after `pick(true)`, or null when Escape ended it. */
  onPicked?(picked: PickedElement | null): void
}

/**
 * What a right-click in the page landed on: Electron's `context-menu`
 * params, cut down to what the pane's menu uses. `x` and `y` are Electron's:
 * from the window's corner as the page last knew where it was, which is
 * what `copyImageAt` and `inspectElement` take (measured), and not always
 * where the page is now.
 */
export interface BrowserMenuParams {
  x: number
  y: number
  /** Where to draw the menu, in this document's pixels. */
  menuX: number
  menuY: number
  linkURL: string
  srcURL: string
  /** `none`, `image`, `video`, `audio`, `canvas`, … */
  mediaType: string
  selectionText: string
  isEditable: boolean
  editFlags: { canUndo: boolean; canRedo: boolean; canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean }
}

/** The page's own edit commands, as a browser's menu offers them. */
export type BrowserEdit = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'

/** The browser's own shortcuts, which the page hands up rather than keeps. */
export type BrowserShortcut = 'new-tab' | 'close-tab' | 'next-tab' | 'previous-tab' | 'find' | 'address' | 'devtools'
const SHORTCUTS: readonly string[] = ['new-tab', 'close-tab', 'next-tab', 'previous-tab', 'find', 'address', 'devtools']

export interface BrowserView {
  /** Goes in the pane, below the address bar. */
  readonly element: HTMLElement
  navigate(url: string): void
  back(): void
  forward(): void
  reload(): void
  stop(): void
  setZoom(factor: number): void
  /**
   * Called on every app render.
   *
   * A no-op for a `<webview>`, which the layout already moves — kept on the
   * interface because a runtime whose browser page is a native view over the
   * window would need it, and that is the whole point of there being an
   * interface here rather than a class.
   */
  sync(): void
  currentUrl(): string
  /**
   * The tab on show. Only that one is what `iaw browser` drives, and the
   * others stay loaded underneath it, so switching back does not reload.
   */
  setActive(active: boolean): void
  /** Highlights `text` in the page; `next` goes on from the last match. */
  find(text: string, forward: boolean, next: boolean): void
  stopFind(): void
  /** Runs one of the page's edit commands on whatever has focus in it. */
  edit(command: BrowserEdit): void
  /** Copies the image at that point of the page to the clipboard. */
  copyImageAt(x: number, y: number): void
  /** DevTools, open on the element at that point. */
  inspect(x: number, y: number): void
  toggleDevTools(): void
  /** Downloads it the way a click on a download link would, Save dialog and all. */
  download(url: string): void
  /** Its WebContents id once it has one, which main names it by. */
  webContentsId(): number | null
  /** The system print dialog, for the page. */
  print(): void
  /** The next click in the page points at an element instead of pressing it. */
  pick(on: boolean): void
  dispose(): void
}

/**
 * The pages that main may tell about a new tab, by their WebContents id.
 * Main knows a page only by that (see `guardOpener` in `browserGuard.ts`).
 */
const newTabTargets = new Map<number, (url: string, background: boolean) => void>()
let listening = false
function listenForNewTabs(): void {
  if (listening) return
  listening = true
  backend().onBrowserNewTab?.((p) => newTabTargets.get(p.guestId)?.(p.url, p.background))
}

/** Whether the page can be navigated back or forward, when that is knowable. */
export interface BrowserHistoryState {
  back: boolean
  forward: boolean
}

// --------------------------------------------------------------------- dom

/**
 * Electron's `<webview>`. Typed here rather than imported, because the renderer
 * is bundled for three runtimes and one type-only Electron import that survived
 * into the output would break the other two.
 */
interface WebviewElement extends HTMLElement {
  src: string
  canGoBack(): boolean
  canGoForward(): boolean
  goBack(): void
  goForward(): void
  reload(): void
  stop(): void
  getURL(): string
  setZoomFactor(factor: number): void
  undo(): void
  redo(): void
  cut(): void
  copy(): void
  paste(): void
  selectAll(): void
  inspectElement(x: number, y: number): void
  openDevTools(): void
  closeDevTools(): void
  isDevToolsOpened(): boolean
  downloadURL(url: string): void
  print(): void
}

export class DomBrowserView implements BrowserView {
  readonly element: HTMLElement
  private readonly view: WebviewElement
  private zoom = 1
  private active = true
  /** Its WebContents id, once it has one, under which main reaches it. */
  private guestId: number | null = null

  constructor(
    private readonly paneId: string,
    url: string,
    private readonly hooks: BrowserViewHooks
  ) {
    this.view = document.createElement('webview') as WebviewElement
    this.view.className = 'browser-view'
    // Its own partition, so a page here does not inherit or pollute anything,
    // and `persist:` so a login survives the pane being closed and reopened.
    this.view.setAttribute('partition', 'persist:browser')
    // On, so a link that opens a new tab and a sign-in popup reach main's
    // window-open handler at all: without the attribute, Electron drops them
    // before asking (measured). Main decides what each one may do — see
    // `popupPolicy` in `browserGuard.ts`: a new tab opens in this pane, a
    // popup gets a small window of its own, anything but a web address
    // nothing. (`allowpopups` is a boolean attribute: present is on, whatever
    // its value.)
    this.view.setAttribute('allowpopups', '')
    // The guest's one script — see `webviewPreload.ts` for why it has to exist
    // and what it is limited to. Resolved against the renderer's own URL,
    // because both are files we ship side by side.
    this.view.setAttribute('preload', new URL('../preload/webviewPreload.js', location.href).href)
    this.view.src = url
    this.element = this.view

    this.view.addEventListener('did-start-loading', this.onStart)
    this.view.addEventListener('did-stop-loading', this.onStop)
    this.view.addEventListener('did-navigate', this.onNavigate)
    this.view.addEventListener('did-navigate-in-page', this.onNavigate)
    this.view.addEventListener('did-fail-load', this.onFail)
    this.view.addEventListener('page-title-updated', this.onTitle)
    this.view.addEventListener('ipc-message', this.onGuestMessage)
    this.view.addEventListener('dom-ready', this.applyZoom)
    this.view.addEventListener('dom-ready', this.onReady)
    this.view.addEventListener('found-in-page', this.onFound)
    this.view.addEventListener('context-menu', this.onMenu)
    listenForNewTabs()
  }

  private readonly onReady = (): void => {
    let id: number | undefined
    try {
      id = (this.view as unknown as { getWebContentsId?: () => number }).getWebContentsId?.()
    } catch {
      return
    }
    if (typeof id !== 'number') return
    if (this.guestId !== null && this.guestId !== id) newTabTargets.delete(this.guestId)
    this.guestId = id
    newTabTargets.set(id, (url, background) => this.hooks.onNewTab(url, background))
    this.bindForAgents()
    this.hooks.onAttached?.(id)
  }

  /** Tells main which page is this pane's, so `iaw browser` can drive it. See `browserDriver.ts`. */
  private bindForAgents(): void {
    if (this.active && this.guestId !== null) backend().browserBind?.(this.paneId, this.guestId)
  }

  setActive(active: boolean): void {
    this.active = active
    this.view.classList.toggle('background', !active)
    if (active) this.bindForAgents()
  }

  find(text: string, forward: boolean, next: boolean): void {
    if (!text) return this.stopFind()
    this.guarded(() => (this.view as unknown as { findInPage(t: string, o: object): number }).findInPage(text, { forward, findNext: !next }))
  }

  stopFind(): void {
    this.guarded(() => (this.view as unknown as { stopFindInPage(a: string): void }).stopFindInPage('clearSelection'))
  }

  /**
   * The page has to have the focus back first: a click on the menu took it,
   * and Chromium runs an edit command in the focused page or not at all
   * (measured: Select all and Cut did nothing).
   */
  edit(command: BrowserEdit): void {
    this.view.focus()
    this.guarded(() => this.view[command]())
  }

  copyImageAt(x: number, y: number): void {
    if (this.guestId !== null) backend().browserCopyImage?.(this.guestId, x, y)
  }

  inspect(x: number, y: number): void {
    this.guarded(() => this.view.inspectElement(x, y))
  }

  toggleDevTools(): void {
    this.guarded(() => (this.view.isDevToolsOpened() ? this.view.closeDevTools() : this.view.openDevTools()))
  }

  download(url: string): void {
    this.guarded(() => this.view.downloadURL(url))
  }

  print(): void {
    this.guarded(() => this.view.print())
  }

  pick(on: boolean): void {
    // The page needs the keyboard, for Escape.
    if (on) this.view.focus()
    this.guarded(() => (this.view as unknown as { send(channel: string, ...args: unknown[]): void }).send('iaw:pick', on))
  }

  webContentsId(): number | null {
    return this.guestId
  }

  navigate(url: string): void {
    this.view.src = url
  }

  back(): void {
    this.guarded(() => this.view.goBack())
  }

  forward(): void {
    this.guarded(() => this.view.goForward())
  }

  reload(): void {
    this.guarded(() => this.view.reload())
  }

  stop(): void {
    this.guarded(() => this.view.stop())
  }

  setZoom(factor: number): void {
    this.zoom = factor
    this.applyZoom()
  }

  /** Nothing to do: the layout already moved the element. */
  sync(): void {}

  currentUrl(): string {
    try {
      return this.view.getURL()
    } catch {
      return ''
    }
  }

  /** Only a DOM view can answer this; a hosted one has no such API. */
  history(): BrowserHistoryState {
    try {
      return { back: this.view.canGoBack(), forward: this.view.canGoForward() }
    } catch {
      return { back: false, forward: false }
    }
  }

  dispose(): void {
    this.view.removeEventListener('did-start-loading', this.onStart)
    this.view.removeEventListener('did-stop-loading', this.onStop)
    this.view.removeEventListener('did-navigate', this.onNavigate)
    this.view.removeEventListener('did-navigate-in-page', this.onNavigate)
    this.view.removeEventListener('did-fail-load', this.onFail)
    this.view.removeEventListener('page-title-updated', this.onTitle)
    this.view.removeEventListener('ipc-message', this.onGuestMessage)
    this.view.removeEventListener('dom-ready', this.applyZoom)
    this.view.removeEventListener('dom-ready', this.onReady)
    this.view.removeEventListener('found-in-page', this.onFound)
    this.view.removeEventListener('context-menu', this.onMenu)
    if (this.guestId !== null) newTabTargets.delete(this.guestId)
    this.view.remove()
  }

  private guarded(run: () => void): void {
    try {
      run()
    } catch {
      /* the guest can be gone between the click and the call */
    }
  }

  private readonly applyZoom = (): void => {
    this.guarded(() => this.view.setZoomFactor(this.zoom))
  }

  private readonly onStart = (): void => this.hooks.onLoadingChange(true)
  private readonly onStop = (): void => this.hooks.onLoadingChange(false)

  private readonly onNavigate = (): void => {
    const url = this.currentUrl()
    if (url) this.hooks.onNavigate(url)
  }

  private readonly onFail = (event: Event): void => {
    const detail = event as Event & {
      errorCode?: number
      errorDescription?: string
      isMainFrame?: boolean
    }
    // Sub-resources fail all the time on a live page; not worth a banner.
    if (detail.isMainFrame === false) return
    // Cancelled by a newer navigation, not a failure anyone needs telling about.
    if (detail.errorCode === -3) return
    this.hooks.onFail(detail.errorDescription || 'Could not load that page')
  }

  private readonly onTitle = (event: Event): void => {
    const title = (event as Event & { title?: string }).title
    if (title) this.hooks.onTitle(title)
  }

  private readonly onFound = (event: Event): void => {
    const r = (event as Event & { result?: { activeMatchOrdinal?: number; matches?: number; finalUpdate?: boolean } }).result
    if (r && typeof r.matches === 'number') this.hooks.onFound(r.activeMatchOrdinal ?? 0, r.matches)
  }

  /** The last right-click's point in the page, from the guest preload. */
  private menuAt: { x: number; y: number; at: number } | null = null

  private readonly onMenu = (event: Event): void => {
    const p = (event as Event & { params?: Partial<BrowserMenuParams> }).params
    if (!p) return
    // The page's own report of the point, when it came with this right-click
    // (it does not from inside a frame): the page's corner plus that, zoomed.
    const rect = this.view.getBoundingClientRect()
    const at = this.menuAt && performance.now() - this.menuAt.at < 1000 ? this.menuAt : null
    this.menuAt = null
    const flags = p.editFlags ?? ({} as Partial<BrowserMenuParams['editFlags']>)
    this.hooks.onContextMenu({
      x: p.x ?? 0,
      y: p.y ?? 0,
      menuX: at ? rect.left + at.x * this.zoom : p.x ?? 0,
      menuY: at ? rect.top + at.y * this.zoom : p.y ?? 0,
      linkURL: p.linkURL ?? '',
      srcURL: p.srcURL ?? '',
      mediaType: p.mediaType ?? 'none',
      selectionText: p.selectionText ?? '',
      isEditable: Boolean(p.isEditable),
      editFlags: {
        canUndo: Boolean(flags.canUndo),
        canRedo: Boolean(flags.canRedo),
        canCut: Boolean(flags.canCut),
        canCopy: Boolean(flags.canCopy),
        canPaste: Boolean(flags.canPaste),
        canSelectAll: Boolean(flags.canSelectAll),
      },
    })
  }

  private readonly onGuestMessage = (event: Event): void => {
    const message = event as Event & { channel?: string; args?: unknown[] }
    if (message.channel === 'iaw:press') return this.hooks.onPress()
    if (message.channel === 'iaw:picked') return this.hooks.onPicked?.(readPicked(message.args?.[0]))
    if (message.channel === 'iaw:menu-at') {
      const [x, y] = message.args ?? []
      if (typeof x === 'number' && typeof y === 'number') this.menuAt = { x, y, at: performance.now() }
      return
    }
    if (message.channel === 'iaw:shortcut') {
      const name = message.args?.[0]
      if (typeof name === 'string' && SHORTCUTS.includes(name)) this.hooks.onShortcut(name as BrowserShortcut)
      return
    }
    if (message.channel !== 'iaw:zoom') return
    const what = message.args?.[0]
    if (what === 'in' || what === 'out' || what === 'reset') this.hooks.onZoomGesture(what)
  }
}
