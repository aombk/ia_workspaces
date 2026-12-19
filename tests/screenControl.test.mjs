// `iaw screen`: where a click lands, which keys a name means, and above all
// what is refused. The helper that touches the real screen is replaced, so
// nothing here looks at or moves anything.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-screen-'))
const outfile = path.join(sandbox, 'screen.mjs')
await build({ entryPoints: ['src/main/screenControl.ts'], bundle: true, platform: 'node', format: 'esm', outfile })
const { ScreenControl, pictureSize, toDesktop, pidAt, findWindow, keyCodes, asciiJson } = await import(
  'file://' + outfile.replace(/\\/g, '/')
)

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}

const APP = 1
const win = (hwnd, pid, title, x = 0, y = 0, w = 800, h = 600) => ({
  hwnd: String(hwnd), pid, title, app: `app${pid}`, x, y, w, h, minimized: false, front: false,
})

/** A desktop of windows, front to back, that records what was done to it. */
function desktop(windows, { still = true, admin = [] } = {}) {
  const did = []
  const used = []
  const control = new ScreenControl({ dataDir: sandbox, isOurs: (w) => w.pid === APP, onUse: (p) => used.push(p) })
  const at = (x, y) => windows.find((w) => x >= w.x && y >= w.y && x < w.x + w.w && y < w.y + w.h) ?? null
  control.call = async (r) => {
    if (r.op === 'windows') return { windows: windows.map((w, i) => ({ ...w, front: i === 0 })), displays: [{ x: 0, y: 0, w: 3200, h: 1800, primary: true }] }
    if (r.op === 'stack') return windows.map((w) => [w.x, w.y, w.x + w.w, w.y + w.h, w.pid])
    if (r.op === 'front') return windows[0] ?? null
    if (r.op === 'at') return at(r.x, r.y)
    if (r.op === 'reach') return !admin.includes(r.pid)
    if (r.op === 'turn') return still
    if (r.op === 'focus') {
      windows.unshift(...windows.splice(windows.findIndex((w) => w.hwnd === r.hwnd), 1))
      return true
    }
    did.push(r)
    return r.op === 'type' ? r.text.length : true
  }
  return { control, did, used, windows }
}
const shot = { action: 'screenshot', out: path.join(sandbox, 'x.png') }

console.log('Screen control')

await check('a picture is shrunk to fit and a click on it lands in the same place', () => {
  assert.deepEqual(pictureSize(3200, 1800), { ow: 1600, oh: 900 })
  assert.deepEqual(pictureSize(800, 600), { ow: 800, oh: 600 })
  const view = { x: -1920, y: -300, w: 1920, h: 1080, ow: 960, oh: 540 }
  assert.deepEqual(toDesktop(view, 0, 0), { x: -1919, y: -299 })
  assert.deepEqual(toDesktop(view, 959, 539), { x: -1, y: 779 })
  assert.equal(toDesktop(view, 960, 10), null)
  assert.equal(toDesktop(view, -1, 10), null)
  assert.equal(toDesktop(view, NaN, 10), null)
})

await check('keys by name', () => {
  assert.deepEqual(keyCodes('Ctrl+Shift+S'), [0x11, 0x10, 0x53])
  assert.deepEqual(keyCodes('f5'), [0x74])
  assert.deepEqual(keyCodes('enter'), [0x0d])
  assert.equal(keyCodes('ctrl+nonsense'), null)
  assert.equal(keyCodes('constructor'), null)
  assert.equal(keyCodes(''), null)
})

await check('a window by exact title before part of one, and by program', () => {
  const all = [win(1, 5, 'Notes - old'), win(2, 6, 'Notes')]
  assert.equal(findWindow(all, 'notes').hwnd, '2')
  assert.equal(findWindow(all, 'old').hwnd, '1')
  assert.equal(findWindow(all, 'app6.exe').hwnd, '2')
  assert.equal(findWindow(all, ' '), undefined)
})

await check('text reaches the helper as ASCII and comes out the same', () => {
  const text = 'καλημέρα 😀 "q"\n'
  const line = asciiJson({ text })
  assert.match(line, /^[\x20-\x7e]+$/)
  assert.equal(JSON.parse(line).text, text)
})

