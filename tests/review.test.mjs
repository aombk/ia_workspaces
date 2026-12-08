// Review notes on diff lines: their line numbers, the message the agent gets,
// and Viewed marks that go away when the file changes.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-review-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({
  entryPoints: { review: 'src/renderer/git/review.ts', patch: 'src/shared/diffPatch.ts' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
})
const stored = new Map()
globalThis.localStorage = {
  getItem: (k) => (stored.has(k) ? stored.get(k) : null),
  setItem: (k, v) => stored.set(k, String(v)),
}
const R = await import(`file://${out}/review.js`)
const { parsePatch } = await import(`file://${out}/patch.js`)

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}

const raw = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -10,4 +10,4 @@ function f()',
  ' keep',
  '-old line',
  '+new line',
  '+another',
  ' tail',
  '',
].join('\n')

await check('every line gets the number it has in the file, old or new', () => {
  const hunk = parsePatch(raw)[0].hunks[0]
  const numbers = R.lineNumbers(hunk)
  const byText = Object.fromEntries(hunk.lines.map((l) => [l.text, numbers.get(l.index)]))
  assert.deepEqual(byText.keep, { old: 10, new: 10 })
  assert.deepEqual(byText['old line'], { old: 11 })
  assert.deepEqual(byText['new line'], { new: 11 })
  assert.deepEqual(byText.another, { new: 12 })
  assert.deepEqual(byText.tail, { old: 12, new: 13 })
})

await check('the agent gets every note with its place and its line, in file order', () => {
  const message = R.formatReview([
    { repoPath: 'src/b.ts', line: 3, old: false, text: 'x = 1', note: 'why 1?', at: 1 },
    { repoPath: 'src/a.ts', line: 11, old: true, text: 'old line', note: 'keep this\nit is used', at: 2 },
  ])
  assert.equal(
    message,
    'Review notes on the uncommitted changes:\n\n' +
      '- src/a.ts:11 (removed line)\n  > old line\n  keep this\n  it is used\n\n' +
      '- src/b.ts:3\n  > x = 1\n  why 1?\n'
  )
})

await check('a note per line: a second one on the same line replaces it', () => {
  R.addNote('/repo', { repoPath: 'a', line: 1, old: false, text: 't', note: 'first', at: 1 })
  R.addNote('/repo', { repoPath: 'a', line: 1, old: false, text: 't', note: 'second', at: 2 })
  R.addNote('/repo', { repoPath: 'a', line: 1, old: true, text: 't', note: 'removed one', at: 3 })
  assert.deepEqual(R.notesOf('/repo').map((n) => n.note), ['second', 'removed one'])
  R.removeNote('/repo', R.notesOf('/repo')[0])
  assert.deepEqual(R.notesOf('/repo').map((n) => n.note), ['removed one'])
  assert.deepEqual(R.notesOf('/other'), [], 'per repository')
  R.clearNotes('/repo')
  assert.deepEqual(R.notesOf('/repo'), [])
})

await check('a viewed file stays viewed until it changes', async () => {
  R.setViewed('/repo', 'a.ts', { mtime: 5, size: 10 })
  R.setViewed('/repo', 'b.ts', { mtime: 5, size: 10 })
  const stamps = { 'a.ts': { mtime: 5, size: 10 }, 'b.ts': { mtime: 6, size: 10 } }
  assert.equal(await R.forgetChangedViews('/repo', async (p) => stamps[p] ?? null), true)
  assert.equal(R.isViewed('/repo', 'a.ts'), true)
  assert.equal(R.isViewed('/repo', 'b.ts'), false)
  assert.equal(await R.forgetChangedViews('/repo', async (p) => stamps[p] ?? null), false)
  assert.ok([...stored.keys()].some((k) => k.startsWith('iaw.review.viewed:')), 'kept across restarts')
})

console.log(`\n${passed} checks passed`)
