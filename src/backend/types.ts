import type { PowerLockState } from '../shared/powerLock'
import type { PullRequestStatus } from '../shared/pullRequest'
import type { BreakOutcome, BreakPosture, BreakRecord, BreakState } from '../shared/moveBreaks'
import type {
  AppWindowKind,
  OpenWindowRequest,
  WindowPlacement,
  StateRevision,
  WindowInfo,
  WindowTarget,
} from '../shared/types'
import type { PlatformKind } from '../shared/platform'
import type { ConversationFind } from '../shared/conversationSearch'
import type { SshHost } from '../shared/ssh'
import type { WslAction } from '../shared/wsl'
import type {
  FileEntry,
  GitStatusMap,
  PaneAgentState,
  PaneStatus,
  PtyExit,
  PtyOutput,
  ShellProfile,
  SpawnRequest,
  TerminalAlert,
  TerminalMeta,
  SearchHit,
  ProcessInfo,
  AttachableWindow,
  ExternalApp,
  ExternalAppSync,
  RunningApp,
  SystemStats,
  UsageReport,
  TokenReport,
  TurnIndex,
  OpenViewRequest,
  SharedTokens,
  TokenPublishEntry,
  SessionHostInfo,
  AgentConfigInfo,
  Worktree,
  SpaceCompressor,
  SpaceGitInfo,
  SpaceReport,
  SpaceResult,
  BackgroundFetch,
  HistoryEntry,
  VaultEntry,
  RepoStatus,
  Commit,
  Branch,
  ChangedFile,
  GitResult,
  GitProgress,
  SendSize,
  CrossPaneDecision,
  CrossPaneRequest,
  HistoryFilter,
  HostTool,
  CryptoReading,
  WeatherReading,
  WeatherRequest,
  LatestReleaseResult,
  Relay,
  RelayPublishEntry,
  TimeSpan,
  ClipboardImage,
} from '../shared/types'

/**
 * What a host can do that another might not.
 *
 * Every runtime used to be able to do everything, and the seam was the better
 * for it — a feature either existed in both or did not exist. An embedded
 * browser was the first thing that genuinely could not be levelled, which is
 * why this exists at all: Electron has `<webview>`, a real DOM element that
 * inherits the split layout for free, and the two runtimes that could not
 * match it were both eventually dropped over it. Wails had no second webview;
 * Tauri had one the OS composited *over* the window, with no z-order, so it
 * hid whenever a menu or a toast was up.
 *
 * There is one runtime now, so nothing here currently varies. It stays because
 * the alternative is components reaching for Electron directly, and that is the
 * thing that would actually make a future runtime impossible rather than merely
 * a piece of work.
 */
export interface Capabilities {
  /**
   * How this host can show a web page in a pane, if at all.
   *
   * - `dom` — an element in our own document (Electron's `<webview>`). It is
   *   laid out, clipped, hidden and stacked by the same CSS as everything else,
   *   so a browser pane needs no special handling anywhere.
   * - `null` — no second webview exists here, and the pane kind is not offered.
   *   The Rust host reports this until a child webview window can be positioned
   *   over the layout, which is a different problem from an element in it.
   */
  browser: 'dom' | null

  /**
   * Whether this host can render a document — a PDF — inside a pane.
   *
   * Same shape of fact as `browser`, and true for the same kind of reason: the
   * Electron host has an engine with a PDF viewer in it and a scheme to feed
   * it (`main/docProtocol.ts`), and the Rust host does not yet. The reader pane
   * still opens a PDF either way; where this is false it says so and offers the
   * system viewer, rather than the tab not existing.
   */
  documents: boolean

  /**
   * Which OS the host is running on.
   *
   * Here rather than sniffed from the user agent, because the renderer has no
   * business guessing and both hosts already know the answer for certain.
   * `shared/platform.ts` turns it into the actual decisions — which modifier is
   * the app's, how a shortcut is written, whether the opacity slider has
   * anything to do — so this stays a fact rather than a policy.
   */
  platform: PlatformKind
}

/**
 * Everything the UI needs from its host runtime.
 *
 * The renderer talks only to this interface, so the same components run on
 * any host. Adding a runtime means writing one file that satisfies
 * this contract — no component changes.
 *
 * Persisted state crosses this boundary as opaque JSON: the renderer owns the
 * schema and normalises on load, so a host process never needs to understand
 * (or accidentally truncate) the document.
 */
/** One entry in a native file dialog's type list. */
export interface FileFilter {
  name: string
  /** Without the dot, as the platform dialogs want them. `*` means anything. */
  extensions: string[]
}

/**
 * Several windows on one document. Only where the host can open more than one
 * — absent, the app is the single window it always was.
 */
export interface WindowsBackend {
  /** This window's id: `main`, or the id main gave it. */
  readonly id: string
  readonly kind: AppWindowKind
  /** The document with the revision it is at. */
  loadState(): Promise<StateRevision>
  /** A save, naming the revision it was built on so main can merge it. */
  saveState(doc: unknown, baseRev: number): Promise<void>
  saveStateSync(doc: unknown, baseRev: number): void
  /** Every new revision, this window's own saves included. */
  onState(cb: (next: StateRevision) => void): () => void

