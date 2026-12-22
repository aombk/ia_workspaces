import { backend } from '../backend'
import {
  AGENT_SESSION_TTL_MS,
  DEFAULT_NOTIFICATIONS,
  DEFAULT_SETTINGS,
  EDITOR_MODES,
  WORKSPACE_COLORS,
  readWireKind,
  shellTargetFor,
  wireKind,
  type AgentSession,
  type BoardPlacement,
  type EditorMode,
  type HistoryScope,
  type NotificationRecord,
  type PaneActivity,
  type PaneAgentState,
  type PaneNode,
  MONITOR_BLOCKS,
  type MonitorDock,
  type PaneKind,
  type PaneState,
  type PersistedState,
  type Settings,
  type ShellKind,
  type ShellTarget,
  type TerminalTabState,
  type OpenWithApp,
  type WeatherPlace,
  type Workspace,
  type AppWindowKind,
  type StateRevision,
  type WindowInfo,
  type WindowView,
  type WindowMode,
} from '../shared/types'
import { jsonEqual, merge3 } from '../shared/merge3'
import { readWorkspaceIcon } from '../shared/workspaceIcons'
import type { PullRequestStatus } from '../shared/pullRequest'
import { mergePills, type StatusPill } from '../shared/statusPills'
import { homeOfWorkspace, MAIN_WINDOW, ownerOfTab } from '../shared/windowLayout'
import { makePreset, presetTabs, readPresets, type WorkspacePreset } from '../shared/workspacePreset'
import { fadedMinutes, sortSiblings, usagePlaces, WORKSPACE_ORDERS, type WorkspaceUsage } from '../shared/workspaceUsage'

import { parseWslPath, toWslSharePath } from '../shared/wsl'
import { fallbackCwd } from '../shared/platform'
import {
  IMAGE_FILTERS,
  IMAGE_LAYOUTS,
  IMAGE_SORTS,
  type ImageFilter,
  type ImageLayout,
  type ImageSort,
} from '../shared/images'
import {
  exportWorkspaces,
  importWorkspaces,
  subtreeOf,
  type WorkspaceFile,
} from '../shared/workspaceFile'
import type { ExternalApp } from '../shared/types'
import type { PaneJob } from '../shared/jobs'
import { pageFileName } from '../shared/pages'
import type { InterfaceTheme, TerminalTheme } from '../shared/themes'

/**
 * The row highlighted in a workspace's file tree.
 *
 * `isDir` travels with the path because selecting a folder means something to
 * the images pane — the gallery fills with that folder, without your having to
 * open it — and by the time the selection has reached the store there is
 * nothing left that knows which rows were folders.
 */
export interface TreeSelection {
  path: string
  isDir: boolean
}

/** Shared, and frozen: returned on every miss, so it must not be written to. */
const EMPTY_SELECTION: TreeSelection = Object.freeze({ path: '', isDir: false })

/** One drawn line of the sidebar: a workspace, and how deep it is nested. */
export interface SidebarRow {
  workspace: Workspace
  depth: number
  /** Whether anything is nested under it, so the row can draw a fold. */
  hasChildren: boolean
}

type Listener = () => void

let cachedDefaultCwd: string | null = null

/**
 * Where a pane goes when nothing better is known — a repaired workspace, a
 * folder that has been deleted, the first workspace on a fresh install.
 *
 * Lazy, and that is load-bearing rather than a style choice. ES imports are
 * evaluated before the importing module's body, so `entry.electron.ts` has not
 * reached its `setBackend(...)` line by the time this module is initialised:
 * asking for the backend at module scope throws before the window ever opens.
 * Cached on first use instead, which is also all the memoisation this needs —
 * the platform cannot change while the window is open.
 *
 * `capabilities` is read defensively because the workspace tests drive the
 * store through a minimal backend stub that has no need to describe a host.
 */
function defaultCwd(): string {
  if (cachedDefaultCwd === null) {
    cachedDefaultCwd = fallbackCwd(backend().capabilities?.platform ?? 'windows')
  }
  return cachedDefaultCwd
}

const SCHEMA_VERSION = 4
/** Notification history is bounded so a long session can't grow without end. */
const MAX_NOTIFICATIONS = 200

/** The four edges and "off", for checking what came off disk. */
const MONITOR_DOCKS = new Set<MonitorDock>(['off', 'left', 'right', 'top', 'bottom'])

const EMPTY: PersistedState = {
  version: SCHEMA_VERSION,
  workspaces: [],
  activeWorkspaceId: null,
  sidebarWidth: 230,
  sidebarCollapsed: false,
  treeWidth: 260,
  gitFilesWidth: 300,
  gitHistoryWidth: 420,
  // Checked on the way in rather than trusted: this comes off disk, and a
  // document carrying `monitorDock: "banana"` would otherwise put a CSS class
  // of that name on the layout and hide the terminals behind a panel with no
  // size. Same reason `PANE_KINDS` is checked at runtime.
  // Off until asked for. It starts a small process every few seconds, and that
  // is not a thing to switch on for somebody without being asked — the same
  // judgement the sidebar strip already makes.
  monitorDock: 'off' as MonitorDock,
  monitorDockSize: 300,
  monitorHidden: [] as string[],
  monitorOrder: [] as string[],
  window: { width: 1360, height: 860, maximized: false },
  settings: DEFAULT_SETTINGS,
}

/**
 * The single source of truth for the UI.
 *
 * Normalisation lives here rather than in a host process because the renderer
 * owns the schema and every host must agree — a host store is a plain
 * JSON passthrough, so anything not defaulted here would arrive undefined.
 */
/**
 * What something on screen is asking of you, loudest first.
 *
 * `'blocked'` is an agent parked on a human: it stops for you and only the
 * agent saying otherwise releases it. `'notice'` is something that happened
 * and you have not seen — a run that finished, a bell, a long command ending —
 * and looking at it is what settles it. The two get different blink rates, so
 * the rate itself ranks them without a second colour.
 */
export type Demand = 'blocked' | 'notice' | 'none'

const DEMAND_RANK: Record<Demand, number> = { blocked: 2, notice: 1, none: 0 }

/** The longest a change waits to be written while more keep arriving. */
const SAVE_MAX_WAIT_MS = 2000

/**
 * Whether two reports from the same pane would draw the same thing: equal in
 * everything but the two clocks every report moves on.
 */
function sameAgentShown(a: PaneAgentState, b: PaneAgentState): boolean {
  const { updatedAt: _a, lastOutputAt: _b, ...left } = a
  const { updatedAt: _c, lastOutputAt: _d, ...right } = b
  return JSON.stringify(left) === JSON.stringify(right)
}

/** The louder of two demands, for folding panes into tabs into workspaces. */
export function louder(a: Demand, b: Demand): Demand {
  return DEMAND_RANK[a] >= DEMAND_RANK[b] ? a : b
}

class WorkspaceState {
  private data: PersistedState = structuredClone(EMPTY)
  private listeners = new Set<Listener>()
  private saveTimer: number | null = null
  /** When the pending save must go, however many changes follow it. */
  private saveDueBy = 0

  /**
   * Which window this store is drawing, and what kind of window that is.
   *
   * Every window runs its own copy of this store over the one document main
   * holds. They differ in two things only: which tabs are theirs to show (see
   * `ownsTab`), and what they have selected (see `WindowView`).
   */
  windowId: string = MAIN_WINDOW
  windowKind: AppWindowKind = 'main'
  /** The windows open now, this one included, as main last listed them. */
  openWindows: WindowInfo[] = []
  /**
   * The document as main last sent it, and its revision.
   *
   * A save says which revision it was built on, so main can tell this window's
   * edits from everything it simply had not heard about yet. And an incoming
   * revision is merged over this window's own unsent edits using this as the
   * common ancestor. See `merge3`.
   */
  private synced: PersistedState | null = null
  private syncedRev = 0
  /** Saves sent and not yet seen coming back as a revision. */
  private awaitingAcks = 0
  /**
   * A workspace this window asked the list to switch to, and when.
   *
   * Linked, a pane window's selection is the main window's, so picking one
   * here is a request to the main window — and a revision built before it got
   * there would otherwise switch this window straight back for a moment.
   */
  private pendingFollow: { id: string; at: number } | null = null
  /** Set while a tab is being opened for another window; see `openTabsIn`. */
  private tabsGoTo: string | null = null
  /** Told when this window has looked at something, so the others stop flagging it. */
  private seenListener: ((seen: { panes: string[]; workspaces: string[] }) => void) | null = null

  /** Panes with unseen activity, shown as a dot on the tab and workspace. */
  readonly attention = new Set<string>()
  /** Newest first. Ephemeral: cleared on restart, like the panes themselves. */
  notifications: NotificationRecord[] = []
  /**
   * Live per-pane status. Not persisted: it describes processes, and those do
   * not survive a restart either.
   */
  private readonly activity = new Map<string, PaneActivity>()
  private readonly agents = new Map<string, PaneAgentState>()
  /** Panes running a command that is not an agent. See `PaneStatus.command`. */
  private readonly commands = new Set<string>()
  private readonly runEndedListeners = new Set<(paneId: string) => void>()
  /** Jobs each pane has declared over `iaw job`. See `shared/jobs.ts`. */
  private readonly jobs = new Map<string, PaneJob[]>()
  /** Named statuses per pane, from `iaw status`. Not saved: they die with the shell. */
  private readonly pills = new Map<string, StatusPill[]>()
  private readonly jobListeners = new Set<(paneId: string) => void>()

  async load(): Promise<void> {
    const windows = backend().windows
    if (windows) {
      this.windowId = windows.id
      this.windowKind = windows.kind
      const first = await windows.loadState()
      this.synced = first.doc as PersistedState
      this.syncedRev = first.rev
      this.data = normalize(first.doc)
      this.readViewFromDoc()
      windows.onState((next) => this.adoptRevision(next))
      this.openWindows = await windows.list()
      windows.onChanged((list) => {
        this.openWindows = list
        this.emit()
      })
      windows.onSeen((seen) => this.settleFromElsewhere(seen))
    } else {
      this.data = normalize(await backend().loadState())
      backend().onExternalStateChange((external) => this.mergeExternal(normalize(external)))
    }
    // Only the main window starts somebody off with a workspace: another
    // window opening onto an empty document is opening onto one that the main
    // window is about to fill.
    if (!this.data.workspaces.length && this.windowId === MAIN_WINDOW) this.seedFirstWorkspace()
    if (!this.data.activeWorkspaceId && this.data.workspaces[0]) {
      this.data.activeWorkspaceId = this.data.workspaces[0].id
    }
    this.fixView()
    this.emit()

    // The two ways the app ends, and each needs its own hook. Closing the
    // window unloads this page, so `pagehide` runs here first. Quitting
    // (Cmd+Q, a logout) reaches main before any window closes, so main calls
    // this itself — by name, through `executeJavaScript`, which returns only
    // once it has run, and so once the save inside it has landed. Either way
    // the save goes synchronously; see `flushNow`.
    // Optional-called: the store also runs in the test suites against a bare
    // stand-in for `window`, which has timers and nothing else.
    window.addEventListener?.('pagehide', () => this.flushNow())
    ;(window as unknown as { __iawFlushState?: () => void }).__iawFlushState = () => this.flushNow()
    this.watchOrder()
  }

  // ------------------------------------------------------------------ usage

  private orderedAt = 0

  /**
   * Sorts the list at start, and again on coming back to the app after half a
   * day away — the one moment it may move while the app runs, before
   * anything on it is being reached for.
   */
  private watchOrder(): void {
    if (this.isOverview) return
    window.addEventListener?.('focus', () => {
      if (Date.now() - this.orderedAt > 12 * 3_600_000) void this.reorder()
    })
    void this.reorder()
  }

  /**
   * Works the sorted order out again: the places by use, or the folder sizes.
   * Only when this is called does anything move — at start, on changing the
   * order or the half-life, and on coming back to the app after half a day.
   * By name needs nothing worked out, and manual is yours.
   *
   * The main window's job: it writes what the order is decided by and every
   * window sorts by that, so two windows cannot disagree about the order.
   */
  async reorder(): Promise<void> {
    if (this.windowId !== MAIN_WINDOW || this.isOverview) return
    const order = this.data.settings.workspaceOrder
    if (order !== 'use' && order !== 'size') return
    this.orderedAt = Date.now()
    let changed = false
    if (order === 'use') {
      // The time log's spans, read fresh: it is where the hours already are.
      const spans = await backend().timeSpans?.().catch(() => null)
      if (!spans) return
      const minutes = fadedMinutes(spans, this.orderedAt, this.data.settings.workspaceHalfLifeDays)
      const places = usagePlaces(this.data.workspaces, minutes)
      for (const w of this.data.workspaces) {
        const place = places.get(w.id)
        if (place === undefined || w.usage?.place === place) continue
        w.usage = { ...w.usage, place }
        changed = true
      }
    } else {
      // One folder at a time: a big tree is a lot of disk to walk, and the
      // app is starting up while this runs.
      const measured = new Map<string, number>()
      for (const w of [...this.data.workspaces]) {
        if (w.sshHost || !w.cwd) continue
        const bytes = await backend().space?.dirSize(w.cwd).catch(() => undefined)
        if (typeof bytes === 'number') measured.set(w.id, bytes)
      }
      // Laid on the document as it is now, which may have moved on while the folders were walked.
      for (const w of this.data.workspaces) {
        const bytes = measured.get(w.id)
        if (bytes === undefined || w.usage?.bytes === bytes) continue
        w.usage = { ...w.usage, bytes }
        changed = true
      }
    }
    if (changed) this.commit()
  }

  // ---------------------------------------------------------------- windows

  get isOverview(): boolean {
    return this.windowKind === 'overview'
  }

  /** Whether this window shows the tab. Every tab is shown in exactly one window. */
  ownsTab(tab: TerminalTabState): boolean {
    return ownerOfTab(tab) === this.windowId
  }

  /** The tabs of a workspace that this window shows, in order. */
  tabsHere(workspace: Workspace): TerminalTabState[] {
    return workspace.tabs.filter((t) => this.ownsTab(t))
  }

  /** Whether this window is where the workspace lives — see `homeOfWorkspace`. */
  ownsWorkspace(workspace: Workspace): boolean {
    return homeOfWorkspace(workspace) === this.windowId
  }

  /**
   * Whether this window's sidebar lists the workspace: it lives here, or some
   * of its tabs are here. Each window has its own list; a workspace spread over
   * several monitors is in the list of each window it is spread over. The
   * overview lists everything.
   */
  listedHere(workspace: Workspace): boolean {
    // Linked, there is one list and every window shows it when it shows one.
    if (this.isOverview || this.linked) return true
    return this.ownsWorkspace(workspace) || workspace.tabs.some((t) => this.ownsTab(t))
  }

  /** The window a workspace lives in, as the window list knows it. */
  homeWindowOf(workspace: Workspace): WindowInfo | null {
    return this.openWindows.find((w) => w.id === homeOfWorkspace(workspace)) ?? null
  }

  /**
   * The other windows, each with how many workspaces live there — what the
   * foot of the sidebar offers in place of listing them.
   */
  otherWindowLists(): Array<{ window: WindowInfo; workspaces: Workspace[] }> {
    if (this.linked) return []
    return this.openWindows
      .filter((w) => w.id !== this.windowId && w.kind !== 'overview')
      .map((window) => ({
        window,
        workspaces: this.data.workspaces.filter((ws) => homeOfWorkspace(ws) === window.id),
      }))
      .filter((entry) => entry.workspaces.length)
  }

  /**
   * Which other windows hold tabs of this workspace, each with how many.
   * In window order, so "Window 2" comes before "Window 3".
   */
  elsewhere(workspace: Workspace): Array<{ window: WindowInfo; tabs: TerminalTabState[] }> {
    const out: Array<{ window: WindowInfo; tabs: TerminalTabState[] }> = []
    for (const window of this.openWindows) {
      if (window.id === this.windowId) continue
      const tabs = workspace.tabs.filter((t) => ownerOfTab(t) === window.id)
      if (tabs.length) out.push({ window, tabs })
    }
    return out
  }

  /** The window a tab is in, as the window list knows it. */
  windowOfTab(tab: TerminalTabState): WindowInfo | null {
    return this.openWindows.find((w) => w.id === ownerOfTab(tab)) ?? null
  }

  /** "Window 2", or "the main window". */
  windowName(window: WindowInfo): string {
    return window.kind === 'main' ? 'Main window' : window.kind === 'overview' ? 'Overview' : `Window ${window.number}`
  }

  /** Windows a tab could be sent to from here: every other one that shows tabs. */
  otherTabWindows(): WindowInfo[] {
    return this.openWindows.filter((w) => w.id !== this.windowId && w.kind !== 'overview')
  }

  /** Whether the windows follow one list. See `WindowMode`. */
  get linked(): boolean {
    return this.data.windowMode === 'linked'
  }

  get windowMode(): WindowMode {
    return this.data.windowMode ?? 'separate'
  }

  setWindowMode(mode: WindowMode): void {
    if (this.windowMode === mode) return
    if (mode === 'separate') delete this.data.windowMode
    else this.data.windowMode = mode
    this.commit()
  }

