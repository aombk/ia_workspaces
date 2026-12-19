import { Terminal, type IMarker } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { useEmojiWidth } from './emojiWidth'
import { backend } from '../backend'
import { mayRelease } from '../shared/idleShells'
import { hasFilePath, pathsFromDrop, quotePath } from './ui/fileDrag'
import { store, paneLabel, shellFor } from './state'
import { activeTerminalTheme, isTranslucent, terminalBackdrop, xtermTheme } from './themes'
import { isEditing } from './ui/editing'
import { FilesPane, type FilesPaneHooks } from './filesPane'
import { ReaderPane, type ReaderPaneHooks } from './readerPane'
import { EditorPane, type EditorPaneHooks } from './editorPane'
import { GitPane, viewForKind } from './git/gitPane'
import { gitRoot } from './git/common'
import { ComparePane } from './comparePane'
import { SearchPane, type SearchPaneHooks } from './searchPane'
import { PortsPane, type PortsPaneHooks } from './portsPane'
import { CanvasPane } from './canvasPane'
import { DayPane } from './dayPane'
import { FocusPane } from './focusPane'
import { RunbookPane } from './runbookPane'
import { PromptsPane } from './promptsPane'
import { SpacePane, type SpacePaneHooks } from './spacePane'
import { lastTurn, watchTurns } from './ui/turnMonitor'
import { describeTurn } from './ui/turnFacts'
import { openUndo, undoable, watchCopies } from './ui/undoPrompt'
import type { LimitWait } from '../shared/limitReset'
import { jobRows, type JobRow } from '../shared/jobs'
import { addImageNotes } from './ui/imageNotes'
import { showToast } from './ui/toast'
import { syncApps } from './ui/externalApps'
import { typeIntoPane } from './ui/paneInput'
import { TokensPane } from './tokensPane'
import { ImagesPane, type ImagesPaneHooks } from './imagesPane'
import { BrowserPane, DEFAULT_URL } from './browserPane'
import { attachInlineEditor } from './ui/editing'
import { showContextMenu } from './ui/contextMenu'
import { claudeSessionEntries } from './ui/claudePeer'
import { showHistory } from './ui/palette'
import {
  endWalk,
  forgetPane,
  nextScope,
  paneScope,
  setPaneCwd,
  putOnPrompt,
  refreshPaneHistory,
  setPaneScope,
  useHistoryFile,
  usesHistoryFile,
  walkHistory,
  walking,
} from './ui/paneHistory'
import { shellBindsHistory } from '../shared/historyBinding'
import type { HistoryScope } from './ui/paneHistory'
import { beginDrag, draggingPane, draggingTab, endDrag } from './ui/dragState'
import { dropOutside, endedOutside, isForeignDrag, markCrossDrag, readForeignDrag, takeForeignDrag } from './ui/windowDrag'
import { isMac, isPrimary } from './ui/keys'
import { promptTarget, type JumpMemory } from './promptJump'
import { DomZoom, UnavailablePane, type AuxPane, type PaneZoom } from './auxPane'
import { bufferWhileHidden, clearPending, drainPending } from './paneBuffer'
import { WriteFlow } from './writeFlow'
import { layoutSignature } from './paneLayout'
import { programWheelDriver } from './programWheel'
import { fallbackCwd } from '../shared/platform'
import type { DropSide } from './state'
import { isTerminalPane } from '../shared/types'
import type { AgentSession, PaneNode, PaneState, Settings, TerminalTabState } from '../shared/types'

/**
 * `#rrggbb` in the `rgb:rrrr/gggg/bbbb` form terminals reply with. Each
 * channel is doubled because the format is 16 bits per channel.
 */
function toXColor(hex: string): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim())
  if (!m) return 'rgb:0000/0000/0000'
  return `rgb:${m[1]}${m[1]}/${m[2]}${m[2]}/${m[3]}${m[3]}`
}

/** Pane-level commands the app shell owns (they touch state and re-mount). */
export interface PaneHooks {
  closePane(paneId: string): void
  split(direction: 'row' | 'column'): void
  merge(keepId: string): void
  movePane(tabId: string, sourceId: string, targetId: string, side: DropSide): void
  /** A whole tab dropped beside a pane: its panes graft in, its tab goes. */
  dropTabIntoPane(tabId: string, targetPaneId: string, side: DropSide): void
  /** This pane, in a window of its own. */
  toNewWindow(paneId: string): void
  remount(): void
}

interface Instance {
  paneId: string
  workspaceId: string
  term: Terminal
  /** How far behind `term` is; pauses the shell when too far. See `writeFlow.ts`. */
  flow: WriteFlow
  fit: FitAddon
  search: SearchAddon
  /** Wrapper reparented between the layout tree and the offscreen pool. */
  element: HTMLDivElement
  /** Kept so it can be dropped when the theme turns translucent. */
  webgl: WebglAddon | null
  /** Overlay shown when the pane's agent says it is waiting on a human. */
  blockedBar: HTMLDivElement
  /** What the overlay currently shows, so renders don't rebuild it needlessly. */
  blockedSignature: string
  /** The pane's top-right corner: the turn summary, then the history control. */
  corner: HTMLDivElement
  /** The facts of the last finished turn, in that corner. */
  turnBar: HTMLDivElement
  turnSignature: string
  /** How far through the work the agent says it is, along the top. */
  progressBar: HTMLDivElement
  progressSignature: string
  /** Long-running jobs started from this pane, along the bottom. */
  jobsBar: HTMLDivElement
  jobsSignature: string
  spawned: boolean
  disposed: boolean
  /** Last size sent to the PTY, to avoid redundant resize round-trips. */
  lastCols: number
  lastRows: number
  /**
   * True while this pane's tab is not the one on screen.
   *
   * A hidden pane costs exactly as much as a visible one — measured at ~86 ms
   * of main thread per megabyte, with no discount at all for being invisible,
   * because `hidden` stops the painting and nothing stops the parsing. Three
   * hidden panes taking a build's output between them cost 161 ms of the same
   * thread the pane you *are* looking at needs.
   *
   * So while this is set the bytes are buffered instead of parsed. Nothing
   * observable is lost: the pane's title, folder, activity state, alerts and
   * scrollback are all produced in the main process from the byte stream, not
   * read off the screen, so they stay live for a pane that is not rendering.
   */
  deferred: boolean
  /** When it went off screen, for the buffer trim below. Zero while visible. */
  deferredAt: number
  /** Bytes that arrived while deferred, replayed on reveal. See `PENDING_CAP`. */
  pending: string[]
  pendingBytes: number
  /** Set when the buffer overflowed and the oldest output had to be dropped. */
  pendingTruncated: boolean
  /**
   * Asleep: the pane is here, its shell is not. See `releaseIdle`.
   *
   * Separate from `spawned` because the two answer different questions —
   * `spawned` is "is there a shell", this is "did we take it away on purpose",
   * and only the second one may not be undone by a re-mount.
   */
  hibernated: boolean
}

/**
 * What each history ring is called where a person reads it.
 *
 * Short enough for a control that floats over a terminal, and named so each one
 * plainly contains the last: a terminal is on a machine, a machine is one of
 * everywhere.
 */
const LABELS: Record<HistoryScope, string> = {
  terminal: 'this terminal only',
  machine: 'all terminals on this machine',
  everywhere: 'all machines',
}

/** A terminal's prompt markers, and where its last prompt jump went. */
interface Prompts {
  markers: IMarker[]
  memory: JumpMemory | null
}
const promptsOf = new WeakMap<Terminal, Prompts>()

export class TerminalManager {
  private readonly instances = new Map<string, Instance>()
  /** Every mounted pane that is not a shell, by pane id. */
  private readonly aux = new Map<string, AuxPane>()
  private filesHooks: FilesPaneHooks | null = null
  private readerHooks: ReaderPaneHooks | null = null
  private editorHooks: EditorPaneHooks | null = null
  private portsHooks: PortsPaneHooks | null = null
  private imagesHooks: ImagesPaneHooks | null = null
  private spaceHooks: SpacePaneHooks | null = null
  private searchHooks: SearchPaneHooks | null = null
  private paneHooks: PaneHooks | null = null
  /** Pane being dragged by its header, so drop targets know what to expect. */
  private dragging: string | null = null
  private renamingPane: string | null = null
  private readonly host: HTMLElement
  /** Holds a pane between being created and first being laid out. */
  private readonly pool: HTMLElement
  /**
   * Each tab's built pane tree, kept so switching tabs does not rebuild it.
   *
   * Keyed by tab id, and dropped when the tab closes. The signature is what
   * the tree was built from, so a layout change is noticed and a plain switch
   * is not.
   */
  private readonly trees = new Map<
    string,
    { element: HTMLElement; signature: string; tools: HTMLElement | null }
  >()
  /**
   * Where `buildNode` leaves a lone terminal pane's history control. A lone
   * pane has no header, so its control goes in the tab bar instead, and the
   * tab bar is not part of the tree — it is kept beside the tree and put in
   * the bar whenever that tab is shown.
   */
  private loneTools: HTMLElement | null = null
  private readonly resizeObserver: ResizeObserver
  private mountedTabId: string | null = null
  /** Bumped on every layout render so stale async fits can be discarded. */
  private layoutToken = 0
  /**
   * Panes whose shell has been started at least once this run. An agent session
   * is resumed on the first start only — mounting a tab again, or restarting a
   * shell that exited, must not re-enter the conversation behind your back.
   */
  private readonly startedOnce = new Set<string>()
  /** New panes that open as a branch of another pane's conversation. See `forkConversation`. */
  private readonly forks = new Map<string, AgentSession>()
  /**
   * Panes whose jobs strip is open to one row per job. For the session only:
   * it is a way of looking at work that will itself be gone by the next run.
   */
  private readonly jobsExpanded = new Set<string>()
  /** Ticks while any pane shows a job, so elapsed and time left keep moving. */
  private jobsTimer: number | null = null

  constructor(host: HTMLElement) {
    this.host = host

    this.pool = document.createElement('div')
    this.pool.className = 'pane-pool'
    this.pool.hidden = true
    host.parentElement?.appendChild(this.pool)

    // The one timer this class owns. A minute apart and a loop over a handful
    // of panes, which is nothing beside what it gives back — see `trimHidden`.
    setInterval(() => {
      this.trimHidden()
      this.releaseIdle()
      this.refreshAtlases()
    }, TerminalManager.TRIM_EVERY_MS)

    this.resizeObserver = new ResizeObserver(() => this.fitAll())
    this.resizeObserver.observe(host)

    // A finished turn does not change the store, so nothing else would repaint
    // the strip that describes it. Both bars are rebuilt only when their own
    // signature changes, so asking for the whole pass costs a handful of string
    // comparisons.
    watchTurns(() => this.applyPaneStatus())
    watchCopies(() => this.applyPaneStatus())

    // Jobs arrive on their own channel — see `onPaneJobs` — so a script
    // updating several times a second repaints one strip, not the window.
    store.onPaneJobs((paneId) => {
      const inst = this.instances.get(paneId)
      if (inst && !inst.disposed) this.renderJobs(inst)
    })

    // Minimised or fully covered: the whole window is drawing nothing, so no
    // pane needs a graphics context. Chromium does not take them back on its
    // own — the contexts stay live, and with them the glyph atlas and backing
    // store each one holds in the graphics process, which measured here is the
    // second-largest block of memory this app occupies.
    //
    // Page visibility rather than window focus, deliberately. Focus changes
    // every time you alt-tab, and a context created and destroyed on every
    // alt-tab is exactly the churn that `setRenderer` exists to avoid; this
    // fires when the window is actually minimised or covered, which is when the
    // memory is genuinely doing nothing for anybody.
    document.addEventListener('visibilitychange', () => this.applyWindowVisibility())

    // A drag that ends anywhere — dropped on nothing, or cancelled with Escape
    // — leaves whichever pane the cursor was last over still lit up. `drop` and
    // `dragleave` cover the ordinary paths; this covers the rest.
    document.addEventListener('dragend', () => this.clearDropHints())

    backend().onBrowserWake?.((paneId) => this.wakeBrowserPane(paneId))

    backend().on.ptyData(({ paneId, data }) => {
      const inst = this.instances.get(paneId)
      if (!inst || inst.disposed) return
      if (inst.deferred) bufferWhileHidden(inst, data)
      else inst.term.write(data, inst.flow.wrote(data.length))
    })

    backend().on.ptyExit(({ paneId, exitCode }) => {
      const inst = this.instances.get(paneId)
      if (!inst || inst.disposed) return
      inst.spawned = false
      const note = `\r\n\x1b[38;5;244m[process exited with code ${exitCode}]\x1b[0m\r\n`
      // Through the same gate as ordinary output, so it lands *after* whatever
      // the shell printed on its way out rather than ahead of it.
      if (inst.deferred) bufferWhileHidden(inst, note)
      else inst.term.write(note)
    })

    backend().on.ptyMeta(({ paneId, cwd, title, agentSession, lastCommand }) => {
      store.updatePaneMeta(paneId, { cwd, title, agentSession, lastCommand })
      // A submitted line: the main process has just recorded it, so re-read now
      // rather than up to twenty seconds from now. Otherwise Up straight after a
      // command recalls the one before it.
      if (lastCommand) refreshPaneHistory(true)
    })
  }

  // ------------------------------------------------------------- instances