  list(): Promise<WindowInfo[]>
  onChanged(cb: (windows: WindowInfo[]) => void): () => void
  /** Opens a window and returns its id, or null. */
  open(request: OpenWindowRequest): Promise<string | null>
  moveTabs(tabIds: string[], to: string): Promise<boolean>
  /**
   * Tabs dragged out of their window and dropped on the desktop at a screen
   * point: into the window on that monitor, or a new window there.
   */
  dropAt(tabIds: string[], at: WindowPlacement, workspaceId?: string): Promise<string | null>
  /** A whole workspace into another window: listed there, with every tab. */
  moveWorkspace(workspaceId: string, to: string): Promise<boolean>
  focus(id: string, target?: WindowTarget): Promise<boolean>
  /** Another window asked this one to show something. */
  onTarget(cb: (target: WindowTarget) => void): () => void
  /** Panes and workspaces looked at here, so the other windows stop flagging them. */
  seen(seen: { panes: string[]; workspaces: string[] }): void
  onSeen(cb: (seen: { panes: string[]; workspaces: string[] }) => void): () => void
  /** Every live pane's status, for a window that missed the ones already sent. */
  statuses(): Promise<PaneStatus[]>
}

/**
 * Movement breaks, which main keeps the clock for so every window shows the
 * same break. See `shared/moveBreaks.ts`.
 */
export interface BreaksBackend {
  state(): Promise<BreakState>
  onChange(cb: (state: BreakState) => void): () => void
  /** False when refused — a countdown not finished yet. */
  finish(outcome: BreakOutcome): Promise<boolean>
  snooze(): Promise<boolean>
  /** Switch to a standing or a seated exercise; the countdown carries on. */
  lean(posture: BreakPosture): Promise<void>
  /** A different exercise than the one on offer. */
  another(): Promise<void>
  now(): Promise<void>
  today(): Promise<BreakRecord[]>
  /** You stopped — switched workspace. A break waiting for a pause comes up. */
  pause(): Promise<void>
  /** A test notification to the phone through ntfy. Null when it was accepted, or why not. */
  phoneTest?(target: string): Promise<string | null>
}

export interface Backend {
  /** Which runtime answered. One per entry point — see `src/renderer/entry.*`. */
  readonly name: 'electron'
  readonly capabilities: Capabilities
  /** See `WindowsBackend`. Absent on a host with one window. */
  readonly windows?: WindowsBackend
  /** See `BreaksBackend`. Absent where the host cannot tell whether anyone is at the machine. */
  readonly breaks?: BreaksBackend

  loadState(): Promise<unknown>
  saveState(state: unknown): Promise<void>
  /** Saves synchronously, for the moment the window is closing. See preload. */
  saveStateSync(state: unknown): void
  /** Fires when another ia_workspaces instance writes the shared workspace file. */
  onExternalStateChange(cb: (state: unknown) => void): () => void

