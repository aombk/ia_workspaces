import type { ImageFilter, ImageLayout, ImageSort } from './images'
import type { PaneJob } from './jobs'
import type { LimitWait } from './limitReset'
import type { KeepAwakeMode } from './powerLock'
import type { PullRequestStatus } from './pullRequest'
import type { StatusPill } from './statusPills'
import type { ExternalApp } from './types/externalApps'
import type { Settings } from './types/settings'
import type { WindowMode, WindowRecord, WindowState, WindowView } from './types/windows'
import type { WorkspaceUsage } from './workspaceUsage'
export type { KeepAwakeMode }

/**
 * Types shared between the main process, preload bridge and renderer.
 *
 * Nothing in this file may import Electron or Node APIs — the renderer bundles
 * it too, and keeping it runtime-free is what lets the UI layer stay portable
 * to a different shell later without touching the components.
 */

export * from './types/externalApps'
export * from './types/tokens'
export * from './types/system'
export * from './types/settings'
export * from './types/windows'
export * from './types/git'
export * from './types/space'

/**
 * Every shell kind on every platform, in one union.
 *
 * Not split per platform, because a workspace file is portable — saved on
 * Windows, opened on a Mac — and a value the reader cannot even name is one it
 * would have to discard. `resolveShell` walks its fallback chain instead, so a
 * `powershell` pane opened on macOS becomes a zsh pane rather than a dead tab.
 */
export type ShellKind =
  | 'powershell'
  | 'pwsh'
  | 'cmd'
  | 'wsl'
  | 'ssh'
  | 'zsh'
  | 'bash'
  | 'fish'
  | 'sh'
  | 'custom'

export interface ShellProfile {
  kind: ShellKind
  /** Human label for the settings dropdown and tab tooltips. */
  label: string
  /** Absolute path to the executable, resolved at startup. */
  path: string
  args: string[]
  /** Whether this profile supports our OSC-based shell integration injection. */
  supportsIntegration: boolean
  available: boolean
}

export interface Workspace {
  id: string
  name: string
  /**
   * The workspace this one sits inside, or absent for a top-level one.
   *
   * A workspace contains workspaces — there is no separate "group" entity. A
   * folder you nest others under is still a workspace: it has its own cwd, its
   * own tabs and its own terminals, and nesting is just where it sits in the
   * list. One concept instead of two, and nothing to convert when a workspace
   * turns out to be the natural home for a couple of others.
   */
  parentId?: string | null
  /** Folded shut. Children keep running; the sidebar stops listing them. */
  collapsed?: boolean
  /**
   * The workspace's folder: where new terminals start, what the changes and
   * search panes look at, which branch is shown, and where `NOTES.md` lives.
   *
   * Only "Change folder…" on the workspace moves it. Browsing the docked tree
   * does not — wandering into a subfolder to read one file is not a statement
   * about which project the workspace *is*, and having it silently re-root
   * everything else was the surprise.
   */
  cwd: string
  /**
   * Where the docked tree is currently browsing, when that is not the root.
   *
   * Kept so switching workspaces and restarting come back to the folder you
   * left open. Absent means "at the root", which is also what a tree gets when
   * the root moves under it.
   */
  treeCwd?: string
  /** Accent colour token, used for the sidebar dot and active tab bar. */
  color: string
  /** Drawn in that colour instead of the dot: an id from `workspaceIcons.ts`. */
  icon?: string
  tabs: TerminalTabState[]
  activeTabId: string | null
  /** Git branch, refreshed in the background. Not user-editable. */
  branch?: string
  /** The branch's pull request, refreshed in the background, or null for none. */
  pullRequest?: PullRequestStatus | null
  /**
   * Shell every new pane here starts with, overriding the global setting.
   *
   * Per workspace because that is the grain the choice actually has: a project
   * built in WSL wants WSL panes, and the one next to it does not.
   */
  shell?: ShellKind
  /**
   * Which WSL distribution, when `shell` is `wsl`.
   *
   * A WSL workspace still stores a *Windows* path in `cwd` — the
   * `\\wsl.localhost\<distro>\…` share — so the file tree, git status, search
   * and diff all keep working with no notion of WSL at all. Only the spawn
   * translates it back to a Linux path.
   */
  wslDistro?: string
  /**
   * Which host, when `shell` is `ssh` — an alias from `~/.ssh/config`, or
   * anything else `ssh` would accept.
   *
   * The opposite of `wslDistro` in the way that matters. A WSL workspace keeps a
   * real local path in `cwd` and everything local keeps working; an SSH
   * workspace's directory is on another machine, so `cwd` here means the folder
   * to land in *there* and nothing local can read it. `isRemotePane` is what the
   * file tree, diff and compare panes check before assuming otherwise.
   */
  sshHost?: string
  /**
   * Whether this workspace shows the docked tree. Per workspace, not global —
   * a scratch workspace of shells rarely wants one, a project usually does.
   */
  treeVisible?: boolean
  /**
   * GUI programs this workspace opens, and what happens to their windows.
   *
   * Per workspace because that is what the feature is *for*: the plugin host
   * and the editor belong to one project, and switching to the next one should
   * take them off the screen with it. See `ExternalApp`.
   */
  apps?: ExternalApp[]
  /**
   * The window whose sidebar lists this workspace, when that is not the main
   * one. Its tabs can still be spread over other windows — those list it too,
   * as a guest — but this is where it lives. See `homeOfWorkspace`.
   */
  windowId?: string
  /** Its place when sorted by use and its folder size when sorted by size. See `workspaceUsage.ts`. */
  usage?: WorkspaceUsage
}

