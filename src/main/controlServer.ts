import net from 'node:net'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { ensurePrivateDir } from '../host/paths'
import type { PillReport } from '../shared/statusPills'
import type { BrowserCommand } from './browserDriver'
import type { ScreenCommand } from './screenControl'
import os from 'node:os'
import path from 'node:path'
import type { PaneSummary, TreeSnapshot } from './controlSurface'
import type { AgentChoice, PaneAgentState } from '../shared/types'
import type { JobReport } from '../shared/jobs'
import type { EventPage } from './events'
import { ipcAddress, ipcRuntimeDir, isPipeAddress, platformKind } from '../shared/platform'

const PLATFORM = platformKind(process.platform)

/** The two directories `ipcAddress` chooses between on POSIX. */
export function ipcDirs(): { runtime: string; tmp: string; uid?: number } {
  return {
    runtime: ipcRuntimeDir(PLATFORM, process.env, os.homedir()),
    tmp: os.tmpdir(),
    // A folder of this user's own when the socket has to fall back to the
    // shared temp directory, rather than a name anyone could take first. See
    // `ipcAddress`.
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
  }
}

/**
 * The control channel between a pane's shell and the app.
 *
 * Every pane's shell gets `IAW_PANE_ID`, `IAW_PIPE` and `IAW_TOKEN`, so
 * `iaw` — including when run from an agent hook — acts on the exact pane it is
 * running in rather than on our guess from terminal output.
 *
 * It started as a notification drop. It now also carries declared agent state,
 * and one method that writes into a pane's input. That last one is why the
 * token exists: a notification arriving from the wrong process is noise, but
 * typing into somebody's shell is not, and the pipe is reachable by anything
 * running as this user. The token is handed out only through a pane's own
 * environment (and the pid map, which is equally user-private).
 */

export type Method =
  | 'ping'
  | 'notify'
  | 'report-agent'
  | 'answer-agent'
  | 'agent-state'
  | 'session'
  | 'ask'
  | 'tree'
  | 'list-panes'
  | 'send'
  | 'send-key'
  | 'read-screen'
  | 'events'
  | 'open'
  | 'job'
  | 'status'
  | 'message'
  | 'inbox'
  | 'browser'
  | 'screen'
  | 'suggest'
  | 'secret'

export interface ControlRequest {
  method: Method
  /** `status`: a pill to set on, or clear from, this pane's workspace row. */
  pill?: PillReport
  /** `browser`: what to do in the browser pane named by `paneId`. See `browserDriver.ts`. */
  browser?: BrowserCommand
  /** `screen`: what to do on this computer's screen. See `screenControl.ts`. */
  screen?: ScreenCommand
  /** `inbox`: which hook is asking — a turn ending (`stop`) or a prompt submitted (`prompt`). */
  hook?: string
  paneId?: string
  title?: string
  body?: string
  /** `session`: the agent conversation id this pane is now running. */
  sessionId?: string
  /** `session`: where that conversation's transcript lives, per the hook. */
  transcriptPath?: string
  /** `session`: which hook event reported it, e.g. `UserPromptSubmit`. */
  hookEvent?: string
  /** `session`: which agent it is, when not Claude Code. */
  tool?: string
  /** `session`: the folder the agent was started in, and the prompt just sent. */
  cwd?: string
  prompt?: string
  /** `notify`: the turn died on this API error, e.g. `rate_limit`. */
  apiError?: string
  /** `secret`: the variable it is asking for. `body` is why. */
  name?: string
  blocked?: string
  unblocked?: boolean
  choices?: AgentChoice[]
  runStart?: boolean
  runEnd?: boolean
  runDepth?: number
  seq?: number
  model?: string
  contextPct?: number
  tokens?: string
  /** `report-agent`: how far through the work the agent says it is, 0–100. */
  progress?: number
  /** `report-agent`: the work went wrong. */
  failed?: boolean
  /** `report-agent`: it is no longer failing, without a new turn having begun. */
  ok?: boolean
  ttl?: number
  choice?: string
  /** `ask`: what to put in front of the human. */
  question?: string
  /** `ask`: how long to hold the connection open, in milliseconds. */
  timeout?: number
  /** `ask`: a key typed into the pane lets this ask go unanswered. */
  releaseOnInput?: boolean
  /** `send`: the literal text to type into the pane. */
  text?: string
  /** `send-key`: a key name from the vocabulary in `agentState.ts`. */
  key?: string
  ctrl?: boolean
  shift?: boolean
  alt?: boolean
  /** `read-screen`: how many lines of the tail to return. */
  lines?: number
  /** `events`: the last seq this reader saw. Omitted means "from the start". */
  after?: number
  /** `events`: the boot id the cursor came from, so a restart is detectable. */
  boot?: string
  /** `events`: comma-separated category filter. */
  categories?: string
  /** `events`: hold the connection open this long waiting for one. */
  follow?: number
  /** `open`: the file or address to show. */
  target?: string
  /** `open`: which pane kind to open, for the app's own panes. */
  openPane?: string
  /** `open`: put the file in an editor rather than a read-only view. */
  edit?: boolean
  /** `open`: the target is a web address. */
  url?: boolean
  /**
   * `job`: one report about a long-running job started from this pane.
   *
   * Nested rather than spread across the fields above, because half of its
   * words — `title`, `ttl` — already mean something to another verb, and a
   * TTL in seconds here beside one in milliseconds there is a bug waiting.
   */
  job?: JobReport
}

