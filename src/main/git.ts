/**
 * Everything the two git panes ask git to do.
 *
 * The existing changes pane deliberately did nothing but read: staging and
 * committing were "destructive-ish operations with a lot of edge cases", and
 * there was a shell one pane away that already did them properly. That was the
 * right call for a pane that could only show a diff, and it is the wrong one
 * for someone who does not know git's words — telling them the answer is in the
 * terminal is telling them the answer is in the language they cannot read.
 *
 * So this exists, and what it will and will not do is the design:
 *
 * - **Pick, save, send.** The three steps, in that order, each behind its own
 *   gate. Nothing here picks and saves in one motion.
 * - **Nothing that destroys work.** No `reset --hard`, no discarding a file's
 *   edits, no force push, no branch deletion. Every one of those is a real thing
 *   people need — and the person who needs one is not the person this pane is
 *   for, and they have a terminal beside it. A pane whose worst outcome is "a
 *   save you did not mean to make" can be used without fear, and that is worth
 *   more than completeness.
 * - **Git's own error text, always.** Never swallowed, never paraphrased.
 *   `hintFor` adds a plain sentence *beside* it, which is a different thing from
 *   replacing it: the message git printed is the one that matches every answer
 *   found online, and hiding it would make the pane a dead end.
 *
 * Every operation shells out. Reading `.git` directly is right for the branch
 * name — one small file on a timer, which is why `gitBranch.ts` still does — and
 * wrong for all of this: status means diffing the index against the tree, and
 * reimplementing that is how a pane comes to disagree with the terminal beside
 * it about what is about to be saved.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { toolPath } from './toolPath'
import { gitArgs } from './gitEnv'
import { parseGitQuantity } from '../shared/gitSize'
import { bothChanged, parseNameOnly, parseNameStatus, type BothChanged, type IncomingFile } from '../shared/gitIncoming'
import type {
  Branch,
  ChangedFile,
  Commit,
  CommitRef,
  GitChange,
  GitProgress,
  GitResult,
  BackgroundFetch,
  FetchNews,
  HistoryFilter,
  HostTool,
  RepoStatus,
  SendSize,
} from '../shared/types'

/** Long enough for a slow disk or a big repository, short enough not to hang the UI. */
const LOCAL_TIMEOUT_MS = 20_000
/**
 * Anything that talks to GitHub gets its own, much longer, budget — and still a
 * finite one. A push over a bad connection that hangs forever leaves a button
 * spinning with no way back.
 */
const NETWORK_TIMEOUT_MS = 120_000

const MAX_OUTPUT = 8 * 1024 * 1024
/** Largest patch shown for one save. Past this nobody is reading it anyway. */
const MAX_DIFF_BYTES = 1024 * 1024

/** Field and record separators for `--format`, chosen because no keyboard makes them. */
const FIELD = '\x1f'
const RECORD = '\x1e'

interface GitRun {
  ok: boolean
  out: string
  err: string
  /** Ended because somebody pressed Stop, not because git finished or failed. */
  stopped?: boolean
}

/**
 * The operations that can be stopped part-way, by repository root.
 *
 * Only the two that are safe to interrupt ever go in here: a push and a fetch.
 * Both do their work in a pack sent over the wire and update a branch only at
 * the very end, so stopping either leaves every branch — here and online —
 * exactly as it was. A pull is deliberately absent: it can be stopped halfway
 * through rewriting your files, and a Stop button that could leave a rebase
 * sitting half-done would be a button that makes things worse.
 */
const stoppable = new Map<string, { child: ReturnType<typeof spawn>; stopped: boolean }>()

/**
 * Stops the push or fetch running in this repository, if there is one.
 *
 * Returns whether there was something to stop. The operation itself then ends
 * the way any other does — its promise settles, the pane unlocks — carrying
 * `stopped` so it can say what happened instead of reporting a failure.
 */
export async function stopOperation(cwd: string): Promise<boolean> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const entry = stoppable.get(root) ?? stoppable.get(cwd)
  if (!entry) return false
  entry.stopped = true
  killTree(entry.child)
  return true
}

/**
 * Kills git and whatever it started to reach the network.
 *
 * A push over HTTPS is `git` running `git-remote-https`, and over SSH `git`
 * running `ssh`. Killing only the first can leave the second holding the
 * connection open until it notices, which is exactly the hang being stopped. On
 * macOS and Linux the child was started as the leader of its own group, so the
 * whole group goes at once. Windows has no groups, and ending git there leaves
 * its children running, so the tree is walked with `taskkill /T` while git is
 * still alive to walk it from.
 */
function killTree(child: ReturnType<typeof spawn>): void {
  if (!child.pid) {
    child.kill()
    return
  }
  if (process.platform === 'win32') {
    execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeout: 8000, windowsHide: true }, (err) => {
      // Already gone, or taskkill unavailable — git at least.
      if (err) child.kill()
    })
    return
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
    return
  } catch {
    // Already gone, or not a group leader after all — fall through.
  }
  child.kill()
}

/**
 * Runs git and reports what happened, without ever throwing.
 *
 * A rejected promise would make every caller here a try/catch, and there is
 * nothing exceptional about git saying no — "you have diverged" is an ordinary
 * outcome that the pane has a whole paragraph prepared for.
 */
function run(cwd: string, args: string[], opts: { timeout?: number; network?: boolean } = {}): Promise<GitRun> {
  return new Promise((resolve) => {
    execFile(
      'git',
      gitArgs(args),
      {
        cwd,
        timeout: opts.timeout ?? (opts.network ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS),
        windowsHide: true,
        maxBuffer: MAX_OUTPUT,
        env: {
          ...process.env,
          // A git installed by Homebrew rather than by Xcode is only on the
          // resolved PATH — see `toolPath.ts`.
          PATH: toolPath(),
          // Git must never stop and ask this process a question: there is no
          // terminal behind it, so a prompt for a username would hang until the
          // timeout and then report nothing useful. Off, it fails immediately
          // and says it needs credentials — which `hintFor` can explain.
          GIT_TERMINAL_PROMPT: '0',
          // Same reasoning for the pager and for the editor a merge would open.
          GIT_PAGER: 'cat',
          GIT_EDITOR: 'true',
          // English, so the phrases `hintFor` matches on are the phrases git
          // prints. A localised git would otherwise silently lose every hint.
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        resolve({ ok: !error, out: stdout ?? '', err: (stderr ?? '').trim() || (error?.message ?? '') })
      }
    )
  })
}

/**
 * The same, with something fed to git on its standard input.
 *
 * `git apply` needs this rather than a temporary file for a reason worth
 * stating: a patch written to disk is a patch that outlives the operation if
 * the process dies mid-way, in a folder the user did not ask us to write to.
 * Down the pipe it exists for as long as the command does. `cat-file
 * --batch-check` uses it too, to size thousands of objects in one spawn.
 */
function runInput(cwd: string, args: string[], input: string): Promise<GitRun> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      gitArgs(args),
      {
        cwd,
        timeout: LOCAL_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_OUTPUT,
        env: {
          ...process.env,
          PATH: toolPath(),
          GIT_TERMINAL_PROMPT: '0',
          GIT_PAGER: 'cat',
          GIT_EDITOR: 'true',
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        resolve({ ok: !error, out: stdout ?? '', err: (stderr ?? '').trim() || (error?.message ?? '') })
      }
    )
    // A patch git refuses can make it exit before the whole thing is written,
    // and the resulting EPIPE would otherwise take the process down rather than
    // become the error message it is.
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

// ------------------------------------------------------------- progress

/**
 * Where progress events go, once the main process has somewhere to send them.
 *
 * A setter rather than an import, because this module is also loaded by the CLI
 * and by the tests, where there is no window to send anything to. Unset, every
 * report costs one null check and vanishes.
 */
let progressSink: ((event: GitProgress) => void) | null = null

export function onGitProgress(sink: ((event: GitProgress) => void) | null): void {
  progressSink = sink
}

function report(event: GitProgress): void {
  progressSink?.(event)
}

/**
 * Git's phases, in plain words.
 *
 * The same rule as everywhere else in these panes: git's own word stays, and a
 * sentence somebody can act on goes beside it. "Compressing objects" is a
 * perfectly good description of what is happening and tells a person nothing
 * about whether their work is safe; "packing it up to send" tells them where
 * they are in the journey.
 *
 * Ordered longest-prefix-first is unnecessary here — the names are distinct —
 * but they are matched by prefix rather than equality because git appends a
 * count to some of them and localised builds are prevented by `LC_ALL=C`.
 */
const PHASES: readonly { match: string; plain: string }[] = [
  { match: 'Enumerating objects', plain: 'Working out what to send' },
  { match: 'Counting objects', plain: 'Counting up what to send' },
  { match: 'Compressing objects', plain: 'Packing it up' },
  { match: 'Writing objects', plain: 'Uploading' },
  { match: 'Receiving objects', plain: 'Downloading' },
  { match: 'Resolving deltas', plain: 'Putting the pieces together' },
  { match: 'Unpacking objects', plain: 'Unpacking what came back' },
  { match: 'Updating files', plain: 'Updating your files' },
  { match: 'Checking out files', plain: 'Putting the files in place' },
  { match: 'Finding sources', plain: 'Finding what changed' },
  { match: 'remote: Enumerating objects', plain: 'The other end is working out what it has' },
  { match: 'remote: Counting objects', plain: 'The other end is counting' },
  { match: 'remote: Compressing objects', plain: 'The other end is packing it up' },
  { match: 'remote: Resolving deltas', plain: 'The other end is putting the pieces together' },
]

/**
 * Reads one line of git's progress output.
 *
 * The shape is fixed and has been for twenty years:
 *
 *   Writing objects:  62% (8/13)
 *   remote: Resolving deltas: 100% (4/4), done.
 *   Enumerating objects: 13, done.
 *
 * The percentage is missing on the phases that cannot know their total up
 * front, which is why it is optional here and why the bar has an indeterminate
 * state at all. Exported for the tests.
 */
export function parseProgress(line: string): {
  phase: string
  plain: string
  percent?: number
  current?: number
  total?: number
  bytes?: number
  rate?: number
  remote: boolean
} | null {
  const text = line.trim()
  if (!text) return null

  // The transfer phases add how much has moved, and while moving how fast:
  //
  //   Writing objects:  46% (6/13), 1.20 MiB | 1.10 MiB/s
  //   Writing objects: 100% (13/13), 3.41 MiB | 2.02 MiB/s, done.
  //
  // Read separately and merged in below, so a line without them parses exactly
  // as it always did.
  const moved = /,\s*([\d.]+)\s*(bytes?|[KMGT]iB)(?:\s*\|\s*([\d.]+)\s*(bytes?|[KMGT]iB)\/s)?/i.exec(text)
  const transfer = moved
    ? {
        bytes: parseGitQuantity(moved[1], moved[2]),
        rate: moved[3] ? parseGitQuantity(moved[3], moved[4]) : undefined,
      }
    : {}

  const withCounts = /^(.*?):\s+(\d+)%\s+\((\d+)\/(\d+)\)/.exec(text)
  const bare = /^(.*?):\s+(\d+)(?:,|$)/.exec(text)
  const phase = (withCounts?.[1] ?? bare?.[1] ?? '').trim()
  if (!phase) return null

  const known = PHASES.find((p) => phase === p.match || phase.startsWith(p.match))
  // Anything git prints that is not one of its progress phases — "remote:" MOTD
  // banners, hints, warnings — is not progress and must not be shown as though
  // it were. Only the phases we recognise get through.
  if (!known) return null

  const remote = phase.startsWith('remote:')
  if (withCounts) {
    return {
      phase,
      plain: known.plain,
      percent: Number(withCounts[2]),
      current: Number(withCounts[3]),
      total: Number(withCounts[4]),
      ...transfer,
      remote,
    }
  }
  return { phase, plain: known.plain, current: Number(bare![2]), remote }
}

/**
 * Runs git and reports what it says as it says it.
 *
 * `spawn` rather than `execFile`, which is the whole point: `execFile` buffers
 * and hands everything over at the end, and the end is exactly when progress
 * has stopped being useful. The cost is that the timeout and the output cap
 * become ours to enforce rather than the library's, which is what the two
 * timers and the length check below are.
 *
 * `--progress` is passed by the callers because git only writes it when it
 * believes it is talking to a terminal, and it is not — there is a pipe here.
 * Without the flag a push over a slow link prints nothing at all until it ends.
 */
function runProgress(
  cwd: string,
  args: string[],
  opts: {
    op: string
    network?: boolean
    onLine?: (line: string) => void
    command?: string
    /** Stamped onto every progress event, for facts known before git started. */
    extra?: Partial<GitProgress>
    /** Whether Stop may end this one part-way. See `stoppable`. */
    stoppable?: boolean
  }
): Promise<GitRun> {
  return new Promise((resolve) => {
    // `gh` shells out to git for the push it does, and git's progress comes
    // back up the same pipe — so the one runner covers both.
    // The hardening flags are git's, not `gh`'s, which would refuse them.
    const child = spawn(opts.command ?? 'git', opts.command ? args : gitArgs(args), {
      cwd,
      windowsHide: true,
      // Its own process group, so Stop can end git and the helper it runs to
      // talk to the network together. See `killTree`.
      detached: !!opts.stoppable && process.platform !== 'win32',
      env: {
        ...process.env,
        // `gh` is one of the programs that comes through here, and it is not on
        // a GUI process's inherited PATH — see `toolPath.ts`.
        PATH: toolPath(),
        GIT_TERMINAL_PROMPT: '0',
        GIT_PAGER: 'cat',
        GIT_EDITOR: 'true',
        LC_ALL: 'C',
      },
    })

    let out = ''
    let err = ''
    let settled = false
    const entry = { child, stopped: false }
    if (opts.stoppable) stoppable.set(cwd, entry)
    const timer = setTimeout(() => {
      // Killed rather than left running: a push that hangs forever behind a
      // dead connection would otherwise hold the pane's lock for the life of
      // the app, with a bar that never moves.
      if (opts.stoppable) killTree(child)
      else child.kill()
    }, opts.network ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS)

    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (stoppable.get(cwd) === entry) stoppable.delete(cwd)
      report({ cwd, op: opts.op, phase: '', plain: '', done: true })
      resolve({ ok: ok && !entry.stopped, out, err: err.trim(), stopped: entry.stopped || undefined })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (out.length < MAX_OUTPUT) out += chunk.toString()
      if (opts.onLine) for (const line of chunk.toString().split(/\r?\n/)) if (line) opts.onLine(line)
    })

    // Progress is written to stderr, and separated by carriage returns rather
    // than newlines — one line rewritten in place, as a terminal would show it.
    // Splitting on `\n` alone yields one enormous line per phase and no updates
    // until it ends, which is the bug that makes this look like it is not
    // working.
    child.stderr?.on('data', (chunk: Buffer) => {
      const value = chunk.toString()
      if (err.length < MAX_OUTPUT) err += value
      for (const line of value.split(/[\r\n]+/)) {
        const parsed = parseProgress(line)
        if (parsed) report({ ...opts.extra, cwd, op: opts.op, ...parsed })
      }
    })

    child.on('error', (error) => {
      err += `\n${error.message}`
      finish(false)
    })
    child.on('close', (code) => finish(code === 0))
  })
}

