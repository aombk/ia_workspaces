import net from 'node:net'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { resolveByAncestry, type PaneIdentity } from './pidMap'
import type { ControlRequest, ControlResponse, Method } from './controlServer'
import type { AgentChoice, PaneAgentState } from '../shared/types'
import type { JobReport } from '../shared/jobs'
import { hostPaths } from '../host/paths'
import { hookText } from './hookText'
import { permissionAsk, permissionDecision } from './permissionHook'
import { hookOutput, type AgentMessage } from './agentMessages'
import { readSecretAsk } from '../shared/secretRequest'
import type { BrowserCommand } from './browserDriver'
import type { ScreenCommand } from './screenControl'
import type { PaneSummary } from './controlSurface'
import {
  FRAME_JSON,
  FrameReader,
  PROTOCOL_VERSION,
  decodeJson,
  encodeJson,
  type HostMessage,
  type SessionSummary,
} from '../host/protocol'

/**
 * `iaw` — the command a pane's shell (or an agent hook running inside it) uses
 * to talk back to the app.
 *
 * The same executable is the app and the CLI, so this runs instead of booting a
 * window when the first argument is a known verb.
 */

const USAGE = `iaw — talk to the ia_workspaces pane you are running in

  iaw notify --title T --body B         raise an alert on this pane
                                        --from-hook: use the agent's own words
                                        from the hook JSON on stdin, B if none
                                        --block: also mark the pane blocked
  iaw session [--id ID]                 record the agent conversation this pane
                                        is running, so reopening the app can
                                        resume it. With no --id the id is read
                                        from the hook JSON on stdin.
  iaw report-agent [options]            declare what this agent is doing
  iaw job <start|update|done|fail> ...  show a long job's progress under this
                                        pane (see "long-running jobs" below)
  iaw status set --name N --text T [--tone ok|warn|error|info]
                                        a named pill on this workspace's row;
                                        the same name again replaces it
  iaw status clear [--name N]           take one pill away, or all of this
                                        pane's
  iaw browser <action> [--pane ID]      drive the browser pane in this workspace:
                                        open --url U, snapshot, text,
                                        click --ref N|--selector S [--double],
                                        hover --ref N, scroll [--ref N] [--dy PX],
                                        drag --ref N (--to-ref M | --dx X --dy Y),
                                        fill --ref N --text T, type --text T
                                        [--ref N] [--keys|--paste] (short text
                                        goes key by key, long text at once),
                                        press --key K (Ctrl+a, ArrowDown too),
                                        upload --ref N --file F [F2 ...] [--drop],
                                        wait (--text T | --selector S | --url U
                                        | --ms N) [--gone] [--timeout S],
                                        dialog --accept|--dismiss [--text T],
                                        console [--errors] [--pattern RE],
                                        network [--failed] [--pattern RE],
                                        eval --js CODE (or --file F.js): run a
                                        script in the page, print its value,
                                        find --text WORDS: refs of matching
                                        elements, viewport --device phone|
                                        tablet|laptop|desktop | --width W
                                        --height H [--mobile] | --reset,
                                        record --start [--fps N] |
                                        --stop [--out F.gif],
                                        screenshot [--out F] [--full | --ref N]
                                        [--width W --height H] (works with the
                                        pane out of sight too),
                                        back, reload,
                                        downloads, tabs, tab --new [URL] |
                                        --select N | --close N; add --popup to act on a popup
                                        window the page opened (close --popup)
                                        (elements in frames and web components
                                        work the same)
  iaw screen <action>                   use other programs on this computer, by
                                        screen, mouse and keyboard (Windows; you
                                        allow the pane first): windows,
                                        screenshot [--window TITLE | --display N]
                                        [--out F.png], focus --window TITLE,
                                        click --x X --y Y [--double]
                                        [--button right], move --x X --y Y,
                                        drag --x X --y Y --to-x X --to-y Y,
                                        scroll --x X --y Y --dy N,
                                        type --text T [--window TITLE],
                                        press --key ctrl+s [--window TITLE]
                                        (X and Y are pixels of the last
                                        screenshot; it refuses when another
                                        window has come in the way since)
  iaw message --pane ID --text T        a message for the agent in another pane,
                                        handed over when its turn ends or with
                                        its next prompt; never typed into it
  iaw suggest --title T --task TEXT     offer work for a session of its own: a
                                        card in the app, started only by you
  iaw secret --name N --reason WHY      ask for a key or password in a box of the
                                        app, out of the chat; prints the path of
                                        a private file holding it, kept a day.
                                        Exits 2 when nobody has answered yet:
                                        run it again to go on waiting; 3 when
                                        you declined
  iaw inbox [--hook stop|prompt]        an agent hook: print the messages
                                        waiting for this pane
  iaw permission                        Claude Code's PermissionRequest hook:
                                        asks in the app, prints the decision
  iaw agent-context                     print what an agent should know about
                                        this pane (the SessionStart hook runs it)
  iaw ask --question Q --choices C      ask, and wait here for the answer
  iaw answer-agent [--pane ID] --choice C   answer a blocked pane
  iaw agent-state [--pane ID]           print declared state as JSON
  iaw ping                              check the app is listening

  --quiet on any verb turns "there was nothing to talk to" into silence and a
  zero exit. The installed agent hooks use it: they fire whether or not this app
  is running, and an optional notification that could not be delivered is not a
  failure worth putting in front of you.

looking around
  iaw tree                              every workspace, tab and pane, as JSON
  iaw list-panes [--pane ID]            the same panes, flat — no --pane for all
  iaw read-screen [--lines N]           what a pane has printed lately, as text
  iaw send --text "npm test"            type into a pane (add --enter to run it)
  iaw send-key <key> [--ctrl] [--alt]   send one key, e.g. send-key c --ctrl
  iaw events [--after N] [--follow]     what has happened, as JSON

showing something
  iaw open <path>                       show a file in a pane beside this one
                                        (an .html file as a working page)
  iaw open --edit <path>                open it in the editor instead
  iaw open --url <address>              a browser pane on that page
  iaw open --pane KIND                  one of the app's own panes — git,
                                        search, images, running, tokens,
                                        prompts, runbook, focus, today, canvas,
                                        space

  For an agent this is the difference between telling you where it put a chart
  and showing it to you. Nothing is closed and nothing is replaced: it opens
  beside what you are looking at, and you close it like any other pane.

long-running jobs
  iaw job start  --id ID --title T [--total N] [--ttl SECONDS]
  iaw job update --id ID (--done N | --pct P) [--detail TEXT]
  iaw job done   --id ID [--detail TEXT]
  iaw job fail   --id ID [--reason TEXT]

  A strip along the bottom of this pane shows each job: a bar, a percentage
  and, once it has seen two updates a few seconds apart, about how long is
  left — worked out from how fast the job's own reports say it is going, and
  marked "~" because that is all it is. --done counts toward --total; --pct is
  for work that only knows a percentage. Update as often as you like; the
  strip redraws a few times a second at most.

  A job that goes quiet for longer than --ttl (default 30) says so rather than
  showing a bar that looks maintained. Done stays for ten seconds, a failure
  until the next job starts here or two minutes pass. Use --quiet in scripts:
  the job runs whether or not this app is there to watch it.

  The sidebar sums up each workspace's jobs as a thin bar under its name;
  hover the row for the list.

  A program that reports progress the way Windows Terminal reads it
  (printf '\\e]9;4;1;42\\a' — OSC 9;4) gets the same strip without calling
  iaw: one job per pane, named for the command, gone when the command ends.

the session host

  iaw host                              is it running, and what is it holding
  iaw host stop                         stop it — ends every shell it holds

  Shells outlive the app because a small background process owns them. It is
  this app's own executable re-run as Node, so it shows up under the same name
  and holds that file open — which is what would stop an installer replacing
  it, and is why the installer runs "iaw host stop" itself before it writes
  anything. It also exits by itself once it holds nothing. Stopping it by hand
  is for the times you want it gone now.

reaching another machine's instance
  iaw bridge [--port N]                 relay this app's control channel onto
                                        127.0.0.1:N, so the whole CLI works
                                        against it through an ssh -L tunnel
  iaw token                             print the token a remote caller needs

  The relay binds to loopback only and adds no authority of its own: every
  request still carries the token, and the app still refuses without it. What
  it does change is who can try — anything able to reach that port can attempt
  calls, and "send" will type into a shell for whoever holds the token. Forward
  it over ssh rather than exposing the port, and treat the token as the password
  it is.

events options
  --after N             only events after this seq (from a previous reply)
  --boot ID             the boot the cursor came from, so a restart is detected
  --categories a,b      pane, agent, alert, activity, host
  --lines N             most events to return (default 500)
  --follow [SECONDS]    wait for one rather than returning an empty page
  --cursor-file PATH    read --after/--boot from here, and write them back

  A reader that keeps its place gets reconnection for free: point
  --cursor-file at a file and loop. "gap": true in the reply means the ring had
  already discarded what you asked for and events were missed — which is worth
  knowing, and is why it is reported rather than papered over.

ask options
  --question "text"     what the human is being asked
  --choices '<json>'    the answers, same shape as report-agent's
  --choices @<file>     the same, read from a file
  --timeout SECONDS     give up after this long (default 120, max 3600)
  --json                print {"choice","label","outcome"} instead of the bare id

  ask blocks until somebody picks an answer, then prints the chosen id and
  exits 0. Nobody answering — a timeout, or the pane closing — prints nothing
  and exits 2, so a caller can tell a decision from a shrug. The answer comes
  back down this connection rather than being typed into the terminal, so it
  does not matter what the pane is showing or whether it is even on screen.

report-agent options
  --blocked "reason"    parked on a human until answered
  --choices '<json>'    answers to offer: [{"id","label","key"|"text","isDefault"}]
  --choices @<file>     the same, read from a file — use this from a hook, where
                        cmd.exe eats the quotes out of inline JSON
  --unblocked           the human answered
  --run-start           a turn began   (refcount: nested subagents nest)
  --run-end             a turn ended
  --run-depth N         set the refcount outright
  --seq N               drop replayed reports older than this
  --progress N          how far through this turn you are, 0-100
  --failed              this turn went wrong  (--ok clears it)
  --model M  --context-pct N  --tokens T  --ttl MS

  Progress and the other metadata go stale on the TTL: a number nobody has
  refreshed in a minute stops being drawn, because a bar frozen at 60% looks
  more maintained than no bar at all. --failed does not expire; the next
  --run-start clears it.

The pane is taken from IAW_PANE_ID, or found by walking up the process tree
when something dropped the environment. --pane overrides both.
`

