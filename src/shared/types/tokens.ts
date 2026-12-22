// Part of `src/shared/types.ts`, which re-exports it. Import from there.
import type { RepoStatus } from './git'

/** One metered window of Claude Code usage. */
export interface UsageBucket {
  id: string
  label: string
  /** Percent of the limit consumed, one decimal. */
  percent: number
  /** ISO timestamp the window resets at, or null when it is not metered. */
  resetsAt: string | null
  /** Said in place of the reset time, when that has passed and nothing newer is known. */
  note?: string
}

export interface UsageReport {
  /**
   * `ok` alone carries numbers. The rest are all "we do not know", kept
   * distinct so the panel can say *why* rather than showing a plausible zero.
   */
  /**
   * `locked` is macOS only: the login was found, in the keychain, and the
   * keychain would not hand it over. A distinct answer from `signed-out`
   * because the two want opposite things from the reader — one means log in,
   * the other means you already are and a permission dialog was dismissed.
   */
  status: 'ok' | 'signed-out' | 'expired' | 'unmetered' | 'error' | 'locked'
  buckets: UsageBucket[]
}

/**
 * Every class of token a turn can spend, kept apart because they are priced
 * apart. Adding them up is what "tokens" means on screen; see `totalOf`.
 */
export interface TokenTotals {
  input: number
  output: number
  /** Written to the five-minute cache — 1.25x the input price. */
  cacheWrite5m: number
  /** Written to the one-hour cache — 2x. */
  cacheWrite1h: number
  /** Served from cache — a tenth of the input price. */
  cacheRead: number
  /** Assistant turns counted, which is how many API calls this represents. */
  messages: number
}

/** What one folder has spent, across every conversation ever held in it. */
export interface ProjectTokenUsage {
  /** The folder itself, as Claude Code recorded it — a real path, not a slug. */
  cwd: string
  totals: TokenTotals
  /** Split by model, which is what makes a cost estimate possible at all. */
  byModel: Record<string, TokenTotals>
  /** Total tokens per local day, `YYYY-MM-DD`, for the last month only. */
  days: Record<string, number>
  /** What this would have cost on the API. See `MODEL_PRICES`. */
  cost: number
  /**
   * That cost split by token class, so the figure can be checked rather than
   * taken on trust — each line maps to one column of the published price table.
   */
  costs: CostBreakdown
  /** Models with no published price. Their tokens count; their cost cannot. */
  unpricedModels: string[]
  lastAt: number | null
}

/** What one conversation has spent, addressed by the id a pane records. */
export interface SessionTokenUsage {
  id: string
  cwd: string
  totals: TokenTotals
  cost: number
  lastAt: number | null
}

/**
 * One machine's totals for one project, as written into the shared folder.
 *
 * Totals only — no prompts, no replies, no filenames. See `tokenShare.ts` for
 * why this is what travels and the transcripts are not.
 */
export interface MachineTotals {
  /** Stable per machine, and the key that stops one counting itself twice. */
  machine: string
  /** That machine's hostname, for reading. Never matched on. */
  label: string
  /** The project key both machines agree on — a git remote, or a folder name. */
  project: string
  /** Where the project lives *on that machine*, which is rarely where it lives here. */
  path: string
  /** What that machine calls the workspace. */
  name: string
  totals: TokenTotals
  cost: number
  /**
   * The cost split by class, published alongside the total.
   *
   * Not redundant with `cost`, and the reason is what the stats table does with
   * it: the five rows have to add up to the figure at the bottom. Publishing
   * only the total meant a pooled table whose token counts came from every
   * machine and whose dollars came from this one, which is a table that visibly
   * does not add up. Absent on records written before this existed — treated as
   * zero, so an old machine contributes its tokens and waits to be updated.
   */
  costs?: CostBreakdown
  /** When that machine last wrote this, so a stale one can say so. */
  at: number
}

/** One workspace's totals, on their way out to the shared folder. */
export interface TokenPublishEntry {
  cwd: string
  name: string
  totals: TokenTotals
  cost: number
  /** Split by class, so a pooled stats table still adds up. See `MachineTotals`. */
  costs: CostBreakdown
}