  private ensure(paneId: string, workspaceId: string): Instance {
    const existing = this.instances.get(paneId)
    if (existing) {
      existing.workspaceId = workspaceId
      return existing
    }

    const settings = store.settings
    const element = document.createElement('div')
    element.className = 'pane'
    element.dataset.paneId = paneId

    const term = new Terminal({
      fontFamily: settings.fontFamily,
      fontSize: settings.fontSize,
      lineHeight: settings.lineHeight,
      cursorBlink: settings.cursorBlink,
      cursorStyle: settings.cursorStyle,
      scrollback: settings.scrollback,
      allowProposedApi: true,
      macOptionIsMeta: false,
      theme: xtermTheme(settings),
      // Without this xterm draws its background opaque and the alpha in the
      // theme is ignored entirely.
      allowTransparency: isTranslucent(settings),
      // ConPTY already reflows; letting xterm do it too double-wraps.
      windowsPty: { backend: 'conpty' },
      // Links a program marks up itself (OSC 8) — which is how Claude Code
      // prints every link. Without a handler xterm uses its own: a "this link
      // could be dangerous" confirm, then `window.open()` on a blank page that
      // it fills in afterwards. Main refuses every popup and only passes on
      // web addresses, and a blank page is not one, so clicking OK did
      // nothing. Same route as a plain link in the text: the default browser.
      linkHandler: {
        activate: (_e, uri) => void backend().openExternal(uri),
        allowNonHttpProtocols: false,
      },
    })

    const fit = new FitAddon()
    const search = new SearchAddon()
    term.loadAddon(fit)
    term.loadAddon(search)
    // The find bar's count. Only the pane it is searching speaks to it.
    search.onDidChangeResults((r) => {
      if (this.activeInstance()?.search === search) this.findResults?.(r.resultIndex, r.resultCount)
    })
    term.loadAddon(new WebLinksAddon((_e, uri) => void backend().openExternal(uri)))

    // Unicode 11 widths, and emoji presentation sequences counted the way the
    // programs inside the terminal count them. Without the second half, a line
    // carrying `⚠️` is laid out wider than it is stored and a partial repaint
    // lands on the wrong cells — see `emojiWidth.ts`.
    useEmojiWidth(term)

    // Must be in the document before open() or xterm measures a zero cell.
    this.pool.appendChild(element)
    term.open(element)

    // TUIs query the terminal's own colours (OSC 10 foreground, 11 background)
    // to decide whether they are on a light or dark background and tune their
    // palette. Windows Terminal answers; xterm.js does not, so an unanswered
    // query leaves the program guessing — which is why the same tool can look
    // different here than in a native terminal.
    const answerColor = (code: number, pick: () => string) => (data: string) => {
      if (data !== '?') return false
      void backend().pty.write(paneId, `\x1b]${code};${toXColor(pick())}\x07`)
      return true
    }
    term.parser.registerOscHandler(
      10,
      answerColor(10, () => activeTerminalTheme(store.settings).terminal.foreground)
    )
    term.parser.registerOscHandler(
      11,
      answerColor(11, () => activeTerminalTheme(store.settings).terminal.background)
    )

    // Every prompt the shell integration marks (OSC 133;A), so Ctrl+Shift+Up
    // and Down can jump between them. Returning false leaves the sequence to
    // anything else that wants it. See `promptJump.ts`.
    const prompts: Prompts = { markers: [], memory: null }
    promptsOf.set(term, prompts)
    term.parser.registerOscHandler(133, (data) => {
      if (data === 'A' || data.startsWith('A;')) {
        const marker = term.registerMarker(0)
        if (marker) {
          prompts.markers.push(marker)
          marker.onDispose(() => {
            const i = prompts.markers.indexOf(marker)
            if (i >= 0) prompts.markers.splice(i, 1)
          })
        }
      }
      return false
    })

    // A pane whose shell was released has nothing to write to, and the first
    // thing anyone does to such a pane is type at it — so that is what wakes it.
    // The keystroke itself is dropped: it was meant for a shell that is not
    // there yet, and replaying it into a starting one would type it at a prompt
    // nobody is watching.
    term.onData((data) => {
      if (this.wakeIfAsleep(paneId)) return
      // Typing into a pane is the plainest possible statement that you are in
      // it, and it was the one the signals never listened to: a pane could
      // blink and ring while you answered the very question it was blinking
      // about. Costs nothing when there is nothing to settle.
      store.settleAttended()
      void backend().pty.write(paneId, data)
    })
    term.onBinary((data) => {
      if (this.wakeIfAsleep(paneId)) return
      void backend().pty.write(paneId, data)
    })
    term.attachCustomKeyEventHandler((e) => this.handleKey(e, term, paneId))

    // Clicking anywhere in a pane makes it the active one.
    element.addEventListener('mousedown', () => {
      const tab = store.tabOfPane(paneId)
      if (tab && tab.activePaneId !== paneId) {
        store.setActivePane(tab.id, paneId)
      } else {
        // Already the active pane, so `setActivePane` would return early — and
        // returning early is what used to leave a signal blinking on the pane
        // you had just clicked into.
        store.settleAttended()
      }
    })

    // Dropping a row from the file tree inserts its path at the cursor.
    element.addEventListener('dragover', (e) => {
      if (hasFilePath(e)) {
        e.preventDefault()
        e.dataTransfer!.dropEffect = 'copy'
      }
    })
    element.addEventListener('drop', (e) => {
      // Only a row from our own file tree. This used to take any `text/plain`,
      // which meant a tab dragged onto a terminal typed its id into the shell —
      // and, before there was anything to drag onto a pane, that text dragged
      // in from any other application went straight into it. The `dragover`
      // above already only accepts this type; the drop now agrees with it.
      // Every path in the drop, quoted, which is what makes dragging five rows
      // onto a prompt worth doing. Read through the shared helper because the
      // same gesture now arrives as a real file when `fileDrag` says so, and a
      // terminal wants the location typed either way.
      const paths = pathsFromDrop(e)
      if (!paths.length) return
      e.preventDefault()
      e.stopPropagation()
      void typeIntoPane(paneId, paths.map(quotePath).join(' '))
    })

    // Right-click copies a selection, or pastes when there isn't one — the
    // Windows Terminal convention, and what Claude Code users expect.
    element.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      if (term.hasSelection()) {
        void this.copy(term).then(() => term.clearSelection())
        return
      }
      // A program that has turned mouse reporting on has *already been sent
      // this click* by xterm, before this listener ever runs. If it pastes on
      // right-click — Claude Code does — the clipboard is in the pane before we
      // decide to put it there, and ours lands as a second copy. That is the
      // double paste, and it is why it only happens inside a full-screen
      // program and never at a bare prompt.
      //
      // So the click belongs to whoever asked for it. This is what Windows
      // Terminal does too: the application wins the mouse while it wants it.
      //
      // Shift is the override, and it is the same override every terminal has:
      // a shifted mouse event is never reported to the program, so there is
      // nothing to collide with and the pane can paste after all. That matters
      // for the full-screen program that grabs the mouse and has no paste of
      // its own — without it, right-click paste would simply vanish in there.
      //
      // macOS is exempt, and the platform decides that rather than us: the
      // secondary click belongs to the application there, which is why
      // Terminal.app and iTerm2 both keep it for their own menu and no Mac TUI
      // is written expecting one. Handing it over cost the pane its paste and
      // bought nothing — Claude Code, measured, is sent the report and does
      // nothing with it at all.
      if (!e.shiftKey && !isMac() && term.modes.mouseTrackingMode !== 'none') {
        // Standing aside, but only over the text. The program has been sent
        // this click and will paste whatever text the clipboard holds; a
        // picture is the one thing it can do nothing with, and that half stays
        // ours — see `pasteImageOnly`, and the pixels branch of `paste` for why
        // the program cannot be left to read a picture for itself here.
        void this.pasteImageOnly(term, paneId)
        return
      }
      void this.paste(term, paneId)
    })

    // Ctrl+wheel zooms, as in every browser and terminal.
    //
    // Capture phase, not bubble: xterm's viewport swallows the wheel event
    // (preventDefault + stopPropagation) whenever the pane has scrollback to
    // scroll, so a listener on the way back up never runs — which is why zoom
    // died precisely inside long-running TUIs like Claude Code and still
    // worked on a fresh prompt. Passive:false so preventDefault sticks and the
    // page doesn't zoom instead.
    element.addEventListener(
      'wheel',
      (e) => {
        // Cmd+scroll on a Mac: Ctrl+scroll there is the system's own screen
        // zoom, and fighting it would be both rude and unwinnable.
        if (!isPrimary(e)) return
        e.preventDefault()
        e.stopPropagation()
        if (e.deltaY === 0) return
        this.adjustFontSize(e.deltaY < 0 ? 1 : -1)
      },
      { passive: false, capture: true }
    )

    // No platform argument: what the driver corrects for is the shape of the
    // gesture, not the make of the device. See the note at the top of
    // `programWheel.ts` for why guessing at the hardware was abandoned.
    term.attachCustomWheelEventHandler(programWheelDriver(term, element))

    // Absolutely positioned into the pane's bottom padding, which
    // `syncBlockedInset` sizes to fit it — so it takes rows from the terminal
    // rather than covering them.
    const blockedBar = document.createElement('div')
    blockedBar.className = 'pane-blocked'
    blockedBar.hidden = true
    element.appendChild(blockedBar)

    // Underneath the blocked bar, in the same padding. Jobs are the quieter of
    // the two — a question holds everything up, a render just runs — so the
    // question sits nearer the prompt it is about and this takes the very
    // bottom edge, where a status line is expected.
    const jobsBar = document.createElement('div')
    jobsBar.className = 'pane-jobs'
    jobsBar.hidden = true
    jobsBar.setAttribute('role', 'button')
    // Keeps focus in the terminal: the strip is something you glance at and
    // occasionally open, not somewhere typing should go.
    jobsBar.addEventListener('mousedown', (e) => e.preventDefault())
    jobsBar.addEventListener('click', (e) => {
      e.stopPropagation()
      if (this.jobsExpanded.has(paneId)) this.jobsExpanded.delete(paneId)
      else this.jobsExpanded.add(paneId)
      const self = this.instances.get(paneId)
      if (self) this.renderJobs(self)
    })
    element.appendChild(jobsBar)

    // The opposite corner from the blocked bar, and the top-right one because
    // it is the part of a terminal that is reliably empty — see `.pane-turn`.
    // Absolute, like everything else that floats here: a strip that took part
    // in the layout would resize the terminal under it every time a turn ended,
    // which is a reflow of the whole scrollback to announce that the scrollback
    // has stopped moving.
    //
    // The corner is the instance's, built once and refilled by `buildNode`,
    // because the history control beside it is rebuilt with the layout tree and
    // the strip must not be — a summary already drawn survives a split.
    const turnBar = document.createElement('div')
    turnBar.className = 'pane-turn'
    turnBar.hidden = true
    const corner = document.createElement('div')
    corner.className = 'pane-corner'
    corner.appendChild(turnBar)
    element.appendChild(corner)

    // The top edge, not the bottom. The bottom is spoken for twice over — the
    // blocked bar and the turn strip — and a working pane can be blocked, so a
    // third thing down there would have to negotiate. The top is empty, and a
    // line filling along it is what every browser has trained people to read as
    // progress without being told.
    const progressBar = document.createElement('div')
    progressBar.className = 'pane-progress'
    progressBar.hidden = true
    element.appendChild(progressBar)

    const inst: Instance = {
      paneId,
      workspaceId,
      term,
      flow: new WriteFlow((held) => backend().pty.hold(paneId, held)),
      fit,
      search,
      element,
      webgl: null,
      blockedBar,
      blockedSignature: '',
      corner,
      turnBar,
      turnSignature: '',
      progressBar,
      progressSignature: '',
      jobsBar,
      jobsSignature: '',
      spawned: false,
      disposed: false,
      lastCols: 0,
      lastRows: 0,
      // A pane is created for the tab being mounted, so it starts awake. The
      // next tab change decides properly for every pane at once.
      deferred: false,
      deferredAt: 0,
      pending: [],
      pendingBytes: 0,
      pendingTruncated: false,
      hibernated: false,
    }
    this.instances.set(paneId, inst)

    // WebGL is a large speedup but renders its background opaque, so it can't
    // be used with a translucent theme. It also fails on some drivers. Through
    // `setRenderer` like every other renderer change, so the one context-loss
    // handler that remembers to forget the addon is the only one there is — a
    // second copy here used to dispose it and leave `inst.webgl` pointing at
    // the corpse, and the pane stayed on the DOM renderer for good.
    this.setRenderer(inst, document.visibilityState === 'visible')
    return inst
  }

  /**
   * Copy, paste and interrupt — the one place macOS is genuinely easier.
   *
   * On Windows and Linux, Ctrl+C has to be two things at once, and the only way
   * to tell them apart is whether a selection exists: with one, copy; without
   * one, let SIGINT through. It works, but it is a guess about intent, and it
   * is why `copyOnSelectionCtrlC` is a setting rather than just being how the
   * terminal behaves.
   *
   * A Mac has no such problem. Cmd+C copies and Ctrl+C interrupts, always,
   * because they are different keys — so the ambiguity never arises and the
   * selection heuristic is skipped entirely. Ctrl+C reaches the shell every
   * time, even with half the scrollback selected.
   */
  /** Scrolls to the previous (-1) or next (1) prompt. See `promptJump.ts`. */
  private jumpPrompt(term: Terminal, dir: -1 | 1): void {
    const prompts = promptsOf.get(term)
    if (!prompts) return
    const buf = term.buffer.active
    const target = promptTarget(
      {
        lines: prompts.markers.filter((m) => !m.isDisposed && m.line >= 0).map((m) => m.line),
        viewportY: buf.viewportY,
        baseY: buf.baseY,
        cursorLine: buf.baseY + buf.cursorY,
      },
      dir,
      prompts.memory
    )
    if (target === null) return
    if (target === 'bottom') {
      prompts.memory = null
      term.scrollToBottom()
      return
    }
    term.scrollToLine(target)
    prompts.memory = { line: target, viewportY: term.buffer.active.viewportY }
    // A moment's highlight on the prompt landed on. A prompt in the last
    // screenful cannot be scrolled to the top, so without this a jump there
    // looked like nothing happened.
    const marker = prompts.markers.find((m) => m.line === target)
    const flash = marker && term.registerDecoration({ marker, width: term.cols, layer: 'top' })
    if (flash) {
      flash.onRender((el) => el.classList.add('prompt-flash'))
      setTimeout(() => flash.dispose(), 700)
    }
  }

  private handleKey(e: KeyboardEvent, term: Terminal, paneId: string): boolean {
    if (e.type !== 'keydown') return true

    // Kept warm by typing. The Up arrow has to answer inside this handler,
    // which is synchronous, so the list must already be in hand — and anyone
    // about to press Up has just been pressing other keys. Guarded by age, so
    // this is a comparison on all but one keystroke in twenty seconds.
    refreshPaneHistory()

    // Cmd+C / Cmd+V on a Mac, and Ctrl+Shift+C / Ctrl+Shift+V elsewhere: both
    // are the platform's ordinary copy and paste for a terminal.
    const copyCombo = isPrimary(e) && (isMac() || e.shiftKey) && e.code === 'KeyC'
    const pasteCombo = isPrimary(e) && (isMac() || e.shiftKey) && e.code === 'KeyV'

    // `preventDefault` on both, and it is load-bearing on the Mac half.
    // Returning false stops *xterm* handling the key; it does not stop the
    // browser, which xterm's own `_keyDown` makes plain — it returns early
    // without cancelling anything. So Cmd+V went on to fire Chromium's paste
    // command on xterm's hidden textarea, xterm pasted that too, and every
    // Cmd+V landed twice. (Electron's default Edit menu is not the culprit,
    // though it does show Cmd+V: those roles carry `registerAccelerator:
    // false` precisely so the keystroke reaches the page instead.)
    //
    // The Ctrl+V branch below has always cancelled for this reason. This is
    // the same bug in the branch that forgot to.
    if (copyCombo) {
      e.preventDefault()
      void this.copy(term)
      return false
    }
    if (pasteCombo) {
      e.preventDefault()
      void this.paste(term, paneId)
      return false
    }

    // Everything below is about Ctrl specifically, and only where Ctrl is also
    // the app's modifier. On a Mac these fall through untouched, which is the
    // whole point: Ctrl belongs to the shell there.
    if (!isMac()) {
      if (e.ctrlKey && !e.shiftKey && e.code === 'KeyC' && store.settings.copyOnSelectionCtrlC) {
        if (term.hasSelection()) {
          void this.copy(term)
          return false
        }
        return true // no selection: let SIGINT through
      }
      // Ctrl+V and Shift+Insert used to be left to the browser's own paste
      // event, which xterm already listens for. That event only ever carries
      // *text*: with an image on the clipboard it fires empty and the paste
      // silently does nothing, which is why a screenshot could not be pasted
      // into a pane with the key everyone reaches for. They go through `paste`
      // now, like every other route into it.
      //
      // `preventDefault` is what makes that safe — without it the browser
      // raises its paste event too and the clipboard lands twice.
      if (e.ctrlKey && !e.shiftKey && e.code === 'KeyV') {
        e.preventDefault()
        void this.paste(term, paneId)
        return false
      }
    }

    // Previous / next prompt: Ctrl+Shift+Up and Down, Cmd+Up and Down on a Mac.
    // Not in a full-screen program, which has no scrollback and owns its keys.
    const promptKey = isPrimary(e) && !e.altKey && (isMac() ? !e.shiftKey : e.shiftKey)
    if (promptKey && (e.code === 'ArrowUp' || e.code === 'ArrowDown') && term.buffer.active.type === 'normal') {
      e.preventDefault()
      this.jumpPrompt(term, e.code === 'ArrowUp' ? -1 : 1)
      return false
    }

    if (e.shiftKey && e.code === 'Insert') {
      e.preventDefault()
      void this.paste(term, paneId)
      return false
    }

    // Shift+Enter: a new line in Claude Code, OpenCode or Codex instead of
    // sending the message. xterm sends it as a plain Enter. Decided where the
    // pane's program is known: anything but an agent keeps Enter. See
    // `PtyManager.newline`.
    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && (e.code === 'Enter' || e.code === 'NumpadEnter')) {
      e.preventDefault()
      backend().pty.newline(paneId)
      return false
    }

    // The Up arrow walks this app's own history instead of the shell's — see
    // `paneHistory.ts` for the rules. Bare arrows only: Shift+Up is a selection
    // and Ctrl+Up is a scroll in several shells, and neither is a recall.
    const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey
    // A pane whose shell binds the arrows itself is left alone entirely. Its
    // line editor replaces its own line exactly; everything below is the
    // second-best route for the shells that cannot — see `historyBinding.ts`.
    if (bare && (e.code === 'ArrowUp' || e.code === 'ArrowDown') && !usesHistoryFile(paneId)) {
      // A full-screen program owns its own arrows. The alternate screen buffer
      // is the one reliable way to know one is running, and it needs nothing
      // from the shell — which matters, because a pane with no shell
      // integration must still behave exactly as it always did.
      if (term.buffer.active.type === 'alternate') return true
      const line = walkHistory(paneId, e.code === 'ArrowUp' ? 1 : -1)
      // Null is "nothing to offer" — an empty history, or the end of the list.
      // The shell gets the key it would have got, so its own recall still works
      // underneath this.
      if (line === null) return true
      e.preventDefault()
      // The clearing sequence differs by shell, and has to be separated in time
      // from the text it clears for — see `putOnPrompt`.
      const pane = store.pane(paneId)
      const shell = pane
        ? shellFor(pane, store.workspaceOfPane(paneId), store.settings).shell
        : store.settings.shell
      putOnPrompt(paneId, line, shell)
      return false
    }
    // Any other key ends the walk, so the next Up starts from the newest entry
    // rather than resuming halfway down from where the last one stopped.
    if (walking(paneId)) endWalk(paneId)

    return true
  }

  private async copy(term: Terminal): Promise<void> {
    const text = term.getSelection()
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      /* clipboard can be denied; nothing useful to do */
    }
  }

  /**
   * Paste, with an image on the clipboard becoming something the pane can use.
   *
   * Text is text. An image is the interesting case, and there are two ways to
   * hand one over:
   *
   * **The program reads the clipboard itself.** Every agent CLI worth the name
   * does — Claude Code binds Ctrl+V to its own image paste and shells out for
   * the bitmap, which is how a screenshot becomes an attachment rather than a
   * filename. All it needs is to *see* the keystroke, so for a pane running an
   * agent the raw `Ctrl+V` byte is forwarded and we get out of the way. This
   * pane used to swallow that key, which is exactly why pasting a screenshot
   * into an agent did nothing at all.
   *
   * **Otherwise, a path.** A plain shell has no idea what a bitmap is, so the
   * image is written to a temp file and its path is typed in — the same
   * gesture as dropping an image into a chat, from any Windows capture tool.
   */
  private async paste(term: Terminal, paneId: string): Promise<void> {
    // Through `term.paste`, never `pty.write`. The difference is bracketed
    // paste: a shell that has turned it on expects pasted text wrapped in
    // `ESC [200~ … ESC [201~`, which is how it knows to take the whole thing as
    // one literal insertion. Written raw, the bytes arrive as if typed — so a
    // two-line command pasted at a prompt *runs its first line*, and a TUI gets
    // a burst of keystrokes rather than a paste.
    //
    // `term.paste` applies that wrapping, normalises the line endings, and
    // emits through the same `onData` that carries typing, so it still reaches
    // this pane's shell by the one path everything else uses.
    // Both questions at once, and both before anything is decided. Asking for
    // text and taking it if there was any is what broke pasting a screenshot on
    // macOS: copying an image file in Finder puts the file's *display name* on
    // the pasteboard beside the picture, so the clipboard always had text, the
    // image was never looked for, and an agent that would have taken the
    // picture got `Screenshot 2026-08-25 at 9.20.21 PM` typed at it instead.
    // Windows capture tools put a bitmap up with no text at all, which is why
    // the same code was fine there and hid the bug.
    //
    // Concurrent because the image question costs a round trip to the host, and
    // paying it after the text read would double the latency of every paste.
    const [text, image] = await Promise.all([
      navigator.clipboard.readText().catch(() => ''),
      backend()
        .clipboardImage()
        .catch(() => ({ file: null, pixels: false })),
    ])

    // A copied image *file* is pasted as its path, and this is the one thing
    // this app can do that the program on the other end cannot: the pasteboard's
    // picture for a file copy is the file's icon, so an agent left to read the
    // clipboard itself attaches a grey PNG document. The path is the real
    // image, and every agent resolves one into an attachment.
    //
    // Before either branch, and only when it has been asked for: a picture on
    // the clipboard opens the notes editor instead of going straight through.
    //
    // Off by default, and the reason is in the branch below rather than in
    // taste. With this off a screenshot reaches the program as a keystroke and
    // the program reads the clipboard itself; with it on, the picture is
    // written to a file and a *path* is typed instead. That is a real change to
    // what the thing on the other end receives, so it is a decision somebody
    // makes once rather than a default imposed on every paste.
    if ((image.file || image.pixels) && store.settings.notesOnPaste) {
      void this.addNotesToClipboardImage(paneId)
      return
    }

    // Quoted because a path can contain spaces — a screenshot's name always
    // does — with a trailing space so whatever is typed next stands clear of it.
    if (image.file) {
      term.paste(`"${image.file}" `)
      return
    }

    // An image goes through as the keystroke, and nothing else happens.
    //
    // This is what `Ctrl+V` already does on a Mac, where it is left alone
    // deliberately — see the `!isMac()` guard in the key handler — and it is
    // why pasting a screenshot works in a pane driven by that key and not by
    // this one. The program on the other end reads the clipboard itself and
    // gets the pixels; the best this app could ever hand it is a filename.
    //
    // It used to hand it one, and the filename was wrong: `readImage()` on a
    // file copied in Finder returns the file's *icon*, so a screenshot pasted
    // as a generic PNG document. Reading the clipboard is the program's job in
    // every other terminal, and doing it here bought nothing but that bug.
    //
    // Through `pty.write` rather than `term.paste`, because this is a keystroke
    // and not a paste — bracketing it would hide it.
    if (image.pixels) {
      // Off the Mac, the keystroke is not enough. There the program can read
      // the pasteboard itself and does; on Windows the same read comes back
      // with nothing, so `Ctrl+V` on a screenshot did exactly nothing and the
      // only route in was to save the picture by hand first.
      //
      // So the pixels are written to a file and its path is typed — the same
      // answer the branch above gives a picture that already had one, and the
      // one an agent resolves into an attachment. The picture is lost to a
      // program that wanted the bytes, and no terminal program on Windows
      // wanted them: the clipboard was already unreadable to all of them.
      if (!isMac()) {
        const file = await backend()
          .pasteImage()
          .catch(() => null)
        if (file) {
          term.paste(`"${file}" `)
          return
        }
      }
      void backend().pty.write(paneId, '\x16')
      return
    }

    if (text) term.paste(text)
  }

  /**
   * The picture on the clipboard, and only ever the picture.
   *
   * The right-click inside a full-screen program belongs to the program — see
   * the handler that calls this — and on Windows that program pastes the
   * clipboard's text for itself. What it cannot do is anything with a picture:
   * the same read that fails for `Ctrl+V` fails here, so a screenshot copied
   * for an agent to look at simply vanished on the way in.
   *
   * So this fills the one gap and touches nothing else. Text on the clipboard
   * is left entirely alone, because the program is already pasting it and two
   * hands on one prompt is worse than the gap this closes.
   */
  private async pasteImageOnly(term: Terminal, paneId: string): Promise<void> {
    const [text, image] = await Promise.all([
      navigator.clipboard.readText().catch(() => ''),
      backend()
        .clipboardImage()
        .catch(() => ({ file: null, pixels: false })),
    ])
    if (text || (!image.file && !image.pixels)) return

    // The same fork `paste` makes, for the same reason: with notes on, a
    // picture is something you mark up before it goes anywhere.
    if (store.settings.notesOnPaste) {
      void this.addNotesToClipboardImage(paneId)
      return
    }

    const file =
      image.file ??
      (await backend()
        .pasteImage()
        .catch(() => null))
    if (file) term.paste(`"${file}" `)
  }

  // ---------------------------------------------------------------- layout

  /**
   * Mounts a tab's pane tree. Panes are reparented rather than recreated, so
   * scrollback and running shells survive tab switches and re-splits.
   *
   * Each tab's tree is built once and kept, hidden when another tab is on
   * screen and shown again when it comes back. It used to be torn down and
   * rebuilt on every switch, which was invisible for a terminal — xterm does
   * not care where its element lives — and destructive for a browser pane: a
   * `<webview>`, like an `<iframe>`, is killed and recreated by the act of
   * being moved in the DOM. So visiting a browser tab reloaded the page, losing
   * scroll position, form state and anything the page held in memory.
   *
   * A rebuild still happens when the tab's *layout* changes — a split, a merge,
   * a pane dragged in or out — because then the tree genuinely is different.
   * That still reloads a browser pane in that tab, which is the honest limit of
   * this: the element has to move, and nothing can move a webview without
   * restarting it.
   */
  async showTab(workspaceId: string, tab: TerminalTabState): Promise<void> {
    const token = ++this.layoutToken
    this.mountedTabId = tab.id
    this.appliedActivePane = tab.activePaneId

    // The rename target is part of what the tree looks like, not just of what
    // the store holds: a pane header is built here and nowhere else, so a
    // signature blind to it meant `beginRenamePane` rebuilt nothing and the
    // input never appeared — and committing one left the input it did have on
    // screen, already settled, with no second Enter or click able to dismiss it.
    const signature = layoutSignature(tab) + `|rename:${this.renamingPane ?? ''}`
    let entry = this.trees.get(tab.id)

    if (!entry || entry.signature !== signature) {
      // No parking pass here, unlike the old rebuild-everything path:
      // `buildNode` appends each pane's existing element, and appending an
      // element already in the document moves it. The panes this tab needs are
      // out of the old tree by the time it is dropped, wherever they were —
      // including in another tab's tree, which is how a dragged pane arrives.
      this.loneTools = null
      const built = this.buildNode(tab, tab.layout, [], workspaceId)
      entry?.element.remove()
      this.host.appendChild(built)
      entry = { element: built, signature, tools: this.loneTools }
      this.loneTools = null
      this.trees.set(tab.id, entry)
    }
    document.getElementById('tab-tools')?.replaceChildren(...(entry.tools ? [entry.tools] : []))

    // Trees for tabs that have since been closed. Pruned here rather than by
    // the close path, because a tab can go in several ways — closed, dragged
    // into a pane, its whole workspace removed — and this notices all of them
    // without each having to remember.
    const alive = new Set(store.workspaces.flatMap((w) => w.tabs.map((t) => t.id)))
    for (const [id, other] of this.trees) {
      if (alive.has(id)) continue
      other.element.remove()
      this.trees.delete(id)
    }

    // `hidden` rather than removal, which is the whole point. Panes inside a
    // hidden tree measure zero, and `fit` already declines to resize a terminal
    // it cannot measure, so nothing downstream needs to know about this.
    // A tree woken for an agent stays laid out, unseen, until its tab is first
    // shown: hidden, a page that never had a size would have none.
    entry.element.classList.remove('woken')
    for (const [id, other] of this.trees) other.element.hidden = id !== tab.id && !other.element.classList.contains('woken')

    // `hidden` stops the painting; this stops the parsing, which is the part
    // that actually costs. Done here rather than inside the loop above because
    // a pane's tree and its instances are separate maps.
    this.setDeferred(tab.id)

    for (const pane of tab.panes) {
      this.elementOf(pane.id)?.classList.toggle('active', pane.id === tab.activePaneId)
    }
    // A kept tree's headers are as old as the tree, and its panes skipped
    // every store change while they were hidden — see `applyPaneStatus`.
    this.syncHeaders(tab.activePaneId)
    for (const pane of tab.panes) this.aux.get(pane.id)?.sync?.()

    // Measure only once laid out, otherwise every pane reads zero.
    await new Promise((r) => requestAnimationFrame(r))
    if (token !== this.layoutToken) return

    for (const pane of tab.panes) {
      const inst = this.instances.get(pane.id)
      if (inst) this.fit(inst)
    }

    await this.startPanes(workspaceId, tab)
    if (token !== this.layoutToken) return
    this.focusActive()
  }

  /** Wired by the app shell once, so file panes can drive terminals. */
  setFilesHooks(hooks: FilesPaneHooks): void {
    this.filesHooks = hooks
  }

  /** Wired by the app shell once, so a reader can hand off to your editor. */
  setReaderHooks(hooks: ReaderPaneHooks): void {
    this.readerHooks = hooks
  }

  /** Wired by the app shell once, so the editor can reach your other one. */
  setEditorHooks(hooks: EditorPaneHooks): void {
    this.editorHooks = hooks
  }

  /** Wired by the app shell once, so search results can be opened. */
  setSearchHooks(hooks: SearchPaneHooks): void {
    this.searchHooks = hooks
  }

  /** Wired by the app shell once, so the process list can reach its panes. */
  setPortsHooks(hooks: PortsPaneHooks): void {
    this.portsHooks = hooks
  }

  /** Wired by the app shell once, so the all-projects list can open another workspace's pane. */
  setSpaceHooks(hooks: SpacePaneHooks): void {
    this.spaceHooks = hooks
  }

  /** Wired by the app shell once, so the gallery can follow the file tree. */
  setImagesHooks(hooks: ImagesPaneHooks): void {
    this.imagesHooks = hooks
  }

  /**
   * Mounts the non-shell pane for a state, making it if it isn't there yet.
   *
   * The dispatch lives here and nowhere else: a new pane kind is a case in this
   * switch, a `PaneKind` value and a class implementing `AuxPane`.
   */
  private ensureAux(state: PaneState): AuxPane {
    const existing = this.aux.get(state.id)
    if (existing) return existing
    let pane: AuxPane
    switch (state.kind) {
      case 'reader':
        pane = new ReaderPane(state.id, state.file ?? '', this.readerHooks!)
        break
      case 'editor':
        pane = new EditorPane(state.id, workspaceIdOf(state.id), this.editorHooks!)
        break
      // Two names, one pane. See `viewForKind` for why both still exist.
      case 'diff':
      case 'history':
        pane = new GitPane(state.id, gitRoot(state.id), viewForKind(state.kind))
        break
      case 'compare':
        pane = new ComparePane(state.id)
        break
      case 'search':
        pane = new SearchPane(state.id, gitRoot(state.id), this.searchHooks!)
        break
      case 'ports':
        pane = new PortsPane(state.id, this.portsHooks!)
        break
      // No hooks: it draws from the token monitor's own poll, which every other
      // consumer of those numbers already shares.
      case 'tokens':
        pane = new TokensPane(state.id, workspaceIdOf(state.id))
        break
      // Also no hooks: it draws from the same history cache the arrows use, so
      // opening it costs one read rather than a second poll of anything.
      case 'runbook':
        pane = new RunbookPane(state.id, workspaceIdOf(state.id))
        break
      // Across every project rather than about one — but it takes a pane id, so
      // its "this project" filter knows which workspace it was opened from.
      case 'prompts':
        pane = new PromptsPane(state.id)
        break
      // How much room this project takes. Measures when it opens and when
      // asked, never on a timer — a measurement is seconds of disk reads.
      case 'space':
        pane = new SpacePane(state.id, workspaceIdOf(state.id), this.spaceHooks!)
        break
      // Time, tasks and a timer for one project. Draws from the time monitor's
      // own read and the project's own NOTES.md; nothing else feeds it.
      case 'focus':
        pane = new FocusPane(state.id, workspaceIdOf(state.id))
        break
      // Across every project rather than about one, which is why it takes no
      // workspace: "where did today go" is not a question about a folder.
      case 'day':
        pane = new DayPane(state.id)
        break
      // Connected notes, stored in the project's own folder in Obsidian's
      // `.canvas` format — so a canvas started here is not trapped here.
      case 'canvas':
        pane = new CanvasPane(state.id, workspaceIdOf(state.id), state.file)
        break
      // The system readings are a dock now, not a tab — see `monitorDock.ts`.
      // The kind stays so a document written before that still round-trips
      // rather than being rewritten as a terminal, and the tab says where its
      // contents went. Deliberately not a second `MonitorPane`: that would be
      // a second poll of the machine, and the poll costs a process.
      case 'monitor':
        pane = new UnavailablePane(
          'The machine readings moved',
          'They are a panel now rather than a tab, because nothing they show belongs to one project. ' +
            'Press Ctrl+Shift+M to show it, and close this tab.'
        )
        break
      case 'images':
        pane = new ImagesPane(state.id, this.imagesHooks!)
        break
      case 'browser':
        pane = backend().capabilities.browser !== null
          ? new BrowserPane(
              state.id,
              state.browserTabs?.length ? state.browserTabs : [state.url || store.settings.browserHome.trim() || DEFAULT_URL],
              state.browserTab ?? 0,
              store.settings.browserHome.trim() || DEFAULT_URL,
              { onTabsChange: (paneId, urls, active) => store.setPaneTabs(paneId, urls, active) }
            )
          : new UnavailablePane(
              'No browser in this build',
              `This pane holds a web page, and the ${backend().name} build cannot show one. ` +
                'It is still here — open this workspace in the Electron build and the page comes back.'
            )
        break
      default:
        pane = new FilesPane(state.id, state.cwd, this.filesHooks!)
    }

    // Every pane zooms, and almost none of them had to be told how. A pane that
    // does not provide its own gets a `DomZoom` fitted here, so a new kind
    // added to the switch above arrives with Ctrl+scroll and Ctrl+0 already
    // working — which is the opposite of how this started, where zoom was a
    // thing the terminal had and the browser reimplemented.
    if (!pane.zoom) pane.zoom = new DomZoom(pane.element)
    attachZoomWheel(pane.element, pane.zoom)

    this.aux.set(state.id, pane)
    return pane
  }

  /**
   * How the focused pane zooms, for the keyboard shortcuts.
   *
   * Null for a terminal, which is not per-pane: font size is one setting shared
   * by every shell, deliberately, so that splitting a pane does not give you two
   * terminals at different sizes. The caller falls back to that.
   */
  activeZoom(): PaneZoom | null {
    const tab = store.activeTab
    if (!tab) return null
    return this.aux.get(tab.activePaneId)?.zoom ?? null
  }

  /** The file pane at this id, if that is what is there. */
  private filesAt(paneId: string): FilesPane | null {
    const pane = this.aux.get(paneId)
    return pane instanceof FilesPane ? pane : null
  }

  /**
   * Makes a browser pane's page exist for an agent, on a tab nobody has
   * looked at since the app started: a tab's tree is only built when it is
   * first shown, and until then its browser pane has no page to drive.
   *
   * The whole tab is built, hidden, exactly as showing it would, so that
   * showing it later finds the tree ready and leaves the page where it is (a
   * `<webview>` moved in the document reloads). Building starts no shells:
   * those start when the tab is shown, as before.
   */
  private wakeBrowserPane(paneId: string): void {
    for (const workspace of store.workspaces) {
      for (const tab of workspace.tabs) {
        if (!tab.panes.some((p) => p.id === paneId && p.kind === 'browser')) continue
        if (!store.ownsTab(tab) || this.trees.has(tab.id)) return
        const signature = layoutSignature(tab) + `|rename:${this.renamingPane ?? ''}`
        this.loneTools = null
        const built = this.buildNode(tab, tab.layout, [], workspace.id)
        // Laid out at the size it will have, but not seen: a page never given
        // a size is 0 by 0 (measured), and a site laid out at that is not the
        // site. It stays so until its tab is shown (see `showTab`).
        built.classList.add('woken')
        this.host.appendChild(built)
        this.trees.set(tab.id, { element: built, signature, tools: this.loneTools })
        this.loneTools = null
        return
      }
    }
  }

  private buildNode(
    tab: TerminalTabState,
    node: PaneNode,
    path: number[],
    workspaceId: string
  ): HTMLElement {
    if (node.kind === 'leaf') {
      const state = tab.panes.find((p) => p.id === node.paneId)
      const body =
        state && state.kind && state.kind !== 'terminal'
          ? this.ensureAux(state).element
          : this.ensure(node.paneId, workspaceId).element

      if (!state) return body

      // The shell is always there, even for a lone pane: it is what makes the
      // pane a drop target, and a tab dragged onto a tab that holds one pane is
      // the commonest way this gets used. Only the header is conditional — a
      // name and a close button above a single pane is a wasted row.
      const shell = document.createElement('div')
      shell.className = 'pane-shell'
      shell.dataset.paneId = node.paneId
      const header = tab.panes.length >= 2 ? this.buildPaneHeader(tab, state) : null
      if (header) shell.appendChild(header)
      shell.appendChild(body)
      // The history control goes in the bar above the pane, never over it: the
      // terminal's top-right corner is where a full-screen TUI draws its own
      // panels, and a control floating there hid them. A split pane has its
      // header for a bar; a lone pane has none — a row above one terminal is a
      // wasted row — so it borrows the tab bar's right end.
      //
      // Rebuilt with the tree because it reads the pane's folder as it is built.
      if (!state.kind || state.kind === 'terminal') {
        const history = this.buildHistoryCorner(state.id)
        if (header) header.insertBefore(history, header.querySelector('.pane-close'))
        else this.loneTools = history
      }
      this.wirePaneDrop(shell, tab, state.id)
      return shell
    }

    const container = document.createElement('div')
    container.className = `pane-split ${node.direction}`

    node.children.forEach((child, index) => {
      if (index > 0) {
        container.appendChild(this.buildDivider(tab, node, path, index, container))
      }
      const wrapper = document.createElement('div')
      wrapper.className = 'pane-slot'
      wrapper.style.flexGrow = String(node.sizes[index] ?? 1 / node.children.length)
      wrapper.appendChild(this.buildNode(tab, child, [...path, index], workspaceId))
      container.appendChild(wrapper)
    })

    return container
  }

  setPaneHooks(hooks: PaneHooks): void {
    this.paneHooks = hooks
  }

  /**
   * The history control, in the bar above the pane — see `buildNode`.
   *
   * Two things, because they are two halves of one question. The switch says
   * which slice of the history the Up arrow walks — every pane, or only this
   * one — and the button opens the search box on the same slice. Neither is
   * discoverable from a keyboard shortcut, which is the entire reason this
   * exists rather than another binding nobody finds.
   */
  private buildHistoryCorner(paneId: string): HTMLElement {
    // The project this pane belongs to, so the widest ring knows which other
    // machines' commands are relevant.
    setPaneCwd(paneId, store.workspaceOfPane(paneId)?.cwd ?? '')

    // Decided here rather than at keypress time because this is where both
    // halves are already in hand: the pane's resolved shell, and whether shell
    // integration is on. A pane that qualifies gets a file written for it and
    // the key handler stands aside.
    const pane = store.pane(paneId)
    const shell = pane
      ? shellFor(pane, store.workspaceOfPane(paneId), store.settings).shell
      : store.settings.shell
    if (shellBindsHistory(shell, store.settings.shellIntegration)) useHistoryFile(paneId)

    const corner = document.createElement('div')
    corner.className = 'pane-history'

    const scope = document.createElement('button')
    scope.type = 'button'
    scope.className = 'pane-history__scope'

    const draw = (): void => {
      const at = paneScope(paneId)
      scope.textContent = at
      // Anything narrower than the machine is a deliberate narrowing and worth
      // noticing without a hover; anything wider reaches other computers and is
      // worth noticing even more. The middle one is the ordinary state.
      scope.classList.toggle('on', at !== 'machine')
      // What the click will do, not what the state is. A control whose hover
      // text describes the present tense leaves you working out the rest.
      scope.title = `Switch history mode: ${LABELS[nextScope(at)]}`
    }
    draw()

    scope.addEventListener('click', (e) => {
      e.stopPropagation()
      setPaneScope(paneId, nextScope(paneScope(paneId)))
      draw()
      // Straight back to the terminal this corner belongs to — not to whichever
      // pane happens to be active, which is what `focusActive` would do and is
      // wrong when the corner clicked is on a pane beside it. Clicking a control
      // over a terminal must never be a way to stop typing into that terminal.
      this.instances.get(paneId)?.term.focus()
    })

    const search = document.createElement('button')
    search.type = 'button'
    search.className = 'pane-history__search'
    search.textContent = '⌕'
    search.title = 'Search command history — Ctrl+Alt+H'
    search.addEventListener('click', (e) => {
      e.stopPropagation()
      // No refocus here: the history box takes the keyboard on purpose, and
      // picking a row puts the line back in the pane it came from.
      void showHistory()
    })
    // Neither control takes focus on mousedown, so the terminal never loses the
    // caret to a click that was only ever about the corner.
    for (const el of [scope, search]) el.addEventListener('mousedown', (e) => e.preventDefault())

    // In a split this sits inside the pane header, which renames on a double
    // click and drags the pane — neither of which a quick pair of clicks on
    // the toggle should do.
    corner.addEventListener('dblclick', (e) => e.stopPropagation())
    corner.draggable = false
    corner.addEventListener('dragstart', (e) => {
      e.preventDefault()
      e.stopPropagation()
    })

    corner.append(scope, search)
    return corner
  }

  /**
   * The bar above a pane when a tab is split: its name, and the controls that
   * only make sense once there is more than one pane.
   */
  private buildPaneHeader(tab: TerminalTabState, pane: PaneState): HTMLElement {
    const header = document.createElement('div')
    header.className = 'pane-header' + (pane.id === tab.activePaneId ? ' active' : '')
    // Only the header is draggable, so selecting text in a terminal still works.
    header.draggable = this.renamingPane !== pane.id

    const grip = document.createElement('span')
    grip.className = 'pane-grip'
    grip.textContent = '⠿'
    grip.title = 'Drag to move this pane'
    header.appendChild(grip)

    const indicator = store.paneIndicator(pane.id)
    if (indicator) {
      const dot = document.createElement('span')
      dot.className = `pane-state pane-state--${indicator}`
      dot.title = paneStateTitle(indicator, pane.id)
      header.appendChild(dot)
    }

    if (this.renamingPane === pane.id) {
      const input = document.createElement('input')
      input.className = 'pane-title-input'
      input.value = paneLabel(pane)
      input.spellcheck = false
      header.appendChild(input)
      attachInlineEditor(input, {
        onCommit: (value) => {
          this.renamingPane = null
          store.renamePane(pane.id, value)
          // Remounted here, exactly as the cancel path does, and not left to
          // the store's own notification: `render` rebuilds the sidebar and the
          // tab strip outright, but a pane header is only built by `showTab`,
          // and `syncMountedTab` returns early for the tab already on screen.
          // So committing a name changed the state and nothing else — the input
          // stayed where it was, already settled, and no second Enter or click
          // would dismiss it.
          this.paneHooks?.remount()
        },
        onCancel: () => {
          this.renamingPane = null
          this.paneHooks?.remount()
        },
      })
    } else {
      const title = document.createElement('span')
      title.className = 'pane-title'
      title.textContent = paneLabel(pane)
      header.appendChild(title)

      const close = document.createElement('button')
      close.className = 'pane-close'
      close.textContent = '✕'
      close.title = 'Close pane (Ctrl+Shift+W)'
      close.addEventListener('click', (e) => {
        e.stopPropagation()
        this.paneHooks?.closePane(pane.id)
      })
      header.appendChild(close)
    }

    header.addEventListener('mousedown', () => store.setActivePane(tab.id, pane.id))
    header.addEventListener('dblclick', (e) => {
      e.preventDefault()
      this.beginRenamePane(pane.id)
    })
    header.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.openPaneMenu(e.clientX, e.clientY, tab, pane)
    })

    header.addEventListener('dragstart', (e) => {
      this.dragging = pane.id
      // Announced through `dragState` as well as `dataTransfer`, because the
      // tab strip has to decide whether to light up during `dragover` — when
      // the payload is deliberately unreadable. Same reason tabs do it.
      beginDrag({ kind: 'pane', id: pane.id, from: tab.id })
      e.dataTransfer?.setData('application/x-iaw-pane', pane.id)
      markCrossDrag(e, 'pane', pane.id)
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
    })
    header.addEventListener('dragend', (e) => {
      this.dragging = null
      // Off the window: this pane, on the monitor it was dropped on.
      if (draggingPane()?.id === pane.id && endedOutside(e)) {
        dropOutside({ kind: 'pane', id: pane.id, windowId: store.windowId }, e)
      }
      endDrag()
      this.clearDropHints()
    })

    return header
  }

  /**
   * A copy of the pane's Claude conversation, in a new split beside it.
   *
   * `claude --resume <id> --fork-session` opens the conversation under a new
   * id, so the copy can go one way while the original goes another, and
   * neither writes to the other's transcript. The new pane types it at its
   * first prompt, exactly as a resumed pane does.
   */
  private forkConversation(tab: TerminalTabState, pane: PaneState): void {
    const session = pane.agentSession
    if (!session) return
    store.setActivePane(tab.id, pane.id)
    const copy = store.splitPane(tab.id, 'row', 'terminal', pane.cwd)
    if (!copy) return
    this.forks.set(copy.id, session)
    this.paneHooks?.remount()
  }

  beginRenamePane(paneId: string): void {
    this.renamingPane = paneId
    this.paneHooks?.remount()
  }

  private openPaneMenu(x: number, y: number, tab: TerminalTabState, pane: PaneState): void {
    showContextMenu(x, y, [
      { label: 'Rename pane…', shortcut: 'F2', onClick: () => this.beginRenamePane(pane.id) },
      'separator',
      // Pointing at a place in a picture. A menu item rather than a paste
      // modifier, deliberately: an ordinary paste must go on doing exactly what
      // it has always done, and there is no chord left that means the same
      // thing on all three platforms — Ctrl+Shift+V is already paste on two of
      // them. This is also where somebody looks for it, which a chord is not.
      {
        label: 'Clipboard image notes editor\u2026',
        onClick: () => void this.addNotesToClipboardImage(pane.id),
      },
      // The commands you have typed. Here as well as on its shortcut because a
      // shortcut nobody can find is a feature nobody has: this is the menu you
      // open when you are looking at a prompt and wondering what you ran.
      {
        label: 'Command history and runbook…',
        shortcut: 'Ctrl+Alt+H',
        onClick: () => void showHistory(),
      },
      ...(pane.agentSession ? [{ label: 'Undo what a prompt changed…', onClick: () => void openUndo(pane.id) }] : []),
      // For telling one Claude session to talk to the one in this pane.
      ...claudeSessionEntries([pane]),
      ...(pane.agentSession
        ? [
            {
              label: 'Fork conversation into a split',
              hint: 'Opens a copy of this conversation beside it, to try another direction',
              onClick: () => this.forkConversation(tab, pane),
            },
          ]
        : []),
      'separator',
      { label: 'Split right', shortcut: 'Ctrl+\\', onClick: () => this.paneHooks?.split('row') },
      { label: 'Split down', shortcut: 'Ctrl+Shift+\\', onClick: () => this.paneHooks?.split('column') },
      {
        label: 'Merge into this pane',
        disabled: tab.panes.length < 2,
        onClick: () => this.paneHooks?.merge(pane.id),
      },
      // The pane on a screen of its own: lifted out of its split into a tab,
      // and that tab into a new window.
      ...(backend().windows
        ? [{ label: 'Move to new window', onClick: () => this.paneHooks?.toNewWindow(pane.id) }]
        : []),
      'separator',
      {
        label: 'Close pane',
        shortcut: 'Ctrl+Shift+W',
        danger: true,
        onClick: () => this.paneHooks?.closePane(pane.id),
      },
    ])
  }

  /**
   * Takes the picture on the clipboard, lets you number places on it, and puts
   * both halves on this pane's prompt.
   *
   * The image is materialised the same way an ordinary paste materialises one —
   * a copied *file* is used where it lies, and raw pixels become a file in the
   * app's temp folder — so the image-notes editor never has to know which of the
   * two the clipboard was carrying.
   *
   * Typed, not sent, like everything else this app puts on a prompt.
   */
  async addNotesToClipboardImage(paneId: string): Promise<void> {
    let file: string | null = null
    try {
      file = await backend().pasteImage()
    } catch {
      file = null
    }
    if (!file) {
      // Said out loud rather than silently doing nothing. "Nothing happened" is
      // indistinguishable from a broken menu item, and the reason is one line.
      showToast(
        'Nothing to mark up',
        'There is no picture on the clipboard. Copy or capture one first.'
      )
      return
    }

    const noted = await addImageNotes(file)
    if (!noted) return

    // Quoted because a path can contain spaces — a screenshot's name always
    // does — and with a trailing space so what you type next stands clear of it.
    const text = noted.text ? `"${noted.file}" ${noted.text} ` : `"${noted.file}" `
    void typeIntoPane(paneId, text)
  }

  /**
   * Turns a pane into a drop target: the edge nearest the cursor decides where
   * what you are dragging lands, which is the same gesture editors use.
   *
   * Two things can land here, and they mean almost the same thing. A pane
   * dragged by its header moves within the tab. A *tab* dragged from the strip
   * brings everything it holds and stops existing — which is how you turn two
   * tabs into one split without first making a pane and then finding what you
   * wanted in it.
   */
  private wirePaneDrop(shell: HTMLElement, tab: TerminalTabState, targetId: string): void {
    const hint = document.createElement('div')
    hint.className = 'pane-drop-hint'
    hint.hidden = true
    shell.appendChild(hint)

    const sideFor = (e: DragEvent): DropSide => {
      const rect = shell.getBoundingClientRect()
      const dx = (e.clientX - rect.left) / rect.width
      const dy = (e.clientY - rect.top) / rect.height
      // Whichever edge the cursor is proportionally closest to.
      const distances: [DropSide, number][] = [
        ['left', dx],
        ['right', 1 - dx],
        ['top', dy],
        ['bottom', 1 - dy],
      ]
      distances.sort((a, b) => a[1] - b[1])
      return distances[0][0]
    }

    /**
     * Whether the thing being dragged can land on this pane.
     *
     * `dataTransfer` cannot be read during `dragover` — its payload is
     * deliberately unreadable until the drop — so the answer comes from
     * `dragState`, which is what that module exists for. A tab is refused only
     * by the tab it is already in: dropping it on one of its own panes asks a
     * tab to contain itself.
     */
    const droppableTab = (): string | null => {
      const dragged = draggingTab()
      if (!dragged || dragged.id === tab.id) return null
      return dragged.id
    }

    shell.addEventListener('dragover', (e) => {
      const paneDrag =
        Boolean(this.dragging) &&
        this.dragging !== targetId &&
        Boolean(e.dataTransfer?.types.includes('application/x-iaw-pane'))
      if (!paneDrag && !droppableTab() && !isForeignDrag(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      hint.hidden = false
      hint.className = `pane-drop-hint ${sideFor(e)}`
    })

    shell.addEventListener('dragleave', (e) => {
      if (!shell.contains(e.relatedTarget as Node)) hint.hidden = true
    })

    shell.addEventListener('drop', (e) => {
      hint.hidden = true

      // From another window: a pane or tab splits this pane, the same as it
      // would have in its own window; a workspace just comes into this one.
      const foreign = readForeignDrag(e)
      if (foreign) {
        e.preventDefault()
        e.stopPropagation()
        if (takeForeignDrag(foreign, { paneId: targetId, side: sideFor(e) })) this.paneHooks?.remount()
        return
      }

      const source = e.dataTransfer?.getData('application/x-iaw-pane')
      if (source) {
        if (source === targetId) return
        e.preventDefault()
        e.stopPropagation()
        this.paneHooks?.movePane(tab.id, source, targetId, sideFor(e))
        this.dragging = null
        return
      }

      // A tab. The strip's own handler reorders within the strip and the
      // sidebar's moves it between workspaces; this is the third destination,
      // and stopping propagation is what keeps the other two out of it.
      const tabId = droppableTab()
      if (!tabId) return
      e.preventDefault()
      e.stopPropagation()
      this.paneHooks?.dropTabIntoPane(tabId, targetId, sideFor(e))
    })
  }

  private clearDropHints(): void {
    for (const hint of this.host.querySelectorAll('.pane-drop-hint')) {
      ;(hint as HTMLElement).hidden = true
    }
  }

  /** Drag handle between two siblings; rewrites their flex-grow live. */
  private buildDivider(
    tab: TerminalTabState,
    node: Extract<PaneNode, { kind: 'split' }>,
    path: number[],
    index: number,
    container: HTMLElement
  ): HTMLElement {
    const divider = document.createElement('div')
    divider.className = `pane-divider ${node.direction}`

    divider.addEventListener('mousedown', (down) => {
      down.preventDefault()
      divider.classList.add('dragging')

      const slots = [...container.children].filter((c) => c.classList.contains('pane-slot')) as HTMLElement[]
      const before = slots[index - 1]
      const after = slots[index]
      if (!before || !after) return

      const horizontal = node.direction === 'row'
      const startPos = horizontal ? down.clientX : down.clientY
      const beforeSize = horizontal ? before.offsetWidth : before.offsetHeight
      const afterSize = horizontal ? after.offsetWidth : after.offsetHeight
      const total = beforeSize + afterSize
      const beforeGrow = Number(before.style.flexGrow) || 1
      const afterGrow = Number(after.style.flexGrow) || 1
      const totalGrow = beforeGrow + afterGrow

      // One refit per frame, not per mouse event: each is a resize of every
      // visible terminal and of its pty, and a full-screen program redraws on
      // every one of those.
      let frame = 0
      const onMove = (move: MouseEvent) => {
        const delta = (horizontal ? move.clientX : move.clientY) - startPos
        // Keep both panes usable rather than letting one collapse to nothing.
        const nextBefore = Math.max(80, Math.min(total - 80, beforeSize + delta))
        const ratio = nextBefore / total
        before.style.flexGrow = String(totalGrow * ratio)
        after.style.flexGrow = String(totalGrow * (1 - ratio))
        if (!frame) {
          frame = requestAnimationFrame(() => {
            frame = 0
            this.fitAll()
          })
        }
      }

      const onUp = () => {
        divider.classList.remove('dragging')
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        if (frame) cancelAnimationFrame(frame)
        frame = 0
        this.fitAll()
        const sizes = slots.map((s) => Number(s.style.flexGrow) || 1)
        const sum = sizes.reduce((a, b) => a + b, 0) || 1
        store.setSplitSizes(tab.id, path, sizes.map((s) => s / sum))
      }

      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    })

    return divider
  }

  /** Starts shells for any pane in the tab that doesn't have one yet. */
  private async startPanes(workspaceId: string, tab: TerminalTabState): Promise<void> {
    for (const pane of tab.panes) {
      if (!isTerminalPane(pane)) continue
      const inst = this.instances.get(pane.id)
      if (!inst || inst.spawned || inst.disposed) continue
      // Asleep on purpose. Mounting its tab is looking at it, and looking at it
      // is exactly the case this feature exists to keep cheap — it wakes on a
      // key, not on a glance.
      if (inst.hibernated) continue
      inst.spawned = true
      const res = await backend().pty.spawn({
        paneId: pane.id,
        workspaceId,
        cwd: pane.cwd || store.activeWorkspace?.cwd || fallbackCwd(backend().capabilities.platform),
        // One rule, in one place — see `shellFor`.
        ...shellFor(
          pane,
          store.workspaces.find((w) => w.id === workspaceId),
          store.settings
        ),
        cols: inst.term.cols,
        rows: inst.term.rows,
        // Only on the first start after the app opened. Re-mounting a tab you
        // switched away from must not re-run the resume on a live shell.
        ...(store.settings.resumeAgentSessions && !this.startedOnce.has(pane.id)
          ? { resumeSession: pane.agentSession }
          : {}),
        ...(this.forks.has(pane.id) ? { forkSession: this.forks.get(pane.id) } : {}),
      })
      this.forks.delete(pane.id)
      this.startedOnce.add(pane.id)
      // Closed while its shell was starting: there is no terminal to tell.
      if (inst.disposed) continue
      if (!res.ok) {
        inst.spawned = false
        inst.term.write(`\r\n\x1b[31mFailed to start shell: ${res.error ?? 'unknown error'}\x1b[0m\r\n`)
      }
    }
  }

  /**
   * Ends a pane's shell and starts a fresh one, for "Reopen as".
   *
   * A shell cannot change what it is once it is running, so the only honest
   * meaning of reopening a tab as something else is this: kill, then spawn. The
   * screen goes with it — scrollback belongs to the session that produced it,
   * and leaving a PowerShell prompt sitting above a bash one reads as one
   * session that changed its mind.
   *
   * The kill is awaited so the host has forgotten the old session before the
   * new one claims the same pane id. `startedOnce` deliberately keeps its entry:
   * an agent conversation is resumed on the first start of a run and never
   * again, and a shell you replaced by hand must not re-enter one behind you.
   */
  async restartPane(workspaceId: string, paneId: string): Promise<void> {
    const inst = this.instances.get(paneId)
    if (!inst || inst.disposed) return
    await backend().pty.kill(paneId)
    inst.spawned = false
    inst.term.reset()
    // The old session's buffered output belongs to the shell being replaced.
    // Replaying it above the new one is exactly the "PowerShell prompt sitting
    // over a bash one" this method exists to avoid.
    clearPending(inst)
    const tab = store.tabOfPane(paneId)
    if (tab) await this.startPanes(workspaceId, tab)
    this.focusActive()
  }

  setActivePane(paneId: string): void {
    for (const [id, element] of this.paneEntries()) {
      element.classList.toggle('active', id === paneId)
    }
    // The headers too. They are built once per tree and the tree is kept, so
    // a header lit at build time stayed lit while the pane under it went dark.
    this.syncHeaders(paneId)
    // A pane actually changing is somebody asking to be somewhere else — a
    // click on a header, Alt+arrow, a jump from a notification — and that is
    // allowed to take the caret out of another pane's field. The same pane
    // re-asserted by an unrelated store change is not.
    const moved = this.appliedActivePane !== null && this.appliedActivePane !== paneId
    this.appliedActivePane = paneId
    if (this.mayTakeFocus(moved)) this.instances.get(paneId)?.term.focus()
  }

  /**
   * Brings the mounted tab's pane headers up to date without rebuilding them.
   *
   * A header is built with its tree and the tree is kept across store changes
   * — rebuilding it is what reloads a browser pane — so what a header shows
   * has to be refreshed in place: which pane is active, what the pane is
   * called now, and the dot saying what it is doing. A few comparisons per
   * header; nothing is touched that has not changed, and a header holding a
   * rename field keeps its field.
   */
  private syncHeaders(activePaneId?: string): void {
    const tree = this.mountedTabId ? this.trees.get(this.mountedTabId)?.element : null
    if (!tree) return
    const active = activePaneId ?? store.tab(this.mountedTabId!)?.activePaneId
    for (const header of tree.querySelectorAll<HTMLElement>('.pane-shell > .pane-header')) {
      const id = (header.parentElement as HTMLElement).dataset.paneId ?? ''
      header.classList.toggle('active', id === active)
      const pane = store.pane(id)
      if (!pane) continue

      const title = header.querySelector<HTMLElement>(':scope > .pane-title')
      const label = paneLabel(pane)
      if (title && title.textContent !== label) title.textContent = label

      const indicator = store.paneIndicator(id)
      let dot = header.querySelector<HTMLElement>(':scope > .pane-state')
      if (!indicator) {
        dot?.remove()
        continue
      }
      if (!dot) {
        dot = document.createElement('span')
        header.querySelector(':scope > .pane-grip')?.after(dot)
      }
      const className = `pane-state pane-state--${indicator}`
      if (dot.className !== className) dot.className = className
      const hint = paneStateTitle(indicator, id)
      if (dot.title !== hint) dot.title = hint
    }
  }

  /** The active pane `setActivePane` last applied, to tell a move from a repeat. */
  private appliedActivePane: string | null = null

  /**
   * Whether it is our turn to hold focus.
   *
   * Every store change re-renders, and the re-render re-asserts which pane is
   * active — which pulled focus into the terminal even while the user was in a
   * control somewhere else. That was enough to make the opacity slider
   * undraggable: its own `input` handler saves the theme, the save re-rendered,
   * the terminal took focus, and blurring a range input fires `change` — which
   * rebuilt the settings panel and destroyed the slider mid-drag. One step per
   * click was all you got.
   *
   * So the terminal only claims focus when nothing else wants it.
   *
   * "Inside a pane" used to count as nothing else wanting it, on the grounds
   * that xterm's own textarea lives in one. But so does every other pane's
   * field — a commit message, a search box, an editor, a web page — and a split
   * with a terminal beside any of them lost what you were typing to the
   * terminal on the next store change, which during agent output is every few
   * hundred milliseconds. So: a terminal's textarea is fair game, and a field
   * anywhere is not, unless `moved` says the user just asked for another pane.
   */
  private mayTakeFocus(moved = false): boolean {
    if (isEditing()) return false
    const active = document.activeElement
    if (!active || active === document.body || active === document.documentElement) return true
    if (active.classList.contains('xterm-helper-textarea')) return true
    // A tab or workspace row reached from the keyboard is where the keyboard is
    // working. One that merely took focus from a click is not — clicking a tab
    // has always handed the keyboard to its terminal, and still does.
    if (active.matches('[role="tab"]')) return !active.matches(':focus-visible')
    const field = active.closest(
      'input, select, textarea, webview, iframe, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'
    )
    if (active.closest('.pane, .pane-shell')) return moved || !field
    return !field && !active.closest('button')
  }

  /**
   * Rings panes that want attention. Splits make tab badges insufficient —
   * with four panes on screen you need to see *which* one is asking.
   */
  applyAttention(): void {
    for (const [id, element] of this.paneEntries()) {
      element.classList.toggle('attention', store.paneDemand(id) !== 'none')
    }
  }

  /**
   * Paints what each pane is doing.
   *
   * Two different kinds of fact share one indicator, and the precedence matters:
   * `blocked` and `working` were declared by the agent, `active` is only our
   * reading of its output rate. A declared state always wins, because it is the
   * one that can distinguish "thinking" from "waiting for you".
   */
  applyPaneStatus(): void {
    for (const inst of this.instances.values()) {
      if (inst.disposed) continue
      const indicator = store.paneIndicator(inst.paneId)
      if (indicator) inst.element.dataset.status = indicator
      else delete inst.element.dataset.status
      this.renderBlockedBar(inst)
      if (this.syncBlockedInset(inst)) this.fit(inst)
      this.renderTurnBar(inst)
      this.renderProgress(inst)
      this.renderJobs(inst)
    }
    // Panes that draw from store state rather than from a PTY. Each decides for
    // itself whether anything actually changed — and only the ones on screen
    // are asked. A gallery in a hidden tab re-listing a folder, or a dashboard
    // there rebuilding itself, was work for nobody on every store change; each
    // is asked again as its tab comes back, in `showTab`.
    for (const id of this.mountedPaneIds()) this.aux.get(id)?.sync?.()
    // A split's headers carry the same dot, and the pane's name, and nothing
    // else would ever repaint them short of a layout change.
    this.syncHeaders()
  }

  /**
   * The bar offering a blocked pane's own declared answers.
   *
   * Every button sends bytes the agent published for that choice; the app never
   * composes a payload of its own, and the backend refuses anything else. A
   * pane that is blocked without declaring choices still gets the bar — knowing
   * *which* pane is stuck and why is most of the value, even when the only way
   * to answer is to type into it.
   */
  private renderBlockedBar(inst: Instance): void {
    const agent = store.paneAgent(inst.paneId)
    const blocked = agent?.state === 'blocked'
    const limit = agent?.limit && this.limitHidden.get(inst.paneId) !== agent.limit.until ? agent.limit : null
    const signature = blocked
      ? `${agent.blockedReason ?? ''}|${agent.choices.map((c) => c.id + c.label).join(',')}|${agent.answeredAt ?? ''}`
      : limit
        ? `limit|${limit.until}|${limit.byItself}`
        : ''
    if (signature === inst.blockedSignature) return
    inst.blockedSignature = signature

    inst.blockedBar.replaceChildren()
    inst.blockedBar.hidden = !blocked && !limit
    if (!blocked && limit) return this.renderLimit(inst, limit)
    if (!blocked || !agent) return

    const reason = document.createElement('span')
    reason.className = 'pane-blocked__reason'
    reason.textContent = agent.blockedReason || 'Waiting for you'
    inst.blockedBar.appendChild(reason)

    for (const choice of agent.choices) {
      const button = document.createElement('button')
      button.className = 'pane-blocked__choice' + (choice.isDefault ? ' default' : '')
      button.textContent = choice.label
      button.addEventListener('click', (e) => {
        e.stopPropagation()
        void backend().agent.answer(inst.paneId, choice.id)
      })
      inst.blockedBar.appendChild(button)
    }

    if (agent.answeredAt) {
      const sent = document.createElement('span')
      sent.className = 'pane-blocked__sent'
      // The agent clears its own blocked state; until it does we only claim to
      // have delivered the answer, not that it worked.
      sent.textContent = 'answer sent'
      inst.blockedBar.appendChild(sent)
    }

    const close = document.createElement('button')
    close.className = 'pane-blocked__dismiss'
    close.textContent = '×'
    close.title = 'Dismiss — not waiting on this'
    close.setAttribute('aria-label', 'Dismiss')
    close.addEventListener('click', (e) => {
      e.stopPropagation()
      void backend().agent.dismiss(inst.paneId)
    })
    inst.blockedBar.appendChild(close)
  }

  /** Panes whose usage-limit line was closed, and for which reset. */
  private readonly limitHidden = new Map<string, number>()

  /** Claude stopped at its usage limit: when it ends, and what happens then. */
  private renderLimit(inst: Instance, limit: LimitWait): void {
    const at = new Date(limit.until)
    const today = at.toDateString() === new Date().toDateString()
    const when = at.toLocaleString([], today ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' })
    const who = limit.tool === 'codex' ? 'Codex' : 'Claude'
    const text = document.createElement('span')
    text.className = 'pane-blocked__reason'
    text.textContent = limit.byItself
      ? `Usage limit reached. ${who} carries on by itself at ${when}; leave this pane open.`
      : `Usage limit reached. It resets ${today ? 'at ' : ''}${when}; tell ${who} to continue then.`
    text.title = text.textContent
    const close = document.createElement('button')
    close.className = 'pane-blocked__dismiss'
    close.textContent = '\u00d7'
    close.title = 'Hide this line'
    close.setAttribute('aria-label', 'Hide')
    close.addEventListener('click', (e) => {
      e.stopPropagation()
      this.limitHidden.set(inst.paneId, limit.until)
      this.renderBlockedBar(inst)
      if (this.syncBlockedInset(inst)) this.fit(inst)
    })
    inst.blockedBar.append(text, close)
  }

  /**
   * Makes room for the blocked bar instead of drawing it over the last rows.
   *
   * The bar used to float, on the reasoning that a strip in the layout reflows
   * the scrollback when it comes and goes. But it covered the very prompt it
   * was announcing, which is worse. Padding rather than a flex sibling because
   * the fit addon already subtracts the pane's padding when it measures, and
   * the bar is positioned into that padding. Measured each time, because the
   * bar wraps on a narrow pane.
   */
  private syncBlockedInset(inst: Instance): boolean {
    // The jobs strip shares the padding, below the blocked bar, by the same
    // reasoning: a strip covering the last rows covers the prompt.
    const jobs = inst.jobsBar.hidden ? 0 : inst.jobsBar.offsetHeight
    const blocked = inst.blockedBar.hidden ? 0 : inst.blockedBar.offsetHeight
    inst.blockedBar.style.bottom = jobs ? `${jobs}px` : ''
    const next = jobs + blocked ? `${jobs + blocked}px` : ''
    if (inst.element.style.paddingBottom === next) return false
    inst.element.style.paddingBottom = next
    return true
  }

  /**
   * How far through the work the agent says it is.
   *
   * Declared, never inferred — nothing here can know what fraction of a job is
   * done, and a bar this app invented would be a guess dressed as a
   * measurement. An agent reports it with `iaw report-agent --progress N`, and
   * a pane whose agent never does simply has no bar, which is the honest
   * rendering of "nobody said".
   *
   * Only while the work is running. A bar left at 80% under a finished turn
   * reads as work still in flight, and the strip below already says what
   * happened.
   */
  private renderProgress(inst: Instance): void {
    const agent = store.paneAgent(inst.paneId)
    const pct = agent?.state === 'working' ? agent.progress : undefined
    const show = typeof pct === 'number'

    const signature = show ? `${Math.round(pct)}` : ''
    if (signature === inst.progressSignature) return
    inst.progressSignature = signature

    inst.progressBar.hidden = !show
    if (!show) return
    inst.progressBar.style.width = `${Math.max(0, Math.min(100, pct))}%`
    inst.progressBar.title = `The agent says it is ${Math.round(pct)}% through this turn.`
  }

  /**
   * The jobs started from this pane, along its bottom edge.
   *
   * Everything a row says is decided in `shared/jobs.ts` — which jobs are still
   * worth showing, whether one has gone stale, whether there is enough history
   * for a time left — so this only draws. A pane with no jobs has no strip at
   * all, not an empty one.
   *
   * Collapsed it is one line about the job most worth reading, with a count of
   * the rest; a click opens it to a row per job. Redrawn only when what it
   * would say has changed, which with a clock in it is about once a second.
   */
  private renderJobs(inst: Instance): void {
    const rows = jobRows(store.paneJobs(inst.paneId), Date.now())
    const expanded = this.jobsExpanded.has(inst.paneId)
    if (rows.length) this.startJobsTimer()

    const signature = rows.length
      ? `${expanded ? 'open' : 'shut'}|` + rows.map((r) => jobSignature(r)).join('\n')
      : ''
    if (signature === inst.jobsSignature) return
    inst.jobsSignature = signature

    inst.jobsBar.replaceChildren()
    inst.jobsBar.hidden = !rows.length
    if (rows.length) {
      inst.jobsBar.classList.toggle('expanded', expanded)
      inst.jobsBar.setAttribute('aria-expanded', String(expanded))
      inst.jobsBar.title = expanded ? 'Click to show one line' : 'Click to show every job'
      if (expanded) {
        rows.forEach((row, i) => inst.jobsBar.appendChild(jobRowElement(row, i === 0 ? '\u25be' : '')))
      } else {
        inst.jobsBar.appendChild(jobSummaryElement(rows))
      }
    }
    // Appearing, going, or opening changes how much room the strip needs.
    if (this.syncBlockedInset(inst)) this.fit(inst)
  }

  /**
   * One clock for every strip. It stops itself once nothing shows a job, so a
   * window with no jobs pays nothing for the feature existing.
   */
  private startJobsTimer(): void {
    if (this.jobsTimer !== null) return
    this.jobsTimer = window.setInterval(() => {
      let any = false
      for (const inst of this.instances.values()) {
        if (inst.disposed || !store.paneJobs(inst.paneId).length) {
          if (!inst.disposed && inst.jobsSignature) this.renderJobs(inst)
          continue
        }
        any = true
        this.renderJobs(inst)
      }
      if (!any && this.jobsTimer !== null) {
        window.clearInterval(this.jobsTimer)
        this.jobsTimer = null
      }
    }, 1000)
  }

  /**
   * What the last finished turn cost, in the pane's top-right corner.
   *
   * Every figure is read from Claude Code's own transcript — see `main/turns.ts`
   * — so nothing here is a guess about what the screen said, and nothing is
   * asked of a model to produce it. The one estimate is the money, which is
   * marked with a `~` because a subscription does not bill per token and the
   * figure is what the same work would have cost on the API.
   *
   * **It yields to the blocked bar**, which is at the other end of the pane and
   * still wins. When an agent is asking you something, that question is the
   * only thing about the pane worth reading; what it did before asking is, at
   * that moment, in the way. Working panes hide it too — a turn is not
   * finished, and a half-finished total that climbs while you read it invites
   * the arithmetic to be checked against a number that has already moved.
   *
   * **It says nothing when there is nothing to say.** A pane with no agent, or
   * an agent that has not completed a turn, gets no bar rather than an empty
   * one: this is a fact about a turn, and a pane that has had no turns has not
   * got a blank one.
   */
  private renderTurnBar(inst: Instance): void {
    const pane = store.pane(inst.paneId)
    const agent = store.paneAgent(inst.paneId)
    const busy = agent?.state === 'blocked' || agent?.state === 'working'
    const turn = busy ? null : lastTurn(pane?.agentSession?.transcript)
    // A turn nothing has replied to yet is still running, whatever the pane has
    // declared about itself — the strip describes finished work.
    const show = turn && turn.endedAt !== null && store.settings.showTurnSummary !== false

    const copy = show ? undoable(inst.paneId, turn.at) : null
    const signature = show ? `${turn.session}|${turn.n}|${turn.endedAt}|${turn.totals.output}|${copy?.id ?? ''}` : ''
    if (signature === inst.turnSignature) return
    inst.turnSignature = signature

    inst.turnBar.replaceChildren()
    inst.turnBar.hidden = !show
    if (!show || !turn) return

    for (const part of describeTurn(turn)) {
      const el = document.createElement('span')
      el.className = part.quiet ? 'pane-turn__fact quiet' : 'pane-turn__fact'
      el.textContent = part.text
      if (part.title) el.title = part.title
      inst.turnBar.appendChild(el)
    }
    if (!copy) return
    const undo = document.createElement('button')
    undo.className = 'pane-turn__undo'
    undo.textContent = 'Undo\u2026'
    undo.title = `See the ${copy.files === 1 ? 'file' : `${copy.files} files`} this prompt changed, and put them back`
    undo.addEventListener('mousedown', (e) => e.stopPropagation())
    undo.addEventListener('click', (e) => {
      e.stopPropagation()
      void openUndo(inst.paneId, copy.id)
    })
    inst.turnBar.appendChild(undo)
  }

  /** The panes of the tab on screen. */
  private mountedPaneIds(): string[] {
    return (this.mountedTabId ? store.tab(this.mountedTabId)?.panes : undefined)?.map((p) => p.id) ?? []
  }

  /** Every mounted pane element, shell or otherwise. */
  private *paneEntries(): Generator<[string, HTMLElement]> {
    for (const inst of this.instances.values()) yield [inst.paneId, inst.element]
    for (const [id, pane] of this.aux) yield [id, pane.element]
  }

  elementOf(paneId: string): HTMLElement | null {
    return this.instances.get(paneId)?.element ?? this.aux.get(paneId)?.element ?? null
  }

  /** The folder a file pane is currently showing. */
  filesDirectory(paneId: string): string | null {
    return this.filesAt(paneId)?.directory ?? null
  }

  refreshFiles(): void {
    for (const id of this.aux.keys()) void this.filesAt(id)?.refresh()
  }

  focusActive(): void {
    if (!this.mayTakeFocus()) return
    const paneId = store.activeTab?.activePaneId
    if (paneId) this.instances.get(paneId)?.term.focus()
  }

  /** Nearest pane in a direction, by geometry rather than tree position. */
  paneInDirection(from: string, direction: 'left' | 'right' | 'up' | 'down'): string | null {
    const origin = this.elementOf(from)?.getBoundingClientRect()
    if (!origin) return null
    const tab = store.activeTab
    if (!tab) return null

    let best: { id: string; score: number } | null = null
    for (const pane of tab.panes) {
      if (pane.id === from) continue
      const rect = this.elementOf(pane.id)?.getBoundingClientRect()
      if (!rect) continue

      const dx = rect.left + rect.width / 2 - (origin.left + origin.width / 2)
      const dy = rect.top + rect.height / 2 - (origin.top + origin.height / 2)

      const matches =
        (direction === 'left' && dx < -1) ||
        (direction === 'right' && dx > 1) ||
        (direction === 'up' && dy < -1) ||
        (direction === 'down' && dy > 1)
      if (!matches) continue

      // Prefer panes aligned on the perpendicular axis over merely-close ones.
      const along = direction === 'left' || direction === 'right' ? Math.abs(dx) : Math.abs(dy)
      const across = direction === 'left' || direction === 'right' ? Math.abs(dy) : Math.abs(dx)
      const score = along + across * 2
      if (!best || score < best.score) best = { id: pane.id, score }
    }
    return best?.id ?? null
  }

  // ------------------------------------------------------------------ sizing

  private fit(inst: Instance): void {
    if (!inst.element.isConnected || inst.disposed) return
    if (inst.element.clientHeight === 0 || inst.element.clientWidth === 0) return
    this.syncBlockedInset(inst)
    try {
      const size = paneGrid(inst)
      if (!size) return
      if (size.cols !== inst.term.cols || size.rows !== inst.term.rows) {
        // What the fit addon does before resizing: a full redraw, so no
        // half-painted row is left behind at the old size.
        ;(inst.term as any)._core._renderService.clear()
        inst.term.resize(size.cols, size.rows)
      }
    } catch {
      return
    }
    const { cols, rows } = inst.term
    if (cols === inst.lastCols && rows === inst.lastRows) return
    inst.lastCols = cols
    inst.lastRows = rows
    if (inst.spawned) void backend().pty.resize(inst.paneId, cols, rows)
  }

  fitAll(): void {
    for (const inst of this.instances.values()) {
      if (inst.element.parentElement && inst.element.parentElement !== this.pool) this.fit(inst)
    }
    // Every reason a terminal needs refitting — a dragged divider, a resized
    // window, a docked tree opening — is a reason a window snapped to a pane
    // has to move with it. Coalesced to a frame at the other end.
    syncApps()
  }

  // ---------------------------------------------------------------- teardown

  close(paneId: string): void {
    // Its place in a walk, the folder it was in, any unflushed write. The ring
    // it was on is not here any more: that lives on the pane's own record now,
    // so it is dropped when the pane is, and it survives a restart while the
    // pane does — which is the point of moving it.
    forgetPane(paneId)

    const auxPane = this.aux.get(paneId)
    if (auxPane) {
      auxPane.dispose()
      this.aux.delete(paneId)
      return
    }

    const inst = this.instances.get(paneId)
    if (!inst) return
    inst.disposed = true
    inst.flow.reset()
    void backend().pty.kill(paneId)
    // Ahead of the terminal's own dispose, which would dispose the addon too
    // but leave its context for the collector — see `releaseWebgl`.
    if (inst.webgl) {
      const webgl = inst.webgl
      inst.webgl = null
      releaseWebgl(webgl)
    }
    try {
      inst.term.dispose()
    } catch {
      /* already gone */
    }
    inst.element.remove()
    this.instances.delete(paneId)
  }

  /**
   * Lets go of every pane this window no longer shows, without ending any.
   *
   * A tab sent to another window is drawn there from now on, and the copy here
   * has to go: two windows drawing one pane would both answer its colour
   * queries and fight over its size. Nothing is killed — the shell, the agent
   * in it and the file an editor had open all carry on, and the other window
   * takes them over. The same happens to a tab another window closed, whose
   * shell that window has already ended.
   *
   * Cheap enough for every render: a loop over the panes this window has
   * mounted, which is the handful it has shown.
   */
  releaseElsewhere(): void {
    for (const paneId of [...this.instances.keys(), ...this.aux.keys()]) {
      const tab = store.tabOfPane(paneId)
      if (tab && store.ownsTab(tab)) continue
      const auxPane = this.aux.get(paneId)
      if (auxPane) {
        auxPane.dispose()
        this.aux.delete(paneId)
        continue
      }
      const inst = this.instances.get(paneId)
      if (!inst) continue
      inst.disposed = true
      inst.flow.reset()
      if (inst.webgl) {
        const webgl = inst.webgl
        inst.webgl = null
        releaseWebgl(webgl)
      }
      try {
        inst.term.dispose()
      } catch {
        /* already gone */
      }
      inst.element.remove()
      this.instances.delete(paneId)
    }
    for (const [tabId, entry] of this.trees) {
      const tab = store.tab(tabId)
      if (tab && store.ownsTab(tab)) continue
      entry.element.remove()
      this.trees.delete(tabId)
      if (this.mountedTabId === tabId) this.mountedTabId = null
    }
  }

  /**
   * Marks every pane outside the visible tab as deferred, and wakes the rest.
   *
   * Called on every tab change, so it must be cheap and idempotent: a pane
   * already in the right state does nothing at all, and only a pane crossing
   * from hidden to visible pays for its backlog.
   */
  private setDeferred(visibleTabId: string): void {
    for (const inst of this.instances.values()) {
      if (inst.disposed) continue
      const hidden = store.tabOfPane(inst.paneId)?.id !== visibleTabId
      if (hidden === inst.deferred) continue
      if (hidden) {
        inst.deferred = true
        inst.deferredAt = Date.now()
        // The context goes back to the driver the moment nobody is looking.
        this.setRenderer(inst, false)
      } else {
        inst.deferredAt = 0
        this.wake(inst)
      }
    }
  }

  /**
   * Puts a pane back on screen, with whatever it printed while nobody looked.
   *
   * The backlog goes in as one write rather than chunk by chunk — xterm parses
   * a single large string appreciably faster than the same bytes in pieces, and
   * there is no reason to yield to a frame we are about to redraw anyway.
   *
   * A truncated buffer says so, because the alternative is splicing the tail of
   * an hour's output onto the head of it and presenting the join as if nothing
   * were missing. The note is dim and one line; the ring in the main process
   * still holds more, and `iaw read-screen` can still reach it.
   */
  /**
   * How long a pane must be off screen before its buffer is trimmed.
   *
   * Long enough that switching between two tabs while working never loses a
   * line, and short enough that a pane opened this morning and forgotten is not
   * still holding a build log at teatime.
   */
  private static readonly TRIM_AFTER_MS = 30 * 60 * 1000

  /** How often the trim is considered. It costs a loop over a handful of panes. */
  private static readonly TRIM_EVERY_MS = 60_000

  /**
   * Gives back the buffer of a pane nobody has looked at for a while.
   *
   * The one thing in this app that grows without bound: xterm allocates buffer
   * lines as output arrives and never releases them, so a pane that once
   * printed ten thousand lines holds them until it is closed — around
   * twenty-four megabytes at two hundred columns, each, forever.
   *
   * Setting `scrollback` lower makes xterm discard the excess immediately, and
   * raising it back on wake does not bring them back. That is the whole cost
   * and it is why this is a setting: `hiddenScrollback: 0` never trims.
   */
  private trimHidden(): void {
    const keep = store.settings.hiddenScrollback
    if (!keep || keep <= 0) return

    const now = Date.now()
    for (const inst of this.instances.values()) {
      if (inst.disposed || !inst.deferred || !inst.deferredAt) continue
      if (now - inst.deferredAt < TerminalManager.TRIM_AFTER_MS) continue
      // Once per pane: after trimming, its option already sits at the floor and
      // the comparison below stops it being touched again.
      if ((inst.term.options.scrollback ?? 0) <= keep) continue
      try {
        inst.term.options.scrollback = keep
      } catch {
        /* a pane mid-teardown */
      }
    }
  }

  /** How often a pane on screen has its glyph atlas started afresh. */
  private static readonly ATLAS_EVERY_MS = 30 * 60 * 1000
  private atlasesClearedAt = Date.now()

  /**
   * Starts the glyph atlas of every pane on screen afresh, every half hour.
   *
   * The WebGL renderer draws text from an atlas of every glyph, colour and
   * style it has ever been asked for, and the atlas only ever grows: a pane
   * that has shown a few days of agent output — colours, emoji, box drawing in
   * every weight — carries pages of textures for glyphs it may never draw
   * again. Hidden panes are not the problem; they hand their renderer back
   * entirely (see `setRenderer`), atlas and all. This is for the ones that
   * stay on screen for days.
   *
   * Clearing costs one redraw that re-rasterises what is visible, which is
   * nothing at this interval.
   */
  private refreshAtlases(): void {
    const now = Date.now()
    if (now - this.atlasesClearedAt < TerminalManager.ATLAS_EVERY_MS) return
    this.atlasesClearedAt = now
    for (const inst of this.instances.values()) {
      if (inst.disposed || inst.deferred || !inst.webgl) continue
      try {
        inst.term.clearTextureAtlas()
      } catch {
        /* a pane mid-teardown */
      }
    }
  }

  /**
   * Ends the shells of idle agent panes, to get their memory back.
   *
   * The expensive thing in this app is not this app. An agent pane sitting at
   * its prompt is around half a gigabyte of `claude.exe`, a per-session MCP
   * server and a conhost, and three of those off screen are enough to put a
   * 15 GB machine into paging — which is what "a few terminals and it crawls"
   * turns out to be. They are also the only panes whose contents can be
   * re-entered exactly, so they are the only ones this touches.
   *
   * Every condition, and the reason for each, is in `mayRelease`. Runs on the
   * same minute timer as `trimHidden`, since it is the same question asked
   * about a bigger resource.
   */
  private releaseIdle(): void {
    const afterMs = Math.max(0, store.settings.idleAgentRelease) * 60_000
    if (afterMs <= 0) return

    const now = Date.now()
    for (const inst of this.instances.values()) {
      const limit = store.paneAgent(inst.paneId)?.limit
      const turn = lastTurn(store.pane(inst.paneId)?.agentSession?.transcript)
      const candidate = {
        spawned: inst.spawned,
        hibernated: inst.hibernated,
        disposed: inst.disposed,
        deferred: inst.deferred,
        deferredAt: inst.deferredAt,
        // Only what `claude --resume` can bring back. `resumeAgentSessions`
        // being off means the pane would come back to a bare prompt with its
        // conversation stranded, which is a loss, not a saving.
        resumable: Boolean(store.settings.resumeAgentSessions && store.pane(inst.paneId)?.agentSession),
        indicator: store.paneIndicator(inst.paneId),
        limitUntil: limit?.byItself ? limit.until : undefined,
        // Only Claude Code shortens a long conversation by itself.
        context: store.pane(inst.paneId)?.agentSession?.tool === 'codex' ? undefined : turn?.context,
        repliedAt: turn?.endedAt ?? undefined,
      }
      if (!mayRelease(candidate, afterMs, now)) continue
      void this.sleepPane(inst)
    }
  }

  /**
   * Puts one pane to sleep, and says so where it happened.
   *
   * The note is written into the pane itself rather than shown as chrome: it is
   * a thing that happened to this terminal, it belongs in the terminal's own
   * scrollback beside the output it interrupted, and it is still there when you
   * come back tomorrow and wonder why the agent is not running.
   */
  private async sleepPane(inst: Instance): Promise<void> {
    inst.hibernated = true
    inst.spawned = false
    // So the next spawn counts as the first again and types the resume line.
    this.startedOnce.delete(inst.paneId)
    await backend().pty.sleep(inst.paneId)
    // Closed meanwhile, or a key already woke it: the note would land on a
    // dead terminal, or after "[resuming…]" saying the opposite.
    if (inst.disposed || !inst.hibernated) return
    this.write(
      inst,
      `\r\n\x1b[38;5;244m[shell released after ${store.settings.idleAgentRelease} min idle` +
        ` — press a key to resume this conversation]\x1b[0m\r\n`
    )
  }

  /**
   * Wakes a released pane. True when it did, so the caller drops the keystroke.
   */
  private wakeIfAsleep(paneId: string): boolean {
    const inst = this.instances.get(paneId)
    if (!inst || !inst.hibernated || inst.disposed) return false
    inst.hibernated = false
    this.write(inst, '\r\n\x1b[38;5;244m[resuming…]\x1b[0m\r\n')
    const tab = store.tabOfPane(paneId)
    if (tab) void this.startPanes(inst.workspaceId, tab)
    return true
  }

  /** Output for a pane, through the same gate deferred panes use. */
  private write(inst: Instance, text: string): void {
    if (inst.deferred) bufferWhileHidden(inst, text)
    else inst.term.write(text)
  }

  /**
   * Hands every context back while the window is hidden, and returns them after.
   *
   * A pane that is on screen inside a minimised window is not on screen. The
   * same rule `setDeferred` applies to tabs, applied to the window itself.
   */
  private applyWindowVisibility(): void {
    const visible = document.visibilityState === 'visible'
    for (const inst of this.instances.values()) {
      if (inst.disposed) continue
      // A deferred pane has already given its context back and must not be
      // handed one now just because the window came back.
      this.setRenderer(inst, visible && !inst.deferred)
    }
  }

  /**
   * Gives a pane a GPU context, or takes it away.
   *
   * WebGL is a large speedup for a terminal that is *being looked at* and pure
   * cost for one that is not — and it is not a cost that stays still. Chromium
   * allows a limited number of live WebGL contexts, around sixteen; past that
   * it forcibly loses the oldest ones. So a session that visits twenty panes
   * used to sit in a permanent cycle of creating contexts, having them taken
   * away, and disposing them, with the driver churning through video memory the
   * whole time. On this machine that ended in a `VIDEO_MEMORY_MANAGEMENT_INTERNAL`
   * bugcheck, which is what prompted looking.
   *
   * A deferred pane renders nothing, so it needs no renderer. Handing the
   * context back on the way out means the number of live contexts is the number
   * of panes on screen — one to four — rather than every pane ever opened.
   *
   * Losing the addon is not losing the pane: xterm falls back to its DOM
   * renderer, which draws the same thing more slowly, and the buffer is
   * untouched either way.
   */
  private setRenderer(inst: Instance, wanted: boolean): void {
    // Translucency and WebGL are mutually exclusive — see `applySettings` — and
    // that decision wins over this one.
    const allowed = wanted && !isTranslucent(store.settings)

    if (!allowed && inst.webgl) {
      const webgl = inst.webgl
      inst.webgl = null
      releaseWebgl(webgl)
      return
    }
    if (allowed && !inst.webgl && !inst.disposed) {
      try {
        const webgl = new WebglAddon()
        // Null it as well as dispose it, or the pane believes it still has a
        // renderer it no longer has and never asks for another.
        webgl.onContextLoss(() => {
          if (inst.webgl === webgl) inst.webgl = null
          releaseWebgl(webgl)
        })
        inst.term.loadAddon(webgl)
        inst.webgl = webgl
      } catch {
        inst.webgl = null // the DOM renderer is fine
      }
    }
  }

  private wake(inst: Instance): void {
    inst.deferred = false
    this.setRenderer(inst, true)
    // Back to the full depth for whatever it prints from here. What was already
    // discarded is gone — see `trimHidden` — but nothing further is lost.
    if (inst.term.options.scrollback !== store.settings.scrollback) {
      try {
        inst.term.options.scrollback = store.settings.scrollback
      } catch {
        /* a pane mid-teardown */
      }
    }
    if (!inst.pending.length) return

    const { text: backlog, truncated } = drainPending(inst)

    if (truncated) {
      inst.term.write('\r\n\x1b[38;5;244m── earlier output trimmed ──\x1b[0m\r\n')
    }
    inst.term.write(backlog)
  }

  closeMany(paneIds: string[]): void {
    for (const id of paneIds) this.close(id)
  }

  isBusy(paneId: string): Promise<boolean> {
    return backend().pty.isBusy(paneId)
  }

  /** True if any pane of the tab is mid-command. */
  async tabIsBusy(tab: TerminalTabState): Promise<boolean> {
    const shells = tab.panes.filter(isTerminalPane)
    const results = await Promise.all(shells.map((p) => this.isBusy(p.id)))
    return results.some(Boolean)
  }

  // ------------------------------------------------------------------ search

  private activeInstance(): Instance | null {
    const paneId = store.activeTab?.activePaneId
    return paneId ? (this.instances.get(paneId) ?? null) : null
  }

  /** Told where the find bar's current match is, and how many there are. */
  findResults: ((index: number, count: number) => void) | null = null

  /**
   * Every match marked and the current one stronger, and the overview ruler
   * marked too, so a match off screen is visible as a tick beside the
   * scrollbar. Colours must be #RRGGBB for xterm: the same amber as every other
   * match in the app, which reads on any theme.
   */
  private static readonly FIND_LOOK = {
    matchBackground: '#5c4614',
    matchBorder: '#8a6a1e',
    matchOverviewRuler: '#d29922',
    activeMatchBackground: '#d29922',
    activeMatchBorder: '#ffd56a',
    activeMatchColorOverviewRuler: '#ffd56a',
  }

  /**
   * `typing` keeps the match it is on while the query grows, the way a find
   * box does; Enter moves on.
   */
  findNext(query: string, typing = false): boolean {
    const inst = this.searchedInstance()
    return inst?.search.findNext(query, { incremental: typing, decorations: TerminalManager.FIND_LOOK }) ?? false
  }

  findPrevious(query: string): boolean {
    return this.searchedInstance()?.search.findPrevious(query, { decorations: TerminalManager.FIND_LOOK }) ?? false
  }

  /**
   * Clears the marks wherever they were drawn. Not only the active pane: the
   * find bar stays open while you click into another pane or tab, and the one
   * searched kept every amber mark until somebody searched it again.
   */
  clearSearch(): void {
    for (const inst of this.searched) {
      if (!inst.disposed) inst.search.clearDecorations()
    }
    this.searched.clear()
    this.activeInstance()?.search.clearDecorations()
  }

  /** Panes the find bar has drawn marks in since it last cleared them. */
  private readonly searched = new Set<Instance>()

  private searchedInstance(): Instance | null {
    const inst = this.activeInstance()
    if (inst) this.searched.add(inst)
    return inst
  }

  /**
   * Whether the focused pane runs a full-screen program. Its buffer is then one
   * screenful with nothing above it — the program keeps its own scrolling.
   */
  activeIsFullScreen(): boolean {
    return this.activeInstance()?.term.buffer.active.type === 'alternate'
  }

  clearScrollback(): void {
    const inst = this.activeInstance()
    if (!inst) return
    inst.term.clear()
  }

  // ---------------------------------------------------------------- settings

  applySettings(settings: Settings): void {
    const theme = xtermTheme(settings)
    const translucent = isTranslucent(settings)

    for (const inst of this.instances.values()) {
      inst.term.options.fontFamily = settings.fontFamily
      inst.term.options.fontSize = settings.fontSize
      inst.term.options.lineHeight = settings.lineHeight
      inst.term.options.cursorBlink = settings.cursorBlink
      inst.term.options.cursorStyle = settings.cursorStyle
      inst.term.options.scrollback = settings.scrollback
      inst.term.options.allowTransparency = translucent
      inst.term.options.theme = theme

      // Swap renderers when translucency changes: WebGL can't draw a
      // see-through background, the DOM renderer can. Only for a pane that is
      // on screen, which is the rule `setDeferred` and `applyWindowVisibility`
      // keep everywhere else: this runs on every zoom step, every settings
      // change and every theme preview, and handing a context to every hidden
      // pane each time undid the whole point of taking them away.
      if (!inst.disposed) this.setRenderer(inst, !inst.deferred && document.visibilityState === 'visible')
    }
    this.applyBackdrop(settings)
    this.fitAll()
  }

  /** Paints the gutter around the grid, carrying the theme's alpha. */
  applyBackdrop(settings: Settings): void {
    this.host.style.background = terminalBackdrop(settings)
  }

  adjustFontSize(delta: number): void {
    const next = Math.max(8, Math.min(32, store.settings.fontSize + delta))
    store.updateSettings({ fontSize: next })
    this.applySettings(store.settings)
  }

  get mountedTab(): string | null {
    return this.mountedTabId
  }
}

/** The hover text on a pane header's status dot. */
function paneStateTitle(indicator: string, paneId: string): string {
  return indicator === 'blocked'
    ? (store.paneAgent(paneId)?.blockedReason ?? 'Waiting for you')
    : indicator === 'working'
      ? 'Agent working'
      : 'Producing output'
}

/**
 * Disposes a WebGL addon and hands its context straight back to the driver.
 *
 * Disposing the addon removes its canvas but does not end the context: that
 * waits for the garbage collector, which is in no hurry, and until then the
 * context's textures and buffers stay allocated in the GPU process. With a
 * dozen panes coming and going over a couple of days that added up to
 * gigabytes. `WEBGL_lose_context` is the one way a page can say "done with
 * this" outright.
 *
 * The context is not on the addon's public surface, so it is read off its
 * renderer — `_renderer._gl`, a private field that survives the addon's build
 * unrenamed. Read defensively: if a future version moves it, this quietly does
 * what it did before, which is dispose and wait. Taken before the dispose and
 * lost after it, so the addon's own `webglcontextlost` listener is already gone
 * and nothing mistakes this for a driver reset.
 */
function releaseWebgl(webgl: WebglAddon): void {
  let gl: WebGLRenderingContext | WebGL2RenderingContext | null = null
  try {
    const candidate = (webgl as unknown as { _renderer?: { _gl?: unknown } })._renderer?._gl
    if (
      (typeof WebGL2RenderingContext !== 'undefined' && candidate instanceof WebGL2RenderingContext) ||
      (typeof WebGLRenderingContext !== 'undefined' && candidate instanceof WebGLRenderingContext)
    ) {
      gl = candidate
    }
  } catch {
    gl = null
  }
  try {
    webgl.dispose()
  } catch {
    /* already gone */
  }
  try {
    if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext()
  } catch {
    /* nothing more to give back */
  }
}

/** The workspace a pane belongs to, for the panes that need to know. */
function workspaceIdOf(paneId: string): string {
  return store.workspaceOfPane(paneId)?.id ?? ''
}

/**
 * Ctrl+scroll zooms the pane under the pointer.
 *
 * Capture phase, and this is the whole reason the terminal's own version of
 * this exists too: a scrollable pane stops a wheel event it can act on, so a
 * listener waiting on the way back up never runs. Capturing means the gesture
 * is claimed before anything inside gets to swallow it.
 *
 * `passive: false` so `preventDefault` sticks — without it the page itself
 * zooms underneath, which is the browser's default for Ctrl+wheel and is the
 * one thing that must not happen inside an app that is already a web page.
 */
export function attachZoomWheel(element: HTMLElement, zoom: PaneZoom): void {
  element.addEventListener(
    'wheel',
    (e) => {
      if (!isPrimary(e)) return
      e.preventDefault()
      e.stopPropagation()
      if (e.deltaY === 0) return
      zoom.step(e.deltaY < 0 ? 'in' : 'out')
    },
    { passive: false, capture: true }
  )
}

// ------------------------------------------------------------------ job strip

/** What a row would draw, as a string — so an unchanged row is not redrawn. */
function jobSignature(row: JobRow): string {
  return [row.id, row.title, row.state, row.indeterminate ? 'ind' : barWidth(row), pctText(row), row.count, row.elapsed, row.eta, row.note].join('|')
}

/** The bar's fill to a tenth of a percent: finer than a pixel, coarser than noise. */
function barWidth(row: JobRow): string {
  return row.pct === undefined ? '' : `${Math.max(0, Math.min(100, row.pct)).toFixed(1)}%`
}

/**
 * Rounded down while running, so a job at 99.6% does not read "100%" while it
 * is still going — the one number on the strip a person acts on.
 */
function pctText(row: JobRow): string {
  if (row.pct === undefined) return ''
  return `${row.state === 'done' ? Math.round(row.pct) : Math.floor(row.pct)}%`
}

function cell(className: string, text: string, title?: string): HTMLSpanElement {
  const el = document.createElement('span')
  el.className = className
  el.textContent = text
  if (title) el.title = title
  return el
}

/**
 * The bar itself. A job that counts without a total has no fraction, and gets
 * an empty track rather than a fill the app made up. One that said it cannot
 * tell how far it is gets a band moving along the track instead: it did say it
 * is working, which an empty track would not.
 */
function jobBar(row: JobRow): HTMLSpanElement {
  const track = cell('pane-jobs__bar', '')
  if (row.indeterminate) {
    track.classList.add('indeterminate')
    // Phased off the clock, so a redraw does not restart the sweep.
    track.style.setProperty('--sweep-delay', `-${Date.now() % SWEEP_MS}ms`)
    return track
  }
  const fill = cell('pane-jobs__fill', '')
  fill.style.width = barWidth(row) || '0%'
  track.appendChild(fill)
  return track
}

/** One pass of the indeterminate band. Must match `job-sweep` in styles.css. */
const SWEEP_MS = 1400

/** What sits after the numbers: the time left, or why there is none. */
function jobOutcome(row: JobRow): string {
  if (row.state === 'failed') return `failed: ${row.note ?? ''}`.replace(/: $/, '')
  if (row.state === 'done') return `done in ${row.elapsed}`
  if (row.state === 'stale') return row.note ?? ''
  if (row.state === 'paused') return 'paused'
  if (row.state === 'error') return 'error'
  return row.eta ?? ''
}

/** The collapsed strip: the first row, and how many more there are. */
function jobSummaryElement(rows: JobRow[]): HTMLDivElement {
  const row = rows[0]
  const line = document.createElement('div')
  line.className = 'pane-jobs__line'
  line.dataset.state = row.state
  line.appendChild(cell('pane-jobs__title', row.title, row.note))
  line.appendChild(jobBar(row))
  line.appendChild(cell('pane-jobs__pct', pctText(row) || row.count || ''))
  line.appendChild(cell('pane-jobs__outcome', jobOutcome(row)))
  if (rows.length > 1) {
    // Coloured by the worst of the rest, so a failure behind a running job is
    // not hidden by the line choosing to talk about something else.
    const rest = rows.slice(1)
    const more = cell('pane-jobs__more', `+${rest.length} more`)
    const worst = rest.find((r) => r.state === 'failed') ?? rest.find((r) => r.state === 'stale')
    if (worst) more.dataset.state = worst.state
    line.appendChild(more)
  }
  line.appendChild(cell('pane-jobs__toggle', '\u25b8'))
  return line
}

/** One row of the open strip. Cells line up across rows through the parent grid. */
function jobRowElement(row: JobRow, toggle: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = 'pane-jobs__row'
  el.dataset.state = row.state
  el.appendChild(cell('pane-jobs__title', row.title, row.title))
  el.appendChild(jobBar(row))
  el.appendChild(cell('pane-jobs__pct', pctText(row)))
  el.appendChild(cell('pane-jobs__count', row.count ?? ''))
  el.appendChild(cell('pane-jobs__elapsed', row.elapsed, 'Elapsed'))
  el.appendChild(
    cell(
      'pane-jobs__outcome',
      row.state === 'running' ? (row.eta ?? '') : row.state,
      row.state === 'running' && row.eta ? 'Estimated from how fast it has been going' : undefined
    )
  )
  el.appendChild(cell('pane-jobs__note', row.note ?? '', row.note))
  el.appendChild(cell('pane-jobs__toggle', toggle))
  return el
}

/**
 * The columns and rows that fit inside a pane's padding.
 *
 * Not the fit addon's own answer: it measures the pane with `getComputedStyle`
 * height, which under this app's `box-sizing: border-box` already includes the
 * padding, and subtracts only the padding of xterm's own element. So the
 * padding the blocked bar and the jobs strip are drawn into was counted as
 * room for rows, and the last rows of the terminal — the prompt — ran under
 * them. Same arithmetic otherwise: whole cells, and the scrollbar's width kept
 * clear on the right.
 */
function paneGrid(inst: Instance): { cols: number; rows: number } | undefined {
  const cell = (inst.term as any)._core?._renderService?.dimensions?.css?.cell
  if (!cell || !cell.width || !cell.height) return undefined
  const style = getComputedStyle(inst.element)
  const px = (name: string) => parseFloat(style.getPropertyValue(name)) || 0
  const outer = style.boxSizing === 'border-box'
  const height =
    px('height') - (outer ? px('padding-top') + px('padding-bottom') + px('border-top-width') + px('border-bottom-width') : 0)
  const width =
    px('width') - (outer ? px('padding-left') + px('padding-right') + px('border-left-width') + px('border-right-width') : 0)
  const scrollbar = inst.term.options.scrollback === 0 ? 0 : inst.term.options.overviewRuler?.width || 14
  return {
    cols: Math.max(2, Math.floor((width - scrollbar) / cell.width)),
    rows: Math.max(1, Math.floor(height / cell.height)),
  }
}