const VERBS: Method[] = [
  'ping',
  'notify',
  'report-agent',
  'ask',
  'answer-agent',
  'agent-state',
  'session',
  'tree',
  'list-panes',
  'send',
  'send-key',
  'read-screen',
  'events',
  'open',
  'job',
  'status',
  'message',
  'inbox',
  'browser',
  'screen',
  'suggest',
  'secret',
]

/** What `iaw agent-context` tells an agent about this terminal. Keep it short: it rides in every session. */
export const AGENT_CONTEXT = `This terminal is an ia_workspaces pane. It draws progress bars (bar, percentage, time left) under the pane and under the workspace name.
For anything that takes more than about 30 seconds (renders, encodes, downloads, installs, builds, test suites, batch scripts), report it:
  iaw job start  --id ID --title "what it is" [--total N] --quiet
  iaw job update --id ID (--done N | --pct P) [--detail "step 120"] --quiet   # about once a second
  iaw job done   --id ID --quiet      (or: iaw job fail --id ID --reason "why" --quiet)
Use a unique id per job, pass --total when the count is known, and always end with done or fail (a silent job goes stale after 30 s). Background shells inherit the pane. For a command that prints its own progress, parse it in a loop and call iaw job update. Programs that emit OSC 9;4 progress are drawn automatically. Show progress in the bars, not as chat messages.
Other panes: iaw list-panes shows them; iaw message --pane ID --text "..." leaves a note for the agent in another pane; iaw read-screen --pane ID [--lines N] reads what one has printed; iaw send --pane ID --text "npm test" --enter types into one (a shell; for an agent use message). The user approves each. iaw events --follow 60 waits for something to happen in any pane (a notification, an agent stopping, a pane going quiet or closing) and prints it as JSON; pass --cursor-file F to carry on from there next time.
Made something worth looking at (an image, chart, page, document)? Show it beside the chat instead of only naming the file: iaw open PATH (an .html file shows as a working page, no server needed), or iaw open --url ADDRESS for a web page. iaw open --pane git|search|images|running|tokens|prompts opens one of the app's own panes.
Need a decision before you can go on, and have no question tool of your own: iaw ask --question "..." --choices '[{"id":"a","label":"First"},{"id":"b","label":"Second"}]' [--timeout SECONDS] shows buttons and prints the id picked (exit 2: nobody answered). In PowerShell put the JSON in a file and pass --choices @FILE.
A short standing fact the user should see at a glance (tests failing, server on :3000): iaw status set --name N --text T [--tone ok|warn|error|info] puts it on the workspace's row; iaw status clear --name N when it is no longer true.
Work you notice that is worth doing but is not what you were asked: neither do it nor only mention it; suggest it. iaw suggest --title "Fix the flaky login test" --task "everything a new session needs: what is wrong, where (file paths), what done looks like". The user gets a card and can start it in a session of its own. At most a few, only real ones, and say in your answer that you suggested them.
When you need a password, API key or token from the user, never ask for it in the chat: iaw secret --name OPENAI_API_KEY --reason "to call the API in tests" opens a private box and prints the path of a file holding it (give the command 2 minutes; exit 2 means not answered yet, run it again; 3 means declined). Use it as $(cat that-file), and never print it.
A browser pane in this workspace can be driven (the user approves it): iaw browser open --url U | snapshot | click --ref N | fill --ref N --text T | type --text T | press --key K | hover/drag/scroll | upload --ref N --file F... | wait --text T | dialog --accept | downloads | tabs, tab --select N | --popup | text | console --errors | network | eval --js CODE | find --text T | viewport --device phone|tablet|laptop|desktop | record --start/--stop | screenshot [--ref N] [--width W --height H]. The pane does not need to be on screen.
Other programs on this computer can be used by screen, mouse and keyboard, on Windows (the user approves it; prefer a command line or the browser pane when one will do): iaw screen windows | screenshot --window TITLE, then read the picture | click --x X --y Y (pixels of that screenshot) | type --text T | press --key ctrl+s | scroll, drag, focus. Take a new screenshot after each step to see what happened.
iaw --help has the rest.
`

/** How long `iaw secret` waits at a time: under the two minutes an agent's command usually gets. */
export const SECRET_WAIT_MS = 100_000

/** How long `ask` waits by default, and the most it will ever wait. */
const ASK_TIMEOUT_DEFAULT_S = 120
const ASK_TIMEOUT_MAX_S = 3600

