import { existsSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import { OscScanner, type ProgramStatus } from './oscScanner'
import { resolveShell } from './shells'
import { ActivityMonitor } from './activityMonitor'
import { AgentStateRegistry, encodeKey, type AgentReport } from './agentState'
import { JobRegistry } from './jobs'
import { PillRegistry, type PillReport } from '../shared/statusPills'
import { MessageQueue, type AgentMessage } from './agentMessages'
import { OSC_JOB_ID, OscProgressGate, endReport, oscProgressReports, type OscProgress } from './oscProgress'
import type { JobReport } from '../shared/jobs'
import { isPhantomExit, isPidAlive, reapPhantom } from './phantomExit'
import type { ScrollbackStore } from './scrollback'
import type { PidMap } from './pidMap'
import type { SessionVault } from './vault'
import { connectPtyHost, createLocalBackend, type PtyBackend, type PtyBackendHooks } from './ptyHost'
import { selectOrphans } from './orphans'
import { renderReplay } from './replayRender'
import { REPLAY_RESET, stripInteractive } from './replaySafe'
import { TermModes } from '../host/termModes'
import type { AskResult } from './controlServer'
import { acceptSession, forkCommand, resumeCommand } from './agentSessions'
import { cloudCommand, type CloudStart } from '../shared/cloudTask'
import { hasQuirk, isWindows, platformKind, withBinDir } from '../shared/platform'
import { panePath } from './windowsPath'
import type {
  AgentChoice,
  AgentSession,
  AgentTool,
  PaneAgentState,
  PaneStatus,
  PtyExit,
  PtyOutput,
  SessionHostInfo,
  Settings,
  SpawnRequest,
  TerminalAlert,
  TerminalMeta,
} from '../shared/types'

const PLATFORM = platformKind(process.platform)

/** Output is coalesced over this window before crossing the IPC boundary. */
const FLUSH_MS = 6
/** …unless a single pane buffers this much, then flush immediately. */
const FLUSH_BYTES = 128 * 1024
/** Bells fired closer together than this collapse into one notification. */
const ALERT_COOLDOWN_MS = 4000
/** How long to keep asking ConPTY for the shell's pid. See `registerPid`. */
const PID_RETRY_MS = [10, 40, 100, 250, 600, 1500]
/**
 * Most blank lines a replay will print to push itself into the scrollback.
 *
 * A ceiling rather than a number: the padding is one viewport tall, and a pane
 * that reports an absurd height must not be able to flood the buffer with it.
 */
const MAX_REPLAY_PADDING = 200
/** Longest wait for a prompt marker before resuming anyway. See `spawn`. */
const RESUME_FALLBACK_MS = 1500

/** A command line that starts a coding agent taking Alt+Enter as a new line. See `newline`. */
const AGENT_LINE = /^\s*(?:(?:npx|bunx|pnpm\s+dlx)\s+(?:-y\s+)?)?(?:@[\w-]+\/)?(?:claude|opencode|codex|gemini)(?:-code|-cli)?(?:\.exe|\.cmd)?(?:\s|$)/i
/** How long a command runs before the sidebar shows it. See `commandStarted`. */
const COMMAND_SHOWN_MS = 2500

/**
 * What Claude Code sets on the commands it runs, naming the session that ran
 * them. None of it belongs to a pane.
 *
 * It reaches us when the app is relaunched from inside an agent — "rebuild and
 * restart" during work on this very app — and from then on every pane
 * inherited it. `CLAUDE_CODE_CHILD_SESSION` is the one that hurt: a `claude`
 * started in such a pane takes itself for a subagent and saves no transcript,
 * so for days nothing could be resumed, in any project, with only a one-line
 * warning to say so. Its children relaunched the app the same way, which kept
 * it going.
 *
 * Only these per-session markers go. Configuration a user sets themselves
 * (`CLAUDE_CODE_USE_BEDROCK` and the like) passes through untouched.
 */
const AGENT_SESSION_MARKERS = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'AI_AGENT',
]

export function withoutAgentSessionMarkers(
  env: Record<string, string | undefined>
): Record<string, string | undefined> {
  const out = { ...env }
  for (const name of AGENT_SESSION_MARKERS) delete out[name]
  return out
}

interface Session {
  id: string
  workspaceId: string
  scanner: OscScanner
  cwd: string
  title: string
  /** Last line submitted here, mirrored to the renderer so it is persisted. */
  lastCommand: string
  /**
   * The agent conversation this pane is running, as far as we know.
   *
   * Mirrors what the renderer has been told, and is seeded with what it told
   * us at spawn, so `recordAgentSession` can tell a new conversation from the
   * one already recorded here without asking across the wire.
   */
  agentSession?: AgentSession
  /**
   * True between a command starting and the next 133;D marker. With shell
   * integration this comes from a real 133;C; without it we fall back to
   * watching for a submitted line, which is all cmd and WSL can offer.
   */
  running: boolean
  /** Whether this shell emits 133;C, so the fallback can stand down. */
  integrated: boolean
  commandStartedAt: number
  /**
   * The running command has turned out to be an agent: its hooks have spoken
   * from inside it. Cleared at the next command start.
   */
  commandIsAgent: boolean
  /**
   * A program here has reported over OSC 7501, so the agent state it set is
   * ours to clear when it goes — it has no hook to say so itself.
   */
  programStatus: boolean
  /** The input modes the program in it has switched on, for a window that takes it over. */
  modes: TermModes
  /** The renderer has been told a command is running here. See `COMMAND_SHOWN_MS`. */
  commandShown: boolean
  /** Holds back this pane's OSC 9;4 reports to a few a second. See `oscProgress.ts`. */
  oscProgress: OscProgressGate
  commandShownTimer: NodeJS.Timeout | null
  lastAlertAt: number
  pending: string
  flushTimer: NodeJS.Timeout | null
  exited: boolean
  /**
   * The shell is still running somewhere; we have lost our way to it.
   *
   * Distinct from `exited`, and the distinction is the whole point: an exited
   * shell is gone and its pane says so, while a detached one is alive in a
   * broker we can no longer reach. The scrollback is intact, the pane looks
   * completely ordinary, and every byte written to it goes nowhere. Set by
   * `handleHostLost` and never cleared — a respawn builds a new `Session`, and
   * that is the only thing that reconnects a pane.
   */
  detached: boolean
  /**
   * The shell's process id once ConPTY has resolved it — see `registerPid`.
   * Held here rather than read back off the pty so the pid map is always
   * unregistered with the same value it was registered with.
   */
  pid: number
  /**
   * When we handed this shell to ConPTY. Compared against the OS's own record
   * of when the process started before anything is killed on the strength of
   * its pid — see `phantomExit.ts`.
   */
  spawnedAt: number
  /** The executable we launched, for the same identity check. */
  shellImage: string
  /**
   * Command to type once the shell is ready, cleared as soon as it is sent.
   * Holds the agent-resume line on a restored pane; null on a fresh one.
   */
  pendingCommand: string | null
  pendingCommandTimer: NodeJS.Timeout | null
  /** When the window was last told the title, and the newer one waiting to be. */
  titleSentAt: number
  titleTimer: NodeJS.Timeout | null
  /** The line this app typed itself, until the shell reports it back. */
  autoCommand: string | null
  /**
   * True only while replayed output is being pushed through the scanner.
   *
   * Everything the scanner reports during a replay is a fact about the past —
   * a bell that rang an hour ago, a command that finished before lunch — and
   * the alert pipeline must stay quiet for all of it. Raised and lowered around
   * one synchronous `push`, so it never spans a turn of the event loop.
   */
  replaying: boolean
}

export interface PtyManagerHooks {
  onData(payload: PtyOutput): void
  onExit(payload: PtyExit): void
  onMeta(payload: TerminalMeta): void
  onAlert(alert: TerminalAlert): void
  onStatus(status: PaneStatus): void
  /**
   * A command finished, with what it exited with and how long it took.
   *
   * Separate from `onAlert` because that one is deliberately picky — it fires
   * only for commands long enough to be worth interrupting somebody about — and
   * this has to see every one of them, including the instant failures, which
   * are exactly the ones worth remembering.
   */
  onOutcome(outcome: { paneId: string; exitCode: number; ms: number }): void
  /** A program in a pane copied text to the clipboard (OSC 52). Already checked against the setting. */
  onClipboard?(paneId: string, text: string): void
}

export interface PtyManagerDeps {
  /**
   * Where the `iaw` CLI should connect, injected into child shells. Read per
   * spawn rather than captured, because the control server can still be moving
   * from a named pipe to loopback TCP when the first pane starts.
   */
  notifyPipe: () => string
  /** Folder holding each pane's recallable commands, for the integration script. */
  historyDir: () => string
  /**
   * The token a pane's shell carries as `IAW_TOKEN` — that pane's own, which
   * is how the app knows which pane a request comes from. See `controlServer.ts`.
   */
  tokenFor: (paneId: string) => string
  /** Folder holding the `iaw.cmd` shim, prepended to each pane's PATH. */
  binDir: string | null
  scrollback: ScrollbackStore
  pidMap: PidMap
  /** Keeps a closed pane's transcript, which the scrollback buffer does not. */
  vault: SessionVault
  /** Re-executed as plain Node to start the broker. `process.execPath`. */
  execPath: string
  /** The broker's bundle, unpacked from the asar like the CLI's. */
  hostScript: string
}

