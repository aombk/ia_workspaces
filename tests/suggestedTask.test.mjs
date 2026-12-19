// Tasks agents suggest: text from an agent, shown to you and then typed into a
// shell as the first message of a new session.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-suggest-'))
const load = async (entry) => {
  const outfile = path.join(dir, path.basename(entry) + '.mjs')
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile })
  return import('file://' + outfile.replace(/\\/g, '/'))
}
const { addSuggestion, readSuggestions, branchFor, MAX_SUGGESTIONS } = await load('src/shared/suggestedTask.ts')
const { Suggestions } = await load('src/main/suggestions.ts')
const { cloudCommand } = await load('src/shared/cloudTask.ts')

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}
const one = (over = {}) => ({ id: 'ab12-cd', paneId: 'p', workspaceId: 'w', title: 'Fix login', task: 'It fails.', at: 1, ...over })

console.log('Suggested tasks')
check('nothing a terminal would act on or hide survives', () => {
  const [s] = addSuggestion([], one({ title: 'Fix\x1b[31m\nlogin', task: 'one\r\ntwo\x1b[201~\u202e\u0003' }))
  assert.equal(s.title, 'Fix [31m login')
  assert.equal(s.task, 'one\ntwo [201~')
})
check('said twice is one card, and empty, long or too many are refused', () => {
  const list = addSuggestion([one()], one({ id: 'new', task: 'again' }))
  assert.deepEqual(list.map((s) => s.id), ['new'])
  for (const bad of [{ title: ' ' }, { task: '\n' }, { title: 'x'.repeat(101) }, { task: 'x'.repeat(4001) }]) assert.ok(addSuggestion([], one(bad)).error)
  const full = Array.from({ length: MAX_SUGGESTIONS }, (_, i) => one({ title: `t${i}` }))
  assert.ok(addSuggestion(full, one()).error)
})
check('a branch name git takes, from any title', () => {
  assert.equal(branchFor(one({ title: 'Fix the "login" test!' })), 'task/fix-the-login-test-ab12')
  assert.equal(branchFor(one({ title: 'Διόρθωση' })), 'task/suggested-ab12')
})
check('kept across a restart, and taken once', () => {
  const file = path.join(dir, 's.json')
  const seen = []
  const a = new Suggestions(file, (items, added) => seen.push([items.length, added?.title]))
  assert.equal(a.add({ paneId: 'p', workspaceId: 'w' }, 'A', 'do a'), null)
  assert.match(a.add({ paneId: 'p', workspaceId: 'w' }, '', 'x'), /needs/)
  const b = new Suggestions(file, () => {})
  const [s] = b.list()
  assert.equal(s.task, 'do a')
  assert.equal(b.take(s.id), true)
  assert.equal(b.take(s.id), false)
  assert.deepEqual(new Suggestions(file, () => {}).list(), [])
  assert.deepEqual(seen, [[1, 'A']])
  assert.deepEqual(readSuggestions([null, 3, { id: 'x' }, one()]).length, 1)
})
check('a task cannot pass for an option, a slash command or a shell line', () => {
  const run = (task) => cloudCommand({ kind: 'prompt', task }, 'powershell')
  assert.equal(run("fix it's\nbug"), "claude 'fix it''s bug'")
  for (const t of ['--dangerously-skip-permissions', '/logout', '!del x', '#x']) assert.equal(run(t), `claude 'Task: ${t}'`)
})
console.log(`\n${passed} checks passed`)