  listShells(): Promise<ShellProfile[]>
  pickFolder(defaultPath?: string): Promise<string | null>
  /**
   * Native Save As, for writing a workspace file. Returns the chosen path, or
   * null when the dialog was dismissed.
   *
   * The host owns the dialog rather than the renderer choosing a folder and
   * building a name, because only the host can offer the overwrite warning and
   * the file-type filter people expect from one.
   */
  /**
   * Native Save As.
   *
   * `filters` names the file type being saved. Without it the dialog offers
   * workspace files, which is right for "Save all workspaces" and wrong for
   * everything else — a canvas offered as `.json` is the dialog telling the
   * user the wrong thing about their own document.
   */
  pickSaveFile(opts: {
    title: string
    defaultName: string
    filters?: FileFilter[]
  }): Promise<string | null>
  /**
   * Native Open.
   *
   * `anyFile` picks the filter: without it the dialog offers workspace files,
   * which is what "Load workspaces…" wants and exactly what the editor does
   * not — an editor that will not show you a `.ts` is not an editor.
   */
  pickOpenFile(opts: { title: string; anyFile?: boolean; filters?: FileFilter[] }): Promise<string | null>
  /** Default folder for a workspace created without picking one. */
  homeDir(): Promise<string>
  /**
   * The running app's version, as shipped.
   *
   * Comes from the host rather than from a constant compiled into the renderer:
   * the build already carries it — Electron from package.json, another host from the
   * executable's own metadata — and a second copy would be the one that goes
   * stale.
   */
  appVersion(): Promise<string>
  /**
   * The newest published release on GitHub, or null before there is one.
   *
   * Asked of the host because the renderer's CSP allows no outbound request.
   * What to *do* about the answer — whether it is newer, whether it is worth a
   * toast — stays in `renderer/updates.ts`.
   */
  latestRelease(): Promise<LatestReleaseResult>
  /**
   * The path of a file dropped in from outside the app, or '' if this runtime
   * cannot say.
   *
   * A drag from our own file tree carries its path in the drag data and needs
   * none of this. A drag from Explorer carries a `File`, and getting a location
   * out of one is host-specific: Electron has `webUtils`, while another window
   * runs with `dragDropEnabled: false` so that dragging tabs and panes works,
   * which leaves the webview handling OS drops and it does not expose paths.
   * Callers must have a way through that does not depend on this.
   */
  pathForFile(file: File): string
  /** Current git branch for a folder, or undefined outside a repo. */
  gitBranch(cwd: string): Promise<string | undefined>
  /** A browser pane saying which page is its own, so agents can drive it (`iaw browser`). */
  browserBind?(paneId: string, guestId: number): void
  /** A page in a browser pane asked for a new tab; `guestId` is its WebContents. */
  onBrowserNewTab?(cb: (p: { guestId: number; url: string; background: boolean }) => void): () => void
  /** An agent asking about a browser pane's tabs, and the answer (see `shared/browserTabs.ts`). */
  onBrowserTabs?(cb: (req: import('../shared/browserTabs').BrowserTabsRequest) => void): () => void
  browserTabsReply?(reply: import('../shared/browserTabs').BrowserTabsReply): void
  /** Copies the image at that point of a browser pane's page (the page menu's Copy image). */
  browserCopyImage?(guestId: number, x: number, y: number): void
  /** Tasks agents suggested and nobody has started or dismissed. */
  suggestions?(): Promise<import('../shared/suggestedTask').SuggestedTask[]>
  /** Takes one off the list; false when another window already had. */
  takeSuggestion?(id: string): Promise<boolean>
  onSuggestions?(
    cb: (s: { items: import('../shared/suggestedTask').SuggestedTask[]; added?: import('../shared/suggestedTask').SuggestedTask }) => void
  ): () => void
  /** The copies of a project's files from before each prompt (see `main/turnFiles.ts`). */
  turnFiles?: {
    list(paneId: string): Promise<import('../shared/turnFiles').TurnCopy[]>
    detail(id: string): Promise<import('../shared/turnFiles').TurnDetail | null>
    diff(id: string, file: string): Promise<string>
    undo(id: string, files: string[]): Promise<import('../shared/turnFiles').UndoResult>
    /** A prompt of that pane ended, or was undone. */
    onChange(cb: (paneId: string) => void): () => void
  }
  /** Keys and passwords agents are asking for (see `main/secretBox.ts`). */
  secrets?: {
    list(): Promise<import('../shared/secretRequest').SecretRequest[]>
    /** Null when it was handed over, otherwise what went wrong. */
    save(id: string, value: string): Promise<string | null>
    decline(id: string): Promise<void>
    onChange(
      cb: (s: { items: import('../shared/secretRequest').SecretRequest[]; added?: import('../shared/secretRequest').SecretRequest }) => void
    ): () => void
  }
  /** A picture of that part of a page (in the page's pixels), as a file's path. */
  browserPicture?(guestId: number, rect: { x: number; y: number; width: number; height: number }): Promise<string | null>
  /** A download from a browser pane's page started, moved on or ended (see `main/browserDownloads.ts`). */
  onBrowserDownload?(cb: (d: import('../shared/browserTabs').BrowserDownloadInfo) => void): () => void
  /** A button in a browser pane's downloads list. */
  browserDownloadAction?(id: number, action: import('../shared/browserTabs').BrowserDownloadAction): void
  /** A browser pane's page seen as another device, or as itself again with null (see `main/browserEmulation.ts`). */
  browserEmulate?(guestId: number, spec: { width: number; height: number; mobile: boolean; label: string | null } | null): void
  /** An agent wants a browser pane whose page was never made (its tab not looked at since the app started). */
  onBrowserWake?(cb: (paneId: string) => void): () => void
  /** Which device a pane's page is being seen as, whoever set it. */
  onBrowserEmulation?(cb: (e: import('../shared/devices').BrowserEmulationInfo) => void): () => void
  /** The pull request for `branch`, from the GitHub CLI, or null. Cached for minutes. See `main/pullRequest.ts`. */
  gitPullRequest(cwd: string, branch: string): Promise<PullRequestStatus | null>
  /** Directory listing for the file tree, folders first. */
  readDir(dir: string, showHidden: boolean): Promise<FileEntry[]>
  /**
   * Every image at or beneath a folder, flat, for the images pane.
   *
   * Distinct from `readDir` because the recursive case is not the renderer's to
   * assemble: walking a deep tree a directory at a time is thousands of round
   * trips for a result that is mostly discarded. `truncated` reports that a
   * ceiling was hit, so the pane can say it is showing part of a folder rather
   * than implying it is all of one.
   */
  /**
   * Every file under a folder whose name ends one of `suffixes`, sorted.
   *
   * For "which of these does this project have" — the canvases, and whatever
   * asks the same question next. Capped, and the walk skips `.git`,
   * `node_modules` and their kind.
   */
  listByExtension(dir: string, suffixes: string[]): Promise<string[]>
  listImages(
    dir: string,
    recursive: boolean,
    showHidden: boolean
  ): Promise<{ files: FileEntry[]; truncated: boolean }>
  /**
   * A URL an `<img>` can load for a file on disk.
   *
   * Pure string building, and synchronous, because the alternative shapes the
   * whole pane: an async call per image would mean a gallery that renders in
   * two passes and re-flows as the URLs arrive. What scheme this produces is
   * the host's business — `imageProtocol.ts` explains why it is not `file:`.
   *
   * `version` — the file's modification time — makes a changed file a
   * different URL, which is the only thing that makes an `<img>` load it again.
   */
  imageUrl(path: string, version?: number): string
  /** A file as UTF-8 text. Rejects folders, oversized files and binaries. */
  readText(path: string): Promise<string>
  /**
   * Modification time and size, for noticing that something else wrote to a
   * file an editor is holding open. Null if it is not there, or is a folder.
   *
   * Cheap on purpose: this is polled per open editor for as long as the app
   * runs, so it must not read the file to answer.
   */
  fileStamp(path: string): Promise<{ mtime: number; size: number } | null>
  /**
   * A file as raw bytes, for the hex view — the one pane whose whole job is the
   * things `readText` refuses.
   *
   * Base64 because it crosses an IPC boundary that is JSON on two of the three
   * hosts. Large files are cut short rather than refused: the first megabyte of
   * an executable is exactly what someone opening one in hex wants to see, and
   * `size` is reported so the view can say what it is not showing.
   */
  readBytes(path: string): Promise<{ base64: string; size: number; truncated: boolean }>
  /**
   * Overwrites bytes in place, at an offset, without touching the rest.
   *
   * A patch rather than a whole-file write, and that is the whole point: the
   * hex view only ever loads the front of a large file, so writing back what it
   * holds would truncate everything it never read. Nothing here can change a
   * file's length.
   */
  patchBytes(path: string, offset: number, base64: string): Promise<void>
  /** Unified diff against HEAD. Empty path means the whole working tree. */
  gitDiff(cwd: string, path: string, untracked: boolean): Promise<string>
  /**
   * Unified diff between two arbitrary files. Neither has to be tracked, or
   * inside a repository at all.
   */
  compareFiles(left: string, right: string): Promise<string>
  /** Literal-string search beneath a folder. Honours .gitignore in a repo. */
  search(cwd: string, query: string, caseSensitive: boolean): Promise<SearchHit[]>
  /** Everything running under this app's panes, with its listening ports. */
  processes(): Promise<ProcessInfo[]>