export class PtyManager {
  private readonly sessions = new Map<string, Session>()
  /**
   * Panes killed a moment ago, by pane id and when.
   *
   * A shell reports its exit after it has been asked to end, and a pane that is
   * being reopened as another shell has already spawned its replacement under
   * the same id by then. The broker we are talking to may be an older build
   * that still announces those, so the exit is matched against this and dropped
   * rather than pinned on the shell that is now running there.
   */
  private readonly killed = new Map<string, number>()
  private readonly starts = new Map<string, CloudStart>()
  /**
   * Spawns still on their way, by pane id.
   *
   * `spawn` awaits twice before the broker has a shell to show for it — the
   * replay is prepared, the broker is connected to — and a pane closed in that
   * window used to find no `Session` to end. The shell then started anyway,
   * with nothing that would ever kill it: invisible, holding a process tree,
   * and keeping the broker from idling out. A kill now marks the ticket, and
   * the spawn ends what it started the moment the broker hands it over.
   */
  private readonly spawning = new Map<string, { cancelled: boolean; done: Promise<unknown> }>()
  /** How long after a kill an exit is still the killed shell's. */
  private static readonly KILL_ECHO_MS = 5_000
  /** Grace given to a slept shell's children before they count as orphans. */
  private static readonly SLEEP_REAP_AFTER_MS = 2_000
  private readonly activity: ActivityMonitor
  readonly agents: AgentStateRegistry
  /** Long-running jobs started from each pane. See `jobs.ts`. */
  readonly jobs: JobRegistry
  /** Named statuses each pane has put on its workspace row. See `statusPills.ts`. */
  readonly pills: PillRegistry
  /** Messages from other panes, waiting for this pane's agent to ask. See `agentMessages.ts`. */
  readonly messages: MessageQueue
  private backend: PtyBackend | null = null
  private starting: Promise<PtyBackend> | null = null

  constructor(
    private readonly hooks: PtyManagerHooks,
    private getSettings: () => Settings,
    private readonly deps: PtyManagerDeps
  ) {
    this.activity = new ActivityMonitor(
      {
        onActive: (paneId) => this.hooks.onStatus({ paneId, activity: 'active' }),
        onIdle: (paneId) => this.handleWentQuiet(paneId),
      },
      () => this.getSettings().notifications.idleSeconds * 1000
    )
    this.agents = new AgentStateRegistry((agent) => this.handleAgentState(agent))
    this.jobs = new JobRegistry((paneId, jobs) => this.hooks.onStatus({ paneId, jobs }))
    this.pills = new PillRegistry((paneId, pills) => this.hooks.onStatus({ paneId, pills }))
    // Waiting messages show as a pill on the receiver's workspace row, so an
    // agent sitting idle with mail is visible rather than silent.
    this.messages = new MessageQueue((paneId, count) => {
      if (!this.sessions.has(paneId)) return
      this.pills.report(
        paneId,
        count
          ? { action: 'set', key: 'messages', text: `✉ ${count} waiting`, tone: 'info' }
          : { action: 'clear', key: 'messages' }
      )
    })
  }

  /**
   * Reaches the session broker, starting one if there is none.
   *
   * Lazy and memoised rather than done at construction, because it is async and
   * every caller below needs the same single answer. Nothing forces it early:
   * the first pane to spawn pays for it, and there is no window in which the
   * app is up but a terminal cannot be opened.
   */
  private host(): Promise<PtyBackend> {
    if (this.backend) return Promise.resolve(this.backend)
    if (this.starting) return this.starting

    // Read once, at the moment the first pane needs a shell, and not again.
    // Flipping this mid-run cannot move shells that are already running from
    // one owner to the other, so the setting says it takes effect on restart —
    // except at quit, where `release` honours the current value by ending the
    // sessions rather than leaving them behind.
    if (!this.getSettings().keepSessionsAlive) {
      this.backend = createLocalBackend(this.hostHooks())
      return Promise.resolve(this.backend)
    }

    const starting = connectPtyHost({
      execPath: this.deps.execPath,
      hostScript: this.deps.hostScript,
      hooks: this.hostHooks(),
    }).then((backend) => {
      // Only if this is still the connect in charge. One a lost host made
      // obsolete would otherwise land on top of its successor, and the panes
      // spawned on the other would be talking into a table nobody reads.
      if (this.starting === starting) this.backend = backend
      else if (this.backend !== backend) backend.release()
      return this.backend ?? backend
    })
    this.starting = starting
    return starting
  }

  private hostHooks(): PtyBackendHooks {
    return {
      onData: (id, data, backlog) => this.handleData(id, data, backlog),
      onExit: (id, exit) => this.handleExit(id, exit),
      onLost: (backend) => {
        // A connection that was never the one in use — a probe let go, a
        // duplicate released — has nothing of ours to detach.
        if (backend === this.backend) this.handleHostLost()
      },
    }
  }

  /** Which kind of host is in use, for the UI to be honest about persistence. */
  get hostKind(): 'broker' | 'local' | 'connecting' {
    return this.backend?.kind ?? 'connecting'
  }

  /**
   * Every shell being held, and by what.
   *
   * Uses a no-launch probe when nothing has needed a shell yet, so opening the
   * processes pane on a window with no terminals still reports sessions left
   * over from a previous run — which is exactly the case worth being able to
   * see — without starting a broker to answer the question.
   */
  async hostSnapshot(): Promise<SessionHostInfo> {
    const borrowed = this.backend ? null : await this.adoptExistingHost()
    const host = this.backend ?? borrowed?.host
    if (!host) return { kind: this.backend?.kind ?? 'connecting', sessions: [] }
    const sessions = await host.list().finally(() => borrowed?.done())
    return {
      kind: host.kind,
      sessions: sessions.map((s) => ({
        id: s.id,
        alive: s.alive,
        pid: s.pid,
        startedAt: s.startedAt,
        attached: s.attached,
      })),
    }
  }

  /**
   * Ends sessions no pane can ever reach again.
   *
   * The broker only forgets a session when the user closes its pane, when the
   * shell exits, or at a reboot — quitting the app deliberately does none of
   * those. So a pane that stops existing while the app is closed (a workspace
   * deleted, a different workspace file loaded, a pane removed by another
   * instance) leaves a shell running that nothing will ever display again. It
   * is invisible, it costs a shell's worth of memory, and — because idle-exit
   * requires *zero* sessions — a single one of them keeps the broker alive
   * indefinitely, and every other orphan with it. That is the one unbounded
   * case in the design, and this is what bounds it.
   *
   * `live` is every pane id in the workspace document, across all workspaces
   * rather than just the open one, because any of them may be shown again.
   *
   * Three conditions, and each rules out a different way of being wrong:
   *
   * - **not referenced** — nothing can ever draw it,
   * - **nobody attached** — no other instance of the app is using it right now,
   * - **older than the grace period** — a pane created seconds ago may not have
   *   reached `workspace.json` yet, and killing a shell the user just opened
   *   would be a far worse bug than the leak this fixes.
   */
  async reapOrphans(live: ReadonlySet<string>): Promise<number> {
    const borrowed = this.backend ? null : await this.adoptExistingHost()
    const host = this.backend ?? borrowed?.host
    if (!host) return 0

    try {
      const doomed = selectOrphans(await host.list(), live, Date.now())
      for (const session of doomed) host.kill(session.id)
      return doomed.length
    } finally {
      borrowed?.done()
    }
  }

  /**
   * Connects only if a broker is already running.
   *
   * The sweep has to be able to run when this app has no panes of its own —
   * that is precisely the case where the orphans are — but it must not *start*
   * a broker to go looking, or every launch would spawn one to find nothing.
   * A connection made this way is a real one and is kept.
   */
  private async adoptExistingHost(): Promise<{ host: PtyBackend; done: () => void } | null> {
    const kept = () => ({ host: this.backend!, done: () => {} })
    // A connect already under way is the answer; a second one beside it was
    // a second socket, and whichever finished last replaced the other.
    if (this.starting) {
      await this.starting.catch(() => null)
      return this.backend ? kept() : null
    }
    const backend = await connectPtyHost({
      execPath: this.deps.execPath,
      hostScript: this.deps.hostScript,
      noLaunch: true,
      hooks: this.hostHooks(),
    })
    // No broker running means no orphans to find. The local backend it fell
    // back to holds nothing, so dropping it costs nothing.
    if (backend.kind !== 'broker') {
      backend.release()
      return null
    }
    // Something needed a shell while this connected, and has its own.
    if (this.backend || this.starting) {
      backend.release()
      // Re-read: the narrowing above predates the await, and this may have been set since.
      const pending = this.starting as Promise<PtyBackend> | null
      if (pending) await pending.catch(() => null)
      return this.backend ? kept() : null
    }
    // With shells not to be kept, this connection is for looking only: kept
    // as the backend, every later shell would run in the broker after all.
    if (!this.getSettings().keepSessionsAlive) return { host: backend, done: () => backend.release() }
    this.backend = backend
    return kept()
  }

  async spawn(req: SpawnRequest): Promise<{ ok: true } | { ok: false; error: string }> {
    for (;;) {
      if (this.sessions.has(req.paneId)) return { ok: true }
      const inFlight = this.spawning.get(req.paneId)
      if (!inFlight) break
      // The same pane asked for twice while starting: one shell, one answer.
      if (!inFlight.cancelled) return inFlight.done as ReturnType<PtyManager['spawn']>
      // A "reopen as" right behind a kill. The old spawn is still going to
      // reach the broker and then end what it made there, under this same id;
      // starting ours before that settles would race it for the id and could
      // attach this pane to the shell that is about to be killed.
      await inFlight.done.catch(() => undefined)
    }

    const ticket = { cancelled: false, done: Promise.resolve() as Promise<unknown> }
    const done = this.spawnShell(req, ticket).finally(() => {
      if (this.spawning.get(req.paneId) === ticket) this.spawning.delete(req.paneId)
    })
    ticket.done = done
    this.spawning.set(req.paneId, ticket)
    return done
  }