  private get ownView(): WindowView | undefined {
    return this.windowId === MAIN_WINDOW ? undefined : this.data.views?.[this.windowId]
  }

  /** Whether this window keeps its own workspace while the list switches. Never the main window, which is the list. */
  get pinned(): boolean {
    return Boolean(this.ownView?.pinned)
  }

  /** Whether this window's workspace is whatever the main window's list has picked. */
  get followsList(): boolean {
    return this.linked && this.windowId !== MAIN_WINDOW && !this.isOverview && !this.pinned
  }

  /** Whether this window shows the workspace list. The main window always does. */
  get listShown(): boolean {
    if (this.windowId === MAIN_WINDOW || this.isOverview) return true
    return this.ownView?.listShown ?? !this.linked
  }

  setListShown(shown: boolean): void {
    this.editOwnView({ listShown: shown })
  }

  /**
   * Pins this window to the workspace it is showing, or lets it follow the list
   * again — at once, to whatever the list has picked.
   */
  setPinned(pinned: boolean): void {
    if (this.windowId === MAIN_WINDOW) return
    if (!pinned && this.synced?.activeWorkspaceId) this.data.activeWorkspaceId = this.synced.activeWorkspaceId
    this.editOwnView({ pinned: pinned || undefined })
  }

  private editOwnView(patch: Partial<WindowView>): void {
    if (this.windowId === MAIN_WINDOW) return
    const views = { ...(this.data.views ?? {}) }
    const view: WindowView = {
      ...(views[this.windowId] ?? { activeWorkspaceId: this.data.activeWorkspaceId, activeTabs: {} }),
      ...patch,
    }
    for (const key of Object.keys(view) as Array<keyof WindowView>) if (view[key] === undefined) delete view[key]
    views[this.windowId] = view
    this.data.views = views
    this.commit()
  }

  /**
   * The window that should take a tab opened from here for this workspace, or
   * null for this one.
   *
   * Only linked, where the main window is the list and the tree and the panes
   * are on other monitors: a file opened from the tree belongs beside the
   * workspace's other tabs, not in the window you happened to click in. A
   * workspace with tabs here keeps getting them here. One with none anywhere
   * goes to a pane window too, if this window is purely the list.
   */
  paneWindowFor(workspace: Workspace): string | null {
    if (!this.linked || this.isOverview || this.tabsHere(workspace).length) return null
    const away = this.elsewhere(workspace).find((e) => e.window.kind === 'workspace')
    if (away) return away.window.id
    if (this.windowId !== MAIN_WINDOW) return null
    if (this.data.workspaces.some((w) => this.tabsHere(w).length)) return null
    const pinned = new Set(
      Object.entries(this.data.views ?? {})
        .filter(([, v]) => v.pinned)
        .map(([id]) => id)
    )
    return this.openWindows.find((w) => w.kind === 'workspace' && !pinned.has(w.id))?.id ?? null
  }

  /** The tab another window is showing for a workspace. */
  tabShownIn(windowId: string, workspace: Workspace): TerminalTabState | null {
    const there = workspace.tabs.filter((t) => ownerOfTab(t) === windowId)
    const wanted = windowId === MAIN_WINDOW ? workspace.activeTabId : this.data.views?.[windowId]?.activeTabs[workspace.id]
    return there.find((t) => t.id === wanted) ?? there[0] ?? null
  }

  /**
   * Runs `open` with every tab it creates belonging to another window, and
   * returns the ids of those tabs.
   *
   * Made there from the start, rather than made here and moved, so this window
   * never mounts one and never starts its terminal: the window it is for does,
   * once it hears of it.
   */
  openTabsIn(windowId: string, open: () => void): string[] {
    const before = new Set(this.data.workspaces.flatMap((w) => w.tabs.map((t) => t.id)))
    this.tabsGoTo = windowId
    try {
      open()
    } finally {
      this.tabsGoTo = null
    }
    return this.data.workspaces.flatMap((w) => w.tabs.map((t) => t.id)).filter((id) => !before.has(id))
  }

  onLocalSeen(cb: (seen: { panes: string[]; workspaces: string[] }) => void): void {
    this.seenListener = cb
  }

  /**
   * A revision from main: another window's save, this window's own coming
   * back, or main's own edit.
   *
   * With nothing of this window's still on its way, the revision is simply
   * taken. With something — a save not sent yet, or sent and not back — the
   * revision is merged under this window's copy, so an edit made here a
   * moment ago is not wiped by a revision built before it arrived.
   *
   * What this window has selected is its own and is kept, except when main
   * made the revision itself: that is a window being opened or tabs being sent
   * here, and showing what was sent is the point of sending it.
   */
  private adoptRevision(next: StateRevision): void {
    if (next.from === this.windowId) this.awaitingAcks = Math.max(0, this.awaitingAcks - 1)
    const incoming = next.doc as PersistedState
    const view = next.from === '' ? null : this.captureView()

    // A title waiting for its lazy save is a local edit too: taken whole, the
    // revision would put the old one back.
    if (this.isOverview || (this.saveTimer === null && this.lazySaveTimer === null && this.awaitingAcks === 0)) {
      // Nothing changed for this window: its own save, come back as it went.
      if (this.synced && jsonEqual(incoming, this.toSaved())) {
        this.synced = incoming
        this.syncedRev = next.rev
        return
      }
      this.data = normalize(incoming)
    } else {
      this.data = normalize(merge3(this.synced, this.toSaved(), incoming, 'ours'))
    }
    this.synced = incoming
    this.syncedRev = next.rev

    if (view) this.applyView(view)
    else this.readViewFromDoc()
    this.fixView()
    this.emit()
  }

  /** What this window has selected, to put back after a revision replaces the document. */
  private captureView(): { active: string | null; tabs: Map<string, string | null> } {
    return {
      active: this.data.activeWorkspaceId,
      tabs: new Map(this.data.workspaces.map((w) => [w.id, w.activeTabId])),
    }
  }

  private applyView(view: { active: string | null; tabs: Map<string, string | null> }): void {
    // Following the list, the workspace is the revision's; the tabs are still ours.
    if (!this.followList() && view.active && this.data.workspaces.some((w) => w.id === view.active)) {
      this.data.activeWorkspaceId = view.active
    }
    for (const w of this.data.workspaces) {
      const tab = view.tabs.get(w.id)
      if (tab && w.tabs.some((t) => t.id === tab)) w.activeTabId = tab
    }
  }

  /**
   * This window's selection, from the document. The main window's is the
   * document's own fields and needs nothing doing; any other's is its entry in
   * `views`.
   */
  private readViewFromDoc(): void {
    if (this.windowId === MAIN_WINDOW) return
    const view = this.data.views?.[this.windowId]
    for (const w of this.data.workspaces) {
      const tab = view?.activeTabs[w.id]
      w.activeTabId = tab && w.tabs.some((t) => t.id === tab) ? tab : null
    }
    // Following the list, the workspace is the document's own: the main window's.
    if (this.followList()) return
    const wanted = view?.activeWorkspaceId
    this.data.activeWorkspaceId =
      wanted && this.data.workspaces.some((w) => w.id === wanted)
        ? wanted
        : (this.data.workspaces.find((w) => this.tabsHere(w).length)?.id ?? this.data.workspaces[0]?.id ?? null)
  }

  /**
   * Puts the list's workspace on screen, when this window follows the list.
   *
   * The document has just been replaced, so the active workspace is already
   * the main window's — unless this window asked for another a moment ago and
   * the main window has not got there yet, in which case the request stands.
   */
  private followList(): boolean {
    if (!this.followsList) return false
    const wanted = this.pendingFollow
    if (!wanted || Date.now() - wanted.at > 2000 || !this.data.workspaces.some((w) => w.id === wanted.id)) {
      this.pendingFollow = null
    } else if (this.data.activeWorkspaceId === wanted.id) this.pendingFollow = null
    else this.data.activeWorkspaceId = wanted.id
    return true
  }

  /**
   * Keeps the selection pointing at things this window shows: each workspace's
   * tab at one of its tabs here, or nothing when it has none here.
   */
  private fixView(): void {
    for (const w of this.data.workspaces) {
      const current = w.tabs.find((t) => t.id === w.activeTabId)
      if (current && this.ownsTab(current)) continue
      w.activeTabId = this.tabsHere(w)[0]?.id ?? null
    }
    const active = this.data.workspaces.find((w) => w.id === this.data.activeWorkspaceId)
    if (!active || !this.listedHere(active)) {
      this.data.activeWorkspaceId =
        this.data.workspaces.find((w) => this.listedHere(w))?.id ?? (this.isOverview ? (this.data.workspaces[0]?.id ?? null) : null)
    }
  }

  /**
   * The document as this window saves it.
   *
   * The main window's is its document. Any other window leaves the main
   * window's selection exactly as it found it and writes its own into `views`,
   * so two windows looking at different things never argue about it.
   */
  private toSaved(): PersistedState {
    const doc = forDisk(this.data)
    if (this.windowId === MAIN_WINDOW) return doc
    const synced = this.synced
    const held = new Map((synced?.workspaces ?? []).map((w) => [w.id, w.activeTabId ?? null]))
    const activeTabs: Record<string, string> = {}
    for (const w of doc.workspaces) {
      if (w.activeTabId) activeTabs[w.id] = w.activeTabId
      w.activeTabId = held.has(w.id) ? held.get(w.id)! : (w.tabs.find((t) => !t.windowId)?.id ?? null)
    }
    doc.activeWorkspaceId = synced?.activeWorkspaceId ?? null
    const own = this.ownView
    const view: WindowView = {
      activeWorkspaceId: this.data.activeWorkspaceId,
      activeTabs,
      ...(own?.pinned ? { pinned: true } : {}),
      ...(typeof own?.listShown === 'boolean' ? { listShown: own.listShown } : {}),
    }
    doc.views = { ...(synced?.views ?? {}), [this.windowId]: view }
    return doc
  }

  /** Another window looked at these: stop flagging them here too. */
  private settleFromElsewhere(seen: { panes: string[]; workspaces: string[] }): void {
    let changed = false
    for (const paneId of seen.panes) {
      if (this.attention.delete(paneId)) changed = true
      if (this.paneBlocked(paneId) && !this.seenInput.has(paneId)) {
        this.seenInput.add(paneId)
        changed = true
      }
    }
    for (const id of seen.workspaces) {
      if (!this.seenInputWorkspaces.has(id)) {
        this.seenInputWorkspaces.add(id)
        changed = true
      }
    }
    if (changed) this.emit()
  }

  private announceSeen(panes: string[], workspaces: string[]): void {
    if (panes.length || workspaces.length) this.seenListener?.({ panes, workspaces })
  }

  /**
   * Another ia_workspaces instance rewrote the shared workspace file. We take its
   * structure but keep our own active selection and window state, so the other
   * app's focus doesn't yank this one around.
   */
  private mergeExternal(external: PersistedState): void {
    const keepActive = this.data.activeWorkspaceId
    const keepTabs = new Map(this.data.workspaces.map((w) => [w.id, w.activeTabId]))

    this.data = {
      ...external,
      activeWorkspaceId: external.workspaces.some((w) => w.id === keepActive)
        ? keepActive
        : external.activeWorkspaceId,
      window: this.data.window,
      workspaces: external.workspaces.map((w) => {
        const mine = keepTabs.get(w.id)
        return { ...w, activeTabId: w.tabs.some((t) => t.id === mine) ? mine! : w.activeTabId }
      }),
    }
    this.emit()
  }

  private seedFirstWorkspace(): void {
    this.data.workspaces = [this.makeWorkspace('Home', defaultCwd())]
    this.data.activeWorkspaceId = this.data.workspaces[0].id
  }

  private makeWorkspace(name: string, cwd: string): Workspace {
    const color = WORKSPACE_COLORS[this.data.workspaces.length % WORKSPACE_COLORS.length]
    return {
      id: crypto.randomUUID(),
      name,
      cwd,
      color,
      tabs: [],
      activeTabId: null,
      // Made in this window, so listed in this window.
      ...(this.windowId !== MAIN_WINDOW ? { windowId: this.windowId } : {}),
    }
  }

  subscribe(cb: Listener): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  /**
   * Called when a pane's agent stops working, with the pane it happened in.
   *
   * A separate list from `subscribe`, because this is a *moment* rather than a
   * state: the ordinary listeners fire on every change and cannot tell "an
   * agent is idle" — which is true for hours — from "an agent has just this
   * second finished", which is the only thing anything here wants to act on.
   *
   * It exists so that what is read from a transcript after a turn can be read
   * *when the turn ends* rather than on the next minute's poll. Deliberately
   * not a place to put work: a listener here runs inside the state change that
   * fired it.
   */
  onAgentRunEnded(cb: (paneId: string) => void): () => void {
    this.runEndedListeners.add(cb)
    return () => this.runEndedListeners.delete(cb)
  }

  /**
   * A pane's jobs changed. Its own channel, not `emit`.
   *
   * A job may report several times a second, and `emit` repaints the sidebar,
   * the tab strip, the inbox and every pane — all to move one bar along one
   * strip. Nothing else in the window depends on a job's progress, so the one
   * thing that draws it is the one thing told.
   */
  onPaneJobs(cb: (paneId: string) => void): () => void {
    this.jobListeners.add(cb)
    return () => this.jobListeners.delete(cb)
  }

  private emit(): void {
    for (const cb of this.listeners) cb()
  }

  /** Notify the UI and schedule a write. */
  private commit(): void {
    this.fixView()
    this.emit()
    this.save()
  }

  save(): void {
    // The overview reads the document and never writes it.
    if (this.isOverview) return
    // Debounced, but not forever. A Claude Code pane animates its title
    // several times a second while it works, and each frame is a change; with
    // a plain debounce the write waited until every agent went quiet, and a
    // new tab made meanwhile was only on disk if nothing crashed first.
    const now = Date.now()
    if (this.saveTimer === null) this.saveDueBy = now + SAVE_MAX_WAIT_MS
    else window.clearTimeout(this.saveTimer)
    this.saveTimer = window.setTimeout(
      () => {
        this.saveTimer = null
        this.send(false)
      },
      Math.max(0, Math.min(250, this.saveDueBy - now))
    )
  }