/**
 * Verbs this process handles itself rather than forwarding.
 *
 * Kept apart from `VERBS` because those are typed as control-server methods and
 * these are not: nothing on the far end knows the words `bridge` or `token`.
 */
const LOCAL_VERBS = ['bridge', 'token', 'host', 'agent-context', 'permission'] as const

/** Verbs that act on another pane only with your say-so. Mirrors `CROSS_PANE`. */
const CROSS_PANE_VERBS: ReadonlySet<string> = new Set(['read-screen', 'send', 'send-key', 'answer-agent', 'message', 'browser'])
type LocalVerb = (typeof LOCAL_VERBS)[number]

export function isCliVerb(arg: string | undefined): boolean {
  return (
    Boolean(arg) &&
    (VERBS.includes(arg as Method) || LOCAL_VERBS.includes(arg as LocalVerb))
  )
}

export async function runCli(argv: string[], userDataPath: string): Promise<number> {
  const verb = argv[0] as Method
  if (!isCliVerb(verb)) {
    process.stdout.write(USAGE)
    return verb ? 1 : 0
  }

  const args = parseArgs(argv.slice(1))
  // `open --pane git`, with nothing else to open, names a kind of pane, where
  // for every other verb `--pane` is the id of one.
  if (argv[0] === 'open' && args.pane && !args._ && !args.edit && !args.url && !args['pane-kind']) {
    args['pane-kind'] = args.pane
    delete args.pane
  }
  // Claude Code hands a hook its context as JSON on stdin, which is where the
  // session id lives. --id stays available so the verb is testable by hand.
  if (verb === 'session' && !args.id) {
    const hook = await readHookJson()
    args.id = hookString(hook, 'session_id') ?? undefined
    // The payload also says where the conversation is written. Read together
    // with the id, because stdin can only be drained once — and worth reading
    // at all because an id whose transcript does not exist is not resumable.
    args.transcript = args.transcript ?? hookString(hook, 'transcript_path') ?? undefined
    // Which hook is speaking. `SessionStart` fires before the conversation
    // exists; a prompt being submitted means it now does. The far end tells
    // them apart — see `recordAgentSession`.
    args.event = args.event ?? hookString(hook, 'hook_event_name') ?? undefined
    // For the copy of the project's files made before a prompt. The folder the
    // agent was started in, not the one it has since moved to.
    args.cwd = process.env.CLAUDE_PROJECT_DIR || hookString(hook, 'cwd') || undefined
    args.prompt = hookString(hook, 'prompt')?.slice(0, 1000) ?? undefined
  }
  // The agent's own words, from the hook payload, in place of the fixed body —
  // which stays as the fallback for a payload that has none. See `hookText`.
  if (verb === 'notify' && args['from-hook']) {
    const hook = await readHookJson()
    const text = hookText(hook)
    if (text) args.body = text
    if (hookString(hook, 'hook_event_name') === 'StopFailure') args['api-error'] = hookString(hook, 'error') ?? undefined
  }
  // Before identity: this one talks to the broker rather than the app, and its
  // whole purpose is to work when the app is not running.
  if ((verb as string) === 'host') return runHost(args)

  let identity = resolveIdentity(args, userDataPath)
  if (!identity) {
    // `--quiet` is what the installed agent hooks use. A hook fires on every
    // Stop, from whatever shell the agent was started in, and this app may not
    // be running at all — reporting that as a failure puts a wall of hook
    // errors in the agent's own output for something entirely optional. A
    // notification nobody can receive is not an error; it is nothing happening.
    if (args.quiet) return 0
    process.stderr.write('iaw: not running inside an ia_workspaces terminal\n')
    return 1
  }

  // Handled here, because the far end has never heard of them.
  if ((verb as string) === 'token') {
    process.stdout.write(identity.token + '\n')
    return 0
  }
  if ((verb as string) === 'bridge') return runBridge(identity, args)
  if ((verb as string) === 'permission') return runPermission(identity)
  // Printed by the `SessionStart` hook, whose stdout Claude Code adds to the
  // agent's context: this is how an agent learns the pane can draw job bars.
  // Only reached inside one of our panes — outside, identity fails above and
  // `--quiet` makes that silent, so an ordinary terminal's agent hears nothing.
  if ((verb as string) === 'agent-context') {
    process.stdout.write(AGENT_CONTEXT)
    return 0
  }

  // `iaw browser` with no --pane means the browser pane in this workspace.
  if (verb === 'browser' && !args.pane) {
    const found = await browserPaneNear(identity)
    if ('error' in found) {
      process.stderr.write(`iaw: ${found.error}\n`)
      return 1
    }
    args.pane = found.paneId
    identity = { ...identity, paneId: found.paneId }
  }

  const request = buildRequest(verb, args, identity)
  if ('error' in request) {
    process.stderr.write(`iaw: ${request.error}\n`)
    return 1
  }

  // `ask` parks on the far end until a human answers, so it must not be held
  // to the ordinary reply deadline — its whole job is to wait.
  // Two verbs park on the far end rather than answering at once, and neither
  // may be held to the ordinary reply deadline — waiting is their whole job.
  // `ask` waits for a human; `events --follow` waits for something to happen.
  const followMs = request.value.follow
  // A third: acting on a pane other than this one waits for you to allow it in
  // the app (see `CROSS_PANE` in `controlServer.ts`). The app gives up and
  // refuses after two minutes, so this waits a little longer than that. Which
  // pane "this one" is comes from the token, which names it.
  const ownPane = identity.token.slice(0, Math.max(0, identity.token.lastIndexOf('.')))
  const crossPane =
    CROSS_PANE_VERBS.has(verb) && !!request.value.paneId && request.value.paneId !== ownPane
  const deadline =
    verb === 'ask'
      ? askTimeoutMs(args) + 10_000
      : followMs
        ? followMs + 10_000
        : verb === 'secret'
          ? SECRET_WAIT_MS + 10_000
        : verb === 'screen'
          ? // The question, then a wait for the person's hands to be still.
            240_000
          : crossPane
            ? 130_000
            : undefined
  // Said only once it is clearly waiting, so an answer already given — "always
  // allow" — prints nothing extra on every later call.
  const notice = crossPane || verb === 'screen'
    ? setTimeout(() => process.stderr.write(`iaw: waiting for you to allow this in ia_workspaces${verb === 'screen' ? ', or to leave the mouse and keyboard alone' : ''}\u2026\n`), verb === 'screen' ? 8000 : 1000)
    : null
  const res = await send(identity, request.value, deadline)
  if (notice) clearTimeout(notice)
  if (!res.ok) {
    // Same bargain as above: a pane that has since closed, or an app that has
    // since quit, is not something an agent hook should shout about.
    if (args.quiet) return 0
    process.stderr.write(`iaw: ${res.error ?? 'failed'}\n`)
    return 1
  }

  // `notify --block`: the pane is also waiting on you, for the same reason the
  // notification gives. One command rather than a `report-agent` after it,
  // because only one of them can read the hook's stdin, and the blocked bar
  // wants the agent's words as much as the toast does.
  if (verb === 'notify' && args.block) {
    const blocked = await send(identity, {
      method: 'report-agent',
      token: identity.token,
      paneId: identity.paneId,
      blocked: args.body ?? '',
    })
    if (!blocked.ok && !args.quiet) {
      process.stderr.write(`iaw: ${blocked.error ?? 'failed'}\n`)
      return 1
    }
  }

  if (verb === 'browser') {
    printBrowser(args._ ?? '', res.data)
    return 0
  }
  if (verb === 'secret') {
    const answer = res.data as { path?: string; declined?: boolean } | undefined
    if (answer?.path) {
      process.stdout.write(answer.path + '\n')
      return 0
    }
    process.stderr.write(answer?.declined ? 'iaw: the user declined\n' : 'iaw: not answered yet; the box is still up. Run the same command again to go on waiting.\n')
    return answer?.declined ? 3 : 2
  }
  if (verb === 'screen') {
    printScreen(args._ ?? '', res.data)
    return 0
  }
  if (verb === 'inbox') {
    // A hook's stdout, read by the agent: the messages in the shape that hook
    // takes, or nothing at all when there are none.
    const messages = ((res.data as { messages?: AgentMessage[] } | undefined)?.messages ?? []) as AgentMessage[]
    const out = hookOutput(messages, args.hook === 'prompt' ? 'prompt' : 'stop')
    if (out) process.stdout.write(out + '\n')
    return 0
  }
  if (verb === 'message') {
    const waiting = (res.data as { waiting?: number } | undefined)?.waiting
    const more = waiting && waiting > 1 ? ` (${waiting} waiting)` : ''
    if (!args.quiet) process.stdout.write(`queued for that pane's agent${more}; it gets it when its turn ends or with the next prompt\n`)
    return 0
  }
  if (verb === 'agent-state' || verb === 'tree' || verb === 'list-panes') {
    process.stdout.write(JSON.stringify(res.data ?? [], null, 2) + '\n')
  } else if (verb === 'events') {
    const page = res.data as
      | { boot?: string; cursor?: number; gap?: boolean; events?: unknown[] }
      | undefined
    // The cursor is written back before printing, so a reader whose pipe closes
    // mid-write — `iaw events | head` — still records where it got to rather
    // than replaying the same page on its next run.
    writeCursorFile(args['cursor-file'], page?.boot, page?.cursor)
    process.stdout.write(JSON.stringify(page ?? { events: [] }, null, 2) + '\n')
  } else if (verb === 'read-screen') {
    const text = (res.data as { text?: string } | undefined)?.text ?? ''
    // No trailing newline of our own when the capture already ends in one.
    process.stdout.write(text.endsWith('\n') || !text ? text : text + '\n')
  } else if (verb === 'answer-agent') {
    const label = (res.data as { label?: string } | undefined)?.label
    process.stdout.write(`answered${label ? `: ${label}` : ''}\n`)
  } else if (verb === 'ask') {
    const result = res.data as
      | { choice?: string; label?: string; outcome?: string }
      | undefined
    if (!result?.choice) {
      // Nothing on stdout: a caller reading this to decide something must not
      // be handed an empty string that looks like an answer.
      process.stderr.write('iaw: nobody answered\n')
      return 2
    }
    process.stdout.write(
      (args.json ? JSON.stringify(result) : result.choice) + '\n'
    )
  }
  return 0
}