/** A pane holds either a shell or the file tree. */
/**
 * What a pane holds. Everything but `terminal` is an `AuxPane` — a pane with no
 * shell behind it, mounted through the one switch in `Terminals.ensureAux`.
 */
/**
 * The list is the source and the union is derived from it, rather than the
 * other way round. A persisted document has to be checked against these names
 * at runtime, and a hand-written second copy of the list is a copy that goes
 * out of date silently: a kind missing from the runtime check is not rejected,
 * it is read back as a terminal and then saved that way, so the tab is gone on
 * the next write. `Set<PaneKind>` is perfectly happy to be short, so the
 * compiler cannot catch it. Derived, it cannot happen.
 */
export const PANE_KINDS = [
  'terminal',
  'files',
  'reader',
  'search',
  'editor',
  'diff',
  'history',
  'ports',
  'tokens',
  'browser',
  'compare',
  'images',
  'monitor',
  'runbook',
  'focus',
  'day',
  'canvas',
  'prompts',
  'space',
] as const

export type PaneKind = (typeof PANE_KINDS)[number]

/**
 * The pane kinds `iaw open --pane` will open, and their CLI names.
 *
 * A deliberate subset of `PANE_KINDS`, listed here rather than derived from it.
 * Three of them are not things you ask for by name — `terminal` has its own
 * verb, `reader` and `editor` want a file rather than a bare word, `compare`
 * wants two, and `monitor` is not a tab any more. A list that grew itself would
 * quietly start offering all of those.
 *
 * The names are the ones on the app's own menus, so what you type matches what
 * you see: `git`, not `diff`; `running`, not `ports`; `today`, not `day`.
 */
/**
 * What `iaw open` asked the window to show.
 *
 * Pushed from the main process rather than returned to the caller, because
 * opening a pane is the renderer's business — it owns the tabs and the layout.
 * `paneId` is the pane the request came from, so the new one lands beside the
 * work that asked for it rather than wherever the focus happens to be.
 */
export interface OpenViewRequest {
  paneId: string
  /** A path, or an address when `url` is set. Empty when `openPane` is used. */
  target: string
  /** A key of `OPENABLE_PANES`, or empty. */
  openPane: string
  edit: boolean
  url: boolean
}

export const OPENABLE_PANES: Record<string, PaneKind> = {
  git: 'diff',
  history: 'history',
  search: 'search',
  images: 'images',
  running: 'ports',
  tokens: 'tokens',
  prompts: 'prompts',
  focus: 'focus',
  today: 'day',
  canvas: 'canvas',
  files: 'files',
  space: 'space',
}

/**
 * How the editor pane shows the file it has open.
 *
 * Chosen from the tab's right-click menu and remembered per pane, because which
 * one you want is a property of what you are doing with *this* file, not a
 * global preference. Absent — the ordinary case — means the extension decides,
 * so opening a `.json` gets you the JSON view without being asked.
 *
 * `markdown` formats the text as you type, with the syntax still visible and
 * still editable. `code` is the same idea with a language's grammar instead of
 * markdown's. `text` is no styling at all. `preview`, `csv` and `hex` are the
 * three that are not the file's own text: a rendered document, a grid, and
 * bytes.
 */
export type EditorMode =
  | 'markdown'
  | 'code'
  | 'text'
  | 'preview'
  | 'json'
  | 'csv'
  | 'hex'
  | 'screenplay'

/**
 * Menu order, and the two markdown views are kept together in it: the one you
 * type in, then the one you read. They are one file seen two ways, and three
 * unrelated views sat between them.
 */
export const EDITOR_MODES: readonly EditorMode[] = [
  'markdown',
  'preview',
  'screenplay',
  'code',
  'text',
  'json',
  'csv',
  'hex',
]

export const EDITOR_MODE_LABELS: Record<EditorMode, string> = {
  markdown: 'Markdown (live)',
  code: 'Code',
  text: 'Plain text',
  preview: 'Rendered markdown',
  screenplay: 'Screenplay (Fountain)',
  json: 'JSON',
  csv: 'Table (CSV/TSV)',
  hex: 'Hex',
}

/** Modes that show something other than the file's own text, so cannot edit it. */
export const READ_ONLY_MODES: readonly EditorMode[] = ['preview', 'hex']