/** git's message, tidied of the prefixes that add nothing on screen. */
function message(res: GitRun): string {
  return (res.err || res.out || 'git failed').trim().replace(/^fatal:\s*/i, '')
}

/** Turns a run into the shape the renderer expects, hint and all. */
function asResult(res: GitRun): GitResult {
  if (res.ok) return { ok: true, output: res.out.trim() || res.err.trim() || undefined }
  const error = message(res)
  return { ok: false, error, hint: hintFor(`${error}\n${res.out}`), output: res.out.trim() || undefined }
}

/**
 * The plain-English sentence that goes beside a git error.
 *
 * This is the whole point of the feature, so it is worth being explicit about
 * what it is not: it is not a translation table for every message git has. It
 * is the handful you actually meet, each answered in the terms of what is
 * *true* — where your work is, what is at risk, and what to do next. The
 * ordering matters, since several of these can appear in one message and the
 * first match wins; the more specific are first.
 *
 * Every one of them says where the work is, because at the moment you read one
 * of these you will not believe your work is safe, and it almost always is.
 */
export function hintFor(text: string): string | undefined {
  const t = text.toLowerCase()

  if (/non-fast-forward|fetch first|updates were rejected|behind its remote counterpart/.test(t)) {
    return (
      'GitHub has saves (commits) you have not got, so sending yours would mean GitHub throwing its own away. ' +
      'Git refused — it is protecting you, and nothing is lost: your saves are still here on this machine. ' +
      'Bring GitHub\'s in first ("Bring in", which runs git pull --rebase: their saves first, yours back on the end), then send again.'
    )
  }
  if (/could not read username|authentication failed|terminal prompts disabled|permission denied \(publickey\)|invalid username or password/.test(t)) {
    return (
      'Git could not prove to GitHub who you are. Nothing was sent, and nothing here changed. ' +
      'Sign in once from the terminal beside this pane — `git push` there will ask properly — and this button works from then on.'
    )
  }
  if (/please tell me who you are|user\.email|unable to auto-detect email/.test(t)) {
    return (
      'Git does not know what name to put on the save yet. Run these once, in the terminal beside this pane:\n' +
      '  git config --global user.name "Your Name"\n' +
      '  git config --global user.email "you@example.com"'
    )
  }
  if (/nothing to commit|no changes added to commit|nothing added to commit/.test(t)) {
    return 'Nothing is picked, so there is nothing to put in a save. Tick the files you want first.'
  }
  if (/conflict|automatic merge failed|needs merge|unmerged/.test(t)) {
    return (
      'You and the other copy changed the same lines of the same file, so git stopped and is asking which wins. ' +
      'This is not damage and nothing is lost. Open the file, delete the <<<<<<< ======= >>>>>>> marker lines, ' +
      'keep the code you want, save it, then pick it here.'
    )
  }
  if (/would be overwritten by (checkout|merge)|local changes to the following files/.test(t)) {
    return (
      'You have changes that going there would write over, so git refused rather than binning them. ' +
      'Save them here first (pick, then save), and then go.'
    )
  }
  if (/no upstream branch|has no upstream|set-upstream/.test(t)) {
    return (
      'This line of saves (branch) has never been sent, so GitHub has no copy of it to add to. ' +
      'Sending will create one and pair the two up.'
    )
  }
  if (/could not resolve host|unable to access|failed to connect|network is unreachable|operation timed out/.test(t)) {
    return 'Could not reach GitHub. Nothing left this machine and nothing here changed — every save you have made is still here.'
  }
  if (/does not appear to be a git repository|no such remote|couldn't find remote ref/.test(t)) {
    return (
      'This project has no copy on GitHub yet, or the address it has does not work. ' +
      'Your saves are all still here; there is simply nowhere to send them to.'
    )
  }
  if (/refusing to merge unrelated histories/.test(t)) {
    return (
      'The copy online was started separately — it was made with a README or a licence file, so it has a save of its own ' +
      'and the two histories have nothing in common. Nothing is lost either way. ' +
      'Bring theirs in with `git pull --rebase --allow-unrelated-histories` in the terminal beside this pane, then send again.'
    )
  }
  if (/patch does not apply|corrupt patch|does not match index|while searching for/.test(t)) {
    return (
      'The file changed after this pane drew the lines you ticked, so the part it was going to pick is no longer where it was. ' +
      'Nothing was picked and nothing on disk was touched — the pane will redraw, and you can tick them again.'
    )
  }
  if (/remote origin already exists/.test(t)) {
    return (
      'This project already has an address for its copy online. Nothing was changed. ' +
      'To point it somewhere else, run `git remote set-url origin <address>` in the terminal beside this pane.'
    )
  }
  if (/name already exists on this account|repository .* already exists|already exists on remote/.test(t)) {
    return (
      'There is already a project of that name on your account, so nothing was made. ' +
      'Either pick another name, or — if that one *is* this project — paste its address instead of making a new one.'
    )
  }
  if (/gh: command not found|glab: command not found|is not recognized as an internal/.test(t)) {
    return 'That tool is not installed on this machine, so this pane cannot use it. The step-by-step way beside it needs nothing installed.'
  }
  if (/index\.lock|another git process/.test(t)) {
    return 'Another git command is running in this folder — often one in the terminal beside this pane. Let it finish and try again.'
  }
  if (/detached head|not currently on any branch/.test(t)) {
    return (
      'You are sitting on one save rather than on a line of saves (branch), so a new save here would belong to no line. ' +
      'Go to a branch first.'
    )
  }
  return undefined
}

// ---------------------------------------------------------------- shape cache