/** Everything the share folder knows, plus which key each local folder maps to. */
export interface SharedTokens {
  /** This machine's own id, so its row can be marked as this one. Blank = sharing off. */
  machine: string
  /** Local workspace folder to project key, for the machines below. */
  keys: Record<string, string>
  /** Every machine's totals, by project key — this machine's included. */
  byProject: Record<string, MachineTotals[]>
}

/**
 * One machine's account of one project, as written into the relay folder.
 *
 * This is the whole of what Relay moves between machines: a description of a
 * repository, never the repository. No patch, no bundle, no file contents, and
 * no button anywhere that commits, pushes or pulls on another machine's behalf.
 * Relay answers "what is going on over there"; what to do about it is decided in
 * the git pane, by a person, on the machine it affects.
 *
 * Every field is a fact that machine could see at `at` and cannot see now. The
 * pane must therefore never render one in the present tense — see `stale`.
 */
export interface RelayPresence {
  /** Stable per machine, and the key that stops one appearing twice. */
  machine: string
  /** That machine's hostname, for reading. Never matched on. */
  label: string
  /** The project key every machine agrees on — a git remote, or a folder name. */
  project: string
  /** Where the project lives *on that machine*, which is rarely where it lives here. */
  path: string
  /** What that machine calls the workspace. */
  name: string
  /** The line of saves (branch) it was on, or absent when off to one side. */
  branch?: string
  /** True when it was sitting on one save rather than on a branch. */
  detached?: boolean
  /**
   * The full number of the save it was standing on.
   *
   * Full rather than short for the same reason `RepoStatus.headFull` is: this
   * one is compared, not read, and a seven-character prefix compares correctly
   * right up until a project grows two saves that share one.
   */
  head?: string
  /** Saves it had made that the copy online had not got. */
  unsent: number
  /**
   * What those saves were called, newest first, and not necessarily all of them.
   *
   * A count alone is a number to worry about; the messages are what let someone
   * recognise their own afternoon and stop worrying. Capped, because a machine
   * left offline for a fortnight must not write a novel into a synced folder.
   */
  unsentSubjects: string[]
  /** Saves the copy online had that it had not brought in. */
  behind: number
  /** Whether that copy of the project had a remote at all. */
  hasRemote: boolean
  /**
   * The branch online this one was paired with, like `origin/main`.
   *
   * Absent means the branch had never been sent, which is a third state and not
   * a tidier way of saying `unsent: 0`. A branch with no upstream has nothing to
   * be counted against, so every save on it is somewhere else's news — and
   * reporting that as "nothing unsent" would be the most confident possible way
   * to be wrong.
   */
  upstream?: string
  /**
   * For a branch that has never been sent: its saves that no remote has.
   *
   * The count `unsent` cannot give, because it is measured against an
   * upstream and this branch has none. Counted along this branch only — not
   * every ref — for the same reason `unsent` is: a tag holding an abandoned
   * line alive is not work anybody is waiting on. Absent when there is an
   * upstream, or no remote to be absent from.
   */
  neverSent?: number
  /**
   * Files it had changed and not saved, as paths inside the project.
   *
   * Paths, because the whole point of the overlap warning is naming the file.
   * Tracked files only: a name git already knows is a name already committed to
   * the repository's history, whereas an untracked one can be a scratch file, a
   * dump, or a secret nobody meant to write down. Those are counted, never named.
   */
  changed: string[]
  /** How many files it had that git was not tracking. Counted, never named. */
  untracked: number
  /** A rebase or merge it had stopped part-way through, if any. */
  inProgress?: RepoStatus['inProgress']
  /**
   * True when that machine had this workspace open in the app as it wrote.
   *
   * The difference between "the laptop has four changed files" and "the laptop
   * is being used right now, on this, by you, ten seconds ago" — which is the
   * difference between reassurance and a warning.
   */
  open: boolean
  /** When that machine last wrote this record. */
  at: number
}

/**
 * One workspace, on its way out to the relay folder.
 *
 * Only what the main process cannot work out for itself. The repository's state
 * is deliberately *not* here: `relay.ts` asks git directly, because sending a
 * whole `RepoStatus` — every changed file, every unsent hash — across the bridge
 * once a minute per workspace to have most of it thrown away is a lot of copying
 * to save a call that is already cached.
 */