  /**
   * GUI programs a workspace owns — launched here, and their windows shown,
   * hidden or snapped to a pane as you move between workspaces.
   *
   * `supported` is the gate every menu checks: this is `user32` underneath and
   * there is no portable equivalent, so on a host that cannot do it the answer
   * is false and the feature is simply not offered. A host that has not ported
   * the channels at all rejects instead, which callers read the same way.
   */
  apps: {
    supported(): Promise<boolean>
    launch(app: ExternalApp, workspaceId: string, cwd: string): Promise<number | null>
    /** Stop managing it. The window is left exactly where it is, and shown. */
    release(appId: string): Promise<void>
    sync(request: ExternalAppSync): Promise<void>
    running(): Promise<RunningApp[]>
    /** Why the feature is off here, in one line, or empty when it is on. */
    reason(): Promise<string>
    /** Every window on screen, for the picker that binds one to a workspace. */
    attachable(): Promise<AttachableWindow[]>
    /** Binds one open window to a workspace. False when it is already bound. */
    attach(app: ExternalApp, workspaceId: string, hwnd: string, pid: number): Promise<boolean>
    /** Everything back on screen, whatever workspace it belongs to. */
    showAll(): Promise<void>
  }
  /**
   * What is holding the shells, and which ones it holds.
   *
   * Includes sessions no pane in this window claims — the ones left behind by
   * a workspace removed while the app was closed. They are invisible
   * otherwise, and a shell nobody can see is a shell nobody can end.
   */
  sessionHost(): Promise<SessionHostInfo>
  /**
   * Hook installers for agents other than Claude Code.
   *
   * The agent protocol takes no tool name and never did — `iaw notify` learns
   * which pane it is in from the environment, not from the caller. This is what
   * makes that a fact rather than a claim: a second installer, with nothing
   * agent-specific in it beyond the event names.
   */
  /**
   * Every command line submitted in any pane, newest first, deduplicated.
   *
   * Collected for free from the `133;E` marker the shell integration already
   * emits — the app was recording the most recent one per pane so a restored
   * agent pane could be resumed, and this simply keeps more of them.
   */
  commandHistory(): Promise<HistoryEntry[]>
  /**
   * Forgets a recorded command, in every folder unless one is named. Returns
   * how many entries went.
   */
  forgetCommand(command: string, cwd?: string): Promise<number>
  /** Your answer to a pane asking to act on another. */
  answerControlApproval(id: string, decision: CrossPaneDecision): Promise<void>

  /**
   * Transcripts of panes that have been closed.
   *
   * Plain text files, so nothing new is needed to use them: the editor pane
   * opens one, and the search pane searches the whole folder. Written at the
   * one moment the content would otherwise be discarded — closing a pane, which
   * is also the moment its scrollback buffer is deleted.
   */
  vault: {
    list(): Promise<VaultEntry[]>
    /** The folder they live in — point the search pane at it. */
    folder(): Promise<string>
  }

  /**
   * Git worktrees, for running an agent per branch.
   *
   * No new concept in the workspace model: a worktree is a workspace whose
   * folder happens to be one, so the file tree, changes pane, search and branch
   * display all work on it already. Only making one and cleaning one up need a
   * host.
   */
  worktrees: {
    list(cwd: string): Promise<Worktree[]>
    /** The worktree containing this folder, or null. Never the main checkout. */
    at(cwd: string): Promise<Worktree | null>
    add(
      cwd: string,
      branch: string,
      dir: string
    ): Promise<{ ok: boolean; path?: string; created?: boolean; error?: string }>
    /** Refused when the checkout is dirty unless `force`; the error says why. */
    remove(cwd: string, dir: string, force: boolean): Promise<{ ok: boolean; error?: string }>
    /** A sibling folder named for the branch, or null outside a repository. */
    suggest(cwd: string, branch: string): Promise<string | null>
  }

