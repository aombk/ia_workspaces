// A branch's pull request: `gh pr view --json` read into the few words the
// sidebar shows, and GitHub asked no more than every few minutes per branch.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-pullrequest-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({
  entryPoints: { shared: 'src/shared/pullRequest.ts', main: 'src/main/pullRequest.ts' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
})
const { summarizePullRequest, describePullRequest } = await import(`file://${out}/shared.js`)
const { PullRequests } = await import(`file://${out}/main.js`)

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}

const base = { number: 42, title: 'Fix the thing', url: 'https://github.com/o/r/pull/42', state: 'OPEN', isDraft: false }

await check('checks: a failure wins, then anything still running, then all passed', () => {
  const run = (rollup) => summarizePullRequest({ ...base, statusCheckRollup: rollup }).checks
  assert.equal(run([]), 'none')
  assert.equal(run([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'SUCCESS' }]), 'pass')
  assert.equal(run([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }]), 'pending')
  assert.equal(run([{ state: 'PENDING' }]), 'pending')
  assert.equal(run([{ status: 'IN_PROGRESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }]), 'fail')
  assert.equal(run([{ status: 'COMPLETED', conclusion: 'SKIPPED' }]), 'pass')
})

await check('state and review', () => {
  assert.equal(summarizePullRequest({ ...base, isDraft: true }).state, 'draft')
  assert.equal(summarizePullRequest({ ...base, state: 'MERGED' }).state, 'merged')
  assert.equal(summarizePullRequest({ ...base, state: 'CLOSED' }).state, 'closed')
  assert.equal(summarizePullRequest({ ...base, reviewDecision: 'CHANGES_REQUESTED' }).review, 'changes')
  assert.equal(summarizePullRequest({ ...base, reviewDecision: '' }).review, null)
  const pr = summarizePullRequest({ ...base, reviewDecision: 'APPROVED', statusCheckRollup: [{ conclusion: 'FAILURE' }] })
  assert.equal(describePullRequest(pr), '#42 Fix the thing — open, checks failed, approved')
})

await check('anything not shaped like a pull request is none', () => {
  assert.equal(summarizePullRequest(null), null)
  assert.equal(summarizePullRequest({ number: 1 }), null)
  assert.equal(summarizePullRequest({ ...base, url: 'javascript:alert(1)' }), null, 'only a web link is ever opened')
  assert.equal(summarizePullRequest({ ...base, title: 'a\x1b[31mb' }).title, 'a [31mb')
})

await check('GitHub is asked once per few minutes, once at a time, and longer apart when there is nothing', async () => {
  let now = 0
  let calls = 0
  let answer = { ok: true, out: JSON.stringify(base) }
  const prs = new PullRequests(async () => {
    calls++
    await new Promise((r) => setTimeout(r, 5))
    return answer
  }, () => now)
  const [a, b] = await Promise.all([prs.get('/repo', 'main'), prs.get('/repo', 'main')])
  assert.equal(calls, 1, 'two at once share the one question')
  assert.equal(a.number, 42)
  assert.equal(b.number, 42)
  now = 60_000
  await prs.get('/repo', 'main')
  assert.equal(calls, 1, 'still fresh')
  now = 4 * 60_000
  answer = { ok: false, out: '' } // no pull request any more
  assert.equal(await prs.get('/repo', 'main'), null)
  assert.equal(calls, 2)
  now = 10 * 60_000
  await prs.get('/repo', 'main')
  assert.equal(calls, 2, 'nothing there: asked again only after longer')
  await prs.get('/repo', 'feature')
  assert.equal(calls, 3, 'another branch is another question')
})

console.log(`\n${passed} checks passed`)