export interface RelayPublishEntry {
  cwd: string
  name: string
  /** Whether this is the workspace on screen right now, in a window with focus. */
  open: boolean
  /**
   * Commands run in this project, for the machines that want to recall them.
   *
   * Absent unless sharing commands is switched on *and* a passphrase is set —
   * both, because this is the one payload that is dangerous in the clear and
   * there must be no path that publishes it unencrypted. Already redacted by
   * the time it arrives here; `shareCrypto.ts` does the sealing.
   */
  commands?: string[]
}

/** Everything the relay folder knows, plus which key each local folder maps to. */
export interface Relay {
  /** This machine's own id, so its rows can be told apart. Blank = relay off. */
  machine: string
  /** Local workspace folder to project key, for the records below. */
  keys: Record<string, string>
  /** Every machine's account, by project key — this machine's included. */
  byProject: Record<string, RelayPresence[]>
  /**
   * What every other machine has run in each project, by project key.
   *
   * Empty unless commands are being shared and this machine's passphrase can
   * read what the others wrote. A machine whose passphrase differs contributes
   * nothing and is not an error — see `unseal`.
   */
  commandsByProject: Record<string, { machine: string; label: string; commands: string[] }[]>
  /**
   * Why there is nothing to show, when there is nothing to show.
   *
   * A blank pane has three quite different causes — the feature is off, the
   * folder cannot be reached, or no other machine has ever written — and a
   * person who cannot tell them apart will assume the middle one and go
   * looking for a fault that is not there.
   */
  problem?: 'off' | 'unreachable'
}

export interface TokenReport {
  /**
   * `none` is not an error: it means Claude Code has never written a transcript
   * on this machine. Kept distinct from `ok` with an empty list so the panel can
   * say "nothing to count yet" rather than drawing an empty chart.
   */
  status: 'ok' | 'none'
  projects: ProjectTokenUsage[]
  sessions: SessionTokenUsage[]
  scannedAt: number
}

/**
 * One thing a turn did to a file, and how much of it.
 *
 * Counted from the patch Claude Code records against its own edit, rather than
 * from the file on disk: the file has moved on since, and the question this
 * answers is what *that turn* did.
 */
export interface TurnEdit {
  path: string
  added: number
  removed: number
}

/**
 * One prompt you typed, and everything the agent did about it.
 *
 * The unit is a *human* turn, which is not the same as a message: one prompt
 * can produce forty assistant messages and four hundred tool calls, and it is
 * still one thing you asked for. Everything below is summed over that span.
 *
 * Read from Claude Code's own transcripts and never estimated — see
 * `main/turns.ts` for what is taken from where, and for the one figure that is
 * an estimate and says so.
 */
export interface AgentTurn {
  /** The conversation this belongs to, by its transcript's name. */
  session: string
  /** Absolute path of that transcript, so a pane can be matched to its turns. */
  file: string
  /** Position in the conversation, counting human turns only, from 1. */
  n: number
  /** What you typed. Long prompts are clipped for storage — see `clipped`. */
  prompt: string
  clipped: boolean
  /** When you sent it. */
  at: number
  /** When the last reply to it landed, or null while it is still the live turn. */
  endedAt: number | null
  /** The folder the conversation was in when you sent it. */
  cwd: string
  /** The branch it was on, as Claude Code recorded it. */
  branch: string | null
  /** The model that answered. The last one, if the turn changed models. */
  model: string | null
  totals: TokenTotals
  /**
   * What the model was carrying when it last replied — the context window in
   * use, not the tokens this turn added.
   */
  context: number
  /** How many times each tool ran, by the tool's own name. */
  tools: Record<string, number>
  /** Files read, in the order first read, capped. */
  read: string[]
  /** Files written, with the size of the change. */
  edited: TurnEdit[]
  /** Images that rode along with the prompt. */
  images: number
}

/**
 * One conversation, as the index knows it.
 *
 * `title` and `cost` are Claude Code's own and are not computed here. It names
 * its conversations itself and records what it charged for them, so producing a
 * second answer to either question would be inventing a disagreement.
 */
export interface ConversationRecord {
  id: string
  file: string
  cwd: string
  title: string | null
  startedAt: number | null
  lastAt: number | null
  turns: number
  /** What Claude Code says the conversation cost, when it has said. */
  reportedCost: number | null
}