/**
 * Answers about a repository's *shape*, kept so the panes stop re-deriving them.
 *
 * Three of the five commands behind one `repoStatus` — the checkout root, the
 * git directory, and the origin URL — answer questions whose answers change
 * when someone runs `git init`, moves a folder, or sets a remote, and at no
 * other time. The panes ask every two to three seconds. Measured on Windows,
 * those three were 26 of 66 concurrent `git.exe` processes: the app was
 * spawning a process several times a second to re-derive a path that had not
 * moved. Every spawn is a process creation plus an antivirus scan.
 *
 * Staleness is handled per caller rather than by this deadline alone, because a
 * deadline is the wrong tool for anything the user can change under your hand:
 * `checkoutRoot` re-checks a remembered "not a repository" against the filesystem,
 * and `originUrl` puts the config file's mtime in its key. This value is the
 * floor under the ones that have no cheaper signal, and short enough that being
 * wrong costs a few seconds rather than a session.
 *
 * Anything that genuinely moves tick to tick — the status, the ahead/behind
 * counts, whether a rebase is in progress — is deliberately not cached here and
 * still costs exactly what it always did.
 */
const SHAPE_TTL_MS = 10_000

/** A long session visits many folders, so the cache is bounded rather than kept. */
const SHAPE_MAX = 256

const shapeCache = new Map<string, { value: unknown; at: number }>()

async function shaped<T>(key: string, compute: () => Promise<T>, ttlMs = SHAPE_TTL_MS): Promise<T> {
  const now = Date.now()
  const hit = shapeCache.get(key)
  if (hit && now - hit.at < ttlMs) return hit.value as T

  const value = await compute()
  if (shapeCache.size >= SHAPE_MAX) {
    for (const [k, v] of shapeCache) if (now - v.at >= SHAPE_TTL_MS) shapeCache.delete(k)
    // Still full means every entry is live; a clear costs one re-derivation
    // each rather than letting the map grow for the life of the process.
    if (shapeCache.size >= SHAPE_MAX) shapeCache.clear()
  }
  shapeCache.set(key, { value, at: now })
  return value
}

/**
 * The root of the checkout this folder is in, or null when it is not in one.
 *
 * Inside a linked worktree that is the *worktree*, not the repository it came
 * from — which is what every caller here wants, since a diff or a commit
 * belongs to the checkout you are standing in. `worktrees.ts` has the other
 * one, `mainCheckoutRoot`, for the commands that must run from the main
 * checkout instead. Both used to be called `repoRoot`.
 */
export async function checkoutRoot(cwd: string): Promise<string | null> {
  const key = `root:${cwd}`

  // A remembered "not a repository" is the one answer here that goes false
  // under the user's hand: `git init` in the terminal beside the pane makes it
  // wrong immediately, and a pane still saying "not a project git is watching"
  // afterwards reads as the app being broken. One `existsSync` per call is a
  // rounding error against the spawn it is protecting, so it is paid always.
  const hit = shapeCache.get(key)
  if (hit && hit.value === null && existsSync(path.join(cwd, '.git'))) shapeCache.delete(key)

  return shaped(key, async () => {
    const res = await run(cwd, ['rev-parse', '--show-toplevel'])
    if (!res.ok) return null
    const root = res.out.trim()
    return root ? path.normalize(root) : null
  })
}

// ---------------------------------------------------------------- status

/**
 * Parses `git status --porcelain=v2 --branch -z`.
 *
 * Version 2 rather than the original porcelain, and `-z` rather than plain
 * lines, and both are about not lying. Version 1 flattens "picked" and "changed
 * since you picked" into two characters whose meaning depends on each other;
 * version 2 states them plainly and carries the branch and ahead/behind counts
 * in the same call, so the pane's headline and its file list can never be from
 * two different moments. `-z` stops git quoting paths with unusual characters,
 * which is the difference between showing a file name and showing `"caf\303\251.txt"`.
 *
 * Exported for the tests, which run it against output from a real repository.
 */
export function parseStatus(
  raw: string,
  root: string
): Omit<RepoStatus, 'root' | 'hasRemote' | 'remoteUrl' | 'inProgress' | 'unsent' | 'incoming'> {
  const out = {
    branch: undefined as string | undefined,
    detached: false,
    head: undefined as string | undefined,
    headFull: undefined as string | undefined,
    upstream: undefined as string | undefined,
    ahead: 0,
    behind: 0,
    files: [] as ChangedFile[],
  }

  // Trailing NUL means the last split is always empty; entries are otherwise
  // exactly the records git wrote, spaces and all.
  const records = raw.split('\0')
  const add = (repoPath: string, fields: { picked?: GitChange; changed?: GitChange; untracked?: boolean; conflicted?: boolean; from?: string }) => {
    out.files.push({
      path: path.resolve(root, repoPath),
      repoPath,
      picked: fields.picked ?? '',
      changed: fields.changed ?? '',
      untracked: fields.untracked ?? false,
      conflicted: fields.conflicted ?? false,
      from: fields.from,
    })
  }

  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (!record) continue

    if (record.startsWith('# ')) {
      const [key, ...rest] = record.slice(2).split(' ')
      const value = rest.join(' ')
      if (key === 'branch.oid') {
        // "(initial)" is git's way of saying this repository has no saves at
        // all yet, which is a state the publish flow has to be able to tell
        // apart from "a save exists and I cannot read it".
        out.head = value === '(initial)' ? undefined : value.slice(0, 7)
        out.headFull = value === '(initial)' ? undefined : value
      }
      else if (key === 'branch.head') {
        if (value === '(detached)') out.detached = true
        else out.branch = value
      } else if (key === 'branch.upstream') out.upstream = value
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value)
        if (m) {
          out.ahead = Number(m[1])
          out.behind = Number(m[2])
        }
      }
      continue
    }

    const kind = record[0]
    if (kind === '?') {
      add(record.slice(2), { untracked: true, changed: '?' })
      continue
    }
    // `!` is an ignored file. We never ask for those, but a future flag might,
    // and listing one as a change would be wrong.
    if (kind === '!') continue

    const parts = record.split(' ')
    const xy = parts[1] ?? '..'
    const picked = (xy[0] === '.' ? '' : xy[0]) as GitChange
    const changed = (xy[1] === '.' ? '' : xy[1]) as GitChange

    if (kind === '1') {
      add(parts.slice(8).join(' '), { picked, changed })
    } else if (kind === '2') {
      // A rename or copy. The path git wrote is where the file is *now*; the
      // one it came from is the next record along, which is why this loop has
      // to be able to consume two.
      const to = parts.slice(9).join(' ')
      const from = records[++i] ?? ''
      add(to, { picked, changed, from })
    } else if (kind === 'u') {
      add(parts.slice(10).join(' '), { picked, changed, conflicted: true })
    }
  }

  return out
}

/**
 * Which multi-step operation, if any, stopped part-way and is waiting.
 *
 * Read from the files git leaves in its own directory rather than by asking
 * git, because there is no command that answers it directly and every pane that
 * needs the answer needs it on the same timer as the status.
 */
async function inProgress(cwd: string): Promise<RepoStatus['inProgress']> {
  // Where the git directory *is* keeps; what is sitting in it does not. The
  // path is cached and the `existsSync` checks below stay live, so a rebase
  // started in the terminal beside the pane still shows up on the next tick.
  const gitDir = await shaped(`gitdir:${cwd}`, async () => {
    const res = await run(cwd, ['rev-parse', '--absolute-git-dir'])
    return res.ok ? res.out.trim() : ''
  })
  if (!gitDir) return undefined
  const has = (name: string) => existsSync(path.join(gitDir, name))
  if (has('rebase-merge') || has('rebase-apply')) return 'rebase'
  if (has('MERGE_HEAD')) return 'merge'
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick'
  if (has('REVERT_HEAD')) return 'revert'
  if (has('BISECT_LOG')) return 'bisect'
  return undefined
}

/**
 * Where `origin` points, or empty when there is no such remote.
 *
 * Cached against the *modification time of the file git keeps remotes in*
 * rather than against a clock. `git remote add` in the terminal beside the pane
 * rewrites that file, so the very next tick misses the cache and re-reads —
 * which a plain time-to-live would not do, and the difference is a pane that
 * says "not sent anywhere" for ten seconds after you have just added a remote.
 * A `stat` costs nothing next to the process spawn it saves, and unlike a
 * deadline it cannot be stale.
 *
 * A linked worktree keeps `.git` as a file pointing elsewhere, so there is no
 * config to stat beside it; that case pays the spawn rather than guessing.
 */
export async function originUrl(root: string): Promise<string> {
  const read = async () => {
    const res = await run(root, ['remote', 'get-url', 'origin'])
    return res.ok ? res.out.trim() : ''
  }

  let stamp: string
  try {
    const dot = path.join(root, '.git')
    if (!statSync(dot).isDirectory()) return read()
    stamp = String(statSync(path.join(dot, 'config')).mtimeMs)
  } catch {
    return read()
  }

  // The key carries the freshness, so the deadline is only here to stop an
  // untouched repository's entry living for the whole life of the process.
  return shaped(`origin:${root}:${stamp}`, read, 10 * 60_000)
}

/**
 * Where this repository stands, in one call.
 *
 * One call because the alternative is a headline and a file list read a moment
 * apart, which on a repository an agent is actively writing to is a pane that
 * says "2 changed files" above three of them.
 */
export async function repoStatus(cwd: string): Promise<RepoStatus> {
  const root = await checkoutRoot(cwd)
  if (!root) {
    return { root: '', detached: false, ahead: 0, behind: 0, hasRemote: false, files: [], unsent: [], incoming: [] }
  }
  return statusOf(root)
}

/**
 * The same answer for a root that has already been resolved.
 *
 * Split out because `send` wants the status of a root it is holding, and going
 * back through `repoStatus` would re-resolve the root it just used.
 */
