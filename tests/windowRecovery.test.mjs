// A window whose page crashed or froze: reloaded on a crash, asked about on a
// hang, and asked rather than looped when it keeps crashing. Electron is
// stubbed; the window is an event emitter that writes down what it was told.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-windowrecovery-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({
  entryPoints: { recovery: 'src/main/windowRecovery.ts' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
  plugins: [
    {
      name: 'no-electron',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const dialog = { showMessageBox: (...a) => globalThis.__dialog(...a) }',
        }))
      },
    },
  ],
})
const R = await import(`file://${out}/recovery.js`)

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}
const tick = () => new Promise((r) => setTimeout(r, 0))

/** A window, a page, and a dialog that answers what it is told to. */
function fixture(answer = 0) {
  const calls = []
  const webContents = new EventEmitter()
  webContents.reload = () => calls.push('reload')
  webContents.forcefullyCrashRenderer = () => {
    calls.push('crash')
    webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 })
  }
  const win = { webContents, isDestroyed: () => false }
  const asked = []
  globalThis.__dialog = (_win, opts) => {
    asked.push(opts)
    calls.push(`ask:${opts.message}`)
    if (opts.signal) {
      return new Promise((resolve) => {
        opts.signal.addEventListener('abort', () => resolve({ response: opts.cancelId }))
        if (answer !== null) setTimeout(() => resolve({ response: answer }), 0)
      })
    }
    return Promise.resolve({ response: answer })
  }
  R.watchWindowHealth(win, () => {})
  return { webContents, calls, asked }
}

await check('a crash reloads the page, a clean exit does not', async () => {
  const { webContents, calls } = fixture()
  webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 3 })
  webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
  assert.deepEqual(calls, ['reload'])
})

await check('a crash loop asks instead of reloading a fourth time', async () => {
  const { webContents, calls } = fixture(0)
  for (let i = 0; i < 4; i++) webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 3 })
  await tick()
  assert.deepEqual(calls, ['reload', 'reload', 'reload', 'ask:This window keeps crashing.', 'reload'])
})

await check('a hang asks; Reload ends the page and the crash path reloads it', async () => {
  const { webContents, calls } = fixture(0)
  webContents.emit('unresponsive')
  webContents.emit('unresponsive')
  await tick()
  await tick()
  assert.deepEqual(calls, ['ask:This window is not responding.', 'crash', 'reload'])
})

await check('a page that recovers takes the question away, and nothing is reloaded', async () => {
  const { webContents, calls } = fixture(null)
  webContents.emit('unresponsive')
  webContents.emit('responsive')
  await tick()
  assert.deepEqual(calls, ['ask:This window is not responding.'])
})

await check('the crash guard forgets crashes older than its window', () => {
  const guard = new R.CrashLoopGuard(1, 1000)
  assert.equal(guard.record(0), true)
  assert.equal(guard.record(500), false)
  assert.equal(guard.record(2000), true)
})

console.log(`\n${passed} checks passed`)
