import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { mergeHooks, stripHooks, type AgentHookSpec } from './agentHooks'

/**
 * Claude Code only rings the terminal bell when this is set; without it, it
 * sends a desktop notification on Ghostty/Kitty/iTerm2 only and stays silent
 * everywhere else. Verified against code.claude.com/docs/en/terminal-config.
 */
const NOTIF_KEY = 'preferredNotifChannel'
const NOTIF_VALUE = 'terminal_bell'

/**
 * Hooks that make Claude Code say *what* happened, given the absolute path to
 * our `iaw` shim.
 *
 * The terminal bell only ever means "attention"; these fire on the two events
 * worth interrupting for and carry a message, addressed at the exact pane
 * because `iaw` reads IAW_PANE_ID from the shell it inherits.
 *
 * `Notification` rather than `PermissionRequest`: it covers being asked to
 * approve a tool *and* being asked a question, which is the whole of "Claude
 * wants you". Both would fire for an approval, and two toasts for one event is
 * worse than one. Its idle reminder is matched out — see `NOTIFICATION_MATCHER`.
 * `PermissionRequest` is hooked as well, but not to notify: it is how the app
 * answers the approval itself — see `permissionHook.ts`.
 *
 * Event names verified against code.claude.com/docs/en/hooks.
 *
 * Absolute, and not the bare word, because a hook is run by whatever shell
 * Claude Code reaches for — Git Bash on Windows — from whatever directory it
 * happens to be in. `iaw` is only on the PATH of terminals *this app* spawned,
 * so a bare name works when Claude Code runs in one of our panes and fails with
 * `iaw: command not found` everywhere else. Since every Stop fires one, that
 * meant a wall of hook errors for anyone running Claude Code in an ordinary
 * terminal — or in one of ours after the app had been restarted underneath it.
 *
 * `--quiet` is the other half; see `cli.ts`. A notification that cannot be
 * delivered is not an error worth interrupting an agent for.
 */
