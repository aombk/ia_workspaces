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
import { DomBrowserView, type BrowserEdit, type BrowserMenuParams, type BrowserShortcut } from './browserView'
import { hideContextMenu, showContextMenu, type MenuEntry } from './ui/contextMenu'
import { DEVICES, type BrowserEmulationInfo, type DevicePreset } from '../shared/devices'
import { formatPicked, type PickedElement } from '../shared/pickedElement'
import { typeToAgent } from './ui/agentPanes'
import { iconSvg } from './ui/workspaceIcon'
import { forgetVisit, loadHistory, recordTitle, recordVisit, suggest, type HistoryEntry } from './browserHistory'
import { pageFileName } from '../shared/pages'
import { stepZoom, ZOOM_DEFAULT, type AuxPane, type PaneZoom } from './auxPane'
import { isRunnable, type BrowserDownloadInfo, type BrowserTabInfo, type BrowserTabsReply, type BrowserTabsRequest } from '../shared/browserTabs'

/** Loads the page on show again, in a pane that is there; one not built yet loads it anyway. */
export function reloadBrowserPane(paneId: string): void {
  panes.get(paneId)?.reloadPage()
}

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

/**
 * Which pane lists which download, by main's number for it. Remembered, so a
 * download keeps reaching its pane after the tab it came from is closed.
 */
const downloadOwners = new Map<number, BrowserPane>()
let listeningDownloads = false
function listenForDownloads(): void {
  if (listeningDownloads) return
  listeningDownloads = true
  backend().onBrowserDownload?.((d) => {
    let owner = downloadOwners.get(d.id)
    if (!owner) {
      for (const pane of panes.values()) if (pane.hasGuest(d.guestId)) owner = pane
      if (!owner) return
      downloadOwners.set(d.id, owner)
    }
    owner.onDownload(d)
  })
}

let listeningEmulation = false
function listenForEmulation(): void {
  if (listeningEmulation) return
  listeningEmulation = true
  backend().onBrowserEmulation?.((e) => {
    for (const pane of panes.values()) if (pane.hasGuest(e.guestId)) pane.onEmulation(e)
  })
}

/** A pointer over a square: Lucide's `square-mouse-pointer` (ISC). */
const POINT_AT =
  'M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033zM21 11V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6'