  private async spawnShell(
    req: SpawnRequest,
    ticket: { cancelled: boolean }
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const settings = this.getSettings()
    const resolved = resolveShell(req.shell, settings, {
      distro: req.wslDistro,
      host: req.sshHost,
      cwd: req.cwd,
    })

    // Where `ssh` itself runs is not where the pane ends up: the remote
    // directory travelled in the argv, and this machine has no folder by that
    // name. Home is somewhere that certainly exists and that the process never
    // looks at. Every other shell lands in the pane's own folder — and a folder
    // can be renamed or deleted between sessions, so a missing one falls back
    // rather than failing the spawn and losing the pane.
    const cwd = req.shell === 'ssh' ? os.homedir() : (usableDirectory(req.cwd) ?? os.homedir())

    // Stamped before the spawn rather than after it, so the value can only ever
    // be earlier than the OS's own creation time — never later, which would
    // make a legitimate process look like a recycled pid.
    const spawnedAt = Date.now()

    // Prepared here, before there is a shell, and that ordering is the whole
    // reason it is not done where it is used. Reconstructing a saved screen
    // takes milliseconds — measured at 12 for a full ring — and a shell that
    // printed its prompt during them would have it painted over by a restore
    // arriving late. Worse, `handleData` drops output for a pane that is not in
    // `sessions` yet, so those milliseconds are a window in which the prompt is
    // not merely reordered but lost. Nothing has been started yet here, so there
    // is no window.
    //
    // Read rather than consumed, because whether this is used at all is not
    // known until the spawn returns: a pane that reattached to a live session
    // gets its output from the broker and must leave the saved copy alone.
    const replay = await this.prepareReplay(req.paneId)
    // Windows only: what Explorer handed the app can be missing the whole user
    // PATH, and every pane would inherit that. See `windowsPath.ts`.
    const freshPath = isWindows(PLATFORM) ? panePath() : undefined

    const host = await this.host()
    const started = await host.spawn({
      id: req.paneId,
      file: resolved.file,
      args: resolved.args,
      cwd,
      cols: Math.max(req.cols, 2),
      rows: Math.max(req.rows, 1),
      // `withBinDir` wraps the whole block rather than setting a PATH inside
      // it, and that ordering is load-bearing: it is what guarantees the
      // child gets exactly one PATH however many of these spreads carry one.
      // Setting `PATH:` here alongside a spread of `process.env` is what used
      // to hand every pane two of them — see `withBinDir` for what that broke.
      env: withBinDir(
        {
          ...withoutAgentSessionMarkers(process.env),
          // Added after the spread, so `withBinDir` takes it over the
          // inherited one whichever spelling that had.
          ...(freshPath !== undefined ? { Path: freshPath } : {}),
          TERM_PROGRAM: 'ia_workspaces',
          // Claude Code and friends read this to decide colour depth.
          COLORTERM: 'truecolor',
          // OpenCode (and anything else drawn with OpenTUI) sends its own
          // "done" and "needs you" notifications as terminal escapes, picking
          // the kind by recognising the terminal — and it does not know this
          // one, so it sent none. OSC 777 is one we read (see `oscScanner`),
          // and from the pane itself, so the right pane lights up. This is
          // also why OpenCode gets no plugin from Settings: its plugins run in
          // one background service shared by every terminal, which cannot
          // tell which pane a session belongs to.
          OPENTUI_NOTIFICATION_PROTOCOL: 'osc777',
          // Pane identity, so `iaw` run inside this shell — including from an
          // agent hook — lands on this exact pane.
          IAW_PANE_ID: req.paneId,
          IAW_WORKSPACE_ID: req.workspaceId,
          IAW_PIPE: this.deps.notifyPipe(),
          IAW_TOKEN: this.deps.tokenFor(req.paneId),
          // Where this pane's recallable commands are written. The integration
          // script binds the arrows and reads `$IAW_HISTORY_DIR/$IAW_PANE_ID.txt`.
          IAW_HISTORY_DIR: this.deps.historyDir(),
          // Last, so a shell that needs its own environment to find our
          // integration gets it. Only zsh does; see `applyIntegration`.
          ...resolved.env,
        },
        this.deps.binDir,
        PLATFORM
      ),
    })
    if (!started.ok) return { ok: false, error: started.error }

    // Closed while we were getting here. Whatever `kill` sent the broker went
    // before this shell existed, so it is ended now — and stamped as killed, so
    // its exit is taken as the echo it is rather than news about the pane.
    if (ticket.cancelled) {
      host.kill(req.paneId)
      this.killed.set(req.paneId, Date.now())
      return { ok: false, error: 'the pane was closed while its shell was starting' }
    }

    // Two very different things can have just happened, and everything below
    // turns on which. A NEW shell wants the previous run's screen painted above
    // it, because there is nothing else there. A shell that was ALREADY RUNNING
    // — the app was restarted and the broker kept it — wants nothing of the
    // sort: its real output is about to be replayed from the broker's own ring,
    // and a stale copy from disk on top of that would be a second, older
    // rendering of the same pane.
    const reattached = started.existing
    // The pane's size is what makes the replay legible next time round; recorded
    // here as well as on every resize so a pane that is never resized still has
    // one. See `ScrollbackStore.setSize`.
    this.deps.scrollback.setSize(req.paneId, req.cols, req.rows)
    if (!reattached) this.emitReplay(req.paneId, replay, req.rows)

    const session: Session = {
      id: req.paneId,
      workspaceId: req.workspaceId,
      scanner: null as unknown as OscScanner,
      cwd,
      title: '',
      lastCommand: '',
      running: false,
      integrated: resolved.integrated,
      commandStartedAt: 0,
      commandIsAgent: false,
      programStatus: false,
      modes: new TermModes(),
      commandShown: false,
      commandShownTimer: null,
      oscProgress: null as unknown as OscProgressGate,
      lastAlertAt: 0,
      pending: '',
      flushTimer: null,
      exited: false,
      detached: false,
      pid: 0,
      spawnedAt,
      shellImage: resolved.file,
      agentSession: req.resumeSession,
      // Only an agent pane gets a line back, and only the one we compose
      // ourselves. A plain shell reopens at an empty prompt.
      pendingCommand: req.forkSession
        ? forkCommand(req.forkSession, Date.now())
        : (this.takeStart(req.paneId, req.shell) ?? resumeCommand(req.resumeSession, Date.now())),
      pendingCommandTimer: null,
      titleSentAt: 0,
      titleTimer: null,
      autoCommand: null,
      replaying: false,
    }

    session.oscProgress = new OscProgressGate((progress) => this.applyOscProgress(session, progress))
    session.scanner = new OscScanner({
      onBell: () => this.fireAlert(session, 'bell', 'Terminal needs attention', this.label(session)),
      onTitle: (title) => {
        const clean = title.trim()
        if (clean && clean !== session.title) {
          session.title = clean
          this.sendTitle(session)
        }
      },
      onCwd: (cwd) => {
        if (cwd && cwd !== session.cwd) {
          session.cwd = cwd
          this.hooks.onMeta({ paneId: session.id, cwd })
        }
      },
      onNotify: (title, body) => this.fireAlert(session, 'osc', title, body),
      onProgress: (progress) => session.oscProgress.push(progress),
      onProgramStatus: (status) => this.applyProgramStatus(session, status),
      onClipboard: (text) => {
        // Replayed output is history: a copy made an hour ago must not land on
        // the clipboard again because the app restarted.
        if (session.replaying || !this.getSettings().programsCanCopy) return
        this.hooks.onClipboard?.(session.id, text)
      },
      onPromptStart: () => {
        // Back at a prompt, so whatever reported over OSC 7501 has exited. The
        // protocol asks the terminal to drop its working and blocked records
        // then: the program cannot, and a pane left "blocked" by an OpenCode
        // that is gone would wait for an answer nobody is asking for.
        if (session.programStatus) {
          session.programStatus = false
          this.agents.release(session.id)
        }
        session.running = false
        this.commandStopped(session)
        // A prompt is the shell saying it is ready for input — the only honest
        // moment to type a resume line into it.
        this.sendPendingCommand(session)
      },
      onCommandStart: () => {
        session.integrated = true
        session.running = true
        session.commandStartedAt = Date.now()
        this.commandStarted(session)
      },
      onCommandEnd: (code) => this.handleCommandEnd(session, code),
      onCommandLine: (command) => {
        // Reported even when it repeats the last line. The renderer already
        // ignores a `lastCommand` it has, but the history does not: a repeat
        // is a run, and its outcome is about to arrive — swallowing the line
        // here left that outcome nothing to belong to.
        session.lastCommand = command
        // Ours, coming back to us: the shell reports the resume line exactly as
        // it reports a typed one, because it *was* typed — by `sendPendingCommand`.
        // Cleared as it is recognised, so a person who runs the same line
        // themselves later is recorded normally.
        const synthetic = command === session.autoCommand
        if (synthetic) session.autoCommand = null
        // The folder travels with the line. Without it every entry recorded a
        // blank `cwd`, which is fine for a list you scroll and useless for
        // everything that asks "what do I run *here*" — the runbook filters on
        // it, and cross-machine sharing groups on it. The session has known the
        // folder all along; it simply was not on this message.
        this.hooks.onMeta({
          paneId: session.id,
          lastCommand: command,
          cwd: session.cwd,
          synthetic,
        })
      },
    })

    this.sessions.set(req.paneId, session)
    this.activity.start(req.paneId)
    this.deps.scrollback.track(req.paneId)
    this.registerPid(session, started.pid)

    // Decided BEFORE attaching, because attaching is what starts the backlog
    // flowing and the backlog carries prompt markers.
    //
    // Whether a frame arrives before or after the attach continuation depends
    // on how the OS coalesces two writes, which varies by transport and payload
    // size — `tests/host.test.mjs` pins the current answer precisely because it
    // is not one to depend on. Settling this here puts the decision somewhere
    // no delivery timing can reach it.
    if (reattached) {
      // The resume line exists to put an agent back into a *fresh* shell. This
      // shell never stopped, and the agent is still sitting in it, so typing
      // `claude --resume` here would start a second conversation on top of the
      // one already running.
      session.pendingCommand = null
    } else if (session.pendingCommand) {
      // cmd and WSL never emit a prompt marker, and PowerShell only does with
      // shell integration on. Without a deadline the resume would simply never
      // happen on those, so wait for the marker but do not depend on it.
      session.pendingCommandTimer = setTimeout(
        () => this.sendPendingCommand(session),
        RESUME_FALLBACK_MS
      )
    }

    // Subscribing is what starts the output flowing, and for a shell that was
    // already running it is also what delivers everything printed while this
    // app was not here to see it — as backlog frames, through `handleData`.
    const attached = await host.attach(req.paneId)

    // It died while nobody was attached. The broker held the record precisely
    // so that this could still be reported rather than leaving a pane waiting
    // on a process that ended hours ago.
    if (attached && !attached.alive && attached.exit) {
      this.handleExit(req.paneId, attached.exit)
    }

    return { ok: true }
  }