/**
 * Where a follower left off, so reconnection is a flag rather than a client.
 *
 * The boot id travels with the cursor because a cursor alone is meaningless
 * against a different process — a reader holding seq 900 across a restart would
 * otherwise be told "nothing new" by a log that has only reached 12.
 */
function readCursorFile(file: string | undefined): { cursor: number; boot?: string } | null {
  if (!file) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { cursor?: number; boot?: string }
    return typeof parsed.cursor === 'number' ? { cursor: parsed.cursor, boot: parsed.boot } : null
  } catch {
    // Absent or unreadable means "start from the beginning", which is the right
    // answer for a first run and a harmless one for a corrupt file.
    return null
  }
}

function writeCursorFile(file: string | undefined, boot: string | undefined, cursor: number | undefined): void {
  if (!file || typeof cursor !== 'number') return
  try {
    writeFileSync(file, JSON.stringify({ boot, cursor }) + '\n', 'utf8')
  } catch {
    // A cursor we cannot persist costs a replay, not a run.
  }
}

/** The ask deadline in milliseconds, clamped to something sane. */
function askTimeoutMs(args: Args): number {
  const raw = Number(args.timeout)
  const seconds =
    Number.isFinite(raw) && raw > 0 ? Math.min(raw, ASK_TIMEOUT_MAX_S) : ASK_TIMEOUT_DEFAULT_S
  return Math.round(seconds * 1000)
}

// ------------------------------------------------------------------ identity

/**
 * Environment first, because it is exact and free.
 *
 * The tree walk is the fallback for the case the environment cannot cover:
 * Claude Code does not pass its own environment to MCP servers it spawns, and a
 * detached child or a task runner can lose it too. Those processes are still
 * *descendants* of the pane's shell, which is what the pid map records.
 */
/**
 * Reports on the session broker, and stops it.
 *
 * Talks to the broker directly rather than through the app: it is a separate
 * process with its own socket and its own token, and the whole point of it is
 * that it is there when the app is not.
 *
 * `stop` exists because of a problem the broker creates. It is this app's own
 * executable re-run as Node, so it appears in Task Manager under the same name
 * as the app and — the part that actually bites — it holds that executable open,
 * which stops an installer replacing it. Quitting the app is no longer enough
 * to release it, and "kill the thing that looks like your app" is not an
 * instruction anybody should have to work out for themselves.
 *
 * Stopping ends every shell it holds. There is no gentler version: the shells
 * are its children and they go with it. So it says how many first.
 */
async function runHost(args: Args): Promise<number> {
  const { address, tokenPath } = hostPaths()

  let token: string
  try {
    token = readFileSync(tokenPath, 'utf8').trim()
  } catch {
    process.stdout.write('no session host is running\n')
    return 0
  }

  const socket = await new Promise<net.Socket | null>((resolve) => {
    const s = connect(address)
    s.once('connect', () => resolve(s))
    s.once('error', () => {
      s.destroy()
      resolve(null)
    })
  })
  if (!socket) {
    // A token file with nothing behind it is what a crash leaves. Saying so
    // beats reporting a connection error nobody can act on.
    process.stdout.write('no session host is running\n')
    return 0
  }

  const replies = new Map<number, (m: HostMessage) => void>()
  let ref = 0
  const reader = new FrameReader((kind, payload) => {
    if (kind !== FRAME_JSON) return
    const message = decodeJson(payload) as HostMessage | null
    if (!message) return
    const settle = replies.get((message as { ref?: number }).ref ?? -1)
    if (settle) settle(message)
  }, () => socket.destroy())
  socket.on('data', (chunk) => reader.push(chunk))

  const ask = (message: Record<string, unknown>): Promise<HostMessage> =>
    new Promise((resolve) => {
      const id = ++ref
      replies.set(id, resolve)
      socket.write(encodeJson({ ...message, ref: id } as never))
      // A broker that stops mid-request is the expected outcome of `stop`, not
      // a fault: it answers and then closes, and the close can win the race.
      socket.once('close', () => resolve({ t: 'ok', ref: id }))
    })

  const hello = await ask({ t: 'hello', token, protocol: PROTOCOL_VERSION })
  if (hello.t !== 'hello') {
    process.stderr.write(`iaw: ${hello.t === 'error' ? hello.message : 'unexpected greeting'}\n`)
    socket.destroy()
    return 1
  }
  const pid = hello.pid

  const listed = await ask({ t: 'list' })
  const sessions = (listed.t === 'ok' ? (listed.data as SessionSummary[]) : []) ?? []
  const alive = sessions.filter((s) => s.alive)

  if ((args._ ?? 'status') !== 'stop') {
    process.stdout.write(
      `session host running — pid ${pid}, ${alive.length} shell${alive.length === 1 ? '' : 's'}\n` +
        `  ${address}\n` +
        (alive.length
          ? alive.map((s) => `  ${s.id}  pid ${s.pid || '—'}\n`).join('')
          : '  nothing held; it will exit on its own\n')
    )
    socket.destroy()
    return 0
  }

  await ask({ t: 'shutdown' })
  socket.destroy()
  process.stdout.write(
    alive.length
      ? `session host stopped — ended ${alive.length} shell${alive.length === 1 ? '' : 's'}\n`
      : 'session host stopped\n'
  )
  return 0
}