  /** Sends a save now rather than at the end of the debounce. */
  saveNow(): void {
    if (this.isOverview) return
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer)
    this.saveTimer = null
    this.send(false)
  }

  private send(sync: boolean): void {
    const windows = backend().windows
    if (!windows) {
      if (sync) backend().saveStateSync(forDisk(this.data))
      else void backend().saveState(forDisk(this.data))
      return
    }
    this.awaitingAcks++
    const doc = this.toSaved()
    if (sync) windows.saveStateSync(doc, this.syncedRev)
    else void windows.saveState(doc, this.syncedRev)
  }

  /**
   * Sends a save still waiting on its timer, now, and blocks until main has it.
   *
   * The debounce above is what lets every keystroke of a rename call `save`
   * without a disk write each — and it is also a quarter of a second in which
   * the change exists only in this window. Quitting inside it lost the change:
   * main flushes its own copy and kills itself, and the one in here never left.
   * Nothing to do when no save is pending, which is nearly always.
   */
  flushNow(): void {
    if (this.saveTimer === null && this.lazySaveTimer === null) return
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer)
    if (this.lazySaveTimer !== null) window.clearTimeout(this.lazySaveTimer)
    this.saveTimer = null
    this.lazySaveTimer = null
    try {
      this.send(true)
    } catch {
      // A host without a synchronous save. The ordinary one may still land.
      this.send(false)
    }
  }

  // ---------------------------------------------------------------- getters

  get state(): PersistedState {
    return this.data
  }

  get settings(): Settings {
    return this.data.settings
  }

  get workspaces(): Workspace[] {
    return this.data.workspaces
  }

  get activeWorkspace(): Workspace | null {
    return this.data.workspaces.find((w) => w.id === this.data.activeWorkspaceId) ?? null
  }

  get activeTab(): TerminalTabState | null {
    const w = this.activeWorkspace
    if (!w) return null
    const tab = w.tabs.find((t) => t.id === w.activeTabId) ?? null
    // Only ever a tab this window shows: everything that reads this mounts it.
    return tab && this.ownsTab(tab) ? tab : null
  }

  get activePane(): PaneState | null {
    const tab = this.activeTab
    if (!tab) return null
    return tab.panes.find((p) => p.id === tab.activePaneId) ?? null
  }

  workspaceOfPane(paneId: string): Workspace | null {
    return (
      this.data.workspaces.find((w) => w.tabs.some((t) => t.panes.some((p) => p.id === paneId))) ??
      null
    )
  }

  tabOfPane(paneId: string): TerminalTabState | null {
    for (const w of this.data.workspaces) {
      const tab = w.tabs.find((t) => t.panes.some((p) => p.id === paneId))
      if (tab) return tab
    }
    return null
  }

  pane(paneId: string): PaneState | null {
    for (const w of this.data.workspaces) {
      for (const t of w.tabs) {
        const p = t.panes.find((x) => x.id === paneId)
        if (p) return p
      }
    }
    return null
  }

  tab(tabId: string): TerminalTabState | null {
    for (const w of this.data.workspaces) {
      const t = w.tabs.find((x) => x.id === tabId)
      if (t) return t
    }
    return null
  }

  /** True when the pane is visible and the window has focus. */
  isAttended(paneId: string): boolean {
    if (!document.hasFocus()) return false
    const tab = this.activeTab
    if (!tab || tab.activePaneId !== paneId) return false
    return tab.panes.some((p) => p.id === paneId)
  }

  // ------------------------------------------------------------- workspaces

  addWorkspace(name: string, cwd: string): Workspace {
    const workspace = this.makeWorkspace(name, cwd)
    this.data.workspaces.push(workspace)
    this.data.activeWorkspaceId = workspace.id
    this.commit()
    return workspace
  }

  /**
   * Moves a whole tab, and its panes, into another workspace.
   *
   * The panes come with it and keep running — their shells are already alive
   * and have nothing to do with which list the tab is filed under. Only the
   * two workspaces' active-tab pointers need repairing, since one just lost the
   * tab it was showing and the other should show what it just gained.
   */
  moveTabToWorkspace(tabId: string, targetWorkspaceId: string): boolean {
    const source = this.data.workspaces.find((w) => w.tabs.some((t) => t.id === tabId))
    const target = this.data.workspaces.find((w) => w.id === targetWorkspaceId)
    if (!source || !target || source.id === target.id) return false

    const at = source.tabs.findIndex((t) => t.id === tabId)
    const [tab] = source.tabs.splice(at, 1)
    // Next to where it was, so a workspace it is dropped on lands it at the end
    // rather than in front of whatever you were already looking at.
    target.tabs.push(tab)

    if (source.activeTabId === tabId) {
      source.activeTabId = source.tabs[Math.min(at, source.tabs.length - 1)]?.id ?? null
    }
    target.activeTabId = tabId
    this.data.activeWorkspaceId = target.id
    this.commit()
    return true
  }

  // ---------------------------------------------------------------- tree

  /**
   * The sidebar, flattened into the rows it draws.
   *
   * Children follow their parent immediately, so the flat `workspaces` array
   * stays the single source of order: reordering is still an array move, and a
   * parent cannot drift away from what it holds.
   *
   * `expandAll` ignores every fold — the collapsed rail passes it, because
   * there is no room to draw a twisty there and a shut parent would otherwise
   * take its children off the sidebar with nothing left to reopen them by.
   */
  sidebarRows(expandAll = false): SidebarRow[] {
    // This window's list only. A workspace whose parent is listed elsewhere is
    // drawn at the top level here rather than not at all.
    const listed = this.data.workspaces.filter((w) => this.listedHere(w))
    const ids = new Set(listed.map((w) => w.id))
    const byParent = new Map<string | null, Workspace[]>()
    for (const w of listed) {
      const key = w.parentId && ids.has(w.parentId) ? w.parentId : null
      const bucket = byParent.get(key)
      if (bucket) bucket.push(w)
      else byParent.set(key, [w])
    }

    const order = this.data.settings.workspaceOrder
    if (order !== 'manual') {
      for (const [key, group] of byParent) byParent.set(key, sortSiblings(group, order))
    }

    const rows: SidebarRow[] = []
    const walk = (parentId: string | null, depth: number): void => {
      for (const workspace of byParent.get(parentId) ?? []) {
        const children = byParent.get(workspace.id) ?? []
        rows.push({ workspace, depth, hasChildren: children.length > 0 })
        if (children.length && (expandAll || !workspace.collapsed)) {
          walk(workspace.id, depth + 1)
        }
      }
    }
    walk(null, 0)
    return rows
  }

  childrenOf(workspaceId: string): Workspace[] {
    return this.data.workspaces.filter((w) => w.parentId === workspaceId)
  }

  toggleCollapsed(workspaceId: string): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w) return
    w.collapsed = !w.collapsed
    this.commit()
  }

  /**
   * Nests one workspace under another, or lifts it back to the top level.
   *
   * Refuses to make a workspace its own ancestor — dropping a parent onto its
   * own child would otherwise detach the whole subtree from the tree and it
   * would vanish from the sidebar with no way back.
   *
   * The subtree moves with it, and lands directly after the new parent so the
   * flat array still reads in drawn order.
   */
  setWorkspaceParent(workspaceId: string, parentId: string | null): void {
    const workspace = this.data.workspaces.find((w) => w.id === workspaceId)
    if (!workspace || workspaceId === parentId) return
    if ((workspace.parentId ?? null) === (parentId ?? null)) return
    if (parentId && this.isDescendant(parentId, workspaceId)) return

    const subtree = this.subtreeOf(workspaceId)
    const keep = new Set(subtree.map((w) => w.id))
    const rest = this.data.workspaces.filter((w) => !keep.has(w.id))

    workspace.parentId = parentId
    // After the new parent's *last* descendant, so a dropped workspace joins at
    // the bottom of what is already there. Inserting straight after the parent
    // would silently make it the first child, which is not what dropping onto a
    // row looks like it should do.
    let anchor = rest.length - 1
    if (parentId) {
      anchor = rest.findIndex((w) => w.id === parentId)
      for (let i = anchor + 1; i < rest.length; i++) {
        if (!this.hasAncestor(rest[i], parentId, rest)) break
        anchor = i
      }
    }
    rest.splice(anchor + 1, 0, ...subtree)
    this.data.workspaces = rest

    // A parent that just gained a child while shut would swallow it silently.
    if (parentId) {
      const parent = this.data.workspaces.find((w) => w.id === parentId)
      if (parent?.collapsed) parent.collapsed = false
    }
    this.commit()
  }

  /** Whether `workspace` sits anywhere beneath `ancestor`, within `pool`. */
  private hasAncestor(workspace: Workspace, ancestor: string, pool: Workspace[]): boolean {
    let at: Workspace | undefined = workspace
    for (let i = 0; i < 64 && at; i++) {
      if (at.parentId === ancestor) return true
      at = pool.find((w) => w.id === at!.parentId)
    }
    return false
  }

  /** The workspace and everything beneath it, in drawn order. */
  private subtreeOf(workspaceId: string): Workspace[] {
    const out: Workspace[] = []
    const walk = (id: string) => {
      const self = this.data.workspaces.find((w) => w.id === id)
      if (!self) return
      out.push(self)
      for (const child of this.data.workspaces.filter((w) => w.parentId === id)) walk(child.id)
    }
    walk(workspaceId)
    return out
  }

  private isDescendant(candidate: string, ancestor: string): boolean {
    let at = this.data.workspaces.find((w) => w.id === candidate)
    for (let i = 0; i < 64 && at; i++) {
      if (at.parentId === ancestor) return true
      at = this.data.workspaces.find((w) => w.id === at!.parentId)
    }
    return false
  }

  /** Whether anything nested under this workspace is waiting or shouting. */
  // ------------------------------------------------------------ workspaces

  renameWorkspace(id: string, name: string): void {
    const w = this.data.workspaces.find((x) => x.id === id)
    if (!w) return
    w.name = name.trim() || w.name
    this.commit()
  }

  /**
   * Moves the workspace's root. The docked tree follows, because a tree left
   * pointing inside the folder you just moved away from is never what was
   * meant.
   */
  setWorkspaceCwd(id: string, cwd: string): void {
    const w = this.data.workspaces.find((x) => x.id === id)
    if (!w) return
    w.cwd = cwd
    w.treeCwd = undefined
    this.commit()
  }

  /** Where the docked tree is browsing. Does not touch the workspace root. */
  setTreeCwd(id: string, cwd: string): void {
    const w = this.data.workspaces.find((x) => x.id === id)
    if (!w) return
    w.treeCwd = cwd === w.cwd ? undefined : cwd
    this.commit()
  }

  setWorkspaceColor(id: string, color: string): void {
    const w = this.data.workspaces.find((x) => x.id === id)
    if (!w) return
    w.color = color
    this.commit()
  }

  /** Undefined is the plain dot again. */
  setWorkspaceIcon(id: string, icon: string | undefined): void {
    const w = this.data.workspaces.find((x) => x.id === id)
    if (!w) return
    w.icon = icon
    this.commit()
  }

  /**
   * The GUI programs a workspace opens.
   *
   * Stored on the workspace rather than in settings because that is what makes
   * them a property of the project: the plugin host belongs to the plugin, and
   * a workspace saved to a file and opened on another machine should still know
   * what it runs. See `ExternalApp`.
   */
  addApp(workspaceId: string, app: ExternalApp): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w) return
    w.apps = [...(w.apps ?? []), app]
    this.commit()
  }

  updateApp(workspaceId: string, appId: string, patch: Partial<ExternalApp>): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    const app = w?.apps?.find((a) => a.id === appId)
    if (!w || !app) return
    Object.assign(app, patch)
    this.commit()
  }

  removeApp(workspaceId: string, appId: string): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w?.apps) return
    w.apps = w.apps.filter((a) => a.id !== appId)
    this.commit()
  }

  /** Every configured program in every workspace, for the host's sync call. */
  allApps(): Array<{ workspaceId: string; app: ExternalApp }> {
    return this.data.workspaces.flatMap((w) =>
      (w.apps ?? []).map((app) => ({ workspaceId: w.id, app }))
    )
  }

  setWorkspacePullRequest(id: string, pr: PullRequestStatus | null): void {
    const w = this.data.workspaces.find((x) => x.id === id)
    if (!w || JSON.stringify(w.pullRequest ?? null) === JSON.stringify(pr)) return
    w.pullRequest = pr
    this.emit() // from GitHub; nothing of the user's changed
  }

  setWorkspaceBranch(id: string, branch: string | undefined): void {
    const w = this.data.workspaces.find((x) => x.id === id)
    if (!w || w.branch === branch) return
    w.branch = branch
    this.emit() // derived from disk; no need to rewrite the workspace file
  }

  removeWorkspace(id: string): string[] {
    const idx = this.data.workspaces.findIndex((x) => x.id === id)
    if (idx === -1) return []
    const [removed] = this.data.workspaces.splice(idx, 1)
    if (this.data.activeWorkspaceId === id) {
      const next = this.data.workspaces[idx] ?? this.data.workspaces[idx - 1] ?? null
      this.data.activeWorkspaceId = next?.id ?? null
    }
    this.commit()
    return removed.tabs.flatMap((t) => t.panes.map((p) => p.id))
  }

  /**
   * Moves a workspace beside one of its siblings, by hand, in whatever order the
   * list is in.
   *
   * Manual: moved in the list itself. By use: the sibling group's places are
   * rewritten in the new order, so it stays there until how much each is used
   * clearly says otherwise (see `usagePlaces`); dropped among ones pinned to
   * the top or bottom, it is pinned with them. By name or size there is no
   * place to give it, and nothing happens.
   */
  placeWorkspaceBeside(workspaceId: string, ontoId: string, after: boolean): void {
    const order = this.data.settings.workspaceOrder
    const moved = this.data.workspaces.find((w) => w.id === workspaceId)
    const onto = this.data.workspaces.find((w) => w.id === ontoId)
    if (!moved || !onto || moved === onto || (moved.parentId ?? null) !== (onto.parentId ?? null)) return
    if (order === 'manual') {
      const from = this.data.workspaces.indexOf(moved)
      const at = this.data.workspaces.indexOf(onto)
      let to = at + (after ? 1 : 0)
      if (from < to) to -= 1
      this.moveWorkspace(from, to)
      return
    }
    if (order !== 'use') return
    const group = sortSiblings(this.siblingsOf(moved), 'use').filter((w) => w !== moved)
    const at = group.indexOf(onto) + (after ? 1 : 0)
    group.splice(at, 0, moved)
    const above = group[at - 1]?.usage?.pin
    const below = group[at + 1]?.usage?.pin
    const pin = above === 'top' ? 'top' : below === 'bottom' ? 'bottom' : undefined
    moved.usage = { ...moved.usage, pin }
    if (!pin) delete moved.usage.pin
    group.forEach((w, i) => {
      w.usage = { ...w.usage, place: i }
    })
    this.commit()
  }

  /**
   * To the top or bottom of its siblings. In a sorted order it stays there
   * (`usage.pin`) until let go with `unpinWorkspace`; in the manual order it is
   * simply moved there.
   */
  sendWorkspace(workspaceId: string, where: 'top' | 'bottom'): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w) return
    const order = this.data.settings.workspaceOrder
    if (order === 'manual') {
      const siblings = this.siblingsOf(w).filter((x) => x !== w)
      const edge = where === 'top' ? siblings[0] : siblings.at(-1)
      if (edge) this.placeWorkspaceBeside(workspaceId, edge.id, where === 'bottom')
      return
    }
    const group = sortSiblings(this.siblingsOf(w), order).filter((x) => x !== w && x.usage?.pin === where)
    // Below the ones already sent to the top, above the ones already sent to the bottom.
    const list = where === 'top' ? [...group, w] : [w, ...group]
    w.usage = { ...w.usage, pin: where }
    if (order === 'use') {
      const all = sortSiblings(this.siblingsOf(w), 'use').filter((x) => !list.includes(x))
      const merged = where === 'top' ? [...list, ...all] : [...all, ...list]
      merged.forEach((x, i) => {
        x.usage = { ...x.usage, place: i }
      })
    }
    this.commit()
  }

  /** Lets a workspace sent to the top or bottom be sorted again. */
  unpinWorkspace(workspaceId: string): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w?.usage?.pin) return
    w.usage = { ...w.usage }
    delete w.usage.pin
    this.commit()
    void this.reorder()
  }

  // ---------------------------------------------------------------- presets

  get presets(): WorkspacePreset[] {
    return this.data.settings.workspacePresets
  }

  /** The workspace's tabs saved as a preset, replacing one of the same name. */
  savePreset(workspaceId: string, name: string): boolean {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w || !name.trim()) return false
    const preset = makePreset(name.trim(), w)
    const list = this.data.settings.workspacePresets.filter((p) => p.name !== preset.name)
    this.data.settings = { ...this.data.settings, workspacePresets: [...list, preset] }
    this.commit()
    return true
  }

  deletePreset(name: string): void {
    const s = this.data.settings
    this.data.settings = {
      ...s,
      workspacePresets: s.workspacePresets.filter((p) => p.name !== name),
      newWorkspacePreset: s.newWorkspacePreset === name ? '' : s.newWorkspacePreset,
    }
    this.commit()
  }

  setNewWorkspacePreset(name: string): void {
    this.data.settings = { ...this.data.settings, newWorkspacePreset: name }
    this.commit()
  }

  /**
   * A preset's tabs added to a workspace, in its folder, the first of them
   * shown. Added beside what is there rather than replacing it: nothing
   * running is closed by loading a layout.
   */
  applyPreset(workspaceId: string, name: string): boolean {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    const preset = this.data.settings.workspacePresets.find((p) => p.name === name)
    if (!w || !preset) return false
    const tabs = presetTabs(preset, w.cwd, () => crypto.randomUUID())
    if (!tabs.length) return false
    // Opened here, so shown here — as `pushTab` does.
    const target = this.tabsGoTo ?? this.windowId
    if (target !== MAIN_WINDOW) for (const t of tabs) t.windowId = target
    w.tabs.push(...tabs)
    w.activeTabId = tabs[0].id
    if (preset.treeVisible) w.treeVisible = true
    this.commit()
    return true
  }

  /** The workspaces with the same parent as `w`, itself included, in the list's own order. */
  private siblingsOf(w: Workspace): Workspace[] {
    const ids = new Set(this.data.workspaces.map((x) => x.id))
    const parentOf = (x: Workspace) => (x.parentId && ids.has(x.parentId) ? x.parentId : null)
    const parent = parentOf(w)
    return this.data.workspaces.filter((x) => parentOf(x) === parent)
  }

  moveWorkspace(from: number, to: number): void {
    const list = this.data.workspaces
    if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return
    const [item] = list.splice(from, 1)
    list.splice(to, 0, item)
    this.commit()
  }

  setActiveWorkspace(id: string): void {
    if (this.data.activeWorkspaceId === id) return
    this.data.activeWorkspaceId = id
    // Moving to other work is a pause in this one: a break that is owed comes now.
    void backend().breaks?.pause()
    if (this.followsList) {
      // The list is the main window's: it is asked to switch, and this window
      // with every other one follows it. Shown here at once all the same.
      this.pendingFollow = { id, at: Date.now() }
      void backend().windows?.focus(MAIN_WINDOW, { workspaceId: id, quiet: true })
    }
    this.commit()
    // Every other window switches when this reaches them, so it goes now
    // rather than at the end of the debounce.
    if (this.linked && this.windowId === MAIN_WINDOW) this.saveNow()
  }

  // ------------------------------------------------------------------- tabs

  addTab(
    workspaceId: string,
    cwd?: string,
    kind: PaneState['kind'] = 'terminal',
    shell?: ShellKind,
    target?: ShellTarget
  ): TerminalTabState | null {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w) return null
    return this.pushTab(w, { ...this.makePane(cwd || w.cwd, shell, target), kind })
  }

  /**
   * A new tab whose pane arrives already configured — an editor pointed at a
   * file, a compare holding a pair.
   *
   * Separate from `addTab` because the pane has to be complete *before* the
   * change is announced. Adding a tab renders, and rendering mounts the tab,
   * which builds its pane on the spot: anything set on the line after `addTab`
   * is set one moment too late, into a pane that has already decided what it is
   * showing. That is what made "Edit" on a tree row open the project note — an
   * editor with no file opens the note by design, and the file it was asked for
   * arrived just after it had given up on being asked.
   */
  addTabWith(
    workspaceId: string,
    kind: PaneState['kind'],
    init: Partial<Omit<PaneState, 'id' | 'kind'>>,
    /** Told the pane's id before anything can start its shell. */
    before?: (paneId: string) => void
  ): TerminalTabState | null {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w) return null
    const pane = { ...this.makePane(w.cwd), kind, ...init }
    before?.(pane.id)
    return this.pushTab(w, pane)
  }

  /** Appends a tab holding one pane, makes it current, and announces it. */
  private pushTab(w: Workspace, pane: PaneState): TerminalTabState {
    const tab: TerminalTabState = {
      id: crypto.randomUUID(),
      customTitle: null,
      panes: [pane],
      layout: { kind: 'leaf', paneId: pane.id },
      activePaneId: pane.id,
      // Opened here, so shown here — or opened for another window. See `openTabsIn`.
      ...((this.tabsGoTo ?? this.windowId) !== MAIN_WINDOW ? { windowId: this.tabsGoTo ?? this.windowId } : {}),
    }
    w.tabs.push(tab)
    w.activeTabId = tab.id
    this.commit()
    return tab
  }

  /**
   * A new pane, in the shell it should actually be.
   *
   * `shell` is passed rather than read from settings because the global default
   * is the *last* thing that should decide it. It used to be the only thing:
   * every pane was stamped with `settings.shell` at birth, and the spawn's
   * `pane.shell ?? workspace.shell ?? settings.shell` therefore never reached
   * past the first term — so a workspace set to WSL opened PowerShell panes,
   * and the setting looked like it did nothing.
   */
  private makePane(cwd: string, shell?: ShellKind, target?: ShellTarget): PaneState {
    return {
      id: crypto.randomUUID(),
      kind: 'terminal',
      cwd,
      autoTitle: '',
      // Recorded only when it was asked for. A pane with none inherits, which
      // is what lets a workspace change carry its ordinary tabs along without
      // touching the ones you chose a shell for.
      ...(shell ? { shell } : {}),
      ...shellTargetFor(shell, target),
    }
  }

  /** The tab's file-tree pane, if it already has one. */
  filesPaneOf(tab: TerminalTabState): PaneState | null {
    return tab.panes.find((p) => p.kind === 'files') ?? null
  }

  removeTab(workspaceId: string, tabId: string): string[] {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w) return []
    const idx = w.tabs.findIndex((t) => t.id === tabId)
    if (idx === -1) return []
    const [removed] = w.tabs.splice(idx, 1)
    if (w.activeTabId === tabId) {
      w.activeTabId = (w.tabs[idx] ?? w.tabs[idx - 1])?.id ?? null
    }
    for (const p of removed.panes) {
      this.attention.delete(p.id)
      this.forgetPaneStatus(p.id)
    }
    this.commit()
    return removed.panes.map((p) => p.id)
  }

  renameTab(tabId: string, title: string): void {
    const t = this.tab(tabId)
    if (!t) return
    t.customTitle = title.trim() || null
    this.commit()
  }

  setActiveTab(workspaceId: string, tabId: string): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w || w.activeTabId === tabId) return
    w.activeTabId = tabId
    // Every pane in the tab, not just the active one: a split shows both, so
    // arriving here has been a look at both.
    for (const pane of w.tabs.find((t) => t.id === tabId)?.panes ?? []) {
      this.seenInput.add(pane.id)
    }
    this.commit()
  }

  moveTab(workspaceId: string, from: number, to: number): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w || from === to) return
    const [item] = w.tabs.splice(from, 1)
    w.tabs.splice(to, 0, item)
    this.commit()
  }

  /**
   * A workspace and everything nested under it, as a saveable document.
   *
   * The subtree rather than the one row, because that is what "this workspace"
   * means when you are looking at a parent with children folded under it —
   * saving the parent alone would quietly leave them out.
   */
  exportWorkspace(workspaceId: string, now = new Date()): WorkspaceFile | null {
    const subtree = subtreeOf(this.data.workspaces, workspaceId)
    return subtree.length ? exportWorkspaces(subtree, now) : null
  }

  /** Every workspace, nesting intact. */
  exportAll(now = new Date()): WorkspaceFile | null {
    return this.data.workspaces.length ? exportWorkspaces(this.data.workspaces, now) : null
  }

  /**
   * Adds the workspaces from a file, leaving everything already open alone.
   *
   * Ids are minted on the way in, so the same file can be loaded twice and a
   * name that is already taken gains a suffix rather than shadowing what is
   * there. The first one loaded is selected, because loading a workspace and
   * then having to go and find it is most of the work done twice.
   */
  importWorkspaceFile(raw: unknown): { added: number; notes: string[] } | { error: string } {
    const result = importWorkspaces(raw, {
      taken: new Set(this.data.workspaces.map((w) => w.name)),
      fallbackCwd: this.data.workspaces[0]?.cwd ?? '',
      newId: () => crypto.randomUUID(),
    })
    if ('error' in result) return result

    // Loaded here, so shown here.
    if (this.windowId !== MAIN_WINDOW) {
      for (const w of result.workspaces) {
        w.windowId = this.windowId
        for (const t of w.tabs) t.windowId = this.windowId
      }
    }
    this.data.workspaces.push(...result.workspaces)
    this.data.activeWorkspaceId = result.workspaces[0].id
    this.commit()
    return { added: result.workspaces.length, notes: result.notes }
  }

  /**
   * Drops a whole tab into another tab, beside one of its panes.
   *
   * The tab being dragged stops existing: everything it held moves across,
   * still arranged as it was, and lands on the chosen side of the target pane.
   * Its shells come with it — nothing is respawned, because the panes are the
   * same panes and only the tree they hang off changed.
   *
   * Refused when the target is inside the tab being dragged. That is not a
   * split, it is a tab being asked to contain itself, and the layout it would
   * produce holds the same pane in two places.
   */
  dropTabIntoPane(tabId: string, targetPaneId: string, side: DropSide): boolean {
    const sourceWorkspace = this.data.workspaces.find((w) => w.tabs.some((t) => t.id === tabId))
    const source = sourceWorkspace?.tabs.find((t) => t.id === tabId)
    const targetWorkspace = this.workspaceOfPane(targetPaneId)
    const target = this.tabOfPane(targetPaneId)
    if (!sourceWorkspace || !source || !targetWorkspace || !target) return false
    if (source.id === target.id) return false

    const direction = side === 'left' || side === 'right' ? 'row' : 'column'
    const before = side === 'left' || side === 'top'

    target.panes.push(...source.panes)
    target.layout = graftNode(target.layout, targetPaneId, source.layout, direction, before)
    // Focus what was dragged: you moved it here to look at it.
    target.activePaneId = source.activePaneId

    const at = sourceWorkspace.tabs.findIndex((t) => t.id === tabId)
    sourceWorkspace.tabs.splice(at, 1)
    if (sourceWorkspace.activeTabId === tabId) {
      sourceWorkspace.activeTabId =
        sourceWorkspace.tabs[Math.min(at, sourceWorkspace.tabs.length - 1)]?.id ?? null
    }

    targetWorkspace.activeTabId = target.id
    this.data.activeWorkspaceId = targetWorkspace.id
    this.commit()
    return true
  }

  // ------------------------------------------------------------------ panes

  /** Splits the active pane of a tab, returning the new pane. */
  splitPane(
    tabId: string,
    direction: 'row' | 'column',
    kind: PaneState['kind'] = 'terminal',
    cwd?: string,
    shell?: ShellKind
  ): PaneState | null {
    const tab = this.tab(tabId)
    if (!tab) return null
    const source = tab.panes.find((p) => p.id === tab.activePaneId)
    if (!source) return null

    // Splitting copies the source's *choice*, not its resolved shell: a pane
    // that inherits produces another that inherits, so both still follow the
    // workspace, while a pane you made a WSL pane produces another WSL pane.
    const pane = {
      ...this.makePane(cwd || source.cwd, shell ?? source.shell, {
        wslDistro: source.wslDistro,
        sshHost: source.sshHost,
      }),
      kind,
    }
    tab.panes.push(pane)
    tab.layout = splitNode(tab.layout, source.id, pane.id, direction)
    tab.activePaneId = pane.id
    this.commit()
    return pane
  }

  /**
   * Points a workspace at a shell, and at a WSL distribution when that is the
   * shell.
   *
   * A WSL workspace keeps a Windows `\\wsl.localhost\<distro>\…` path in `cwd`
   * so the tree, git, search and diff all keep working unchanged — only the
   * spawn translates it back. Switching *to* WSL therefore moves the folder
   * into the distribution's share, and switching away moves it back out.
   */
  setWorkspaceShell(
    workspaceId: string,
    shell: ShellKind | undefined,
    target?: ShellTarget
  ): void {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w) return
    const kept = shellTargetFor(shell, target)
    w.shell = shell
    w.wslDistro = kept.wslDistro
    w.sshHost = kept.sshHost

    // An SSH workspace's folder is a path on the far machine, so none of the
    // local relocation below applies — there is nothing here to move it to, and
    // moving it would throw away the directory the user chose to land in.
    // Clearing it is right when arriving from WSL, whose share path means
    // nothing remotely.
    if (shell === 'ssh') {
      if (parseWslPath(w.cwd)) {
        w.cwd = ''
        w.treeCwd = undefined
      }
      this.commit()
      return
    }

    const distro = kept.wslDistro

    // A root that moves takes the tree back to it — whatever folder the tree
    // was browsing was inside the world we just left.
    if (shell === 'wsl' && distro && !parseWslPath(w.cwd)) {
      // No sensible mapping from C:\… to a Linux path, so start at the
      // distribution's root rather than guessing at one.
      w.cwd = toWslSharePath(distro, '/')
      w.treeCwd = undefined
    } else if (shell !== 'wsl') {
      const inside = parseWslPath(w.cwd)
      if (inside) {
        w.cwd = defaultCwd()
        w.treeCwd = undefined
      }
    }

    // Panes that inherit follow, and they do so by having nothing recorded —
    // there is deliberately no loop here rewriting them. A tab you explicitly
    // made a PowerShell tab stays one when its workspace moves to WSL, which is
    // the whole point of being able to choose per tab.
    //
    // Their folders are another matter. A pane sitting in a Linux path is
    // stranded when its workspace becomes a Windows one and vice versa, so an
    // *inheriting* pane is moved to the workspace's folder. A pane with its own
    // shell is left alone: it is still in a world it understands.
    for (const tab of w.tabs) {
      for (const pane of tab.panes) {
        if (pane.shell) continue
        const insidePane = parseWslPath(pane.cwd)
        if (shell === 'wsl' ? !insidePane : Boolean(insidePane)) pane.cwd = w.cwd
      }
    }
    this.commit()
  }

  /**
   * Points one pane at a shell, for reopening a tab as something else.
   *
   * The pane-level counterpart of `setWorkspaceShell`, and it moves the folder
   * for the same reasons: a pane sitting in `\\wsl.localhost\Ubuntu\home\me` is
   * stranded the moment it becomes a PowerShell pane, and a `C:\proj` has
   * nothing to say to a distribution. Recording the shell rather than letting
   * the pane inherit is the point — this one was chosen, so a later change to
   * the workspace's shell must not take it back.
   */
  setPaneShell(paneId: string, shell: ShellKind, target?: ShellTarget): void {
    const pane = this.pane(paneId)
    if (!pane) return
    const kept = shellTargetFor(shell, target)
    pane.shell = shell
    pane.wslDistro = kept.wslDistro
    pane.sshHost = kept.sshHost

    // Becoming remote: the folder is now a path on the far machine. A WSL share
    // path means nothing there, and a local one means nothing either, so the
    // pane starts wherever the remote login shell puts it.
    if (shell === 'ssh') {
      pane.cwd = ''
      this.commit()
      return
    }

    const distro = kept.wslDistro
    if (shell === 'wsl' && distro) {
      // Already inside the distribution it is moving to: the folder is one that
      // distribution understands, so there is nothing to relocate.
      const inside = parseWslPath(pane.cwd)
      if (inside?.distro !== distro) pane.cwd = toWslSharePath(distro, '/')
    } else if (parseWslPath(pane.cwd)) {
      // Leaving WSL. The workspace's folder beats `C:\` when it is a Windows
      // one — landing back in the project is the point of reopening in place.
      const workspace = this.workspaceOfPane(paneId)
      pane.cwd = workspace && !parseWslPath(workspace.cwd) ? workspace.cwd : defaultCwd()
    }
    this.commit()
  }

  /**
   * How an editor pane shows its file.
   *
   * Persisted per pane: a tab you opened to read a rendered document should
   * still be that tab tomorrow, and the pane you are writing notes in should
   * not change under you because another one was switched.
   */
  setEditorMode(paneId: string, mode: EditorMode): void {
    const pane = this.pane(paneId)
    if (!pane || pane.editorMode === mode) return
    pane.editorMode = mode
    this.commit()
  }

  /** Word wrap and line numbers, per editor pane. */
  setEditorView(
    paneId: string,
    view: { wordWrap?: boolean; lineNumbers?: boolean; columnGuide?: boolean; autosave?: boolean }
  ): void {
    const pane = this.pane(paneId)
    if (!pane) return
    if (view.wordWrap !== undefined) pane.wordWrap = view.wordWrap
    if (view.lineNumbers !== undefined) pane.lineNumbers = view.lineNumbers
    if (view.columnGuide !== undefined) pane.columnGuide = view.columnGuide
    if (view.autosave !== undefined) pane.autosave = view.autosave
    this.commit()
  }

  /** Points a reader pane at a file. Set once, when the pane is made. */
  setPaneFile(paneId: string, file: string): void {
    const pane = this.pane(paneId)
    if (!pane) return
    pane.file = file
    this.commit()
  }

  /**
   * Records an images pane's own arrangement.
   *
   * One method taking a patch rather than a setter per field: they are set in
   * combinations — picking Random and reseeding, resetting the board and
   * re-rendering — and six near-identical setters that each commit separately
   * would write the document six times for one click.
   */
  setPaneImageOptions(
    paneId: string,
    patch: Partial<
      Pick<
        PaneState,
        | 'imageLayout'
        | 'imageSort'
        | 'imageSortDesc'
        | 'imageRecursive'
        | 'imageFit'
        | 'imageFilter'
        | 'imageSeed'
        | 'imageBoard'
      >
    >
  ): void {
    const pane = this.pane(paneId)
    if (!pane) return
    Object.assign(pane, patch)
    // An empty board is dropped rather than stored: "reset" should leave the
    // pane as it was before anything was dragged, including in the file.
    if (pane.imageBoard && Object.keys(pane.imageBoard).length === 0) delete pane.imageBoard
    this.commit()
  }

  /**
   * The file selected in a workspace's file tree, if any.
   *
   * Deliberately not persisted and deliberately not on `PaneState`: it is where
   * the pointer last landed, which is worth nothing tomorrow, and writing the
   * workspace document on every arrow-key press through a folder would be
   * absurd. The images pane reads it on the render it already does.
   */
  private readonly treeSelections = new Map<string, TreeSelection>()
  private readonly treeFolders = new Map<string, string>()

  setTreeSelection(workspaceId: string, path: string, isDir: boolean): void {
    const current = this.treeSelections.get(workspaceId)
    if (current?.path === path && current?.isDir === isDir) return
    if (path) this.treeSelections.set(workspaceId, { path, isDir })
    else this.treeSelections.delete(workspaceId)
    // Notifies without persisting — the panes that care re-read it on the next
    // render, and nothing about it belongs on disk.
    this.emit()
  }

  treeSelection(workspaceId: string): TreeSelection {
    return this.treeSelections.get(workspaceId) ?? EMPTY_SELECTION
  }

  /**
   * The folder the workspace's most recently navigated tree is showing.
   *
   * Tracked separately from `treeCwd` because a workspace can hold several
   * trees — the docked one and any number in tabs — and the gallery follows
   * whichever you last moved rather than privileging one of them. Selecting a
   * file counts as using that tree, so clicking around in a tab's tree does not
   * leave the gallery pointed at the docked one.
   */
  setTreeFolder(workspaceId: string, cwd: string): void {
    if (!cwd || this.treeFolders.get(workspaceId) === cwd) return
    this.treeFolders.set(workspaceId, cwd)
    this.emit()
  }

  /** Falls back to the docked tree's folder, then to the workspace root. */
  treeFolder(workspaceId: string): string {
    const tracked = this.treeFolders.get(workspaceId)
    if (tracked) return tracked
    const workspace = this.data.workspaces.find((w) => w.id === workspaceId)
    return workspace?.treeCwd ?? workspace?.cwd ?? ''
  }

  /**
   * Records where a browser pane has navigated to.
   *
   * Unlike a reader's file this changes constantly — every link followed, every
   * redirect — so it writes only on a real change. `commit` persists, and a
   * page that redirects through three hops should not be three saves.
   */
  setPaneUrl(paneId: string, url: string): void {
    const pane = this.pane(paneId)
    if (!pane || pane.url === url) return
    pane.url = url
    this.commit()
  }

  /** The same for a browser pane's tabs: every tab's page, and the one on show. */
  setPaneTabs(paneId: string, urls: string[], active: number): void {
    const pane = this.pane(paneId)
    if (!pane || !urls.length) return
    const url = urls[active] ?? urls[0]
    const tabs = urls.length > 1 ? urls : undefined
    const tab = urls.length > 1 ? active : undefined
    if (pane.url === url && pane.browserTab === tab && JSON.stringify(pane.browserTabs) === JSON.stringify(tabs)) return
    pane.url = url
    pane.browserTabs = tabs
    pane.browserTab = tab
    this.commit()
  }

  /**
   * Records which of its two views the git pane is showing.
   *
   * The kind *is* the view — `diff` and `history` are the two names the git
   * pane answers to — so switching views writes it back rather than keeping a
   * second field. Two things fall out of that for free: the tab renames itself,
   * because its title is derived from the kind; and the view you left is the
   * view you come back to after a restart, because the kind is persisted.
   *
   * Safe only because both names mount the same class: the pane is cached by
   * id, so nothing is torn down and rebuilt under the change.
   */
  setPaneKind(paneId: string, kind: PaneKind): void {
    const pane = this.pane(paneId)
    if (!pane || pane.kind === kind) return
    pane.kind = kind
    this.commit()
  }

  /** The pair a compare pane is diffing. Both move together or neither does. */
  setCompareFiles(paneId: string, left: string, right: string): void {
    const pane = this.pane(paneId)
    if (!pane || (pane.compareLeft === left && pane.compareRight === right)) return
    pane.compareLeft = left
    pane.compareRight = right
    this.commit()
  }

  closePane(paneId: string): { tabClosed: boolean; workspaceId: string | null } {
    const workspace = this.workspaceOfPane(paneId)
    const tab = this.tabOfPane(paneId)
    if (!workspace || !tab) return { tabClosed: false, workspaceId: null }

    // Last pane in the tab means the tab itself goes away.
    if (tab.panes.length <= 1) {
      this.removeTab(workspace.id, tab.id)
      return { tabClosed: true, workspaceId: workspace.id }
    }

    tab.panes = tab.panes.filter((p) => p.id !== paneId)
    tab.layout = removeNode(tab.layout, paneId) ?? { kind: 'leaf', paneId: tab.panes[0].id }
    if (tab.activePaneId === paneId) tab.activePaneId = firstLeaf(tab.layout) ?? tab.panes[0].id
    this.attention.delete(paneId)
    this.forgetPaneStatus(paneId)
    this.commit()
    return { tabClosed: false, workspaceId: workspace.id }
  }

  /**
   * Lifts a pane out of its split into a tab of its own.
   *
   * The other half of dropping a tab onto a pane, and the reason that gesture
   * is safe to use: a split you made by dragging can be taken apart by dragging
   * the same way, rather than being something you have to close and rebuild.
   *
   * The pane itself is untouched — same object, same id, same shell still
   * running. Only the tree it hangs off changes, and the tab it came from
   * collapses its layout exactly as it does when a pane is closed.
   *
   * Refused for a pane that is already alone in its tab: there is nothing to
   * lift it out of, and doing it anyway would destroy and recreate a tab to
   * produce the arrangement it already had.
   */
  extractPaneToTab(paneId: string, index?: number): boolean {
    return this.liftPaneToTab(paneId, index) !== null
  }

  /** `extractPaneToTab`, answering with the new tab's id rather than whether there is one. */
  liftPaneToTab(paneId: string, index?: number): string | null {
    const workspace = this.workspaceOfPane(paneId)
    const tab = this.tabOfPane(paneId)
    if (!workspace || !tab || tab.panes.length <= 1) return null

    const pane = tab.panes.find((p) => p.id === paneId)
    if (!pane) return null

    tab.panes = tab.panes.filter((p) => p.id !== paneId)
    tab.layout = removeNode(tab.layout, paneId) ?? { kind: 'leaf', paneId: tab.panes[0].id }
    if (tab.activePaneId === paneId) tab.activePaneId = firstLeaf(tab.layout) ?? tab.panes[0].id

    const created: TerminalTabState = {
      id: crypto.randomUUID(),
      customTitle: null,
      panes: [pane],
      layout: { kind: 'leaf', paneId },
      activePaneId: paneId,
      // In the window the pane was already in.
      ...(tab.windowId ? { windowId: tab.windowId } : {}),
    }
    const at = index === undefined ? workspace.tabs.length : Math.max(0, Math.min(index, workspace.tabs.length))
    workspace.tabs.splice(at, 0, created)
    workspace.activeTabId = created.id
    this.commit()
    return created.id
  }

  renamePane(paneId: string, title: string): void {
    const pane = this.pane(paneId)
    if (!pane) return
    pane.customTitle = title.trim() || null
    this.commit()
  }

  /**
   * Moves a pane next to another one within the same tab.
   *
   * Done as remove-then-insert so the layout tree stays canonical: removing
   * collapses any split left with a single child, and inserting always creates
   * a fresh two-child split. Anything else accumulates degenerate nodes.
   */
  movePane(tabId: string, sourceId: string, targetId: string, side: DropSide): boolean {
    const tab = this.tab(tabId)
    if (!tab || sourceId === targetId) return false

    const pruned = removeNode(tab.layout, sourceId)
    if (!pruned) return false
    // The target must survive the removal, or there is nothing to attach to.
    if (!leavesOf(pruned).includes(targetId)) return false

    tab.layout = insertBeside(pruned, targetId, sourceId, side)
    tab.activePaneId = sourceId
    this.commit()
    return true
  }

  /** Closes every pane in the tab except one, leaving a single full-size pane. */
  mergePanes(tabId: string, keepId: string): string[] {
    const tab = this.tab(tabId)
    if (!tab || tab.panes.length < 2) return []

    const removed = tab.panes.filter((p) => p.id !== keepId).map((p) => p.id)
    tab.panes = tab.panes.filter((p) => p.id === keepId)
    tab.layout = { kind: 'leaf', paneId: keepId }
    tab.activePaneId = keepId
    for (const id of removed) {
      this.attention.delete(id)
      this.forgetPaneStatus(id)
    }
    this.commit()
    return removed
  }

  setActivePane(tabId: string, paneId: string): void {
    const tab = this.tab(tabId)
    if (!tab || tab.activePaneId === paneId) return
    tab.activePaneId = paneId
    this.settleAttended()
    this.commit()
  }

  setSplitSizes(tabId: string, path: number[], sizes: number[]): void {
    const tab = this.tab(tabId)
    if (!tab) return
    const node = nodeAt(tab.layout, path)
    if (!node || node.kind !== 'split') return
    node.sizes = sizes
    this.save() // no re-render: the DOM already moved with the drag
  }

  /** Applied from OSC updates; writes through so a restart lands in place. */
  /**
   * Puts a pane on a ring of history, and makes that the ring new panes get.
   *
   * Two writes because the switch means two things — see `setPaneScope`. Saved
   * rather than held in memory: the whole point is that it survives a restart.
   */
  setPaneHistoryScope(paneId: string, scope: HistoryScope): void {
    const pane = this.pane(paneId)
    if (pane) pane.historyScope = scope
    this.data.settings.historyScope = scope
    this.commit()
  }

  updatePaneMeta(
    paneId: string,
    meta: { cwd?: string; title?: string; agentSession?: AgentSession; lastCommand?: string }
  ): void {
    const p = this.pane(paneId)
    if (!p) return
    let changed = false
    if (meta.cwd && meta.cwd !== p.cwd) {
      p.cwd = meta.cwd
      changed = true
    }
    // Shown at once, saved at leisure: a title is redrawn by the program on
    // every start, and while an agent works it changes several times a second.
    let titled = false
    if (meta.title !== undefined && meta.title !== p.autoTitle) {
      p.autoTitle = meta.title
      titled = true
    }
    // A re-reported id is not nothing: `SessionStart` fires again every time you
    // resume, and `at` is what the fortnight TTL is measured from. Without the
    // second clause a conversation you have been in daily for two weeks quietly
    // stops being resumable, timed out from the day it began.
    //
    // The third is the held claim, which changes neither of the other two and is
    // the whole of what a new conversation looks like when it first reports —
    // dropped on the floor here, it would never reach the file that outlives the
    // app, and the pane would open on the conversation before it.
    if (
      meta.agentSession &&
      (meta.agentSession.id !== p.agentSession?.id ||
        meta.agentSession.at > p.agentSession.at ||
        meta.agentSession.pending?.id !== p.agentSession?.pending?.id)
    ) {
      p.agentSession = meta.agentSession
      changed = true
    }
    if (meta.lastCommand !== undefined && meta.lastCommand !== p.lastCommand) {
      p.lastCommand = meta.lastCommand
      changed = true
    }
    if (changed) this.commit()
    else if (titled) {
      this.emit()
      this.saveLater()
    }
  }

  /** A save within the next half minute, for what is not worth one sooner. */
  private saveLater(): void {
    if (this.lazySaveTimer !== null) return
    this.lazySaveTimer = window.setTimeout(() => {
      this.lazySaveTimer = null
      this.save()
    }, 30_000)
  }

  private lazySaveTimer: number | null = null

  // ---------------------------------------------------------- notifications

  recordNotification(record: NotificationRecord): void {
    this.notifications.unshift(record)
    if (this.notifications.length > MAX_NOTIFICATIONS) {
      this.notifications.length = MAX_NOTIFICATIONS
    }
    this.emit()
  }

  get unreadCount(): number {
    return this.notifications.reduce((n, r) => n + (r.read ? 0 : 1), 0)
  }

  markNotificationRead(id: string): void {
    const record = this.notifications.find((r) => r.id === id)
    if (!record || record.read) return
    record.read = true
    this.emit()
  }

  markPaneNotificationsRead(paneId: string): void {
    let changed = false
    for (const r of this.notifications) {
      if (r.paneId === paneId && !r.read) {
        r.read = true
        changed = true
      }
    }
    if (changed) this.emit()
  }

  markAllNotificationsRead(): void {
    if (!this.unreadCount) return
    for (const r of this.notifications) r.read = true
    this.emit()
  }

  clearNotifications(): void {
    if (!this.notifications.length) return
    this.notifications = []
    this.emit()
  }

  /** Oldest unread, so repeated jumps walk forward through the backlog. */
  oldestUnread(): NotificationRecord | null {
    for (let i = this.notifications.length - 1; i >= 0; i--) {
      if (!this.notifications[i].read) return this.notifications[i]
    }
    return null
  }

  // -------------------------------------------------------------- pane status

  setPaneActivity(paneId: string, activity: PaneActivity): void {
    if (this.activity.get(paneId) === activity) return
    this.activity.set(paneId, activity)
    this.emit()
  }

  setPaneAgent(paneId: string, agent: PaneAgentState): void {
    // A question that was not being asked a moment ago is a new one, and a new
    // one has not been seen however thoroughly the last was. Re-armed here
    // rather than when the old one clears, because the pane can go from one
    // question straight to the next without ever passing through unblocked.
    const before = this.agents.get(paneId)
    const was = before?.state
    if (agent.state === 'blocked' && was !== 'blocked') {
      this.seenInput.delete(paneId)
      const workspace = this.workspaceOfPane(paneId)
      if (workspace) this.seenInputWorkspaces.delete(workspace.id)
    }

    if (agent.state === 'unknown') this.agents.delete(paneId)
    else this.agents.set(paneId, agent)

    // A run that ended is the other thing worth being told about, and it used
    // to be told only by accident. The blink came from the notification path,
    // so a finished agent moved the sidebar only if notifications were enabled,
    // and `onCommandFinished` was on, and the run outlasted `minCommandSeconds`
    // — three settings about *toasts* deciding whether a dot blinks. It is a
    // fact about the pane, so it is recorded here, where the fact arrives.
    //
    // Nothing else changes: `shouldHoldAwake` counts only `'working'`, so the
    // same transition that starts the blink is the one that drops the wake
    // lock and lets the machine sleep with the signal waiting on the far side.
    if (was === 'working' && agent.state === 'idle') {
      this.markAttention(paneId)
      for (const cb of this.runEndedListeners) cb(paneId)
    }

    // Whatever just arrived, it cannot be news in the pane you are sitting in.
    this.settleAttended()
    // A report that changes nothing on screen — the same state again, only
    // its clocks moved on — is stored (the wake lock reads those clocks) but
    // does not redraw the whole app. Agents repeat themselves a lot.
    if (before && sameAgentShown(before, agent)) return
    this.emit()
  }

  setPaneCommand(paneId: string, running: boolean): void {
    if (this.commands.has(paneId) === running) return
    if (running) this.commands.add(paneId)
    else this.commands.delete(paneId)
    this.emit()
  }

  paneActivity(paneId: string): PaneActivity {
    return this.activity.get(paneId) ?? 'idle'
  }

  /** A command that is not an agent has been running here a while. See `PaneStatus.command`. */
  paneCommandRunning(paneId: string): boolean {
    return this.commands.has(paneId)
  }

  paneAgent(paneId: string): PaneAgentState | null {
    return this.agents.get(paneId) ?? null
  }

  setPaneJobs(paneId: string, jobs: PaneJob[]): void {
    if (jobs.length) this.jobs.set(paneId, jobs)
    else if (!this.jobs.delete(paneId)) return
    for (const cb of this.jobListeners) cb(paneId)
  }

  setPanePills(paneId: string, pills: StatusPill[]): void {
    if (pills.length) this.pills.set(paneId, pills)
    else if (!this.pills.delete(paneId)) return
    this.emit()
  }

  /** One workspace's pills, one per name across its panes. See `statusPills.ts`. */
  workspacePills(workspaceId: string): StatusPill[] {
    if (!this.pills.size) return []
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    const lists: StatusPill[][] = []
    for (const t of w?.tabs ?? []) for (const p of t.panes) lists.push(this.pills.get(p.id) ?? [])
    return mergePills(lists)
  }

  paneJobs(paneId: string): readonly PaneJob[] {
    return this.jobs.get(paneId) ?? []
  }

  /**
   * Every job in a workspace — all its tabs, all their panes — for the bar
   * under its name. `includeSubtree` for a folded parent, as everywhere else in
   * the sidebar: its children have no rows of their own to show their jobs on.
   */
  workspaceJobs(workspaceId: string, includeSubtree = false): PaneJob[] {
    if (!this.jobs.size) return []
    const ids = includeSubtree ? this.subtreeOf(workspaceId).map((w) => w.id) : [workspaceId]
    const out: PaneJob[] = []
    for (const id of ids) {
      const w = this.data.workspaces.find((x) => x.id === id)
      for (const t of w?.tabs ?? []) for (const p of t.panes) out.push(...(this.jobs.get(p.id) ?? []))
    }
    return out
  }

  /** Whether any pane anywhere has a job — so a quiet sidebar can skip looking. */
  hasJobs(): boolean {
    return this.jobs.size > 0
  }

  /**
   * What a pane's indicator should say, most urgent first.
   *
   * A declared state always beats an observed one: "blocked" is a fact the
   * agent stated, while "active" is only our reading of the byte rate.
   */
  paneIndicator(paneId: string): 'blocked' | 'working' | 'failed' | 'active' | null {
    const agent = this.agents.get(paneId)
    if (agent?.state === 'blocked') return 'blocked'
    if (agent?.state === 'working') return 'working'
    // A run that ended badly. Below `working` because a pane still doing
    // something is better described by what it is doing, and above `active`
    // because a verdict beats a reading of the byte rate.
    if (agent?.state === 'failed') return 'failed'
    return this.activity.get(paneId) === 'active' ? 'active' : null
  }

  /** Every pane parked on a human, for the notification panel's inbox. */
  blockedPanes(): PaneAgentState[] {
    return [...this.agents.values()].filter((a) => a.state === 'blocked')
  }

  forgetPaneStatus(paneId: string): void {
    this.activity.delete(paneId)
    this.agents.delete(paneId)
    this.commands.delete(paneId)
  }

  markAttention(paneId: string): void {
    // Never latch onto the pane you are sitting in. Attention means "something
    // happened here you have not seen", and you are looking straight at it —
    // so there is nothing unseen to record. Without this the signal fires on
    // the pane you are typing into and then has nothing left to clear it: the
    // three things that used to clear attention were all *navigation* — mount
    // a different tab, click a notification, refocus the window — and none of
    // them is available to someone who never left.
    if (this.isAttended(paneId)) {
      this.settleAttended()
      return
    }
    if (this.attention.has(paneId)) return
    this.attention.add(paneId)
    this.attentionSince.set(paneId, Date.now())
    this.emit()
  }

  /**
   * When each notice arrived, so the sidebar can blink faster the longer one
   * has been waiting. Only read for panes still in `attention`, so an entry
   * left behind when a notice is cleared is harmless, and is overwritten the
   * next time that pane finishes.
   */
  private readonly attentionSince = new Map<string, number>()

  /** When the oldest unseen notice in this workspace arrived, or null if it has none. */
  workspaceNoticeSince(workspaceId: string, includeSubtree = false): number | null {
    const ids = includeSubtree ? this.subtreeOf(workspaceId).map((w) => w.id) : [workspaceId]
    let oldest: number | null = null
    for (const id of ids) {
      const w = this.data.workspaces.find((x) => x.id === id)
      for (const p of w?.tabs.flatMap((t) => t.panes) ?? []) {
        if (!this.attention.has(p.id)) continue
        const since = this.attentionSince.get(p.id) ?? Date.now()
        if (oldest === null || since < oldest) oldest = since
      }
    }
    return oldest
  }

  clearAttention(paneId: string): void {
    if (!this.attention.delete(paneId)) return
    this.announceSeen([paneId], [])
    this.emit()
  }

  /**
   * Questions that have been looked at, at each of the two levels they show up.
   *
   * A blocked pane marks its workspace in the sidebar and its own tab, and the
   * two are settled separately because they answer different questions:
   * *which project* wants me is answered by going there, and *which pane*
   * wants me is only answered by arriving at the pane. Clearing both on the
   * first click would send you to a workspace and then leave you hunting the
   * tab it was in.
   *
   * The agent's own state is untouched by either — see `paneDemand`. This
   * settles the blinking, not the question.
   */
  private seenInput = new Set<string>()
  private seenInputWorkspaces = new Set<string>()

  /**
   * Everything the pane you are actually in is trying to tell you, settled.
   *
   * The rule the old code never had: *being here* is what settles a signal, and
   * being here is a fact about the present rather than an event in the past.
   * Attention was cleared by three navigation events and `seenInput` by a
   * fourth, so a signal that arrived while you were already in the pane had
   * nothing left to clear it — it blinked at you while you typed into it, and
   * only leaving the tab and coming back would stop it. `setActivePane` looked
   * like it covered this and does not: it returns early when the pane has not
   * changed, which is exactly the case where you never went anywhere.
   *
   * Called wherever either half of "is this news, and am I here" can change:
   * the status arriving, the pane changing, the window coming back, a key
   * being pressed. Cheap enough to call on all four — it is three set
   * operations and it emits only when something actually moved.
   *
   * The agent's own state is deliberately untouched. A question stops
   * *blinking* when you arrive at it and stops *being a question* only when the
   * agent says so — reading a question is not answering it.
   */
  settleAttended(): void {
    const paneId = this.activeTab?.activePaneId
    if (!paneId || !this.isAttended(paneId)) return

    // The active workspace by definition — the attended pane is in the active
    // tab of it — which keeps this O(1) instead of a `workspaceOfPane` scan.
    // It runs on every keystroke, so it has to cost nothing when there is
    // nothing to settle, which is almost always.
    const workspaceId = this.data.activeWorkspaceId
    const settled =
      !this.attention.has(paneId) &&
      (!this.paneBlocked(paneId) || this.seenInput.has(paneId)) &&
      (!workspaceId || this.seenInputWorkspaces.has(workspaceId))
    if (settled) return

    this.attention.delete(paneId)
    if (this.paneBlocked(paneId)) this.seenInput.add(paneId)
    if (workspaceId) this.seenInputWorkspaces.add(workspaceId)
    this.announceSeen([paneId], workspaceId ? [workspaceId] : [])
    this.emit()
  }

  /** The workspace is the one on screen: stop its dot blinking. */
  markWorkspaceInputSeen(workspaceId: string): void {
    if (this.seenInputWorkspaces.has(workspaceId)) return
    this.seenInputWorkspaces.add(workspaceId)
    this.announceSeen([], [workspaceId])
    this.emit()
  }

  /** Parked on a human, whether or not anybody has looked at it yet. */
  paneBlocked(paneId: string): boolean {
    return this.agents.get(paneId)?.state === 'blocked'
  }

  /**
   * What one pane is asking of you, and the only question any indicator asks.
   *
   * This replaces four overlapping notions — `attention`, `paneBlocked`,
   * `paneNeedsInput` and the two seen-sets — that every surface used to
   * recombine for itself. The tab strip had one rule, the sidebar had another,
   * the pane ring had a third, and each was separately correct and separately
   * maintained. There is one rule now and three renderings of it.
   *
   * Ordered, because a pane can be both: a question outranks a notice, and the
   * two blink at different speeds so the rate itself ranks them on screen.
   */
  paneDemand(paneId: string): Demand {
    if (this.paneBlocked(paneId) && !this.seenInput.has(paneId)) return 'blocked'
    return this.attention.has(paneId) ? 'notice' : 'none'
  }

  tabDemand(tab: TerminalTabState): Demand {
    return tab.panes.reduce<Demand>((acc, p) => louder(acc, this.paneDemand(p.id)), 'none')
  }

  /**
   * A workspace's demand, optionally including what is hidden under it.
   *
   * The blocked half is read off `paneBlocked` rather than `paneDemand`, so
   * that settling one pane's tab does not also settle the workspace holding it
   * — the two levels are cleared by their own visits. A shut parent is the one
   * place a waiting agent could hide, which is what `includeSubtree` is for.
   */
  workspaceDemand(workspaceId: string, includeSubtree = false): Demand {
    const own = this.ownWorkspaceDemand(workspaceId)
    if (!includeSubtree) return own
    return this.subtreeOf(workspaceId)
      .slice(1)
      .reduce<Demand>((acc, w) => louder(acc, this.ownWorkspaceDemand(w.id)), own)
  }

  /**
   * What in this workspace is at work right now: an agent that says it is
   * working, else a command that is running, else nothing.
   *
   * Both are declared, never the byte rate: a shell printing a log is not at
   * work, and a spinner beside every workspace with output in it would stop
   * meaning anything. A running command comes from the shell's own markers, and
   * the main process never reports an agent as one. The agent wins because it
   * is the one you are more likely waiting on. Counts what is nested under a
   * folded parent, for the same reason `workspaceDemand` does.
   */
  workspaceWorking(workspaceId: string, includeSubtree = false): 'agent' | 'command' | null {
    const ids = includeSubtree ? this.subtreeOf(workspaceId).map((w) => w.id) : [workspaceId]
    const panes = ids.flatMap(
      (id) => this.data.workspaces.find((w) => w.id === id)?.tabs.flatMap((t) => t.panes) ?? []
    )
    if (panes.some((p) => this.agents.get(p.id)?.state === 'working')) return 'agent'
    if (panes.some((p) => this.commands.has(p.id))) return 'command'
    return null
  }

  private ownWorkspaceDemand(workspaceId: string): Demand {
    const w = this.data.workspaces.find((x) => x.id === workspaceId)
    if (!w) return 'none'
    const blocked =
      !this.seenInputWorkspaces.has(workspaceId) &&
      w.tabs.some((t) => t.panes.some((p) => this.paneBlocked(p.id)))
    if (blocked) return 'blocked'
    return w.tabs.some((t) => t.panes.some((p) => this.attention.has(p.id))) ? 'notice' : 'none'
  }

  // --------------------------------------------------------------- settings

  updateSettings(patch: Partial<Settings>): void {
    const before = this.data.settings
    this.data.settings = { ...this.data.settings, ...patch }
    this.commit()
    const after = this.data.settings
    if (after.workspaceOrder !== before.workspaceOrder || after.workspaceHalfLifeDays !== before.workspaceHalfLifeDays) {
      void this.reorder()
    }
  }

  updateNotifications(patch: Partial<Settings['notifications']>): void {
    this.data.settings.notifications = { ...this.data.settings.notifications, ...patch }
    this.commit()
  }

  upsertCustomTheme(theme: InterfaceTheme): void {
    const list = [...(this.data.settings.customThemes ?? [])]
    const idx = list.findIndex((t) => t.id === theme.id)
    if (idx === -1) list.push(theme)
    else list[idx] = theme
    this.data.settings = { ...this.data.settings, customThemes: list }
    this.commit()
  }

  removeCustomTheme(id: string): void {
    const list = (this.data.settings.customThemes ?? []).filter((t) => t.id !== id)
    const themeId = this.data.settings.themeId === id ? 'graphite' : this.data.settings.themeId
    this.data.settings = { ...this.data.settings, customThemes: list, themeId }
    this.commit()
  }

  upsertCustomTerminalTheme(theme: TerminalTheme): void {
    const list = [...(this.data.settings.customTerminalThemes ?? [])]
    const idx = list.findIndex((t) => t.id === theme.id)
    if (idx === -1) list.push(theme)
    else list[idx] = theme
    this.data.settings = { ...this.data.settings, customTerminalThemes: list }
    this.commit()
  }

  removeCustomTerminalTheme(id: string): void {
    const list = (this.data.settings.customTerminalThemes ?? []).filter((t) => t.id !== id)
    // Falls back to the built-in of the same name rather than to whatever the
    // interface happens to be wearing: the two are unrelated now, and picking
    // the interface's palette would be a coincidence dressed as a default.
    const terminalThemeId =
      this.data.settings.terminalThemeId === id ? 'graphite' : this.data.settings.terminalThemeId
    this.data.settings = { ...this.data.settings, customTerminalThemes: list, terminalThemeId }
    this.commit()
  }

  setSidebar(width: number, collapsed: boolean): void {
    this.data.sidebarWidth = width
    this.data.sidebarCollapsed = collapsed
    this.commit()
  }

  /** Whether the *active* workspace shows the docked tree. */
  get treeVisible(): boolean {
    return this.activeWorkspace?.treeVisible ?? false
  }

  get treeWidth(): number {
    return this.data.treeWidth
  }

  /** Visibility belongs to the workspace; the width is shared. */
  setTree(visible: boolean, width = this.data.treeWidth): void {
    const workspace = this.activeWorkspace
    if (workspace) workspace.treeVisible = visible
    this.data.treeWidth = width
    this.commit()
  }

  /**
   * Where the grip sits in a git pane. Shared rather than per-pane: a split you
   * dragged wide once is a preference, and re-dragging it in the next pane is
   * the app forgetting something you already said.
   */
  get gitFilesWidth(): number {
    return this.data.gitFilesWidth
  }

  get gitHistoryWidth(): number {
    return this.data.gitHistoryWidth
  }

  setGitSplit(which: 'files' | 'history', width: number): void {
    if (which === 'files') this.data.gitFilesWidth = width
    else this.data.gitHistoryWidth = width
    this.commit()
  }

  get monitorDock(): MonitorDock {
    return this.data.monitorDock
  }

  get monitorDockSize(): number {
    return this.data.monitorDockSize
  }

  /**
   * Where the machine monitor sits, and how big.
   *
   * The size is kept when it is switched off rather than reset, so turning it
   * back on gives you the panel you had rather than the default one — and it is
   * remembered across sides for the same reason a sidebar width is: a panel
   * dragged wide once is a preference.
   */
  /**
   * The monitor's blocks in the order to draw them.
   *
   * The saved order first, then anything it does not mention in the built-in
   * order — which is what makes a new block appear at the bottom of a panel
   * somebody has rearranged, instead of not appearing at all.
   */
  get monitorBlocks(): Array<{ id: string; label: string }> {
    const known = new Map(MONITOR_BLOCKS.map((b) => [b.id as string, { id: b.id as string, label: b.label as string }]))
    const ordered = this.data.monitorOrder.map((id) => known.get(id)).filter((b): b is { id: string; label: string } => !!b)
    const seen = new Set(ordered.map((b) => b.id))
    return [...ordered, ...[...known.values()].filter((b) => !seen.has(b.id))]
  }

  /** Moves one block to sit at `index` in the drawn order. */
  moveMonitorBlock(id: string, index: number): void {
    const ids = this.monitorBlocks.map((b) => b.id)
    const from = ids.indexOf(id)
    if (from < 0 || from === index) return
    ids.splice(from, 1)
    ids.splice(Math.max(0, Math.min(ids.length, index)), 0, id)
    this.data.monitorOrder = ids
    this.commit()
  }

  /** True when a block of the system monitor is switched on. */
  monitorShows(id: string): boolean {
    return !this.data.monitorHidden.includes(id)
  }

  setMonitorBlock(id: string, shown: boolean): void {
    const hidden = new Set(this.data.monitorHidden)
    if (shown) hidden.delete(id)
    else hidden.add(id)
    this.data.monitorHidden = [...hidden]
    this.commit()
  }

  setMonitorDock(dock: MonitorDock, size?: number): void {
    this.data.monitorDock = dock
    if (size !== undefined && Number.isFinite(size)) this.data.monitorDockSize = Math.round(size)
    this.commit()
  }

}

