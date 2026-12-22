import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { SuggestedTask } from '../shared/suggestedTask'
import type { TurnCopy, TurnDetail, UndoResult } from '../shared/turnFiles'
import type { SecretRequest } from '../shared/secretRequest'
import { IPC } from '../shared/ipc'
import { platformKind } from '../shared/platform'
import { encodeImagePath } from '../shared/images'
import type { PowerLockState } from '../shared/powerLock'
import type { PullRequestStatus } from '../shared/pullRequest'
import type { BreakOutcome, BreakPosture, BreakRecord, BreakState } from '../shared/moveBreaks'
import type { SshHost } from '../shared/ssh'
import type { BrowserEmulationInfo } from '../shared/devices'
import type { BrowserDownloadAction, BrowserDownloadInfo, BrowserTabsReply, BrowserTabsRequest } from '../shared/browserTabs'
import type { WslAction } from '../shared/wsl'
import type {
  AppWindowKind,
  OpenWindowRequest,
  WindowPlacement,
  StateRevision,
  WindowInfo,
  WindowTarget,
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
  AgentConfigInfo,
  HistoryEntry,
  VaultEntry,
  Worktree,
  SpaceCompressor,
  SpaceGitInfo,
  SpaceReport,
  SpaceResult,
  BackgroundFetch,
  SessionHostInfo,
  SystemStats,
  UsageReport,
  TokenReport,
  TurnIndex,
  SharedTokens,
  TokenPublishEntry,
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
  OpenViewRequest,
} from '../shared/types'
import type { ConversationFind } from '../shared/conversationSearch'

/**
 * The single seam between the UI and whatever runtime is hosting it.
 *
 * The renderer imports nothing from Electron and never sees a channel name —
 * it only calls these methods. Porting to another shell means
 * reimplementing this one object against that runtime's IPC, leaving every
 * component untouched.
 */