/**
 * How long a permission question waits in the app. Claude's dialog is on
 * screen the whole time, so a long wait costs nothing; the hook's own timeout
 * in `claudeConfig.ts` is set a little above this.
 */
export const PERMISSION_WAIT_MS = 590_000

/**
 * `iaw permission` — Claude Code's `PermissionRequest` hook. See
 * `permissionHook.ts`.
 *
 * Prints the decision as JSON when one is picked in the app, and nothing
 * otherwise: no answer, a key typed in the terminal (the dialog was answered
 * there), or a question this does not handle. Always exits 0 — this hook must
 * never be the reason a tool call fails.
 */
async function runPermission(identity: PaneIdentity): Promise<number> {
  const hook = await readHookJson()
  const ask = permissionAsk(hook)
  if (!ask) return 0
  const res = await send(
    identity,
    {
      method: 'ask',
      token: identity.token,
      paneId: identity.paneId,
      question: ask.question,
      choices: ask.choices,
      timeout: PERMISSION_WAIT_MS,
      releaseOnInput: true,
    },
    PERMISSION_WAIT_MS + 10_000
  )
  const choice = (res.data as { choice?: string } | undefined)?.choice
  const decision = res.ok && choice ? permissionDecision(hook, choice) : null
  if (decision) process.stdout.write(decision + '\n')
  return 0
}

/** Where the relay listens when `--port` is not given. */
const BRIDGE_PORT = 7717

/**
 * Relays the app's control channel onto loopback TCP.
 *
 * The control channel is a named pipe on Windows and a unix socket on POSIX,
 * and neither travels down an `ssh -L` tunnel — that forwards TCP. So this is a
 * pipe-to-socket splice and nothing more: bytes in, bytes out, in both
 * directions, one upstream connection per inbound one.
 *
 * It deliberately adds no authority. Every request still carries the token and
 * the app still refuses without it, so the relay cannot do anything a local
 * caller could not. What it changes is *who can try*, which is why it binds to
 * 127.0.0.1 and says so: the intended use is `ssh -L 7717:127.0.0.1:7717`,
 * where the tunnel is the authentication and the port is never on a network.
 *
 * Runs until interrupted. There is nothing to poll and nothing to clean up —
 * closing the terminal takes it with it.
 */