export function hookEvents(iawPath: string): Record<string, string> {
  // Forward slashes: `sh` treats a backslash inside double quotes as an escape,
  // so a Windows path written the Windows way would not survive the trip.
  const iaw = `"${iawPath.replace(/\\/g, '/')}"`
  // `|| true` is the outermost guard, and it is not belt-and-braces: the shim
  // this names forwards to an executable that, in a portable build, lives in a
  // temp folder deleted when the app exits. `--quiet` can only silence failures
  // our own CLI is alive to report; this silences the ones where it never runs
  // at all. A best-effort notification must not be able to fail an agent's turn.
  const hush = ' 2>/dev/null || true'
  return {
    // Two jobs on one event, and the second is the one that was missing.
    //
    // The notification tells *you* the agent is waiting. The report tells the
    // *app*, which is a different audience and a different consequence: it is
    // what puts the pane into `blocked`, and `blocked` is what releases the
    // wake lock. Without it the app had no idea any agent was ever doing
    // anything — `runDepth` stayed 0, every pane read `idle`, and a feature
    // built on "an agent is working" could never fire. See `agentState.ts`.
    //
    // Only for a real question — see `NOTIFICATION_MATCHER`.
    //
    // One command, not `notify` then `report-agent --blocked`: the hook's
    // stdin can be read once, and both the toast and the blocked bar want what
    // it says — Claude's own "needs your permission to use Bash" rather than
    // a fixed line. See `hookText`.
    Notification: `${iaw} notify --quiet --from-hook --block --title "Claude Code" --body "is waiting for you"${hush}`,
    // A turn ended: the refcount comes back down, and anything that was parked
    // on a human is no longer parked, because the agent has stopped either way.
    //
    // Last: `iaw inbox` hands over any messages other panes left for this one
    // (see `agentMessages.ts`). With some, it prints the block that tells
    // Claude to carry on and read them; with none, nothing. It runs after the
    // run-end so that carrying on is reported as working again.
    Stop: `${iaw} notify --quiet --from-hook --title "Claude Code" --body "finished responding"${hush}; ${iaw} report-agent --run-end --unblocked${hush}; ${iaw} inbox --quiet --hook stop${hush}`,
    // Records the conversation id against the pane, so closing the app and
    // reopening it can resume this exact session rather than the newest one in
    // the folder. `iaw session` reads the id from the hook JSON on stdin.
    // …and tells the agent what this pane can do. `agent-context` prints to
    // stdout, which Claude Code adds to the agent's context on startup, resume,
    // clear and compact. Outside our panes it prints nothing.
    SessionStart: `${iaw} session --quiet${hush}; ${iaw} agent-context --quiet${hush}`,
    // The same, on the event that means the conversation is real.
    //
    // `SessionStart` is startup: it hands out an id for a conversation nobody
    // has had yet, and Claude Code writes no transcript for a session that is
    // never spoken to. Resuming one of those is the "No conversation found
    // with session ID" a restored pane used to greet you with. This fires when
    // a prompt is submitted, which is also how a pane that moved on to a
    // second conversation records the one it is actually having.
    //
    // Nothing is printed on success, which matters here and nowhere else: what
    // a `UserPromptSubmit` hook writes to stdout is added to the agent's
    // context.
    //
    // The run-start rides here rather than on `PreToolUse` because a turn is
    // what "working" means — an agent thinking for two minutes before it
    // touches a tool is working, and a wake lock that only held while a tool
    // ran would let the machine go down in the gaps. `--run-end` on `Stop`
    // brings it back down; the refcount nests, so a subagent finishing cannot
    // clear the outer run.
    //
    // `--run-depth 1` alongside, because a prompt from a human is the top of a
    // turn by definition: whatever was running before it has stopped, and the
    // count is one. Said absolutely rather than as an increment because `Stop`
    // does not fire for an interrupted turn, so `--run-start` alone left a
    // pane one deeper after every Ctrl+C — nine deep, in this project's own
    // window, reading `'working'` with nothing running at all. `--run-start`
    // stays for what else it means: a turn beginning clears the last one's
    // verdict and its progress bar. See `agentState.ts`.
    //
    // `--unblocked` rides along because submitting a prompt is the one thing we
    // can read as an answer without guessing. `Notification` fires for an idle
    // prompt as well as a permission request, so a pane could sit `blocked`
    // from the moment Claude went quiet, through you typing the next prompt,
    // and all the way to the `Stop` at the end of the turn it kicked off —
    // showing "waiting for you" over an agent that was visibly working.
    //
    // Focus deliberately does not clear the flag and should not: we cannot see
    // whether looking at a pane answered anything, and a pane that quietly
    // stopped asking is the failure this feature exists to prevent. A submitted
    // prompt is different in kind — the agent has been given something to do,
    // so whatever it was parked on is over. See `agentState.ts`.
    // A turn that died on an API error — usage limit, overload, a dropped
    // connection. Claude fires this *instead of* `Stop`, so without it such a
    // turn never came back down: the pane went on reading "working" over an
    // agent sitting at its prompt. It is the same ending as `Stop`, marked
    // failed, and the notification carries the API's own message (Claude puts
    // it in `last_assistant_message` here). `--run-depth 0` rather than
    // `--run-end`: whatever was nested in the turn died with it.
    StopFailure: `${iaw} notify --quiet --from-hook --title "Claude Code" --body "stopped on an API error"${hush}; ${iaw} report-agent --run-depth 0 --unblocked --failed${hush}`,
    // Claude's permission dialog, answerable from the app as well: the blocked
    // bar, the inbox and the phone get Allow and Deny. The dialog in the
    // terminal still works, and still wins if it is answered first. See
    // `permissionHook.ts`.
    PermissionRequest: `${iaw} permission --quiet${hush}`,
    // And any messages waiting, as context alongside what was typed.
    UserPromptSubmit: `${iaw} session --quiet${hush}; ${iaw} report-agent --run-start --run-depth 1 --unblocked${hush}; ${iaw} inbox --quiet --hook prompt${hush}`,
  }
}

/**
 * Which of Claude Code's notifications mean it is waiting on an answer.
 *
 * `Notification` also fires as `idle_prompt`, a minute after a finished turn
 * has sat unanswered. That is not a question: `Stop` has already said the turn
 * is over, and marking the pane blocked on it put a "waiting for you" bar over
 * every Claude pane left alone for a minute — and, since `blocked` releases the
 * wake lock, it mislabelled an idle pane besides.
 *
 * An exact-name list, not a regex — Claude Code matches names containing only
 * letters and underscores literally. Names verified against
 * code.claude.com/docs/en/hooks.
 */
export const NOTIFICATION_MATCHER =
  'permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input'

function settingsPath(): string {
  return path.join(os.homedir(), '.claude', 'settings.json')
}

/**
 * Claude Code as the generic installer sees it.
 *
 * `matcherGroups` is true because Claude has matcher-based events —
 * `SessionStart` fires for startup, resume, clear and compact — and a group
 * with no matcher key never fires at all. That is precisely how the session id
 * went unrecorded for a while, while the Notification and Stop hooks, which are
 * not matcher-based, worked perfectly and hid it.
 */
const CLAUDE: AgentHookSpec = {
  id: 'claude',
  label: 'Claude Code',
  settingsPath,
  matcherGroups: true,
  matchers: { Notification: NOTIFICATION_MATCHER },
  // Above the app's own wait (`PERMISSION_WAIT_MS`), so the app gives up first
  // and the hook ends with no decision rather than being killed.
  timeouts: { PermissionRequest: 600 },
  commands: hookEvents,
}