await check('a click needs a screenshot, and goes through scaled', async () => {
  const d = desktop([win(1, 5, 'Paint', 0, 0, 3200, 1800)])
  assert.match((await d.control.run('p', { action: 'click', x: 10, y: 10 })).error, /screenshot first/)
  const s = await d.control.run('p', shot)
  assert.equal(s.data.width, 1600)
  assert.equal((await d.control.run('p', { action: 'click', x: 100, y: 50 })).ok, true)
  assert.deepEqual(d.did.at(-1), { op: 'click', x: 201, y: 101, button: 'left', times: 1, pid: 5 })
  assert.match((await d.control.run('p', { action: 'click', x: 1600, y: 5 })).error, /outside the last screenshot/)
  // One pane's screenshot is not another's.
  assert.match((await d.control.run('q', { action: 'click', x: 10, y: 10 })).error, /screenshot first/)
})

await check('a window that came up since the screenshot is never clicked', async () => {
  const d = desktop([win(1, 5, 'Paint')])
  await d.control.run('p', { ...shot, window: 'Paint' })
  d.windows.unshift(win(2, 6, 'My letter'))
  const before = d.did.length
  for (const c of [{ action: 'click' }, { action: 'scroll' }, { action: 'drag', toX: 20, toY: 20 }]) {
    assert.match((await d.control.run('p', { ...c, x: 10, y: 10 })).error, /another window is there now/)
  }
  assert.equal(d.did.length, before)
  assert.equal(pidAt([[0, 0, 10, 10, 7]], 10, 5), 0)
})

await check('typing goes only to the window last used, and only while it is in front', async () => {
  const d = desktop([win(1, 5, 'Paint'), win(2, 6, 'My letter', 900, 0)])
  assert.match((await d.control.run('p', { action: 'type', text: 'x' })).error, /say where/)
  await d.control.run('p', shot)
  assert.equal((await d.control.run('p', { action: 'type', text: 'x' })).ok, true)
  d.windows.reverse()
  const before = d.did.length
  assert.match((await d.control.run('p', { action: 'type', text: 'x' })).error, /"My letter" is in front now/)
  assert.match((await d.control.run('p', { action: 'press', key: 'delete' })).error, /"My letter" is in front now/)
  assert.equal(d.did.length, before)
  // Named, it is brought to the front first.
  assert.equal((await d.control.run('p', { action: 'type', text: 'x', window: 'paint' })).ok, true)
})

await check('this app is never clicked, typed into or brought up', async () => {
  const d = desktop([win(1, APP, 'ia_workspaces')])
  await d.control.run('p', shot)
  const before = d.did.length
  assert.match((await d.control.run('p', { action: 'click', x: 10, y: 10 })).error, /ia_workspaces itself/)
  assert.match((await d.control.run('p', { action: 'type', text: 'y' })).error, /ia_workspaces itself/)
  assert.match((await d.control.run('p', { action: 'press', key: 'enter' })).error, /ia_workspaces itself/)
  assert.match((await d.control.run('p', { action: 'focus', window: 'ia_workspaces' })).error, /no window matches/)
  assert.equal(d.did.length, before)
})

await check('nothing is done while the person is at the mouse, or to an administrator window', async () => {
  const busy = desktop([win(1, 5, 'Paint')], { still: false })
  await busy.control.run('p', shot)
  assert.match((await busy.control.run('p', { action: 'click', x: 1, y: 1 })).error, /using the mouse/)
  const admin = desktop([win(1, 5, 'Regedit')], { admin: [5] })
  await admin.control.run('p', shot)
  assert.match((await admin.control.run('p', { action: 'click', x: 1, y: 1 })).error, /administrator/)
})

await check('Stop drops what was waiting, and the next screenshot starts afresh', async () => {
  const d = desktop([win(1, 5, 'Paint')])
  await d.control.run('p', shot)
  const waiting = [d.control.run('p', { action: 'click', x: 1, y: 1 }), d.control.run('p', { action: 'type', text: 'x' })]
  d.control.stop('p')
  for (const r of await Promise.all(waiting)) assert.match(r.error, /stopped by the person/)
  assert.ok(!d.did.some((r) => r.op === 'click' || r.op === 'type'))
  assert.match((await d.control.run('p', { action: 'click', x: 1, y: 1 })).error, /screenshot first/)
})

console.log(`\n${passed} checks passed`)
