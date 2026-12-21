// Part of `src/shared/types.ts`, which re-exports it. Import from there.
import type { ImageFilter, ImageLayout, ImageSort, TreeSort } from '../images'
import type { KeepAwakeMode } from '../powerLock'
import type { InterfaceTheme, TerminalTheme } from '../themes'
import type { ConsentState, HistoryScope, NestingMarker, ShellKind } from '../types'
import type { WorkspacePreset } from '../workspacePreset'
import type { WorkspaceOrder } from '../workspaceUsage'
import type { OpenWithApp, WeatherPlace, WeatherProvider } from './system'

export type NotificationTrigger =
  | 'bell'
  | 'osc'
  | 'command-finished'
  | 'idle'
  | 'exit'
  | 'cli'
  | 'blocked'

export interface TerminalAlert {
  /** The pane that raised it — panes, not tabs, own shells. */
  paneId: string
  workspaceId: string
  trigger: NotificationTrigger
  title: string
  body: string
}

/** An alert once the renderer has recorded it for the notification panel. */
export interface NotificationRecord extends TerminalAlert {
  id: string
  at: number
  read: boolean
  /** Resolved at record time so the panel still reads well after a rename. */
  where: string
}

export interface NotificationSettings {
  enabled: boolean
  sound: boolean
  soundName: SoundName
  volume: number
  /** Only notify when the app window is unfocused or the pane isn't visible. */
  onlyWhenUnattended: boolean
  onBell: boolean
  onCommandFinished: boolean
  /** Commands shorter than this many seconds never notify on finish. */
  minCommandSeconds: number
  onIdle: boolean
  idleSeconds: number
  onExit: boolean
  /** Flash the taskbar button when a background pane needs attention. */
  flashTaskbar: boolean
}

export type SoundName = 'chime' | 'ping' | 'knock' | 'rise'