function runBridge(identity: PaneIdentity, args: Args): Promise<number> {
  const port = Number(args.port) || BRIDGE_PORT
  return new Promise((resolve) => {
    const server = net.createServer((inbound) => {
      inbound.setNoDelay(true)
      const upstream = connect(identity.pipe)
      upstream.setNoDelay(true)
      // Either half failing takes the pair down: a half-open splice would leave
      // a caller waiting for a reply that can never arrive.
      const drop = () => {
        inbound.destroy()
        upstream.destroy()
      }
      inbound.on('error', drop)
      upstream.on('error', drop)
      inbound.pipe(upstream)
      upstream.pipe(inbound)
    })

    server.on('error', (err: NodeJS.ErrnoException) => {
      const why =
        err.code === 'EADDRINUSE'
          ? `port ${port} is already in use — pass --port to pick another`
          : err.message
      process.stderr.write(`iaw: ${why}\n`)
      resolve(1)
    })

    server.listen(port, '127.0.0.1', () => {
      process.stderr.write(
        `iaw: relaying ${identity.pipe} on 127.0.0.1:${port}\n` +
          `     forward it with:  ssh -L ${port}:127.0.0.1:${port} <host>\n` +
          `     then on the far side:  IAW_PIPE=tcp:127.0.0.1:${port} IAW_TOKEN=$(iaw token) iaw tree\n` +
          `     loopback only, token still required. Ctrl+C to stop.\n`
      )
    })

    const stop = () => {
      server.close()
      resolve(0)
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })
}

function resolveIdentity(args: Args, userDataPath: string): PaneIdentity | null {
  const pipe = args.pipe ?? process.env.IAW_PIPE
  const token = process.env.IAW_TOKEN
  const paneId = args.pane ?? process.env.IAW_PANE_ID

  if (paneId && pipe && token) {
    return { paneId, workspaceId: process.env.IAW_WORKSPACE_ID ?? '', pipe, token }
  }

  const found = resolveByAncestry(path.join(userDataPath, 'pid-map'))
  if (!found) return null
  // An explicit --pane still wins: answering another pane is the whole point of
  // answer-agent, and only the transport needs to come from our own ancestry.
  return args.pane ? { ...found, paneId: args.pane } : found
}

// ------------------------------------------------------------------- request

type Built = { value: ControlRequest & { token: string } } | { error: string }

function buildRequest(method: Method, args: Args, identity: PaneIdentity): Built {
  const base = { method, token: identity.token, paneId: identity.paneId }

  switch (method) {
    case 'ping':
      return { value: base }

    case 'notify':
      return {
        value: { ...base, title: args.title ?? 'Terminal', body: args.body ?? '', apiError: args['api-error'] },
      }

    case 'session':
      if (!args.id) return { error: 'no session id (pass --id, or pipe the hook JSON in)' }
      return {
        value: {
          ...base,
          sessionId: args.id,
          transcriptPath: args.transcript,
          hookEvent: args.event,
          cwd: args.cwd,
          prompt: args.prompt,
          tool: args.tool === 'codex' ? 'codex' : undefined,
        },
      }

    case 'ask': {
      if (!args.choices) return { error: 'ask needs --choices' }
      const parsed = parseChoices(args.choices)
      if ('error' in parsed) return parsed
      return {
        value: {
          ...base,
          question: args.question ?? '',
          choices: parsed.value,
          timeout: askTimeoutMs(args),
        },
      }
    }

    case 'answer-agent':
      return { value: { ...base, choice: args.choice } }

    case 'agent-state':
      // No --pane means every pane, which is how you find the stuck one.
      return { value: { ...base, paneId: args.pane } }

    case 'tree':
      return { value: { ...base, paneId: undefined } }

    case 'list-panes':
      // Same rule as agent-state: named pane or the lot.
      return { value: { ...base, paneId: args.pane } }

    case 'read-screen':
      return { value: { ...base, lines: Number(args.lines) || 100 } }

    case 'events': {
      const saved = readCursorFile(args['cursor-file'])
      const after = args.after !== undefined ? Number(args.after) : saved?.cursor
      // `--follow` with no cursor would return the entire ring and then claim
      // to be following from the end of it. Asking for the current position
      // first is one extra round trip and removes the surprise.
      const follow = 'follow' in args ? Math.max(1, Number(args.follow) || 30) * 1000 : undefined
      return {
        value: {
          ...base,
          after: Number.isFinite(after) ? after : undefined,
          boot: args.boot ?? saved?.boot,
          categories: args.categories,
          lines: args.lines ? Number(args.lines) : undefined,
          follow: after === undefined ? undefined : follow,
        },
      }
    }

    case 'send': {
      const text = args.text ?? args._
      if (text === undefined) return { error: 'send needs some text' }
      // Enter is opt-in. Putting a line on a prompt and running it are
      // different acts, and a caller that meant to run something can say so.
      return { value: { ...base, text: args.enter ? text + '\r' : text } }
    }

    case 'open': {
      // `--pane KIND` arrives here as this; see where the arguments are read.
      const kind = args['pane-kind']
      if (kind && kind !== 'true') return { value: { ...base, openPane: String(kind) } }

      // Each form carries its own target: `--edit <path>`, `--url <address>`,
      // or a bare path. A flag given with no value parses as the string 'true',
      // which is not a path anybody meant.
      const edit = args.edit && args.edit !== 'true' ? String(args.edit) : null
      const url = args.url && args.url !== 'true' ? String(args.url) : null
      const bare = args._ ? String(args._) : null
      const target = edit ?? url ?? bare
      if (!target) return { error: 'open needs a path, --url <address>, or --pane <kind>' }

      return { value: { ...base, target, edit: edit !== null, url: url !== null } }
    }

    case 'send-key': {
      const key = args.key ?? args._
      if (!key) return { error: 'send-key needs a key name' }
      return {
        value: {
          ...base,
          key,
          ctrl: Boolean(args.ctrl),
          shift: Boolean(args.shift),
          alt: Boolean(args.alt),
        },
      }
    }

    case 'job': {
      const job = buildJobReport(args)
      if ('error' in job) return job
      return { value: { ...base, job: job.value } }
    }

    case 'message': {
      // To another pane's agent, handed over by that agent's own hooks rather
      // than typed into its prompt. See `agentMessages.ts`.
      if (!args.pane || args.pane === 'true') return { error: 'message needs --pane (see iaw list-panes)' }
      const text = args.text && args.text !== 'true' ? args.text : args._
      if (!text) return { error: 'message needs --text' }
      return { value: { ...base, text } }
    }

    case 'suggest': {
      const text = args.task && args.task !== 'true' ? args.task : ''
      const title = args.title && args.title !== 'true' ? args.title : ''
      if (!title || !text) return { error: 'suggest needs --title and --task' }
      return { value: { ...base, title, text } }
    }

    case 'secret': {
      const ask = readSecretAsk(args.name, args.reason)
      return 'error' in ask ? ask : { value: { ...base, name: ask.name, body: ask.reason } }
    }

    case 'inbox':
      return { value: { ...base, hook: args.hook === 'prompt' ? 'prompt' : 'stop' } }

    case 'browser': {
      const action = args._ as BrowserCommand['action'] | undefined
      if (!action || !BROWSER_ACTIONS.has(action)) return { error: `browser needs an action: ${[...BROWSER_ACTIONS].join(', ')}` }
      const value = (name: string): string | undefined => (args[name] !== undefined && args[name] !== 'true' ? args[name] : undefined)
      const cmd: BrowserCommand = { action }
      if (value('url')) cmd.url = value('url')
      if (value('ref')) cmd.ref = value('ref')
      if (value('selector')) cmd.selector = value('selector')
      if (args.text !== undefined) cmd.text = args.text === 'true' ? '' : args.text
      if (value('key')) cmd.key = value('key')
      // Resolved here: the app's working folder is not this shell's.
      if (value('out')) cmd.out = path.resolve(value('out')!)
      if (args.errors) cmd.errors = true
      if (action === 'eval') {
        if (value('js')) cmd.js = value('js')
        else if (value('file')) {
          try {
            cmd.js = readFileSync(path.resolve(value('file')!), 'utf8')
          } catch (err) {
            return { error: `could not read ${value('file')}: ${err instanceof Error ? err.message : String(err)}` }
          }
        } else return { error: 'eval needs --js CODE or --file F.js' }
      }
      if (value('pattern')) cmd.pattern = value('pattern')
      if (args.failed) cmd.failed = true
      if (args.mobile) cmd.mobile = true
      if (value('device')) cmd.device = value('device')
      if (args.reset) cmd.reset = true
      if (action === 'record') {
        if (args.start) cmd.recordOp = 'start'
        else if (args.stop) cmd.recordOp = 'stop'
        else return { error: 'record needs --start or --stop' }
      }
      // Resolved here too, against this shell's folder.
      if (args.file && action !== 'eval') cmd.files = args.file.split('\n').filter(Boolean).map((f) => path.resolve(f))
      if (args.drop) cmd.drop = true
      if (value('to-ref')) cmd.toRef = value('to-ref')
      if (value('to-selector')) cmd.toSelector = value('to-selector')
      for (const name of ['dx', 'dy', 'ms', 'timeout', 'width', 'height', 'fps'] as const) {
        const v = value(name)
        if (v === undefined) continue
        const n = Number(v)
        if (!Number.isFinite(n)) return { error: `--${name} needs a number` }
        cmd[name] = n
      }
      if (args.double) cmd.double = true
      if (args.popup) cmd.popup = true
      if (args.gone) cmd.gone = true
      if (action === 'tab') {
        for (const op of ['new', 'select', 'close'] as const) {
          if (args[op] === undefined) continue
          cmd.tabOp = op
          if (op === 'new') {
            if (value('new')) cmd.url = value('new')
          } else {
            const n = Number(value(op))
            if (!Number.isInteger(n) || n < 1) return { error: `--${op} needs a tab number, from 1 (iaw browser tabs lists them)` }
            cmd.index = n
          }
          break
        }
      }
      if (args.keys) cmd.keys = true
      else if (args.paste) cmd.keys = false
      if (args.full) cmd.full = true
      if (args.accept) cmd.accept = true
      else if (args.dismiss) cmd.accept = false
      return { value: { ...base, browser: cmd } }
    }

    case 'screen': {
      const action = args._ as ScreenCommand['action'] | undefined
      if (!action || !SCREEN_ACTIONS.has(action)) return { error: `screen needs an action: ${[...SCREEN_ACTIONS].join(', ')}` }
      const value = (name: string): string | undefined => (args[name] !== undefined && args[name] !== 'true' ? args[name] : undefined)
      const cmd: ScreenCommand = { action }
      if (value('window')) cmd.window = value('window')
      if (value('out')) cmd.out = path.resolve(value('out')!)
      if (args.text !== undefined) cmd.text = args.text
      if (value('key')) cmd.key = value('key')
      if (args.double) cmd.double = true
      if (args.button !== undefined) {
        if (args.button !== 'left' && args.button !== 'right' && args.button !== 'middle') return { error: '--button is left, right or middle' }
        cmd.button = args.button
      }
      for (const [flag, field] of [['x', 'x'], ['y', 'y'], ['to-x', 'toX'], ['to-y', 'toY'], ['dx', 'dx'], ['dy', 'dy'], ['display', 'display']] as const) {
        if (args[flag] === undefined) continue
        const n = Number(args[flag])
        if (!Number.isFinite(n)) return { error: `--${flag} needs a number` }
        cmd[field] = n
      }
      return { value: { ...base, screen: cmd } }
    }

    case 'status': {
      const name = args.name && args.name !== 'true' ? args.name : undefined
      if (args._ === 'set') {
        if (!name) return { error: 'status set needs --name' }
        if (!args.text || args.text === 'true') return { error: 'status set needs --text' }
        return { value: { ...base, pill: { action: 'set', key: name, text: args.text, tone: args.tone } } }
      }
      if (args._ === 'clear') return { value: { ...base, pill: { action: 'clear', key: name } } }
      return { error: 'status needs an action: set or clear' }
    }

    case 'report-agent': {
      const report: ControlRequest & { token: string } = { ...base }
      if ('blocked' in args) report.blocked = args.blocked === 'true' ? '' : (args.blocked ?? '')
      if (args.choices) {
        const parsed = parseChoices(args.choices)
        if ('error' in parsed) return parsed
        report.choices = parsed.value
      }
      if (args.unblocked) report.unblocked = true
      if (args['run-start']) report.runStart = true
      if (args['run-end']) report.runEnd = true
      if (args['run-depth'] !== undefined) report.runDepth = Number(args['run-depth'])
      if (args.seq !== undefined) report.seq = Number(args.seq)
      if (args.model !== undefined) report.model = args.model
      if (args['context-pct'] !== undefined) report.contextPct = Number(args['context-pct'])
      if (args.tokens !== undefined) report.tokens = args.tokens
      if (args.progress !== undefined) {
        const pct = Number(args.progress)
        if (!Number.isFinite(pct)) return { error: '--progress needs a number from 0 to 100' }
        report.progress = pct
      }
      if (args.failed) report.failed = true
      if (args.ok) report.ok = true
      if (args.ttl !== undefined) report.ttl = Number(args.ttl)
      return { value: report }
    }
  }
}

const JOB_ACTIONS: ReadonlySet<string> = new Set(['start', 'update', 'done', 'fail'])

/**
 * `iaw job <action> ...` as the report the app applies.
 *
 * Checked here as well as there, so a mistyped flag is an error on the line
 * that made it rather than a strip that silently never moves. The app still
 * applies its own rules — this is the polite half, not the guard.
 *
 * `--ttl` is seconds on the command line, because that is what a person types,
 * and milliseconds on the wire, because that is what everything else there is.
 */
export function buildJobReport(args: Args): { value: JobReport } | { error: string } {
  const action = args._
  if (!action || !JOB_ACTIONS.has(action)) {
    return { error: 'job needs an action: start, update, done or fail' }
  }
  const id = args.id && args.id !== 'true' ? args.id : ''
  if (!id) return { error: `job ${action} needs --id` }
  const report: JobReport = { action: action as JobReport['action'], id }

  // A flag given with no value parses as 'true', which is not anybody's text.
  const text = (name: string): string | undefined =>
    args[name] !== undefined && args[name] !== 'true' ? args[name] : undefined
  const num = (name: string): number | undefined | null => {
    if (args[name] === undefined) return undefined
    const n = Number(args[name])
    return Number.isFinite(n) ? n : null
  }

  const total = num('total')
  if (total === null || (total !== undefined && total <= 0)) return { error: '--total needs a positive number' }
  const ttl = num('ttl')
  if (ttl === null || (ttl !== undefined && ttl <= 0)) return { error: '--ttl needs a number of seconds' }
  const done = num('done')
  if (done === null || (done !== undefined && done < 0)) return { error: '--done needs a number of at least 0' }
  const pct = num('pct')
  if (pct === null) return { error: '--pct needs a number from 0 to 100' }

  if (action === 'start') {
    report.title = text('title') ?? id
    if (total !== undefined) report.total = total
  }
  if (action === 'update') {
    if (done === undefined && pct === undefined) return { error: 'job update needs --done N or --pct P' }
    if (done !== undefined) report.done = done
    if (pct !== undefined) report.pct = pct
    if (total !== undefined) report.total = total
  }
  if (action === 'fail') report.reason = text('reason')
  const detail = text('detail')
  if (detail !== undefined) report.detail = detail
  if (ttl !== undefined) report.ttl = Math.round(ttl * 1000)
  return { value: report }
}

/**
 * Reads the choices argument, as JSON or as `@path` to a file holding it.
 *
 * The file form exists because the main consumer is a hook command string, and
 * a Windows command line is a hostile place for JSON: `cmd.exe` strips the
 * double quotes on the way through, so the literal form only survives if every
 * layer between the hook and here escapes it correctly. Pointing at a file
 * sidesteps the quoting entirely.
 */
function parseChoices(raw: string): { value: AgentChoice[] } | { error: string } {
  let text = raw
  if (raw.startsWith('@')) {
    try {
      text = readFileSync(raw.slice(1), 'utf8')
    } catch {
      return { error: `could not read ${raw.slice(1)}` }
    }
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!Array.isArray(parsed)) return { error: '--choices must be a JSON array' }
    return { value: parsed as AgentChoice[] }
  } catch {
    return {
      error: raw.startsWith('@')
        ? `${raw.slice(1)} does not contain valid JSON`
        : '--choices is not valid JSON (quotes are easily lost on a Windows command line — try --choices @<file>)',
    }
  }
}

