// A pane's terminal falling behind: its shell is paused past the high mark and
// let go under the low one, once each, and never left paused when the pane
// goes away.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-writeflow-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({ entryPoints: { flow: 'src/renderer/writeFlow.ts' }, bundle: true, platform: 'node', format: 'esm', outdir: out })
const { WriteFlow } = await import(`file://${out}/flow.js`)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

check('past the high mark the shell is held, under the low mark let go, once each', () => {
  const said = []
  const flow = new WriteFlow((held) => said.push(held), 100, 20)
  const parsed = []
  for (let i = 0; i < 6; i++) parsed.push(flow.wrote(30)) // 180 queued
  assert.deepEqual(said, [true], 'held once, not on every chunk over the mark')
  for (let i = 0; i < 5; i++) parsed[i]() // 30 left
  assert.deepEqual(said, [true], 'still above the low mark')
  parsed[5]() // 0 left
  assert.deepEqual(said, [true, false])
})

check('ordinary output never holds anything', () => {
  const said = []
  const flow = new WriteFlow((held) => said.push(held), 100, 20)
  for (let i = 0; i < 1000; i++) flow.wrote(10)() // parsed as fast as it arrives
  assert.deepEqual(said, [])
})

check('a callback run twice counts once', () => {
  const said = []
  const flow = new WriteFlow((held) => said.push(held), 100, 20)
  const a = flow.wrote(150)
  const b = flow.wrote(50)
  a()
  a()
  assert.deepEqual(said, [true], '50 still queued: above the low mark')
  b()
  assert.deepEqual(said, [true, false])
})

check('a pane going away never leaves its shell held', () => {
  const said = []
  const flow = new WriteFlow((held) => said.push(held), 100, 20)
  flow.wrote(500)
  flow.reset()
  flow.reset()
  assert.deepEqual(said, [true, false])
  assert.equal(flow.isHeld, false)
})

console.log(`\n${passed} checks passed`)
