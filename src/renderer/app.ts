import './styles.css'
import { backend } from '../backend'
import { fileManagerName } from '../shared/fileManager'
import { store, paneLabel, shellFor, tabLabel } from './state'
import { attachZoomWheel, TerminalManager } from './terminals'
import { FilesPane } from './filesPane'
import { loadShells, resolvedShellKind, shellLabel } from './shells'
import { playSound } from './sound'
import { activeTheme, applyChrome, isTranslucent, setRealTransparency } from './themes'
import { checkForUpdatesAtStartup } from './updates'
import { initSidebar, renderSidebar, startRename, toggleCollapsed } from './ui/sidebar'
import { initTabstrip, renderTabstrip, startRenameTab } from './ui/tabstrip'
import {
  initSettingsPanel,
  openSettings,
  closeSettings,
  clearSettingsSearch,
  isSettingsOpen,
  refreshSettings,
} from './ui/settingsPanel'
import { initThemeEditor } from './ui/themeEditor'
import {
  initNotificationPanel,
  renderNotifications,
  togglePanel,
  closePanel,
  isPanelOpen,
  jumpToOldestUnread,
} from './ui/notificationPanel'
import { hideContextMenu, setMenuAccent } from './ui/contextMenu'
import { choiceDialog, confirmDialog, dialogIsOpen, promptDialog } from './ui/confirm'
import { showToast } from './ui/toast'
import { uniqueName } from '../shared/workspaceFile'
import { checkAppSupport, setRectSource, syncApps } from './ui/externalApps'
import type { WorkspaceFile } from '../shared/workspaceFile'
import type { UiActions } from './ui/actions'
import { initCanvasPanes } from './canvasPane'
import { DEFAULT_SETTINGS, isTerminalPane } from '../shared/types'
import { OPENABLE_PANES } from '../shared/types'
import type {
  CrossPaneDecision,
  CrossPaneRequest,
  NotificationRecord,
  OpenViewRequest,
  PaneState,
  TerminalAlert,
  Workspace,
} from '../shared/types'
import {
  initPalette,
  hidePalette,
  paletteIsOpen,
  showHistory,
  showVault,
  togglePalette,
} from './ui/palette'
import { isNavigation, isPrimary } from './ui/keys'
import {
  fallbackCwd,
  isAbsolutePath,
  isWindows,
  joinPath,
  MAC_TRAFFIC_LIGHTS,
  samePath,
} from '../shared/platform'
import { isImagePath } from '../shared/images'
import { isPagePath, samePage } from '../shared/pages'
import { reloadBrowserPane } from './browserPane'
import { isWslPath, wslDistroOf } from '../shared/wsl'
import { DomZoom } from './auxPane'
import { initUsageMonitor, renderUsage } from './ui/usageMonitor'
import { initRelayMonitor, watchRelay } from './ui/relayMonitor'
import { initTimeMonitor } from './ui/timeMonitor'
import { initBreaks } from './ui/breakScreen'
import { initTokenMonitor } from './ui/tokenMonitor'
import { initTurnMonitor } from './ui/turnMonitor'
import { typeIntoPane } from './ui/paneInput'
import { branchFor, type SuggestedTask } from '../shared/suggestedTask'
import type { SecretRequest } from '../shared/secretRequest'
import { cloudWarning, type CloudStart } from '../shared/cloudTask'
import { closeTerminalFind, initTerminalFind, openTerminalFind } from './ui/terminalFind'
import { initSystemStrip, syncSystemStrip } from './ui/systemStrip'
import { initAwakeStrip } from './ui/awakeStrip'
import { initInbox, renderInbox, toggleInbox, closeInbox } from './ui/inboxPanel'
import { initMonitorDock, toggleMonitorDock } from './ui/monitorDock'
import { loadSpaceSizes, watchSpaceSizes } from './spaceSizes'
import { initAutoFetch } from './git/autoFetch'
import { startOverview } from './overview'
import { isForeignDrag, readForeignDrag, takeForeignDrag } from './ui/windowDrag'
import type { WindowTarget } from '../shared/types'

let terminals: TerminalManager
/** Guards against re-entrant mounts while a spawn is in flight. */
let mounting = false
/**
 * A sync that arrived while one was already running, and still needs doing.
 *
 * The guard above drops a re-entrant call, which is right — two mounts of the
 * same tab racing each other is exactly the mess it exists to prevent — but
 * dropping it *and forgetting* is not. A mount can be in flight for as long as
 * a shell takes to spawn, and anything that opens a tab in that window used to
 * get a tab in the strip with the previous tab's contents still on screen: the
 * document says one thing and the window shows another, until something else
 * happens to trigger a sync.
 *
 * Rare from a mouse, because you cannot click while the first tab is still
 * coming up. Not rare at all from `iaw open`, which is a message arriving on a
 * socket and does not wait for the window to be ready.
 */
let mountWanted = false
/** Fallback folder for workspaces created without picking one. */
// Empty rather than a platform default, because this module is evaluated before
// `entry.electron.ts` reaches its `setBackend(...)` line — asking for the
// backend here would throw before the window ever opens. `start()` fills it in
// from the host, falling back to the platform root if the host cannot say.
let homeDir = ''
/**
 * The docked file tree, one per workspace.
 *
 * Each workspace keeps its own tree so switching back finds the same folder
 * still open at the same expanded branches — a single shared tree that gets
 * re-pointed loses all of that on every switch. Trees are disposed with their
 * workspace, so the map only ever holds workspaces that exist.
 */
const dockedTrees = new Map<string, FilesPane>()

/**
 * The workspace root each docked tree was last pointed at, so a *changed* root
 * can be told apart from a tree the user has simply browsed away from.
 */
const appliedRoots = new Map<string, string>()