  /**
   * Terminal bytes, live or replayed.
   *
   * The `backlog` distinction is not cosmetic. Replayed output is history: it
   * must reach the screen and the scanner — that is how a reattached pane gets
   * its title and directory back — but it must not be treated as *activity*, or
   * a pane that has sat quiet for an hour would flare into life the instant the
   * app reopened and then fire a "gone quiet" alert a few seconds later. Nor
   * may it raise alerts of its own: replaying an hour of output through the OSC
   * scanner would otherwise re-fire every bell and every command-finished
   * notification the pane ever produced.
   */
  private handleData(paneId: string, bytes: Buffer, backlog: boolean): void {
    const session = this.sessions.get(paneId)
    if (!session) return
    const data = bytes.toString('utf8')

    // Synchronous, because `scanner.push` is: the flag is only raised for the
    // duration of this one replayed chunk's worth of callbacks.
    session.modes.feed(data)
    session.replaying = backlog
    session.scanner.push(data)
    session.replaying = false

    if (!backlog) this.activity.feed(session.id, data.length)
    this.deps.scrollback.push(session.id, bytes)
    session.pending += data
    if (session.pending.length >= FLUSH_BYTES) this.flush(session)
    else if (!session.flushTimer) {
      session.flushTimer = setTimeout(() => this.flush(session), FLUSH_MS)
    }
  }

  private handleExit(paneId: string, exit: { exitCode: number; signal?: number }): void {
    const session = this.sessions.get(paneId)
    // The broker holds an exit until somebody acknowledges it, so this has to
    // happen even for a pane we no longer know about — otherwise the record
    // would outlive every client and keep the broker awake forever.
    void this.backend?.ackExit(paneId)

    // The shell we ended ourselves, saying so on its way out. Whatever holds
    // this pane id now is its replacement and is running fine.
    const killedAt = this.killed.get(paneId)
    if (killedAt !== undefined) {
      this.killed.delete(paneId)
      // Only an echo while whatever holds the id now is still running. A
      // replacement that really did die this fast — a bad ssh host — has to be
      // reported, and its pid is gone by the time we are asked.
      if (Date.now() - killedAt <= PtyManager.KILL_ECHO_MS && (!session || isPidAlive(session.pid)))
        return
    }

    if (!session) return

    const code = exit.exitCode
    const signal = exit.signal
    const phantom = isPhantomExit(code, signal, session.pid, isPidAlive)

    session.exited = true
    this.commandStopped(session)

    if (session.pendingCommandTimer) clearTimeout(session.pendingCommandTimer)
    session.pendingCommandTimer = null
    session.pendingCommand = null
    if (session.titleTimer) clearTimeout(session.titleTimer)
    session.titleTimer = null
    this.flush(session)
    this.activity.stop(session.id)
    // Whatever the agent last declared died with it. Left in place, a pane
    // whose shell exited on its own stayed "blocked" in the inbox, kept its
    // "waiting for you" badge, and held any `iaw ask` caller until its timeout
    // — all for a process that no longer exists. `kill` and `sleep` already
    // did this; an exit nobody asked for is the same ending.
    this.agents.release(session.id)
    // Its jobs too: whatever was reporting from that shell went with it, and a
    // strip still counting down under a dead prompt is the frozen bar this
    // feature promises not to show.
    session.oscProgress.reset()
    this.jobs.release(session.id)
    this.pills.release(session.id)
    this.messages.release(session.id)
    this.deps.pidMap.unregister(session.pid)
    // The pane outlives its shell — keep the screen so a restart still has it.
    void this.deps.scrollback.flush(session.id)
    this.hooks.onExit({ paneId: session.id, exitCode: code ?? -1, signal })

    if (phantom) {
      // Reaping is asynchronous — it has to ask the OS who owns that pid before
      // it is allowed to kill anything — but the pane is finished with either
      // way, so nothing waits on it.
      void this.reapPhantomExit(session)
    } else if (this.getSettings().notifications.onExit) {
      this.fireAlert(
        session,
        'exit',
        'Shell exited',
        `${this.label(session)} exited with code ${code ?? -1}`
      )
    }
    this.sessions.delete(session.id)
  }

  /**
   * The broker died or the socket broke, with panes still open.
   *
   * Nothing is killed and nothing is announced as exited, because as far as we
   * know the shells are fine — it is our view of them that is gone. The panes
   * are marked so the next spawn reconnects rather than assuming it is already
   * attached.
   */
  /**
   * The broker went away, and every pane it was holding went with it.
   *
   * Said out loud, in each pane it happened to, because the alternative is the
   * worst failure this class can produce: the shells are still running in a
   * process we can no longer reach, so the panes keep their scrollback, keep
   * their titles, and look completely ordinary — while every keystroke
   * disappears. The only trace used to be one line on a console nobody has
   * open.
   *
   * A line in the pane rather than a toast, and rather than an alert: this is a
   * fact about *that* pane, it belongs where you are about to type, and six
   * detached panes must not mean six notifications. It reads the same way the
   * restore notice does, which is the other thing this app writes into somebody
   * else's scrollback.
   */
  private handleHostLost(): void {
    console.error('[pty] lost the session host; panes are detached until the next spawn')
    this.backend = null
    this.starting = null

    for (const session of this.sessions.values()) {
      if (session.exited || session.detached) continue
      session.detached = true
      // Nothing typed here can reach the shell any more, so neither can an
      // answer: a pane left "blocked" would be a question nobody can respond
      // to, and an `iaw ask` waiter on it is settled as abandoned now rather
      // than at its timeout. A resume line still queued is dropped for the
      // same reason.
      this.agents.release(session.id)
      this.cancelPendingCommand(session)
      this.hooks.onData({
        paneId: session.id,
        data:
          '\r\n\x1b[38;5;244m── detached from the session host — this pane cannot be typed ' +
          'into. Open a new tab to get a shell back. ──\x1b[0m\r\n',
      })
    }
  }

  /**
   * Types the pane's queued command, once.
   *
   * Deliberately written as if the user had typed it — the shell records it in
   * history and the line is visible in the pane, so a resume is something you
   * can see happened rather than a hidden side effect.
   *
   * Only ever the agent-resume line, which is a command we compose ourselves
   * and know the shape of. A pane's last *user* command is not replayed: it is
   * whatever they last ran, and a build, a push or a delete is not something to
   * put in front of the Enter key on their behalf.
   */
  private sendPendingCommand(session: Session): void {
    const command = session.pendingCommand
    if (!command || session.exited || session.detached) return
    // The pane's id outlives this session: "reopen as" kills it and spawns a
    // replacement under the same id, and a timer armed for the old one must
    // not type its resume line into the new shell.
    if (this.sessions.get(session.id) !== session) return
    // A prompt marker inside replayed output is a fact about the past, exactly
    // like a replayed bell — it is not the shell saying it is ready for input
    // *now*. Acting on one types into a live agent on the strength of a prompt
    // it drew an hour ago. This is the same guard `fireAlert` carries, and it
    // should have been here from the start rather than only there.
    if (session.replaying) return
    session.pendingCommand = null
    if (session.pendingCommandTimer) {
      clearTimeout(session.pendingCommandTimer)
      session.pendingCommandTimer = null
    }
    // Remembered until the shell echoes it back through OSC 133;E, which is the
    // only way this side can tell our own line from a typed one.
    session.autoCommand = command
    this.backend?.write(session.id, command + '\r')
  }

  /** What a pane about to be opened should run first. See `cloudTask.ts`. */
  startWith(paneId: string, start: CloudStart): void {
    this.starts.set(paneId, start)
  }

  /** Once: the pane's next shell is an ordinary one. */
  private takeStart(paneId: string, shell: SpawnRequest['shell']): string | null {
    const start = this.starts.get(paneId)
    this.starts.delete(paneId)
    return start ? cloudCommand(start, shell) : null
  }

  /** Drops a queued resume line and the fallback timer that would send it. */
  private cancelPendingCommand(session: Session): void {
    if (session.pendingCommandTimer) clearTimeout(session.pendingCommandTimer)
    session.pendingCommandTimer = null
    session.pendingCommand = null
  }