  /**
   * The git panes' surface: reading where a repository stands, and the three
   * steps that move work along it.
   *
   * Separate from the older `gitStatus` and `gitDiff` above, which stay because
   * the file tree's change markers and the compare pane want exactly what they
   * already return and nothing more. What is here is what a pane offering to
   * *change* something needs: staged and unstaged told apart, ahead and behind
   * counted, and every operation reporting git's own message when it says no.
   *
   * Nothing in here can destroy work. There is no discard, no hard reset and no
   * force push, deliberately — see `src/main/git.ts`.
   */
  git: {
    /** Branch, ahead/behind, and every changed file, from one call. */
    repoStatus(cwd: string): Promise<RepoStatus>
    /**
     * How many changes the folder has seen, counted by a watch rather than by
     * git; -1 when this platform or folder cannot be watched. Asking is cheap.
     */
    touched(root: string): Promise<number>
    /** Saves across every branch, newest first, for the picture. */
    history(cwd: string, limit?: number, filter?: HistoryFilter): Promise<Commit[]>
    branches(cwd: string): Promise<Branch[]>
    /** One file's changed lines, from whichever of the three places it is in. */
    fileDiff(cwd: string, repoPath: string, opts: { picked?: boolean; untracked?: boolean }): Promise<string>
    /** Everything picked, as one patch: exactly what the next save will hold. */
    pickedDiff(cwd: string): Promise<string>
    commitDiff(cwd: string, sha: string, repoPath?: string): Promise<string>
    commitFiles(cwd: string, sha: string): Promise<ChangedFile[]>
    /** Picks files for the next save. Empty picks everything changed. */
    pick(cwd: string, paths: string[]): Promise<GitResult>
    /** Takes them back out. Never touches a file on disk. */
    unpick(cwd: string, paths: string[]): Promise<GitResult>
    save(cwd: string, message: string): Promise<GitResult>
    /** The one operation that leaves this machine. */
    send(cwd: string): Promise<GitResult>
    /** What `send` would upload, worked out before anything is sent. Null when there is nothing to tell. */
    sendSize(cwd: string): Promise<SendSize | null>
    /** Stops a push or fetch part-way. Returns whether one was running. */
    stop(cwd: string): Promise<boolean>
    /** Looks at what is new on GitHub without touching anything here. */
    peek(cwd: string): Promise<GitResult>
    bringIn(cwd: string): Promise<GitResult>
    goTo(cwd: string, branch: string): Promise<GitResult>
    startBranch(cwd: string, name: string): Promise<GitResult>
    /**
     * Picks or unpicks exactly the lines in a patch the renderer cut down.
     * `--cached` either way, so no file on disk is touched.
     */
    applyLines(cwd: string, patch: string, direction: 'pick' | 'unpick'): Promise<GitResult>
    /** Undoes the last save and keeps every file (`reset --soft`). Never `--hard`. */
    undoLastSave(cwd: string): Promise<GitResult>
    /** Puts what is picked into the save that already exists. Refused once sent. */
    amend(cwd: string, message: string): Promise<GitResult>
    /** Undoes one save by making a new one that puts it back. Safe at any age. */
    revert(cwd: string, sha: string): Promise<GitResult>
    tag(cwd: string, sha: string, name: string): Promise<GitResult>
    /** Starts tracking a folder that git has never been told about. */
    init(cwd: string): Promise<GitResult>
    /** Points the project at its copy online. Refuses to move one already set. */
    setOrigin(cwd: string, url: string): Promise<GitResult>
    /** Joins a folder copied without `.git` back up with its project online. Changes no files. */
    reconnect(cwd: string, url: string): Promise<GitResult>
    /** The signed-in `gh` user's repository named like the folder, or ''. */
    guessOrigin(cwd: string): Promise<string>
    /** Which host CLIs are installed and signed in, for the one-button publish. */
    hostTools(cwd: string): Promise<HostTool[]>
    /**
     * A fetch nobody pressed: quiet, never asks for credentials, skipped when
     * this checkout was fetched less than `minAgeMs` ago, and backed off for
     * half an hour after a failure. See `backgroundFetch` in `main/git.ts`.
     */
    backgroundFetch(cwd: string, minAgeMs: number): Promise<BackgroundFetch>
    /** Makes the project online with the host's own tool, and sends everything. */
    createOnline(
      cwd: string,
      opts: { command: string; name: string; private: boolean; description?: string }
    ): Promise<GitResult>
  }

  /**
   * How much room a project takes, and getting it back. See `main/space.ts`.
   *
   * The destructive calls re-check everything on the host side: `clean` only
   * deletes folders its own rules recognise, and the git rewrites refuse to
   * start until a backup bundle has been written and verified.
   */
  space: {
    measure(dir: string): Promise<SpaceReport>
    /** The last measurement of every folder measured so far, by folder. */
    cached(): Promise<Record<string, SpaceReport>>
    compressor(): Promise<SpaceCompressor>
    /** In place, transparently: the files read back unchanged. */
    compress(dir: string): Promise<SpaceResult>
    /** Deletes regenerable folders. Refuses any path its rules do not match. */
    clean(dir: string, paths: string[]): Promise<SpaceResult>
    /** `clean`, then `compress`. */
    park(dir: string, paths: string[]): Promise<SpaceResult>
    gitInfo(dir: string): Promise<SpaceGitInfo>
    /** Lossless repack. */
    gitCompact(dir: string): Promise<SpaceResult>
    /** Keeps the newest `keep` commits of the current branch; everything else goes. */
    gitTrim(dir: string, keep: number, backupFile: string): Promise<SpaceResult>
    /** Deletes `.git`, after backing it up. */
    gitRemove(dir: string, backupFile: string): Promise<SpaceResult>
    /** One folder's total on disk, for the file tree. Cached for a minute. */
    dirSize(dir: string): Promise<number>
  }

