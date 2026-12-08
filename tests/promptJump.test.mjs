// Jumping between prompts: the arithmetic, then the same thing driven against a
// real (headless) xterm with prompt markers, the way a pane does it.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-promptjump-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({ entryPoints: { jump: 'src/renderer/promptJump.ts' }, bundle: true, platform: 'node', format: 'esm', outdir: out })
const { promptTarget } = await import(`file://${out}/jump.js`)
const { Terminal } = createRequire(import.meta.url)('@xterm/headless')

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}

await check('up from the bottom skips the prompt being typed at', () => {
  const p = { lines: [0, 30, 60, 90], viewportY: 70, baseY: 70, cursorLine: 90 }
  assert.equal(promptTarget(p, -1, null), 60)
  assert.equal(promptTarget(p, 1, null), null, 'already at the bottom')
})

await check('scrolled up, each press goes one prompt further', () => {
  const p = { lines: [0, 30, 60, 90], viewportY: 30, baseY: 70, cursorLine: 90 }
  assert.equal(promptTarget(p, -1, null), 0)
  assert.equal(promptTarget(p, 1, null), 60)
  assert.equal(promptTarget({ ...p, viewportY: 60 }, 1, null), 'bottom', 'past the last finished one')
  assert.equal(promptTarget({ ...p, viewportY: 0 }, -1, null), null)
})

await check('a prompt the view cannot bring to the top is not landed on twice', () => {
  // 80 is in the last screenful: jumping there leaves the view at 70.
  const p = { lines: [0, 75, 80, 90], viewportY: 70, baseY: 70, cursorLine: 90 }
  assert.equal(promptTarget(p, -1, null), 80)
  assert.equal(promptTarget(p, -1, { line: 80, viewportY: 70 }), 75)
  assert.equal(promptTarget(p, 1, { line: 75, viewportY: 70 }), 80)
  assert.equal(promptTarget(p, 1, { line: 80, viewportY: 70 }), 'bottom')
  assert.equal(promptTarget({ ...p, viewportY: 20 }, -1, { line: 80, viewportY: 70 }), 0, 'scrolled since: memory ignored')
})

await check('against a real terminal, prompt markers follow the scrollback', async () => {
  const term = new Terminal({ cols: 40, rows: 10, scrollback: 50, allowProposedApi: true })
  const markers = []
  term.parser.registerOscHandler(133, (data) => {
    if (data === 'A' || data.startsWith('A;')) {
      const m = term.registerMarker(0)
      markers.push(m)
      m.onDispose(() => markers.splice(markers.indexOf(m), 1))
    }
    return false
  })
  const write = (s) => new Promise((r) => term.write(s, r))
  for (let i = 0; i < 12; i++) {
    await write(`\x1b]133;A\x07$ cmd${i}\r\n`)
    for (let j = 0; j < 5; j++) await write(`out ${i}.${j}\r\n`)
  }
  await write('\x1b]133;A\x07$ ')
  const buf = term.buffer.active
  assert.ok(markers.length < 13, 'the oldest prompts fell off the top with their lines')
  const lines = markers.map((m) => m.line)
  for (const line of lines) assert.match(buf.getLine(line).translateToString(true), /^\$ /)
  const at = { lines, viewportY: buf.viewportY, baseY: buf.baseY, cursorLine: buf.baseY + buf.cursorY }
  const target = promptTarget(at, -1, null)
  assert.equal(buf.getLine(target).translateToString(true), '$ cmd11')
  const before = promptTarget(at, -1, { line: target, viewportY: buf.viewportY })
  assert.equal(buf.getLine(before).translateToString(true), '$ cmd10', 'cmd11 is on the last screen; the next press still moves on')
  term.scrollToLine(before)
  assert.equal(buf.getLine(buf.viewportY).translateToString(true), '$ cmd10')
})

console.log(`\n${passed} checks passed`)
