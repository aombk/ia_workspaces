/**
 * The pull request for the branch a workspace is on, from the GitHub CLI.
 *
 * The sidebar asks every few seconds, as it does for the branch, and GitHub is
 * not asked that often: an answer is kept for a few minutes per folder and
 * branch, and a folder where `gh` has nothing to say (not installed, not signed
 * in, not a GitHub remote, no pull request) is left alone for longer. Only one
 * question per folder is ever in flight.
 */
import { execFile } from 'node:child_process'
import { toolPath } from './toolPath'
import { PR_FIELDS, summarizePullRequest, type PullRequestStatus } from '../shared/pullRequest'

const FRESH_MS = 3 * 60_000
const NOTHING_MS = 10 * 60_000
const TIMEOUT_MS = 20_000

type Runner = (cwd: string) => Promise<{ ok: boolean; out: string }>

const runGh: Runner = (cwd) =>
  new Promise((resolve) => {
    execFile(
      'gh',
      ['pr', 'view', '--json', PR_FIELDS],
      {
        cwd,
        timeout: TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, PATH: toolPath(), NO_COLOR: '1', GH_PROMPT_DISABLED: '1' },
      },
      (error, stdout) => resolve({ ok: !error, out: String(stdout ?? '') })
    )
  })

interface Entry {
  at: number
  value: PullRequestStatus | null
  inflight?: Promise<PullRequestStatus | null>
}

export class PullRequests {
  private readonly cache = new Map<string, Entry>()

  constructor(
    private readonly run: Runner = runGh,
    private readonly now: () => number = Date.now
  ) {}

  /** The pull request for `branch` in `cwd`, from the cache while it is fresh. */
  async get(cwd: string, branch: string): Promise<PullRequestStatus | null> {
    const key = `${cwd}\n${branch}`
    const entry = this.cache.get(key)
    if (entry?.inflight) return entry.inflight
    if (entry && this.now() - entry.at < (entry.value ? FRESH_MS : NOTHING_MS)) return entry.value

    const inflight = this.run(cwd).then(({ ok, out }) => {
      let value: PullRequestStatus | null = null
      if (ok) {
        try {
          value = summarizePullRequest(JSON.parse(out))
        } catch {
          value = null
        }
      }
      this.cache.set(key, { at: this.now(), value })
      return value
    })
    this.cache.set(key, { at: entry?.at ?? 0, value: entry?.value ?? null, inflight })
    return inflight
  }
}