  agents: {
    list(): Promise<AgentConfigInfo[]>
    set(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string; path: string }>
  }
  /** Installed WSL distributions, for the workspace shell picker. */
  wslDistros(): Promise<string[]>
  /**
   * The distributions that are running right now.
   *
   * Asked before opening a WSL workspace, so the app only warns about starting
   * WSL when it would actually be started. Empty off Windows.
   */
  wslRunning(): Promise<string[]>
  /**
   * Start a distribution, stop one, or stop all of them.
   *
   * The memory a running distribution holds is not given back until it is
   * stopped, which is why stopping is offered at all — see `WslAction`.
   */
  wslControl(action: WslAction, distro?: string): Promise<{ ok: boolean; error?: string }>
  /** Hosts from `~/.ssh/config`, for the shell menus. Empty if there is none. */
  sshHosts(): Promise<SshHost[]>
  /** Claude Code's own usage limits, for the status bar monitor. */
  /**
   * The usage limits, or why they are not available.
   *
   * `retry` is for the one recoverable failure: on macOS the login lives in the
   * keychain, and a dismissed permission dialog is remembered so the poll does
   * not raise another every five minutes. Passing true forgets that refusal, so
   * the next read asks again. Nothing else about the call changes.
   */
  claudeUsage(retry?: boolean): Promise<UsageReport>
  /** The ChatGPT plan's limits as Codex was last told them, or null when it has not run here. */
  codexUsage?(): Promise<UsageReport | null>
  /**
   * What each project has spent, read from Claude Code's transcripts on disk.
   *
   * The counterpart to `claudeUsage`, and the opposite kind of call: no network,
   * no account, nothing sent anywhere. Scanning is incremental, so this is cheap
   * to poll after the first one.
   */
  claudeTokens(): Promise<TokenReport>
  /**
   * Every prompt you have sent this agent, and what it did about each.
   *
   * The same transcripts `claudeTokens` counts, read for what was said rather
   * than for what it cost — see `main/turns.ts`. One scan answers the prompt
   * search, the list of files a pane's agent has opened, and the facts under a
   * finished turn, because those are three readings of one record and three
   * scans of the same 66 MB could disagree with each other.
   */
  claudeTurns(since?: number): Promise<TurnIndex>
  /**
   * Searches one Claude conversation's own transcript for what was said in it
   * — the find bar's answer for a pane whose terminal no longer holds it.
   * Null when the file is not a transcript or cannot be read.
   */
  findInConversation(transcript: string, query: string): Promise<ConversationFind | null>
  /**
   * Writes a marked-up copy of an image beside the app's other screenshots.
   *
   * Deliberately not a general "write these bytes there" call. The only thing
   * the renderer may say is *which picture this is a copy of*; the folder and
   * the name are the host's to decide, so nothing running in the page can use
   * the image-notes editor to put a file wherever it likes. Returns the path it
   * wrote, which is what gets typed into the pane.
   */
  saveNotedImage(from: string, bytes: Uint8Array): Promise<string>
  /**
   * One image file's bytes, for the one job that needs to read its pixels.
   *
   * Images normally reach the page over the `iaw-media` scheme, and
   * `imageProtocol.ts` argues that case at length — it streams, it never enters
   * our heap, and a folder of two hundred photographs costs nothing. The
   * image-notes editor is the exception, and precisely because of what makes
   * that scheme good: it is a *different origin*, so a picture served from it
   * taints the canvas it is drawn on and the canvas can no longer be exported.
   * Bytes handed over directly become a same-origin blob, which can.
   *
   * Deliberately not a general file reader: it refuses anything that is not an
   * image, and anything larger than the cap. One picture, opened on purpose.
   * Null when it will not or cannot be read.
   */
  readImageBytes(path: string): Promise<Uint8Array | null>
  /**
   * A font file's bytes, for the reader pane to load as a font of its own
   * (see `shared/fonts.ts`). Null for anything that is not a font file, or
   * past 64 MB.
   */
  readFontBytes(path: string): Promise<Uint8Array | null>
  /**
   * An address the browser pane can show an HTML file at (see
   * `main/pageServer.ts`). Null when it is not an HTML file on this computer.
   */
  pageAddress(path: string): Promise<string | null>
  /**
   * Publishes this machine's per-project totals to a folder shared between your
   * machines, and returns every machine's.
   *
   * A blank `dir` is the feature switched off, and answers with an empty share
   * rather than an error. Only totals are written — never a transcript.
   */
  shareTokens(dir: string, entries: TokenPublishEntry[]): Promise<SharedTokens>
  /**
   * Publishes what this machine is part-way through into the shared folder, and
   * returns every machine's account of every project.
   *
   * A blank `dir` is the feature switched off, and answers with `problem: 'off'`
   * rather than an error — a caller must be able to tell that apart from a
   * folder nobody has written into yet. Reports only: nothing here moves work
   * between machines, and nothing here runs a git operation that changes one.
   */
  relay(dir: string, entries: RelayPublishEntry[]): Promise<Relay>
  /**
   * Hands these files to the operating system as a drag.
   *
   * Replaces the drag in progress rather than adding to it — the caller must
   * have called `preventDefault` on the `dragstart` first. Answers whether it
   * started, because a refusal means the caller's own drag is still the one
   * happening and it should behave accordingly.
   */
  startFileDrag(paths: string[]): Promise<boolean>
  /** Fetches a file's drag icon ahead of time, so a drag that follows can start at once. */
  prepareFileDrag(file: string): Promise<void>
  /**
   * Puts files on the OS clipboard as Explorer does, marked as a cut or a copy,
   * with `text` alongside for pasting into text. False where that is not possible.
   */
  writeClipboardFiles(paths: string[], mode: 'copy' | 'cut', text: string): Promise<boolean>
  /**
   * The files on the OS clipboard and whether they were cut; an empty list when
   * it holds none, and null when this host cannot tell.
   */
  readClipboardFiles(): Promise<{ paths: string[]; mode: 'copy' | 'cut' } | null>
  /**
   * Writes what this pane's Up arrow should walk, for shells that bind it.
   *
   * Newest first. The integration script reads the file; nothing reads it back
   * through here. See `paneHistoryFile.ts` for why a file rather than a socket.
   */
  writePaneHistory(paneId: string, commands: string[]): Promise<void>
  /**
   * Sets the passphrase that encrypts shared commands. Empty clears it.
   *
   * Write-only on purpose: there is no way to read one back, so no panel can
   * display it and no log can accidentally carry it.
   */
  setSharePassphrase(passphrase: string): Promise<boolean>
  /** Whether one is set, which is all a settings panel is allowed to know. */
  hasSharePassphrase(): Promise<boolean>
  /**
   * Reports what is on screen, so time can be attributed without being asked.
   *
   * An empty `cwd` means nothing is being worked on — no focus, or no
   * workspace — and ends whatever was open.
   */
  timeBeat(cwd: string, name: string): Promise<void>
  /** Every recorded stretch of work, including the one still running. */
  timeSpans(): Promise<TimeSpan[]>
  /**
   * Machine load, memory, disks, network and GPU, for the monitor pane and the
   * sidebar strip. One sample per call — the rates inside it are measured
   * against the previous call, so a caller that polls irregularly gets rates
   * over its own interval rather than a fixed one.
   */
  /**
   * One sample of what the machine is doing.
   *
   * `drives` false skips the disk throughput and health probe entirely, which
   * is the one expensive part — 246ms of PowerShell against the rest of the
   * sample's 129ms. The panel passes false when its drives block is hidden, so
   * turning a block off buys back real work rather than only tidying up.
   */
  systemStats(opts?: { drives?: boolean }): Promise<SystemStats>
  /**
   * The weather and air where you said you are.
   *
   * Answers `{ error: 'no-location' }` without touching the network until a
   * place is set, which is the only third-party call this app makes.
   */
  weather(req: WeatherRequest): Promise<WeatherReading>
  /**
   * Coin prices, for the block that shows them.
   *
   * Asked for only while that block is drawn: like the weather, this reaches a
   * third party, and a panel nobody switched on should reach nobody.
   */
  crypto(req: { coins: string; currency: string }): Promise<CryptoReading>
  /** Working-tree status for the file tree's change markers. */
  gitStatus(cwd: string): Promise<GitStatusMap>
  /** True when the path exists and is a directory — validates the path bar. */
  isDirectory(dir: string): Promise<boolean>
  /**
   * The text of a pane that has no file yet.
   *
   * Kept in the app's own data directory, one file per pane, never in the
   * user's project — `main/scratchBuffer.ts` says why at length. `ext` is the
   * shape of what is being held, `md` or `canvas`, so a restored pane reads
   * back the same kind of thing it wrote.
   */
  scratch: {
    read(paneId: string, ext: string): Promise<string | null>
    write(paneId: string, ext: string, text: string): Promise<void>
    /** Saved under a real name, or closed for good. */
    drop(paneId: string, ext: string): Promise<void>
  }