// ------------------------------------------------------------ layout helpers

/** Which edge of a pane a dragged pane was dropped on. */
export type DropSide = 'left' | 'right' | 'top' | 'bottom'

/**
 * Splits `targetPaneId` and puts `newPaneId` on the requested side of it.
 *
 * Always produces a two-child split rather than appending to an existing one,
 * which keeps sibling sizes predictable after a move.
 */
function insertBeside(
  node: PaneNode,
  targetPaneId: string,
  newPaneId: string,
  side: DropSide
): PaneNode {
  if (node.kind === 'leaf') {
    if (node.paneId !== targetPaneId) return node
    const direction = side === 'left' || side === 'right' ? 'row' : 'column'
    const before = side === 'left' || side === 'top'
    const target: PaneNode = { kind: 'leaf', paneId: targetPaneId }
    const moved: PaneNode = { kind: 'leaf', paneId: newPaneId }
    return {
      kind: 'split',
      direction,
      sizes: [0.5, 0.5],
      children: before ? [moved, target] : [target, moved],
    }
  }
  return {
    ...node,
    children: node.children.map((c) => insertBeside(c, targetPaneId, newPaneId, side)),
  }
}

/**
 * Puts a whole layout beside one pane, on the given side.
 *
 * `splitNode`'s bigger sibling: that one inserts a fresh leaf, this one grafts
 * an existing arrangement in. Dragging a tab with three panes in it into
 * another tab has to bring all three, still arranged the way they were —
 * flattening them into one pane would be losing work, and inserting them one at
 * a time would give an order nobody chose.
 *
 * `before` is which side of the target the graft lands on, so dropping on the
 * left edge puts it on the left rather than always appending.
 */