async function statusOf(root: string): Promise<RepoStatus> {

  const [status, remoteUrl, stopped] = await Promise.all([
    // Without optional locks: a status the app asks for by itself must not take
    // the index lock, or an agent's own `git add` meanwhile fails on
    // index.lock — and the index it would rewrite is a change in the folder
    // that the watch in `gitTouch.ts` would then report back.
    run(root, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z']),
    originUrl(root),
    inProgress(root),
  ])

  // A failed status is not a clean one. Parsing nothing would draw "No
  // changes" and send would say "not on a branch" — both confidently wrong.
  if (!status.ok) {
    return {
      ...parseStatus('', root),
      root,
      unsent: [],
      incoming: [],
      hasRemote: remoteUrl.length > 0,
      remoteUrl: remoteUrl || undefined,
      inProgress: stopped,
      unreadable: status.err || 'git status failed',
    }
  }

  const parsed = parseStatus(status.out, root)
  await fillSizes(root, parsed.files)

  // Every save on any line here that is on no line GitHub has.
  //
  // Deliberately not "ahead of my upstream", which is the count in the
  // headline and a different question: a save on a branch you are not
  // currently standing on is just as absent from GitHub, and counting only
  // the current one marks some rows and not others for no reason the picture
  // can show.
  //
  // Only asked when there is a copy on GitHub to be absent from. Without one
  // the answer is "all of them", and a badge on every row says less than the
  // single sentence the pane already puts at the top.
  let unsent: string[] = []
  if (remoteUrl) {
    const res = await run(root, ['rev-list', '--max-count=500', '--all', '--not', '--remotes'])
    if (res.ok) unsent = res.out.split('\n').map((l) => l.trim()).filter(Boolean)
  }

  // The saves a fetch brought that are not here yet. Along this branch's pair
  // only, and asked only when git already says it is behind, so the ordinary
  // poll of a level branch costs nothing more.
  let incoming: string[] = []
  let incomingFiles: IncomingFile[] | undefined
  let overlap: BothChanged[] | undefined
  if (parsed.upstream && parsed.behind > 0) {
    // What bringing them in would change, and which of those you changed too —
    // see `shared/gitIncoming.ts`. Three-dot: what their side changed since the
    // two lines parted, which is what a pull applies, not every difference.
    const [res, theirs, mine] = await Promise.all([
      run(root, ['rev-list', '--max-count=500', 'HEAD..@{upstream}', '--']),
      run(root, ['diff', '--name-status', '-z', '--no-renames', 'HEAD...@{upstream}', '--']),
      parsed.ahead > 0
        ? run(root, ['diff', '--name-only', '-z', '--no-renames', '@{upstream}...HEAD', '--'])
        : Promise.resolve(null),
    ])
    if (res.ok) incoming = res.out.split('\n').map((l) => l.trim()).filter(Boolean)
    if (theirs.ok) {
      incomingFiles = parseNameStatus(theirs.out)
      overlap = bothChanged(
        incomingFiles,
        // A rename's old path too: a change coming in to the file under its
        // old name meets the rename here.
        parsed.files.flatMap((f) => (f.from ? [f.repoPath, f.from] : [f.repoPath])),
        mine?.ok ? parseNameOnly(mine.out) : [],
        process.platform === 'win32' || process.platform === 'darwin'
      )
    }
  }

  return {
    root,
    ...parsed,
    unsent,
    incoming,
    incomingFiles,
    bothChanged: overlap,
    lastSave: await lastSave(root, parsed.headFull),
    hasRemote: remoteUrl.length > 0,
    remoteUrl: remoteUrl || undefined,
    inProgress: stopped,
  }
}

/** The refusal for an operation that needs a status git would not give. */
function unreadableResult(err: string): GitResult {
  return {
    ok: false,
    error: err,
    hint: 'Git could not say what has changed here just now, so nothing was done — acting on a guess is how work gets lost. Try again in a moment, or run git status in the terminal beside this pane to see why.',
  }
}

/**
 * The message on the save you are standing on.
 *
 * Wanted for one sentence — "Add to 'fixed the parser'" — and paid for once per
 * save rather than once per tick, because the sha is *in the cache key*. A new
 * save changes the key and costs one spawn; three seconds later the same save
 * costs nothing. That is the same trick `originUrl` plays with the config
 * file's timestamp, and it is why this can sit in the poll at all.
 */
async function lastSave(root: string, sha: string | undefined): Promise<RepoStatus['lastSave']> {
  if (!sha) return undefined
  return shaped(
    `lastsave:${root}:${sha}`,
    async () => {
      const res = await run(root, ['log', '-1', '--format=%s', sha])
      return res.ok ? { sha, subject: res.out.trim() } : undefined
    },
    60 * 60_000
  )
}

// ----------------------------------------------------------------- sizes

/**
 * How many files of a new folder are counted before giving a lower bound.
 *
 * The folder that matters most here is the one somebody did not mean to add —
 * a build output, a dataset, a `node_modules` that is not ignored — and that is
 * also the one with a hundred thousand files in it. Counting all of them on
 * every poll would stall the pane to report a number whose only useful reading
 * is "enormous", which a floor says just as well.
 */
const FOLDER_FILE_LIMIT = 2000

/**
 * Puts a size on every changed file, in place.
 *
 * Two figures, because a file can be two sizes at once: what is on disk, and
 * what is picked. See `ChangedFile.pickedSize`. Every failure leaves the field
 * absent rather than zero — a file whose size could not be read must not be
 * added into a total as nothing.
 */
async function fillSizes(root: string, files: ChangedFile[]): Promise<void> {
  const picked = files.filter((f) => f.picked && f.picked !== 'D' && !f.conflicted)
  const [index] = await Promise.all([
    pickedSizes(root, picked.map((f) => f.repoPath)),
    Promise.all(
      files.map(async (file) => {
        if (file.untracked && file.repoPath.endsWith('/')) {
          const folder = await untrackedFolderSize(root, file.repoPath)
          if (folder) {
            file.size = folder.bytes
            if (folder.atLeast) file.sizeAtLeast = true
          }
          return
        }
        try {
          const info = await stat(file.path)
          if (info.isFile()) file.size = info.size
        } catch {
          // Gone from disk: a deletion, picked or not. Nothing is being added.
          if (file.picked === 'D' || file.changed === 'D') file.size = 0
        }
      })
    ),
  ])

  for (const file of files) {
    if (file.picked === 'D') file.pickedSize = 0
    else if (file.picked) {
      const size = index.get(file.repoPath)
      if (size !== undefined) file.pickedSize = size
    }
  }
}

/**
 * The size of each picked file as the index holds it.
 *
 * `ls-files --format` asks git for the object's size without reading the
 * object, so this costs one spawn however many files there are. Named paths
 * while the list is short, the whole index when it is not: a pick of ten
 * thousand files would otherwise be an argument list the OS refuses, and one
 * pass over an index is cheaper than working around that.
 */
async function pickedSizes(root: string, repoPaths: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  if (!repoPaths.length) return sizes

  // Short enough to name, by count and by length: Windows refuses a command
  // line past 32,767 characters, which 500 long monorepo paths can pass.
  const named = repoPaths.length <= 500 && repoPaths.reduce((n, p) => n + p.length + 3, 0) < 24_000
  const args = [
    // Paths are paths, not patterns: a file called `[draft].md` is one file.
    '--literal-pathspecs',
    'ls-files',
    '-z',
    '--format=%(objectsize)%x09%(path)',
  ]
  if (named) args.push('--', ...repoPaths)

  const res = await run(root, args)
  if (!res.ok) return sizes
  for (const record of res.out.split('\0')) {
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const size = Number(record.slice(0, tab))
    if (Number.isFinite(size)) sizes.set(record.slice(tab + 1), size)
  }
  return sizes
}

/**
 * What a new folder would add, which is not the same as what is in it.
 *
 * Asked of git rather than walked on disk, because git leaves out what is
 * ignored — and the folders people add by accident are exactly the ones full
 * of ignored build output. A walk would report a gigabyte for a folder whose
 * `git add` would take three files.
 *
 * Cached briefly: this is the one part of the status that can take a moment,
 * and a status is asked for every few seconds while a pane is open.
 */
function untrackedFolderSize(
  root: string,
  repoPath: string
): Promise<{ bytes: number; atLeast: boolean } | null> {
  return shaped(
    `folder:${root}:${repoPath}`,
    async () => {
      const res = await run(root, [
        '--literal-pathspecs',
        'ls-files',
        '-z',
        '--others',
        '--exclude-standard',
        '--',
        repoPath,
      ])
      if (!res.ok) return null
      const listed = res.out.split('\0').filter(Boolean)
      const counted = listed.slice(0, FOLDER_FILE_LIMIT)
      const sizes = await Promise.all(
        counted.map((p) =>
          stat(path.join(root, p))
            .then((info) => (info.isFile() ? info.size : 0))
            .catch(() => 0)
        )
      )
      return {
        bytes: sizes.reduce((sum, n) => sum + n, 0),
        atLeast: listed.length > counted.length,
      }
    },
    15_000
  )
}

/**
 * What the next push would send, before it is sent.
 *
 * Keyed on where HEAD is and where every remote branch is, so it is worked out
 * once per save and once per push rather than once per poll. Everything that
 * could change the answer changes one of those two.
 */
export async function sendSize(cwd: string): Promise<SendSize | null> {
  const root = await checkoutRoot(cwd)
  if (!root) return null
  const [head, remotes] = await Promise.all([
    run(root, ['rev-parse', '--verify', '-q', 'HEAD']),
    run(root, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes']),
  ])
  // No save yet means nothing to send, which is a different answer from
  // "could not tell" — but both are drawn as no figure at all.
  if (!head.ok) return null
  const where = createHash('sha1').update(remotes.out).digest('hex')
  return shaped(`send:${root}:${head.out.trim()}:${where}`, () => measureSend(root), 10 * 60_000)
}

/**
 * Counts and weighs the objects a push would write.
 *
 * `rev-list --objects HEAD --not --remotes` is the set of objects reachable from
 * here that no remote branch already has — the same question the push asks the
 * other end, answered from what this machine already knows about it. Then one
 * `cat-file` pass for their sizes.
 *
 * Exported for the tests.
 */
export async function measureSend(root: string): Promise<SendSize | null> {
  const listed = await run(root, ['rev-list', '--objects', 'HEAD', '--not', '--remotes'])
  if (!listed.ok) return null

  // `<sha>` for a commit, `<sha> <path>` for everything reachable from one.
  const pathOf = new Map<string, string>()
  const ids: string[] = []
  for (const line of listed.out.split('\n')) {
    if (!line) continue
    const space = line.indexOf(' ')
    const id = space < 0 ? line : line.slice(0, space)
    ids.push(id)
    if (space >= 0) pathOf.set(id, line.slice(space + 1))
  }

  const empty: SendSize = { saves: 0, files: 0, bytes: 0, upload: 0, objects: 0 }
  if (!ids.length) return empty

  const checked = await runInput(
    root,
    ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize) %(objectsize:disk)'],
    ids.join('\n') + '\n'
  )
  if (!checked.ok) return null

  const size = { ...empty, objects: ids.length }
  const files = new Set<string>()
  for (const line of checked.out.split('\n')) {
    const [id, type, raw, disk] = line.split(' ')
    if (!id || !type) continue
    size.upload += Number(disk) || 0
    if (type === 'commit') size.saves++
    if (type !== 'blob') continue

    const bytes = Number(raw) || 0
    size.bytes += bytes
    // One path per blob: the same contents at two paths is one object, sent
    // once, and counting it twice would overstate what goes.
    const where = pathOf.get(id)
    if (where) files.add(where)
    if (where && (!size.largest || bytes > size.largest.bytes)) size.largest = { path: where, bytes }
  }
  size.files = files.size
  return size
}

// --------------------------------------------------------------- history

const LOG_FORMAT = [
  '%H', // full number (hash)
  '%h', // short number
  '%P', // the saves before this one
  '%an',
  '%ae',
  '%at',
  '%D', // the branch names, tags and HEAD pointing here
  '%s',
  '%b',
].join(FIELD) + RECORD

/**
 * Parses the log format above into saves.
 *
 * Split on our own separators rather than on newlines, because a save's message
 * is arbitrary text that routinely contains blank lines and, on this project,
 * whole paragraphs. Exported for the tests.
 */
export function parseLog(raw: string, remotes: readonly string[] = ['origin']): Commit[] {
  const commits: Commit[] = []
  for (const record of raw.split(RECORD)) {
    const text = record.replace(/^\r?\n/, '')
    if (!text.trim()) continue
    const fields = text.split(FIELD)
    if (fields.length < 8) continue
    const [sha, short, parents, author, email, at, refs, subject, ...rest] = fields
    commits.push({
      sha,
      short,
      parents: parents.trim() ? parents.trim().split(' ') : [],
      author,
      email,
      at: Number(at) * 1000,
      refs: parseRefs(refs, remotes),
      subject,
      // Anything after the subject is the body, and joining rather than taking
      // [8] is what stops a message containing our separator losing its tail.
      body: rest.join(FIELD).trim(),
    })
  }
  return commits
}

/** `HEAD -> main, origin/main, tag: v1.00` into something drawable. */
export function parseRefs(raw: string, remotes: readonly string[] = ['origin']): CommitRef[] {
  const out: CommitRef[] = []
  for (const piece of raw.split(',')) {
    const name = piece.trim()
    if (!name) continue
    if (name.startsWith('tag: ')) {
      out.push({ name: name.slice(5), kind: 'tag' })
    } else if (name.startsWith('HEAD -> ')) {
      // "You are here, and here is on this line of saves" — one badge, not two.
      out.push({ name: name.slice(8), kind: 'head' })
    } else if (name === 'HEAD') {
      out.push({ name: 'HEAD', kind: 'head' })
    } else if (remotes.some((r) => name.startsWith(`${r}/`))) {
      // `origin/HEAD` is not a line of saves, it is a note about which one
      // GitHub calls its default — and it sits on the same save as the branch
      // it names, so showing it puts two badges on one row saying one thing.
      if (name.endsWith('/HEAD')) continue
      out.push({ name, kind: 'remote' })
    } else {
      out.push({ name, kind: 'branch' })
    }
  }
  return out
}

async function remoteNames(cwd: string): Promise<string[]> {
  const res = await run(cwd, ['remote'])
  if (!res.ok) return ['origin']
  const names = res.out.split('\n').map((l) => l.trim()).filter(Boolean)
  return names.length ? names : ['origin']
}

/**
 * The saves, newest first, across every line of saves.
 *
 * `--all` deliberately: the pane's job is to draw the picture, and a picture of
 * one branch is a straight line that explains nothing. `--date-order` keeps it
 * roughly chronological without ever putting a save above one it came from,
 * which is the ordering `layoutGraph` is written against.
 */
export async function history(cwd: string, limit = 400, filter?: HistoryFilter): Promise<Commit[]> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const remotes = await remoteNames(root)
  const args = ['log', '--date-order', `--max-count=${Math.max(1, Math.min(2000, limit))}`, `--format=${LOG_FORMAT}`, '--all']

  // Every one of these is passed as its own argument and never interpolated
  // into a string: what the user typed goes to git as a value, so a message
  // search for `--author=me` searches for that text rather than becoming a
  // flag. `execFile` takes an array for exactly this reason.
  if (filter?.text) args.push('--regexp-ignore-case', `--grep=${filter.text}`)
  if (filter?.author) args.push('--regexp-ignore-case', `--author=${filter.author}`)
  // `-S` is git's "when did this text stop or start appearing" search, which is
  // a different and often better question than "who mentioned it in a message".
  if (filter?.content) args.push(`-S${filter.content}`)
  // A path is a pathspec and has to come after the separator, or a file whose
  // name happens to match a branch is read as a revision.
  const tail = filter?.path ? ['--', filter.path] : []

  let res = await run(root, [...args, 'HEAD', ...tail])
  // A repository whose first save has not been made yet has no HEAD to name,
  // and git treats that as a bad argument rather than as an empty answer.
  // Dropping the name by position was fine while it was last; a path filter
  // puts two more arguments after it, so the two forms are built rather than
  // sliced.
  if (!res.ok) res = await run(root, [...args, ...tail])
  if (!res.ok) return []
  return parseLog(res.out, remotes)
}