/**
 * The name a pane kind is written under.
 *
 * Both builds share one workspace file, and a build that does not know a kind
 * rewrites it as a terminal — so renaming one in memory would have an older
 * build quietly demolish the tabs a newer one wrote. The editor pane was
 * `notes` for its whole life until it learned to open more than one file; on
 * disk it still is, and `readPaneKind` translates on the way back in.
 */
export function wireKind(kind: PaneKind | undefined): string {
  return kind === 'editor' ? 'notes' : (kind ?? 'terminal')
}

/**
 * The inverse of `wireKind`: a name from disk back into a `PaneKind`, or null
 * for one this build does not know.
 *
 * The only place either direction is implemented. There were three copies of
 * this list before — the state loader, the workspace-file importer, and the
 * union itself — and two of them had drifted: the workspace-file importer was
 * missing `compare` and `images`, so saving a workspace and loading it turned
 * those tabs into terminals, and it took `notes` at face value rather than
 * translating it, so a saved editor pane came back as a file tree.
 *
 * Nothing about that is catchable by the compiler, which is why it is one
 * function over one list rather than a convention to keep them in step.
 */
export function readWireKind(raw: unknown): PaneKind | null {
  if (raw === 'notes') return 'editor'
  return typeof raw === 'string' && (PANE_KINDS as readonly string[]).includes(raw)
    ? (raw as PaneKind)
    : null
}

/**
 * Whether a pane has a shell behind it.
 *
 * `kind` is optional for historical reasons — a pane written before there were
 * kinds is a terminal — so "is a terminal" is not `kind === 'terminal'`, and
 * with more than two kinds it is no longer `kind !== 'files'` either. Every
 * caller that means "somewhere I can write bytes" goes through here.
 */
export function isTerminalPane(pane: { kind?: PaneKind }): boolean {
  return !pane.kind || pane.kind === 'terminal'
}

/**
 * One pane. Splitting a tab adds panes; it never adds tabs.
 */
/**
 * Which ring of command history a pane's Up arrow walks.
 *
 * Here rather than beside the control that sets it, because it is now part of
 * the saved document: a pane remembers the ring it was put on, and the last one
 * chosen becomes the ring new panes start on.
 */
export type HistoryScope = 'terminal' | 'machine' | 'everywhere'

/** Narrowest first, which is the order the corner control cycles through. */
export const SCOPES: readonly HistoryScope[] = ['terminal', 'machine', 'everywhere']

export interface PaneState {
  id: string
  /** Defaults to 'terminal' when absent, so older documents still load. */
  kind?: PaneKind
  /** Name set by the user on the pane header. Wins over the shell's title. */
  customTitle?: string | null
  /**
   * Folder this pane was last known to be in. For a shell it is tracked live
   * via shell integration; for the file tree it is the folder being browsed.
   * Persisted either way so a restored pane reopens in the right place.
   */
  cwd: string
  /** Title reported by the shell through OSC 0/2. */
  autoTitle: string
  /**
   * The shell this pane runs, when it was chosen for this pane specifically.
   *
   * Absent is the ordinary case and means "whatever my workspace runs" — so a
   * workspace switched to WSL takes its inheriting tabs with it, while a tab you
   * deliberately made a PowerShell tab stays one. Independence in both
   * directions, and it is absence that carries it: a value here is a decision,
   * and there is no way to record a decision that was never made.
   */
  shell?: ShellKind
  /**
   * The agent conversation this pane was last running, so closing the app and
   * reopening it comes back to the same one rather than a blank prompt.
   */
  agentSession?: AgentSession
  /**
   * Which ring of history this pane's Up arrow walks.
   *
   * Absent means "whatever new panes start on" — `Settings.historyScope`, which
   * is the last ring anybody chose. The same absence-is-inheritance rule
   * `shell` uses above, and for the same reason: a value here is a decision
   * somebody made about *this* pane, and there is no way to record a decision
   * that was never made.
   */
  historyScope?: HistoryScope
  /**
   * The last command line submitted in this pane, so a restored pane can offer
   * it back. Reported by shell integration, which is the only thing that knows
   * where the prompt ends and the user's typing begins.
   */
  lastCommand?: string
  /**
   * Which WSL distribution this pane runs, when its shell is `wsl`. Absent
   * means the workspace's, and absent there means WSL's own default.
   */
  wslDistro?: string
  /**
   * Which host this pane runs on, when its shell is `ssh`. Absent means the
   * workspace's.
   */
  sshHost?: string
  /** The file a `reader` pane is showing. Absent for every other kind. */
  file?: string
  /** How an editor pane displays its file. Absent means "ask the extension". */
  editorMode?: EditorMode
  /** Whether long lines wrap. Absent means "prose wraps, code does not". */
  wordWrap?: boolean
  /** Whether the editor draws a line-number gutter. Absent means no. */
  lineNumbers?: boolean
  /**
   * Whether the editor draws a faint rule at the character limit. Absent means
   * no — it is a guide for files written to a column, not a fact about text.
   */
  columnGuide?: boolean
  /**
   * Whether this editor writes as you type. Absent means yes, except in hex,
   * where bytes are never written without being asked for.
   */
  autosave?: boolean
  /**
   * The page a `browser` pane is on, updated as you navigate so reopening it
   * comes back where you were rather than at the default. Absent for every
   * other kind, and on a host with no browser to open.
   * With tabs, the tab on show.
   */
  url?: string
  /**
   * Every tab's page in a `browser` pane that has more than one, in order,
   * and which is on show. Absent for a pane with one tab, which `url` says.
   */
  browserTabs?: string[]
  browserTab?: number
  /**
   * The two files a `compare` pane is diffing, in that order: `compareLeft` is
   * the "before" side, so additions are what the right file has and the left
   * does not.
   *
   * Kept separate from `file` rather than reusing it for the left side. A
   * compare pane is not a file pane that happens to have a second path — it is
   * meaningless with only one — and a half-populated `file` would let a pane
   * restore into a state it cannot render.
   */
  compareLeft?: string
  compareRight?: string
  /**
   * How an `images` pane arranges and orders what it shows. Absent means "the
   * setting", so a pane you never touched follows the default as it changes and
   * one you did keeps what you set.
   */
  imageLayout?: ImageLayout
  imageSort?: ImageSort
  imageSortDesc?: boolean
  imageRecursive?: boolean
  imageFit?: boolean
  imageFilter?: ImageFilter
  /**
   * The seed behind the random order and the board's scatter.
   *
   * Persisted because a shuffle you liked is worth keeping, and because without
   * it every reopen — and every re-render — would deal a different hand. This is
   * the difference between "random" as an arrangement and "random" as a twitch.
   */
  imageSeed?: number
  /**
   * Where images have been dragged on the board, keyed by absolute path, in
   * fractions of the canvas rather than pixels so a resized pane keeps the
   * arrangement instead of pushing everything off the edge.
   *
   * Only what you moved yourself is recorded. Anything untouched is placed by
   * the packing each time, so a folder that gains a file does not need every
   * position rewritten — and a board you never dragged costs nothing in the
   * workspace file.
   */
  imageBoard?: Record<string, BoardPlacement>
}