export function graftNode(
  node: PaneNode,
  targetPaneId: string,
  graft: PaneNode,
  direction: 'row' | 'column',
  before: boolean
): PaneNode {
  if (node.kind === 'leaf') {
    if (node.paneId !== targetPaneId) return node
    const target: PaneNode = { kind: 'leaf', paneId: targetPaneId }
    return {
      kind: 'split',
      direction,
      sizes: [0.5, 0.5],
      children: before ? [graft, target] : [target, graft],
    }
  }
  return {
    ...node,
    children: node.children.map((c) => graftNode(c, targetPaneId, graft, direction, before)),
  }
}

function splitNode(
  node: PaneNode,
  targetPaneId: string,
  newPaneId: string,
  direction: 'row' | 'column'
): PaneNode {
  if (node.kind === 'leaf') {
    if (node.paneId !== targetPaneId) return node
    return {
      kind: 'split',
      direction,
      sizes: [0.5, 0.5],
      children: [{ kind: 'leaf', paneId: targetPaneId }, { kind: 'leaf', paneId: newPaneId }],
    }
  }
  return { ...node, children: node.children.map((c) => splitNode(c, targetPaneId, newPaneId, direction)) }
}

/** Returns null when the node itself was the pane being removed. */
function removeNode(node: PaneNode, paneId: string): PaneNode | null {
  if (node.kind === 'leaf') return node.paneId === paneId ? null : node

  const kept: PaneNode[] = []
  const sizes: number[] = []
  node.children.forEach((child, i) => {
    const next = removeNode(child, paneId)
    if (next) {
      kept.push(next)
      sizes.push(node.sizes[i] ?? 1 / node.children.length)
    }
  })

  if (!kept.length) return null
  // A split with one child collapses back into that child.
  if (kept.length === 1) return kept[0]

  const total = sizes.reduce((a, b) => a + b, 0) || 1
  return { ...node, children: kept, sizes: sizes.map((s) => s / total) }
}