/**
 * The messages of the saves on this branch that its upstream has not got.
 *
 * Exists for Relay, which has a count of unsent saves and needs the messages
 * behind it: "2 saves not sent" is a number to worry about, and "2 saves not
 * sent — 'fixed the parser', 'wip'" is an afternoon somebody remembers having.
 *
 * Deliberately `@{upstream}..HEAD` and **not** `RepoStatus.unsent`, which is a
 * different question with a different right answer. `unsent` is built from
 * `rev-list --all --not --remotes` because the history pane marks rows across
 * the whole graph, so it counts every ref — including a tag left on a line of
 * saves that was abandoned months ago. Measured on this repository: a `main`
 * fully pushed, and thirteen "unsent" saves held alive by one backup tag.
 *
 * Relay says "N saves not sent on main", so for Relay the only honest set is
 * the one on this branch and not on the branch it is paired with. A feature
 * whose whole job is to stop somebody worrying must not invent things to worry
 * about — the first false alarm is the one that teaches people to ignore it.
 *
 * Empty for a branch with no upstream, where git has nothing to subtract. That
 * is not "nothing unsent" and must not be shown as it — see `RepoStatus.upstream`.
 */
export async function unsentSubjects(cwd: string, limit: number): Promise<string[]> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const res = await run(root, ['log', `--max-count=${Math.max(1, limit)}`, '--format=%s', '@{upstream}..HEAD'])
  if (!res.ok) return []
  return res.out.split('\n').map((line) => line.trim()).filter(Boolean)
}

/**
 * The saves on the current branch that no remote has, for a branch that has
 * never been sent and so has no upstream to count against.
 *
 * Along `HEAD` only, never `--all`: the reason `unsentSubjects` exists rather
 * than reusing `RepoStatus.unsent` applies here too — a tag keeping some
 * abandoned line alive is not work waiting to be sent.
 */
export async function neverSentSaves(cwd: string, limit: number): Promise<{ count: number; subjects: string[] }> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const [count, log] = await Promise.all([
    run(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes']),
    run(root, ['log', `--max-count=${Math.max(1, limit)}`, '--format=%s', 'HEAD', '--not', '--remotes']),
  ])
  return {
    count: count.ok ? Number(count.out.trim()) || 0 : 0,
    subjects: log.ok ? log.out.split('\n').map((line) => line.trim()).filter(Boolean) : [],
  }
}

const BRANCH_FORMAT = [
  '%(refname)',
  '%(refname:short)',
  '%(upstream:short)',
  '%(upstream:track)',
  '%(HEAD)',
  '%(objectname:short)',
  '%(committerdate:unix)',
  '%(worktreepath)',
  '%(subject)',
].join(FIELD)

/** Every line of saves, here and on the copy elsewhere. */
export async function branches(cwd: string): Promise<Branch[]> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const res = await run(root, ['for-each-ref', `--format=${BRANCH_FORMAT}`, '--sort=-committerdate', 'refs/heads', 'refs/remotes'])
  if (!res.ok) return []
  return parseBranches(res.out)
}

/** Exported for the tests. */
export function parseBranches(raw: string): Branch[] {
  const out: Branch[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const [full, name, upstream, track, head, sha, at, worktree, subject] = line.split(FIELD)
    // `origin/HEAD` is a pointer at whichever branch GitHub calls its default,
    // not a line of saves anybody works on. Listing it means an entry that
    // duplicates another one and cannot be switched to.
    //
    // Matched on the *full* name: git shortens `refs/remotes/origin/HEAD` to
    // plain `origin`, so checking the short name misses it entirely and the
    // list gains a chip called "origin" that goes nowhere.
    if (full?.endsWith('/HEAD')) continue
    const ahead = /ahead (\d+)/.exec(track ?? '')
    const behind = /behind (\d+)/.exec(track ?? '')
    out.push({
      name,
      current: head === '*',
      remote: full?.startsWith('refs/remotes/') ?? false,
      upstream: upstream || undefined,
      ahead: ahead ? Number(ahead[1]) : 0,
      behind: behind ? Number(behind[1]) : 0,
      head: sha || undefined,
      at: at ? Number(at) * 1000 : undefined,
      subject: subject || undefined,
      checkedOutAt: worktree || undefined,
    })
  }
  return out
}

// ------------------------------------------------------------------ diffs

function capped(text: string): string {
  return text.length > MAX_DIFF_BYTES
    ? `${text.slice(0, MAX_DIFF_BYTES)}\n\n… the rest is not shown: this is more than ${MAX_DIFF_BYTES / 1024} KB of changed lines.`
    : text
}

/**
 * The changed lines of one file, from whichever of the three places it is in.
 *
 * Three cases and not one, because "what changed" has three different answers
 * depending on what you are looking at, and showing the wrong one is how a pane
 * comes to display changes that are not going into the save it is offering to
 * make.
 */
export async function fileDiff(
  cwd: string,
  repoPath: string,
  opts: { picked?: boolean; untracked?: boolean } = {}
): Promise<string> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const args = opts.untracked
    ? ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', '/dev/null', repoPath]
    : opts.picked
      ? ['diff', '--cached', '--no-color', '--no-ext-diff', '--', repoPath]
      : ['diff', '--no-color', '--no-ext-diff', '--', repoPath]
  const res = await run(root, args)
  // `--no-index` exits non-zero when the files differ, which is the ordinary
  // case here — so what git printed is trusted over what it returned.
  return capped(res.out || (res.ok ? '' : ''))
}

/** Everything picked, as one patch — what the next save will actually contain. */
export async function pickedDiff(cwd: string): Promise<string> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const res = await run(root, ['diff', '--cached', '--no-color', '--no-ext-diff'])
  return capped(res.out)
}

/** One save's changed lines, with the files it touched. */
export async function commitDiff(cwd: string, sha: string, repoPath?: string): Promise<string> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const args = ['show', '--no-color', '--no-ext-diff', '--format=', '--patch', sha]
  if (repoPath) args.push('--', repoPath)
  const res = await run(root, args)
  return capped(res.out)
}