/** One hand-placed image on the board, in fractions of the canvas. */
export interface BoardPlacement {
  x: number
  y: number
  /** Width as a fraction of canvas width; height follows the aspect ratio. */
  w: number
}

/** The agents whose conversations a pane can pick up again. */
export type AgentTool = 'claude' | 'codex'

/**
 * A resumable agent conversation, as reported by the agent itself.
 *
 * The id is Claude Code's own session id, taken from the `SessionStart` hook —
 * not inferred from the folder. Two panes open on the same project are two
 * different conversations, and "the newest session in this folder" would
 * collapse them into one.
 */
export interface AgentSession {
  tool: AgentTool
  id: string
  /** When it was last reported, so a stale id can be aged out. */
  at: number
  /**
   * Absolute path to this conversation's transcript, as the hook reported it.
   *
   * An id is a claim; the transcript is the conversation. Claude Code issues
   * the id at `SessionStart` — before a single word has been said — and writes
   * the file only once the conversation has a first user turn, so a session
   * that is started and abandoned leaves an id pointing at nothing. Checking
   * the file is what tells the two apart, and it is checked rather than
   * derived because the folder a transcript lives in is Claude Code's own
   * encoding of a path, not ours to reimplement.
   *
   * Absent on sessions recorded by a build that predates this; those are taken
   * at their word and age out on the TTL.
   */
  transcript?: string
  /**
   * An id this pane reported that is not yet evidence of anything.
   *
   * `SessionStart` hands out an id before the conversation exists, so one that
   * has written nothing may not displace a real conversation — a pane where
   * Claude Code was opened and never spoken to must not forget the session it
   * was having. But a claim that is refused and *thrown away* is how a pane
   * ends up resuming the conversation before last: start a new one, or `/clear`
   * into one, and the pane keeps pointing at the old id for as long as nothing
   * else displaces it.
   *
   * So it is kept beside the record instead. The moment its transcript is on
   * disk the claim has become a conversation and takes the record's place —
   * checked whenever the record is read, because a file appearing is not an
   * event anything fires a hook for. See `acceptSession`.
   */
  pending?: {
    id: string
    /** Where the conversation will be written. Required — it is the proof. */
    transcript: string
    /** When it was claimed. Becomes the record's `at` on promotion. */
    at: number
    /** Absent means Claude Code. */
    tool?: AgentTool
  }
}

/**
 * How long a recorded session stays resumable. A conversation you last touched
 * a fortnight ago is not what you expect a pane to reopen into.
 */
export const AGENT_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000

/** One matching line from a workspace search. */
export interface SearchHit {
  /** Absolute path. */
  path: string
  line: number
  /** The matching line, trimmed and capped — this is drawn, not re-read. */
  text: string
}

/** One row in the file tree. */
export interface FileEntry {
  name: string
  path: string
  isDir: boolean
  size: number
  /** Epoch milliseconds. */
  modified: number
  /** Dot-named, or carrying the Windows hidden/system attribute. */
  hidden?: boolean
}