export interface Settings {
  shell: ShellKind
  customShellPath: string
  customShellArgs: string
  /** Inject OSC reporting into the shell for cwd tracking + command markers. */
  shellIntegration: boolean
  /**
   * The ring of history a new terminal starts on.
   *
   * Set by flipping the corner control on any pane rather than in the settings
   * panel: a second control for one value is two things that can disagree, and
   * the corner is where the decision is actually made. Flipping it says both
   * "this pane" and "and from now on, new ones too", which is what somebody who
   * has set it three times in a row means.
   *
   * Ships as `terminal` — this pane's own commands. The widest ring is the most
   * impressive default and the least useful one: what you nearly always want
   * from the Up arrow is the thing *you just ran here*, not the thing you ran
   * in some other window an hour ago.
   */
  historyScope: HistoryScope
  /**
   * How the git pane lists changed files: by path, or biggest first.
   *
   * By path is git's own order and the default, because it keeps a folder's
   * files together. Biggest first is for the question the sizes were added to
   * answer — "what is making this save so large" — where the answer should be
   * the first row rather than somewhere in the middle.
   */
  gitFileOrder: 'name' | 'size'
  /**
   * Whether pasting a picture opens the notes editor instead of pasting it.
   *
   * Off, and that is the important part. An ordinary paste is muscle memory and
   * has to stay instant; taxing every paste to serve the occasional one that
   * wants notes is the wrong trade, and it would also change what the agent
   * *receives*. With this off, pixels on the clipboard reach the program as a
   * `Ctrl+V` keystroke so it reads the clipboard itself — see `paste` — and
   * turning this on replaces that with a file path, which is a real difference
   * to anything on the other end.
   *
   * On for the people who paste a screenshot in order to point at it, every
   * time. The menu and the palette stay for everyone else.
   */
  notesOnPaste: boolean
  /**
   * The badge colour in the image-notes editor, as `#rrggbb`.
   *
   * Remembered rather than asked for every time, because the next screenshot is
   * usually of the same thing — but chosen *in that editor* rather than in
   * Settings or in a theme, because it is a decision about one picture: an
   * amber badge cannot be found on an amber screenshot, and that is only ever
   * obvious while looking at the screenshot.
   *
   * Only the fill is stored. The ring and the numeral are derived from it, so
   * there is no way to save a black badge with a black edge — see
   * `contrastOn` in imageNotes.ts.
   */
  imageNoteColor: string
  /**
   * Whether a finished agent turn leaves its facts along the bottom of the pane.
   *
   * On, because the numbers are already on the disk and the strip is the only
   * place anybody sees them — but a setting rather than a fact, because it
   * occupies a line of a terminal and somebody working in a short pane will
   * want that line back.
   */
  showTurnSummary: boolean
  /** Whether the project's files are copied before each prompt, so one can be undone. See `main/turnFiles.ts`. */
  turnCopies: boolean
  /**
   * The interface theme: app chrome, and the window properties that go with it
   * — transparency, backdrop, corner rounding, workspace markers.
   */
  themeId: string
  /**
   * The terminal theme, contributing its palette and nothing else: the five
   * core colours and the sixteen ANSI slots.
   *
   * Separate because these are the two things nobody publishes together. Every
   * shared colour scheme in the world — Ghostty, Windows Terminal, iTerm — is a
   * terminal palette with no opinion about a sidebar, which is why importing
   * one has to *invent* a chrome palette by mixing its background and
   * foreground. Splitting the selection means an imported scheme can be worn by
   * the terminal without dictating the app around it.
   *
   * Core and ANSI stay together on purpose: they are tuned against each other,
   * and a background from one scheme under an ANSI set from another is how text
   * ends up invisible.
   *
   * Absent means "same theme as the interface", which is what every existing
   * install has been doing.
   */
  terminalThemeId?: string
  /** Saved terminal palettes, including everything imported from Ghostty or WT. */
  customTerminalThemes?: TerminalTheme[]
  /** Saved interface themes: chrome, plus the window properties beside it. */
  customThemes: InterfaceTheme[]
  fontFamily: string
  fontSize: number
  lineHeight: number
  cursorBlink: boolean
  cursorStyle: 'block' | 'underline' | 'bar'
  scrollback: number
  /**
   * Lines kept for a pane you have not looked at in a while. 0 never trims.
   *
   * The largest thing this app holds is terminal buffers, and they only ever
   * grow: xterm allocates lines as output arrives and never gives them back
   * until the pane is closed. At two hundred columns a full ten-thousand-line
   * buffer is roughly twenty-four megabytes, per pane, for as long as the app
   * is open — and a session that visits twenty panes is holding twenty of them.
   *
   * So a pane nobody has looked at for half an hour keeps this many lines
   * instead. **This discards them**: the lines are gone from that pane, not
   * paged out, and switching back does not bring them back. That is why it is a
   * number you choose rather than something clever done behind your back, and
   * why the default is generous rather than tight.
   *
   * The trade is honest in the usual case: the panes holding the most are the
   * ones you opened once, watched a build in, and never returned to.
   */
  hiddenScrollback: number
  /**
   * Minutes an off-screen agent pane may idle before its shell is released.
   *
   * The largest thing this app *causes* is not its own memory, it is the agents
   * running in it: `claude.exe` sits at around half a gigabyte per pane and
   * brings a per-session MCP server and a conhost with it, so three panes
   * nobody is looking at were 1.5 GB of a 15 GB machine. Idle, resumable, and
   * expensive is an unusual combination, and it is worth acting on.
   *
   * After this many minutes off screen, such a pane's shell is ended. The pane
   * itself stays exactly where it was, with its screen, and says what happened;
   * the next key you press starts a shell and types `claude --resume <id>`, the
   * same line a restored pane types after the app restarts.
   *
   * Only ever agent panes — see `mayRelease`, which holds every condition and
   * the reason for each. 0 never releases anything.
   */
  idleAgentRelease: number
  /**
   * Whether a working agent keeps the machine awake.
   *
   * The problem it solves is the one that costs a whole night: an agent is
   * given a long job, the machine is left to get on with it, and it suspends
   * ten minutes later with the job a tenth done. Nothing is lost, but nothing
   * happened either, and you do not find out until the morning.
   *
   * `'ac'` is the default and is the reason this is three values rather than a
   * checkbox. On a desktop it is indistinguishable from `'on'`, because a
   * desktop is always on mains. On a laptop it does the thing you would have
   * chosen anyway: hold the machine up while it is plugged in, and never hold
   * a battery open on its behalf. A flat battery in a bag is a worse outcome
   * than a job that waited.
   *
   * What holds the machine awake is `'working'` and only `'working'` — see
   * `shared/powerLock.ts`, which owns the decision and explains why an agent
   * parked on a permission prompt deliberately does not count.
   */
  keepAwake: KeepAwakeMode
  /**
   * Draw with the processor instead of the graphics card.
   *
   * Off, because the card is faster at what a terminal does and every machine
   * with one should use it. On, for the machine where the *memory* matters more
   * than the speed: measured here, the GPU process alone held 267 MB of a
   * 15 GB machine, and switching it off gives most of that back. Terminals then
   * draw through xterm's DOM renderer, which is slower — noticeably so on a
   * full-screen program repainting constantly, and not at all at a prompt.
   *
   * Also the thing to try when the graphics driver is unstable. This app has
   * seen a `VIDEO_MEMORY_MANAGEMENT_INTERNAL` bugcheck on a machine running it,
   * and while the cause of that was ours — a WebGL context per pane, never
   * released, past the limit Chromium allows — a driver that keeps falling over
   * is a driver worth taking out of the picture.
   *
   * Read once, before the window exists, because that is the only moment
   * Electron accepts it. Changing it needs a restart, and the setting says so.
   */
  useSoftwareRendering: boolean
  /**
   * Which coins the crypto block shows, and in what.
   *
   * Written the way people talk — `btc, eth, ltc` — and turned into the ids the
   * API wants in `parseCoins`, which also passes anything it does not recognise
   * straight through so an unusual coin still works.
   */
  cryptoCoins: string
  /** Three letters: `eur`, `usd`, `gbp`. Whatever CoinGecko will quote in. */
  cryptoCurrency: string
  /** Folder a workspace created from the + button starts in. Blank = home. */
  newWorkspaceDir: string
  /**
   * The page a new browser pane opens on.
   *
   * A setting rather than a constant because the answer is personal and it
   * changes: it is the dev server you usually run, or the docs you always have
   * open. Blank falls back to the built-in default.
   */
  browserHome: string
  /** Ctrl+C copies when there is a selection instead of sending SIGINT. */
  copyOnSelectionCtrlC: boolean
  /**
   * Programs in a pane may copy to the clipboard (OSC 52), as vim, tmux and
   * anything over SSH do. Never lets them read it.
   */
  programsCanCopy: boolean
  confirmCloseRunning: boolean
  /**
   * How large the workspace list is drawn, 1 being the built-in size.
   *
   * A zoom, not a font size: the rows, the colour dots, the nesting indents and
   * the text all scale together, because a 20px name in a 34px row is a list
   * that has grown out of its own furniture. Exactly what Ctrl+scroll does to a
   * file tree, and on the same ladder of stops, so one notch means one notch
   * wherever the pointer is.
   *
   * Its own setting rather than the theme's `fontSize`, which is the terminals',
   * or its `uiScale`, which is the whole interface. This is one list that some
   * people want to read across the room and others want out of the way, and
   * neither of those is an opinion about the rest of the app.
   *
   * Persisted, unlike a pane's zoom, because the sidebar is not reopened — it
   * is simply always there, and a size you set once should still be set
   * tomorrow.
   */
  sidebarZoom: number
  /** Show the current git branch beside each workspace. */
  showGitBranch: boolean
  /** Show the branch's GitHub pull request beside it (needs the GitHub CLI, `gh`). */
  showPullRequest: boolean
  /**
   * Show how many tabs each workspace holds, beside its name.
   *
   * Off by default: it is a number that changes constantly and answers a
   * question nobody asks, and the sidebar is calmer without it.
   */
  showTabCount: boolean
  /**
   * Show each workspace folder's size, beside its name.
   *
   * Only ever the last measurement — the space pane's, or "measure all" — so
   * a workspace nobody has measured shows nothing rather than costing a walk
   * of its folder on every start.
   */
  showWorkspaceSize: boolean
  /**
   * Mark a workspace when another machine has work in it you have not seen.
   *
   * On by default, unlike the other two, because it is not a preference about
   * what a list looks like — it is the whole of what Relay reports, and it only
   * ever appears when there is something to report. Off is for somebody who
   * works on one machine and does not want to be told about it.
   *
   * Needs a shared folder set to show anything at all. See `relay.ts`.
   */
  showRelayWarning: boolean
  /**
   * Fetch every project once, shortly after the app starts.
   *
   * On by default: a fetch only downloads what the remote has and moves the
   * `origin/…` markers — no file, branch or commit of yours is touched — and it
   * is the only way this machine learns about work you pushed from another
   * one. Relay sees work that has *not* been pushed; this sees work that has.
   * Never asks for a password: a project that needs one is skipped.
   */
  gitFetchOnStart: boolean
  /**
   * Fetch a project when its git pane is shown or clicked into, at most once
   * every two minutes. On by default — that is the moment you are about to act
   * on what the remote has.
   */
  gitFetchOnGitPane: boolean
  /**
   * Fetch every project this often, in minutes. 0 is never.
   *
   * Never by default. Starting the app and looking at a git pane already cover
   * the moments the answer is wanted; a timer adds `git.exe` launches all day
   * for news nobody is looking at, and on Windows each launch is not free.
   */
  gitFetchEveryMinutes: number
  /**
   * A folder every machine you work from can see — a synced drive, a share.
   *
   * One folder for the two features that need one: token totals pooled across
   * machines (`tokenShare.ts`) and Relay (`relay.ts`). Each makes its own
   * subfolder inside it, so what they write stays separable even though what
   * they are pointed at is not.
   *
   * Blank, which is off, and blank is also the entire switch. There is no
   * companion toggle, which means the two states a toggle makes possible — on
   * with nowhere to write, off with a path sitting there looking live — simply
   * do not exist. Off is the honest default: this reads and writes files
   * somewhere the user chose, and nothing should start doing that on its own.
   *
   * Was `tokenShareDir`, when only one feature used it. `normalize` in
   * `state.ts` carries the old key over.
   */
  sharedDir: string
  /**
   * What leaves the app when a file is dragged out of it.
   *
   * `file` starts an operating-system drag, so the file itself arrives in
   * FileZilla, an upload box or a mail attachment. `path` puts the location on
   * the drag as text, which is what every part of *this* app reads and what a
   * terminal wants typed at a prompt.
   *
   * `auto`, the default, is `file` for anything that is a real file on this
   * machine and `path` for anything that is not — a folder inside WSL has a
   * Windows path that looks like a location and is not one the rest of the
   * desktop can open, and starting a file drag for it would hand other programs
   * something they cannot use.
   *
   * A setting rather than a decision, because the right answer depends on what
   * somebody spends the day dragging *into*, and both answers are defensible.
   */
  fileDrag: 'auto' | 'file' | 'path'
  /**
   * Publish the commands you run to the shared folder, for the other machines.
   *
   * Off, and off is not merely the default — this is the one thing Relay can
   * publish that is dangerous in the clear, so it is opt-in and it does nothing
   * at all without a passphrase. A command line carries bearer tokens,
   * connection strings and whatever somebody pasted, and a synced folder keeps
   * version history that outlives any deletion.
   *
   * Commands are redacted for the obvious shapes and then encrypted; neither is
   * a guarantee and both are described where the setting is. See
   * `shareCrypto.ts`.
   */
  shareCommands: boolean
  /**
   * Extra columns beside each name in the file tree: how big a file is, and
   * when it last changed.
   *
   * Both off by default. The tree is a place to find a file and open a shell
   * next to it, not a file manager, and two columns of numbers is what turns a
   * narrow pane into something you have to read rather than glance at. They are
   * switched from the tree's own menu, where the folder you are looking at is.
   */
  treeShowSize: boolean
  treeShowModified: boolean
  /**
   * How the file tree orders each folder. Folders lead whatever this says.
   *
   * A setting rather than per-pane state: "newest first" is how you are working
   * that afternoon, not a property of one folder, and two trees side by side
   * sorted differently is a bug report waiting to happen.
   */
  treeSort: TreeSort
  treeSortDesc: boolean
  /**
   * What a new images pane starts as. Each pane then owns its own — you might
   * want one folder as a contact sheet and another as a board.
   */
  imageLayout: ImageLayout
  imageSort: ImageSort
  imageSortDesc: boolean
  /**
   * How images are resampled. `smooth` for photographs, `pixel` for pixel art,
   * where the blur a default filter adds is the thing being examined.
   */
  imageFilter: ImageFilter
  /** Include images in subfolders, not just the folder itself. */
  imageRecursive: boolean
  /**
   * Shrink the arrangement until all of it fits without scrolling.
   *
   * Off by default: with a hundred images "fits" means postage stamps, and the
   * useful default is a readable size you scroll through. It is the toggle you
   * reach for with a dozen references open at once, which is the PureRef case.
   */
  imageFit: boolean
  /**
   * Show Claude Code's 5-hour and 7-day limit usage in the status bar.
   *
   * Reads Anthropic's usage endpoint with the OAuth token Claude Code is
   * already signed in with, every few minutes. On by default because it is the
   * number you want before starting something long, and off is one switch away.
   */
  showUsageMonitor: boolean
  /**
   * Show this machine's load, memory, disk and network under the usage rows.
   *
   * Four lines rather than the whole monitor pane: the question the sidebar
   * answers is "is the machine coping", and the pane is there for "with what".
   * Off by default, unlike the usage rows above it — those come from a network
   * call this app makes anyway, and this one starts a small process every few
   * seconds, which is not a thing to switch on for somebody without asking.
   */
  showSystemMonitor: boolean
  /**
   * Keep each pane's screen on disk so a restored pane comes back with what it
   * was showing. Only reached when the shell itself did not survive — see
   * `keepSessionsAlive`.
   */
  restoreScrollback: boolean
  /**
   * Whether shells outlive the app.
   *
   * On, the pseudo-terminals are owned by the session broker rather than by
   * this process, so quitting detaches and reopening reattaches to the same
   * live shells. Off, they run in-process and end with the window, which is
   * what this app did before the broker existed.
   *
   * Worth offering rather than assuming: a background process holding shells
   * open is exactly the kind of thing somebody may not want on a shared or
   * locked-down machine, and "my terminals keep running after I quit" is a
   * surprise if you did not ask for it.
   */
  keepSessionsAlive: boolean
  /**
   * What an editor does when the file under it changes on disk.
   *
   * `auto` re-reads a pane with nothing unsaved in it, which is what a file
   * changed by a build, a formatter or another program should look like: the
   * new text, without being asked about it. `ask` puts a bar up instead, for
   * anyone who would rather nothing moved under them.
   *
   * A pane *with* unsaved edits always asks, whatever this says. Both versions
   * matter then, and there is no answer the app can pick that is not a guess
   * about which one somebody wants to keep.
   */
  refreshChangedFiles: 'ask' | 'auto'
  /**
   * Re-enter the agent conversation a pane was in when it comes back, by
   * running `claude --resume <id>` at its first prompt. Needs the Claude Code
   * integration, which is what reports the session id in the first place.
   */
  resumeAgentSessions: boolean
  /**
   * Program that "Open in editor" hands a file to. Blank means whatever Windows
   * associates with the extension.
   *
   * The reader pane is read-only on purpose — editing means save semantics,
   * encodings, conflict handling and eventually a language server — so this is
   * how a file gets edited: by the editor you already use.
   */
  externalEditor: string
  /**
   * The programs listed under "Open with" on a file, in the order shown.
   * Configured by hand — nothing is detected.
   */
  openWithApps: OpenWithApp[]
  /**
   * Where the weather and air blocks look, and which service answers.
   *
   * Empty coordinates mean the blocks say so and ask nothing of the network —
   * see `readWeather`. The key is only read by the provider that needs one.
   */
  weatherProvider: WeatherProvider
  weatherPlace: string
  weatherLat: string
  weatherLon: string
  weatherKey: string
  /**
   * Places kept to switch between, in the order they were saved.
   *
   * Separate from the three fields above, which are the one in *use*: a saved
   * place is a bookmark, and the block reads from the location, not from the
   * list. That split is what lets somebody try a coordinate without disturbing
   * the places they keep, and it is why nothing here needed migrating — a
   * document written before this has no list and one location, which is exactly
   * what it had before.
   *
   * The provider and the key are not part of a place. A key belongs to an
   * account and a provider is a preference about who to ask; neither changes
   * because you looked at a different city.
   */
  weatherPlaces: WeatherPlace[]
  /** "Open in ia_workspaces" on folder right-click. Writes to HKCU. */
  explorerContextMenu: boolean
  /** Which glyph marks a nested workspace. See `NestingMarker`. */
  nestingMarker: NestingMarker
  /**
   * Whether we may write outside our own data folder — currently `~/.claude`.
   * Asked once; `declined` is remembered so we stop asking, and switching back
   * to `declined` undoes whatever was installed.
   */
  agentIntegration: ConsentState
  /**
   * Look for a newer release once, shortly after the window opens.
   *
   * A check that runs on every launch is the only kind that catches an update
   * you were not already looking for, which is the point — but it is also a
   * network call the app makes without being asked, so it is a switch.
   */
  checkUpdatesAtStartup: boolean
  /**
   * Getting up every so often: after `moveEveryMin` minutes at the machine,
   * the app is covered by a break of `moveBreakMin` minutes with an exercise to
   * do. See `shared/moveBreaks.ts`.
   */
  moveBreaks: boolean
  moveEveryMin: number
  moveBreakMin: number
  /** What there is to exercise with, and what to spare. See `EQUIPMENT` and `STRAINS`. */
  moveEquipment: string[]
  moveAvoid: string[]
  /** Kinds of exercise left out of breaks, by id. See `KINDS`. Empty: every kind. */
  moveKindsOff: string[]
  /** A sound when a break's countdown ends — the notification sound, at its volume. */
  moveSound: boolean
  /** Once a break is owed, the most minutes it waits for a pause in your work. 0: on time. */
  moveWaitMin: number
  /**
   * One ntfy topic or address that everything below is sent to, so a phone —
   * and a watch or band paired with it — buzzes. Blank: nothing sent. See
   * `main/phoneNotifier.ts`.
   */
  phoneNtfy: string
  phoneBreakStart: boolean
  phoneBreakEnd: boolean
  /** An agent asking you something, while you are away from the computer. */
  phoneAgentAsks: boolean
  /** An agent finishing a turn, while you are away from the computer. */
  phoneAgentDone: boolean
  /** Minutes without keyboard or mouse that count as away, for the agent ones. */
  phoneAwayMin: number
  /**
   * How the workspace list is sorted, nesting kept: the order you dragged, by
   * name, by folder size, or by how much you work in each. See
   * `shared/workspaceUsage.ts`.
   */
  workspaceOrder: WorkspaceOrder
  /** Sorted by use, the counted time halves every this many days. */
  workspaceHalfLifeDays: number
  /** Tab layouts saved from a workspace, paths relative to its folder. See `shared/workspacePreset.ts`. */
  workspacePresets: WorkspacePreset[]
  /** The preset a new workspace starts with, by name; blank for one terminal. */
  newWorkspacePreset: string
  notifications: NotificationSettings
}

