/**
 * A workspace's pull request, in the few words a sidebar row has room for.
 *
 * Read from `gh pr view --json …` for the branch the workspace is on. Kept to
 * what answers "can I merge yet, and if not, whose move is it": open or draft
 * or done, how the checks went, and what review said.
 */

export interface PullRequestStatus {
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  /** All checks passed, any failed, some still running, or there are none. */
  checks: 'pass' | 'fail' | 'pending' | 'none'
  review: 'approved' | 'changes' | 'required' | null
}

/** The fields asked of `gh pr view`. */
export const PR_FIELDS = 'number,title,url,state,isDraft,reviewDecision,statusCheckRollup'

const FAILED = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])

/** `gh pr view --json` output to a status, or null for anything not shaped like one. */
export function summarizePullRequest(json: unknown): PullRequestStatus | null {
  if (!json || typeof json !== 'object') return null
  const pr = json as Record<string, unknown>
  if (typeof pr.number !== 'number' || typeof pr.url !== 'string') return null
  if (!/^https:\/\//.test(pr.url)) return null

  const raw = String(pr.state ?? '').toUpperCase()
  const state: PullRequestStatus['state'] =
    raw === 'MERGED' ? 'merged' : raw === 'CLOSED' ? 'closed' : pr.isDraft === true ? 'draft' : 'open'

  // A check run says `status` and, once finished, `conclusion`; a commit
  // status says `state`. Both arrive in the one list.
  let checks: PullRequestStatus['checks'] = 'none'
  const rollup = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : []
  let pending = false
  let failed = false
  let any = false
  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue
    const c = item as Record<string, unknown>
    any = true
    const outcome = String(c.conclusion || c.state || '').toUpperCase()
    const status = String(c.status ?? '').toUpperCase()
    if (FAILED.has(outcome)) failed = true
    else if (PASSED.has(outcome)) continue
    else if (outcome === 'PENDING' || outcome === 'EXPECTED' || (status && status !== 'COMPLETED') || !outcome) pending = true
  }
  if (any) checks = failed ? 'fail' : pending ? 'pending' : 'pass'

  const decision = String(pr.reviewDecision ?? '').toUpperCase()
  const review: PullRequestStatus['review'] =
    decision === 'APPROVED' ? 'approved' : decision === 'CHANGES_REQUESTED' ? 'changes' : decision === 'REVIEW_REQUIRED' ? 'required' : null

  const title = String(pr.title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200)
  return { number: pr.number, title, url: pr.url, state, checks, review }
}

/** One line for a tooltip: "#12 Fix the thing — open, checks failed, changes requested". */
export function describePullRequest(pr: PullRequestStatus): string {
  const parts: string[] = [pr.state]
  if (pr.state === 'open' || pr.state === 'draft') {
    if (pr.checks === 'fail') parts.push('checks failed')
    else if (pr.checks === 'pending') parts.push('checks running')
    else if (pr.checks === 'pass') parts.push('checks passed')
    if (pr.review === 'approved') parts.push('approved')
    else if (pr.review === 'changes') parts.push('changes requested')
    else if (pr.review === 'required') parts.push('review required')
  }
  return `#${pr.number} ${pr.title} — ${parts.join(', ')}`
}