/**
 * Porcelain status letters keyed by absolute path: 'M' modified, 'A' added,
 * 'D' deleted, '?' untracked. Directories inherit the strongest status of
 * anything beneath them.
 */
export type GitStatusMap = Record<string, string>

/**
 * How panes are arranged inside a tab. A leaf is a single pane; a split holds
 * children laid out along one axis with fractional sizes that sum to 1.
 */
export type PaneNode =
  | { kind: 'leaf'; paneId: string }
  | { kind: 'split'; direction: 'row' | 'column'; sizes: number[]; children: PaneNode[] }

/** A horizontal tab within a workspace. */
export interface TerminalTabState {
  id: string
  /** Title set explicitly by the user via rename. Wins over the pane title. */
  customTitle: string | null
  panes: PaneState[]
  layout: PaneNode
  activePaneId: string
  /**
   * The window this tab is shown in, when that is not the main one.
   *
   * On the tab rather than the workspace, so one project can be spread over
   * several monitors — its terminals on one, its editor on another — as well as
   * kept whole on a screen of its own. Absent means the main window, which is
   * every tab a document written before there were windows.
   */
  windowId?: string
}

export type ConsentState = 'unset' | 'granted' | 'declined'

/**
 * The outcome of one update check.
 *
 * `unconfigured` is a state rather than an error on purpose: no release feed
 * has been chosen for this app yet, and "nowhere to look" is a different thing
 * from "looked and it failed". The UI says so plainly instead of showing a
 * failure the user cannot act on.
 */
export type UpdateCheck =
  | { state: 'current'; current: string }
  | { state: 'available'; current: string; latest: string; url?: string }
  | { state: 'unconfigured'; current: string }
  | { state: 'error'; current: string; error: string }

/** The newest release GitHub knows about. See `main/updates.ts`. */
export interface LatestRelease {
  /** The version, with the tag's `v` removed. */
  version: string
  /** The release page, for the notice that offers to open it. */
  url: string
}

/**
 * What the host found, or why it could not look.
 *
 * A result rather than a thrown error: this crosses an IPC boundary, where an
 * exception arrives wrapped in "Error invoking remote method" with the real
 * message buried inside it — and the settings panel prints what it is given.
 * `release: null` is a repository with nothing published yet, which is an
 * answer and not a failure.
 */
export type LatestReleaseResult =
  | { ok: true; release: LatestRelease | null }
  | { ok: false; error: string }

/**
 * The glyph marking a nested workspace in the sidebar.
 *
 * `hook` (⎿) is a bracket part rather than an arrow, so it reads as structure —
 * this row belongs to the one above — instead of as movement. `curve` (⤷) and
 * `corner` (↳) are the two arrows; the corner is in far more fonts, which
 * matters because ⤷ is missing from the sidebar's own font and has to borrow
 * one. `none` is for anyone who finds the indent enough.
 */
export type NestingMarker = 'hook' | 'curve' | 'corner' | 'none'

export const NESTING_GLYPHS: Record<NestingMarker, string> = {
  hook: '⎿',
  curve: '⤷',
  corner: '↳',
  none: '',
}

/** The workspace document as it travels between main and the windows. */
export interface StateRevision {
  rev: number
  doc: unknown
  /** The window whose save produced this revision, or `''` for one main made itself. */
  from: string
}

/** The full persisted document, written to userData/workspace.json. */
export interface PersistedState {
  version: number
  workspaces: Workspace[]
  activeWorkspaceId: string | null
  sidebarWidth: number
  sidebarCollapsed: boolean
  /** Shared by every workspace that shows a docked tree. */
  treeWidth: number
  /** Where the grip sits in each half of the git pane, shared by every git pane. */
  gitFilesWidth: number
  gitHistoryWidth: number
  /**
   * Where the machine monitor is docked, and how big it is.
   *
   * Beside the window size rather than inside a workspace, because what it
   * shows is a property of the machine and not of any project — the reason it
   * stopped being a tab. Opening a different workspace should not move it or
   * close it, and it does not.
   */
  monitorDock: MonitorDock
  monitorDockSize: number
  /**
   * Blocks of the system monitor the user has turned off, by id.
   *
   * Held as what is *hidden* rather than what is shown, so a block added in a
   * later version arrives switched on instead of invisible until somebody
   * finds the menu. The ids are `MONITOR_BLOCKS`.
   */
  monitorHidden: string[]
  /**
   * The order the blocks are drawn in, by id.
   *
   * Partial on purpose: anything not named here is drawn after whatever is, in
   * the order `MONITOR_BLOCKS` states. So a block added in a later version
   * appears at the bottom of a rearranged panel rather than vanishing, and a
   * document written before this existed needs no migration at all.
   */
  monitorOrder: string[]
  window: WindowState
  /** Every window other than the main one, so they come back where they were. Main writes it. */
  windows?: WindowRecord[]
  /** What each window other than the main one is showing. See `WindowView`. */
  views?: Record<string, WindowView>
  /** Absent is `separate`, which is how windows worked before there was a choice. */
  windowMode?: WindowMode
  settings: Settings
}