// --------------------------------------------------------------- hook stdin

/**
 * Reads the JSON a hook is given on stdin.
 *
 * Bounded on both ends: a hook's payload is small, and a shell that leaves
 * stdin open would otherwise hang the hook — and with it the agent — forever.
 * Anything unreadable resolves to null, because a missing session id must
 * degrade to "no resume", never to a stuck Claude Code.
 *
 * The whole object rather than one field of it, because stdin drains once and
 * two fields are needed from the same read.
 */
function readHookJson(): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve(null)
      return
    }

    let text = ''
    let settled = false
    const done = (value: Record<string, unknown> | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.stdin.pause()
      resolve(value)
    }

    const timer = setTimeout(() => done(null), 2000)

    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      text += chunk
      if (text.length > 256 * 1024) done(null)
    })
    process.stdin.on('error', () => done(null))
    process.stdin.on('end', () => {
      try {
        const parsed = JSON.parse(text) as unknown
        done(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null)
      } catch {
        done(null)
      }
    })
  })
}

/** One string field of a hook payload, or null for anything else. */
function hookString(hook: Record<string, unknown> | null, field: string): string | null {
  const value = hook?.[field]
  return typeof value === 'string' && value ? value : null
}

// ----------------------------------------------------------------- transport

/**
 * `timeoutMs` is how long to wait for a reply. Every verb but `ask` answers at
 * once and takes the short default; `ask` is deliberately allowed to sit there,
 * because a human being slow is the expected case rather than a fault.
 */
const BROWSER_ACTIONS: ReadonlySet<string> = new Set([
  'open',
  'snapshot',
  'text',
  'click',
  'hover',
  'drag',
  'scroll',
  'fill',
  'type',
  'press',
  'upload',
  'wait',
  'dialog',
  'downloads',
  'close',
  'console',
  'screenshot',
  'back',
  'reload',
  'tabs',
  'tab',
  'eval',
  'network',
  'find',
  'viewport',
  'record',
])

const SCREEN_ACTIONS: ReadonlySet<string> = new Set(['windows', 'focus', 'screenshot', 'click', 'move', 'drag', 'scroll', 'type', 'press'])

function printScreen(action: string, data: unknown): void {
  const d = (data ?? {}) as Record<string, unknown>
  const w = (s: string) => process.stdout.write(s + '\n')
  if (action === 'windows') {
    const displays = (d.displays ?? []) as Array<{ w: number; h: number; primary: boolean }>
    displays.forEach((x, i) => w(`display ${i + 1}: ${x.w} x ${x.h}${x.primary ? ' (main)' : ''}`))
    for (const x of (d.windows ?? []) as Array<{ hwnd: string; title: string; app: string; minimized: boolean; front: boolean }>) {
      w(`${x.front ? '*' : ' '} ${x.hwnd}  ${x.title}  (${x.app}${x.minimized ? ', minimised' : ''})`)
    }
  } else if (action === 'screenshot') {
    w(`${d.file}\n(${d.width} x ${d.height}, ${d.of}; --x and --y are pixels of this picture)`)
  } else w(`ok, in "${d.window ?? ''}"`)
}