  /**
   * Sends bytes to a pane's shell. Returns whether they reached one.
   *
   * The return value is not ceremony. Three things can swallow a write, and
   * until this reported them all three were indistinguishable from success:
   * there is no session for the pane yet (the broker is still being connected
   * to, and `spawn` is what registers one), the shell has exited, or the host
   * was lost and every pane is detached from a shell that is still running
   * without us.
   *
   * Typing may ignore the answer, and does — a keystroke aimed at a pane whose
   * shell has gone should vanish rather than raise anything. What must not
   * ignore it is anything writing *on the user's behalf*: the runbook, the
   * command history, the markup editor all put a line on a prompt and then say
   * nothing, so a dropped write left them looking as though the feature simply
   * did not work.
   */
  write(paneId: string, data: string): boolean {
    const s = this.sessions.get(paneId)
    if (!s || s.exited || s.detached) return false
    // Read once: `handleHostLost` can null this between the check and the send.
    const backend = this.backend
    if (!backend) return false

    this.agents.typedByHuman(paneId)
    if (/[\r\n]/.test(data)) {
      // Proof a turn began even when the output that follows is too small for
      // the throughput detector to notice on its own.
      this.activity.beginTurn(paneId)
      // Whatever the pane was parked on, somebody is at it and has just given
      // it a line. See `submittedByHuman` for why Enter and not focus.
      this.agents.submittedByHuman(paneId)
      // Without shell integration this is the only command-start signal there
      // is. With it, 133;C is authoritative and this would also fire for every
      // Enter pressed inside a full-screen program.
      if (!s.integrated && !s.running) {
        s.running = true
        s.commandStartedAt = Date.now()
      }
    }
    backend.write(paneId, data)
    return true
  }

  /**
   * The window drawing this pane is behind: pause its shell, or let it go.
   *
   * Asked for by the renderer, which is the only side that can see how far
   * behind its terminal is. Main reads the session host far faster than a
   * terminal parses, so without this a flood of output piled up in the window
   * and froze it. See `writeFlow.ts`.
   */
  hold(paneId: string, hold: boolean): void {
    const s = this.sessions.get(paneId)
    if (!s || s.exited) return
    this.backend?.hold(paneId, hold)
  }

  /**
   * Shift+Enter, which a terminal sends as a plain Enter.
   *
   * Claude Code, OpenCode and Codex all start a new line in their input on
   * Alt+Enter (`ESC CR`), which is what Claude's `/terminal-setup` makes other
   * terminals send for Shift+Enter. So that is sent while one of them is the
   * program running. Everything else keeps Enter: `ESC` clears cmd's line and
   * leaves vim's insert mode, and a shell that does not know Alt+Enter would
   * beep or do nothing.
   *
   * An agent is known by having said so (a hook, OSC 7501) or, before it has,
   * by the command line that started it.
   */
  newline(paneId: string): void {
    const s = this.sessions.get(paneId)
    if (!s || s.exited) return
    const agent = s.programStatus || (s.running && (s.commandIsAgent || AGENT_LINE.test(s.lastCommand)))
    this.write(paneId, agent ? '\x1b\r' : '\r')
  }

  resize(paneId: string, cols: number, rows: number): void {
    const s = this.sessions.get(paneId)
    if (!s || s.exited) return
    const width = Math.max(cols, 2)
    const height = Math.max(rows, 1)
    this.backend?.resize(paneId, width, height)
    // The saved stream is painted against whatever the width is now, so the two
    // have to be recorded together or a restore reconstructs one against the
    // other. Cheap, and a no-op when the size has not actually changed.
    this.deps.scrollback.setSize(paneId, width, height)
  }

  /**
   * The user closed a pane.
   *
   * The one path that actually ends a shell. Everything else — quitting the
   * app, the window closing, the process being killed — now only detaches, so
   * this is the sole place work gets thrown away and it stays deliberate.
   */
  kill(paneId: string): void {
    const s = this.sessions.get(paneId)
    // A spawn still in flight has no session yet; see `spawning`.
    const starting = this.spawning.get(paneId)
    if (starting) starting.cancelled = true
    this.activity.stop(paneId)
    this.agents.release(paneId)
    s?.oscProgress.reset()
    this.jobs.release(paneId)
    this.pills.release(paneId)
    this.messages.release(paneId)
    // The last moment the transcript exists. `drop` below is right for the
    // *buffer* — it exists to restore a pane, and this pane is not coming back
    // — but the content is a different thing, and throwing it away was the one
    // place this app deliberately destroyed something the user might want.
    this.archive(paneId, s)
    // Closed by the user, so unlike an exit its screen is not coming back.
    this.deps.scrollback.drop(paneId)
    this.backend?.kill(paneId)
    const now = Date.now()
    for (const [id, at] of this.killed) {
      if (now - at > PtyManager.KILL_ECHO_MS) this.killed.delete(id)
    }
    this.killed.set(paneId, now)
    if (!s) return
    this.retire(s)
    this.deps.pidMap.unregister(s.pid)
    this.sessions.delete(paneId)
  }

  /**
   * Stops everything a session still has scheduled, for a session being ended
   * on purpose.
   *
   * Marked exited as well, because timers are not the only late arrivals: a pid
   * retry or a prompt marker already in the pipe would otherwise act on a
   * session that is gone — re-registering a dead shell in the pid map, or
   * typing a resume line into whatever holds the pane's id next.
   */
  /**
   * At most a few titles a second reach the window, the newest always last.
   *
   * An agent animates its title while it works, and each frame used to redraw
   * the sidebar and the tab strip and send the whole saved document round.
   */
  private sendTitle(session: Session): void {
    if (session.titleTimer) return
    const wait = session.titleSentAt + PtyManager.TITLE_EVERY_MS - Date.now()
    const send = (): void => {
      session.titleTimer = null
      session.titleSentAt = Date.now()
      if (!session.exited) this.hooks.onMeta({ paneId: session.id, title: session.title })
    }
    if (wait <= 0) send()
    else session.titleTimer = setTimeout(send, wait)
  }

  private static readonly TITLE_EVERY_MS = 400

  private retire(s: Session): void {
    s.exited = true
    if (s.flushTimer) clearTimeout(s.flushTimer)
    s.flushTimer = null
    if (s.titleTimer) clearTimeout(s.titleTimer)
    s.titleTimer = null
    this.cancelPendingCommand(s)
    this.commandStopped(s)
  }

  /**
   * The pane stays; its shell does not.
   *
   * Between `kill` and `release`: the shell is ended for real, but the pane is
   * not being closed and its shells are not being handed over to anybody, so
   * everything that makes the pane what it is survives — the saved screen, the
   * transcript, its place in the workspace. Only the processes go.
   *
   * What that gives back is the reason this exists. An idle agent pane is half
   * a gigabyte of `claude.exe` plus its MCP servers, and ConPTY does not
   * reliably take those children with it: killing the shell can leave the
   * expensive half of the tree running and orphaned, which would make the whole
   * feature a lie. So the tree is reaped afterwards, through the same identity
   * check the phantom-exit path uses — a pid is not an identity, and this must
   * never take out somebody else's work on the strength of a recycled number.
   */
  async sleep(paneId: string): Promise<void> {
    const s = this.sessions.get(paneId)
    const starting = this.spawning.get(paneId)
    if (starting) starting.cancelled = true
    if (!s) return
    this.activity.stop(paneId)
    this.agents.release(paneId)
    s.oscProgress.reset()
    this.jobs.release(paneId)
    this.pills.release(paneId)
    this.messages.release(paneId)
    // Deliberately *not* `scrollback.drop`: the screen is the pane's, and the
    // pane is still here. Flushed instead, so a restart restores what it said.
    void this.deps.scrollback.flush(paneId)
    this.backend?.kill(paneId)
    // The pane writes its own line about going to sleep; an exit notice from
    // the shell we just ended would be the same news, worded as a failure.
    this.killed.set(paneId, Date.now())
    this.retire(s)
    this.deps.pidMap.unregister(s.pid)
    this.sessions.delete(paneId)
    await this.reapAfterSleep(s)
  }