export const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  enabled: true,
  sound: true,
  soundName: 'chime',
  volume: 0.5,
  onlyWhenUnattended: true,
  onBell: true,
  onCommandFinished: true,
  minCommandSeconds: 20,
  onIdle: false,
  idleSeconds: 30,
  onExit: false,
  flashTaskbar: true,
}

export const DEFAULT_SETTINGS: Settings = {
  shell: 'powershell',
  customShellPath: '',
  customShellArgs: '',
  shellIntegration: true,
  showTurnSummary: true,
  turnCopies: true,
  notesOnPaste: false,
  imageNoteColor: '#d29922',
  historyScope: 'terminal',
  gitFileOrder: 'name',
  themeId: 'graphite',
  customThemes: [],
  customTerminalThemes: [],
  fontFamily: 'Cascadia Mono, Consolas, "Courier New", monospace',
  fontSize: 14,
  // Must be 1: any padding between rows breaks the box-drawing characters that
  // TUIs like Claude Code draw their frames with — `│` stops meeting the `│`
  // on the row below and the border comes out as dashes.
  lineHeight: 1,
  cursorBlink: true,
  cursorStyle: 'bar',
  scrollback: 10000,
  hiddenScrollback: 2000,
  // Off. It ends processes, and a default that ends processes has to be one the
  // user chose — the setting explains the trade and the memory it gives back.
  idleAgentRelease: 0,
  // Mains-only. See the field: it is `'on'` on every desktop, and the safe
  // choice on every laptop, so it is the one default that needs no warning.
  keepAwake: 'ac',
  useSoftwareRendering: false,
  cryptoCoins: 'btc, eth, ltc',
  cryptoCurrency: 'eur',
  // Blank means the home folder, which is the only sensible default on a
  // machine we know nothing about.
  newWorkspaceDir: '',
  browserHome: '',
  copyOnSelectionCtrlC: true,
  programsCanCopy: true,
  confirmCloseRunning: true,
  sidebarZoom: 1,
  showGitBranch: true,
  showPullRequest: true,
  showTabCount: false,
  showWorkspaceSize: true,
  showRelayWarning: true,
  gitFetchOnStart: true,
  gitFetchOnGitPane: true,
  gitFetchEveryMinutes: 0,
  sharedDir: '',
  fileDrag: 'auto',
  shareCommands: false,
  treeShowSize: false,
  treeShowModified: false,
  treeSort: 'name',
  treeSortDesc: false,
  imageLayout: 'rows',
  imageSort: 'name',
  imageSortDesc: false,
  imageFilter: 'smooth',
  imageRecursive: false,
  imageFit: false,
  showUsageMonitor: true,
  showSystemMonitor: false,
  restoreScrollback: true,
  keepSessionsAlive: true,
  refreshChangedFiles: 'auto',
  resumeAgentSessions: true,
  externalEditor: '',
  openWithApps: [],
  weatherProvider: 'open-meteo',
  weatherPlace: '',
  weatherLat: '',
  weatherLon: '',
  weatherKey: '',
  weatherPlaces: [],
  explorerContextMenu: false,
  nestingMarker: 'hook',
  agentIntegration: 'unset',
  checkUpdatesAtStartup: true,
  moveBreaks: true,
  moveEveryMin: 25,
  moveBreakMin: 5,
  moveEquipment: [],
  moveAvoid: [],
  moveKindsOff: [],
  moveSound: true,
  moveWaitMin: 20,
  phoneNtfy: '',
  phoneBreakStart: true,
  phoneBreakEnd: true,
  phoneAgentAsks: true,
  phoneAgentDone: false,
  phoneAwayMin: 2,
  workspaceOrder: 'manual',
  workspaceHalfLifeDays: 14,
  workspacePresets: [],
  newWorkspacePreset: '',
  notifications: DEFAULT_NOTIFICATIONS,
}

/**
 * The colours a workspace can be marked with.
 *
 * Two rows of eight. The first row is the original set and stays first, so the
 * colour a workspace was assigned by position does not move when the palette
 * grows. The second is the same hues at a different weight plus the gaps the
 * first row left — pink, indigo, teal-green, brown — chosen to stay apart from
 * each other at 8px, which is the size the sidebar dot actually is.
 */
export const WORKSPACE_COLORS = [
  '#8f8f8f',
  '#7fb069',
  '#e8873a',
  '#b48ead',
  '#e0614f',
  '#54b0ac',
  '#d9a84e',
  '#6f9ec9',
  '#c9738f',
  '#4f9d5d',
  '#c25f2c',
  '#8b7fd4',
  '#a8443c',
  '#3d8f9e',
  '#a8862f',
  '#4a72a8',
] as const