export interface TurnIndex {
  /** `none` means Claude Code has never written a transcript on this machine. */
  status: 'ok' | 'none'
  /** Newest first, across every project. */
  turns: AgentTurn[]
  conversations: ConversationRecord[]
  scannedAt: number
  /** Which revision this is. Given back when asking again, to be sent only what changed. */
  rev: number
  /**
   * The transcripts this answer is about, when it is not about all of them.
   * One named here with no turns has been deleted. See `mergeTurnIndex`.
   */
  only?: string[]
}

/**
 * The four classes of token, and what each is called where it is published.
 *
 * Worth naming precisely, because "I spent a million tokens" is a sentence with
 * no single meaning and this is why. Anthropic's pricing table has five columns,
 * not two, and every one of them is billed at its own rate. These are the names
 * it uses, so a figure here can be checked against the page it came from.
 */
export const TOKEN_CLASS_LABELS = {
  input: 'base input',
  cacheWrite5m: '5m cache writes',
  cacheWrite1h: '1h cache writes',
  cacheRead: 'cache hits & refreshes',
  output: 'output',
} as const

/**
 * Dollars, one field per column of the published price table.
 *
 * Five, not four: a five-minute cache write and an hour's are different columns
 * at different prices, and merging them into one "cache writes" line — which an
 * earlier version of this did — hides the fact that one costs 1.6x the other.
 */
export interface CostBreakdown {
  input: number
  cacheWrite5m: number
  cacheWrite1h: number
  cacheRead: number
  output: number
}

/** A blank set of dollar figures. */
export function zeroCosts(): CostBreakdown {
  return { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 }
}

/**
 * The cache price multipliers, relative to a model's base input price.
 *
 * Not per-model: every model on the list charges 1.25x base input to write a
 * five-minute cache entry, 2x for an hour, and 0.1x to read one back. Verified
 * against platform.claude.com/docs/en/about-claude/pricing — "Prompt caching
 * uses the following pricing multipliers relative to base input token rates".
 */
export const CACHE_MULTIPLIERS = { write5m: 1.25, write1h: 2, read: 0.1 } as const

/**
 * What a million tokens costs, per model, in US dollars.
 *
 * Two warnings travel with every number this produces, and the UI says both out
 * loud rather than leaving them here.
 *
 * The first is that **a subscription does not bill per token.** Claude Code is
 * signed in to an account with limits, not a meter — see `usage.ts`. So this is
 * what the same work would have cost on the API: the right number for "which
 * project is expensive", and not a bill anyone will ever receive.
 *
 * The second is that **prices change and this table does not.** It is a
 * hard-coded copy of what Anthropic published, so a model released after this
 * build has no entry — and an absent entry is reported as absent rather than
 * guessed at, which is why `unpricedModels` exists.
 *
 * Verified against platform.claude.com/docs/en/about-claude/pricing on
 * 18 August 2026. Two things that table says and this one cannot: US-pinned
 * inference costs 1.1x across every class, and the Batch API halves input and
 * output. Neither applies to Claude Code, which is why neither is modelled.
 */
export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-opus-4-5': { input: 5, output: 25 },
  'claude-opus-4-1': { input: 15, output: 75 },
  'claude-opus-4': { input: 15, output: 75 },
  'claude-fable-5': { input: 10, output: 50 },
  'claude-mythos-5': { input: 10, output: 50 },
  // $2/$10. This began as introductory pricing due to end on 31 August 2026;
  // the scheduled rise to $3/$15 was cancelled and this is now the standard
  // price. The old figure was in here until the pricing page was re-read.
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-sonnet-4-5': { input: 3, output: 15 },
  'claude-sonnet-4': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  'claude-3-5-haiku': { input: 0.8, output: 4 },
}

/**
 * The price for a model id as a transcript recorded it.
 *
 * Exact match first, then the longest key that the id starts with. The second
 * pass is what handles dated snapshots — a transcript can say
 * `claude-sonnet-4-5-20250929`, and the price of that is the price of
 * `claude-sonnet-4-5`. Longest wins so `claude-opus-4-1` is never served by a
 * shorter `claude-opus-4`.
 */
export function priceFor(model: string): { input: number; output: number } | null {
  const exact = MODEL_PRICES[model]
  if (exact) return exact
  let best: { key: string; price: { input: number; output: number } } | null = null
  for (const [key, price] of Object.entries(MODEL_PRICES)) {
    if (!model.startsWith(key)) continue
    if (!best || key.length > best.key.length) best = { key, price }
  }
  return best?.price ?? null
}