/** Which edge the monitor is attached to, or `off` when it is not shown. */
export type MonitorDock = 'off' | 'left' | 'right' | 'top' | 'bottom'

/**
 * The blocks the system monitor can show, in the order it shows them.
 *
 * A list rather than a set of booleans so the order is stated once and the
 * right-click menu, the renderer and the persisted document cannot disagree
 * about it. `drives` is the one that costs something to collect — see
 * `readSystemStats` — so turning it off buys back a process every five seconds
 * rather than only shortening the panel.
 *
 * `drives` and `volumes` are two entries here and one block on screen. They are
 * two questions about one piece of hardware — how the disk is doing, and how
 * full the letters on it are — and people want different halves of that, so
 * each is switchable. But a volume drawn away from the drive it sits on loses
 * the thing that makes it worth grouping, so when both are on they are drawn as
 * a single block, with the letters under the drive they are on. With `drives`
 * off, `volumes` is a block of its own; with `volumes` off, the drives are
 * hardware only. See `render` in `monitorPane`.
 */
export const MONITOR_BLOCKS = [
  { id: 'cpu', label: 'processor, memory and temperature' },
  { id: 'gpu', label: 'graphics' },
  { id: 'network', label: 'network' },
  { id: 'drives', label: 'drives and health' },
  { id: 'volumes', label: 'volumes — size, used and free' },
  { id: 'temperatures', label: 'temperatures' },
  { id: 'claude', label: 'claude usage limits' },
  // No per-project token block here, deliberately. This panel answers "is the
  // machine coping"; how much a project has cost is a question about the
  // project, and it is answered where the project is — on the workspace itself,
  // on hover. See `tokenTooltip`.
  // What this app itself costs, split by the process doing the spending. On a
  // machine that is short of memory the next question after "what is using it"
  // is always "how much of that is you", and answering it anywhere else would
  // be this panel declining to measure the one process it is inside.
  { id: 'app', label: 'this app’s own processes' },
  { id: 'crypto', label: 'crypto prices' },
  { id: 'system', label: 'battery and uptime' },
  { id: 'weather', label: 'weather' },
  { id: 'air', label: 'air quality' },
] as const

export type MonitorBlock = (typeof MONITOR_BLOCKS)[number]['id']

/**
 * One shell the session broker is holding.
 *
 * Reported so that shells kept alive on the user's behalf are something they
 * can *see*. A background process quietly holding terminals open is a
 * reasonable thing to want and an unreasonable thing to have to take on trust —
 * and between a pane being removed and the orphan sweep noticing, this is the
 * only way to know a shell is still there.
 */
export interface HeldSession {
  /** The pane id it was started for. Still the handle used to end it. */
  id: string
  alive: boolean
  pid: number
  startedAt: number
  /** How many windows are currently showing it. */
  attached: number
}

export interface SessionHostInfo {
  /**
   * `broker` — shells outlive the app. `local` — they end with the window,
   * either by choice or because no broker could be started. `connecting` —
   * nothing has needed a shell yet, so the question has not been asked.
   */
  kind: 'broker' | 'local' | 'connecting'
  sessions: HeldSession[]
}

/** One archived pane transcript. See `src/main/vault.ts`. */
export interface VaultEntry {
  /** Absolute path to the text file, which the editor pane opens directly. */
  path: string
  label: string
  at: number
  bytes: number
}

/** One remembered command line. See `src/main/history.ts`. */
export interface HistoryEntry {
  command: string
  /** Where it was run, which is often the thing that identifies it. */
  cwd: string
  /** Epoch milliseconds of the most recent time it was submitted. */
  at: number
  /**
   * The pane it was last submitted in.
   *
   * The list is deliberately shared across panes, so this is not used to
   * partition it — it is what makes a "just this pane" filter possible without
   * a second store. Absent on entries written before it was recorded.
   */
  paneId?: string
  /**
   * How many times this exact line has been submitted in this folder.
   *
   * The list has always deduplicated — re-running a command moves it back to
   * the top rather than adding a second row — which means every entry was
   * already one-per-unique-command and had nowhere to put a count. Absent on
   * entries written before this existed, and read as 1.
   */
  runs?: number
  /** How many of those runs ended in a non-zero exit code. */
  fails?: number
  /**
   * What the most recent run exited with, once it has finished.
   *
   * Undefined means "not known", which covers three real cases and is why this
   * is not defaulted to 0: a command still running, a pane with no shell
   * integration to report the code, and every entry recorded before this field
   * existed. "Not known" and "succeeded" must not look the same.
   */
  lastCode?: number
  /** How long the most recent run took, in milliseconds. */
  lastMs?: number
  /**
   * The machine this came from, when it is not this one.
   *
   * Set only for entries assembled from what Relay read out of the shared
   * folder — never written to the history file, which is this machine's own
   * account. Its presence is what lets a recall list say where a command came
   * from, which matters when the answer is "a Mac" and you are on Windows.
   */
  elsewhere?: string
}

