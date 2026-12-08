// Following a program's input modes through its output, so a terminal that
// lost them can be given them back.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-termmodes-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({ entryPoints: { modes: 'src/host/termModes.ts' }, bundle: true, platform: 'node', format: 'esm', outdir: out })
const { TermModes } = await import(`file://${out}/modes.js`)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

check('a plain shell has nothing to restore', () => {
  const m = new TermModes()
  m.feed('$ ls\r\n\x1b[1;32mfile\x1b[0m\r\n\x1b[?7h')
  assert.equal(m.restore(), '')
  assert.equal(m.isDefault, true)
})

check('modes set together, one at a time, and turned off again', () => {
  const m = new TermModes()
  m.feed('\x1b[?1002;1006h\x1b[?2004h\x1b[?1h\x1b=')
  m.feed('\x1b[?1002l')
  assert.equal(m.restore(), '\x1b[?1h\x1b[?1006h\x1b[?2004h\x1b=')
  m.feed('\x1b[?1l\x1b>')
  assert.equal(m.restore(), '\x1b[?1006h\x1b[?2004h')
})

check('a sequence split across chunks at any byte is still seen', () => {
  const whole = 'ab\x1b[?1003;1004hcd'
  for (let i = 1; i < whole.length; i++) {
    const m = new TermModes()
    m.feed(whole.slice(0, i))
    m.feed(whole.slice(i))
    assert.equal(m.restore(), '\x1b[?1003h\x1b[?1004h', `split at ${i}`)
  }
})

check('the alternate screen and drawing modes are not restored; a hidden cursor is', () => {
  const m = new TermModes()
  m.feed('\x1b[?1049h\x1b[?7l\x1b[?25l')
  assert.equal(m.restore(), '\x1b[?25l')
  m.feed('\x1b[?25h')
  assert.equal(m.restore(), '')
})

check('a full or soft reset forgets everything', () => {
  const m = new TermModes()
  m.feed('\x1b[?1000h\x1b=\x1bc')
  assert.equal(m.restore(), '')
  m.feed('\x1b[?2004h\x1b[!p')
  assert.equal(m.restore(), '')
})

check('colour and cursor sequences that look alike change nothing', () => {
  const m = new TermModes()
  m.feed('\x1b[1000h\x1b[>1u\x1b[=5u\x1b]0;=title\x07\x1b[?u')
  assert.equal(m.restore(), '')
})

console.log(`\n${passed} checks passed`)