function firstLeaf(node: PaneNode): string | null {
  if (node.kind === 'leaf') return node.paneId
  for (const child of node.children) {
    const found = firstLeaf(child)
    if (found) return found
  }
  return null
}

function nodeAt(node: PaneNode, path: number[]): PaneNode | null {
  let current: PaneNode = node
  for (const index of path) {
    if (current.kind !== 'split') return null
    const next = current.children[index]
    if (!next) return null
    current = next
  }
  return current
}

export function leavesOf(node: PaneNode): string[] {
  if (node.kind === 'leaf') return [node.paneId]
  return node.children.flatMap(leavesOf)
}

// --------------------------------------------------------------- migration

/**
 * Brings any document up to the current schema.
 *
 * v1 called workspaces "projects" and gave each tab exactly one shell; v2
 * introduces panes. Both shapes are accepted so an existing workspace.json
 * keeps working, and so two copies of the app can share a file even
 * when one of them is a build behind.
 */
/**
 * A pane's own shell, or nothing when it should inherit its workspace's.
 *
 * Everything written before v4 has a shell on every pane, because the old code
 * stamped the global default onto each one as it was made — that *was* the bug
 * where a WSL workspace opened PowerShell. None of those values is a decision
 * anybody took: choosing a shell per tab did not exist, so there is nothing to
 * preserve. They are dropped, and those panes go back to following their
 * workspace, which is what they always looked like they were doing.
 */
