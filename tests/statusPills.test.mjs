// `iaw status`: named pills on a workspace row, set and cleared by scripts.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-statuspills-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({ entryPoints: { pills: 'src/shared/statusPills.ts' }, bundle: true, platform: 'node', format: 'esm', outdir: out })
const { applyPill, mergePills, PillRegistry, MAX_PILLS } = await import(`file://${out}/pills.js`)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}
const set = (key, text, tone) => ({ action: 'set', key, text, tone })

check('set adds, the same name replaces in place, clear takes one or all away', () => {
  let pills = applyPill([], set('deploy', 'staging', 'ok')).pills
  pills = applyPill(pills, set('tests', '3 failed', 'error')).pills
  pills = applyPill(pills, set('deploy', 'prod', 'warn')).pills
  assert.deepEqual(pills, [
    { key: 'deploy', text: 'prod', tone: 'warn' },
    { key: 'tests', text: '3 failed', tone: 'error' },
  ])
  assert.deepEqual(applyPill(pills, { action: 'clear', key: 'deploy' }).pills.map((p) => p.key), ['tests'])
  assert.deepEqual(applyPill(pills, { action: 'clear' }).pills, [])
})

check('what a script cannot put on the row', () => {
  assert.match(applyPill([], set('has space', 'x')).error, /status name/)
  assert.match(applyPill([], set('ok', '   ')).error, /text/)
  assert.match(applyPill([], set('ok', 'x', 'purple')).error, /--tone/)
  const full = Array.from({ length: MAX_PILLS }, (_, i) => ({ key: `k${i}`, text: 'x', tone: 'neutral' }))
  assert.match(applyPill(full, set('one-more', 'x')).error, /clear one first/)
  assert.ok('pills' in applyPill(full, set('k0', 'still fine')), 'replacing is not adding')
})

check('text is one plain line, and not too long for a row', () => {
  const pill = applyPill([], set('n', 'a\x1b[31m\nb‮ c' + 'x'.repeat(80))).pills[0]
  assert.ok(!/[\x00-\x1f‮]/.test(pill.text))
  assert.ok(pill.text.startsWith('a [31m b c'))
  assert.equal(pill.text.length, 40)
  assert.ok(pill.text.endsWith('…'))
})

check('a row shows one pill per name, the last pane to set it winning', () => {
  const merged = mergePills([[{ key: 'a', text: '1', tone: 'ok' }], [{ key: 'a', text: '2', tone: 'warn' }, { key: 'b', text: 'x', tone: 'info' }]])
  assert.deepEqual(merged.map((p) => `${p.key}=${p.text}`), ['a=2', 'b=x'])
})

check('the registry says every change, and a pane going takes its pills', () => {
  const said = []
  const reg = new PillRegistry((paneId, pills) => said.push(`${paneId}:${pills.length}`))
  assert.equal(reg.report('p1', set('a', 'x')), null)
  assert.match(reg.report('p1', set('bad key', 'x')), /status name/)
  reg.report('p1', { action: 'clear', key: 'missing' })
  reg.release('p1')
  reg.release('p1')
  assert.deepEqual(said, ['p1:1', 'p1:1', 'p1:0'])
})

console.log(`\n${passed} checks passed`)