/** The browser pane to drive when none is named: the one in this pane's workspace. */
async function browserPaneNear(identity: PaneIdentity): Promise<{ paneId: string } | { error: string }> {
  const res = await send(identity, { method: 'list-panes', token: identity.token })
  if (!res.ok) return { error: res.error ?? 'could not list the panes' }
  const panes = (res.data ?? []) as PaneSummary[]
  const own = panes.find((p) => p.id === identity.paneId)
  const browsers = panes.filter((p) => p.kind === 'browser' && (!own || p.workspaceId === own.workspaceId))
  if (!browsers.length) return { error: 'no browser pane in this workspace (open one: iaw open --url https://…)' }
  return { paneId: (browsers.find((p) => p.active) ?? browsers[0]).id }
}

/** What `iaw browser` prints: readable for a person, and plain enough for an agent. */
function printBrowser(action: string, data: unknown): void {
  const d = (data ?? {}) as Record<string, unknown>
  const w = (s: string) => process.stdout.write(s.endsWith('\n') ? s : s + '\n')
  if (action === 'snapshot' || action === 'find') {
    if (action === 'find' && !((d.elements as string[] | undefined) ?? []).length) {
      w(`nothing on the page matches "${d.find ?? ''}" (iaw browser snapshot lists everything)`)
      return
    }
    w(`${d.title ?? ''}\n${d.url ?? ''}`)
    for (const line of (d.elements as string[] | undefined) ?? []) w(line)
  } else if (action === 'text') {
    w(`${d.title ?? ''}\n${d.url ?? ''}\n\n${d.text ?? ''}`)
  } else if (action === 'console') {
    const lines = (data as Array<{ level: string; text: string; source: string }> | undefined) ?? []
    if (!lines.length) w('(nothing on the console)')
    for (const l of lines) w(`${l.level}: ${l.text}  (${l.source})`)
  } else if (action === 'network') {
    const lines = Array.isArray(data) ? (data as Array<{ method: string; url: string; status: number; type: string; error?: string; cached?: boolean }>) : []
    if (!lines.length) w('(no requests seen)')
    for (const l of lines) w(`${l.status || 'FAIL'} ${l.method} ${l.url}  (${l.type}${l.cached ? ', cached' : ''}${l.error ? `, ${l.error}` : ''})`)
  } else if (action === 'eval') {
    w(String(d.value ?? ''))
    if (d.note) w(`(${d.note})`)
  } else if (action === 'viewport') {
    const v = (d.viewport ?? {}) as { width?: number; height?: number }
    w(`ok: the page is ${v.width} x ${v.height}`)
  } else if (action === 'record' && d.file) {
    w(`${d.file}  (${d.frames} frames, ${d.seconds} s)`)
  } else if (action === 'screenshot') {
    w(String(d.file ?? ''))
    if (d.note) w(`(${d.note})`)
  } else if (action === 'downloads') {
    const list = (data as Array<{ url: string; file: string; state: string; byAgent: boolean }> | undefined) ?? []
    if (!list.length) w('(no downloads)')
    for (const x of list) w(`${x.state}: ${x.file || '(you choose where, in the Save dialog)'}  <- ${x.url}`)
  } else if (action === 'tabs' || (action === 'tab' && d.tabs)) {
    for (const t of (d.tabs as Array<{ index: number; url: string; title: string; active: boolean }> | undefined) ?? []) {
      w(`${t.active ? '*' : ' '}${t.index}  ${t.title || '(no title)'}  ${t.url}`)
    }
    if (d.note) w(`(${d.note})`)
  } else if (d.dialog) {
    const dlg = d.dialog as { type: string; message: string }
    w(`the page opened a ${dlg.type} dialog: "${dlg.message}"\nanswer it: iaw browser dialog --accept (or --dismiss; --text T for a prompt)`)
  } else if (action === 'wait') {
    w(`ok after ${d.waited} ms`)
  } else if (action === 'scroll') {
    const s = (d.scroll ?? {}) as Record<string, number>
    w(s.y === undefined ? 'ok' : `ok: at ${s.y} of ${s.height} (window ${s.view} high)`)
  } else if (action === 'upload') {
    w(`ok: ${d.count} file${d.count === 1 ? '' : 's'} ${d.dropped ? 'dropped on the element' : 'set on the file field'}`)
  } else {
    w((d.url ? `ok ${d.url}` : 'ok') + (d.note ? ` (${d.note})` : ''))
  }
  if (d.tab) w(`the link opened a new tab: ${d.tab}`)
  if (d.popup) {
    w(`the page opened a popup window: ${d.popup}\nact on it with --popup (e.g. iaw browser snapshot --popup); iaw browser close --popup closes it`)
  }
}

function send(
  identity: PaneIdentity,
  request: object,
  timeoutMs = 5000
): Promise<ControlResponse> {
  return new Promise((resolve) => {
    const socket = connect(identity.pipe)
    const done = (res: ControlResponse) => {
      socket.destroy()
      resolve(res)
    }

    socket.setTimeout(timeoutMs, () => done({ ok: false, error: 'timed out' }))
    socket.on('error', (err) => done({ ok: false, error: err.message }))
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'))
    // A reply is one line, but a long one — a screen of 2000 lines, 500
    // events — arrives in several chunks, and a character can be split
    // between two. Bytes are kept until the newline and decoded once.
    const parts: Buffer[] = []
    socket.on('data', (chunk: Buffer) => {
      const end = chunk.indexOf(0x0a)
      if (end < 0) {
        parts.push(chunk)
        return
      }
      parts.push(chunk.subarray(0, end))
      try {
        done(JSON.parse(Buffer.concat(parts).toString('utf8')) as ControlResponse)
      } catch {
        done({ ok: false, error: 'bad response' })
      }
    })
  })
}

/** `tcp:host:port` is the fallback the server falls back to; the rest are pipes. */
function connect(address: string): net.Socket {
  const m = /^tcp:([^:]+):(\d+)$/.exec(address)
  return m ? net.createConnection({ host: m[1], port: Number(m[2]) }) : net.createConnection(address)
}

// ---------------------------------------------------------------------- args

type Args = Record<string, string | undefined>

/**
 * Flags, plus the first bare argument under `_`.
 *
 * The positional exists so the verbs that take one obvious value read the way
 * you would write them — `iaw send-key c --ctrl`, `iaw send "npm test"` — while
 * the explicit `--key` and `--text` stay available for anything generating the
 * command, where a value starting with a dash would otherwise be read as a flag.
 */
function parseArgs(argv: string[]): Args {
  const out: Args = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      if (out._ === undefined) out._ = arg
      continue
    }
    const eq = arg.indexOf('=')
    // `--file` can be given again and again, and takes every path after it
    // (`--file *.zip`), kept one per line: no path has a newline in it.
    if (arg === '--file' || arg.startsWith('--file=')) {
      const files = out.file ? out.file.split('\n') : []
      if (eq !== -1) files.push(arg.slice(eq + 1))
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) files.push(argv[++i])
      if (files.length) out.file = files.join('\n')
      continue
    }
    if (eq !== -1) out[arg.slice(2, eq)] = arg.slice(eq + 1)
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[arg.slice(2)] = argv[++i]
    else out[arg.slice(2)] = 'true'
  }
  return out
}

export type { PaneAgentState }