/**
 * Carries terminal palettes over from before the themes were split.
 *
 * A custom theme used to hold both halves in one object. Reading it now as an
 * `InterfaceTheme` keeps its chrome and silently drops its `terminal` — which
 * is somebody's hand-tuned palette. So on the first load after the split, every
 * old theme donates its terminal half to the new list under the same id and
 * name, and the pair go on looking exactly as they did.
 *
 * Runs once: as soon as `customTerminalThemes` exists it is authoritative, even
 * when empty, because an empty list is a user who deleted them all.
 */
function adoptTerminalThemes(settings: Partial<Settings>): TerminalTheme[] {
  if (settings.customTerminalThemes) return settings.customTerminalThemes
  const legacy = (settings.customThemes ?? []) as unknown as {
    id?: string
    name?: string
    terminal?: unknown
  }[]
  return legacy
    .filter((t) => t?.id && t.terminal && typeof t.terminal === 'object')
    .map((t) => ({
      id: t.id as string,
      name: (t.name as string) ?? 'Imported',
      builtin: false,
      terminal: t.terminal as TerminalTheme['terminal'],
    }))
}

function readPaneShell(raw: unknown, docVersion: number): ShellKind | undefined {
  if (docVersion < 4) return undefined
  return typeof raw === 'string' && SHELL_KINDS.has(raw as ShellKind)
    ? (raw as ShellKind)
    : undefined
}

/**
 * The saved weather places, with anything that is not one dropped.
 *
 * Read rather than trusted for the same reason the rest of this file reads
 * rather than trusts: the document is a file somebody can edit, and a place
 * missing half a coordinate would leave a chip in the menu that switches the
 * blocks to nowhere. A name is required because the name is how a place is
 * chosen and how the list is kept unique.
 */
function readWeatherPlaces(raw: unknown): WeatherPlace[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const places: WeatherPlace[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const { place, lat, lon } = entry as Record<string, unknown>
    if (typeof place !== 'string' || typeof lat !== 'string' || typeof lon !== 'string') continue
    const name = place.trim()
    if (!name || !lat.trim() || !lon.trim()) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    places.push({ place: name, lat: lat.trim(), lon: lon.trim() })
  }
  return places
}

/** The "Open with" list from disk, keeping only entries with both halves. */
function readOpenWithApps(raw: unknown): OpenWithApp[] {
  if (!Array.isArray(raw)) return []
  const apps: OpenWithApp[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const { name, program } = entry as Record<string, unknown>
    if (typeof name !== 'string' || typeof program !== 'string') continue
    if (!program.trim()) continue
    apps.push({ name: name.trim(), program: program.trim() })
  }
  return apps
}

function normalize(raw: unknown): PersistedState {
  const doc = (raw ?? {}) as Record<string, unknown>
  const docVersion = typeof doc.version === 'number' ? doc.version : 0

  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...((doc.settings as Partial<Settings>) ?? {}),
    notifications: {
      ...DEFAULT_NOTIFICATIONS,
      ...(((doc.settings as Partial<Settings>) ?? {}).notifications ?? {}),
    },
    customThemes: (((doc.settings as Partial<Settings>) ?? {}).customThemes ?? []) as InterfaceTheme[],
    customTerminalThemes: adoptTerminalThemes((doc.settings as Partial<Settings>) ?? {}),
    weatherPlaces: readWeatherPlaces(((doc.settings as Partial<Settings>) ?? {}).weatherPlaces),
    openWithApps: readOpenWithApps(((doc.settings as Partial<Settings>) ?? {}).openWithApps),
  }

  // 1.2 was the old default and it splits box-drawing borders into dashes.
  // Nobody chose it deliberately, so carry those files onto the new default;
  // any other value is a real preference and is left alone.
  if (settings.lineHeight === 1.2) settings.lineHeight = DEFAULT_SETTINGS.lineHeight

  // A value from a newer build, or a hand-edited file, falls back rather than
  // leaving the list in an order the pane does not know how to draw.
  if (settings.gitFileOrder !== 'name' && settings.gitFileOrder !== 'size') {
    settings.gitFileOrder = DEFAULT_SETTINGS.gitFileOrder
  }
  // The switch this replaced, from a build that only had sorting by use.
  const legacySort = (settings as { sortWorkspacesByUse?: unknown }).sortWorkspacesByUse
  delete (settings as { sortWorkspacesByUse?: unknown }).sortWorkspacesByUse
  if (!WORKSPACE_ORDERS.includes(settings.workspaceOrder)) {
    settings.workspaceOrder = legacySort === true ? 'use' : DEFAULT_SETTINGS.workspaceOrder
  }
  {
    const days = Number(settings.workspaceHalfLifeDays)
    settings.workspaceHalfLifeDays = Number.isFinite(days)
      ? Math.min(365, Math.max(1, Math.round(days)))
      : DEFAULT_SETTINGS.workspaceHalfLifeDays
  }

  // Breaks had a topic of their own, and a second one for "break over", before
  // every phone notification went to one.
  {
    const old = settings as { movePhoneNtfy?: unknown; movePhoneNtfyEnd?: unknown }
    if (!settings.phoneNtfy && typeof old.movePhoneNtfy === 'string') settings.phoneNtfy = old.movePhoneNtfy
    delete old.movePhoneNtfy
    delete old.movePhoneNtfyEnd
    if (typeof settings.phoneNtfy !== 'string') settings.phoneNtfy = ''
    const away = Number(settings.phoneAwayMin)
    settings.phoneAwayMin = Number.isFinite(away) ? Math.min(120, Math.max(0, Math.round(away))) : DEFAULT_SETTINGS.phoneAwayMin
  }
  settings.workspacePresets = readPresets(settings.workspacePresets)
  if (typeof settings.newWorkspacePreset !== 'string' || !settings.workspacePresets.some((p) => p.name === settings.newWorkspacePreset)) {
    settings.newWorkspacePreset = ''
  }

  // The shared folder was `tokenShareDir` while token totals were the only
  // thing written into it. Relay writes there too now, so the key says what it
  // is. Carried rather than asked for again: someone who already chose a folder
  // has answered this question once.
  const legacyShare = (doc.settings as Record<string, unknown> | undefined)?.tokenShareDir
  if (typeof legacyShare === 'string' && !settings.sharedDir) settings.sharedDir = legacyShare

  // A v1 file used `terminalTheme` with different ids than v2's `themeId`.
  const legacyTheme = (doc.settings as Record<string, unknown> | undefined)?.terminalTheme
  if (typeof legacyTheme === 'string' && !(doc.settings as Record<string, unknown>)?.themeId) {
    settings.themeId = legacyTheme === 'github-dark' ? 'graphite' : legacyTheme
  }

  const rawWorkspaces = (doc.workspaces ?? doc.projects ?? []) as Record<string, unknown>[]
  // v2 kept tree visibility global. Fall back to it for any workspace that
  // predates the per-workspace field, then it is owned by the workspace.
  const legacyTreeVisible = Boolean(doc.treeVisible)

  const workspaces: Workspace[] = rawWorkspaces.map((rawWorkspace, index) => {
    const cwd = sanitizeCwd(String(rawWorkspace.cwd ?? defaultCwd()), defaultCwd())
    const rawTabs = (rawWorkspace.tabs ?? rawWorkspace.terminals ?? []) as Record<string, unknown>[]

    const tabs: TerminalTabState[] = rawTabs.map((rawTab) => {
      const id = String(rawTab.id ?? crypto.randomUUID())

      // v2 shape.
      if (Array.isArray(rawTab.panes) && rawTab.panes.length && rawTab.layout) {
        const panes = (rawTab.panes as Record<string, unknown>[]).map((p) => ({
          id: String(p.id ?? crypto.randomUUID()),
          kind: readPaneKind(p.kind),
          cwd: sanitizeCwd(String(p.cwd ?? cwd), cwd),
          autoTitle: String(p.autoTitle ?? ''),
          // A name you gave a split. Written all along — `workspaceFile.ts`
          // saves it beside the tab's — and read back nowhere, so renaming a
          // pane survived exactly until the next launch. A tab's own name is
          // read below, which is what made this look like a save bug: one half
          // of the same gesture came back and the other did not.
          customTitle: typeof p.customTitle === 'string' ? p.customTitle : null,
          shell: readPaneShell(p.shell, docVersion),
          agentSession: readAgentSession(p.agentSession),
          lastCommand: readLastCommand(p.lastCommand),
          file: typeof p.file === 'string' ? p.file : undefined,
          editorMode: EDITOR_MODES.includes(p.editorMode as EditorMode)
            ? (p.editorMode as EditorMode)
            : undefined,
          wordWrap: typeof p.wordWrap === 'boolean' ? p.wordWrap : undefined,
          lineNumbers: typeof p.lineNumbers === 'boolean' ? p.lineNumbers : undefined,
          // The same story as `customTitle` above, three more times: saved with
          // the rest of the pane and dropped here, so a compare pane came back
          // comparing nothing and a pane's history ring and column guide went
          // back to the defaults on every launch.
          columnGuide: typeof p.columnGuide === 'boolean' ? p.columnGuide : undefined,
          historyScope: HISTORY_SCOPES.includes(p.historyScope as HistoryScope)
            ? (p.historyScope as HistoryScope)
            : undefined,
          compareLeft: typeof p.compareLeft === 'string' ? p.compareLeft : undefined,
          compareRight: typeof p.compareRight === 'string' ? p.compareRight : undefined,
          autosave: typeof p.autosave === 'boolean' ? p.autosave : undefined,
          url: typeof p.url === 'string' ? p.url : undefined,
          browserTabs: Array.isArray(p.browserTabs) && p.browserTabs.every((u: unknown) => typeof u === 'string')
            ? (p.browserTabs as string[])
            : undefined,
          browserTab: typeof p.browserTab === 'number' && Number.isInteger(p.browserTab) ? p.browserTab : undefined,
          wslDistro: typeof p.wslDistro === 'string' ? p.wslDistro : undefined,
          sshHost: typeof p.sshHost === 'string' ? p.sshHost : undefined,
          imageLayout: IMAGE_LAYOUTS.includes(p.imageLayout as ImageLayout)
            ? (p.imageLayout as ImageLayout)
            : undefined,
          imageSort: IMAGE_SORTS.includes(p.imageSort as ImageSort)
            ? (p.imageSort as ImageSort)
            : undefined,
          imageSortDesc: typeof p.imageSortDesc === 'boolean' ? p.imageSortDesc : undefined,
          imageRecursive: typeof p.imageRecursive === 'boolean' ? p.imageRecursive : undefined,
          imageFit: typeof p.imageFit === 'boolean' ? p.imageFit : undefined,
          imageFilter: IMAGE_FILTERS.includes(p.imageFilter as ImageFilter)
            ? (p.imageFilter as ImageFilter)
            : undefined,
          imageSeed:
            typeof p.imageSeed === 'number' && Number.isFinite(p.imageSeed)
              ? p.imageSeed
              : undefined,
          imageBoard: readBoard(p.imageBoard),
        }))
        const known = new Set(panes.map((p) => p.id))
        const layout = pruneLayout(rawTab.layout as PaneNode, known) ?? {
          kind: 'leaf' as const,
          paneId: panes[0].id,
        }
        const activePaneId = known.has(String(rawTab.activePaneId))
          ? String(rawTab.activePaneId)
          : (firstLeaf(layout) ?? panes[0].id)
        return {
          id,
          customTitle: (rawTab.customTitle as string | null) ?? null,
          panes,
          layout,
          activePaneId,
          ...(typeof rawTab.windowId === 'string' && rawTab.windowId ? { windowId: rawTab.windowId } : {}),
        }
      }

      // v1 shape: the tab *was* the shell. Promote it to a single pane.
      const pane: PaneState = {
        id: crypto.randomUUID(),
        cwd: sanitizeCwd(String(rawTab.cwd ?? cwd), cwd),
        autoTitle: typeof rawTab.autoTitle === 'string' ? rawTab.autoTitle : '',
        shell: (rawTab.shell as PaneState['shell']) ?? settings.shell,
      }
      return {
        id,
        customTitle: (rawTab.customTitle as string | null) ?? null,
        panes: [pane],
        layout: { kind: 'leaf', paneId: pane.id },
        activePaneId: pane.id,
      }
    })

    return {
      id: String(rawWorkspace.id ?? crypto.randomUUID()),
      name: String(rawWorkspace.name ?? `Workspace ${index + 1}`),
      // A v1 `groupId` is read straight in as the parent id: the group's own id
      // becomes the id of the workspace that stands in for it below.
      parentId:
        typeof rawWorkspace.parentId === 'string'
          ? rawWorkspace.parentId
          : typeof rawWorkspace.groupId === 'string'
            ? rawWorkspace.groupId
            : null,
      collapsed: Boolean(rawWorkspace.collapsed),
      shell: SHELL_KINDS.has(rawWorkspace.shell as ShellKind)
        ? (rawWorkspace.shell as ShellKind)
        : undefined,
      wslDistro:
        typeof rawWorkspace.wslDistro === 'string' && rawWorkspace.wslDistro
          ? rawWorkspace.wslDistro
          : undefined,
      sshHost:
        typeof rawWorkspace.sshHost === 'string' && rawWorkspace.sshHost
          ? rawWorkspace.sshHost
          : undefined,
      cwd,
      treeCwd:
        typeof rawWorkspace.treeCwd === 'string' && rawWorkspace.treeCwd
          ? sanitizeCwd(rawWorkspace.treeCwd, cwd)
          : undefined,
      color: String(rawWorkspace.color ?? WORKSPACE_COLORS[index % WORKSPACE_COLORS.length]),
      icon: readWorkspaceIcon(rawWorkspace.icon),
      apps: readApps(rawWorkspace.apps),
      usage: readUsage(rawWorkspace.usage),
      ...(typeof rawWorkspace.windowId === 'string' && rawWorkspace.windowId
        ? { windowId: rawWorkspace.windowId }
        : {}),
      tabs,
      treeVisible:
        typeof rawWorkspace.treeVisible === 'boolean'
          ? rawWorkspace.treeVisible
          : legacyTreeVisible,
      activeTabId:
        (rawWorkspace.activeTabId as string | null) ??
        (rawWorkspace.activeTerminalId as string | null) ??
        tabs[0]?.id ??
        null,
    }
  })

  const activeWorkspaceId =
    (doc.activeWorkspaceId as string | null) ??
    (doc.activeProjectId as string | null) ??
    workspaces[0]?.id ??
    null

  adoptLegacyGroups(doc, workspaces)
  pruneParents(workspaces)

  return {
    version: SCHEMA_VERSION,
    workspaces,
    activeWorkspaceId: workspaces.some((w) => w.id === activeWorkspaceId)
      ? activeWorkspaceId
      : (workspaces[0]?.id ?? null),
    sidebarWidth: Number(doc.sidebarWidth ?? EMPTY.sidebarWidth),
    sidebarCollapsed: Boolean(doc.sidebarCollapsed),
    treeWidth: Number(doc.treeWidth ?? EMPTY.treeWidth),
    gitFilesWidth: Number(doc.gitFilesWidth ?? EMPTY.gitFilesWidth),
    gitHistoryWidth: Number(doc.gitHistoryWidth ?? EMPTY.gitHistoryWidth),
    monitorDock: MONITOR_DOCKS.has(doc.monitorDock as MonitorDock)
      ? (doc.monitorDock as MonitorDock)
      : EMPTY.monitorDock,
    monitorDockSize: Number(doc.monitorDockSize) || EMPTY.monitorDockSize,
    // Checked against the known ids, so a document naming a block that no
    // longer exists cannot hide one that does.
    monitorHidden: Array.isArray(doc.monitorHidden)
      ? (doc.monitorHidden as unknown[]).filter(
          (id): id is string => typeof id === 'string' && MONITOR_BLOCKS.some((b) => b.id === id)
        )
      : [],
    monitorOrder: Array.isArray(doc.monitorOrder)
      ? (doc.monitorOrder as unknown[]).filter(
          (id): id is string => typeof id === 'string' && MONITOR_BLOCKS.some((b) => b.id === id)
        )
      : [],
    window: { ...EMPTY.window, ...((doc.window as object) ?? {}) },
    // Carried through untouched: main writes the one and each window its own
    // entry of the other, and a window dropping either would delete it.
    ...(Array.isArray(doc.windows) ? { windows: doc.windows as PersistedState['windows'] } : {}),
    ...(readViews(doc.views) ? { views: readViews(doc.views) } : {}),
    ...(doc.windowMode === 'linked' ? { windowMode: 'linked' as const } : {}),
    settings,
  }
}

/** Each window's selection, as far as it is well formed. See `WindowView`. */
function readViews(raw: unknown): Record<string, WindowView> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, WindowView> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = value as Partial<WindowView> | null
    if (!v || typeof v !== 'object') continue
    const activeTabs: Record<string, string> = {}
    for (const [w, t] of Object.entries(v.activeTabs ?? {})) if (typeof t === 'string') activeTabs[w] = t
    out[id] = {
      activeWorkspaceId: typeof v.activeWorkspaceId === 'string' ? v.activeWorkspaceId : null,
      activeTabs,
      ...(v.pinned === true ? { pinned: true } : {}),
      ...(typeof v.listShown === 'boolean' ? { listShown: v.listShown } : {}),
    }
  }
  return out
}