/** The files one save touched, as `status<tab>path` lines. */
export async function commitFiles(cwd: string, sha: string): Promise<ChangedFile[]> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const res = await run(root, ['show', '--name-status', '--format=', '-z', sha])
  if (!res.ok) return []
  const out: ChangedFile[] = []
  const parts = res.out.split('\0').filter((p) => p !== '')
  for (let i = 0; i < parts.length; i++) {
    const letter = parts[i]
    if (!/^[A-Z]/.test(letter)) continue
    // A rename writes its score after the letter and then two paths.
    const rename = letter.startsWith('R') || letter.startsWith('C')
    const from = rename ? parts[++i] : undefined
    const file = parts[++i]
    if (!file) break
    out.push({
      path: path.resolve(root, file),
      repoPath: file,
      picked: letter[0] as GitChange,
      changed: '',
      untracked: false,
      conflicted: false,
      from,
    })
  }
  return out
}

// ------------------------------------------------------------- operations

/**
 * Picks files for the next save. No paths means everything that has changed.
 *
 * `--verbose` so that picking everything in a repository an agent has just
 * rewritten says which file it is on rather than sitting still: git prints
 * `add 'path'` per file, which is the only per-file progress any of these
 * operations can offer.
 */
export async function pick(cwd: string, paths: string[]): Promise<GitResult> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  // Paths are paths, not patterns: ticking `app/[id]/page.tsx` must not also
  // pick a changed `app/i/page.tsx`.
  const args = paths.length
    ? ['--literal-pathspecs', 'add', '--verbose', '--', ...paths]
    : ['add', '--verbose', '--all']
  let count = 0
  return asResult(
    await runProgress(root, args, {
      op: 'pick',
      onLine: (line) => {
        const m = /^add '(.*)'$/.exec(line.trim())
        if (!m) return
        count++
        // Tagged with the repository root, like every other report: the pane
        // knows both that and its own folder, and matching on either is what
        // lets a pane opened in a subfolder still see its own operations.
        report({ cwd: root, op: 'pick', phase: 'add', plain: 'Picking', file: m[1], current: count })
      },
    })
  )
}

/**
 * Takes files back out of picked.
 *
 * `git reset` rather than `git restore --staged`, which reads better but does
 * not exist for a repository whose first save has not been made yet — and the
 * first thing anyone does in a new project is pick everything and then change
 * their mind. Neither form touches a file on disk.
 */
export async function unpick(cwd: string, paths: string[]): Promise<GitResult> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const args = paths.length ? ['--literal-pathspecs', 'reset', '--quiet', '--', ...paths] : ['reset', '--quiet']
  return asResult(await run(root, args))
}

/** Saves the picked files, on this machine only. */
export async function save(cwd: string, message: string): Promise<GitResult> {
  const text = message.trim()
  if (!text) return { ok: false, error: 'a message is required', hint: 'A save needs a line saying what it is, so the list of saves is readable later.' }
  const root = await localRoot(cwd)
  return asResult(await run(root, ['commit', '-m', text]))
}

/**
 * Sends this line of saves to GitHub.
 *
 * A branch that has never been sent has nothing on GitHub to add to, and plain
 * `git push` refuses with an instruction to re-run it with `--set-upstream`.
 * Doing that automatically is safe — it creates a branch on GitHub of the same
 * name and pairs the two up — and refusing in order to make the user paste a
 * flag would be theatre.
 */
export async function send(cwd: string): Promise<GitResult> {
  const root = await afterBackgroundFetch(cwd, 'send')
  const status = await repoStatus(root)
  if (status.unreadable) return unreadableResult(status.unreadable)
  if (status.detached || !status.branch) {
    return {
      ok: false,
      error: 'not on a branch',
      hint: 'You are sitting on one save rather than on a line of saves (branch), and there is no line to send. Go to a branch first.',
    }
  }
  const args = status.upstream
    ? ['push', '--progress']
    : ['push', '--progress', '--set-upstream', 'origin', status.branch]
  // Worked out before the push rather than read from it: git says how much it
  // has written, never how much it is going to. Almost always already cached
  // from the button that started this, which showed the same figure.
  const sending = (await sendSize(root)) ?? undefined
  const res = await runProgress(root, args, {
    op: 'send',
    network: true,
    stoppable: true,
    extra: sending ? { sending } : undefined,
  })
  if (res.stopped) {
    return {
      ok: false,
      stopped: true,
      error: 'push stopped',
      hint:
        'Stopped. Nothing was sent: a push only changes anything online once all of it has arrived. ' +
        'Your saves are still here, only on this machine. To change what is in the last one, use ' +
        '"undo the last save, keep my files" — the files go back to picked, and you can pick again.',
    }
  }
  return asResult(res)
}

/**
 * Looks at what is new on the copy online without touching a single file here.
 *
 * `--progress` in place of the `--quiet` this used to pass, which were pulling
 * in opposite directions: quiet suppressed the very lines the bar is drawn
 * from. Nothing is printed to a user either way — the output goes to the pane.
 */
export async function peek(cwd: string): Promise<GitResult> {
  const root = await afterBackgroundFetch(cwd, 'peek')
  const before = await upstreamTip(root)
  const res = await runProgress(root, ['fetch', '--progress'], { op: 'peek', network: true, stoppable: true })
  if (res.stopped) {
    return {
      ok: false,
      stopped: true,
      error: 'fetch stopped',
      hint: 'Stopped. Nothing here was changed, and what is online was only being looked at.',
    }
  }
  const result = asResult(res)
  if (result.ok) result.arrived = await arrivedSince(root, before)
  return result
}

/** Where this branch's pair online stood, or '' for a branch with no pair. */
async function upstreamTip(root: string): Promise<string> {
  const res = await run(root, ['rev-parse', '--verify', '--quiet', '@{upstream}'])
  return res.ok ? res.out.trim() : ''
}

/** How many news saves to name; the count says the rest. */
const NEWS_SUBJECTS = 5

/**
 * The saves a fetch just brought for this branch: on its pair online now, not
 * there before the fetch, and not here.
 *
 * Measured against the pair's position before the fetch rather than against
 * `behind`, because "behind" is a standing state and this is an event. A
 * branch left three behind for a week must not announce three new saves every
 * time anything fetches.
 */
async function arrivedSince(root: string, before: string): Promise<FetchNews | undefined> {
  const after = await upstreamTip(root)
  if (!after || after === before) return undefined
  const range = [after, '^HEAD', ...(before ? [`^${before}`] : []), '--']
  const [count, log] = await Promise.all([
    run(root, ['rev-list', '--count', ...range]),
    run(root, ['log', `--max-count=${NEWS_SUBJECTS}`, '--format=%s', ...range]),
  ])
  const n = count.ok ? Number(count.out.trim()) || 0 : 0
  if (!n) return undefined
  return { count: n, subjects: log.ok ? log.out.split('\n').map((l) => l.trim()).filter(Boolean) : [] }
}

/**
 * A fetch nobody asked for, run on a timer, at startup, or as the git pane is
 * looked at — so "N saves to bring in" is known before anyone presses peek.
 *
 * Everything about it is shaped by nobody watching:
 *
 * - **It must never ask.** No terminal prompt, no SSH passphrase prompt, no
 *   Git Credential Manager window appearing out of nowhere. A fetch that needs
 *   a person fails quietly instead, and the peek button is still there for the
 *   one that does.
 * - **It backs off.** A failure — offline, signed out, a remote that has gone
 *   away — is not retried for half an hour, whatever asks. Retrying a failed
 *   credential every minute is how accounts get locked.
 * - **It is throttled per checkout**, so a timer, a startup sweep and a pane
 *   being looked at in the same minute make one fetch, and several workspaces
 *   on one repository make one fetch between them.
 * - **Two at a time**, across the whole app: a sweep of twenty workspaces is a
 *   queue, not twenty processes.
 *
 * No progress is reported, so nothing in a git pane lights up for it; the
 * pane finds out the way it finds out anything, by its next look at the repo.
 */
const FETCH_BACKOFF_MS = 30 * 60 * 1000
const BACKGROUND_FETCH_TIMEOUT_MS = 45_000
const FETCH_LANES = 2
const lastFetch = new Map<string, { at: number; failed: boolean }>()
/**
 * A background fetch asked for in a checkout. `started` is false while it
 * waits in the queue for a lane, when it has not touched the repository yet
 * and `drop` can still call it off.
 */
interface FetchJob {
  promise: Promise<BackgroundFetch>
  started: boolean
  drop: () => void
}
const fetching = new Map<string, FetchJob>()
let fetchLanes = 0
const fetchQueue: (() => void)[] = []

export function backgroundFetch(cwd: string, minAgeMs: number): Promise<BackgroundFetch> {
  return (async () => {
    const root = await checkoutRoot(cwd)
    if (!root) return { status: 'skipped' as const }
    const running = fetching.get(root)
    if (running) return running.promise
    const last = lastFetch.get(root)
    const wait = last?.failed ? Math.max(minAgeMs, FETCH_BACKOFF_MS) : minAgeMs
    if (last && Date.now() - last.at < wait) return { status: 'skipped' as const, root }

    // Registered before anything else is awaited, so a second caller for the
    // same checkout (two workspaces in one repo, a sweep and a shown git pane)
    // joins this fetch instead of starting another beside it.
    let dropped = false
    const entry: FetchJob = {
      promise: Promise.resolve({ status: 'skipped', root }),
      started: false,
      drop: () => {
        dropped = true
      },
    }
    const job = (async (): Promise<BackgroundFetch> => {
      if (!(await originUrl(root))) return { status: 'skipped', root }
      if (dropped) return { status: 'skipped', root }
      const go = await new Promise<boolean>((resolve) => {
        if (fetchLanes < FETCH_LANES) {
          fetchLanes++
          resolve(true)
          return
        }
        const ticket = () => resolve(true)
        fetchQueue.push(ticket)
        entry.drop = () => {
          const at = fetchQueue.indexOf(ticket)
          if (at < 0) return
          fetchQueue.splice(at, 1)
          resolve(false)
        }
      })
      // Called off before it began: the lane was never taken, and the next
      // sweep tries again since nothing is recorded.
      if (!go) return { status: 'skipped', root }
      entry.started = true
      try {
        const before = await upstreamTip(root)
        const res = await runQuiet(root, ['fetch', '--quiet'])
        lastFetch.set(root, { at: Date.now(), failed: !res.ok })
        if (!res.ok) return { status: 'failed', root, error: res.err }
        const arrived = await arrivedSince(root, before)
        return arrived ? { status: 'fetched', root, arrived } : { status: 'fetched', root }
      } finally {
        const next = fetchQueue.shift()
        if (next) next()
        else fetchLanes--
      }
    })()
    entry.promise = job
    fetching.set(root, entry)
    try {
      return await job
    } finally {
      if (fetching.get(root) === entry) fetching.delete(root)
    }
  })()
}