/**
 * A stretch of time spent on one project.
 *
 * Observed rather than entered — see `timeLog.ts` for what opens and closes
 * one, and why focus is the signal rather than keystrokes.
 */
export interface TimeSpan {
  /** The workspace's folder, which identifies the project across renames. */
  cwd: string
  /** What it was called while the time was being spent. */
  name: string
  start: number
  end: number
}

/**
 * Your answer when one pane asks to act on another. `always` lasts until the
 * app quits. See `CROSS_PANE` in `main/controlServer.ts`.
 */
export type CrossPaneDecision = 'once' | 'always' | 'deny'

/** A pane asking to act on another, as the window shows it. */
export interface CrossPaneRequest {
  /** Matches the answer to the question; meaningless otherwise. */
  id: string
  /** The asking pane, named the way the sidebar names it. */
  from: string
  /** The pane it wants to act on. */
  to: string
  /** The control method, such as `read-screen` or `send`; `screen` is about this computer, not a pane. */
  method: string
}

/**
 * What the next push would send, worked out before it is sent.
 *
 * Counted from the saves that exist on no remote branch — the same set the
 * history pane marks as "only on this machine" — so the figure and the badge
 * can never disagree about what is going.
 */
export interface SendSize {
  /** Saves (commits) that would go. */
  saves: number
  /** Distinct files among them, however many saves each appears in. */
  files: number
  /** Their contents, uncompressed: the size of what you are sharing. */
  bytes: number
  /**
   * Roughly what crosses the network: git's own compressed size of every
   * object that goes, commits and folders included. An estimate — the pack is
   * compressed again on the way out, usually smaller still.
   */
  upload: number
  /** Objects git will write, which is the unit its progress counts in. */
  objects: number
  /** The largest single file going, for the warning GitHub would otherwise give. */
  largest?: { path: string; bytes: number }
}

/** One agent whose hooks Settings can install, and whether they are in place. */
export interface AgentConfigInfo {
  id: string
  label: string
  /** Absolute path to the agent's own settings file, shown so it is not a mystery. */
  path: string
  exists: boolean
  hooksInstalled: boolean
  /** A step installing cannot do for the user, if this agent has one. */
  note?: string
}

export interface SpawnRequest {
  paneId: string
  workspaceId: string
  cwd: string
  shell: ShellKind
  cols: number
  rows: number
  /** Agent conversation to pick back up once the shell has drawn a prompt. */
  resumeSession?: AgentSession
  /**
   * A conversation to branch into this new pane: Claude Code opens a copy of
   * it under a new id, and the original goes on untouched in its own pane.
   */
  forkSession?: AgentSession
  /** Which distribution, when `shell` is `wsl`. Blank means WSL's default. */
  wslDistro?: string
  /** Which host, when `shell` is `ssh`. Blank leaves the pane unspawned. */
  sshHost?: string
}

/**
 * Where a shell that is not on this machine connects to.
 *
 * Two shells need one, for different reasons, and passing them around as a
 * single value is what stops every function that carries one from growing a
 * second parameter and a second `if`. Both fields are optional and at most one
 * is ever set — `shellTargetFor` is what guarantees that.
 */
export interface ShellTarget {
  /** Which distribution, when the shell is `wsl`. */
  wslDistro?: string
  /** Which host, when the shell is `ssh`. */
  sshHost?: string
}

/**
 * Keeps only the field the chosen shell actually uses.
 *
 * The rule this enforces is that a target belongs to the shell that asked for
 * it. Switching a pane from WSL to zsh must forget the distribution, or
 * switching back later would silently reuse a distro you last chose months ago;
 * switching from WSL to SSH must not leave both fields set, or the persisted
 * document would say two contradictory things about one pane.
 */
export function shellTargetFor(
  shell: ShellKind | undefined,
  target: ShellTarget | undefined
): ShellTarget {
  if (shell === 'wsl') return target?.wslDistro ? { wslDistro: target.wslDistro } : {}
  if (shell === 'ssh') return target?.sshHost ? { sshHost: target.sshHost } : {}
  return {}
}

/**
 * Whether this pane's shell runs on a different machine.
 *
 * The question every local-filesystem feature has to ask before it uses a
 * pane's `cwd`. WSL deliberately answers false: its directories are real local
 * paths under `\\wsl.localhost\…`, which is the whole reason the file tree and
 * git status work inside a WSL workspace without knowing what WSL is. SSH
 * answers true, and there is nothing to be done about it — the folder is on
 * another machine and no local call can reach it.
 */
export function isRemoteShell(shell: ShellKind | undefined): boolean {
  return shell === 'ssh'
}

/** Payload pushed from main to renderer for every batch of PTY output. */
export interface PtyOutput {
  paneId: string
  data: string
}

export interface PtyExit {
  paneId: string
  exitCode: number
  signal?: number
}