/** Whether Claude Code carries on by itself when a usage limit resets: its default, unless switched off. */
export function claudeCarriesOn(): boolean {
  try {
    return (JSON.parse(readFileSync(settingsPath(), 'utf8')) as Record<string, unknown>).autoContinueAtUsageLimit !== false
  } catch {
    return true
  }
}

export interface ClaudeConfigInfo {
  path: string
  exists: boolean
  bellEnabled: boolean
  hooksInstalled: boolean
  raw: string
}

export function readClaudeSettings(): ClaudeConfigInfo {
  const file = settingsPath()
  if (!existsSync(file)) {
    return { path: file, exists: false, bellEnabled: false, hooksInstalled: false, raw: '' }
  }
  try {
    const raw = readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    // Only used to count what is missing, so the path does not matter here.
    const { added } = mergeHooks(CLAUDE, parsed.hooks, '')
    return {
      path: file,
      exists: true,
      bellEnabled: parsed[NOTIF_KEY] === NOTIF_VALUE,
      // Nothing left to add *or refresh* — see `readAgentHooks`. An install
      // predating a change to the commands reports false, so the panel offers
      // to update it instead of showing it as configured.
      hooksInstalled: added === 0,
      raw,
    }
  } catch {
    return { path: file, exists: true, bellEnabled: false, hooksInstalled: false, raw: '' }
  }
}

/**
 * Installs or removes our Claude Code integration.
 *
 * Every write we make outside our own data folder has an exact inverse, and
 * both directions go through here. An integration you cannot turn off is not a
 * setting, it is damage — and the user's `settings.json` is theirs.
 *
 * The original is backed up before either direction touches it.
 */
/**
 * What the user's config looked like before we touched it.
 *
 * Only the one key needs recording. `preferredNotifChannel` may already hold a
 * value the user chose — someone who works on a Mac too might have it set to
 * `iterm2_with_bell` — and without a note of that, uninstalling would delete a
 * setting we merely overwrote. Kept in our own folder rather than in theirs,
 * because a config file is not a place to leave bookkeeping.
 */
interface PriorState {
  /** The value the key held before we installed, or null if it was absent. */
  notifChannel: string | null
}

function priorStatePath(stateDir: string): string {
  return path.join(stateDir, 'claude-integration.json')
}

function readPriorState(stateDir: string): PriorState | null {
  try {
    return JSON.parse(readFileSync(priorStatePath(stateDir), 'utf8')) as PriorState
  } catch {
    return null
  }
}

export function setClaudeIntegration(
  enabled: boolean,
  stateDir: string,
  iawPath: string
): { ok: boolean; error?: string; path: string } {
  const file = settingsPath()
  try {
    let config: Record<string, unknown> = {}

    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8')
      if (raw.trim()) {
        try {
          config = JSON.parse(raw) as Record<string, unknown>
        } catch {
          return { ok: false, error: 'settings.json is not valid JSON — not touching it', path: file }
        }
      }
      copyFileSync(file, file + '.iaw-backup')
    } else {
      if (!enabled) return { ok: true, path: file } // nothing of ours to remove
      mkdirSync(path.dirname(file), { recursive: true })
    }

    if (enabled) {
      // Recorded on the first install only: installing twice must not overwrite
      // the note with our own value.
      if (!readPriorState(stateDir)) {
        const existing = config[NOTIF_KEY]
        const prior: PriorState = {
          notifChannel: typeof existing === 'string' ? existing : null,
        }
        try {
          mkdirSync(stateDir, { recursive: true })
          writeFileSync(priorStatePath(stateDir), JSON.stringify(prior), 'utf8')
        } catch {
          // Without the note we can still install; uninstall just falls back to
          // removing the key, which is the old behaviour.
        }
      }
      config[NOTIF_KEY] = NOTIF_VALUE
      config.hooks = mergeHooks(CLAUDE, config.hooks, iawPath).hooks
    } else {
      const prior = readPriorState(stateDir)
      // Only ever touch the key if it still holds the value we put there — the
      // user may have changed it since, and that choice is theirs.
      if (config[NOTIF_KEY] === NOTIF_VALUE) {
        if (prior?.notifChannel) config[NOTIF_KEY] = prior.notifChannel
        else delete config[NOTIF_KEY]
      }
      const { hooks } = stripHooks(CLAUDE, config.hooks)
      if (hooks) config.hooks = hooks
      else delete config.hooks
      try {
        unlinkSync(priorStatePath(stateDir))
      } catch {
        /* never recorded */
      }
    }

    writeFileSync(file, JSON.stringify(config, null, 2) + '\n', 'utf8')
    return { ok: true, path: file }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), path: file }
  }
}
