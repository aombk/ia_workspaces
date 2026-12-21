// Part of `src/shared/types.ts`, which re-exports it. Import from there.
import type { BothChanged, IncomingFile } from '../gitIncoming'
import type { SendSize } from '../types'

/** One checkout of a repository. See `src/main/worktrees.ts`. */
export interface Worktree {
  /** Absolute path to the checkout. */
  path: string
  /** Branch name, or undefined for a detached HEAD. */
  branch?: string
  head?: string
  /** True for the repository's own main checkout, which cannot be removed. */
  main: boolean
  locked: boolean
  /** Git thinks the directory is gone. Still registered, still removable. */
  prunable: boolean
}

/**
 * One changed file, as the changes pane needs it.
 *
 * `picked` and `changed` are deliberately separate rather than one status
 * letter, because a file can be both at once: pick it, edit it again, and part
 * of it is going into the next save while part of it is not. Git's own
 * porcelain says this with two columns, and flattening them to one is how a
 * changes pane ends up quietly lying about what is about to be saved.
 */
export interface ChangedFile {
  /** Absolute path on disk. */
  path: string
  /** Path relative to the repository root, with forward slashes, as git says it. */
  repoPath: string
  /** What is picked (staged) for the next save: git's first porcelain letter. */
  picked: GitChange
  /** What is changed and *not* picked: git's second porcelain letter. */
  changed: GitChange
  /** Git has never been told about this file. */
  untracked: boolean
  /** Both sides changed the same lines, and git is waiting for an answer. */
  conflicted: boolean
  /** Where it came from, for a rename or a copy. */
  from?: string
  /**
   * Bytes on disk right now: 0 for a file that has been deleted, the whole of
   * its contents for a new folder git lists as one line. Absent when it could
   * not be read.
   */
  size?: number
  /**
   * Bytes of the version that is picked (in the index), which is what the next
   * save will hold. Differs from `size` when a file was picked and then edited
   * again. Absent when nothing of this file is picked.
   */
  pickedSize?: number
  /**
   * `size` is only a lower bound — a new folder too large to finish counting.
   * Said so on screen as "≥", because an exact-looking figure that is really a
   * floor is the kind of number that talks somebody into a 2 GB commit.
   */
  sizeAtLeast?: boolean
}

/**
 * What happened to a file, in git's porcelain letters.
 *
 * Kept as git's own letters rather than translated here: this is data, the
 * translation is presentation, and a pane that receives "M" can decide whether
 * it has room for "changed" or only for one character.
 */
export type GitChange = '' | 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '?'

/** Where a repository stands: everything the panes' headline says. */
export interface RepoStatus {
  /** Absolute path of the repository root, or '' when this folder is not in one. */
  root: string
  /** The line of saves (branch) you are on, or undefined when off to one side. */
  branch?: string
  /** True when sitting on one save rather than on a branch — a detached HEAD. */
  detached: boolean
  /** The short number (hash) of the save you are on. */
  head?: string
  /**
   * The same number in full.
   *
   * Kept beside the short one rather than replacing it, because the two are for
   * different things: the short one is what a person reads, and the full one is
   * what gets compared against `unsent` to answer "has this actually left this
   * machine" — a comparison that a seven-character prefix would get right until
   * the day a project grew two saves sharing one.
   */
  headFull?: string
  /** The branch on GitHub this one is paired with, like `origin/main`. */
  upstream?: string
  /** Saves you have that GitHub has not. */
  ahead: number
  /** Saves GitHub has that you have not. */
  behind: number
  /** Whether the repository has a copy elsewhere (a remote) at all. */
  hasRemote: boolean
  /** The URL of `origin`, shown so "GitHub" is never a guess. */
  remoteUrl?: string
  files: ChangedFile[]
  /**
   * The saves you have made that GitHub has not got, by full number (hash).
   *
   * The count alone would have done for the headline, but not for the picture:
   * this is what lets the history pane mark the exact rows that exist only on
   * this machine, which is the single most useful thing that pane can say and
   * the one people most often get wrong about git.
   */
  unsent: string[]
  /**
   * The saves the copy online has on this branch and you have not got yet, by
   * full number (hash), newest first.
   *
   * The other half of `unsent`, and what lets the history pane mark the rows a
   * fetch brought in — they are already in `.git` and drawn, but nothing here
   * has them yet, and without a mark they look exactly like saves you have.
   * Empty unless the branch is paired with one online and behind it.
   */
  incoming: string[]
  /**
   * The files bringing `incoming` in would change, with git's letter. Unset
   * unless behind — see `shared/gitIncoming.ts`.
   */
  incomingFiles?: IncomingFile[]
  /** Of `incomingFiles`, the ones changed here too, unsaved or in a save not sent yet. */
  bothChanged?: BothChanged[]
  /**
   * A rebase, merge or cherry-pick that stopped part-way and is waiting.
   *
   * The panes refuse to save or send while this is set, because a save made in
   * the middle of one of these means something different from an ordinary save
   * and the buttons would be lying about what they do.
   */
  inProgress?: 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'bisect'
  /**
   * Set when `git status` itself failed — a timeout on a very large project,
   * more output than fits, a repository git refuses to read — with what git
   * said. Everything else is then empty because nothing is known, not because
   * nothing changed, and the operations that act on the status refuse.
   */
  unreadable?: string
  /**
   * The save you are standing on, named.
   *
   * Here so the two operations that act on it can say which one they mean —
   * "Add to 'fixed the parser'" rather than "Amend" — and undefined in a project
   * whose first save has not been made, which is the state the publish flow
   * exists for.
   */
  lastSave?: { sha: string; subject: string }
}