export interface ControlResponse {
  ok: boolean
  error?: string
  data?:
    | PaneAgentState[]
    | { label?: string }
    | AskResult
    | TreeSnapshot
    | PaneSummary[]
    | { text: string }
    | EventPage
    // `browser`, `message`, `inbox`: each verb's own shape, read by its own printer.
    | Record<string, unknown>
    | unknown[]
}

/** What `ask` resolves to once a human has picked, or given up on it. */
export interface AskResult {
  /** The chosen choice's id, or empty when nobody answered. */
  choice: string
  label: string
  /** Why it ended, so a caller can tell a decision from a shrug. */
  outcome: 'answered' | 'abandoned'
}

/**
 * Handlers may answer later.
 *
 * Every verb but `ask` answers immediately, and returning a plain object stays
 * the normal case. `ask` is the reason for the promise: it holds its caller —
 * an agent hook, usually, with the agent itself waiting behind it — until a
 * human picks an answer.
 *
 * `onAbort` is how a handler learns the caller gave up and hung up. Without it
 * a hook killed at the keyboard would leave its pane blocked on a question
 * nobody is listening for the answer to.
 */
export type ControlHandler = (
  req: ControlRequest,
  /** `caller`: the pane whose token made the request, which `paneId` need not be. */
  ctx: { onAbort(fn: () => void): void; caller: string }
) => ControlResponse | Promise<ControlResponse>

/**
 * Asked before one pane acts on another. Resolves to whether to go ahead.
 *
 * `from` is the pane the request came from — proven by its token, not claimed —
 * and `to` the pane it wants to act on. Not given in the tests that do not care,
 * in which case cross-pane requests are refused outright, the safe default.
 */
export type ApproveCrossPane = (from: string, to: string, method: Method) => Promise<boolean>

export interface ControlServer {
  /** What child shells should be given as `IAW_PIPE`. */
  address: string
  /**
   * The token a pane's shell is given as `IAW_TOKEN`: its own, and nobody
   * else's. See `PaneToken` for why one per pane.
   */
  tokenFor(paneId: string): string
  close(): void
}

/** A request bigger than this is not one of ours. */
const MAX_LINE = 64 * 1024

/**
 * One token per pane, so the app knows which pane is asking.
 *
 * There used to be a single token, handed to every pane, and a request named
 * the pane it was about. That made "which pane is calling" a claim anyone could
 * make: a script in one pane could read another's screen, type into it, or
 * approve the agent waiting there, and nothing could tell it apart from that
 * pane acting on itself. Now a pane's token is its own id plus a signature over
 * it, keyed by a secret that never leaves this process. The token proves the
 * caller; a pane cannot mint another pane's, because it never sees the secret.
 *
 * Self-describing rather than looked up, so it survives being carried
 * somewhere else — `iaw token` hands it to a remote caller over `iaw bridge`,
 * and that caller is then, quite rightly, that pane.
 */
function signPane(secret: Buffer, paneId: string): string {
  return `${paneId}.${createHmac('sha256', secret).update(paneId).digest('hex')}`
}

/** The pane a token belongs to, if it is one this server issued. */
function paneOfToken(secret: Buffer, token: string): string | null {
  const dot = token.lastIndexOf('.')
  if (dot <= 0) return null
  const paneId = token.slice(0, dot)
  return constantTimeEqual(token, signPane(secret, paneId)) ? paneId : null
}

/**
 * What one pane may do to another only with your say-so.
 *
 * Reading another pane's screen, typing into it, pressing its keys, answering
 * its agent: the things that move secrets out of a pane or commands into it.
 * Everything else a pane can do to the app — notify, report its own agent, list
 * the panes — is about itself or about nothing in particular.
 */
const CROSS_PANE: ReadonlySet<Method> = new Set<Method>(['read-screen', 'send', 'send-key', 'answer-agent', 'message', 'browser'])