/**
 * The checkout root, once no background fetch is in the way.
 *
 * For what touches the same things a fetch does: the remote's branches (a
 * send, a bring-in, a peek, changing where the copy online is) and the object
 * store (compacting, trimming history). Two writers there at once is how git
 * ends up saying "cannot lock ref" about something nobody did wrong. Local
 * work — saves, branches, undo — does not wait: a fetch writes only
 * `refs/remotes` and new objects, which none of those touch.
 *
 * A fetch still queued for a lane has not started, so it is called off and
 * this goes first — the person pressing a button outranks a sweep nobody
 * asked for, and a peek or bring-in fetches anyway. Only one already running
 * is waited for, bounded by its own short timeout, and the progress bar says
 * so only if the wait is long enough to notice.
 */
export async function afterBackgroundFetch(cwd: string, op: string): Promise<string> {
  const root = (await checkoutRoot(cwd)) ?? cwd
  const job = fetching.get(root)
  if (job && !job.started) job.drop()
  else if (job) {
    const say = setTimeout(() => report({ cwd, op, phase: 'waiting', plain: 'Waiting for a background fetch to finish' }), 600)
    try {
      await job.promise
    } finally {
      clearTimeout(say)
    }
  }
  return root
}

/** The checkout root, for local work that never waits on a fetch. */
async function localRoot(cwd: string): Promise<string> {
  return (await checkoutRoot(cwd)) ?? cwd
}

/**
 * `run`, with every way git or its helpers could stop to ask turned off.
 *
 * `GIT_TERMINAL_PROMPT=0` is already in `run`, and covers git's own prompt.
 * The rest are its helpers: OpenSSH asks through `SSH_ASKPASS` when there is
 * no terminal, and Git Credential Manager opens a window. `GIT_SSH_COMMAND` is
 * left alone — overriding it would throw away a `core.sshCommand` the user set
 * on purpose.
 */
function runQuiet(root: string, args: string[]): Promise<GitRun> {
  return new Promise((resolve) => {
    execFile(
      'git',
      gitArgs(['-c', 'credential.interactive=never', ...args]),
      {
        cwd: root,
        // Short, because a save or a send may be waiting on this one. A fetch
        // that has not finished in this long is not going to, and the button
        // somebody pressed should not wait out two minutes to learn that.
        timeout: BACKGROUND_FETCH_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_OUTPUT,
        env: {
          ...process.env,
          PATH: toolPath(),
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          SSH_ASKPASS_REQUIRE: 'never',
          GIT_ASKPASS: '',
          SSH_ASKPASS: '',
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        resolve({ ok: !error, out: stdout ?? '', err: (stderr ?? '').trim() || (error?.message ?? '') })
      }
    )
  })
}

/**
 * Brings GitHub's saves in, putting yours back on the end.
 *
 * `--rebase` rather than a plain pull, and it is the same choice `git_ia`
 * recommends when a push is refused: it puts their saves in first and yours
 * back on the end, so the line stays straight instead of gaining a join-up save
 * (merge commit) nobody asked for. It can still stop on a conflict, which is
 * git asking a question rather than anything going wrong.
 */
export async function bringIn(cwd: string): Promise<GitResult> {
  const root = await afterBackgroundFetch(cwd, 'bring-in')
  return asResult(await runProgress(root, ['pull', '--rebase', '--progress'], { op: 'bring-in', network: true }))
}

/**
 * Goes to another line of saves.
 *
 * `switch` rather than `checkout`, for two reasons that both matter here: it
 * refuses to do anything except change branch, so a mistyped name cannot
 * silently throw away a file's edits the way `checkout -- <file>` would; and
 * given a name that only exists on GitHub it creates the local line and pairs
 * them up, which is what someone clicking `origin/thing` in a list means.
 */
export async function goTo(cwd: string, name: string): Promise<GitResult> {
  const root = await localRoot(cwd)
  const remotes = await remoteNames(root)
  const prefix = remotes.find((r) => name.startsWith(`${r}/`))
  const local = prefix ? name.slice(prefix.length + 1) : name
  return asResult(await run(root, ['switch', local]))
}

/** Starts a new line of saves here, and goes to it. */
export async function startBranch(cwd: string, name: string): Promise<GitResult> {
  const clean = name.trim()
  if (!clean) return { ok: false, error: 'a name is required' }
  const root = await localRoot(cwd)
  return asResult(await run(root, ['switch', '--create', clean]))
}

// -------------------------------------------------------- part of a file

/**
 * Picks or unpicks exactly the lines in a patch the renderer built.
 *
 * The patch arrives already cut down — see `src/shared/diffPatch.ts` for the
 * arithmetic — and all that is left here is to hand it to git the right way
 * round. Neither direction writes to a file on disk: `--cached` means the patch
 * lands in what is picked and nowhere else, so the worst case is git refusing
 * it, which is a message rather than a loss.
 *
 * `--unidiff-zero` is deliberately *not* passed. It tells git to skip the
 * context check, and the context check is the thing standing between a
 * mis-built patch and lines being picked from the wrong part of the file.
 */
export async function applyLines(cwd: string, patch: string, direction: 'pick' | 'unpick'): Promise<GitResult> {
  if (!patch.trim()) return { ok: false, error: 'nothing selected', hint: 'Tick at least one changed line first.' }
  const root = (await checkoutRoot(cwd)) ?? cwd
  const args = ['apply', '--cached', '--whitespace=nowarn']
  if (direction === 'unpick') args.push('--reverse')
  return asResult(await runInput(root, args, patch))
}

// ------------------------------------------------------------- undoing

/**
 * Undoes the last save, leaving every file exactly as it is.
 *
 * `--soft`, and only `--soft`. The distinction is the single most valuable
 * thing this pane can teach: `git reset --soft HEAD~1` puts the save's contents
 * back into "picked" and touches nothing on disk, while the `--hard` sitting
 * one word away in every search result deletes the work outright. This offers
 * the reversible one and does not offer the other.
 *
 * Refused once the save is on the copy online, because undoing a save that
 * someone else may already have is the beginning of a rewrite, and a rewrite is
 * exactly the class of operation this pane leaves to the terminal.
 */
export async function undoLastSave(cwd: string): Promise<GitResult> {
  const root = await localRoot(cwd)
  const status = await statusOf(root)
  if (status.unreadable) return unreadableResult(status.unreadable)
  if (!status.lastSave) {
    return { ok: false, error: 'no saves yet', hint: 'There is no save to undo — this project has not had one made yet.' }
  }
  if (status.hasRemote && !status.unsent.includes(status.lastSave.sha)) {
    return {
      ok: false,
      error: 'the last save has already been sent',
      hint:
        'That save is already on the copy online, so undoing it here would leave the two disagreeing about what happened. ' +
        'Make a new save that puts it right instead — or, if you are certain nobody else has it, do it in the terminal beside this pane.',
    }
  }
  // A first save has no save before it to fall back to, and `HEAD~1` is an
  // error rather than an empty answer. Emptying the branch is the honest
  // equivalent and keeps every file.
  const first = await run(root, ['rev-parse', '--verify', '--quiet', 'HEAD~1'])
  const args = first.ok ? ['reset', '--soft', 'HEAD~1'] : ['update-ref', '-d', 'HEAD']
  return asResult(await run(root, args))
}

/**
 * Puts what is picked into the save that already exists, instead of a new one.
 *
 * The same gate as undoing, and for the same reason — this replaces a save with
 * a different one carrying the same intent, which is fine while it is yours
 * alone and a rewrite once it is not.
 */
export async function amend(cwd: string, message: string): Promise<GitResult> {
  const root = await localRoot(cwd)
  const status = await statusOf(root)
  if (status.unreadable) return unreadableResult(status.unreadable)
  if (!status.lastSave) {
    return { ok: false, error: 'no saves yet', hint: 'There is no save to add to yet. Make the first one.' }
  }
  if (status.hasRemote && !status.unsent.includes(status.lastSave.sha)) {
    return {
      ok: false,
      error: 'the last save has already been sent',
      hint:
        'That save is already on the copy online. Changing it here would make the two disagree about what happened, so this makes a new save instead.',
    }
  }
  const text = message.trim()
  const args = text ? ['commit', '--amend', '-m', text] : ['commit', '--amend', '--no-edit']
  return asResult(await run(root, args))
}

/**
 * Undoes one save by making a new one that puts it back.
 *
 * The safe undo, and the one that works on a save everybody already has: git
 * writes a fresh save whose content is the old one turned around, so nothing is
 * rewritten and the record of both stays. `--no-edit` because the pane cannot
 * open an editor, and git's default message already names what was reverted.
 */
export async function revertSave(cwd: string, sha: string): Promise<GitResult> {
  if (!sha.trim()) return { ok: false, error: 'no save given' }
  const root = await localRoot(cwd)
  // A merge has two sides, and reverting one needs to be told which to keep.
  // `-m 1` means "keep the line you were on", the only answer a button can
  // give honestly — and git refuses outright without it.
  const parents = await run(root, ['rev-list', '--parents', '-n', '1', sha])
  const isMerge = parents.ok && parents.out.trim().split(/\s+/).length > 2
  const args = ['revert', '--no-edit']
  if (isMerge) args.push('-m', '1')
  args.push(sha)
  return asResult(await run(root, args))
}

/** Puts a name on one save, so it can be found by it later. */
export async function addTag(cwd: string, sha: string, name: string): Promise<GitResult> {
  const clean = name.trim()
  if (!clean) return { ok: false, error: 'a name is required' }
  const root = await localRoot(cwd)
  // Not `--force`: a name that already points at another save is a question,
  // and moving it silently is how a release tag comes to mean something else.
  return asResult(await run(root, ['tag', clean, sha || 'HEAD']))
}

// ------------------------------------------------------------ publishing

/**
 * Starts tracking this folder, if it is not tracked already.
 *
 * `-b main` because the default git ships with is still `master` on any
 * installation older than 2.28 or without `init.defaultBranch` set, and every
 * host this app knows about now calls its default `main`. Getting them to agree
 * from the start saves the "your push created a second branch" confusion that
 * has no good explanation. Older gits reject the flag, and then the plain form
 * is used and the branch is called whatever that git calls it.
 */
export async function initRepo(cwd: string): Promise<GitResult> {
  const already = await checkoutRoot(cwd)
  if (already) {
    return { ok: false, error: 'already tracked', hint: `This folder is already part of a project git is watching (${already}).` }
  }
  let res = await run(cwd, ['init', '-b', 'main'])
  if (!res.ok) res = await run(cwd, ['init'])
  // The remembered "not a repository" for this folder is now wrong, and the
  // pane asks again within the second.
  shapeCache.delete(`root:${cwd}`)
  return asResult(res)
}

/**
 * Points this project at its copy online.
 *
 * Refuses to move an address that is already set. Repointing a project at a
 * different host is a real thing people do and a rare one, and doing it by
 * accident — because a publish flow was run twice — sends the next push
 * somewhere the user has forgotten about.
 */
export async function setOrigin(cwd: string, url: string): Promise<GitResult> {
  const clean = url.trim()
  if (!clean) return { ok: false, error: 'an address is required' }
  const root = await afterBackgroundFetch(cwd, 'set-origin')
  const existing = await run(root, ['remote', 'get-url', 'origin'])
  if (existing.ok && existing.out.trim()) {
    return {
      ok: false,
      error: 'remote origin already exists',
      hint: `This project already points at ${existing.out.trim()}. Nothing was changed.`,
    }
  }
  const res = await run(root, ['remote', 'add', 'origin', clean])
  // The origin cache is keyed on the config file's timestamp, which has just
  // changed — so this is belt and braces rather than necessary, and cheap.
  shapeCache.clear()
  return asResult(res)
}

/**
 * Joins a folder copied without its `.git` back up with the project online.
 *
 * The case this is for: a project backed up or carried to another machine with
 * everything except `.git`. The files are all there and git knows nothing about
 * them, so the only ways on used to be "download it again and copy your files
 * over the top", or `git init` — which starts a second, unrelated history that
 * the copy online will refuse the first time it is sent.
 *
 * What it runs, and why each step is safe:
 *
 *   git init                     a new, empty `.git` — nothing else is touched
 *   git remote add origin <url>
 *   git fetch origin             the whole history, into `.git` only
 *   git reset origin/<branch>    moves git's pointer and its index; NOT --hard,
 *                                so not one file in the folder changes
 *   git branch -u origin/<branch>
 *
 * Afterwards every file that differs from the copy online is an ordinary change
 * in the Changes view, to save or throw away. Any step failing removes the
 * `.git` this made, so the folder goes back to exactly what it was rather than
 * being left half-connected.
 */
export async function reconnect(cwd: string, url: string): Promise<GitResult> {
  await afterBackgroundFetch(cwd, 'reconnect')
  const clean = url.trim()
  if (!clean) return { ok: false, error: 'an address is required' }
  const already = await checkoutRoot(cwd)
  if (already) {
    return { ok: false, error: 'already tracked', hint: `This folder is already part of a project git is watching (${already}).` }
  }
  // `checkoutRoot` also comes back empty when git cannot answer about a real
  // repository — "dubious ownership", git missing, a timeout. A `.git` already
  // here is somebody's history, and the undo below deletes `.git`, so nothing
  // starts unless this call is the one that makes it.
  if (existsSync(path.join(cwd, '.git'))) {
    return {
      ok: false,
      error: 'already has .git',
      hint: 'This folder already has a .git, but git would not read it — try `git status` in a terminal here to see why. Nothing was changed.',
    }
  }

  const undo = async (res: GitRun | GitResult, hint?: string): Promise<GitResult> => {
    // Only ever the `.git` made below: there was none when this began.
    await rm(path.join(cwd, '.git'), { recursive: true, force: true }).catch(() => {})
    shapeCache.clear()
    const result = 'out' in res ? asResult(res) : res
    return { ...result, ok: false, hint: hint ?? result.hint }
  }

  let res = await run(cwd, ['init', '-b', 'main'])
  if (!res.ok) res = await run(cwd, ['init'])
  if (!res.ok) return undo(res)
  res = await run(cwd, ['remote', 'add', 'origin', clean])
  if (!res.ok) return undo(res)

  report({ cwd, op: 'reconnect', phase: 'fetch', plain: 'Getting the history from online' })
  const fetched = await runProgress(cwd, ['fetch', '--progress', 'origin'], { op: 'reconnect', network: true })
  if (!fetched.ok) return undo(fetched)

  // Whichever branch the copy online opens on. `set-head --auto` asks the
  // server; the two common names are the fallback for a server that will not say.
  await run(cwd, ['remote', 'set-head', 'origin', '--auto'], { network: true })
  const head = await run(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  let tracking = head.ok ? head.out.trim() : ''
  if (!tracking) {
    for (const name of ['origin/main', 'origin/master']) {
      if ((await run(cwd, ['rev-parse', '--verify', '-q', name])).ok) {
        tracking = name
        break
      }
    }
  }
  if (!tracking) {
    return undo(
      { ok: false, error: 'nothing online' },
      'The copy online has no saves yet, so there is nothing to join up with. Nothing here was changed — use "start tracking this folder with git" instead.'
    )
  }
  const branch = tracking.replace(/^origin\//, '')

  // Name the unborn branch after the one online before pointing it anywhere,
  // so a project whose line is `master` does not come back as `main`.
  res = await run(cwd, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
  if (!res.ok) return undo(res)
  res = await run(cwd, ['reset', '-q', tracking])
  if (!res.ok) return undo(res)
  await run(cwd, ['branch', '--set-upstream-to', tracking])

  shapeCache.clear()
  return { ok: true }
}

/**
 * A best guess at where a folder's copy online is, for the reconnect box.
 *
 * Asks `gh` for the signed-in user's repository named like the folder — the
 * usual shape, since a clone is named after its repository. In whichever form
 * `gh` is set to use, so the address agrees with how the user's other clones
 * talk to GitHub. Empty when there is no `gh`, no sign-in, or no such project.
 */
export async function guessOrigin(cwd: string): Promise<string> {
  const name = path.basename(cwd)
  if (!name) return ''
  const view = await runTool('gh', ['repo', 'view', name, '--json', 'url,sshUrl'], cwd, NETWORK_TIMEOUT_MS)
  if (!view.ok) return ''
  try {
    const { url, sshUrl } = JSON.parse(view.out) as { url?: string; sshUrl?: string }
    const protocol = await runTool('gh', ['config', 'get', 'git_protocol'], cwd)
    if (protocol.out.trim() === 'ssh' && sshUrl) return sshUrl
    return url ? `${url}.git` : ''
  } catch {
    return ''
  }
}

/**
 * Runs a program that is not git, to find out whether it is there.
 *
 * Separate from `run` because everything in that function is about git — its
 * environment variables, its pager, its prompt suppression — and because a tool
 * that is missing is the ordinary answer here rather than a failure.
 */
function runTool(command: string, args: string[], cwd: string, timeout = 15_000): Promise<GitRun> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd,
        timeout,
        windowsHide: true,
        maxBuffer: MAX_OUTPUT,
        // The resolved PATH, which is the whole reason this app could not find
        // `gh` when it was opened from the Dock. See `toolPath.ts`.
        env: { ...process.env, PATH: toolPath(), NO_COLOR: '1' },
        shell: false,
      },
      (error, stdout, stderr) => {
        resolve({ ok: !error, out: stdout ?? '', err: (stderr ?? '').trim() || (error?.message ?? '') })
      }
    )
  })
}