/** Live cwd / title updates parsed out of the PTY stream in the main process. */
export interface TerminalMeta {
  paneId: string
  cwd?: string
  title?: string
  /** Reported by the agent's SessionStart hook; recorded against the pane. */
  agentSession?: AgentSession
  /** The command line just submitted, from shell integration's OSC 133;E. */
  lastCommand?: string
  /**
   * The line was typed by the app rather than by a person — the agent-resume
   * command a restored pane re-enters with, and nothing else.
   *
   * Carried so the history can leave it out. A restored workspace types one of
   * these into every agent pane, so a week of restarts buries the commands you
   * actually ran under `claude --resume <id>` lines that are no use to anybody:
   * each names a conversation that has already been resumed.
   */
  synthetic?: boolean
}

/**
 * Whether a pane is currently producing sustained output.
 *
 * Observed from throughput alone, so it is available for every pane including
 * the ones with no shell integration. It says a pane is busy; it deliberately
 * says nothing about *why* it stopped — that is what the declared agent state
 * below is for.
 */
export type PaneActivity = 'active' | 'idle'

/** State an agent declares about itself, never inferred. */
export type AgentRunState = 'blocked' | 'working' | 'failed' | 'idle' | 'unknown'

/**
 * One answer a blocked agent will accept.
 *
 * The agent supplies both the label a human reads and the exact bytes that
 * pick it, because we are a relay and not an interpreter: we do not know how to
 * answer a Claude Code permission prompt or somebody's custom menu, and
 * guessing would make us depend on their UI never changing.
 */
export interface AgentChoice {
  id: string
  label: string
  /** A key name from the closed vocabulary in `agentState.ts`. */
  key?: string
  /** Literal text, as an alternative to a key. */
  text?: string
  /** Picked when an answer names no choice. */
  isDefault?: boolean
}

export interface PaneAgentState {
  paneId: string
  state: AgentRunState
  /** Stopped at the usage limit, and when that ends. Gone when a turn starts. */
  limit?: LimitWait
  /** True while the agent is parked on a human. */
  awaitingHuman: boolean
  /**
   * When this pane's terminal last produced a byte, if anything is watching.
   *
   * Not something an agent declares — it is measured from the PTY, and it is
   * the second of the two clocks the wake lock reads. A turn that goes twenty
   * minutes between hooks is still visibly alive here. See
   * `shared/powerLock.ts`.
   */
  lastOutputAt?: number
  /** Refcount, so a nested subagent finishing can't clear the outer run. */
  runDepth: number
  blockedReason: string | null
  choices: AgentChoice[]
  /** When an answer was last relayed in, or null. */
  answeredAt: number | null
  model?: string
  contextPct?: number
  tokens?: string
  /**
   * How far through the work the agent says it is, 0–100.
   *
   * Declared, never inferred — the same rule as the state itself. Nothing here
   * can know what fraction of a job is done, and a bar this app invented would
   * be a guess wearing the clothes of a measurement.
   *
   * Held to the same freshness rule as the other metadata: a number nobody has
   * updated in a minute stops being shown. A bar frozen at 60% for an hour is
   * worse than no bar, because it is the one thing on screen that looks like it
   * is still being maintained.
   */
  progress?: number
  /**
   * When this pane last reported anything, as epoch milliseconds.
   *
   * Exposed for the wake lock, which cannot trust `state` on its own. Nothing
   * expires `runDepth`: an agent that is killed, or whose `runEnd` hook never
   * fires, stays `'working'` for as long as the app runs. On a badge that is a
   * cosmetic lie. On something holding a laptop open it is a flat battery by
   * morning, and an invisible one, because a machine failing to sleep is not a
   * thing anybody notices in time.
   *
   * So the lock reads this instead and stops counting a pane that has gone
   * quiet. The badge stays optimistic, which is the right behaviour for a
   * badge; the lock is made sceptical, which is the right behaviour for a lock.
   */
  updatedAt: number
}

/** Pushed whenever a pane's observed activity or declared state changes. */
export interface PaneStatus {
  paneId: string
  activity?: PaneActivity
  agent?: PaneAgentState
  /**
   * A command that is not an agent — a build, a test run, a dev server — has
   * been running for a couple of seconds (true), or has ended (false). From
   * shell integration's 133;C/D, so a shell without it never reports one.
   */
  command?: boolean  /**
   * The long-running jobs started from this pane, as `iaw job` declared them.
   * Always the whole list, so an empty array is news too: the last one went.
   * See `shared/jobs.ts`.
   */
  jobs?: PaneJob[]
  /** The named statuses this pane has put on its workspace row; always the whole list. */
  pills?: StatusPill[]
}

/**
 * What the clipboard is offering as a picture.
 *
 * The two are not the same thing and cannot be handled the same way. `file` is
 * an image somebody copied in Finder or Explorer, and the path is the whole
 * answer — the pasteboard's *picture* for that copy is the file's icon, which
 * is how a screenshot pasted as a generic PNG document. `pixels` is a screen
 * capture, which exists only on the clipboard and has no path to give.
 */
export interface ClipboardImage {
  /** An image file the clipboard points at, if it points at one. */
  file: string | null
  /** Whether there are pixels on the clipboard worth a paste keystroke. */
  pixels: boolean
}