export async function start(): Promise<void> {
  await store.load()
  // The overview is the same page drawing something else entirely: no tabs,
  // no terminals, every workspace at once. See `overview.ts`.
  if (store.isOverview) {
    setRealTransparency(!backend().window.usesNativeOverlay)
    applyChrome(activeTheme(store.settings))
    void backend().setTranslucent(isTranslucent(store.settings))
    backend().window.setOverlayColors(activeTheme(store.settings).chrome.bg, activeTheme(store.settings).chrome.textDim)
    wireWindowControls()
    wireContextMenuFallback()
    startOverview()
    // A break covers every window, the overview's too.
    initBreaks()
    return
  }
  homeDir = (await backend().homeDir()) || fallbackCwd(backend().capabilities.platform)
  // Read once: the menus are built synchronously on right-click and cannot
  // await, and neither list changes while the app is running.
  await loadShells()

  terminals = new TerminalManager(document.getElementById('terminal-host')!)
  initInbox({
    jumpToPane: (workspaceId, paneId) => {
      actions.jumpToPane(workspaceId, paneId)
      closeInbox()
    },
    startSuggested,
    dismissSuggested: (task) => void backend().takeSuggestion?.(task.id),
    enterSecret: (ask) => void enterSecret(ask),
  })

  terminals.setReaderHooks({
    openExternally: (target) => openInEditor(target),
    // A `[[wikilink]]` opens the note it names in a reader, which is the same
    // thing a search hit does. Following a link between notes is reading, and
    // a tab per hop turns a train of thought into twelve tabs.
    openDocument: (target) => actions.openReader(target),
    openPage: (target) => actions.openReader(target),
  })

  terminals.setEditorHooks({
    openInEditor: (target) => openInEditor(target),
  })

  terminals.setSearchHooks({
    openHit: (target) => actions.openReader(target),
    openInEditor: (target) => openInEditor(target),
  })

  terminals.setSpaceHooks({ openSpace: (workspaceId) => actions.openSpace(workspaceId) })

  terminals.setPortsHooks({
    jumpToPane: (workspaceId, paneId) => actions.jumpToPane(workspaceId, paneId),
    // Typed, never submitted: ending a process is not a one-click action from a
    // list that refreshes under your cursor.
    suggest: (paneId, command) => void typeIntoPane(paneId, command),
  })

  terminals.setFilesHooks({
    openTerminalAt: (cwd) => {
      const tab = store.activeTab
      if (!tab) return
      if (store.splitPane(tab.id, 'column', 'terminal', cwd)) void remount()
    },
    sendToActiveTerminal: (text) => {
      const tab = store.activeTab
      const target = tab?.panes.find((p) => p.id === tab.activePaneId && isTerminalPane(p))
        ?? tab?.panes.find(isTerminalPane)
      void typeIntoPane(target?.id, text)
    },
    onNavigate: (paneId, cwd) => {
      store.updatePaneMeta(paneId, { cwd })
      const workspace = store.workspaceOfPane(paneId)
      if (workspace) store.setTreeFolder(workspace.id, cwd)
    },
    onSelect: (paneId, path, isDir) => {
      const workspace = store.workspaceOfPane(paneId)
      if (workspace) store.setTreeSelection(workspace.id, path, isDir)
    },
    openReader: (path) => actions.openReader(path),
    openSource: (path) => actions.openSource(path),
    openEditorTab: (path) => {
      const workspace = store.activeWorkspace
      if (workspace) actions.openEditor(workspace.id, path)
    },
    openCanvasTab: (path) => {
      const workspace = store.activeWorkspace
      if (workspace) actions.openCanvas(workspace.id, path)
    },
    openInEditor: (path) => openInEditor(path),
  })

  terminals.setImagesHooks({
    // The gallery belongs to the workspace its own pane is in, not to whichever
    // workspace happens to be on screen — two workspaces can each hold one.
    treeFolder: (paneId) => store.treeFolder(store.workspaceOfPane(paneId)?.id ?? ''),
    treeSelection: (paneId) => store.treeSelection(store.workspaceOfPane(paneId)?.id ?? ''),
    openExternally: (path) => void backend().openInExplorer(path),
    // Always a file: this comes from the gallery's own right-click menu, and
    // everything in there is an image.
    revealInTree: (paneId, path) => {
      const workspace = store.workspaceOfPane(paneId)
      if (workspace) store.setTreeSelection(workspace.id, path, false)
    },
  })

  terminals.setPaneHooks({
    closePane: (paneId) => void actions.closePane(paneId),
    split: (direction) => actions.splitPane(direction),
    merge: (keepId) => {
      const tab = store.activeTab
      if (!tab) return
      terminals.closeMany(store.mergePanes(tab.id, keepId))
      void remount()
    },
    movePane: (tabId, sourceId, targetId, side) => {
      if (store.movePane(tabId, sourceId, targetId, side)) void remount()
    },
    dropTabIntoPane: (tabId, targetPaneId, side) => {
      if (store.dropTabIntoPane(tabId, targetPaneId, side)) void remount()
    },
    toNewWindow: (paneId) => actions.movePaneToNewWindow(paneId),
    remount: () => void remount(),
  })

  initSidebar(actions)
  initTabstrip(actions)
  initNotificationPanel(actions)
  initThemeEditor(
    () => {
      applyTheme()
      void refreshSettings()
      render()
    },
    // Live preview: repaint only. Rebuilding the settings panel mid-drag would
    // destroy the slider or picker being dragged.
    () => applyTheme()
  )
  initSettingsPanel(() => {
    // `applyTheme` already hands the settings to every terminal.
    applyTheme()
    render()
  })

  // Where a snapped program's pane is, measured rather than worked out — see
  // `ui/externalApps.ts`. Given to that module rather than imported by it, so
  // it depends on nothing that draws.
  setRectSource((paneId) => {
    const element = terminals.elementOf(paneId)
    if (!element?.isConnected) return null
    const rect = element.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return null
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  })
  void checkAppSupport().then(() => syncApps())

  // Before the first paint: every opacity decision depends on it.
  setRealTransparency(!backend().window.usesNativeOverlay)
  applyTheme()
  store.subscribe(requestRender)
  // Sizes beside each workspace in the sidebar, from the last measurement.
  watchSpaceSizes(requestRender)
  void loadSpaceSizes()
  wirePointerHold()
  render()

  initPalette(actions)
  initCanvasPanes(actions)
  initUsageMonitor()
  initTokenMonitor()
  initTurnMonitor()
  initRelayMonitor()
  // Fetches nobody pressed: after starting, on a timer, and as a git pane is
  // looked at. Each is a setting; see `git/autoFetch.ts`.
  initAutoFetch()
  initTimeMonitor()
  initBreaks()
  // A sweep lands on its own timer, not through the store, so the sidebar would
  // otherwise keep yesterday's triangles until something unrelated redrew it.
  watchRelay(render)
  initAwakeStrip()
  initMonitorDock()
  // The link at the bottom of the strip opens the panel. No workspace is
  // involved any more, which is the whole point of it being a dock.
  initSystemStrip(() => actions.openMonitor(''))
  window.addEventListener('palette-closed', () => terminals.focusActive())
  // A file node on a canvas, opened. Through an event rather than a hook so the
  // canvas needs to know nothing about how this app opens files.
  window.addEventListener('canvas-open-file', (e) => {
    const file = (e as CustomEvent<{ file?: string }>).detail?.file
    if (file) actions.openReader(file)
  })

  wireContextMenuFallback()
  wireKeyboard()
  wireDockedTree()
  initTerminalFind(terminals)
  wireStatusbar()
  wireWindowControls()
  wireAlerts()

  // First run, or a workspace whose tabs were all closed, should land on a
  // live shell rather than an empty pane. In another window, a workspace with
  // nothing here yet is one this window was opened onto, and the same applies.
  // A workspace whose tabs are all in some other window is left as it is: the
  // empty view says where they went.
  const active = store.activeWorkspace
  if (active && (active.tabs.length === 0 || (store.windowId !== 'main' && !store.tabsHere(active).length))) {
    store.addTab(active.id)
  }

  // Panes looked at here stop blinking in the other windows too, and a window
  // asked to show something shows it.
  store.onLocalSeen((seen) => backend().windows?.seen(seen))
  backend().windows?.onTarget((target) => showTarget(target))

  // A workspace, tab or pane from another window, dropped anywhere in this one
  // that has no more particular idea what to do with it — the empty terminal
  // area, the title bar: it moves into this window. Panes, the strip and the
  // sidebar handle their own, and say so by preventing the default.
  document.addEventListener('dragover', (e) => {
    if (!isForeignDrag(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  })
  document.addEventListener('drop', (e) => {
    if (e.defaultPrevented) return
    const foreign = readForeignDrag(e)
    if (!foreign) return
    e.preventDefault()
    takeForeignDrag(foreign)
  })

  await syncMountedTab()
  document.getElementById('status-runtime')!.textContent = backend().name
  startBranchPolling()

  // Deliberately not awaited: a slow or unreachable release feed must not hold
  // up a window the user is already looking at. Once, from the main window.
  if (store.windowId === 'main') void checkForUpdatesAtStartup()
}

/** Shows what another window asked this one to. */
function showTarget(target: WindowTarget): void {
  if (target.paneId) {
    const workspace = store.workspaceOfPane(target.paneId)
    if (workspace) actions.jumpToPane(workspace.id, target.paneId)
    return
  }
  if (target.tabId) {
    const tab = store.tab(target.tabId)
    const workspace = tab && store.workspaces.find((w) => w.tabs.includes(tab))
    if (workspace) {
      store.setActiveWorkspace(workspace.id)
      actions.selectTab(workspace.id, target.tabId)
    }
    return
  }
  if (target.workspaceId) void goToWorkspace(target.workspaceId)
}

/**
 * Swallows the right-click nobody else claimed.
 *
 * The UI is a web page in a webview, so anywhere without a menu of its own
 * falls through to the host's: WebView2 offers Back, Refresh, Save as, Print
 * and Inspect, which is a browser's menu appearing in the middle of a terminal.
 * Electron shows nothing there, so suppressing it also makes the three builds
 * agree.
 *
 * Bubble phase and no `stopPropagation`, so the panes, tabs, tree rows and
 * sidebar that *do* have menus still open theirs first. Text fields are the one
 * exception: their native menu is cut/copy/paste, which is worth having and is
 * not something we offer anywhere else.
 */
function wireContextMenuFallback(): void {
  document.addEventListener('contextmenu', (e) => {
    const target = e.target as HTMLElement | null
    if (target?.closest('input, textarea, [contenteditable="true"]')) return
    e.preventDefault()
  })
}

function applyTheme(): void {
  const theme = activeTheme(store.settings)
  applyChrome(theme)
  terminals?.applySettings(store.settings)
  void backend().setTranslucent(isTranslucent(store.settings))
  // Native caption buttons sit outside the DOM and cannot inherit the variables
  // applyChrome just set, so the two colours Windows accepts are pushed across.
  backend().window.setOverlayColors(theme.chrome.bg, theme.chrome.textDim)
}

// ------------------------------------------------------------------- rendering

/**
 * Store changes, coalesced to one render a frame and held while a button is
 * down.
 *
 * `render` rebuilds the sidebar and the tab strip outright, and the store
 * changes far more often than anyone clicks: every title a program sets is
 * one, and Claude Code animates a spinner in its title the whole time it
 * works. Rendered on every change, that was several full rebuilds a second
 * per busy pane — the slowness — and a row under the pointer replaced between
 * mousedown and mouseup, which the browser does not count as a click at all —
 * the missed clicks. So a burst of changes is one render, and nothing is
 * rebuilt between a press and its click.
 *
 * Code that needs the screen updated *now* — a rename field, say — still calls
 * its own render directly; this is only the store's path.
 */
let renderQueued = false
let pointerHeld = false
let heldSince = 0

/** Longer than any real click; a release we never heard about must not freeze the UI. */
const MAX_HOLD_MS = 1500

function requestRender(): void {
  if (renderQueued) return
  renderQueued = true
  // A frame when the window is painting; the timeout when it is not, since a
  // hidden window gets no frames and the badge and mounts still have to happen.
  const run = (): void => {
    if (!renderQueued) return
    if (pointerHeld && Date.now() - heldSince < MAX_HOLD_MS) {
      setTimeout(run, 50)
      return
    }
    renderQueued = false
    render()
  }
  requestAnimationFrame(run)
  setTimeout(run, 100)
}

function wirePointerHold(): void {
  window.addEventListener(
    'pointerdown',
    () => {
      pointerHeld = true
      heldSince = Date.now()
    },
    true
  )
  // A timeout rather than a direct render: `click` is dispatched after
  // `pointerup`, and the render has to come after the click, not before it.
  // What the click itself changed is drawn straight away rather than at the
  // next check of the hold.
  const release = (): void => {
    pointerHeld = false
    if (!renderQueued) return
    renderQueued = false
    render()
  }
  window.addEventListener('pointerup', () => setTimeout(release, 0), true)
  window.addEventListener('pointercancel', release, true)
  window.addEventListener('blur', release)
}

function render(): void {
  // Context menus are not inside anything that sets the workspace colour — the
  // root menu is a sibling of `#app` and its submenus are appended to
  // `document.body` — so it is handed over rather than inherited. Told, rather
  // than read from the store, so `contextMenu.ts` keeps importing nothing.
  setMenuAccent(store.activeWorkspace?.color ?? '')

  document.getElementById('app')!.classList.toggle('list-hidden', !store.listShown)
  renderSidebar()
  renderTabstrip()
  renderNotifications()
  renderTitlebarContext()
  renderStatus()
  renderEmptyState()
  renderUsage()
  syncSystemStrip()
  renderInbox()
  terminals?.applyAttention()
  terminals?.applyPaneStatus()
  syncDockedTree()
  // Before mounting: a tab that has just left for another window must be let
  // go of here before anything decides what this window shows.
  terminals?.releaseElsewhere()
  void syncMountedTab()
  // Last, and after `syncMountedTab`: a workspace switch has just changed which
  // panes exist, and a rectangle measured before that is a rectangle for a pane
  // that is on its way off screen. The main window's only: the programs it
  // places are positioned against one window, and two windows each placing
  // them would throw them back and forth.
  if (store.windowId === 'main') syncApps()
}

function renderTitlebarContext(): void {
  const workspace = store.activeWorkspace
  const tab = store.activeTab
  const el = document.getElementById('titlebar-context')!
  el.textContent = workspace ? (tab ? `${workspace.name} — ${tabLabel(tab)}` : workspace.name) : ''
  const which = windowBadge()
  renderWindowTools()
  document.title = [workspace?.name, which, 'ia_workspaces'].filter(Boolean).join(' — ')
}

/**
 * Which window this is, in its title bar, once there is more than one.
 *
 * The main window is the one that quits the app when closed and the one tabs
 * go home to, so it is worth being able to tell at a glance: it says "Main
 * window" in the accent colour, and every other says its number. With only the
 * one window open there is nothing to tell apart, and nothing is shown.
 */
function windowBadge(): string {
  let badge = document.getElementById('window-badge')
  if (!badge) {
    badge = document.createElement('span')
    badge.id = 'window-badge'
    badge.className = 'window-badge'
    document.querySelector('.titlebar-drag .app-name')?.after(badge)
  }
  const several = store.openWindows.filter((w) => w.kind !== 'overview').length > 1
  const me = store.openWindows.find((w) => w.id === store.windowId)
  const text = !several || !me ? '' : store.windowName(me)
  badge.textContent = text
  badge.hidden = !text
  badge.classList.toggle('main', me?.kind === 'main')
  badge.title = me?.kind === 'main'
    ? 'Closing this window quits the app. Tabs from closed windows come back here.'
    : 'Closing this window sends its tabs back to the main window.'
  return text
}

/**
 * The two switches a pane window has when windows are linked: its own copy of
 * the list, and whether it follows the list at all.
 *
 * In the title bar, because with the list hidden there is nowhere else in the
 * window to put them — and they are about the window, which is what the title
 * bar is.
 */
function renderWindowTools(): void {
  let tools = document.getElementById('window-tools')
  if (!tools) {
    tools = document.createElement('span')
    tools.id = 'window-tools'
    tools.className = 'window-tools'
    document.getElementById('window-badge')?.after(tools)
  }
  const shown = store.linked && store.windowKind === 'workspace'
  tools.hidden = !shown
  if (!shown) {
    tools.replaceChildren()
    return
  }
  const list = document.createElement('button')
  list.className = 'window-tool' + (store.listShown ? ' on' : '')
  list.textContent = '☰'
  list.title = store.listShown ? 'Hide the workspace list here (Ctrl+B)' : 'Show the workspace list here (Ctrl+B)'
  list.addEventListener('click', () => store.setListShown(!store.listShown))
  const pin = document.createElement('button')
  pin.className = 'window-tool' + (store.pinned ? ' on' : '')
  pin.textContent = store.pinned ? `Pinned: ${store.activeWorkspace?.name ?? ''}` : 'Follows the list'
  pin.title = store.pinned
    ? 'This window keeps showing this workspace. Click to follow the list again.'
    : 'This window switches with the list. Click to keep it on this workspace.'
  pin.addEventListener('click', () => store.setPinned(!store.pinned))
  tools.replaceChildren(list, pin)
}

function renderStatus(): void {
  const pane = store.activePane
  const cwd = document.getElementById('status-cwd')!
  cwd.textContent = pane?.cwd ?? store.activeWorkspace?.cwd ?? ''
  cwd.title = cwd.textContent ? `${cwd.textContent}\nClick to open in ${fileManagerName(backend().capabilities.platform)}` : ''

  // What the pane is *running*, which is two questions this used to get wrong.
  //
  // `shellFor` is the first: the rule the spawn itself follows — the pane's own
  // choice, else its workspace's, else the default. Reading `pane.shell` alone
  // skipped the middle term, so a pane inheriting a WSL workspace was labelled
  // with the global default instead of WSL.
  //
  // `resolvedShellKind` is the second: a declared kind that does not exist here
  // falls back the same way the spawn falls back. A workspace file written on
  // Windows says `powershell`, and on a Mac that pane runs zsh — which is why
  // this strip read "Windows PowerShell" under a zsh prompt.
  //
  // The name itself comes from the host's own shell list rather than a table
  // written here, which is what the table got wrong a third time: it knew only
  // the Windows shells, so a genuinely-zsh pane had no label at all.
  const chosen = pane
    ? shellFor(pane, store.workspaceOfPane(pane.id), store.settings)
    : shellFor({}, store.activeWorkspace, store.settings)
  document.getElementById('status-shell')!.textContent = shellLabel(
    resolvedShellKind(chosen.shell),
    chosen
  )

  const tab = store.activeTab
  const panes = document.getElementById('status-panes')!
  panes.textContent = tab && tab.panes.length > 1 ? `${tab.panes.length} panes` : ''
}

function renderEmptyState(): void {
  const workspace = store.activeWorkspace
  const empty = !workspace || store.tabsHere(workspace).length === 0
  ;(document.getElementById('empty-state') as HTMLElement).hidden = !empty
  const title = document.querySelector('#empty-state .empty-title')
  if (title) {
    // Linked, an empty window is the normal case: this workspace simply has
    // nothing on this monitor, and saying "no terminals" would be wrong.
    title.textContent = store.linked && workspace ? `${workspace.name} has nothing in this window` : 'No terminals open'
  }
  renderElsewhere(empty ? workspace : null)
  // The lone pane's history control in the tab bar belongs to a tab that is no
  // longer there — `showTab` refills it, and nothing calls that with no tab.
  if (empty) document.getElementById('tab-tools')?.replaceChildren()
}

/**
 * Says where a workspace's tabs went, when none of them are in this window.
 *
 * Without it a workspace whose tabs were all sent to another screen looks like
 * a workspace with none, and the obvious next move — opening a terminal — is
 * the wrong one. One line per window holding them, each a way there and a way
 * to bring them back.
 */
function renderElsewhere(workspace: Workspace | null): void {
  let box = document.getElementById('empty-elsewhere')
  if (!box) {
    box = document.createElement('div')
    box.id = 'empty-elsewhere'
    box.className = 'empty-elsewhere'
    document.getElementById('empty-state')?.prepend(box)
  }
  const places = workspace ? store.elsewhere(workspace) : []
  box.hidden = !places.length
  box.replaceChildren(
    ...places.map(({ window, tabs }) => {
      // Linked, they are already on screen in their windows; "Show" would only
      // move the focus away from here.
      const showable = !store.linked
      const row = document.createElement('div')
      row.className = 'empty-elsewhere-row'
      const say = document.createElement('span')
      say.textContent = `${tabs.length} tab${tabs.length === 1 ? ' is' : 's are'} in ${store.windowName(window)}`
      const go = document.createElement('button')
      go.className = 'btn'
      go.textContent = 'Show'
      go.addEventListener('click', () => void backend().windows?.focus(window.id, { workspaceId: workspace!.id }))
      const back = document.createElement('button')
      back.className = 'btn'
      back.textContent = 'Bring here'
      back.addEventListener('click', () => void backend().windows?.moveTabs(tabs.map((t) => t.id), store.windowId))
      if (showable) row.append(say, go, back)
      else row.append(say, back)
      return row
    })
  )
}

/** Mounts the active tab's pane tree if it isn't already on screen. */
async function syncMountedTab(): Promise<void> {
  const workspace = store.activeWorkspace
  const tab = store.activeTab
  if (!workspace || !tab) return
  // Deferred rather than dropped — see `mountWanted`. Whatever changed while
  // the last mount was in flight still has to reach the screen.
  if (mounting) {
    mountWanted = true
    return
  }
  if (terminals.mountedTab === tab.id) {
    terminals.setActivePane(tab.activePaneId)
    return
  }
  mounting = true
  try {
    await terminals.showTab(workspace.id, tab)
    for (const pane of tab.panes) store.clearAttention(pane.id)
    store.settleAttended()
    updateBadge()
  } finally {
    mounting = false
  }
  // Read *after* the flag clears, and looped rather than recursed once: the
  // deferred sync can itself be overtaken while it runs.
  while (mountWanted) {
    mountWanted = false
    await syncMountedTab()
  }
}


/**
 * Hands a file to the editor named in settings, or to Windows if none is.
 *
 * The editor is launched through a shell rather than a dedicated API because
 * there is no dedicated API — every runtime can open a path with its default
 * program, and none of them can run an arbitrary one. A pane is the honest
 * place for that: you see the command and you see it fail.
 */
function openInEditor(target: string): void {
  const editor = store.settings.externalEditor.trim()
  // No editor named: hand it to whatever Windows associates, which is a real
  // answer rather than a failure.
  if (!editor) {
    void backend().openInExplorer(target)
    return
  }
  void backend()
    .files.openWith(editor, target)
    .catch((err: unknown) =>
      showToast(
        'Could not open your editor',
        `${editor} — ${err instanceof Error ? err.message : String(err)}`,
        { kind: 'error' }
      )
    )
}

/**
 * Finds an already-open pane matching a predicate, so opening a panel twice
 * focuses the one you have instead of stacking copies.
 *
 * `workspaceId` narrows the search to one workspace, for the panels that are
 * per workspace — the changes and search panes answer questions about *this*
 * project, unlike the inbox and the process list which span the whole app.
 */
/**
 * Is this canvas pane showing that canvas?
 *
 * Three cases, and the middle one is new enough to be worth spelling out,
 * because it used to be folded into the third and that was a bug.
 *
 * A pane whose file is **absent** was saved before canvases had names, and
 * still means the project's own `notes.canvas` — so a request for that file by
 * its full path finds it rather than opening the same document twice, which
 * would have the two panes saving over each other.
 *
 * A pane whose file is the **empty string** is a canvas nobody has named. That
 * is not a file at all, and it is emphatically not `notes.canvas`: while the
 * two were normalised together, an untitled canvas answered to a request for
 * the project's real one, and opening `notes.canvas` from the tree or the
 * document list jumped to the empty pane instead — the actual file was
 * unreachable for as long as an untitled canvas was open.
 *
 * A request for **nothing** is a request for a *new* untitled canvas, which no
 * existing pane can satisfy. Two unnamed canvases are two documents that happen
 * to share the absence of a name, exactly as two untitled editor tabs are.
 */
function sameCanvas(pane: PaneState, wanted: string, workspaceId: string): boolean {
  if (!wanted) return false
  if (pane.file === undefined) {
    const workspace = store.workspaces.find((w) => w.id === workspaceId)
    const fallback = workspace
      ? joinPath(backend().capabilities.platform, workspace.cwd, 'notes.canvas')
      : ''
    return fallback.toLowerCase() === wanted.toLowerCase()
  }
  if (!pane.file) return false
  return pane.file.toLowerCase() === wanted.toLowerCase()
}

function findPane(
  match: (pane: PaneState) => boolean,
  workspaceId?: string
): { workspaceId: string; paneId: string } | null {
  const scope = workspaceId
    ? store.workspaces.filter((w) => w.id === workspaceId)
    : store.workspaces
  for (const workspace of scope) {
    for (const tab of workspace.tabs) {
      const pane = tab.panes.find(match)
      if (pane) return { workspaceId: workspace.id, paneId: pane.id }
    }
  }
  return null
}

/**
 * Opens the git pane on the view that was asked for.
 *
 * One per workspace, and one for *both* questions: Changes and History are two
 * views of one pane now, so asking for either when the other is already open
 * switches that pane over rather than making a second one. The kind is how the
 * view is recorded — see `setPaneKind` — so setting it is the whole of the
 * switch, and the pane picks it up on the next render through its `sync`.
 */
function openGit(workspaceId: string, kind: 'diff' | 'history'): void {
  const existing = findPane((p) => p.kind === 'diff' || p.kind === 'history', workspaceId)
  if (existing) {
    store.setPaneKind(existing.paneId, kind)
    actions.jumpToPane(existing.workspaceId, existing.paneId)
    return
  }
  store.addTab(workspaceId, undefined, kind)
  void syncMountedTab()
}

/**
 * Going to a workspace, having asked first when that means starting WSL.
 *
 * Opening a WSL workspace is not the small act it looks like: the first pane
 * spawns `wsl.exe`, which boots the whole utility VM and keeps its memory until
 * `wsl --shutdown`. On a machine where WSL is deliberately left down, a click
 * meant to glance at a workspace should not be what brings it up — so the
 * question is asked before anything is mounted, and only when the distribution
 * is not already running.
 *
 * Only for a workspace you are moving *to*. Clicking the one you are already in
 * has nothing to start.
 */
async function goToWorkspace(workspaceId: string): Promise<void> {
  const workspace = store.workspaces.find((w) => w.id === workspaceId)
  if (!workspace) return
  // Not in this window's list — it lives in another window, and nothing of it
  // is here: that is where it is, so that is where going to it goes. Its
  // window comes forward showing it, and this one is left as it was.
  if (!store.listedHere(workspace)) {
    const home = store.homeWindowOf(workspace)
    if (home) void backend().windows?.focus(home.id, { workspaceId })
    return
  }
  // Linked, a pane window's workspace is the list's: the main window is asked
  // to switch, and it decides everything else — WSL, a first tab — once, for
  // every window.
  if (store.followsList) {
    store.setActiveWorkspace(workspaceId)
    store.markWorkspaceInputSeen(workspaceId)
    return
  }
  if (store.activeWorkspace?.id !== workspaceId && !(await confirmWslStart(workspace))) return

  store.setActiveWorkspace(workspaceId)
  // Being here answers "which project wants me", so its dot stops blinking.
  // The tab holding the question keeps its own mark until you reach the pane.
  store.markWorkspaceInputSeen(workspaceId)
  // Clicking a workspace should never land on an empty pane — unless its panes
  // are on other monitors, which is what a window kept for the list and the
  // tree is for. Then those windows follow along and show it, without taking
  // the focus from the list you are clicking in.
  //
  // Linked, they follow by themselves; only a pinned one stays as it is.
  const here = store.tabsHere(workspace)
  const away = store.elsewhere(workspace)
  if (!here.length && away.length) {
    if (!store.linked) {
      for (const { window } of away) void backend().windows?.focus(window.id, { workspaceId, quiet: true })
    }
  } else if (!here.length) openForWorkspace(workspaceId, () => store.addTab(workspaceId))
  else if (!workspace.activeTabId) store.setActiveTab(workspaceId, here[0].id)
  void syncMountedTab()
}

/**
 * Opens a tab of a workspace where it belongs: in this window, or — windows
 * linked, this one the list — in the window holding that workspace's panes.
 * See `paneWindowFor`.
 */
function openForWorkspace(workspaceId: string, open: () => void): void {
  const workspace = store.workspaces.find((w) => w.id === workspaceId)
  const target = workspace ? store.paneWindowFor(workspace) : null
  if (!target) {
    open()
    void syncMountedTab()
    return
  }
  const made = store.openTabsIn(target, open)
  if (!made.length) return
  // The tab has to be in main's copy before main is asked to show it there.
  store.flushNow()
  void backend().windows?.moveTabs(made, target)
}

/** The box a key or password is typed into, on its way to the agent that asked. */
async function enterSecret(ask: SecretRequest): Promise<void> {
  const workspace = store.workspaceOfPane(ask.paneId)
  const pane = store.pane(ask.paneId)
  const value = await promptDialog({
    title: `Type in ${ask.name}`,
    body:
      `The agent in ${[workspace?.name, pane && paneLabel(pane)].filter(Boolean).join(' · ')} asks for it: ${ask.reason}\n\n` +
      'It does not go into the chat. It is put in a file only your account can read, which the agent can read too, and deleted after a day.',
    secret: true,
    confirmLabel: 'Hand it over',
  })
  if (!value) return
  const error = await backend().secrets?.save(ask.id, value)
  if (error) showToast('Not handed over', error, { kind: 'warn' })
  else showToast(`${ask.name} handed over`, 'The agent has been told where it is.')
}

/** A suggested task, started the way you picked. See `suggestedTask.ts`. */
async function startSuggested(task: SuggestedTask, how: 'tab' | 'worktree' | 'here'): Promise<void> {
  const workspace = store.workspaces.find((w) => w.id === task.workspaceId)
  if (!workspace) return
  // Off the list first, so two windows cannot both start it; a worktree is
  // made before that, since git can refuse and the card should then stay.
  // In the agent that thought of it.
  const tool = store.pane(task.paneId)?.agentSession?.tool === 'codex' ? ('codex' as const) : undefined
  const take = async (): Promise<boolean> => (await backend().takeSuggestion?.(task.id)) === true
  if (how === 'here') {
    if (await typeIntoPane(task.paneId, `\x1b[200~${task.title}\n\n${task.task}\x1b[201~`)) {
      void take()
      actions.jumpToPane(workspace.id, task.paneId)
      closeInbox()
    }
    return
  }
  if (how === 'tab') {
    if (!(await take())) return
    startInNewTab(workspace.id, task.title, { kind: 'prompt', task: task.task, tool })
    actions.selectWorkspace(workspace.id)
    closeInbox()
    return
  }
  const branch = branchFor(task)
  const dir = await backend().worktrees.suggest(workspace.cwd, branch)
  if (!dir) return showToast('Not a git repository', `${workspace.cwd} has no repository to branch from. Start it in a tab instead.`)
  const res = await backend().worktrees.add(workspace.cwd, branch, dir)
  if (!res.ok || !res.path) return showToast('Could not create the worktree', res.error ?? 'Unknown error')
  if (!(await take())) return
  const created = store.addWorkspace(branch, res.path)
  store.setWorkspaceParent(created.id, workspace.id)
  startInNewTab(created.id, task.title, { kind: 'prompt', task: task.task, tool })
  void refreshBranch(created.id, res.path)
  closeInbox()
  showToast(`Started on branch ${branch}`, res.path)
}

/**
 * A terminal tab that types one command of ours at its first prompt. The host
 * is told before the tab exists, so whichever window draws it, its shell
 * starts knowing.
 */
function startInNewTab(workspaceId: string, title: string, start: CloudStart): void {
  openForWorkspace(workspaceId, () => {
    store.addTabWith(workspaceId, 'terminal', { customTitle: title }, (paneId) => void backend().pty.startWith(paneId, start))
  })
}

/** Guards against a second dialog behind the first when clicks come quickly. */
let askingWslStart = false

/**
 * True when this workspace can be opened: not a WSL one, its distribution is
 * already up, or you have just said to start it.
 *
 * Anything unknown answers true. A `wsl --list --running` that fails to answer
 * is not a reason to stand between someone and their workspace; the worst case
 * is the old behaviour, which was to start WSL without asking.
 */
async function confirmWslStart(workspace: Workspace): Promise<boolean> {
  // Nowhere else has a WSL to start, and a share path left in a workspace file
  // carried to a Mac must not turn into a dialog about starting it there.
  if (!isWindows(backend().capabilities.platform)) return true
  const distro = wslDistroOf(workspace)
  if (!distro) return true

  const running = await backend()
    .wslRunning()
    .catch(() => null)
  if (!running || running.some((d) => d.toLowerCase() === distro.toLowerCase())) return true

  if (askingWslStart) return false
  askingWslStart = true
  try {
    return await confirmDialog({
      title: 'Start WSL?',
      body:
        `This workspace runs in ${distro}, the WSL distribution, and it is not ` +
        'running. Opening the workspace starts it — that takes a few seconds, ' +
        'and it holds memory until WSL is shut down again.',
      confirmLabel: `Start ${distro}`,
    })
  } finally {
    askingWslStart = false
  }
}

/**
 * A pane leaving `attention` — answered, looked at, closed — takes its
 * desktop notification out of the Action Center, and the badge follows.
 *
 * Watched here rather than at each place that clears attention: there are
 * several, in the store and out of it, and the one that was missed would be
 * the stale toast this exists to remove.
 */
let attended = new Set<string>()
let lastFlash: boolean | null = null
function watchAttention(): void {
  store.subscribe(() => {
    if (store.windowId !== 'main') return
    const now = store.attention
    // Turning taskbar alerts off has to take the badge down now, not at the
    // next alert.
    const flash = store.settings.notifications.flashTaskbar
    if (flash !== lastFlash) {
      lastFlash = flash
      updateBadge()
    }
    if (now.size === attended.size && [...now].every((id) => attended.has(id))) return
    for (const id of attended) if (!now.has(id)) void backend().dismissNotification(id)
    attended = new Set(now)
    updateBadge()
  })
}

function updateBadge(): void {
  // One taskbar button flashing is a signal; every window's flashing at once
  // is a light show. Each window flags the same panes, so the main one speaks
  // for all of them.
  if (store.windowId !== 'main') return
  const count = store.settings.notifications.flashTaskbar ? store.attention.size : 0
  void backend().setBadge(count)
}

// --------------------------------------------------------------------- actions

/** A new workspace's tabs: the preset new workspaces start with, or one terminal. */
function openFirstTabs(workspaceId: string): void {
  const preset = store.settings.newWorkspacePreset
  if (!preset || !store.applyPreset(workspaceId, preset)) store.addTab(workspaceId)
  void syncMountedTab()
}

const actions: UiActions = {
  selectWorkspace(workspaceId) {
    void goToWorkspace(workspaceId)
  },

  async addWorkspace(parentId) {
    // A workspace is a folder first: picked here, starting from the folder set
    // under Settings → Behaviour (your home folder if that is blank), and the
    // workspace is named after it. F2 renames it.
    const folder = await backend().pickFolder(store.settings.newWorkspaceDir.trim() || homeDir)
    if (!folder) return
    const base = folder.split(/[\\/]/).filter(Boolean).pop() || 'Workspace'
    const workspace = store.addWorkspace(uniqueName(base, new Set(store.workspaces.map((w) => w.name))), folder)
    if (parentId) store.setWorkspaceParent(workspace.id, parentId)
    openFirstTabs(workspace.id)
    void refreshBranch(workspace.id, folder)
  },

  async savePreset(workspaceId) {
    const name = await promptDialog({
      title: 'Save as preset',
      body:
        "This workspace's tabs, splits, names and docked tree, with folders and files kept relative " +
        "to the workspace's folder. Saving under a name that exists replaces it.",
      placeholder: 'dev',
      initial: store.settings.newWorkspacePreset || store.presets.at(-1)?.name || '',
      confirmLabel: 'Save',
    })
    if (!name?.trim() || !store.savePreset(workspaceId, name)) return
    // The first one saved is the one new workspaces start with: that is what
    // saving a layout you make in every new workspace is for.
    if (!store.settings.newWorkspacePreset) {
      store.setNewWorkspacePreset(name.trim())
      showToast(`Preset "${name.trim()}" saved`, 'New workspaces start with it. Change that under Presets.')
    } else {
      showToast(`Preset "${name.trim()}" saved`, '')
    }
  },

  loadPreset(workspaceId, name) {
    if (!store.applyPreset(workspaceId, name)) return
    void syncMountedTab()
  },

  /**
   * A worktree, and a workspace sitting in it.
   *
   * One gesture, because they are one intention: "give me somewhere to work on
   * this branch". The workspace is nested under the one it came from, so the
   * sidebar shows the relationship without needing a concept for it — and it is
   * an ordinary workspace in every other respect. Nothing about worktrees is
   * persisted; the folder simply *is* one, which `git worktree list` can always
   * be asked about later.
   */
  async runInCloud(workspaceId) {
    const workspace = store.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return
    const repo = await backend().git.repoStatus(workspace.cwd).catch(() => null)
    const warning = repo ? cloudWarning(repo) : ''
    const task = await promptDialog({
      title: `Run in the cloud: ${workspace.name}`,
      body:
        "Claude works on this on Anthropic's servers, so this computer can be off meanwhile. It uses your Claude plan. " +
        'Follow it at claude.ai/code or in the Claude app.' +
        (warning ? `\n\n${warning}` : ''),
      placeholder: 'Run the test suite and fix what fails',
      confirmLabel: 'Start',
      multiline: true,
    })
    if (task) startInNewTab(workspaceId, 'Cloud', { kind: 'task', task })
  },

  pickUpFromCloud(workspaceId) {
    startInNewTab(workspaceId, 'From the cloud', { kind: 'pickup' })
  },

  async newWorktree(workspaceId) {
    const workspace = store.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return

    const branch = await promptDialog({
      title: 'New worktree',
      body:
        'A branch, and a folder beside the repository to check it out into. ' +
        'An existing branch is checked out; a new name is created from where ' +
        'you are now.',
      placeholder: 'feature/thing',
      confirmLabel: 'Create',
    })
    if (!branch?.trim()) return

    const suggested = await backend().worktrees.suggest(workspace.cwd, branch.trim())
    if (!suggested) {
      showToast('Not a git repository', `${workspace.cwd} has no repository to branch from.`)
      return
    }

    const dir = await promptDialog({
      title: 'Where should it go?',
      body: 'A sibling of the repository, so nothing walks the same project twice.',
      initial: suggested,
      confirmLabel: 'Create worktree',
    })
    if (!dir?.trim()) return

    const res = await backend().worktrees.add(workspace.cwd, branch.trim(), dir.trim())
    if (!res.ok || !res.path) {
      // git's own message, which for this command is genuinely the best one
      // available — "already checked out at …" names the other worktree.
      showToast('Could not create the worktree', res.error ?? 'Unknown error')
      return
    }

    const created = store.addWorkspace(branch.trim(), res.path)
    store.setWorkspaceParent(created.id, workspaceId)
    store.addTab(created.id)
    void syncMountedTab()
    void refreshBranch(created.id, res.path)
    showToast(
      res.created ? `Branch ${branch.trim()} created` : `Checked out ${branch.trim()}`,
      res.path
    )
  },

  async changeWorkspaceFolder(workspaceId) {
    const workspace = store.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return
    const folder = await backend().pickFolder(workspace.cwd)
    if (!folder) return
    store.setWorkspaceCwd(workspaceId, folder)
    void refreshBranch(workspaceId, folder)
    showToast('Workspace folder changed', 'New terminals will start here.')
  },

  async removeWorkspace(workspaceId) {
    const workspace = store.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return
    const paneCount = workspace.tabs.reduce((n, t) => n + t.panes.length, 0)
    const ok = await confirmDialog({
      title: `Remove “${workspace.name}”?`,
      body: paneCount
        ? `This closes ${paneCount} terminal${paneCount === 1 ? '' : 's'}. The folder on disk is not touched.`
        : 'The folder on disk is not touched.',
      confirmLabel: 'Remove',
      danger: true,
    })
    if (!ok) return

    // A workspace sitting in a worktree leaves one behind when it goes: the
    // checkout stays on disk and stays registered with the repository, which is
    // how `git worktree list` fills up with entries for folders nobody
    // remembers making. Asked rather than assumed — the branch may be the point
    // and the workspace merely how it was reached.
    const worktree = await backend().worktrees.at(workspace.cwd)
    if (worktree) {
      const alsoRemove = await confirmDialog({
        title: `Also remove the worktree?`,
        body:
          `${workspace.cwd} is a git worktree${worktree.branch ? ` on ${worktree.branch}` : ''}. ` +
          'Removing it deletes the folder and unregisters it; the branch itself stays. ' +
          'Keeping it leaves the folder exactly as it is.',
        confirmLabel: 'Remove the worktree too',
        danger: true,
      })
      if (alsoRemove) {
        const res = await backend().worktrees.remove(workspace.cwd, worktree.path, false)
        // Refused because the checkout is dirty. That refusal is the feature —
        // it is the only thing standing between "close a tab" and "lose an
        // afternoon" — so it is reported and the folder is left alone.
        if (!res.ok) showToast('Worktree kept', res.error ?? 'git would not remove it')
        else showToast('Worktree removed', worktree.path)
      }
    }

    disposeDockedTree(workspaceId)
    terminals.closeMany(store.removeWorkspace(workspaceId))
    void syncMountedTab()
  },

  selectTab(workspaceId, tabId) {
    // A tab in another window is selected there.
    const tab = store.tab(tabId)
    if (tab && !store.ownsTab(tab)) {
      const window = store.windowOfTab(tab)
      if (window) void backend().windows?.focus(window.id, { tabId })
      return
    }
    store.setActiveTab(workspaceId, tabId)
    void syncMountedTab()
  },

  moveTabToNewWindow(tabId, at) {
    void backend().windows?.open({ kind: 'workspace', tabIds: [tabId], at })
  },

  moveTabToWindow(tabId, windowId) {
    void backend().windows?.moveTabs([tabId], windowId)
  },

  moveWorkspaceToNewWindow(workspaceId) {
    void backend().windows?.open({ kind: 'workspace', workspaceId, wholeWorkspace: true })
  },

  moveWorkspaceToWindow(workspaceId, windowId) {
    void backend().windows?.moveWorkspace(workspaceId, windowId)
  },

  newTabInWindow(workspaceId, windowId) {
    // Started here, then sent: main is what knows how to put a tab in another
    // window and have that window show it.
    const tab = store.addTab(workspaceId)
    if (!tab) return
    store.flushNow()
    void backend().windows?.moveTabs([tab.id], windowId)
  },

  newWindow(workspaceId) {
    void backend().windows?.open({ kind: 'workspace', workspaceId })
  },

  openOverview() {
    void backend().windows?.open({ kind: 'overview' })
  },

  movePaneToNewWindow(paneId) {
    const tab = store.tabOfPane(paneId)
    if (!tab) return
    // A pane alone in its tab goes with its tab; one of several is lifted
    // into a tab of its own first, which is the tab that then moves.
    const tabId = tab.panes.length > 1 ? store.liftPaneToTab(paneId) : tab.id
    if (tabId) actions.moveTabToNewWindow(tabId)
  },

  newTab(workspaceId, cwd) {
    store.addTab(workspaceId, cwd)
    void syncMountedTab()
  },

  newFileTab(workspaceId, cwd) {
    const workspace = store.workspaces.find((w) => w.id === workspaceId)
    store.addTab(workspaceId, cwd || store.activePane?.cwd || workspace?.cwd, 'files')
    void syncMountedTab()
  },

  saveWorkspace(workspaceId) {
    const workspace = store.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return
    void writeWorkspaceFile(
      store.exportWorkspace(workspaceId),
      `Save "${workspace.name}"`,
      fileNameFor(workspace.name)
    )
  },

  saveAllWorkspaces() {
    void writeWorkspaceFile(store.exportAll(), 'Save all workspaces', 'workspaces.iaws.json')
  },

  loadWorkspaces() {
    void readWorkspaceFile()
  },

  reopenPaneAs(paneId, shell, target) {
    const workspace = store.workspaceOfPane(paneId)
    if (!workspace) return
    // The store records the choice and moves the folder if the world changed;
    // the manager is what actually ends the shell and starts the new one.
    store.setPaneShell(paneId, shell, target)
    void terminals.restartPane(workspace.id, paneId)
  },

  async reopenPaneAsSshHost(paneId) {
    // Anything `ssh` would take on its own command line: an alias from the
    // config, a bare hostname, or `user@host`. Not validated here, because the
    // list of things ssh accepts is ssh's to know — a wrong one fails visibly
    // in the pane, which is where the error belongs.
    const host = await promptDialog({
      title: 'Open an SSH pane',
      body: 'Host to connect to — an alias from ~/.ssh/config, a hostname, or user@host.',
      placeholder: 'user@example.com',
    })
    if (!host) return
    this.reopenPaneAs(paneId, 'ssh', { sshHost: host })
  },

  openBrowser(workspaceId, url) {
    // Deliberately not deduplicated the way the ports and search panes are.
    // Those answer one question about the whole app, so a second one is a
    // duplicate; two browser panes on two different pages is the normal way to
    // use a browser.
    if (!backend().capabilities.browser) return
    // `addTabWith` when there is an address, because the pane has to know it
    // *before* it is mounted — see the note on that method. Setting the url on
    // the line after `addTab` is one moment too late: the pane has already
    // opened on the home page, and the page you asked for arrives as a second
    // navigation you can see happen.
    if (url) store.addTabWith(workspaceId, 'browser', { url })
    else store.addTab(workspaceId, undefined, 'browser')
    void syncMountedTab()
  },

  openTokens(workspaceId) {
    // One per workspace, because that is what it is about — unlike the process
    // list, which is one for the whole app. Reopening jumps to the existing tab
    // rather than stacking a second copy of the same table.
    const existing = findPane((p) => p.kind === 'tokens', workspaceId)
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTab(workspaceId, undefined, 'tokens')
    void syncMountedTab()
  },

  openCanvas(workspaceId, file) {
    // One pane per *file*, not per workspace. Two panes on one canvas would
    // each save over the other — the same trap the editor avoids — but two
    // panes on two canvases is just a project with two canvases in it, which is
    // the point of them having names.
    //
    // A pane saved before canvases had names is the project's own
    // `notes.canvas`, so asking for that by name finds it. Asking for nothing
    // is asking for a *new* untitled canvas, which no open pane can be — see
    // `sameCanvas`, which draws all three lines.
    const wanted = file ?? ''
    const existing = findPane(
      (p) => p.kind === 'canvas' && sameCanvas(p, wanted, workspaceId),
      workspaceId
    )
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTabWith(workspaceId, 'canvas', { file: wanted })
    void syncMountedTab()
  },

  openDay(workspaceId) {
    // One for the whole app: it is about a day rather than about a project, so
    // a second copy would be the same afternoon twice.
    const existing = findPane((p) => p.kind === 'day')
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTab(workspaceId, undefined, 'day')
    void syncMountedTab()
  },

  openFocus(workspaceId) {
    // One per workspace: everything in it is about this project's own time and
    // this project's own notes file.
    const existing = findPane((p) => p.kind === 'focus', workspaceId)
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTab(workspaceId, undefined, 'focus')
    void syncMountedTab()
  },

  addImageNotes(paneId) {
    const tab = store.activeTab
    const target =
      paneId ??
      tab?.panes.find((p) => p.id === tab.activePaneId && isTerminalPane(p))?.id ??
      tab?.panes.find(isTerminalPane)?.id
    if (!target) {
      showToast('No terminal to mark up for', 'The result is typed into a shell, so it needs one.')
      return
    }
    void terminals.addNotesToClipboardImage(target)
  },

  openPrompts(workspaceId) {
    // One for the whole app: it searches every project, so a second copy would
    // be the same search twice. The "this project" filter inside it is what
    // makes it about a folder, and that is a tick box rather than a tab.
    const existing = findPane((p) => p.kind === 'prompts')
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTab(workspaceId, undefined, 'prompts')
    void syncMountedTab()
  },

  openSpace(workspaceId) {
    // One per workspace: it is about this project's folder.
    const existing = findPane((p) => p.kind === 'space', workspaceId)
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTab(workspaceId, undefined, 'space')
    void syncMountedTab()
  },

  openRunbook(workspaceId) {
    // One per workspace, because that is what it is about — the commands run in
    // *this* project's folder. Reopening jumps to the existing tab.
    const existing = findPane((p) => p.kind === 'runbook', workspaceId)
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTab(workspaceId, undefined, 'runbook')
    void syncMountedTab()
  },

  openPorts(workspaceId) {
    // One is enough — it lists every pane in the app, like the inbox.
    const existing = findPane((p) => p.kind === 'ports')
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTab(workspaceId, undefined, 'ports')
    void syncMountedTab()
  },

  /**
   * The system panel, which is a dock rather than a tab.
   *
   * It takes a workspace id it does not use, because every opener in this list
   * does and the callers pass one. Nothing about the machine or your account
   * differs between two workspaces, so there is nothing for it to mean — which
   * is precisely why this stopped being a tab.
   */
  openMonitor() {
    toggleMonitorDock()
  },

  openSearch(workspaceId, cwd) {
    // A folder given explicitly opens a *new* pane rather than reusing one: the
    // caller is asking to search somewhere specific, and quietly jumping to a
    // pane pointed at the workspace instead would look like the request was
    // ignored.
    if (!cwd) {
      const existing = findPane((p) => p.kind === 'search', workspaceId)
      if (existing) {
        actions.jumpToPane(existing.workspaceId, existing.paneId)
        return
      }
    }
    store.addTab(workspaceId, cwd, 'search')
    void syncMountedTab()
  },

  openImages(workspaceId) {
    const existing = findPane((p) => p.kind === 'images', workspaceId)
    if (existing) {
      actions.jumpToPane(existing.workspaceId, existing.paneId)
      return
    }
    store.addTab(workspaceId, undefined, 'images')
    void syncMountedTab()
  },

  openDiff(workspaceId) {
    openGit(workspaceId, 'diff')
  },

  openHistory(workspaceId) {
    openGit(workspaceId, 'history')
  },

  /**
   * Compares two files, asking for whichever it was not given.
   *
   * Unlike the other openers this never reuses an existing pane: the Git pane
   * is one question about one workspace, but a compare is about a specific pair,
   * and folding a second comparison into the first would throw away the one you
   * were looking at. Each pair gets its own tab.
   */
  openCompare(workspaceId, left, right) {
    // Empty is a working state: the pane shows two drop targets and waits.
    // Paths only arrive here when something already knows them, which is what a
    // future "Compare with…" on a file would pass — and, like the editor above,
    // they have to be on the pane before it is built to be of any use to it.
    store.addTabWith(
      workspaceId,
      'compare',
      left || right ? { compareLeft: left ?? '', compareRight: right ?? '' } : {}
    )
    void syncMountedTab()
  },

  openEditor(workspaceId, file) {
    // The same file twice is two views of one thing that can disagree about
    // what is in it, so an already-open file wins over a new tab. Two *empty*
    // editor tabs are fine — they are about to be different files.
    if (file) {
      const open = findPane((p) => p.kind === 'editor' && p.file === file, workspaceId)
      if (open) {
        actions.jumpToPane(open.workspaceId, open.paneId)
        return
      }
    }
    // The file is on the pane from birth. Set a line later it would be set into
    // an editor that had already been built and had already resolved its own
    // path.
    //
    // With no file, the empty string is recorded *explicitly*, and the
    // difference from leaving the field absent is the whole point: absent means
    // "a pane saved before this editor could open anything but the project
    // note", and still resolves to NOTES.md so those tabs come back as they
    // were. Empty means "new, untitled, nowhere to write until you say where".
    // A new tab landing on NOTES.md was this distinction not being drawn.
    store.addTabWith(workspaceId, 'editor', { file: file ?? '' })
    void syncMountedTab()
  },

  openReader(path, workspaceId = store.activeWorkspace?.id) {
    if (!workspaceId) return
    if (isPagePath(path) && backend().capabilities.browser) {
      void openPage(path, workspaceId, agentAsked)
      return
    }
    actions.openSource(path, workspaceId)
  },

  openSource(path, workspaceId = store.activeWorkspace?.id) {
    if (!workspaceId) return
    // A tab of its own, like the canvas and the editor, and never a split of
    // whatever you happened to be in. A document is read whole — pages, a
    // viewer's own toolbar, a video's picture — and half a pane is the wrong
    // shape for all of it. Splitting also spent the space of the thing you
    // opened it *from*, which is usually the file tree you are still walking.
    //
    // A second document never takes the place of the first: each gets a tab,
    // and the tab strip is where you go back. The same picture again is not a
    // second document, though. An agent shows the same render each time it
    // makes it, so the tab it has is shown, with the file read again.
    if (isImagePath(path)) {
      const platform = backend().capabilities.platform
      // An agent writes `C:/a/b.png` as often as it writes `C:\a\b.png`.
      const plain = (p: string): string => (isWindows(platform) ? p.replace(/\\/g, '/') : p)
      const open = findPane(
        (p) =>
          p.kind === 'reader' &&
          !!p.file &&
          samePath(platform, plain(p.file), plain(path)) &&
          // One in another window cannot be told from here to read it again.
          store.ownsTab(store.tabOfPane(p.id)!),
        workspaceId
      )
      if (open) {
        actions.jumpToPane(open.workspaceId, open.paneId)
        window.dispatchEvent(new CustomEvent('reader-reload', { detail: { paneId: open.paneId } }))
        return
      }
    }
    // The file is on the pane from birth for the reason `addTabWith` exists —
    // set it a line later and the reader has already decided what it is
    // showing.
    store.addTabWith(workspaceId, 'reader', { file: path })
    void syncMountedTab()
  },

  openInbox() {
    toggleInbox()
  },

  async closeTab(workspaceId, tabId) {
    const tab = store.tab(tabId)
    if (!tab) return
    if (store.settings.confirmCloseRunning && (await terminals.tabIsBusy(tab))) {
      const ok = await confirmDialog({
        title: 'Close this terminal?',
        body: `“${tabLabel(tab)}” is still running a command. Closing ends it.`,
        confirmLabel: 'Close anyway',
        danger: true,
      })
      if (!ok) return
    }
    terminals.closeMany(store.removeTab(workspaceId, tabId))
    void syncMountedTab()
  },

  closeOtherTabs(workspaceId, keepId) {
    const workspace = store.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return
    // The others in this window. Tabs on another screen are not "other tabs"
    // of the one you right-clicked; they are somebody else's.
    for (const tab of store.tabsHere(workspace)) {
      if (tab.id === keepId) continue
      terminals.closeMany(store.removeTab(workspaceId, tab.id))
    }
    store.setActiveTab(workspaceId, keepId)
    void syncMountedTab()
  },

  splitPane(direction) {
    const tab = store.activeTab
    if (!tab) return
    if (!store.splitPane(tab.id, direction)) return
    // The layout changed, so the tab must be rebuilt rather than just refocused.
    void remount()
  },

  toggleFileTree() {
    store.setTree(!store.treeVisible)
  },

  splitWithFileTree() {
    const tab = store.activeTab
    const workspace = store.activeWorkspace
    if (!tab || !workspace) return

    const existing = store.filesPaneOf(tab)
    if (existing) {
      store.closePane(existing.id)
      terminals.close(existing.id)
      void remount()
      return
    }

    // Opens beside the active pane, rooted at whatever that pane is showing.
    const from = tab.panes.find((p) => p.id === tab.activePaneId)
    const pane = store.splitPane(tab.id, 'row', 'files', from?.cwd || workspace.cwd)
    if (pane) void remount()
  },

  async closePane(paneId) {
    if (store.settings.confirmCloseRunning && (await terminals.isBusy(paneId))) {
      const pane = store.pane(paneId)
      const ok = await confirmDialog({
        title: 'Close this pane?',
        body: `“${pane ? paneLabel(pane) : 'This pane'}” is still running a command. Closing ends it.`,
        confirmLabel: 'Close anyway',
        danger: true,
      })
      if (!ok) return
    }
    const { tabClosed } = store.closePane(paneId)
    terminals.close(paneId)
    if (!tabClosed) await remount()
    else void syncMountedTab()
  },

  openSettings() {
    void openSettings()
  },

  openInExplorer(target) {
    if (target) void backend().openInExplorer(target)
  },

  jumpToPane(workspaceId, paneId) {
    const tab = store.tabOfPane(paneId)
    // In another window: that window comes forward and goes to it.
    if (tab && !store.ownsTab(tab)) {
      const window = store.windowOfTab(tab)
      if (window) void backend().windows?.focus(window.id, { paneId })
      return
    }
    // An agent in a workspace that is not on screen asked for this: ready there,
    // and what you are looking at stays.
    const behind = agentAsked && store.activeWorkspace?.id !== workspaceId
    if (!behind) store.setActiveWorkspace(workspaceId)
    if (tab) {
      store.setActiveTab(workspaceId, tab.id)
      store.setActivePane(tab.id, paneId)
    }
    if (behind) return
    store.clearAttention(paneId)
    store.markPaneNotificationsRead(paneId)
    void syncMountedTab()
  },
}

/** Forces the active tab to re-mount, e.g. after the pane tree changed. */
/**
 * A default file name from a workspace name.
 *
 * The name is the user's and can contain anything; this ends up as a path, so
 * everything Windows refuses in one is folded to a dash rather than trusted.
 */
function fileNameFor(name: string): string {
  const safe = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\s+/g, ' ').trim()
  return `${safe || 'workspace'}.iaws.json`
}

/**
 * Asks where to put a workspace document, and writes it.
 *
 * Two dots in the extension, `.iaws.json`: it is JSON and every editor should
 * treat it as such, while still saying at a glance what kind of JSON it is.
 */
async function writeWorkspaceFile(
  doc: WorkspaceFile | null,
  title: string,
  defaultName: string
): Promise<void> {
  if (!doc) {
    showToast('Nothing to save', 'There are no workspaces open.')
    return
  }
  const path = await backend().pickSaveFile({ title, defaultName })
  if (!path) return

  try {
    await backend().files.writeText(path, JSON.stringify(doc, null, 2) + '\n')
    const count = doc.workspaces.length
    showToast(
      'Saved',
      `${count} workspace${count === 1 ? '' : 's'} written to ${path.split(/[\\/]/).pop()}`
    )
  } catch (err) {
    showToast('Could not save', err instanceof Error ? err.message : String(err))
  }
}

/** Asks for a workspace file and adds what it holds. */
async function readWorkspaceFile(): Promise<void> {
  const path = await backend().pickOpenFile({ title: 'Load workspaces' })
  if (!path) return

  let raw: unknown
  try {
    raw = JSON.parse(await backend().readText(path))
  } catch (err) {
    showToast('Could not read that file', err instanceof Error ? err.message : String(err))
    return
  }

  const result = store.importWorkspaceFile(raw)
  if ('error' in result) {
    showToast('Could not load that file', result.error)
    return
  }

  // Anything the file needed adjusting for is said out loud — a workspace that
  // quietly arrived under a different name is worse than being told.
  showToast(
    `Loaded ${result.added} workspace${result.added === 1 ? '' : 's'}`,
    result.notes.length ? result.notes.join(' ') : path.split(/[\\/]/).pop() || ''
  )
  void syncMountedTab()
}

async function remount(): Promise<void> {
  const workspace = store.activeWorkspace
  const tab = store.activeTab
  if (!workspace || !tab) return
  mounting = true
  try {
    await terminals.showTab(workspace.id, tab)
  } finally {
    mounting = false
  }
  // A remount is a mount too: anything that asked for one while this was in
  // flight is owed the same catch-up.
  while (mountWanted) {
    mountWanted = false
    await syncMountedTab()
  }
}

// ----------------------------------------------------------------- docked tree

function syncDockedTree(): void {
  const panel = document.getElementById('tree-panel') as HTMLElement
  const resizer = document.getElementById('tree-resizer') as HTMLElement
  const workspace = store.activeWorkspace
  // Linked, the tree is docked beside the list: a pane window with its list
  // hidden is panes and nothing else.
  const visible = store.treeVisible && Boolean(workspace) && (!store.linked || store.listShown)

  panel.hidden = !visible
  resizer.hidden = !visible
  panel.style.width = `${store.treeWidth}px`
  if (!visible || !workspace) return

  const workspaceId = workspace.id
  let tree = dockedTrees.get(workspaceId)

  if (!tree) {
    appliedRoots.set(workspaceId, workspace.cwd)
    tree = new FilesPane(`dock:${workspaceId}`, workspace.treeCwd || workspace.cwd, {
      // From a docked tree a new terminal belongs in its own tab, not squeezed
      // into whatever split happens to be open.
      //
      // Linked, the tree is in the list window and the panes are on the other
      // monitors, so whatever it opens goes to them. See `openForWorkspace`.
      openTerminalAt: (cwd) => openForWorkspace(workspaceId, () => actions.newTab(workspaceId, cwd)),
      sendToActiveTerminal: (text) => {
        const current = store.workspaces.find((w) => w.id === workspaceId)
        const away = current ? store.paneWindowFor(current) : null
        const tab = away && current ? store.tabShownIn(away, current) : store.activeTab
        const target =
          tab?.panes.find((p) => p.id === tab.activePaneId && isTerminalPane(p)) ??
          tab?.panes.find(isTerminalPane)
        void typeIntoPane(target?.id, text)
      },
      // Browsing is just browsing: the tree remembers where it is, and the
      // workspace root stays where it was put. Moving the root is a deliberate
      // act — "Change folder…" on the workspace — not a side effect of
      // double-clicking into a subfolder to read something.
      onNavigate: (_paneId, cwd) => {
        store.setTreeCwd(workspaceId, cwd)
        store.setTreeFolder(workspaceId, cwd)
      },
      onSelect: (_paneId, path, isDir) => store.setTreeSelection(workspaceId, path, isDir),
      // Renaming the folder the tree is standing in is a move, not a change of
      // root, so the workspace follows it rather than being left pointing at a
      // path that no longer exists.
      onRootRenamed: (from, to) => {
        const current = store.workspaces.find((w) => w.id === workspaceId)
        if (!current || current.cwd !== from) return
        appliedRoots.set(workspaceId, to)
        store.setWorkspaceCwd(workspaceId, to)
        void refreshBranch(workspaceId, to)
      },
      // A root that has just been deleted is not a root the workspace can keep:
      // every terminal opened from it would fail to start.
      onRootDeleted: (path, parent) => {
        const current = store.workspaces.find((w) => w.id === workspaceId)
        if (!current || !isAtOrInside(current.cwd, path)) return
        appliedRoots.set(workspaceId, parent)
        store.setWorkspaceCwd(workspaceId, parent)
        void refreshBranch(workspaceId, parent)
      },
      // The other way to move the root, for the folder already in front of you.
      // `appliedRoots` is deliberately left alone: the next render sees the
      // root has moved and walks the tree to it, exactly as "Change folder…"
      // does.
      setWorkspaceRoot: (folder) => {
        store.setWorkspaceCwd(workspaceId, folder)
        void refreshBranch(workspaceId, folder)
        showToast('Workspace folder changed', folder)
      },
      workspaceRoot: () => store.workspaces.find((w) => w.id === workspaceId)?.cwd ?? '',
      openReader: (path) => openForWorkspace(workspaceId, () => actions.openReader(path, workspaceId)),
      openSource: (path) => openForWorkspace(workspaceId, () => actions.openSource(path, workspaceId)),
      openEditorTab: (path) => openForWorkspace(workspaceId, () => actions.openEditor(workspaceId, path)),
      openCanvasTab: (path) => openForWorkspace(workspaceId, () => actions.openCanvas(workspaceId, path)),
      openInEditor: (path) => openInEditor(path),
    })
    // The docked tree is built here rather than by `ensureAux`, so it does not
    // get the zoom that every tab pane gets for free. Given one explicitly, or
    // it would be the single surface in the app where Ctrl+scroll did nothing.
    attachZoomWheel(tree.element, new DomZoom(tree.element))
    dockedTrees.set(workspaceId, tree)
  }

  // A moved root takes the tree back to it — "Change folder…", or switching the
  // workspace to WSL. Compared against the root we last applied rather than
  // against where the tree happens to be, so browsing away from the root is not
  // undone on the next render.
  if (appliedRoots.get(workspaceId) !== workspace.cwd) {
    appliedRoots.set(workspaceId, workspace.cwd)
    tree.navigate(workspace.cwd)
  }

  // Swap which tree is on screen; the others stay built, holding their state.
  if (panel.firstElementChild !== tree.element) panel.replaceChildren(tree.element)
}

/** True when `path` is `folder` itself or something beneath it. */
function isAtOrInside(path: string, folder: string): boolean {
  const at = path.toLowerCase().replace(/\\+$/, '')
  const of = folder.toLowerCase().replace(/\\+$/, '')
  return at === of || at.startsWith(`${of}\\`)
}

/** A workspace's tree goes when the workspace does. */
function disposeDockedTree(workspaceId: string): void {
  dockedTrees.get(workspaceId)?.dispose()
  dockedTrees.delete(workspaceId)
  appliedRoots.delete(workspaceId)
}

function wireDockedTree(): void {
  const panel = document.getElementById('tree-panel') as HTMLElement
  const resizer = document.getElementById('tree-resizer') as HTMLElement

  resizer.addEventListener('mousedown', (down) => {
    down.preventDefault()
    resizer.classList.add('dragging')
    const startX = down.clientX
    const startWidth = panel.offsetWidth

    const onMove = (move: MouseEvent) => {
      panel.style.width = `${Math.max(160, Math.min(560, startWidth + move.clientX - startX))}px`
    }
    const onUp = () => {
      resizer.classList.remove('dragging')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      store.setTree(true, panel.offsetWidth)
      terminals.fitAll()
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  })
}

// ---------------------------------------------------------------------- alerts

/**
 * What each cross-pane request would do, in words. The method names are the
 * CLI's; these are what is actually at stake.
 */
const CROSS_PANE_ACTIONS: Record<string, string> = {
  'read-screen': 'read what is on the screen of',
  send: 'type into',
  'send-key': 'press keys in',
  'answer-agent': 'answer the agent waiting in',
}

/**
 * One pane asking to act on another. See `approveCrossPane` in `main.ts`.
 *
 * In the window rather than a system dialog, so it names the panes the way the
 * sidebar does and does not take over the whole screen — you can still look at
 * both panes before answering.
 */
async function askCrossPane(request: CrossPaneRequest): Promise<void> {
  if (request.method === 'screen') {
    const answer = await choiceDialog<CrossPaneDecision>({
      title: 'Let an agent use this computer?',
      body:
        `“${request.from}” wants to see your screen and use the mouse and keyboard in your other programs. ` +
        'It sees whatever is on screen while it works, so put away anything private.\n\n' +
        'It waits while you use the mouse or keyboard, it cannot click in ia_workspaces, and a panel at the top of the screen has a Stop button.',
      choices: [
        { value: 'deny', label: 'Deny', escape: true },
        { value: 'once', label: 'Allow for 10 minutes', primary: true },
        { value: 'always', label: 'Allow until the app closes' },
      ],
    })
    await backend().answerControlApproval(request.id, answer)
    return
  }
  const action = CROSS_PANE_ACTIONS[request.method] ?? 'act on'
  const decision = await choiceDialog<CrossPaneDecision>({
    title: 'Allow one pane to act on another?',
    body:
      `“${request.from}” wants to ${action} “${request.to}”.\n\n` +
      'Something running in that pane asked, through the iaw command. If you did not expect it, deny it.',
    choices: [
      { value: 'deny', label: 'Deny', escape: true },
      { value: 'once', label: 'Allow once' },
      { value: 'always', label: 'Always allow this pane', primary: true },
    ],
  })
  await backend().answerControlApproval(request.id, decision)
}

function wireAlerts(): void {
  backend().on.alert(handleAlert)
  watchAttention()
  backend().on.controlApproval((request) => void askCrossPane(request))

  backend().on.paneStatus(({ paneId, activity, agent, command, jobs, pills }) => {
    if (activity) store.setPaneActivity(paneId, activity)
    if (agent) store.setPaneAgent(paneId, agent)
    if (command !== undefined) store.setPaneCommand(paneId, command)
    if (jobs) store.setPaneJobs(paneId, jobs)
    if (pills) store.setPanePills(paneId, pills)
  })
  // Statuses are sent as they change, so a window opened after an agent
  // started — any window but the first — has to ask what it missed.
  void backend()
    .windows?.statuses()
    .then((all) => {
      for (const { paneId, activity, agent, command, jobs, pills } of all) {
        if (activity) store.setPaneActivity(paneId, activity)
        if (agent) store.setPaneAgent(paneId, agent)
        if (command !== undefined) store.setPaneCommand(paneId, command)
        if (jobs) store.setPaneJobs(paneId, jobs)
        if (pills) store.setPanePills(paneId, pills)
      }
    })

  // Explorer's "Open in ia_workspaces" on a folder. An existing workspace for
  // that folder is reused — opening the same project twice should not leave you
  // with two of it.
  backend().on.openFolder((folder) => {
    const existing = store.workspaces.find((w) => w.cwd.toLowerCase() === folder.toLowerCase())
    if (existing) {
      actions.selectWorkspace(existing.id)
      return
    }
    const name = folder.split(/[\\/]/).filter(Boolean).pop() || folder
    const workspace = store.addWorkspace(name, folder)
    openFirstTabs(workspace.id)
    void refreshBranch(workspace.id, folder)
  })

  backend().on.focusTerminal(({ workspaceId, paneId }) => {
    actions.jumpToPane(workspaceId, paneId)
  })

  backend().on.openView((req) => openView(req))

  backend().on.windowFocus((focused) => {
    if (!focused) return
    // Coming back to the window settles the pane you land on, matching the
    // "auto-dismiss what you're actually looking at" rule. `settleAttended`
    // owns that rule; this is one of the four moments it can newly become true.
    const paneId = store.activeTab?.activePaneId
    if (paneId) {
      store.settleAttended()
      store.markPaneNotificationsRead(paneId)
    }
    updateBadge()
    terminals.focusActive()
  })
}

/**
 * Shows whatever `iaw open` asked for.
 *
 * The point of this, and the reason it is worth a verb of its own: an agent
 * that has just produced a chart, a screenshot or a rendered page can only
 * print you the path to it. Every pane kind this app has was already reachable
 * from a menu and from the palette, and reachable from nothing the agent could
 * call — so the one participant that most often has something to show had no
 * way to show it.
 *
 * **It opens beside the work that asked**, not wherever the focus happens to
 * be: the request carries the pane it came from, so a background agent cannot
 * throw a window in front of what you are reading in another workspace. It
 * never closes or replaces anything, and what it opens is an ordinary pane you
 * close like any other.
 */
function openView(req: OpenViewRequest): void {
  agentAsked = true
  try {
    showView(req)
  } finally {
    agentAsked = false
  }
}

/**
 * An HTML file, as a page in a browser pane. One already open there is shown
 * and loaded again, since an agent opens the same page each time it changes it.
 */
async function openPage(path: string, workspaceId: string, byAgent: boolean): Promise<void> {
  const url = await backend().pageAddress(path).catch(() => null)
  // Not a file on this computer: the reader says what is wrong with it.
  if (!url) return actions.openSource(path, workspaceId)
  const open = findPane((p) => p.kind === 'browser' && samePage(p.url, url) && store.ownsTab(store.tabOfPane(p.id)!), workspaceId)
  if (!open) return actions.openBrowser(workspaceId, url)
  // The answer to the agent's request is long over by now; the jump still has
  // to know it was one.
  agentAsked = byAgent
  try {
    actions.jumpToPane(open.workspaceId, open.paneId)
  } finally {
    agentAsked = false
  }
  reloadBrowserPane(open.paneId)
}

/** While `iaw open` is being answered: a jump must not change the workspace on screen. */
let agentAsked = false

function showView(req: OpenViewRequest): void {
  // The asking pane's workspace. The active one only for a caller that is not
  // in a pane at all — a script run from an outside shell — and never for a
  // pane that has gone, whose files are nothing to do with what is on screen.
  const workspaceId = (req.paneId ? store.workspaceOfPane(req.paneId) : store.activeWorkspace)?.id
  if (!workspaceId) return

  if (req.openPane) {
    const kind = OPENABLE_PANES[req.openPane]
    if (!kind) return
    // Through the same actions the menus call, so a pane opened this way is
    // deduplicated, focused and laid out exactly as one opened by hand. A verb
    // that took its own path would be a second set of rules to keep in step.
    switch (kind) {
      case 'diff': return actions.openDiff(workspaceId)
      case 'history': return actions.openHistory(workspaceId)
      case 'search': return actions.openSearch(workspaceId)
      case 'images': return actions.openImages(workspaceId)
      case 'ports': return actions.openPorts(workspaceId)
      case 'tokens': return actions.openTokens(workspaceId)
      case 'prompts': return actions.openPrompts(workspaceId)
      case 'space': return actions.openSpace(workspaceId)
      case 'runbook': return actions.openRunbook(workspaceId)
      case 'focus': return actions.openFocus(workspaceId)
      case 'day': return actions.openDay(workspaceId)
      case 'canvas': return actions.openCanvas(workspaceId)
      case 'files': return actions.newFileTab(workspaceId)
      default: return
    }
  }

  if (!req.target) return
  if (req.url) {
    actions.openBrowser(workspaceId, req.target)
    return
  }
  // A relative path is relative to the pane that asked, which is the folder the
  // agent is working in and the only one it could have meant.
  const cwd = store.pane(req.paneId)?.cwd ?? store.activeWorkspace?.cwd ?? ''
  const platform = backend().capabilities.platform
  const full = isAbsolutePath(platform, req.target)
    ? req.target
    : joinPath(platform, cwd, req.target)
  if (req.edit) actions.openEditor(workspaceId, full)
  else actions.openReader(full, workspaceId)
}

function handleAlert(alert: TerminalAlert): void {
  const n = store.settings.notifications
  if (!n.enabled) return

  const allowed: Record<TerminalAlert['trigger'], boolean> = {
    bell: n.onBell,
    'command-finished': n.onCommandFinished,
    idle: n.onIdle,
    exit: n.onExit,
    osc: true, // an explicit request from the program itself
    cli: true, // an explicit request from `iaw notify`
    // An agent that said it is waiting on a human. This is the one alert with
    // no self-resolving path, so it is not filterable.
    blocked: true,
  }
  if (!allowed[alert.trigger]) return

  // Don't interrupt for the pane you are already watching — except when an
  // agent is blocked, which stays until answered whether you are looking or not.
  if (n.onlyWhenUnattended && alert.trigger !== 'blocked' && store.isAttended(alert.paneId)) {
    // Only the window showing the pane can tell, and the others heard the same
    // alert and will flag it. Said after they have, so it settles them.
    backend().windows?.seen({ panes: [alert.paneId], workspaces: [] })
    return
  }

  const workspace = store.workspaces.find((w) => w.id === alert.workspaceId)
  const pane = store.pane(alert.paneId)
  const record: NotificationRecord = {
    ...alert,
    id: crypto.randomUUID(),
    at: Date.now(),
    read: false,
    where: [workspace?.name, pane ? paneLabel(pane) : null].filter(Boolean).join(' · '),
  }

  store.markAttention(alert.paneId)
  store.recordNotification(record)
  updateBadge()

  // Every window records it — each sidebar shows every workspace — but only
  // the window the pane is in says so out loud. Three windows chiming and
  // three toasts for one bell is not three times as informative.
  const tab = store.tabOfPane(alert.paneId)
  if (tab ? !store.ownsTab(tab) : store.windowId !== 'main') return

  if (n.sound) playSound(n.soundName, n.volume)

  // Which workspace it came from, in the line you actually read.
  //
  // Every blocked agent raises the same four words, so three projects running
  // at once produce three identical notifications and the only thing that
  // tells them apart — which project is asking — was in the panel, which you
  // have to open the app to see. Answering that from the toast is the whole
  // point of a toast.
  //
  // The workspace and not `where`: several alerts already name the pane in
  // their body, and the pane is where the click lands anyway.
  const heading = workspace?.name ? `${alert.title} · ${workspace.name}` : alert.title

  // A desktop toast for a window you're already looking at is just noise —
  // use the in-app toast when we have focus, the OS one when we don't.
  if (document.hasFocus()) {
    showToast(heading, alert.body, {
      kind:
        alert.trigger === 'bell' || alert.trigger === 'idle' || alert.trigger === 'blocked'
          ? 'warn'
          : 'info',
      onClick: () => actions.jumpToPane(alert.workspaceId, alert.paneId),
    })
  } else {
    void backend().notify({
      title: heading,
      body: alert.body,
      paneId: alert.paneId,
      workspaceId: alert.workspaceId,
    })
  }
}

// ------------------------------------------------------------------ git branch

/**
 * Branch is read from `.git/HEAD` rather than by spawning git, so polling all
 * workspaces every few seconds costs almost nothing — *on a local path*.
 *
 * On a `\\wsl.localhost\…` path it costs the entire WSL utility VM. Reading
 * that share is served by the plan9 redirector, which boots the distribution to
 * answer, and the VM then allocates its whole `memory=` up front (3 GB on this
 * machine). A background WSL workspace was therefore re-launching WSL every
 * five seconds for one branch string, which is also why `wsl --shutdown` never
 * appeared to stick. Poll those only while the workspace is the one on screen;
 * the rest keep the branch they were last seen with.
 */
function startBranchPolling(): void {
  const tick = () => {
    if (!store.settings.showGitBranch) return
    const activeId = store.activeWorkspace?.id
    for (const workspace of store.workspaces) {
      if (isWslPath(workspace.cwd) && workspace.id !== activeId) continue
      void refreshBranch(workspace.id, workspace.cwd)
    }
  }
  tick()
  window.setInterval(tick, 5000)
}

async function refreshBranch(workspaceId: string, cwd: string): Promise<void> {
  let branch: string | undefined
  try {
    branch = await backend().gitBranch(cwd)
    store.setWorkspaceBranch(workspaceId, branch)
  } catch {
    /* not a repo, or the folder went away */
  }
  // Main keeps each answer for minutes, so asking on every branch poll costs
  // GitHub nothing. Not on a WSL share: `gh` there would wake the VM too.
  if (!branch || !store.settings.showPullRequest || isWslPath(cwd)) {
    store.setWorkspacePullRequest(workspaceId, null)
    return
  }
  try {
    store.setWorkspacePullRequest(workspaceId, await backend().gitPullRequest(cwd, branch))
  } catch {
    /* `gh` missing or unhappy: no pill */
  }
}

// ---------------------------------------------------------------------- keyboard

function isTypingInField(): boolean {
  const el = document.activeElement
  if (!(el instanceof HTMLElement)) return false
  if (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') {
    // xterm's hidden textarea is where terminal keystrokes land; it must not
    // count as "typing in a field" or none of our shortcuts would work.
    return !el.classList.contains('xterm-helper-textarea')
  }
  return false
}

function wireKeyboard(): void {
  window.addEventListener(
    'keydown',
    (e) => {
      // The palette owns the keyboard while it is up. Its own handler covers
      // Escape, the arrows and Enter; everything else would otherwise act on
      // the app behind it — Ctrl+T opening a tab you cannot see, and so on.
      if (paletteIsOpen()) {
        if (e.key === 'Escape') {
          e.preventDefault()
          hidePalette()
          return
        }
        const ctrlP = isPrimary(e) && e.key.toLowerCase() === 'p'
        if (ctrlP) {
          e.preventDefault()
          hidePalette()
        }
        return
      }

      // Likewise a confirm or prompt: its own listener, registered after this
      // one, handles Enter and Escape, and nothing else may reach the app.
      if (dialogIsOpen()) return

      if (e.key === 'Escape') {
        hideContextMenu()
        if (!(document.getElementById('findbar') as HTMLElement).hidden) {
          closeTerminalFind()
          e.preventDefault()
          return
        }
        if (!(document.getElementById('inbox-panel') as HTMLElement).hidden) {
          closeInbox()
          e.preventDefault()
          return
        }
        if (isPanelOpen()) {
          closePanel()
          e.preventDefault()
          return
        }
        if (isSettingsOpen()) {
          // A search in progress is the innermost thing Escape can undo, so it
          // goes first and the panel stays up.
          if (!clearSettingsSearch()) closeSettings()
          e.preventDefault()
        }
        return
      }

      if (isTypingInField()) return

      const workspace = store.activeWorkspace
      const tab = store.activeTab
      // Every shortcut below is gated on this, so the platform's modifier is
      // chosen once: Command on a Mac, Control everywhere else.
      const ctrl = isPrimary(e) && !e.altKey
      /**
       * The same modifier *with* Alt, for the two shortcuts that want it.
       *
       * Needed because `ctrl` above excludes Alt by definition, which made
       * `ctrl && e.altKey` a condition that could never be true — Ctrl+Alt+H
       * and Ctrl+Alt+V were unreachable from the day they were written. Named
       * rather than inlined so the next Alt shortcut cannot repeat it.
       */
      const ctrlAlt = isPrimary(e) && e.altKey
      const key = e.key.toLowerCase()

      // Splits
      if (ctrl && e.key === '\\') {
        e.preventDefault()
        actions.splitPane(e.shiftKey ? 'column' : 'row')
        return
      }
      // Alt+arrows move between panes — plus Command on a Mac, where bare
      // Option+arrow is the shell's word-jump and not ours to take.
      if (isNavigation(e) && tab && tab.panes.length > 1) {
        const map: Record<string, 'left' | 'right' | 'up' | 'down'> = {
          ArrowLeft: 'left',
          ArrowRight: 'right',
          ArrowUp: 'up',
          ArrowDown: 'down',
        }
        const direction = map[e.key]
        if (direction) {
          e.preventDefault()
          const next = terminals.paneInDirection(tab.activePaneId, direction)
          if (next) store.setActivePane(tab.id, next)
          return
        }
      }

      if (ctrl && e.shiftKey && key === 'n') {
        e.preventDefault()
        actions.addWorkspace()
        return
      }
      // Ctrl+Shift+O — every workspace at a glance, in a window of its own.
      if (ctrl && e.shiftKey && key === 'o' && backend().windows) {
        e.preventDefault()
        actions.openOverview()
        return
      }
      // Ctrl+Alt+N — this tab, in a window of its own. Alt beside the Shift of
      // "new workspace", which it is not.
      if (ctrlAlt && key === 'n' && backend().windows) {
        e.preventDefault()
        if (tab) actions.moveTabToNewWindow(tab.id)
        return
      }
      // A browser pane with the keyboard has tabs of its own: Ctrl+T opens one
      // there, and once it has two, Ctrl+W and Ctrl+Tab are its too. Not
      // prevented, so the key goes on to the pane (see `browserPane.ts`).
      const browserTabs = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-own-tabs]')?.dataset.ownTabs
      if (ctrl && !e.shiftKey && key === 't' && browserTabs) return
      if (ctrl && !e.shiftKey && key === 'w' && browserTabs === 'all') return
      if (ctrl && e.key === 'Tab' && browserTabs === 'all') return
      if (ctrl && !e.shiftKey && key === 't') {
        e.preventDefault()
        if (workspace) actions.newTab(workspace.id)
        return
      }
      if (ctrl && e.shiftKey && key === 'w') {
        e.preventDefault()
        if (tab) void actions.closePane(tab.activePaneId)
        return
      }
      if (ctrl && !e.shiftKey && key === 'w') {
        e.preventDefault()
        // With splits open, Ctrl+W closes the pane; otherwise the whole tab.
        if (tab && tab.panes.length > 1) void actions.closePane(tab.activePaneId)
        else if (workspace?.activeTabId) void actions.closeTab(workspace.id, workspace.activeTabId)
        return
      }
      if (ctrl && (e.key === 'Tab' || e.key === 'PageDown' || e.key === 'PageUp')) {
        e.preventDefault()
        cycleTab(e.key === 'PageUp' || (e.key === 'Tab' && e.shiftKey) ? -1 : 1)
        return
      }
      if (ctrl && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        e.preventDefault()
        const target = workspace ? store.tabsHere(workspace)[Number(e.key) - 1] : undefined
        if (workspace && target) actions.selectTab(workspace.id, target.id)
        return
      }
      if (isNavigation(e) && /^[1-9]$/.test(e.key)) {
        e.preventDefault()
        // The number is the row's, so sorted it follows the sorted list.
        const target = store.settings.workspaceOrder !== 'manual'
          ? store.sidebarRows(true)[Number(e.key) - 1]?.workspace
          : store.workspaces[Number(e.key) - 1]
        if (target) actions.selectWorkspace(target.id)
        return
      }
      if (ctrl && !e.shiftKey && key === 'f') {
        // A pane that brings its own find keeps the key. This listener is on
        // the window in the capture phase, so it fires *before* the pane's own
        // handler — which meant Ctrl+F in an editor opened both bars at once,
        // and the terminal's one searched a terminal that was not on screen.
        //
        // Deliberately no `preventDefault` on this path: the event has to carry
        // on down to the pane, which is the whole point of standing aside.
        if ((document.activeElement as HTMLElement | null)?.closest('[data-own-find]')) return
        e.preventDefault()
        openTerminalFind()
        return
      }
      if (ctrl && !e.shiftKey && key === 'k') {
        e.preventDefault()
        terminals.clearScrollback()
        return
      }
      // Ctrl+P — go anywhere, run anything. Ctrl+Shift+P too, for the muscle
      // memory that expects the "commands only" half of an editor's pair; there
      // is only one list here, so both open it.
      if (ctrl && key === 'p') {
        e.preventDefault()
        togglePalette()
        return
      }
      // Ctrl+Alt+H — everything you have typed before, in the same box. Alt
      // rather than Shift because Ctrl+Shift+H is find-and-replace in every
      // editor the rest of these shortcuts borrow from.
      if (ctrlAlt && key === 'h') {
        e.preventDefault()
        void showHistory()
        return
      }
      // Ctrl+Alt+V — transcripts of panes you have closed. Picking one opens it
      // in the editor; the last entry searches the whole folder. Alt rather
      // than Shift because Ctrl+Shift+V is paste in every Linux terminal, and
      // claiming it would break the reflex of anyone who has one.
      if (ctrlAlt && key === 'v') {
        e.preventDefault()
        void showVault()
        return
      }
      // Ctrl+Shift+E — file tree beside the current panes (editor convention).
      if (ctrl && e.shiftKey && key === 'e') {
        e.preventDefault()
        actions.toggleFileTree()
        return
      }
      // Ctrl+Shift+F — a whole tab that is a file tree.
      if (ctrl && e.shiftKey && key === 'f') {
        e.preventDefault()
        if (workspace) actions.newFileTab(workspace.id)
        return
      }
      // Ctrl+Shift+A — everything waiting on you, wherever it is.
      if (ctrl && e.shiftKey && key === 'a') {
        e.preventDefault()
        actions.openInbox('')
        return
      }
      // Ctrl+Shift+S — find a string under this workspace's folder.
      if (ctrl && e.shiftKey && key === 's') {
        e.preventDefault()
        if (workspace) actions.openSearch(workspace.id)
        return
      }
      // Ctrl+Shift+G — the images in whatever the file tree is showing. G for
      // gallery: Ctrl+Shift+I is the notification panel's neighbour and every
      // browser's devtools, and Ctrl+Shift+M is already taken.
      if (ctrl && e.shiftKey && key === 'g') {
        e.preventDefault()
        if (workspace) actions.openImages(workspace.id)
        return
      }
      // Ctrl+Shift+D — what has changed since the last commit.
      if (ctrl && e.shiftKey && key === 'd') {
        e.preventDefault()
        if (workspace) actions.openDiff(workspace.id)
        return
      }
      // Ctrl+Shift+H — every save in this project, and the lines they sit on.
      //
      // The other H is Ctrl+Alt+H, which is the commands you have typed. Two
      // kinds of history on one letter is a real cost, and it is paid because
      // no other key says "history" and because the two are told apart by the
      // thing they list. The editor's find-and-replace is the other claimant
      // and it takes the unshifted Ctrl+H, as it does in an editor.
      if (ctrl && e.shiftKey && key === 'h') {
        e.preventDefault()
        if (workspace) actions.openHistory(workspace.id)
        return
      }
      // Ctrl+Shift+M — the system panel, on and off. No workspace, because it
      // is docked to the window rather than opened inside a project.
      if (ctrl && e.shiftKey && key === 'm') {
        e.preventDefault()
        toggleMonitorDock()
        return
      }
      // Ctrl+Alt+D — a diff of any two files you pick, next door to the
      // Ctrl+Shift+D that diffs this workspace against its last commit. Alt
      // rather than another letter because the two are the same idea at
      // different scopes, and the pairing is easier to remember than a
      // mnemonic would be.
      if (ctrlAlt && key === 'd') {
        e.preventDefault()
        if (workspace) void actions.openCompare(workspace.id)
        return
      }
      // Ctrl+Shift+R — what every pane has running, and what is holding a port.
      if (ctrl && e.shiftKey && key === 'r') {
        e.preventDefault()
        if (workspace) actions.openPorts(workspace.id)
        return
      }
      // Ctrl+Shift+B — a web page beside the terminal building it.
      if (ctrl && e.shiftKey && key === 'b') {
        e.preventDefault()
        if (workspace) actions.openBrowser(workspace.id)
        return
      }
      if (ctrl && !e.shiftKey && key === 'b') {
        e.preventDefault()
        // A pane window's list is shown or not; only the main window's folds.
        if (store.linked && store.windowKind === 'workspace') store.setListShown(!store.listShown)
        else toggleCollapsed()
        return
      }
      if (ctrl && !e.shiftKey && key === 'i') {
        e.preventDefault()
        togglePanel()
        return
      }
      if (ctrl && e.shiftKey && key === 'u') {
        e.preventDefault()
        if (!jumpToOldestUnread()) showToast('Nothing unread', '')
        return
      }
      if (ctrl && e.key === ',') {
        e.preventDefault()
        void openSettings()
        return
      }
      // Zoom goes to whatever pane is focused. A browser zooms its page, an
      // editor or a tree or a diff scales its layout, and a terminal — which
      // has no per-pane zoom on purpose, since one font size for every shell is
      // the point — falls through to the setting.
      if (ctrl && (e.key === '=' || e.key === '+')) {
        e.preventDefault()
        const zoom = terminals.activeZoom()
        if (zoom) zoom.step('in')
        else terminals.adjustFontSize(1)
        return
      }
      if (ctrl && e.key === '-') {
        e.preventDefault()
        const zoom = terminals.activeZoom()
        if (zoom) zoom.step('out')
        else terminals.adjustFontSize(-1)
        return
      }
      if (ctrl && e.key === '0') {
        e.preventDefault()
        const zoom = terminals.activeZoom()
        if (zoom) {
          zoom.reset()
          return
        }
        store.updateSettings({ fontSize: DEFAULT_SETTINGS.fontSize })
        terminals.applySettings(store.settings)
        return
      }
      if (e.key === 'F2') {
        e.preventDefault()
        // A tab or workspace row the keyboard is on is the thing to rename,
        // whichever one is on screen.
        const row = document.activeElement
        const focusedTab = row instanceof HTMLElement && row.matches('.tab[data-tab-id]') ? row.dataset.tabId : null
        const focusedWorkspace =
          row instanceof HTMLElement && row.matches('.workspace[data-workspace-id]') ? row.dataset.workspaceId : null
        if (focusedTab) {
          startRenameTab(focusedTab)
        } else if (focusedWorkspace) {
          startRename(focusedWorkspace)
        } else if (e.shiftKey) {
          if (workspace) startRename(workspace.id)
        } else if (tab && tab.panes.length > 1) {
          // With a split open, the pane is the thing you meant to rename.
          terminals.beginRenamePane(tab.activePaneId)
        } else if (tab) {
          startRenameTab(tab.id)
        }
      }
    },
    true // capture, so we win before xterm sees the key
  )
}

function cycleTab(direction: 1 | -1): void {
  const workspace = store.activeWorkspace
  const tabs = workspace ? store.tabsHere(workspace) : []
  if (!workspace || tabs.length < 2) return
  const current = tabs.findIndex((t) => t.id === workspace.activeTabId)
  const next = (current + direction + tabs.length) % tabs.length
  actions.selectTab(workspace.id, tabs[next].id)
}

// --------------------------------------------------------------------- statusbar

function wireStatusbar(): void {
  document.getElementById('status-cwd')!.addEventListener('click', () => {
    const target = store.activePane?.cwd ?? store.activeWorkspace?.cwd
    if (target) void backend().openInExplorer(target)
  })
}

// ----------------------------------------------------------------- window chrome

function wireWindowControls(): void {
  const controls = document.getElementById('window-controls') as HTMLElement

  // macOS draws its traffic lights over the top-left of the page, whatever else
  // is going on — they are there with or without the overlay Windows has, and
  // with or without transparency. So the inset is decided by the platform and
  // nothing else, before either branch below.
  if (backend().capabilities.platform === 'macos') {
    document.documentElement.classList.add('mac-caption')
    document.documentElement.style.setProperty(
      '--mac-titlebar-inset',
      `${MAC_TRAFFIC_LIGHTS.inset}px`
    )
  }

  if (backend().window.usesNativeOverlay) {
    // The OS paints its buttons *over* the page rather than in it, so the bar
    // has to be told to stop short of them — see `.native-caption` in
    // styles.css. Without it the notification bell ends up underneath.
    document.documentElement.classList.add('native-caption')
    controls.hidden = true
    return
  }
  controls.hidden = false
  controls.addEventListener('click', (e) => {
    const action = (e.target as HTMLElement).closest('button')?.dataset.win
    if (action === 'minimize') backend().window.minimize()
    else if (action === 'maximize') backend().window.maximizeToggle()
    else if (action === 'close') backend().window.close()
  })
}