const api = {
  /**
   * Which OS, read here because this is the last place that knows for certain.
   *
   * `process` exists on this side of the bridge and not on the other, and a
   * plain value rather than a method because the renderer needs it while
   * building its backend, before any IPC round trip could have returned.
   */
  platform: platformKind(process.platform),

  loadState: (): Promise<unknown> => ipcRenderer.invoke(IPC.loadState),
  saveState: (state: unknown): Promise<void> => ipcRenderer.invoke(IPC.saveState, state),
  /**
   * Saves and does not return until main has the document.
   *
   * Synchronous on purpose, and used only on the way out: a window that is
   * closing will not wait for an `invoke` to come back, and a quit kills main
   * the moment it has flushed — so the only save certain to land is one that
   * blocks until it has.
   */
  saveStateSync: (state: unknown): void => {
    ipcRenderer.sendSync(IPC.saveStateSync, state)
  },

  listShells: (): Promise<ShellProfile[]> => ipcRenderer.invoke(IPC.listShells),
  pickFolder: (defaultPath?: string): Promise<string | null> => ipcRenderer.invoke(IPC.pickFolder, defaultPath),
  pickSaveFile: (opts: {
    title: string
    defaultName: string
    filters?: { name: string; extensions: string[] }[]
  }): Promise<string | null> => ipcRenderer.invoke(IPC.pickSaveFile, opts),
  pickOpenFile: (opts: {
    title: string
    anyFile?: boolean
    filters?: { name: string; extensions: string[] }[]
  }): Promise<string | null> => ipcRenderer.invoke(IPC.pickOpenFile, opts),
  homeDir: (): Promise<string> => ipcRenderer.invoke(IPC.homeDir),
  appVersion: (): Promise<string> => ipcRenderer.invoke(IPC.appVersion),
  latestRelease: (): Promise<LatestReleaseResult> => ipcRenderer.invoke(IPC.latestRelease),
  /**
   * The real path of a file dragged in from Explorer.
   *
   * Electron removed `File.path` in 32, so a dropped file arrives as a `File`
   * with a name and no location. `webUtils` is the replacement, and it only
   * exists on this side of the bridge — hence a preload method rather than the
   * renderer reaching for it.
   */
  pathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  gitBranch: (cwd: string): Promise<string | undefined> => ipcRenderer.invoke(IPC.gitBranch, cwd),
  gitPullRequest: (cwd: string, branch: string): Promise<PullRequestStatus | null> =>
    ipcRenderer.invoke(IPC.gitPullRequest, cwd, branch),
  setTranslucent: (translucent: boolean): Promise<void> =>
    ipcRenderer.invoke(IPC.setTranslucent, translucent),
  readDir: (dir: string, showHidden: boolean): Promise<FileEntry[]> =>
    ipcRenderer.invoke(IPC.readDir, dir, showHidden),
  listImages: (
    dir: string,
    recursive: boolean,
    showHidden: boolean
  ): Promise<{ files: FileEntry[]; truncated: boolean }> =>
    ipcRenderer.invoke(IPC.listImages, dir, recursive, showHidden),
  listByExtension: (dir: string, suffixes: string[]): Promise<string[]> =>
    ipcRenderer.invoke(IPC.listByExtension, dir, suffixes),
  // Built here rather than fetched: it is a pure function of the path, and an
  // async call per image would make the gallery render twice.
  imageUrl: (path: string, version?: number): string => encodeImagePath(path, version),
  readText: (path: string): Promise<string> => ipcRenderer.invoke(IPC.readText, path),
  fileStamp: (path: string): Promise<{ mtime: number; size: number } | null> =>
    ipcRenderer.invoke(IPC.fileStamp, path),
  readBytes: (path: string): Promise<{ base64: string; size: number; truncated: boolean }> =>
    ipcRenderer.invoke(IPC.readBytes, path),
  patchBytes: (path: string, offset: number, base64: string): Promise<void> =>
    ipcRenderer.invoke(IPC.patchBytes, path, offset, base64),
  gitDiff: (cwd: string, path: string, untracked: boolean): Promise<string> =>
    ipcRenderer.invoke(IPC.gitDiff, cwd, path, untracked),
  compareFiles: (left: string, right: string): Promise<string> =>
    ipcRenderer.invoke(IPC.compareFiles, left, right),
  search: (cwd: string, query: string, caseSensitive: boolean): Promise<SearchHit[]> =>
    ipcRenderer.invoke(IPC.search, cwd, query, caseSensitive),
  processes: (): Promise<ProcessInfo[]> => ipcRenderer.invoke(IPC.processes),
  apps: {
    supported: (): Promise<boolean> => ipcRenderer.invoke(IPC.appsSupported),
    launch: (app: ExternalApp, workspaceId: string, cwd: string): Promise<number | null> =>
      ipcRenderer.invoke(IPC.appsLaunch, app, workspaceId, cwd),
    release: (appId: string): Promise<void> => ipcRenderer.invoke(IPC.appsRelease, appId),
    sync: (request: ExternalAppSync): Promise<void> => ipcRenderer.invoke(IPC.appsSync, request),
    running: (): Promise<RunningApp[]> => ipcRenderer.invoke(IPC.appsRunning),
    reason: (): Promise<string> => ipcRenderer.invoke(IPC.appsReason),
    attachable: (): Promise<AttachableWindow[]> => ipcRenderer.invoke(IPC.appsAttachable),
    attach: (app: ExternalApp, workspaceId: string, hwnd: string, pid: number): Promise<boolean> =>
      ipcRenderer.invoke(IPC.appsAttach, app, workspaceId, hwnd, pid),
    showAll: (): Promise<void> => ipcRenderer.invoke(IPC.appsShowAll),
  },
  sessionHost: (): Promise<SessionHostInfo> => ipcRenderer.invoke(IPC.sessionHost),
  agentHooks: (): Promise<AgentConfigInfo[]> => ipcRenderer.invoke(IPC.agentHooks),
  commandHistory: (): Promise<HistoryEntry[]> => ipcRenderer.invoke(IPC.commandHistory),
  forgetCommand: (command: string, cwd?: string): Promise<number> =>
    ipcRenderer.invoke(IPC.forgetCommand, command, cwd),
  answerControlApproval: (id: string, decision: CrossPaneDecision): Promise<void> =>
    ipcRenderer.invoke(IPC.controlApprovalAnswer, id, decision),
  vaultList: (): Promise<VaultEntry[]> => ipcRenderer.invoke(IPC.vaultList),
  vaultFolder: (): Promise<string> => ipcRenderer.invoke(IPC.vaultFolder),
  worktreeList: (cwd: string): Promise<Worktree[]> => ipcRenderer.invoke(IPC.worktreeList, cwd),
  worktreeAt: (cwd: string): Promise<Worktree | null> => ipcRenderer.invoke(IPC.worktreeAt, cwd),
  worktreeAdd: (
    cwd: string,
    branch: string,
    dir: string
  ): Promise<{ ok: boolean; path?: string; created?: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.worktreeAdd, cwd, branch, dir),
  worktreeRemove: (cwd: string, dir: string, force: boolean): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.worktreeRemove, cwd, dir, force),
  worktreeSuggest: (cwd: string, branch: string): Promise<string | null> =>
    ipcRenderer.invoke(IPC.worktreeSuggest, cwd, branch),
  /**
   * The git panes' whole surface.
   *
   * Grouped rather than flat, unlike the older `gitStatus`/`gitDiff` pair beside
   * it, because there are two dozen of these and a flat namespace of
   * `gitSomething` reads like a pile rather than like one feature.
   */
  git: {
    repoStatus: (cwd: string): Promise<RepoStatus> => ipcRenderer.invoke(IPC.gitRepoStatus, cwd),
    touched: (root: string): Promise<number> => ipcRenderer.invoke(IPC.gitTouched, root),
    history: (cwd: string, limit?: number, filter?: HistoryFilter): Promise<Commit[]> =>
      ipcRenderer.invoke(IPC.gitHistory, cwd, limit, filter),
    branches: (cwd: string): Promise<Branch[]> => ipcRenderer.invoke(IPC.gitBranches, cwd),
    fileDiff: (cwd: string, repoPath: string, opts: { picked?: boolean; untracked?: boolean }): Promise<string> =>
      ipcRenderer.invoke(IPC.gitFileDiff, cwd, repoPath, opts),
    pickedDiff: (cwd: string): Promise<string> => ipcRenderer.invoke(IPC.gitPickedDiff, cwd),
    commitDiff: (cwd: string, sha: string, repoPath?: string): Promise<string> =>
      ipcRenderer.invoke(IPC.gitCommitDiff, cwd, sha, repoPath),
    commitFiles: (cwd: string, sha: string): Promise<ChangedFile[]> =>
      ipcRenderer.invoke(IPC.gitCommitFiles, cwd, sha),
    pick: (cwd: string, paths: string[]): Promise<GitResult> => ipcRenderer.invoke(IPC.gitPick, cwd, paths),
    unpick: (cwd: string, paths: string[]): Promise<GitResult> => ipcRenderer.invoke(IPC.gitUnpick, cwd, paths),
    save: (cwd: string, message: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitSave, cwd, message),
    send: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitSend, cwd),
    sendSize: (cwd: string): Promise<SendSize | null> => ipcRenderer.invoke(IPC.gitSendSize, cwd),
    stop: (cwd: string): Promise<boolean> => ipcRenderer.invoke(IPC.gitStop, cwd),
    peek: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitPeek, cwd),
    bringIn: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitBringIn, cwd),
    goTo: (cwd: string, branch: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitGoTo, cwd, branch),
    startBranch: (cwd: string, name: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.gitStartBranch, cwd, name),
    applyLines: (cwd: string, patch: string, direction: 'pick' | 'unpick'): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.gitApplyLines, cwd, patch, direction),
    undoLastSave: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitUndoLastSave, cwd),
    amend: (cwd: string, message: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitAmend, cwd, message),
    revert: (cwd: string, sha: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitRevert, cwd, sha),
    tag: (cwd: string, sha: string, name: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.gitTag, cwd, sha, name),
    init: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitInit, cwd),
    setOrigin: (cwd: string, url: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitSetOrigin, cwd, url),
    reconnect: (cwd: string, url: string): Promise<GitResult> => ipcRenderer.invoke(IPC.gitReconnect, cwd, url),
    guessOrigin: (cwd: string): Promise<string> => ipcRenderer.invoke(IPC.gitGuessOrigin, cwd),
    hostTools: (cwd: string): Promise<HostTool[]> => ipcRenderer.invoke(IPC.gitHostTools, cwd),
    createOnline: (
      cwd: string,
      opts: { command: string; name: string; private: boolean; description?: string }
    ): Promise<GitResult> => ipcRenderer.invoke(IPC.gitCreateOnline, cwd, opts),
    backgroundFetch: (cwd: string, minAgeMs: number): Promise<BackgroundFetch> =>
      ipcRenderer.invoke(IPC.gitBackgroundFetch, cwd, minAgeMs),
  },
  space: {
    measure: (dir: string): Promise<SpaceReport> => ipcRenderer.invoke(IPC.spaceMeasure, dir),
    cached: (): Promise<Record<string, SpaceReport>> => ipcRenderer.invoke(IPC.spaceCached),
    compressor: (): Promise<SpaceCompressor> => ipcRenderer.invoke(IPC.spaceCompressor),
    compress: (dir: string): Promise<SpaceResult> => ipcRenderer.invoke(IPC.spaceCompress, dir),
    clean: (dir: string, paths: string[]): Promise<SpaceResult> => ipcRenderer.invoke(IPC.spaceClean, dir, paths),
    park: (dir: string, paths: string[]): Promise<SpaceResult> => ipcRenderer.invoke(IPC.spacePark, dir, paths),
    gitInfo: (dir: string): Promise<SpaceGitInfo> => ipcRenderer.invoke(IPC.spaceGitInfo, dir),
    gitCompact: (dir: string): Promise<SpaceResult> => ipcRenderer.invoke(IPC.spaceGitCompact, dir),
    gitTrim: (dir: string, keep: number, backupFile: string): Promise<SpaceResult> =>
      ipcRenderer.invoke(IPC.spaceGitTrim, dir, keep, backupFile),
    gitRemove: (dir: string, backupFile: string): Promise<SpaceResult> =>
      ipcRenderer.invoke(IPC.spaceGitRemove, dir, backupFile),
    dirSize: (dir: string): Promise<number> => ipcRenderer.invoke(IPC.spaceDirSize, dir),
  },
  setAgentHooks: (id: string, enabled: boolean): Promise<{ ok: boolean; error?: string; path: string }> =>
    ipcRenderer.invoke(IPC.setAgentHooks, id, enabled),
  wslDistros: (): Promise<string[]> => ipcRenderer.invoke(IPC.wslDistros),
  wslRunning: (): Promise<string[]> => ipcRenderer.invoke(IPC.wslRunning),
  wslControl: (action: WslAction, distro?: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.wslControl, action, distro),
  sshHosts: (): Promise<SshHost[]> => ipcRenderer.invoke(IPC.sshHosts),
  codexUsage: (): Promise<UsageReport | null> => ipcRenderer.invoke(IPC.codexUsage),
  claudeUsage: (retry?: boolean): Promise<UsageReport> => ipcRenderer.invoke(IPC.claudeUsage, retry),
  claudeTokens: (): Promise<TokenReport> => ipcRenderer.invoke(IPC.claudeTokens),
  claudeTurns: (since?: number): Promise<TurnIndex> => ipcRenderer.invoke(IPC.claudeTurns, since),
  findInConversation: (transcript: string, query: string): Promise<ConversationFind | null> =>
    ipcRenderer.invoke(IPC.findInConversation, transcript, query),
  saveNotedImage: (from: string, bytes: Uint8Array): Promise<string> =>
    ipcRenderer.invoke(IPC.saveNotedImage, from, bytes),
  readImageBytes: (path: string): Promise<Uint8Array | null> =>
    ipcRenderer.invoke(IPC.readImageBytes, path),
  readFontBytes: (path: string): Promise<Uint8Array | null> =>
    ipcRenderer.invoke(IPC.readFontBytes, path),
  pageAddress: (path: string): Promise<string | null> => ipcRenderer.invoke(IPC.pageAddress, path),
  shareTokens: (dir: string, entries: TokenPublishEntry[]): Promise<SharedTokens> =>
    ipcRenderer.invoke(IPC.shareTokens, dir, entries),
  relay: (dir: string, entries: RelayPublishEntry[]): Promise<Relay> =>
    ipcRenderer.invoke(IPC.relay, dir, entries),
  startFileDrag: (paths: string[]): Promise<boolean> => ipcRenderer.invoke(IPC.startFileDrag, paths),
  prepareFileDrag: (file: string): Promise<void> => ipcRenderer.invoke(IPC.prepareFileDrag, file),
  writeClipboardFiles: (paths: string[], mode: 'copy' | 'cut', text: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.writeClipboardFiles, paths, mode, text),
  readClipboardFiles: (): Promise<{ paths: string[]; mode: 'copy' | 'cut' } | null> =>
    ipcRenderer.invoke(IPC.readClipboardFiles),
  writePaneHistory: (paneId: string, commands: string[]): Promise<void> =>
    ipcRenderer.invoke(IPC.writePaneHistory, paneId, commands),
  setSharePassphrase: (passphrase: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.setSharePassphrase, passphrase),
  hasSharePassphrase: (): Promise<boolean> => ipcRenderer.invoke(IPC.hasSharePassphrase),
  timeBeat: (cwd: string, name: string): Promise<void> => ipcRenderer.invoke(IPC.timeBeat, cwd, name),
  timeSpans: (): Promise<TimeSpan[]> => ipcRenderer.invoke(IPC.timeSpans),
  systemStats: (opts?: { drives?: boolean }): Promise<SystemStats> =>
    ipcRenderer.invoke(IPC.systemStats, opts),
  weather: (req: WeatherRequest): Promise<WeatherReading> => ipcRenderer.invoke(IPC.weather, req),
  crypto: (req: { coins: string; currency: string }): Promise<CryptoReading> =>
    ipcRenderer.invoke(IPC.crypto, req),
  gitStatus: (cwd: string): Promise<GitStatusMap> => ipcRenderer.invoke(IPC.gitStatus, cwd),
  isDirectory: (dir: string): Promise<boolean> => ipcRenderer.invoke(IPC.isDirectory, dir),
  powerLock: (): Promise<PowerLockState> => ipcRenderer.invoke(IPC.powerLock),

  scratch: {
    read: (paneId: string, ext: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC.scratchRead, paneId, ext),
    write: (paneId: string, ext: string, text: string): Promise<void> =>
      ipcRenderer.invoke(IPC.scratchWrite, paneId, ext, text),
    drop: (paneId: string, ext: string): Promise<void> =>
      ipcRenderer.invoke(IPC.scratchDrop, paneId, ext),
  },

  files: {
    createDirectory: (parent: string, name: string): Promise<string> =>
      ipcRenderer.invoke(IPC.createDirectory, parent, name),
    createFile: (parent: string, name: string): Promise<string> =>
      ipcRenderer.invoke(IPC.createFile, parent, name),
    writeText: (path: string, content: string): Promise<void> =>
      ipcRenderer.invoke(IPC.writeText, path, content),
    readJuceXml: (path: string): Promise<string | null> => ipcRenderer.invoke(IPC.readJuceXml, path),
    writeJuceXml: (path: string, xml: string): Promise<void> =>
      ipcRenderer.invoke(IPC.writeJuceXml, path, xml),
    openWith: (program: string, path: string): Promise<void> =>
      ipcRenderer.invoke(IPC.openWith, program, path),
    rename: (target: string, name: string): Promise<string> =>
      ipcRenderer.invoke(IPC.renameEntry, target, name),
    remove: (target: string, permanent = false): Promise<void> =>
      ipcRenderer.invoke(IPC.removeEntry, target, permanent),
    copy: (source: string, destDir: string): Promise<string> =>
      ipcRenderer.invoke(IPC.copyEntry, source, destDir),
    move: (source: string, destDir: string): Promise<string> =>
      ipcRenderer.invoke(IPC.moveEntry, source, destDir),
  },

  pty: {
    spawn: (req: SpawnRequest): Promise<{ ok: boolean; error?: string; shell?: string }> =>
      ipcRenderer.invoke(IPC.ptySpawn, req),
    write: (id: string, data: string): Promise<boolean> => ipcRenderer.invoke(IPC.ptyWrite, id, data),
    startWith: (id: string, start: import('../shared/cloudTask').CloudStart): Promise<void> =>
      ipcRenderer.invoke(IPC.ptyStartWith, id, start),
    resize: (id: string, cols: number, rows: number): Promise<void> =>
      ipcRenderer.invoke(IPC.ptyResize, id, cols, rows),
    kill: (id: string): Promise<void> => ipcRenderer.invoke(IPC.ptyKill, id),
    sleep: (id: string): Promise<void> => ipcRenderer.invoke(IPC.ptySleep, id),
    isBusy: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.ptyIsBusy, id),
    hold: (id: string, hold: boolean): void => ipcRenderer.send(IPC.ptyHold, id, hold),
    newline: (id: string): void => ipcRenderer.send(IPC.ptyNewline, id),
  },

  browserBind: (paneId: string, guestId: number): void => ipcRenderer.send(IPC.browserBind, paneId, guestId),
  browserTabsReply: (reply: BrowserTabsReply): void => ipcRenderer.send(IPC.browserTabsReply, reply),
  browserCopyImage: (guestId: number, x: number, y: number): void => ipcRenderer.send(IPC.browserCopyImage, guestId, x, y),
  suggestions: (): Promise<SuggestedTask[]> => ipcRenderer.invoke(IPC.suggestionList),
  takeSuggestion: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.suggestionTake, id),
  turnFiles: {
    list: (paneId: string): Promise<TurnCopy[]> => ipcRenderer.invoke(IPC.turnFilesList, paneId),
    detail: (id: string): Promise<TurnDetail | null> => ipcRenderer.invoke(IPC.turnFilesDetail, id),
    diff: (id: string, file: string): Promise<string> => ipcRenderer.invoke(IPC.turnFilesDiff, id, file),
    undo: (id: string, files: string[]): Promise<UndoResult> => ipcRenderer.invoke(IPC.turnFilesUndo, id, files),
  },
  secrets: {
    list: (): Promise<SecretRequest[]> => ipcRenderer.invoke(IPC.secretList),
    save: (id: string, value: string): Promise<string | null> => ipcRenderer.invoke(IPC.secretSave, id, value),
    decline: (id: string): Promise<void> => ipcRenderer.invoke(IPC.secretDecline, id),
  },
  browserPicture: (guestId: number, rect: { x: number; y: number; width: number; height: number }): Promise<string | null> => ipcRenderer.invoke(IPC.browserPicture, guestId, rect),
  browserDownloadAction: (id: number, action: BrowserDownloadAction): void => ipcRenderer.send(IPC.browserDownloadAction, id, action),
  browserEmulate: (guestId: number, spec: { width: number; height: number; mobile: boolean; label: string | null } | null): void =>
    ipcRenderer.send(IPC.browserEmulate, guestId, spec),

  agent: {
    answer: (paneId: string, choiceId?: string): Promise<{ ok: boolean; error?: string; label?: string }> =>
      ipcRenderer.invoke(IPC.agentAnswer, paneId, choiceId),
    dismiss: (paneId: string): Promise<void> => ipcRenderer.invoke(IPC.agentDismiss, paneId),
    state: (paneId?: string): Promise<PaneAgentState[]> => ipcRenderer.invoke(IPC.agentState, paneId),
  },

  /** Absolute path of a clipboard image written to a temp file, or null. */
  pasteImage: (): Promise<string | null> => ipcRenderer.invoke(IPC.pasteImage),

  /** What image the clipboard holds, if any. Writes nothing. */
  clipboardImage: (): Promise<ClipboardImage> => ipcRenderer.invoke(IPC.clipboardImage),

  contextMenu: {
    get: (): Promise<boolean> => ipcRenderer.invoke(IPC.getContextMenu),
    set: (enabled: boolean): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.setContextMenu, enabled),
  },

  notify:(opts: { title: string; body: string; paneId: string; workspaceId: string }): Promise<void> =>
    ipcRenderer.invoke(IPC.notify, opts),
  setBadge: (count: number): Promise<void> => ipcRenderer.invoke(IPC.setBadge, count),
  dismissNotification: (paneId: string): Promise<void> => ipcRenderer.invoke(IPC.dismissNotification, paneId),
  relaunch: (): Promise<void> => ipcRenderer.invoke(IPC.relaunch),
  sessionCount: (): Promise<number> => ipcRenderer.invoke(IPC.sessionCount),
  endAllSessions: (reopen: boolean): Promise<void> => ipcRenderer.invoke(IPC.endAllSessions, reopen),

  openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC.openExternal, url),
  openInExplorer: (target: string): Promise<void> => ipcRenderer.invoke(IPC.openInExplorer, target),
  revealItem: (target: string): Promise<void> => ipcRenderer.invoke(IPC.revealItem, target),

  claude: {
    readConfig: (): Promise<{ path: string; exists: boolean; bellEnabled: boolean; hooksInstalled: boolean; raw: string }> =>
      ipcRenderer.invoke(IPC.readClaudeConfig),
    setIntegration: (enabled: boolean): Promise<{ ok: boolean; error?: string; path: string }> =>
      ipcRenderer.invoke(IPC.setClaudeIntegration, enabled),
    peers: (sessionIds: string[]): Promise<Record<string, { name: string; sessionId: string }>> =>
      ipcRenderer.invoke(IPC.claudePeers, sessionIds),
  },

  /**
   * Which window this is, read from the address main loaded it with. See
   * `buildWindow` in main.ts.
   */
  windows: {
    id: new URLSearchParams(location.search).get('window') || 'main',
    kind: (new URLSearchParams(location.search).get('kind') || 'main') as AppWindowKind,
    loadState: (): Promise<StateRevision> => ipcRenderer.invoke(IPC.stateLoad),
    saveState: (doc: unknown, baseRev: number): Promise<void> => ipcRenderer.invoke(IPC.stateSave, doc, baseRev),
    saveStateSync: (doc: unknown, baseRev: number): void => {
      ipcRenderer.sendSync(IPC.stateSaveSync, doc, baseRev)
    },
    list: (): Promise<WindowInfo[]> => ipcRenderer.invoke(IPC.windowsList),
    open: (request: OpenWindowRequest): Promise<string | null> => ipcRenderer.invoke(IPC.windowsOpen, request),
    moveTabs: (tabIds: string[], to: string): Promise<boolean> => ipcRenderer.invoke(IPC.windowsMoveTabs, tabIds, to),
    dropAt: (tabIds: string[], at: WindowPlacement, workspaceId?: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC.windowsDropAt, tabIds, at, workspaceId),
    moveWorkspace: (workspaceId: string, to: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.windowsMoveWorkspace, workspaceId, to),
    focus: (id: string, target?: WindowTarget): Promise<boolean> => ipcRenderer.invoke(IPC.windowsFocus, id, target),
    seen: (seen: { panes: string[]; workspaces: string[] }): Promise<void> => ipcRenderer.invoke(IPC.windowsSeen, seen),
    statuses: (): Promise<PaneStatus[]> => ipcRenderer.invoke(IPC.paneStatuses),
  },

  breaks: {
    state: (): Promise<BreakState> => ipcRenderer.invoke(IPC.breaksState),
    finish: (outcome: BreakOutcome): Promise<boolean> => ipcRenderer.invoke(IPC.breaksFinish, outcome),
    snooze: (): Promise<boolean> => ipcRenderer.invoke(IPC.breaksSnooze),
    lean: (posture: BreakPosture): Promise<void> => ipcRenderer.invoke(IPC.breaksLean, posture),
    another: (): Promise<void> => ipcRenderer.invoke(IPC.breaksAnother),
    now: (): Promise<void> => ipcRenderer.invoke(IPC.breaksNow),
    today: (): Promise<BreakRecord[]> => ipcRenderer.invoke(IPC.breaksToday),
    pause: (): Promise<void> => ipcRenderer.invoke(IPC.breaksPause),
    phoneTest: (target: string): Promise<string | null> => ipcRenderer.invoke(IPC.breaksPhoneTest, target),
  },

  window: {
    // Sync because wireWindowControls() runs during startup and has to know
    // straight away whether Windows is drawing the caption buttons.
    usesNativeOverlay: ipcRenderer.sendSync(IPC.usesNativeOverlay) as boolean,
    setOverlayColors: (color: string, symbolColor: string): Promise<void> =>
      ipcRenderer.invoke(IPC.setOverlayColors, color, symbolColor),
    minimize: () => ipcRenderer.invoke(IPC.windowMinimize),
    maximizeToggle: () => ipcRenderer.invoke(IPC.windowMaximizeToggle),
    close: () => ipcRenderer.invoke(IPC.windowClose),
  },

  on: {
    ptyData: (cb: (p: PtyOutput) => void) => subscribe(IPC.onPtyData, cb),
    ptyExit: (cb: (p: PtyExit) => void) => subscribe(IPC.onPtyExit, cb),
    ptyMeta: (cb: (p: TerminalMeta) => void) => subscribe(IPC.onPtyMeta, cb),
    paneStatus: (cb: (s: PaneStatus) => void) => subscribe(IPC.onPaneStatus, cb),
    controlApproval: (cb: (r: CrossPaneRequest) => void) => subscribe(IPC.onControlApproval, cb),
    suggestions: (cb: (s: { items: SuggestedTask[]; added?: SuggestedTask }) => void) => subscribe(IPC.onSuggestions, cb),
    turnFiles: (cb: (paneId: string) => void) => subscribe(IPC.onTurnFiles, cb),
    secrets: (cb: (s: { items: SecretRequest[]; added?: SecretRequest }) => void) => subscribe(IPC.onSecrets, cb),
    openFolder: (cb: (folder: string) => void) => subscribe(IPC.onOpenFolder, cb),
    alert: (cb: (a: TerminalAlert) => void) => subscribe(IPC.onAlert, cb),
    focusTerminal: (cb: (p: { workspaceId: string; paneId: string }) => void) =>
      subscribe(IPC.onFocusTerminal, cb),
    openView: (cb: (p: OpenViewRequest) => void) => subscribe(IPC.onOpenView, cb),
    windowFocus: (cb: (focused: boolean) => void) => subscribe(IPC.onWindowFocus, cb),
    externalState: (cb: (state: unknown) => void) => subscribe(IPC.onExternalState, cb),
    gitProgress: (cb: (p: GitProgress) => void) => subscribe(IPC.onGitProgress, cb),
    state: (cb: (next: StateRevision) => void) => subscribe(IPC.onState, cb),
    windowsChanged: (cb: (windows: WindowInfo[]) => void) => subscribe(IPC.onWindowsChanged, cb),
    windowTarget: (cb: (target: WindowTarget) => void) => subscribe(IPC.onWindowTarget, cb),
    windowsSeen: (cb: (seen: { panes: string[]; workspaces: string[] }) => void) =>
      subscribe(IPC.onWindowsSeen, cb),
    breaks: (cb: (state: BreakState) => void) => subscribe(IPC.onBreaks, cb),
    browserNewTab: (cb: (p: { guestId: number; url: string; background: boolean }) => void) =>
      subscribe(IPC.onBrowserNewTab, cb),
    browserTabs: (cb: (req: BrowserTabsRequest) => void) => subscribe(IPC.onBrowserTabs, cb),
    browserWake: (cb: (paneId: string) => void) => subscribe(IPC.onBrowserWake, cb),
    browserDownload: (cb: (d: BrowserDownloadInfo) => void) => subscribe(IPC.onBrowserDownload, cb),
    browserEmulation: (cb: (e: BrowserEmulationInfo) => void) => subscribe(IPC.onBrowserEmulation, cb),
  },
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.off(channel, handler)
}

contextBridge.exposeInMainWorld('iaw', api)

export type IaWorkspacesApi = typeof api