/** Most kept in a pane's list; the oldest finished ones go. */
const MAX_DOWNLOADS = 50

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
  /** Laid out as a device by this pane (main has been asked). */
  emulated?: boolean
  /** Laid out as a device by an agent: what it said. */
  agentDevice?: BrowserEmulationInfo | null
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
  /** The page menu was opened, so a press in a page closes it. */
  private menuOpen = false
  private readonly downloadsButton: HTMLButtonElement
  private readonly downloadsPanel: HTMLDivElement
  private readonly downloadsList: HTMLDivElement
  /** Newest first. */
  private downloads: BrowserDownloadInfo[] = []
  /** The device the pane shows its pages as; null for the pane's own size. */
  private device: DevicePreset | null = null
  /** The zoom you had before a device that needed the page zoomed out to fit. */
  private userZoom: number | null = null
  private readonly deviceButton: HTMLButtonElement
  private readonly deviceBadge: HTMLButtonElement
  private deviceTimer: ReturnType<typeof setTimeout> | null = null
  private resizeWatch: ResizeObserver | null = null
  /** Pointing at an element for an agent: the button, and the note to go with it. */
  private readonly pickButton: HTMLButtonElement
  private readonly pickBar: HTMLDivElement
  private readonly pickName: HTMLSpanElement
  private readonly pickNote: HTMLTextAreaElement
  private picking: Tab | null = null
  private picked: { element: PickedElement; picture: Promise<string | null> } | null = null
  /** Suggestions from history under the address bar while you type. */
  private readonly suggestBox: HTMLDivElement
  private suggestions: HistoryEntry[] = []
  /** The one the arrow keys are on; -1 for none, when Enter goes where you typed. */
  private suggested = -1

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
    this.address.addEventListener('input', () => this.showSuggestions())
    // Ahead of the handler below, which navigates on Enter: the arrow keys,
    // Enter on a suggestion and Escape belong to the suggestions while open.
    this.address.addEventListener('keydown', (e) => {
      if (this.suggestBox.hidden) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const n = this.suggestions.length
        this.suggested = e.key === 'ArrowDown' ? (this.suggested + 1) % n : this.suggested <= 0 ? n - 1 : this.suggested - 1
        this.paintSuggestions()
      } else if (e.key === 'Enter' && this.suggested >= 0) {
        const url = this.suggestions[this.suggested].url
        this.hideSuggestions()
        this.navigate(url)
        this.address.blur()
      } else if (e.key === 'Escape') {
        this.hideSuggestions()
      } else if (e.key === 'Delete' && e.shiftKey && this.suggested >= 0 && this.suggestions[this.suggested].visits) {
        // As in Chrome: Shift+Delete forgets the one you are on.
        forgetVisit(this.suggestions[this.suggested].url)
        this.showSuggestions()
      } else {
        return
      }
      e.preventDefault()
      e.stopImmediatePropagation()
    })
    this.address.addEventListener('blur', () => {
      this.hideSuggestions()
      this.editing = false
      this.address.value = this.current.view.currentUrl() || this.current.url
    })
    this.address.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this.hideSuggestions()
        this.navigate(addressOrSearch(this.address.value))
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

    this.suggestBox = document.createElement('div')
    this.suggestBox.className = 'browser-suggest'
    this.suggestBox.hidden = true
    // A press here must not blur the address bar first, which would hide the
    // list before its click arrived.
    this.suggestBox.addEventListener('mousedown', (e) => e.preventDefault())
    bar.appendChild(this.suggestBox)

    // Only there when the page is not at 100%, like a browser's own indicator,
    // and clicking it puts things back — which is what you want after zooming
    // past what you meant to.
    this.zoomBadge = document.createElement('button')
    this.zoomBadge.className = 'browser-zoom'
    this.zoomBadge.hidden = true
    this.zoomBadge.title = 'Reset zoom (Ctrl+0)'
    this.zoomBadge.addEventListener('click', () => this.setZoom(ZOOM_DEFAULT))
    bar.appendChild(this.zoomBadge)

    // Which device the page is seen as, when it is not the pane's own size.
    this.deviceBadge = document.createElement('button')
    this.deviceBadge.className = 'browser-zoom browser-device-badge'
    this.deviceBadge.hidden = true
    this.deviceBadge.addEventListener('click', () => this.resetDevice())
    bar.appendChild(this.deviceBadge)

    this.pickButton = navButton('', 'Point at something on the page and tell your agent about it', () => this.setPicking(!this.picking))
    this.pickButton.appendChild(iconSvg({ d: POINT_AT }))
    bar.appendChild(this.pickButton)
    bar.appendChild(navButton('⌕', 'Find in page (Ctrl+F)', () => this.openFind()))
    this.deviceButton = navButton('▯', 'See the page as a phone, tablet, laptop or desktop', () => this.deviceMenu())
    bar.appendChild(this.deviceButton)
    bar.appendChild(navButton('+', 'New tab (Ctrl+T)', () => this.newTab()))

    this.downloadsButton = navButton('⤓', 'Downloads', () => this.toggleDownloads())
    this.downloadsButton.classList.add('browser-downloads-btn')
    this.downloadsButton.hidden = true
    bar.appendChild(this.downloadsButton)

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

    // The element pointed at, and what you want to say about it.
    this.pickBar = document.createElement('div')
    this.pickBar.className = 'browser-pick'
    this.pickBar.hidden = true
    this.pickName = document.createElement('span')
    this.pickName.className = 'browser-pick-name'
    this.pickNote = document.createElement('textarea')
    this.pickNote.className = 'text-input browser-pick-note'
    this.pickNote.rows = 2
    this.pickNote.placeholder = 'What about it? “Make this bigger.” Enter to hand it over, Shift+Enter for a new line.'
    this.pickNote.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        void this.sendPicked()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.dropPicked()
      }
      e.stopPropagation()
    })
    const pickRow = document.createElement('div')
    pickRow.className = 'browser-pick-row'
    pickRow.append(
      this.pickName,
      textButton('Pick another', 'Point at something else', () => this.setPicking(true)),
      textButton('Give to agent', 'Type it into the agent in this workspace, for you to send', () => void this.sendPicked()),
      navButton('×', 'Close (Escape)', () => this.dropPicked())
    )
    this.pickBar.append(pickRow, this.pickNote)
    this.element.appendChild(this.pickBar)

    // Downloads: a list under the address bar, opened by ⤓ or by a new one.
    this.downloadsPanel = document.createElement('div')
    this.downloadsPanel.className = 'browser-downloads'
    this.downloadsPanel.hidden = true
    const head = document.createElement('div')
    head.className = 'browser-downloads-head'
    const heading = document.createElement('span')
    heading.textContent = 'Downloads'
    head.append(
      heading,
      textButton('Clear', 'Remove the finished ones from the list', () => {
        this.downloads = this.downloads.filter((d) => d.state === 'progressing')
        this.renderDownloads()
      }),
      navButton('×', 'Close', () => (this.downloadsPanel.hidden = true))
    )
    this.downloadsList = document.createElement('div')
    this.downloadsList.className = 'browser-downloads-list'
    this.downloadsPanel.append(head, this.downloadsList)
    this.element.appendChild(this.downloadsPanel)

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
        if (e.key === 'Escape' && this.picking) {
          e.preventDefault()
          e.stopPropagation()
          return this.setPicking(false)
        }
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
    listenForDownloads()
    listenForEmulation()
    // A device layout is sized to the pane: done again when the pane resizes.
    this.resizeWatch = new ResizeObserver(() => {
      if (!this.device) return
      if (this.deviceTimer) clearTimeout(this.deviceTimer)
      this.deviceTimer = setTimeout(() => this.applyDevice(), 150)
    })
    this.resizeWatch.observe(this.views)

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
    this.resizeWatch?.disconnect()
    if (this.deviceTimer) clearTimeout(this.deviceTimer)
    this.deviceTimer = null
    if (panes.get(this.paneId) === this) panes.delete(this.paneId)
    for (const [id, owner] of downloadOwners) if (owner === this) downloadOwners.delete(id)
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

  reloadPage(): void {
    this.current.view.reload()
  }

  /** Whether that page is one of this pane's tabs. */
  hasGuest(guestId: number): boolean {
    return this.tabs.some((t) => t.view.webContentsId() === guestId)
  }

  /**
   * A download from one of this pane's pages, new or moved on. Listed once it
   * has somewhere to go: one whose Save dialog was cancelled never shows.
   */
  onDownload(d: BrowserDownloadInfo): void {
    const i = this.downloads.findIndex((x) => x.id === d.id)
    if (i < 0) {
      if (!d.file) return
      this.downloads.unshift(d)
      const finished = this.downloads.filter((x) => x.state !== 'progressing')
      if (this.downloads.length > MAX_DOWNLOADS && finished.length) {
        const drop = finished[finished.length - 1]
        this.downloads = this.downloads.filter((x) => x !== drop)
      }
      this.downloadsPanel.hidden = false
    } else {
      this.downloads[i] = d
    }
    this.renderDownloads()
  }

  private showSuggestions(): void {
    this.suggestions = suggest(loadHistory(), this.address.value, Date.now())
    // Words that are not an address are a search, and the list says so on
    // its first row, so Enter never sends what you typed anywhere unseen.
    const text = this.address.value.trim()
    if (text && !normalise(text)) this.suggestions.unshift({ url: searchUrl(text), title: `Search ${SEARCH_NAME} for “${text}”`, visits: 0, last: 0 })
    this.suggested = -1
    if (!this.suggestions.length) return this.hideSuggestions()
    // Under the address field, as wide as it.
    this.suggestBox.style.left = `${this.address.offsetLeft}px`
    this.suggestBox.style.width = `${this.address.offsetWidth}px`
    this.suggestBox.hidden = false
    this.paintSuggestions()
  }

  private paintSuggestions(): void {
    this.suggestBox.replaceChildren(
      ...this.suggestions.map((s, i) => {
        const row = document.createElement('div')
        row.className = 'browser-suggestion' + (i === this.suggested ? ' selected' : '')
        const title = document.createElement('span')
        title.className = 'browser-suggestion-title'
        title.textContent = s.title || s.url
        const url = document.createElement('span')
        url.className = 'browser-suggestion-url'
        url.textContent = s.title ? s.url : ''
        const forget = document.createElement('button')
        forget.className = 'browser-suggestion-forget'
        forget.textContent = '×'
        forget.title = 'Remove from history (Shift+Delete)'
        if (!s.visits) forget.hidden = true
        forget.addEventListener('click', (e) => {
          e.stopPropagation()
          forgetVisit(s.url)
          this.showSuggestions()
        })
        row.append(title, url, forget)
        row.addEventListener('click', () => {
          this.hideSuggestions()
          this.navigate(s.url)
          this.address.blur()
        })
        return row
      })
    )
  }

  private hideSuggestions(): void {
    this.suggestBox.hidden = true
    this.suggested = -1
  }

  private setPicking(on: boolean): void {
    this.picking?.view.pick(false)
    this.picking = on ? this.current : null
    this.picking?.view.pick(true)
    this.pickButton.classList.toggle('active', on)
    this.setStatus(on ? 'Click the thing you mean. Escape to stop.' : this.current.status)
  }

  /** What the page answered: the element clicked, or null for Escape. */
  private onPicked(tab: Tab, element: PickedElement | null): void {
    if (this.picking !== tab) return
    this.picking = null
    this.pickButton.classList.remove('active')
    this.setStatus(tab.status)
    if (!element) return
    const id = tab.view.webContentsId()
    // Taken now, while the page still shows it.
    const picture = id === null ? Promise.resolve(null) : (backend().browserPicture?.(id, element.rect) ?? Promise.resolve(null)).catch(() => null)
    this.picked = { element, picture }
    this.pickName.textContent = element.text ? `${element.tag}  “${element.text}”` : element.tag
    this.pickName.title = element.selector
    this.pickBar.hidden = false
    // From inside the page, the keyboard has to come back to this document.
    tab.view.element.blur()
    window.focus()
    this.pickNote.focus()
  }

  private async sendPicked(): Promise<void> {
    const picked = this.picked
    if (!picked) return
    const picture = await picked.picture
    typeToAgent(this.paneId, formatPicked(picked.element, this.pickNote.value, picture), this.pickButton, 'What you pointed at', () => {
      if (this.picked === picked) this.dropPicked()
    })
  }

  private dropPicked(): void {
    this.picked = null
    this.pickNote.value = ''
    this.pickBar.hidden = true
  }

  private deviceMenu(): void {
    const r = this.deviceButton.getBoundingClientRect()
    const agent = this.current.agentDevice
    showContextMenu(r.left, r.bottom + 4, [
      { label: "This pane's size", checked: !this.device && !agent, onClick: () => this.resetDevice() },
      'separator',
      ...DEVICES.map((d) => ({
        label: d.label,
        shortcut: `${d.width} × ${d.height}`,
        checked: this.device?.name === d.name,
        onClick: () => this.setDevice(d),
      })),
    ])
  }

  private setDevice(d: DevicePreset | null): void {
    this.device = d
    this.applyDevice()
  }

  /** Back to the pane's own size, whoever set the device. */
  private resetDevice(): void {
    for (const tab of this.tabs) {
      const id = tab.view.webContentsId()
      if (tab.agentDevice && id !== null) backend().browserEmulate?.(id, null)
      tab.agentDevice = null
    }
    this.setDevice(null)
  }

  /**
   * Lays every tab out as the pane's device. One no wider than the pane is
   * emulated at its width and the pane's height, so all of it scrolls into
   * view; a computer wider than the pane is shown whole by zooming the page
   * out instead, since an emulated size the pane cannot show would be cut
   * off (and a scaled one loses the agent's clicks: measured).
   */
  private applyDevice(): void {
    const d = this.device
    const w = this.views.clientWidth
    const h = this.views.clientHeight
    if (d && (w < 50 || h < 50)) return // out of sight: done when it is shown
    const zoomOut = !!d && !d.mobile && d.width > w
    for (const tab of this.tabs) {
      const id = tab.view.webContentsId()
      if (id === null || tab.agentDevice) continue
      if (d && !zoomOut) {
        backend().browserEmulate?.(id, { width: d.width, height: Math.max(200, Math.min(h, 4000)), mobile: d.mobile, label: d.label })
        tab.emulated = true
      } else if (tab.emulated) {
        backend().browserEmulate?.(id, null)
        tab.emulated = false
      }
    }
    // The page's edges, drawn: the pane's own size, or the device's width.
    const framed = !!d && !zoomOut && d.width < w
    this.views.classList.toggle('device', framed)
    if (framed) this.views.style.setProperty('--device-width', `${d!.width}px`)
    if (d) {
      if (this.userZoom === null) this.userZoom = this.zoomFactor
      this.applyZoom(zoomOut ? w / d.width : ZOOM_DEFAULT)
    } else if (this.userZoom !== null) {
      this.applyZoom(this.userZoom)
      this.userZoom = null
    }
    this.showDevice()
  }

  /** An agent laid one of this pane's pages out as a device, or stopped. */
  onEmulation(e: BrowserEmulationInfo): void {
    const tab = this.tabs.find((t) => t.view.webContentsId() === e.guestId)
    if (!tab) return
    if (e.byAgent) tab.agentDevice = e.width === null ? null : e
    else if (e.width === null) tab.agentDevice = null
    this.showDevice()
  }

  private showDevice(): void {
    const agent = this.current?.agentDevice
    const d = this.device
    let text = ''
    if (agent) text = `${agent.label ?? `${agent.width} × ${agent.height}`} · agent`
    else if (d) text = this.userZoom !== null && this.zoomFactor !== ZOOM_DEFAULT ? `${d.label} · ${Math.round(this.zoomFactor * 100)}%` : d.label
    this.deviceBadge.hidden = !text
    this.deviceBadge.textContent = text
    this.deviceBadge.title = agent ? 'An agent is seeing this page as that device; click for the pane size again' : 'Seen as that device; click for the pane size again'
    this.deviceButton.classList.toggle('active', !!text)
  }

  private toggleDownloads(): void {
    this.downloadsPanel.hidden = !this.downloadsPanel.hidden
  }

  private renderDownloads(): void {
    const busy = this.downloads.some((d) => d.state === 'progressing')
    this.downloadsButton.hidden = this.downloads.length === 0
    this.downloadsButton.classList.toggle('busy', busy)
    this.downloadsButton.title = busy ? 'Downloads (in progress)' : 'Downloads'
    if (!this.downloads.length) this.downloadsPanel.hidden = true
    this.downloadsList.replaceChildren(
      ...this.downloads.map((d) => {
        const row = document.createElement('div')
        row.className = 'browser-download' + (d.state === 'completed' ? '' : ` ${d.state}`)
        const text = document.createElement('div')
        text.className = 'browser-download-text'
        const name = document.createElement('span')
        name.className = 'browser-download-name'
        name.textContent = d.name
        name.title = d.file || d.url
        const meta = document.createElement('span')
        meta.className = 'browser-download-meta'
        meta.textContent = downloadMeta(d)
        text.append(name, meta)
        row.appendChild(text)
        if (d.state === 'progressing' && d.total > 0) {
          const bar = document.createElement('div')
          bar.className = 'browser-download-bar'
          bar.style.setProperty('--done', `${Math.min(100, (d.received / d.total) * 100)}%`)
          text.appendChild(bar)
        }
        const act = (action: 'open' | 'show' | 'cancel') => () => backend().browserDownloadAction?.(d.id, action)
        if (d.state === 'completed') {
          const open = textButton('Open', 'Open the file', act('open'))
          if (isRunnable(d.name)) {
            open.disabled = true
            open.title = 'A program: start it from its folder if you mean to'
          }
          row.append(open, textButton('Show in folder', 'Show the file in its folder', act('show')))
        } else if (d.state === 'progressing') {
          row.append(textButton('Cancel', 'Stop this download', act('cancel')))
        }
        return row
      })
    )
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
      case 'devtools':
        this.current.view.toggleDevTools()
        return true
    }
  }

  /** The right-click menu for a page, placed where the click was. */
  private pageMenu(tab: Tab, p: BrowserMenuParams): void {
    if (tab !== this.current) return
    const view = tab.view
    const history = view.history()
    const openTab = (url: string, background: boolean): void => {
      const next = normalise(url)
      if (!next) return
      const at = this.tabs.indexOf(tab) + 1
      if (this.addTab(next, at) === null) return
      if (background) this.saveTabs()
      else this.select(at)
    }
    const entries = pageMenuEntries(p, {
      back: history.back ? () => view.back() : undefined,
      forward: history.forward ? () => view.forward() : undefined,
      reload: () => view.reload(),
      print: () => view.print(),
      openTab,
      openExternal: (url) => void backend().openExternal(url),
      copyText: (text) => void navigator.clipboard.writeText(text).catch(() => undefined),
      copyImage: () => view.copyImageAt(p.x, p.y),
      download: (url) => view.download(url),
      edit: (command: BrowserEdit) => view.edit(command),
      find: (text) => {
        this.findInput.value = text
        this.openFind()
      },
      inspect: () => view.inspect(p.x, p.y),
    })
    showContextMenu(p.menuX, p.menuY, entries)
    this.menuOpen = true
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
        if (next !== tab.url) recordVisit(next)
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
        // A new page knows nothing of the button.
        if (loading && this.picking === tab) this.setPicking(false)
        if (tab === this.current) this.showTab()
      },
      onFail: (message: string) => {
        tab.status = message
        if (tab === this.current) this.setStatus(message)
      },
      onTitle: (title: string) => {
        recordTitle(tab.view.currentUrl() || tab.url, title)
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
      onContextMenu: (params: BrowserMenuParams) => this.pageMenu(tab, params),
      // A new tab, or one whose page came back, takes the pane's device.
      onAttached: () => {
        tab.emulated = false
        if (this.device) this.applyDevice()
      },
      // A click back in the page never reaches this document, where the menu
      // listens for one, so the page says so instead.
      onPress: () => {
        if (!this.menuOpen) return
        this.menuOpen = false
        hideContextMenu()
      },
      onPicked: (element: PickedElement | null) => this.onPicked(tab, element),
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
    button.addEventListener('pointerdown', (e) => this.dragTab(tab, e))

    this.tabs.splice(at, 0, tab)
    this.strip.insertBefore(button, this.strip.children[at] ?? null)
    this.views.appendChild(tab.view.element)
    this.strip.hidden = this.tabs.length < 2
    this.element.dataset.ownTabs = this.tabs.length < 2 ? 'new' : 'all'
    return tab
  }

  /**
   * Dragging a tab along the strip to reorder it. It moves as the pointer
   * passes the middle of its neighbour, and it is put on show as it starts
   * to move, as in a browser.
   */
  private dragTab(tab: Tab, down: PointerEvent): void {
    if (down.button !== 0 || (down.target as HTMLElement).classList.contains('browser-tab-close')) return
    const startX = down.clientX
    let dragging = false
    const move = (e: PointerEvent): void => {
      if (!dragging && Math.abs(e.clientX - startX) < 5) return
      if (!dragging) {
        dragging = true
        tab.button.classList.add('dragging')
        tab.button.setPointerCapture(down.pointerId)
        // The tab being dragged is the one you are looking at, as in a browser.
        if (tab !== this.current) this.select(this.tabs.indexOf(tab))
      }
      const from = this.tabs.indexOf(tab)
      const mids = this.tabs.map((t) => {
        const r = t.button.getBoundingClientRect()
        return r.left + r.width / 2
      })
      const to = dropIndex(mids, e.clientX, from)
      if (to !== from) this.moveTab(from, to)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      tab.button.classList.remove('dragging')
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  /** Moves a tab to another place in the strip; the one on show stays on show. */
  private moveTab(from: number, to: number): void {
    const shown = this.current
    const [tab] = this.tabs.splice(from, 1)
    this.tabs.splice(to, 0, tab)
    this.strip.insertBefore(tab.button, this.tabs[to + 1]?.button ?? null)
    this.active = this.tabs.indexOf(shown)
    this.saveTabs()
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
    if (this.picking && this.picking !== this.tabs[index]) this.setPicking(false)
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
    this.showDevice()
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

  /** Zoom you asked for: it ends a device layout, which sets its own. */
  private setZoom(factor: number): void {
    if (this.device) {
      this.device = null
      this.applyDevice()
    }
    this.applyZoom(factor)
  }

  private applyZoom(factor: number): void {
    this.zoomFactor = factor
    for (const tab of this.tabs) tab.view.setZoom(factor)
    this.zoomBadge.hidden = factor === ZOOM_DEFAULT || this.device !== null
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

/**
 * Where a dragged tab belongs, given the middles of the tabs as they now
 * stand (its own included) and the pointer: past a neighbour's middle, it
 * takes that neighbour's place. Exported for the tests.
 */
export function dropIndex(mids: number[], x: number, from: number): number {
  let to = from
  while (to > 0 && x < mids[to - 1]) to--
  while (to < mids.length - 1 && x > mids[to + 1]) to++
  return to
}

/** Which tab is on show after closing one: the one after it, or the last. */
export function tabAfterClose(active: number, closed: number, left: number): number {
  if (left <= 0) return 0
  if (closed < active) return active - 1
  if (closed > active) return active
  return Math.min(closed, left - 1)
}

/** What the page menu's items do; an action left out is a row left out or greyed. */
export interface PageMenuActions {
  back?: () => void
  forward?: () => void
  reload: () => void
  print(): void
  openTab(url: string, background: boolean): void
  openExternal(url: string): void
  copyText(text: string): void
  copyImage(): void
  download(url: string): void
  edit(command: BrowserEdit): void
  find(text: string): void
  inspect(): void
}

/**
 * The right-click menu for what was under the pointer, as a browser builds it:
 * a link's rows, an image's, the edit rows for a field or a selection, and
 * the page's own last. Exported for the tests.
 */
export function pageMenuEntries(p: BrowserMenuParams, act: PageMenuActions): MenuEntry[] {
  const groups: MenuEntry[][] = []
  const link = normalise(p.linkURL) ? p.linkURL : ''
  if (link) {
    groups.push([
      { label: 'Open link in new tab', onClick: () => act.openTab(link, false) },
      { label: 'Open link in background tab', onClick: () => act.openTab(link, true) },
      { label: 'Open link in your browser', onClick: () => act.openExternal(link) },
      { label: 'Copy link address', onClick: () => act.copyText(link) },
      { label: 'Save link as…', onClick: () => act.download(link) },
    ])
  }
  const src = normalise(p.srcURL) ? p.srcURL : ''
  if (p.mediaType === 'image' && src) {
    groups.push([
      { label: 'Open image in new tab', onClick: () => act.openTab(src, false) },
      { label: 'Copy image', onClick: () => act.copyImage() },
      { label: 'Copy image address', onClick: () => act.copyText(src) },
      { label: 'Save image as…', onClick: () => act.download(src) },
    ])
  } else if ((p.mediaType === 'video' || p.mediaType === 'audio') && src) {
    const what = p.mediaType
    groups.push([
      { label: `Open ${what} in new tab`, onClick: () => act.openTab(src, false) },
      { label: `Copy ${what} address`, onClick: () => act.copyText(src) },
      { label: `Save ${what} as…`, onClick: () => act.download(src) },
    ])
  }
  const f = p.editFlags
  if (p.isEditable) {
    groups.push(
      [
        { label: 'Undo', shortcut: 'Ctrl+Z', disabled: !f.canUndo, onClick: () => act.edit('undo') },
        { label: 'Redo', shortcut: 'Ctrl+Y', disabled: !f.canRedo, onClick: () => act.edit('redo') },
      ],
      [
        { label: 'Cut', shortcut: 'Ctrl+X', disabled: !f.canCut, onClick: () => act.edit('cut') },
        { label: 'Copy', shortcut: 'Ctrl+C', disabled: !f.canCopy, onClick: () => act.edit('copy') },
        { label: 'Paste', shortcut: 'Ctrl+V', disabled: !f.canPaste, onClick: () => act.edit('paste') },
        { label: 'Select all', shortcut: 'Ctrl+A', disabled: !f.canSelectAll, onClick: () => act.edit('selectAll') },
      ]
    )
  } else if (p.selectionText.trim()) {
    const text = p.selectionText.trim().replace(/\s+/g, ' ')
    const shown = text.length > 24 ? `${text.slice(0, 24)}…` : text
    groups.push([
      { label: 'Copy', shortcut: 'Ctrl+C', onClick: () => act.edit('copy') },
      { label: `Find “${shown}” in page`, onClick: () => act.find(text) },
    ])
  }
  if (!link && !src && !p.isEditable && !p.selectionText.trim()) {
    groups.push([
      { label: 'Back', disabled: !act.back, onClick: () => act.back?.() },
      { label: 'Forward', disabled: !act.forward, onClick: () => act.forward?.() },
      { label: 'Reload', onClick: () => act.reload() },
      { label: 'Print…', onClick: () => act.print() },
    ])
  }
  groups.push([{ label: 'Inspect', shortcut: 'F12', onClick: () => act.inspect() }])
  return groups.flatMap((g, i) => (i ? ['separator' as const, ...g] : g))
}

/** The browser shortcut a key press in the pane's chrome stands for. */
function shortcutFor(e: KeyboardEvent): BrowserShortcut | null {
  if (e.key === 'F12' && !e.ctrlKey && !e.metaKey && !e.altKey) return 'devtools'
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

/** A tab's name until its page has a title: the site, or the file for a page off this disk. */
function hostOf(url: string): string {
  const file = pageFileName(url)
  if (file) return file
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/** The line under a download's name: progress, or how it ended. Exported for the tests. */
export function downloadMeta(d: Pick<BrowserDownloadInfo, 'state' | 'received' | 'total'>): string {
  switch (d.state) {
    case 'completed':
      return formatBytes(d.total || d.received)
    case 'cancelled':
      return 'Cancelled'
    case 'interrupted':
      return 'Failed'
    default:
      return d.total > 0
        ? `${Math.floor((d.received / d.total) * 100)}% · ${formatBytes(d.received)} of ${formatBytes(d.total)}`
        : `${formatBytes(d.received)}`
  }
}

/** 1023 B, 1.5 KB, 12 MB: one decimal below 10. */
export function formatBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return i === 0 ? `${v} B` : `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

function textButton(text: string, title: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button')
  button.className = 'browser-text-btn'
  button.textContent = text
  button.title = title
  button.addEventListener('click', onClick)
  return button
}

function navButton(glyph: string, title: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button')
  button.className = 'browser-btn'
  button.textContent = glyph
  button.title = title
  button.addEventListener('click', onClick)
  return button
}

/** The search engine for words typed in the address bar: one that does not track who asked. */
export const SEARCH_NAME = 'DuckDuckGo'
export function searchUrl(text: string): string {
  return `https://duckduckgo.com/?q=${encodeURIComponent(text.trim())}`
}

/**
 * What Enter in the address bar goes to: the address, or, for words that are
 * not one, a search for them. Only typing does this; a link, an agent and a
 * saved tab still get `normalise` and nothing else.
 */
export function addressOrSearch(raw: string): string {
  const text = raw.trim()
  return normalise(text) || (text ? searchUrl(text) : '')
}

/**
 * Turns what someone typed into something to navigate to.
 *
 * A bare `localhost:5173` is the overwhelmingly common input here and is not a
 * URL — it parses as the `localhost:` scheme with `5173` as its path. Anything
 * with a dot or a colon is treated as an address and given `http://`; the rest
 * is not an address. (Typed in the address bar, it is a search: see
 * `addressOrSearch`, and the suggestion row that shows it before Enter.)
 *
 * `file:` and `data:` are refused. A pane that can be pointed at the local disk
 * or at arbitrary inline markup is a different security proposition from one
 * that shows web pages. An HTML file of yours is shown through an address of
 * its own instead: see `main/pageServer.ts`.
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
