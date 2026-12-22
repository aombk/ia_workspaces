// The folder watch that lets the git pane skip `git status` when nothing changed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-gittouch-'))
await build({ entryPoints: { touch: 'src/main/gitTouch.ts' }, bundle: true, platform: 'node', format: 'esm', outdir: out })
const { touchCount, closeAllTouches } = await import(`file://${out}/touch.js`)

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const root = path.join(out, 'project')
fs.mkdirSync(path.join(root, 'deep', 'er'), { recursive: true })

if (process.platform === 'linux') {
  await check('Linux cannot tell, so the pane keeps its timer', () => {
    assert.equal(touchCount(root), -1)
  })
} else {
  await check('a quiet folder keeps its count', async () => {
    const first = touchCount(root)
    assert.notEqual(first, -1)
    await sleep(300)
    assert.equal(touchCount(root), first)
  })
  await check('a change anywhere in it, however deep, moves the count', async () => {
    const before = touchCount(root)
    fs.writeFileSync(path.join(root, 'deep', 'er', 'a.txt'), 'x')
    let after = before
    for (let i = 0; i < 40 && after === before; i++) {
      await sleep(50)
      after = touchCount(root)
    }
    assert.ok(after > before, 'the write was seen')
  })
  await check('after one change it stops listening until asked again, and misses nothing', async () => {
    const before = touchCount(root)
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, `f${i}`), 'x')
    await sleep(500)
    const after = touchCount(root)
    assert.notEqual(after, before)
    await sleep(300)
    const quiet = touchCount(root)
    fs.writeFileSync(path.join(root, 'deep', 'late.txt'), 'x')
    let now = quiet
    for (let i = 0; i < 40 && now === quiet; i++) {
      await sleep(50)
      now = touchCount(root)
    }
    assert.notEqual(now, quiet, 'a change after it opened again is seen')
  })
  await check('a watch begun afresh is never mistaken for no change', () => {
    const before = touchCount(root)
    closeAllTouches()
    assert.notEqual(touchCount(root), before)
  })
  await check('a network folder keeps the timer', () => {
    assert.equal(touchCount('\\\\server\\share'), -1)
  })
  await check('a folder that does not exist cannot be told about', () => {
    assert.equal(touchCount(path.join(out, 'nowhere')), -1)
  })
}

closeAllTouches()
fs.rmSync(out, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