  /**
   * Makes sure the shell's children went with it.
   *
   * A grace period first, because the ordinary case is that they did and the
   * cheapest correct thing is to look once, late, rather than race the shell's
   * own shutdown and reap a tree that was already leaving.
   */
  private async reapAfterSleep(session: Session): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, PtyManager.SLEEP_REAP_AFTER_MS))
    if (!isPidAlive(session.pid)) return
    const { identity, reaped } = await reapPhantom({
      pid: session.pid,
      spawnedAt: session.spawnedAt,
      shellImage: session.shellImage,
    })
    if (reaped) {
      console.warn(
        `[pty] ${session.id}: slept, and its tree outlived the shell` +
          ` (identity: ${identity}) — reaped pid ${session.pid} and its children`
      )
    } else if (identity === 'unconfirmed') {
      console.warn(
        `[pty] ${session.id}: slept, but pid ${session.pid} could not be confirmed as ours —` +
          ' left alone'
      )
    }
  }

  /**
   * The app is going away; the shells are not.
   *
   * This used to kill every pane, and the rename is the feature: quitting now
   * hangs up on the broker and leaves each session running, so reopening
   * reattaches to the same live shells rather than starting new ones over a
   * replayed screenshot. Where no broker could be reached the local backend
   * still ends them, because there is nothing there to keep them.
   */
  release(): void {
    // Turning the setting off mid-run cannot retroactively move running shells
    // out of the broker, but it can be honoured here: somebody who has just
    // said "do not keep my shells running" should not find them running. The
    // sessions this instance owns are ended; orphans from earlier runs are the
    // sweep's business.
    const keep = this.getSettings().keepSessionsAlive
    for (const id of [...this.sessions.keys()]) {
      const s = this.sessions.get(id)
      if (s) this.retire(s)
      if (!keep) this.backend?.kill(id)
      this.activity.stop(id)
      this.sessions.delete(id)
    }
    this.backend?.release()
  }

  /**
   * How many shells are running, all told — this app's panes and any the
   * session host holds for panes not open here. What "End all sessions" is
   * about to end.
   */
  async liveSessionCount(): Promise<number> {
    const backend = this.backend
    if (!backend) return [...this.sessions.values()].filter((s) => !s.exited).length
    const listed = await backend.list().catch(() => [])
    return listed.filter((s) => s.alive).length
  }

  /**
   * Ends every shell and everything started in one, then the session host.
   *
   * Only the processes: the workspaces, tabs and panes are the app's own state
   * and are not touched, so the next start puts every pane back in its folder
   * with a fresh shell, and agent panes resume their conversations — the same
   * as after a reboot. Callers quit right after; the panes on screen have
   * nothing left to talk to.
   */
  async endAllSessions(): Promise<void> {
    const backend = this.backend
    if (!backend) return
    for (const s of this.sessions.values()) this.cancelPendingCommand(s)
    await backend.shutdown()
  }

  /** Pane id -> the shell's pid, for the process panel. Live sessions only. */
  panePids(): Map<string, number> {
    const out = new Map<string, number>()
    for (const [paneId, session] of this.sessions) {
      if (!session.exited && session.pid > 0) out.set(paneId, session.pid)
    }
    return out
  }

  /** True while a foreground command is running — used to confirm pane close. */
  isBusy(paneId: string): boolean {
    return this.sessions.get(paneId)?.running ?? false
  }

  has(paneId: string): boolean {
    return this.sessions.has(paneId)
  }

  /** Raised by the CLI on behalf of a shell running in this pane. */
  /**
   * Records the agent conversation a pane is running, reported by the agent's
   * own hooks. Rides the meta channel the renderer already uses for cwd and
   * title, because it is the same kind of fact about the same pane.
   *
   * Not every id offered here is worth keeping. Claude Code issues one at
   * `SessionStart`, which is startup — before the conversation exists and
   * before anything is written to disk. Start Claude Code in a pane, say
   * nothing, quit the app: the id was recorded, the conversation never was,
   * and the pane came back typing `claude --resume <id>` at a conversation
   * Claude Code had never heard of. Worse, that empty session's id had
   * overwritten the id of the real one the pane had before it.
   *
   * So an id displaces a different, already-recorded one on one of two
   * grounds: its transcript is on disk, or it comes from the user submitting a
   * prompt to it, which is a conversation beginning in earnest. An id from a
   * session that has neither said anything nor written anything is not
   * evidence about which conversation this pane is having. A pane with nothing
   * recorded yet takes whatever it is given — there is nothing to lose, and
   * `resumeCommand` checks the transcript before typing anything anyway.
   */
  recordAgentSession(
    paneId: string,
    sessionId: string,
    transcriptPath?: string,
    hookEvent?: string,
    tool?: AgentTool
  ): boolean {
    const session = this.sessions.get(paneId)
    if (!session || session.exited) return false
    // A hook calling in from this pane, whether or not the record is kept: the
    // command that is running is an agent, and the agent says its own state.
    this.claimCommandForAgent(session)

    const record = acceptSession(
      session.agentSession,
      { id: sessionId, transcript: transcriptPath, hookEvent, tool },
      Date.now()
    )
    // Nothing worth keeping. Still an accepted call: the caller is a hook, and
    // there is nothing here for it to report or retry.
    if (!record) return true

    session.agentSession = record
    this.hooks.onMeta({ paneId, agentSession: record })
    return true
  }

  /** The panes whose last conversation was Codex's, with a command running in them, and its file. */
  codexPanes(): { paneId: string; transcript: string }[] {
    const out: { paneId: string; transcript: string }[] = []
    for (const s of this.sessions.values()) {
      const file = s.agentSession?.tool === 'codex' ? (s.agentSession.pending?.transcript ?? s.agentSession.transcript) : undefined
      if (file && s.running && !s.exited) out.push({ paneId: s.id, transcript: file })
    }
    return out
  }

  /** Where this pane's agent writes its conversation, if it has said. */
  transcriptOf(paneId: string): string | undefined {
    return this.sessions.get(paneId)?.agentSession?.transcript
  }

  notifyFromCli(paneId: string, title: string, body: string): boolean {
    const session = this.sessions.get(paneId)
    if (!session) return false
    this.fireAlert(session, 'cli', title, body)
    return true
  }

  /** A pane telling us what it is doing. */
  reportAgent(paneId: string, report: AgentReport): boolean {
    if (!this.sessions.has(paneId)) return false
    return this.agents.report(paneId, report)
  }

  /** A job started from a pane saying how far it has got. Null when accepted. */
  reportJob(paneId: string, report: JobReport): string | null {
    if (!this.sessions.has(paneId)) return 'unknown pane'
    return this.jobs.report(paneId, report)
  }

  /** `iaw message`: one for the agent in `to`, from the pane `from`. */
  queueMessage(to: string, message: AgentMessage): { count: number } | { error: string } {
    if (!this.sessions.has(to)) return { error: 'unknown pane' }
    return this.messages.queue(to, message)
  }

  /**
   * `iaw inbox`: the agent in `paneId` asking for its messages, from a hook.
   * At a turn's end, taking them means the agent carries on working, which the
   * same hook has just reported over; so it is reported working again.
   */
  takeMessages(paneId: string, hook: 'stop' | 'prompt'): AgentMessage[] {
    const taken = this.messages.drain(paneId)
    if (taken.length && hook === 'stop') this.reportAgent(paneId, { runStart: true, runDepth: 1 })
    return taken
  }

  /** `iaw status`: a named pill on the pane's workspace row. See `statusPills.ts`. */
  reportPill(paneId: string, report: PillReport): string | null {
    if (!this.sessions.has(paneId)) return 'unknown pane'
    return this.pills.report(paneId, report)
  }

  /**
   * Puts a question in front of the human and holds the asker until it is
   * answered.
   *
   * This is the same question the blocked bar and the inbox already draw — it
   * arrives as ordinary declared state, so no UI knows or cares that this one
   * came with somebody waiting on the other end. What changes is where the
   * answer goes: back down the caller's own connection instead of into the
   * pane's keyboard.
   *
   * That is worth having because typing is the weak part of the existing relay.
   * It works everywhere, which is why it stays, but it means imitating a
   * keyboard against a menu we have to trust the agent to have described
   * correctly, in a pane that has to still be showing it. A hook that asks and
   * waits needs none of that to be true.
   */
  askAgent(opts: {
    paneId: string
    question: string
    choices: AgentChoice[]
    timeoutMs: number
    onAbort: (fn: () => void) => void
    /** Typing into the pane lets the asker go. See `Waiter.releaseOnInput`. */
    releaseOnInput?: boolean
  }): Promise<{ ok: boolean; error?: string; result?: AskResult }> {
    const session = this.sessions.get(opts.paneId)
    if (!session || session.exited) {
      return Promise.resolve({ ok: false, error: 'unknown pane' })
    }

    return new Promise((resolve) => {
      const requestId = randomUUID()
      let settled = false

      const finish = (choice: AgentChoice) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          ok: true,
          result: {
            choice: choice.id,
            label: choice.label,
            // The registry settles an abandoned waiter with a blank choice, so
            // the caller can tell "the human picked this" from "nobody did".
            outcome: choice.id ? 'answered' : 'abandoned',
          },
        })
      }

      // A question nobody answers must not hold a pane blocked forever. The
      // deadline is the caller's, since it is the one that knows how long the
      // thing behind it will wait.
      const timer = setTimeout(() => {
        this.agents.abandonAsk(opts.paneId, requestId)
        finish({ id: '', label: '' })
      }, opts.timeoutMs)
      timer.unref?.()

      // The caller hung up — a hook killed at the keyboard, or an agent that
      // gave up. Nothing is going to read the answer, so stop showing the
      // question.
      opts.onAbort(() => {
        this.agents.abandonAsk(opts.paneId, requestId)
        finish({ id: '', label: '' })
      })

      const accepted = this.agents.ask(opts.paneId, opts.question, opts.choices, {
        requestId,
        settle: finish,
        releaseOnInput: opts.releaseOnInput,
      })
      if (!accepted) {
        clearTimeout(timer)
        settled = true
        resolve({ ok: false, error: 'no answerable choices' })
      }
    })
  }

  /**
   * Relays a declared answer into a blocked pane.
   *
   * Two ways to deliver it, and the better one is tried first: a pane parked on
   * `iaw ask` has somebody holding a connection open for the answer, so it goes
   * straight back to them. Everything else gets the original treatment — the
   * bytes that pane itself published, typed into its terminal.
   *
   * Everything that makes the typed path safe lives in the registry: it refuses
   * unless the pane says it is blocked, and the bytes are the ones that pane
   * published. We never compose a payload of our own.
   */
  answerAgent(paneId: string, choiceId?: string): { ok: boolean; error?: string; label?: string } {
    const session = this.sessions.get(paneId)
    if (!session || session.exited) return { ok: false, error: 'unknown pane' }

    const delivered = this.agents.deliverAnswer(paneId, choiceId)
    if (delivered) return { ok: true, label: delivered.label }

    const resolved = this.agents.resolveAnswer(paneId, choiceId)
    if (!resolved) return { ok: false, error: 'pane is not waiting on a declared choice' }
    this.backend?.write(session.id, resolved.data)
    this.agents.markAnswered(paneId)
    return { ok: true, label: resolved.choice.label }
  }

  dismissAgent(paneId: string): void {
    this.agents.dismiss(paneId)
  }

  agentState(paneId?: string): PaneAgentState[] {
    const states = paneId ? [this.agents.snapshot(paneId)] : this.agents.all()
    // Stamped on the way out rather than kept in the registry: the registry
    // holds what agents have *said*, and this is a fact about a terminal that
    // nobody said anything about. The wake lock needs both — see
    // `shared/powerLock.ts` — and everything else can ignore it.
    return states.map((state) => ({
      ...state,
      lastOutputAt: this.activity.lastOutputAt(state.paneId) || undefined,
    }))
  }

  /**
   * Types text into a pane on behalf of a caller outside it.
   *
   * The trust boundary is the token, and it is worth being plain about what
   * that means: unlike `answer-agent`, which will only send bytes the pane's
   * own agent published and only while that agent says it is blocked, this
   * sends whatever it is given, whenever. Anything holding the token can drive
   * any shell in the app.
   *
   * That is the same bargain every comparable tool makes, and the token is only
   * ever handed out through a pane's own environment or the pid map, both of
   * which are already as private as the user's own processes. The alternative —
   * no way to drive a pane from a script — is what made the CLI useless for
   * anything but talking about itself.
   *
   * It goes through `write` rather than straight to the pty so a submitted line
   * still opens a turn for the activity detector, exactly as typing it would.
   */
  sendText(paneId: string, text: string): boolean {
    const session = this.sessions.get(paneId)
    if (!session || session.exited) return false
    this.write(paneId, text)
    return true
  }

  /**
   * The same, for a named key.
   *
   * The vocabulary is the closed list the declared-answer path already uses,
   * for the same reason it is closed there: this writes into a shell, so
   * "whatever string you like" is not an option. Modifiers are applied on top —
   * control characters for `--ctrl`, an escape prefix for `--alt`, which is how
   * a terminal has always encoded Meta.
   */
  sendKey(
    paneId: string,
    key: string,
    mods: { ctrl?: boolean; shift?: boolean; alt?: boolean }
  ): { ok: boolean; error?: string } {
    const session = this.sessions.get(paneId)
    if (!session || session.exited) return { ok: false, error: 'unknown pane' }
    const data = encodeKey(key, mods)
    if (data === null) return { ok: false, error: `unknown key: ${key}` }
    this.write(paneId, data)
    return { ok: true }
  }

  /** The tail of what a pane has printed, as text. */
  readScreen(paneId: string, lines: number): string | null {
    return this.deps.scrollback.peek(paneId, lines)
  }

  /**
   * What a running pane has on screen, rebuilt from what it printed, for a
   * window that has just taken the pane over.
   *
   * A terminal's screen lives in the window drawing it, so a pane moved to
   * another window arrives there blank — the shell is the same, nothing it
   * printed came with it. The ring here has the stream, and the same
   * reconstruction a restore uses turns it back into the screen.
   *
   * The ring is read before the first `await`, so the caller can start holding
   * the pane's new output at the same moment and nothing is shown twice or lost
   * between the two. Null when there is nothing to show.
   *
   * The reset on the end switches every input mode off, which a fresh shell
   * wants and a running OpenCode does not: its mouse, paste and focus modes
   * are put back after it, as they stand now, not as they stood in the ring.
   */
  async liveScreen(paneId: string): Promise<string | null> {
    const live = this.deps.scrollback.live(paneId)
    if (!live || !live.data) return null
    const modes = this.sessions.get(paneId)?.modes.restore() ?? ''
    const rendered = await renderReplay(live.data, live.cols, live.rows)
    return `\x1b[0m${rendered ?? stripInteractive(live.data)}${REPLAY_RESET}${modes}`
  }

  /**
   * Every live pane's status at once: agent, output and command.
   *
   * The statuses are pushed as they change, so a window that opens later has
   * missed every one sent before it — and an overview that does not know which
   * agents are working is not an overview. This is what it asks first.
   */
  statuses(): PaneStatus[] {
    const out: PaneStatus[] = []
    const agents = new Map(this.agentState().map((a) => [a.paneId, a]))
    for (const session of this.sessions.values()) {
      out.push({
        paneId: session.id,
        activity: this.activity.isActive(session.id) ? 'active' : 'idle',
        agent: agents.get(session.id),
        command: session.commandShown,
        jobs: this.jobs.snapshot(session.id),
        pills: this.pills.snapshot(session.id),
      })
    }
    return out
  }

  /**
   * A pane's PTY reported an exit its process did not agree with.
   *
   * The shell is still running with nothing pointing at it, so it is ours to
   * clean up — but only once we can show the pid still belongs to the process
   * we started, because on Windows a pid outlives its owner by very little and
   * killing a tree on a recycled number is unrecoverable. `reapPhantom` makes
   * that call; all this does is act on it and say what happened.
   */
  private async reapPhantomExit(session: Session): Promise<void> {
    const { identity, reaped } = await reapPhantom({
      pid: session.pid,
      spawnedAt: session.spawnedAt,
      shellImage: session.shellImage,
    })

    if (reaped) {
      console.warn(
        `[pty] ${session.id}: pty reported an exit while pid ${session.pid} was still running` +
          ` (identity: ${identity}) — reaped it and its children`
      )
    } else if (identity === 'unconfirmed') {
      console.warn(
        `[pty] ${session.id}: pty reported an exit while pid ${session.pid} was still running,` +
          ` but that pid no longer looks like the shell we started — left alone`
      )
    }

    // Worth interrupting for: something was still running with no pane left
    // pointing at it, which is exactly the state that used to go unnoticed.
    if (!this.getSettings().notifications.onExit) return
    this.fireAlert(
      session,
      'exit',
      reaped ? 'Shell was left running' : 'Shell exited',
      reaped
        ? `${this.label(session)} lost its console while still running — it and its children were stopped`
        : `${this.label(session)} lost its console`
    )
  }

  /**
   * Records the shell's process id once ConPTY has one.
   *
   * The pid reads 0 for a moment after spawn on Windows: ConPTY creates the
   * pseudoconsole first and attaches the shell to it asynchronously, so the id
   * does not exist yet when the call returns. Registering that 0 is what
   * silently left the map empty. A few short retries cover the gap without
   * making spawn wait on anything.
   *
   * The retry now asks the broker rather than re-reading a local handle — the
   * pty lives in another process, and `list` is the only view of it we have.
   */
  private registerPid(session: Session, pid: number, attempt = 0): void {
    if (session.exited) return
    if (pid > 0) {
      session.pid = pid
      this.deps.pidMap.register(pid, {
        paneId: session.id,
        workspaceId: session.workspaceId,
        pipe: this.deps.notifyPipe(),
        token: this.deps.tokenFor(session.id),
      })
      return
    }
    if (attempt >= PID_RETRY_MS.length) return
    setTimeout(() => {
      if (session.exited || !this.backend) return
      void this.backend.list().then((sessions) => {
        const found = sessions.find((s) => s.id === session.id)
        this.registerPid(session, found?.pid ?? 0, attempt + 1)
      })
    }, PID_RETRY_MS[attempt])
  }

  private label(s: Session): string {
    return s.title || s.cwd
  }

  /**
   * Files a closing pane's transcript in the vault.
   *
   * Reads the same ring `read-screen` does, so a pane whose shell exited a
   * while ago still archives what it printed — the buffer outlives the shell,
   * and only closing the pane discards it. Best effort throughout: nothing here
   * is worth failing a pane close over.
   */
  private archive(paneId: string, session: Session | undefined): void {
    try {
      const text = this.deps.scrollback.peek(paneId, 100_000)
      if (!text) return
      this.deps.vault.archive(text, {
        label: session ? this.label(session) : paneId,
        cwd: session?.cwd ?? '',
        workspace: session?.workspaceId ?? '',
      })
    } catch {
      /* a transcript we could not file is not a reason to keep the pane open */
    }
  }

  /**
   * Puts the pane's last screen back before its new shell starts.
   *
   * A leading reset because the ring may have been cut mid-sequence, and a
   * marker line so the restored text is not mistaken for this session's.
   *
   * On Windows it then prints one screenful of blank lines, which is what makes
   * any of this survive. ConPTY opens by painting its own empty buffer — the
   * first bytes out of a new pseudoconsole are `ESC[2J ESC[H` — and an erase of
   * the viewport takes those lines with it rather than scrolling them up, so the
   * restored screen appeared for an instant and was then wiped by the shell
   * starting. Pushing it above the top of the viewport first puts it in the
   * scrollback, where the erase cannot reach it: the pane opens on a clean
   * prompt, exactly as ConPTY believes it has, and the last session is one
   * scroll up. Nothing is padded on macOS or Linux, where no such repaint comes
   * and the restored screen stays where it is written.
   *
   * The bytes themselves are not handed over as they were saved, and that is the
   * fix for a bug that looked like two. They were written by a program that is
   * no longer there — a full-screen agent that turned mouse reporting on, asked
   * the terminal what it was, and painted in absolute coordinates for a pane of
   * a different width. Replayed verbatim into a pane now running a bare shell,
   * its mode sets took effect (every mouse movement arriving at the prompt as
   * `35;24;9M`), its queries were answered *into the pty* (`ESC[?1;2c` splitting
   * the restore's own `claude --resume …` into `zsh: command not found: 1`), and
   * its painting landed in the wrong columns. So the stream is reconstructed
   * into the screen it produced where that is possible, and filtered either way:
   * `renderReplay`, then `replaySafe`.
   *
   * Split in two around its one slow step. `prepareReplay` does the reading and
   * the reconstruction and is called before anything is spawned; `emitReplay` is
   * synchronous and writes what it produced. See `spawn` for why that ordering
   * is not a style preference.
   */
  private async prepareReplay(paneId: string): Promise<{ screen: string; rows: number } | null> {
    const saved = this.deps.scrollback.read(paneId)
    if (!saved) return null

    // Null whenever the reconstruction could not be trusted — no saved size, a
    // serialiser that threw, a build without the packages. The filtered stream
    // is then used as it stands: it looks worse and is exactly as safe, which is
    // the right way round for a fallback.
    const rendered = await renderReplay(saved.data, saved.cols, saved.rows)
    return { screen: rendered ?? stripInteractive(saved.data), rows: saved.rows ?? 0 }
  }

  private emitReplay(paneId: string, replay: { screen: string; rows: number } | null, spawnRows: number): void {
    if (replay === null) return
    const screen = replay.screen
    // The padding has to clear the pane as it will be, not as it was measured
    // at the spawn. At start-up those differ: a pane can be spawned at the size
    // it had before the layout settled — the default 24 rows, the window not
    // yet maximised — and grow a moment later. Padded for 24 in a pane that is
    // 45 tall, the bottom of the restored screen stayed in the viewport, ConPTY
    // homed onto it, and the new prompt was printed over the old output. The
    // pane's size at the end of the last session is the size it comes back at,
    // so the larger of the two is padded for.
    const rows = Math.max(spawnRows, replay.rows)
    // Only now, because only now has the pane taken ownership of it. A spawn
    // that reattached instead never reaches here and leaves the file alone.
    this.deps.scrollback.consume(paneId)

    // Then home, `ESC[H` — what the inbox ConPTY's own opening did anyway. The
    // ConPTY bundled with node-pty (`ptyOptions.ts`) opens with no clear: it
    // writes from wherever the cursor is while believing that is the top-left
    // corner. Left at the bottom of the padding, every absolute move it made
    // later — every prompt the shell redrew — landed a screen away from the
    // text around it. Homed, the blank viewport and ConPTY's idea of it agree.
    const padding = hasQuirk(PLATFORM, 'ptyClearsOnStart')
      ? '\r\n'.repeat(Math.min(Math.max(rows, 1), MAX_REPLAY_PADDING)) + '\x1b[H'
      : ''
    this.hooks.onData({
      paneId,
      data:
        `\x1b[0m${screen}${REPLAY_RESET}\r\n\x1b[38;5;244m── restored from last session ──\x1b[0m\r\n` +
        padding,
    })
  }

  private flush(session: Session): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer)
      session.flushTimer = null
    }
    if (!session.pending) return
    const data = session.pending
    session.pending = ''
    this.hooks.onData({ paneId: session.id, data })
  }

  /**
   * A command began; tell the renderer once it has run for a while.
   *
   * The delay is what keeps this about builds. Most commands are `ls` and `cd`,
   * over before a spinner could finish one turn, and a sidebar flickering on
   * every Enter is noise. It also covers an agent's start-up: Claude Code is a
   * command too, and its SessionStart hook arrives within the delay and claims
   * it — see `claimCommandForAgent`.
   */
  private commandStarted(session: Session): void {
    session.commandIsAgent = false
    if (session.commandShownTimer) clearTimeout(session.commandShownTimer)
    session.commandShownTimer = setTimeout(() => {
      session.commandShownTimer = null
      if (!session.running || session.exited || session.commandIsAgent) return
      session.commandShown = true
      this.hooks.onStatus({ paneId: session.id, command: true })
    }, COMMAND_SHOWN_MS)
  }

  private commandStopped(session: Session): void {
    if (session.commandShownTimer) clearTimeout(session.commandShownTimer)
    session.commandShownTimer = null
    if (!session.commandShown) return
    session.commandShown = false
    this.hooks.onStatus({ paneId: session.id, command: false })
  }

  /**
   * The running command is an agent. Its declared state is what the sidebar
   * shows for it — idle while it waits for you, which the bare fact that a
   * command is running would contradict.
   */
  private claimCommandForAgent(session: Session): void {
    if (!session.running || session.commandIsAgent) return
    session.commandIsAgent = true
    this.commandStopped(session)
  }

  /**
   * A program in this pane said what it is doing over OSC 7501.
   *
   * The same facts `iaw report-agent` carries, for programs that send them
   * in-band instead: OpenCode does, and its plugins cannot tell which pane they
   * are in. Only the root record is read. It is the program's own summary of
   * all its sessions, which is what one pane can show; the per-session records
   * beside it would only repeat it.
   */
  private applyProgramStatus(session: Session, status: ProgramStatus): void {
    if (session.exited || status.id) return
    session.programStatus = true
    this.claimCommandForAgent(session)
    const report: AgentReport = {}
    switch (status.state) {
      case 'working':
        report.runDepth = 1
        report.unblocked = true
        report.ok = true
        if (status.progress !== undefined) report.progress = status.progress
        break
      case 'blocked':
        report.blocked = status.message || status.title || blockedReason(status.kind)
        break
      case 'error':
        report.runDepth = 0
        report.unblocked = true
        report.failed = true
        break
      default:
        // idle, done and clear: nothing running, nothing waiting.
        report.runDepth = 0
        report.unblocked = true
        break
    }
    this.agents.report(session.id, report)
  }

  /**
   * A program in this pane reported its progress over OSC 9;4.
   *
   * Not from an agent. Claude Code reports its own turns this way to terminals
   * that draw a taskbar bar, and here a turn already has its spinner, its
   * progress line and its tab — a jobs strip saying "indeterminate" under
   * every working agent would be the same fact a fourth time, taking a row of
   * the terminal to say it.
   */
  private applyOscProgress(session: Session, progress: OscProgress): void {
    if (session.exited || this.sessions.get(session.id) !== session) return
    const agent = this.agents.snapshot(session.id).state
    if (session.commandIsAgent || agent === 'working' || agent === 'blocked') return
    const current = this.jobs.snapshot(session.id).find((j) => j.id === OSC_JOB_ID)
    // Named for what is running, when the shell said: the line typed is the
    // one thing here that tells this bar from the next one.
    const title = (session.running && session.lastCommand) || 'terminal progress'
    for (const report of oscProgressReports(current, progress, title)) this.jobs.report(session.id, report)
  }

  /**
   * The command that set a progress bar has ended, so the bar ends too — a
   * program killed with Ctrl+C never gets to clear it, and a terminal that
   * kept it would be drawing a job nothing is doing. Ends it the way clearing
   * it would have: see `endReport`.
   */
  private endOscProgress(session: Session): void {
    session.oscProgress.flush()
    session.oscProgress.reset()
    const current = this.jobs.snapshot(session.id).find((j) => j.id === OSC_JOB_ID)
    if (current?.state === 'running') this.jobs.report(session.id, endReport(current))
  }

  private handleCommandEnd(session: Session, exitCode: number): void {
    const wasRunning = session.running
    const startedAt = session.commandStartedAt
    session.running = false
    this.commandStopped(session)
    this.endOscProgress(session)

    // Recorded first and unconditionally. Everything below this is about
    // whether to *interrupt* somebody, which is a different question with a
    // different answer — and a command that failed in half a second is beneath
    // the notification threshold and is the most worth writing down.
    if (wasRunning && startedAt) {
      this.hooks.onOutcome({ paneId: session.id, exitCode, ms: Date.now() - startedAt })
    }

    const n = this.getSettings().notifications
    if (!n.onCommandFinished || !wasRunning || !startedAt) return

    const seconds = (Date.now() - startedAt) / 1000
    if (seconds < n.minCommandSeconds) return

    const ok = exitCode === 0
    this.fireAlert(
      session,
      'command-finished',
      ok ? 'Command finished' : `Command failed (exit ${exitCode})`,
      `${this.label(session)} · ${formatDuration(seconds)}`
    )
  }

  /**
   * A pane stopped producing output after a burst.
   *
   * This is the signal that works for agents, because it needs no cooperation
   * from the program in the pane. When the pane has *declared* that it is
   * blocked we stay quiet: that alert already fired, with a real reason
   * attached, and repeating it as "gone quiet" would be strictly worse.
   */
  private handleWentQuiet(paneId: string): void {
    this.hooks.onStatus({ paneId, activity: 'idle' })

    const session = this.sessions.get(paneId)
    if (!session || session.exited) return
    const n = this.getSettings().notifications
    if (!n.onIdle) return
    if (this.agents.snapshot(paneId).state === 'blocked') return

    this.fireAlert(session, 'idle', 'Waiting for input', `${this.label(session)} has gone quiet`)
  }

  /**
   * A pane changed its declared state. Becoming blocked is the one transition
   * worth interrupting someone for — it is the only state that cannot resolve
   * itself.
   */
  private handleAgentState(agent: PaneAgentState): void {
    const running = this.sessions.get(agent.paneId)
    if (running) this.claimCommandForAgent(running)
    this.hooks.onStatus({ paneId: agent.paneId, agent })

    if (agent.state !== 'blocked' || agent.answeredAt) return
    const session = this.sessions.get(agent.paneId)
    if (!session) return
    this.fireAlert(
      session,
      'blocked',
      'Agent needs you',
      agent.blockedReason || this.label(session)
    )
  }

  /**
   * Emits the alert to the renderer, which owns the policy decision about
   * whether it becomes a toast, a sound, or just a tab badge.
   */
  private fireAlert(session: Session, trigger: TerminalAlert['trigger'], title: string, body: string): void {
    // Everything the scanner reports during a replay already happened, often
    // long ago. Interrupting someone for a bell that rang before lunch — and
    // doing it for every one of them at once, the moment the app reopens — is
    // the failure mode this single guard exists to prevent.
    if (session.replaying) return
    const now = Date.now()
    if (now - session.lastAlertAt < ALERT_COOLDOWN_MS && trigger === 'bell') return
    session.lastAlertAt = now
    this.hooks.onAlert({
      paneId: session.id,
      workspaceId: session.workspaceId,
      trigger,
      title,
      body,
    })
  }
}

function usableDirectory(candidate: string): string | null {
  if (!candidate) return null
  try {
    return existsSync(candidate) && statSync(candidate).isDirectory() ? candidate : null
  } catch {
    return null
  }
}

/** What a blocked OSC 7501 report is waiting for, when it gave no message. */
function blockedReason(kind: ProgramStatus['kind']): string {
  if (kind === 'permission') return 'permission'
  if (kind === 'question') return 'question'
  if (kind === 'auth') return 'sign-in'
  return 'waiting for you'
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`
  const m = Math.floor(seconds / 60)
  const s = Math.round(seconds % 60)
  if (m < 60) return `${m}m ${s}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}