  /**
   * Whether an agent is currently holding this machine awake, and why not when
   * it is not.
   *
   * Asked for rather than pushed because the answer changes rarely and matters
   * only while somebody is looking at it. `main/powerLock.ts` owns the state;
   * `shared/powerLock.ts` explains what each reason means.
   */
  powerLock(): Promise<PowerLockState>

  files: {
    createDirectory(parent: string, name: string): Promise<string>
    /** An empty file. Refuses to overwrite one that already exists. */
    createFile(parent: string, name: string): Promise<string>
    /**
     * Replaces a file's contents with UTF-8 text, creating it if needed.
     *
     * Unlike `createFile` this does overwrite — it is what the notes editor
     * saves through, where overwriting the file you are editing is the point.
     */
    writeText(path: string, content: string): Promise<void>
    /**
     * The XML inside a JUCE binary XML file (`copyXmlToBinary` — plugin presets
     * and saved states), or null when the file is not one.
     */
    readJuceXml(path: string): Promise<string | null>
    /** Writes `xml` back in that format, framing and all. */
    writeJuceXml(path: string, xml: string): Promise<void>
    /** Launches a program with one file as its argument. */
    openWith(program: string, path: string): Promise<void>
    rename(target: string, name: string): Promise<string>
    /**
     * Moves to the platform's trash, where the user can get it back.
     *
     * `permanent` bypasses it and unlinks, which is not recoverable. Either way
     * the caller is responsible for confirming first, and for saying which of
     * the two is about to happen — they are very different promises.
     *
     * Rejects rather than falling back if the trash is unavailable for that
     * path; see the handler in `main.ts`.
     */
    remove(target: string, permanent?: boolean): Promise<void>
    /**
     * Copies a file or folder into a directory, never overwriting: a name
     * already in use gains a `(2)`, which is what makes copy-and-paste into the
     * same folder mean "duplicate". Returns where it landed.
     */
    copy(source: string, destDir: string): Promise<string>
    /** The same, moving. Returns where it landed. */
    move(source: string, destDir: string): Promise<string>
  }
  /**
   * Asks the host for a translucent window so theme opacity shows the desktop,
   * and which backdrop material Windows should composite behind it.
   */
  setTranslucent(translucent: boolean): Promise<void>