/** Drops layout references to panes that no longer exist. */
function pruneLayout(node: PaneNode | undefined, known: Set<string>): PaneNode | null {
  if (!node || typeof node !== 'object') return null
  if (node.kind === 'leaf') return known.has(node.paneId) ? node : null
  if (!Array.isArray(node.children)) return null

  const kept: PaneNode[] = []
  const sizes: number[] = []
  node.children.forEach((child, i) => {
    const next = pruneLayout(child, known)
    if (next) {
      kept.push(next)
      sizes.push(node.sizes?.[i] ?? 1 / node.children.length)
    }
  })
  if (!kept.length) return null
  if (kept.length === 1) return kept[0]
  const total = sizes.reduce((a, b) => a + b, 0) || 1
  return { kind: 'split', direction: node.direction, children: kept, sizes: sizes.map((s) => s / total) }
}

/**
 * Reads a persisted agent session back, dropping anything malformed or stale.
 *
 * The id ends up on a command line, so it is validated on the way in as well as
 * on the way out — a workspace file is editable, and shared with two other
 * builds that may write a shape this one has not seen.
 */
/**
 * The programs a workspace opens, read back from a document.
 *
 * Validated rather than trusted, like everything else here: a workspace file can
 * be handed to you by somebody else, and a mode this build does not know is read
 * as the harmless one rather than passed to the host.
 *
 * **Nothing launches itself.** Opening a workspace that lists programs starts
 * none of them — a document that could run a program by being opened is a
 * document worth being afraid of. Every launch is a menu item somebody clicked.
 */
function readUsage(raw: unknown): WorkspaceUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const place = num(u.place)
  const bytes = num(u.bytes)
  const pin = u.pin === 'top' || u.pin === 'bottom' ? u.pin : undefined
  if (place === undefined && bytes === undefined && !pin) return undefined
  return {
    ...(place === undefined ? {} : { place }),
    ...(bytes === undefined ? {} : { bytes }),
    ...(pin ? { pin } : {}),
  }
}

function readApps(raw: unknown): ExternalApp[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const apps: ExternalApp[] = []
  for (const entry of raw) {
    const app = (entry ?? {}) as Partial<ExternalApp>
    const launches = typeof app.command === 'string' && app.command.trim()
    const attached =
      app.attached && typeof app.attached === 'object'
        ? {
            executable: String((app.attached as { executable?: unknown }).executable ?? ''),
            title: String((app.attached as { title?: unknown }).title ?? ''),
          }
        : undefined
    // An entry is one or the other. Neither means a row that can do nothing,
    // which is a row worth dropping rather than showing.
    if (!launches && !attached?.title) continue
    apps.push({
      id: typeof app.id === 'string' && app.id ? app.id : crypto.randomUUID(),
      name:
        typeof app.name === 'string' && app.name
          ? app.name
          : (attached?.title ?? String(app.command)),
      command: launches ? String(app.command) : undefined,
      attached,
      args: typeof app.args === 'string' ? app.args : undefined,
      cwd: typeof app.cwd === 'string' ? app.cwd : undefined,
      mode: app.mode === 'snap' || app.mode === 'free' ? app.mode : 'follow',
      away: app.away === 'hide' ? 'hide' : 'minimize',
      paneId: typeof app.paneId === 'string' ? app.paneId : undefined,
      adopt: app.adopt === 'name' ? 'name' : 'pid',
    })
  }
  return apps.length ? apps : undefined
}

function readAgentSession(raw: unknown): AgentSession | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { tool, id, at, transcript } = raw as Record<string, unknown>
  if ((tool !== 'claude' && tool !== 'codex') || typeof id !== 'string' || typeof at !== 'number') return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(id)) return undefined
  // A held claim is a conversation this pane may turn out to be having, so the
  // record is only stale when *both* halves are — dropping it on the accepted
  // id's age alone would throw away a claim made an hour ago because the id it
  // was refused by is a fortnight old.
  const claim = readPendingSession((raw as Record<string, unknown>).pending)
  if (Date.now() - Math.max(at, claim?.at ?? 0) > AGENT_SESSION_TTL_MS) return undefined
  // The transcript is what makes the id checkable at the moment it would be
  // resumed; a file that has since gone means a conversation that has gone.
  // Absent on records written by an older build, and absence is honest — it
  // means unknown, and an unknown transcript is taken at its word.
  return {
    tool,
    id,
    at,
    ...(typeof transcript === 'string' && transcript ? { transcript } : {}),
    ...(claim ? { pending: claim } : {}),
  }
}

/**
 * The unproven id held beside a record, read back with the same suspicion.
 *
 * Held to a stricter rule than the record itself: a claim with no transcript
 * can never be settled, so it is nothing but a stale id waiting to be typed at
 * a shell. See `AgentSession.pending`.
 */
function readPendingSession(raw: unknown): AgentSession['pending'] {
  if (!raw || typeof raw !== 'object') return undefined
  const { id, at, transcript, tool } = raw as Record<string, unknown>
  if (typeof id !== 'string' || typeof at !== 'number') return undefined
  if (typeof transcript !== 'string' || !transcript) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(id)) return undefined
  return { id, at, transcript, ...(tool === 'codex' ? { tool } : {}) }
}

/**
 * Turns the short-lived `groups` array into real workspaces.
 *
 * Groups were a separate entity for one release; they are now just workspaces
 * that happen to have children. Each becomes a workspace of its own, keeping
 * its name and its fold, so a sidebar that was arranged one way comes back
 * arranged the same way — it just has one concept in it instead of two.
 *
 * The stand-in gets its first child's folder, because a group had none and a
 * workspace needs somewhere for its terminals to start.
 */
function adoptLegacyGroups(doc: Record<string, unknown>, workspaces: Workspace[]): void {
  const groups = doc.groups
  if (!Array.isArray(groups) || !groups.length) return

  for (const [index, raw] of groups.entries()) {
    const group = raw as Record<string, unknown>
    if (!group || typeof group.id !== 'string') continue
    const members = workspaces.filter((w) => w.parentId === group.id)
    if (!members.length) continue

    const stand: Workspace = {
      id: String(group.id),
      name: String(group.name ?? `Group ${index + 1}`),
      cwd: members[0].cwd,
      color: members[0].color,
      tabs: [],
      activeTabId: null,
      parentId: null,
      collapsed: Boolean(group.collapsed),
    }
    // In front of its members, so the drawn order survives the conversion.
    workspaces.splice(workspaces.indexOf(members[0]), 0, stand)
  }
}

/**
 * Drops a parent link that points nowhere, or into a cycle.
 *
 * Either would take the workspace off the sidebar entirely — an unknown parent
 * is never walked, and a cycle never terminates — so both are cut back to the
 * top level where the workspace is at least reachable.
 */
function pruneParents(workspaces: Workspace[]): void {
  const known = new Set(workspaces.map((w) => w.id))
  for (const w of workspaces) {
    if (w.parentId && !known.has(w.parentId)) w.parentId = null
  }
  for (const w of workspaces) {
    const seen = new Set<string>([w.id])
    let at = workspaces.find((x) => x.id === w.parentId)
    while (at) {
      if (seen.has(at.id)) {
        w.parentId = null
        break
      }
      seen.add(at.id)
      at = workspaces.find((x) => x.id === at!.parentId)
    }
  }
}

// Every platform's kinds, not this platform's. A workspace file written on
// Windows has to survive being read on a Mac with its `shell` intact — see the
// matching set in `shared/workspaceFile.ts`, and `resolveShell`, which falls
// back to something that exists rather than requiring the value to be runnable.
const SHELL_KINDS = new Set<ShellKind>([
  'powershell',
  'pwsh',
  'cmd',
  'wsl',
  'ssh',
  'zsh',
  'bash',
  'fish',
  'sh',
  'custom',
])


/**
 * An unknown kind becomes a terminal.
 *
 * The three builds share one workspace file, and a newer build may have written
 * a pane kind this one has never heard of. A terminal is the honest fallback:
 * the pane stays where it was, and you get a shell rather than an empty box.
 */
/**
 * The state as the *other builds* must be able to read it.
 *
 * One workspace file is shared by all three, and a build that meets a pane kind
 * it does not know rewrites it as a terminal — permanently, since it saves
 * afterwards. So the editor pane goes to disk under the name it has always had
 * there, and `readPaneKind` translates on the way back in. Everything else is
 * an untouched clone.
 */
function forDisk(data: PersistedState): PersistedState {
  const clone = structuredClone(data)
  for (const workspace of clone.workspaces) {
    for (const tab of workspace.tabs) {
      for (const pane of tab.panes) {
        pane.kind = wireKind(pane.kind) as PaneState['kind']
      }
    }
  }
  return clone
}

/** Every value a pane's `historyScope` may hold, for reading one back. */
const HISTORY_SCOPES: readonly HistoryScope[] = ['terminal', 'machine', 'everywhere']

function readPaneKind(raw: unknown): PaneState['kind'] {
  // `readWireKind` owns both the `notes` translation and the list of what this
  // build knows. An unknown kind becomes a terminal rather than a pane nothing
  // can mount — see the note on `readWireKind` for why this is not three lists.
  return readWireKind(raw) ?? 'terminal'
}

/**
 * Reads back a persisted command line.
 *
 * The file is ours but it is plain JSON on disk, and this string is typed
 * straight into a shell — anything with a control character in it is dropped
 * rather than cleaned up, since a CR would submit a line nobody chose to run.
 */
function readLastCommand(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (!value || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) return undefined
  return value
}

/**
 * Repairs paths written by builds whose shell-integration script leaked its
 * quote escaping into the reported directory (values like `\"C:\\"`).
 */
function sanitizeCwd(cwd: string, fallback: string): string {
  const cleaned = (cwd ?? '')
    .trim()
    .replace(/^\\?"/, '')
    .replace(/\\?"$/, '')
  return cleaned || fallback
}

/**
 * Which shell a pane actually runs, and in which WSL distribution.
 *
 * The one place that knows the rule, so the spawn and anything that displays it
 * cannot drift apart: the pane's own choice, else its workspace's, else the
 * global default. A pane records a shell only when one was chosen for it, which
 * is what makes the middle term reachable — it was not, once, and a workspace
 * set to WSL opened PowerShell for it.
 */
export function shellFor(
  pane: Pick<PaneState, 'shell' | 'wslDistro' | 'sshHost'>,
  workspace: Pick<Workspace, 'shell' | 'wslDistro' | 'sshHost'> | null | undefined,
  settings: Pick<Settings, 'shell'>
): { shell: ShellKind } & ShellTarget {
  const shell = pane.shell ?? workspace?.shell ?? settings.shell
  // A target belongs to whichever level chose the remote shell. A pane that
  // named its own shell names its own distribution or host; one that inherited
  // the shell inherits the target with it.
  const target: ShellTarget = pane.shell
    ? { wslDistro: pane.wslDistro, sshHost: pane.sshHost }
    : {
        wslDistro: pane.wslDistro ?? workspace?.wslDistro,
        sshHost: pane.sshHost ?? workspace?.sshHost,
      }
  return { shell, ...shellTargetFor(shell, target) }
}

/**
 * The machine a pane's workspace runs its shells on, or null for this one.
 *
 * The question the file tree, the changes pane and the search pane have to ask
 * before they use a workspace folder. Those three read the local filesystem —
 * `readdir`, `git diff`, a recursive grep — and an SSH workspace's folder is a
 * path on another computer, so the honest answer is to say whose it is rather
 * than to list whatever happens to sit at the same path here.
 *
 * WSL deliberately answers null. Its folders are real local paths under
 * `\\wsl.localhost\…`, which is the whole reason those panes work inside a WSL
 * workspace without knowing what WSL is.
 */
export function remoteHostOfPane(paneId: string): string | null {
  const workspace = store.workspaceOfPane(paneId)
  const pane = store.pane(paneId)
  if (!pane) return null
  const resolved = shellFor(pane, workspace, store.settings)
  return resolved.shell === 'ssh' ? (resolved.sshHost ?? 'another machine') : null
}

export const store = new WorkspaceState()

/**
 * PowerShell sets the window title to its own executable path, which makes a
 * useless label. Titles a program sets deliberately — "✳ Claude Code", an npm
 * script name — are the ones worth showing.
 */
function isNoiseTitle(title: string): boolean {
  return /\.exe\b/i.test(title) || /^[A-Za-z]:[\\/]/.test(title)
}

/**
 * Hand-placed board positions, from a document that may have been edited.
 *
 * Every coordinate is checked and any entry that is not three finite numbers is
 * dropped. A NaN here would place an image nowhere and take the rest of the
 * board's layout with it, and the file is one people are invited to read and
 * commit — so it is one people will eventually edit by hand.
 */
function readBoard(raw: unknown): Record<string, BoardPlacement> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, BoardPlacement> = {}
  for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = value as Record<string, unknown>
    if (!v || typeof v !== 'object') continue
    const x = Number(v.x)
    const y = Number(v.y)
    const w = Number(v.w)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || w <= 0) continue
    out[path] = { x, y, w }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function paneLabel(pane: PaneState): string {
  if (pane.customTitle) return pane.customTitle
  // `[\\/]`, not `[\/]`: the second is a class holding one escaped forward
  // slash, so a Windows path has nothing to split on and the "file name" comes
  // back as the whole path.
  // Lower case throughout, deliberately. These are labels on the app's own
  // furniture rather than sentences, several of them are the commands you would
  // type — `git`, `search` — and the monitor's rows have always been `cpu` and
  // `memory`. A strip mixing "Changes" with "cpu" reads as two apps.
  if (pane.kind === 'reader') return fileName(pane.file) || 'file'
  if (pane.kind === 'editor') return `e: ${fileName(pane.file) || 'untitled'}`
  // One name for both kinds, because they are one pane: the kind records which
  // of its two views is showing, and a tab that renamed itself every time you
  // pressed the switch inside it would read as a second tab appearing.
  if (pane.kind === 'diff' || pane.kind === 'history') return 'git'
  // Both names, because which two files this pane holds is the whole of what it
  // is — and a workspace can hold several compares at once.
  if (pane.kind === 'compare') {
    const left = fileName(pane.compareLeft ?? '')
    const right = fileName(pane.compareRight ?? '')
    return left && right ? `${left} → ${right}` : 'compare'
  }
  if (pane.kind === 'search') return 'search'
  if (pane.kind === 'ports') return 'running'
  if (pane.kind === 'tokens') return 'token stats'
  if (pane.kind === 'runbook') return 'runbook'
  if (pane.kind === 'prompts') return 'prompts'
  if (pane.kind === 'space') return 'space'
  if (pane.kind === 'focus') return 'focus'
  if (pane.kind === 'day') return 'today'
  // The canvas's own name, since a workspace can hold several now. Stripped of
  // `.canvas`, which every one of them ends in and none of them is told apart
  // by. Empty means a canvas nobody has named yet, and absent means one saved
  // before canvases had names — both fall through to the bare word, which is
  // the honest label for a document with no name to show.
  if (pane.kind === 'canvas') {
    const name = fileName(pane.file ?? '').replace(/\.canvas$/i, '')
    return name || 'canvas'
  }
  if (pane.kind === 'monitor') return 'system'
  if (pane.kind === 'images') return 'images'
  if (pane.kind === 'browser') return browserLabel(pane.url)
  const leaf = pane.cwd.split(/[\\/]/).filter(Boolean).pop() || 'Terminal'
  if (pane.kind === 'files') return `${leaf} tree`
  const auto = pane.autoTitle?.trim()
  if (auto && !isNoiseTitle(auto)) return auto
  return leaf
}

/**
 * A browser pane's label: the site it is on.
 *
 * The host and nothing else. A full URL is far too long for a tab, and the page
 * title — which is what a real browser shows — is somebody else's marketing
 * copy and changes under you as the page loads. "localhost:5173" says which
 * pane this is; "Vite + React + TS" does not.
 */
function browserLabel(url: string | undefined): string {
  if (!url) return 'Browser'
  const file = pageFileName(url)
  if (file) return file
  try {
    const { hostname, port } = new URL(url)
    if (!hostname) return 'Browser'
    return port ? `${hostname}:${port}` : hostname
  } catch {
    return 'Browser'
  }
}

/** Display title for a tab: a manual rename wins, else the active pane. */
export function tabLabel(tab: TerminalTabState): string {
  if (tab.customTitle) return tab.customTitle

  const pane = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]
  if (!pane) return 'Terminal'

  // A file tree says so, and follows the folder as you navigate.
  const base = pane.kind === 'files' ? `${folderName(pane.cwd)} tree` : paneLabel(pane)
  return tab.panes.length > 1 ? `${base} (${tab.panes.length})` : base
}

function folderName(cwd: string): string {
  return cwd.split(/[\\/]/).filter(Boolean).pop() || cwd
}

/** The last segment of a path, under either separator. */
export function fileName(file: string | undefined): string {
  return file?.split(/[\\/]/).filter(Boolean).pop() ?? ''
}