/**
 * Narrowing the list of saves down to the ones being looked for.
 *
 * Four separate fields rather than one search box, because they are four
 * genuinely different questions and git answers them with four different flags.
 * The one people reach for and never find is `content`: "when did this line of
 * code appear", which no amount of reading commit messages will answer.
 */
export interface HistoryFilter {
  /** Text in the save's message. */
  text?: string
  /** Who made it. */
  author?: string
  /** Only saves that touched this file, as a path inside the project. */
  path?: string
  /** Only saves where this text started or stopped appearing in the code. */
  content?: string
}

/**
 * What git is doing right now, while it is doing it.
 *
 * Every operation in the git pane used to be a button that went dead and a
 * toast some seconds later, and for a push over a slow connection that is a
 * minute of a frozen window with nothing to say whether it is working, stuck,
 * or waiting on a password prompt it cannot show. Git itself knows exactly what
 * it is doing and says so — it simply says it to a terminal that is not there.
 * This is that, carried out to the pane.
 *
 * Addressed by `cwd` rather than by an operation id, because the pane already
 * passes its own folder to every call it makes: the events for an operation
 * come back tagged with the same string that started it, and two panes on one
 * repository both light up, which is right.
 */
export interface GitProgress {
  /** The folder the operation was asked for, exactly as the caller gave it. */
  cwd: string
  /** Which operation: `send`, `bring-in`, `peek`, `pick`, `publish`. */
  op: string
  /** Git's own phase name — "Writing objects" — kept so it matches what it prints. */
  phase: string
  /** The same thing in plain words, which is what actually goes on screen. */
  plain: string
  /** 0–100, when git gives a percentage. Absent for the phases that have none. */
  percent?: number
  current?: number
  total?: number
  /** Bytes moved so far in this phase, from git's own `, 1.20 MiB` suffix. */
  bytes?: number
  /** Bytes per second, from git's own `| 850 KiB/s` suffix. */
  rate?: number
  /**
   * What the whole of a push was worked out to be before it started, carried
   * on every one of its events so the bar can say "of" something. See
   * `SendSize`.
   */
  sending?: SendSize
  /** True when this phase is happening on the far end rather than here. */
  remote?: boolean
  /** The file being dealt with, for the operations that name them. */
  file?: string
  /** The last event of an operation, whether it worked or not. */
  done?: boolean
}

/**
 * A host's own command-line tool, and whether it can be used.
 *
 * Installed and signed in are separate because they need separate sentences:
 * one is "you could install this", the other is "run `gh auth login` once".
 */
export interface HostTool {
  /** The program name, which is also how the publish flow asks for it back. */
  command: string
  host: 'github' | 'gitlab'
  label: string
  installed: boolean
  signedIn: boolean
  /** What it said when it refused, for the times that is worth showing. */
  note?: string
}

/** One save (commit), as the history pane draws it. */
export interface Commit {
  sha: string
  short: string
  parents: string[]
  subject: string
  body: string
  author: string
  email: string
  /** Epoch milliseconds, so the renderer can say "2 hours ago" itself. */
  at: number
  /** Branch names, tags and HEAD pointing at this save. */
  refs: CommitRef[]
}

export interface CommitRef {
  name: string
  kind: 'head' | 'branch' | 'remote' | 'tag'
}

/** One line of saves (branch), local or on the copy elsewhere. */
export interface Branch {
  name: string
  /** True for the one you are on. */
  current: boolean
  /** True for a branch that lives on GitHub rather than here. */
  remote: boolean
  upstream?: string
  ahead: number
  behind: number
  /** The newest save on it, so the list can say when it was last touched. */
  head?: string
  at?: number
  subject?: string
  /** The folder a worktree has this branch checked out in, if one does. */
  checkedOutAt?: string
}

/**
 * What came back from an operation that changes something.
 *
 * `error` carries git's own message rather than one of ours — "contains
 * modified or untracked files, use --force to delete it" is precisely what the
 * user needs to read, and nothing we compose would beat it. `hint` is the
 * plain-English sentence the pane adds *beside* it, never instead of it.
 */
/**
 * What one background fetch did. `skipped` is the ordinary answer: no remote,
 * fetched moments ago, or backing off after a failure.
 */
/**
 * What a fetch brought for the branch you are on: saves that were not online
 * before it, and that you have not got.
 *
 * Only the new ones. A branch already three behind that fetches one more says
 * one, so a fetch that found nothing says nothing however far behind you are.
 */
export interface FetchNews {
  count: number
  /** The newest few messages, newest first. */
  subjects: string[]
}

export interface BackgroundFetch {
  status: 'fetched' | 'skipped' | 'failed'
  /** The checkout fetched, so the caller can refresh what shows it. */
  root?: string
  error?: string
  /** Set when the fetch brought saves for this branch. */
  arrived?: FetchNews
}

export interface GitResult {
  ok: boolean
  error?: string
  hint?: string
  /** Anything git said on the way, shown when it is worth reading. */
  output?: string
  /**
   * Ended by Stop. Not a failure, and not shown as one: nothing went wrong,
   * somebody changed their mind, and `hint` says what state that left.
   */
  stopped?: boolean
  /** A fetch only: the saves it brought for this branch, when it brought any. */
  arrived?: FetchNews
}
