import type { ShellKind, ShellTarget, WindowPlacement } from '../../shared/types'

/** Operations the UI components need from the app shell. */
export interface UiActions {
  selectWorkspace(workspaceId: string): void
  /** `parentId` nests the new workspace inside that one. */
  addWorkspace(parentId?: string): void
  /** Saves the workspace's tabs as a preset, asking for its name. */
  savePreset(workspaceId: string): void
  /** Adds a preset's tabs to the workspace. */
  loadPreset(workspaceId: string, name: string): void
  /** Creates a git worktree and a workspace sitting in it, nested under this one. */
  newWorktree(workspaceId: string): void
  /** Asks for a task and starts a Claude Code cloud session on it. See `cloudTask.ts`. */
  runInCloud(workspaceId: string): void
  /** Lists the cloud sessions and brings the one picked into a new tab here. */
  pickUpFromCloud(workspaceId: string): void
  changeWorkspaceFolder(workspaceId: string): void
  removeWorkspace(workspaceId: string): void

  selectTab(workspaceId: string, tabId: string): void
  newTab(workspaceId: string, cwd?: string): void

  /** A tab into a window of its own — at `at`, in screen coordinates, when it was dragged there. */
  moveTabToNewWindow(tabId: string, at?: WindowPlacement): void
  moveTabToWindow(tabId: string, windowId: string): void
  /** Every tab of a workspace into a window of its own: the workspace, on another screen. */
  moveWorkspaceToNewWindow(workspaceId: string): void
  moveWorkspaceToWindow(workspaceId: string, windowId: string): void
  /**
   * A fresh terminal of this workspace in another window — how one workspace
   * comes to span several monitors without moving anything it already has.
   */
  newTabInWindow(workspaceId: string, windowId: string): void
  /** A new window on this workspace, with a fresh terminal and nothing moved. */
  newWindow(workspaceId: string): void
  /** Every workspace and agent at a glance, in a window of its own. */
  openOverview(): void
  /** One pane into a window of its own, lifted out of its tab if it shares one. */
  movePaneToNewWindow(paneId: string): void
  /** A whole tab that is a file tree, rather than a pane beside terminals. */
  newFileTab(workspaceId: string, cwd?: string): void
  /** Show or hide the app-wide "waiting for you" panel. */
  openInbox(workspaceId: string): void
  /** Focus this workspace's working-tree diff, opening it if it isn't already. */
  openDiff(workspaceId: string): void
  /**
   * Focus this workspace's history — the picture of every save and the lines
   * they sit on — opening it if it isn't already.
   */
  openHistory(workspaceId: string): void
  /**
   * Open a compare tab. Files can be given, or dropped onto the pane after.
   *
   * Always a new tab: a compare is about one specific pair, so reusing an open
   * one would discard the comparison you were reading.
   */
  openCompare(workspaceId: string, left?: string, right?: string): void
  /** Focus this workspace's search tab, opening it if it isn't already. */
  /** `cwd` searches somewhere other than the workspace — the vault, say. */
  openSearch(workspaceId: string, cwd?: string): void
  /** Focus the running-processes pane, opening it if none is open. */
  openPorts(workspaceId: string): void
  /** What this workspace has spent on Claude, as a tab. */
  openTokens(workspaceId: string): void
  /** The commands you actually run in this project, as a tab. */
  openRunbook(workspaceId: string): void
  /** Every prompt you have sent an agent, across every project, as a tab. */
  openPrompts(workspaceId: string): void
  /** How much room this project takes, and getting it back, as a tab. */
  openSpace(workspaceId: string): void
  /**
   * Numbers a picture from the clipboard and types the result into a pane.
   *
   * With no `paneId` it uses the focused terminal, which is what the palette
   * means. Reachable from the tab menu, the pane menu and the palette because
   * the pane menu alone was not reachable at all: a pane header only exists
   * once a tab is split, so an unsplit tab — the ordinary case — had no way in.
   */
  addImageNotes(paneId?: string): void
  /** Time on this project, what is left to do, and a timer, as a tab. */
  openFocus(workspaceId: string): void
  /** Where the day went, across every project, as a tab. */
  openDay(workspaceId: string): void
  /**
   * A canvas of connected notes, as a tab.
   *
   * With no file it is a new untitled canvas, which asks for a name the first
   * time it is saved rather than inventing one; with a file it is that canvas,
   * and a workspace may hold as many as it has files. One pane per *named*
   * file — two panes on one canvas would save over each other.
   */
  openCanvas(workspaceId: string, file?: string): void
  /** Focus the machine monitor, opening it if none is open. */
  /**
   * Shows or hides the system panel.
   *
   * Takes a workspace id it ignores, so the menus that list it beside the tab
   * openers can call it the same way. It is a dock, not a tab: nothing about
   * the machine or your account differs between two workspaces.
   */
  openMonitor(workspaceId: string): void
  /**
   * Focus this workspace's images tab, opening it if it isn't already.
   *
   * One per workspace, like the diff and the search: it shows whatever the file
   * tree is pointed at, so a second one would show exactly the same thing.
   */
  openImages(workspaceId: string): void
  /**
   * Ends this pane's shell and starts a named one in its place.
   *
   * Destructive by nature — a running shell cannot be converted — so the menu
   * that offers it says "Reopen as" rather than anything that sounds like a
   * setting. `distro` only means anything for WSL, where it picks which
   * distribution.
   */
  reopenPaneAs(paneId: string, shell: ShellKind, target?: ShellTarget): void
  /** Asks for a host, then reopens the pane on it. Cancelling changes nothing. */
  reopenPaneAsSshHost(paneId: string): Promise<void>
  /** Writes a workspace and everything nested under it to a file you pick. */
  saveWorkspace(workspaceId: string): void
  /** The same, for every workspace at once. */
  saveAllWorkspaces(): void
  /** Reads a workspace file, adding what it holds beside what is already open. */
  loadWorkspaces(): void
  /**
   * A web page in a tab. Only where `Backend.capabilities.browser` is true.
   *
   * With no `url` it opens on the configured home page, which is what the menu
   * does. `iaw open --url` passes one, so an agent can put the page it just
   * built in front of you rather than telling you the address.
   */
  openBrowser(workspaceId: string, url?: string): void
  /** Show a file read-only, in a tab of that workspace, or of the one on screen. */
  openReader(path: string, workspaceId?: string): void
  /** An HTML file as text. `openReader` shows it as a page. */
  openSource(path: string, workspaceId?: string): void
  /**
   * Open a file in a new editor tab.
   *
   * A *new* tab every time, unless that exact file is already open in one — an
   * editor you can only have one of is a viewer. Called with no file, it opens
   * the workspace's `NOTES.md`, which is the tab most people want most often.
   */
  openEditor(workspaceId: string, file?: string): void
  closeTab(workspaceId: string, tabId: string): void
  closeOtherTabs(workspaceId: string, keepId: string): void

  splitPane(direction: 'row' | 'column'): void
  closePane(paneId: string): void
  /** Show or hide the file tree docked beside every tab in the workspace. */
  toggleFileTree(): void
  /** Add or remove a file tree pane inside the current tab only. */
  splitWithFileTree(): void

  openSettings(): void
  openInExplorer(target: string): void
  jumpToPane(workspaceId: string, paneId: string): void
}