export function startControlServer(
  runtime: string,
  handle: ControlHandler,
  approve?: ApproveCrossPane
): ControlServer {
  const secret = randomBytes(32)

  const server = net.createServer((socket) => {
    let buffer = ''
    // Responses are chained rather than written as they resolve: a handler may
    // now answer later, and two requests on one connection must still come back
    // in the order they were asked or a client cannot tell them apart.
    let queue: Promise<void> = Promise.resolve()
    // Run when the caller hangs up, so a handler still holding the request can
    // let go of it. Registered per request; cleared once it has answered.
    const aborts = new Set<() => void>()

    // Decoded by the socket, which keeps a character split across two chunks
    // whole; decoding each chunk alone garbled it.
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let index: number
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length > MAX_LINE) {
          socket.destroy()
          return
        }
        if (!line) continue
        queue = queue.then(async () => {
          const mine = new Set<() => void>()
          const res = await respond(line, secret, handle, approve, (fn) => {
            mine.add(fn)
            aborts.add(fn)
          })
          for (const fn of mine) aborts.delete(fn)
          if (!socket.destroyed) socket.write(JSON.stringify(res) + '\n')
        })
      }
      // The limit is per request: several sent at once may add up to more.
      if (buffer.length > MAX_LINE) socket.destroy()
    })

    const abandon = () => {
      for (const fn of aborts) {
        try {
          fn()
        } catch {
          /* an abort handler must not take the connection down with it */
        }
      }
      aborts.clear()
    }
    socket.on('close', abandon)
    socket.on('error', () => {
      abandon()
      socket.destroy()
    })
  })

  server.on('error', (err) => console.error('[control] server failed', err))

  // Scoped by pid, because two copies of the app each run one of these and each
  // pane must reach its own. The broker is the opposite case — one per user,
  // under a stable name — which is why the naming is the caller's to decide and
  // only the platform mechanism is shared.
  const pipeName = ipcAddress(PLATFORM, `${runtime}-${process.pid}`, ipcDirs())
  let address = pipeName

  // A named pipe can be refused outright — some hardened policies and sandboxes
  // deny the namespace — and a socket folder can turn out not to be ours.
  // Loopback TCP on an ephemeral port is the same trust boundary (the token
  // still gates every call) and keeps the CLI working.
  const listenOnLoopback = () => {
    try {
      server.listen(0, '127.0.0.1', () => {
        const info = server.address()
        if (info && typeof info === 'object') address = `tcp:127.0.0.1:${info.port}`
      })
    } catch {
      /* no control channel this run; the app itself still works */
    }
  }

  try {
    // A socket is a file, and a crash leaves it behind: `bind` then fails
    // EADDRINUSE against a socket nothing is listening on. Removing it first is
    // safe because the name carries our pid, so the only process that could
    // legitimately own it is this one. A named pipe has no path on disk and
    // must never be unlinked.
    if (!isPipeAddress(pipeName)) {
      // Created private, and refused if it already exists and is not: a socket
      // in a folder somebody else controls is a socket somebody else can
      // replace, and every pane's token would go to whoever did.
      ensurePrivateDir(path.dirname(pipeName))
      try {
        rmSync(pipeName, { force: true })
      } catch {
        /* nothing there, or not ours to remove — listen will say so */
      }
    }
    server.listen(pipeName)
  } catch {
    // Failing here used to leave no channel at all, silently: the fallback
    // below only answers an error the *listen* raises, and this never got
    // that far.
    address = ''
    listenOnLoopback()
  }

  server.once('error', (err: NodeJS.ErrnoException) => {
    if (address !== pipeName) return
    if (err.code !== 'EACCES' && err.code !== 'EPERM' && err.code !== 'EADDRINUSE') return
    listenOnLoopback()
  })

  return {
    get address() {
      return address
    },
    tokenFor: (paneId) => signPane(secret, paneId),
    close: () => server.close(),
  }
}

/** Verbs that act on the whole app rather than on one pane. */
const PANELESS: ReadonlySet<Method> = new Set<Method>([
  'ping',
  'agent-state',
  'tree',
  'list-panes',
  'events',
])