  pty: {
    spawn(req: SpawnRequest): Promise<{ ok: boolean; error?: string }>
    /** What a pane about to be opened types at its first prompt. Say it before the pane exists. */
    startWith(paneId: string, start: import('../shared/cloudTask').CloudStart): Promise<void>
    /**
     * Sends bytes to a pane's shell. Resolves to whether they reached one.
     *
     * False means the pane has no shell to write to — none yet, one that has
     * exited, or one detached by a lost session host. Typing may ignore that;
     * anything putting a line on a prompt on the user's behalf should not, or
     * it silently does nothing and reads as a broken feature.
     */
    write(paneId: string, data: string): Promise<boolean>
    resize(paneId: string, cols: number, rows: number): Promise<void>
    kill(paneId: string): Promise<void>
    /**
     * Ends a pane's shell without ending the pane.
     *
     * Unlike `kill` the screen is kept, nothing is archived and the pane stays
     * where it is — this is a pane going to sleep to give its memory back, not
     * one being closed. See `PtyManager.sleep`.
     */
    sleep(paneId: string): Promise<void>
    isBusy(paneId: string): Promise<boolean>
    /** This pane's screen is behind: pause its shell until it catches up. See `writeFlow.ts`. */
    hold(paneId: string, hold: boolean): void
    /** Shift+Enter: a new line for a program that takes one, Enter for a shell. See `PtyManager.newline`. */
    newline(paneId: string): void
  }

  agent: {
    /**
     * Relays one of a blocked pane's own declared choices into it. Refused
     * unless that pane is currently blocked and published that choice.
     */
    answer(paneId: string, choiceId?: string): Promise<{ ok: boolean; error?: string; label?: string }>
    /** Clears a pane's "waiting for you" on the human's word. */
    dismiss(paneId: string): Promise<void>
    state(paneId?: string): Promise<PaneAgentState[]>
  }

  /** Writes a clipboard image to a temp file and returns its path, or null. */
  pasteImage(): Promise<string | null>

  /** What image the clipboard holds, if any. Costs no file write. */
  clipboardImage(): Promise<ClipboardImage>

  contextMenu: {
    get(): Promise<boolean>
    set(enabled: boolean): Promise<{ ok: boolean; error?: string }>
  }

  notify(opts: { title: string; body: string; paneId: string; workspaceId: string }): Promise<void>
  setBadge(count: number): Promise<void>
  /** Takes a pane's desktop notification down: it was answered or looked at. */
  dismissNotification(paneId: string): Promise<void>
  /**
   * Quits and starts again.
   *
   * For the settings that are fixed when the window is constructed — real
   * transparency, square window corners — where there is nothing to apply and
   * the only honest offer is to do it properly.
   */
  relaunch(): Promise<void>
  /** Shells running now, in this app and in the session host. */
  sessionCount(): Promise<number>
  /**
   * Ends every shell and everything started in one, then quits — and with
   * `reopen`, starts again. Workspaces, tabs and panes are kept.
   */
  endAllSessions(reopen: boolean): Promise<void>

  openExternal(url: string): Promise<void>
  openInExplorer(target: string): Promise<void>
  /**
   * Opens the folder around a file with the item selected.
   *
   * Not the same as `openInExplorer`, which runs the file with whatever the OS
   * associates — for an image that is a viewer, and there is no way back to
   * where the file lives. Both are worth having and neither substitutes.
   */
  revealItem(target: string): Promise<void>

  claude: {
    readConfig(): Promise<{ path: string; exists: boolean; bellEnabled: boolean; hooksInstalled: boolean; raw: string }>
    /** Installs the bell setting and our hooks, or removes exactly those again. */
    setIntegration(enabled: boolean): Promise<{ ok: boolean; error?: string; path: string }>
    /**
     * The running Claude Code session for each conversation id, by the name
     * another session messages it with. Ids not running are left out.
     */
    peers(sessionIds: string[]): Promise<Record<string, { name: string; sessionId: string }>>
  }

  window: {
    minimize(): void
    maximizeToggle(): void
    close(): void
    /** True when the runtime draws its own window controls in the title bar. */
    readonly usesNativeOverlay: boolean
    /**
     * Repaints native caption buttons for the current theme.
     *
     * Only meaningful where `usesNativeOverlay` is true; elsewhere the buttons
     * are ours and follow the CSS variables like the rest of the UI.
     */
    setOverlayColors(color: string, symbolColor: string): void
  }

  on: {
    ptyData(cb: (p: PtyOutput) => void): () => void
    ptyExit(cb: (p: PtyExit) => void): () => void
    ptyMeta(cb: (p: TerminalMeta) => void): () => void
    /** Observed activity and declared agent state, per pane. */
    paneStatus(cb: (s: PaneStatus) => void): () => void
    /** A pane asking to act on another, for you to allow or refuse. */
    controlApproval(cb: (r: CrossPaneRequest) => void): () => void
    /** Explorer's "Open in ia_workspaces" handed us a folder. */
    openFolder(cb: (folder: string) => void): () => void
    alert(cb: (a: TerminalAlert) => void): () => void
    focusTerminal(cb: (p: { workspaceId: string; paneId: string }) => void): () => void
    /** `iaw open` asked the window to show something. */
    openView(cb: (p: OpenViewRequest) => void): () => void
    windowFocus(cb: (focused: boolean) => void): () => void
    /** What git is doing, while it is doing it. See `GitProgress`. */
    gitProgress(cb: (p: GitProgress) => void): () => void
  }
}