/**
 * Which host command-line tools are installed here, and signed in.
 *
 * Asked because one of them collapses the whole publish flow into a button:
 * `gh` and `glab` already hold the user's credentials, so with either present
 * the app never has to see a token, store one, or send the user to a browser.
 * Without one the guided route works and needs nothing installed — so this is
 * a shortcut being offered, never a requirement.
 *
 * `auth status` rather than `--version`, because installed and signed in are
 * different states and only the second one can make a project.
 */
export async function hostTools(cwd: string): Promise<HostTool[]> {
  const candidates: { command: string; host: 'github' | 'gitlab'; label: string }[] = [
    { command: 'gh', host: 'github', label: 'GitHub CLI' },
    { command: 'glab', host: 'gitlab', label: 'GitLab CLI' },
  ]
  return Promise.all(
    candidates.map(async ({ command, host, label }) => {
      const res = await runTool(command, ['auth', 'status'], cwd)
      // A missing program and a program that ran and said "not logged in" both
      // come back as a non-zero exit, and they need different sentences on
      // screen — so they are told apart by the shape of the failure.
      const missing = /ENOENT|not found|not recognized|cannot find/i.test(res.err)
      return {
        command,
        host,
        label,
        installed: !missing,
        signedIn: res.ok,
        note: missing ? undefined : res.ok ? undefined : firstLine(res.err || res.out),
      }
    })
  )
}

function firstLine(text: string): string | undefined {
  const line = text.split('\n').map((l) => l.trim()).find(Boolean)
  return line || undefined
}

/**
 * Makes the project online and sends everything to it, in one go.
 *
 * Only reachable when the matching tool reported itself signed in. The whole
 * dance this replaces — make an empty project on a web page, copy the address,
 * add it as a remote, push and set the pairing — is four steps with two places
 * to get it wrong, and the tool does all four with the credentials it already
 * has.
 *
 * `--source=.` matters: it tells `gh` this folder is the project, so it adds the
 * remote here rather than making an empty one somewhere else and leaving the
 * user to wire it up.
 */
export async function createOnline(
  cwd: string,
  opts: { command: string; name: string; private: boolean; description?: string }
): Promise<GitResult> {
  await afterBackgroundFetch(cwd, 'publish')
  const root = (await checkoutRoot(cwd)) ?? cwd
  const name = opts.name.trim()
  if (!name) return { ok: false, error: 'a name is required' }
  const visibility = opts.private ? '--private' : '--public'

  if (opts.command === 'gh') {
    const args = ['repo', 'create', name, '--source=.', '--remote=origin', '--push', visibility]
    if (opts.description) args.push('--description', opts.description)
    report({ cwd: root, op: 'publish', phase: 'create', plain: `Making ${name} on GitHub` })
    const res = await runProgress(root, args, { op: 'publish', network: true, command: 'gh' })
    shapeCache.clear()
    return asResult(res)
  }

  if (opts.command === 'glab') {
    // `glab` makes the project and adds the remote, but does not push — so the
    // push is ours, and it is the ordinary one every other button here runs.
    const args = ['repo', 'create', name, visibility, '--remoteName', 'origin']
    if (opts.description) args.push('--description', opts.description)
    const made = await runTool('glab', args, root, NETWORK_TIMEOUT_MS)
    shapeCache.clear()
    if (!made.ok) return asResult(made)
    return send(root)
  }

  return { ok: false, error: `unknown tool: ${opts.command}` }
}