async function respond(
  line: string,
  secret: Buffer,
  handle: ControlHandler,
  approve: ApproveCrossPane | undefined,
  onAbort: (fn: () => void) => void
): Promise<ControlResponse> {
  let parsed: (ControlRequest & { token?: string }) | null = null
  try {
    parsed = JSON.parse(line) as ControlRequest & { token?: string }
  } catch {
    return { ok: false, error: 'bad request' }
  }
  if (!parsed || typeof parsed !== 'object') return { ok: false, error: 'bad request' }
  const caller = paneOfToken(secret, typeof parsed.token === 'string' ? parsed.token : '')
  if (!caller) return { ok: false, error: 'unauthorized' }
  // `agent-state` without a pane is a legitimate "show me every pane" query and
  // `tree` is about the whole app; the rest all act on one pane and have
  // nothing to act on without it.
  if (!PANELESS.has(parsed.method) && !parsed.paneId) return { ok: false, error: 'no pane' }

  // Everything else a pane says is about itself: that it has a session, that
  // its agent is blocked, a job, a pill, a file to show. Said for another pane,
  // it is a forgery — one agent marking another as stopped at its limit, and
  // the app then typing "continue" into that pane with nobody asked.
  if (!CROSS_PANE.has(parsed.method) && !PANELESS.has(parsed.method) && parsed.paneId && parsed.paneId !== caller) {
    return { ok: false, error: 'a pane may only report for itself' }
  }

  // One pane reaching into another waits for a person. Asked here, before the
  // handler, so no verb can forget to ask.
  if (CROSS_PANE.has(parsed.method) && parsed.paneId && parsed.paneId !== caller) {
    const allowed = approve ? await approve(caller, parsed.paneId, parsed.method).catch(() => false) : false
    if (!allowed) return { ok: false, error: 'denied: this pane may not act on that one' }
  }

  try {
    return await handle(parsed, { onAbort, caller })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'failed' }
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  // timingSafeEqual throws on a length mismatch, which would itself leak the
  // length; comparing against a same-length buffer keeps the answer uniform.
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Writes the `iaw` shims and returns the folder holding them. That folder is
 * prepended to each pane's PATH, so `iaw` works inside our terminals with no
 * install step and without touching the user's system PATH.
 *
 * Two shims, because two kinds of shell look for the command. `iaw.cmd` is what
 * cmd.exe and PowerShell resolve, via PATHEXT. A POSIX shell does not consult
 * PATHEXT and will not find `iaw.cmd` under the name `iaw` — and Git Bash is
 * what Claude Code runs a hook through on Windows, so with only the .cmd every
 * `iaw notify` and `iaw session` hook died with "command not found". The
 * extensionless script is invisible to cmd.exe, which needs an extension, so
 * the two cannot shadow each other.
 *
 * `ELECTRON_RUN_AS_NODE=1` makes the Electron binary behave as a plain Node
 * runtime, which is what the CLI actually needs — it uses nothing but `net`,
 * `fs` and `path`. Booting Chromium for it would be wasteful, and worse:
 * Chromium parses the command line and treats a bare `scheme:rest` argument as
 * a URL, which makes `--blocked "permission: Bash(…)"` exit non-zero even when
 * the call succeeded. Running as Node parses nothing.
 */
/**
 * Where this runtime's `iaw` shims live.
 *
 * One folder per runtime: two copies of the app share a data
 * directory and would otherwise overwrite each other's forwarding target.
 *
 * Exported because the agent hooks we install into the user's config need the
 * absolute path, and a second copy of this join would be a second thing to keep
 * in step.
 */
export function cliShimDir(userDataPath: string, runtime: string): string {
  return path.join(userDataPath, `bin-${runtime}`)
}

/** The POSIX shim itself — what a hook command names. */
export function cliShimPath(userDataPath: string, runtime: string): string {
  return path.join(cliShimDir(userDataPath, runtime), 'iaw')
}

export function writeCliShim(
  userDataPath: string,
  runtime: string,
  execPath: string,
  cliScript: string
): string | null {
  const dir = cliShimDir(userDataPath, runtime)
  try {
    mkdirSync(dir, { recursive: true })
    const shim = [
      '@echo off',
      'setlocal',
      // The app this points at may be gone. A portable build unpacks itself
      // into a temp folder deleted when it exits, so a shim written by
      // yesterday's run names a path that no longer exists — and an agent
      // hook calling it would fail with a confusing error about a missing
      // file rather than quietly doing nothing because the app is not up.
      `if not exist "${execPath}" exit /b 0`,
      'set ELECTRON_RUN_AS_NODE=1',
      `"${execPath}" "${cliScript}" %*`,
      // `endlocal` would discard the exit code, so it is propagated explicitly.
      'endlocal & exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n')
    writeFileSync(path.join(dir, 'iaw.cmd'), shim, 'utf8')

    // LF endings and forward slashes: `sh` treats a CR as part of the last
    // token, and a backslash inside double quotes as an escape, so a Windows
    // path written the Windows way would survive neither.
    const posix = [
      '#!/bin/sh',
      // See the .cmd above: the shim can outlive its own executable.
      `[ -x "${execPath.replace(/\\/g, '/')}" ] || exit 0`,
      'ELECTRON_RUN_AS_NODE=1',
      'export ELECTRON_RUN_AS_NODE',
      `exec "${execPath.replace(/\\/g, '/')}" "${cliScript.replace(/\\/g, '/')}" "$@"`,
      '',
    ].join('\n')
    writeFileSync(path.join(dir, 'iaw'), posix, { encoding: 'utf8', mode: 0o755 })
    return dir
  } catch (err) {
    console.error('[control] could not write CLI shim', err)
    return null
  }
}
