// The taskbar button: the count badge drawn over it, and the bar under it.
//
// Bundled with esbuild so the real TypeScript runs, like every other suite.
// Electron is stubbed: the drawing and the decisions are plain code, and the
// window is a recorder.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-taskbar-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({
  entryPoints: {
    badge: 'src/main/taskbarBadge.ts',
    progress: 'src/main/taskbarProgress.ts',
    notes: 'src/main/paneNotifications.ts',
  },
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
          contents:
            'export const nativeImage = { createFromBitmap: (buffer, o) => ({ buffer, ...o }) }\n' +
            'export const screen = { getDisplayMatching: () => ({ scaleFactor: globalThis.__scale ?? 1 }) }',
        }))
      },
    },
  ],
})
const B = await import(`file://${out}/badge.js`)
const P = await import(`file://${out}/progress.js`)
const N = await import(`file://${out}/notes.js`)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

const at = (bmp, x, y) => {
  const o = (y * bmp.width + x) * 4
  return { b: bmp.buffer[o], g: bmp.buffer[o + 1], r: bmp.buffer[o + 2], a: bmp.buffer[o + 3] }
}

check('the badge is a red disc on a clear square, with white ink in it', () => {
  for (const size of [16, 24, 32]) {
    const bmp = B.renderBadgeBitmap(3, size)
    assert.equal(bmp.width, size)
    assert.equal(bmp.buffer.length, size * size * 4)
    assert.equal(at(bmp, 0, 0).a, 0, 'corners are transparent')
    const edge = at(bmp, Math.floor(size / 2), 1)
    assert.deepEqual(edge, { b: 0x1c, g: 0x2b, r: 0xc4, a: 255 }, 'the rim is the red, untouched by the digit')
    let white = 0
    for (let i = 0; i < bmp.buffer.length; i += 4) if (bmp.buffer[i] === 255 && bmp.buffer[i + 2] === 255) white++
    assert.ok(white > 0, 'the digit is drawn')
  }
})

check('premultiplied: no channel is ever brighter than its alpha', () => {
  const bmp = B.renderBadgeBitmap(10, 24)
  for (let i = 0; i < bmp.buffer.length; i += 4) {
    const a = bmp.buffer[i + 3]
    assert.ok(bmp.buffer[i] <= a && bmp.buffer[i + 1] <= a && bmp.buffer[i + 2] <= a)
  }
})

/** A window that writes down every overlay and bar it is given. */
function recorder() {
  const calls = []
  return {
    calls,
    isDestroyed: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    setOverlayIcon: (icon, text) => calls.push(['overlay', icon ? icon.width : null, text]),
    setProgressBar: (n, o) => calls.push(['bar', n, o.mode]),
  }
}

const win32 = (fn) => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    fn()
  } finally {
    Object.defineProperty(process, 'platform', real)
  }
}

check('the badge is drawn once per change, at the display scale, and cleared at zero', () =>
  win32(() => {
    const win = recorder()
    B.setTaskbarBadge(win, 0)
    assert.deepEqual(win.calls, [], 'nothing to clear on a fresh window')
    B.setTaskbarBadge(win, 2)
    B.setTaskbarBadge(win, 2)
    assert.deepEqual(win.calls, [['overlay', 16, '2 panes need you']])
    B.setTaskbarBadge(win, 12)
    B.setTaskbarBadge(win, 15)
    assert.deepEqual(win.calls.at(-1), ['overlay', 16, '15 panes need you'], 'still 9+, but the real number is said')
    globalThis.__scale = 1.5
    B.refreshTaskbarBadge(win)
    assert.deepEqual(win.calls.at(-1), ['overlay', 24, '15 panes need you'], 'moved to a 150% display')
    globalThis.__scale = 1
    B.setTaskbarBadge(win, 0)
    assert.deepEqual(win.calls.at(-1), ['overlay', null, ''])
  })
)

check('the bar: blocked beats working beats nothing', () => {
  assert.equal(P.taskbarProgressFor([{ state: 'working' }, { state: 'blocked' }, { state: 'idle' }]), 'blocked')
  assert.equal(P.taskbarProgressFor([{ state: 'idle' }, { state: 'working' }]), 'working')
  assert.equal(P.taskbarProgressFor([{ state: 'idle' }, { state: 'unknown' }]), 'none')
  assert.equal(P.taskbarProgressFor([]), 'none')
})

check('the bar is set only when it changes', () => {
  const win = recorder()
  P.setTaskbarProgress(win, 'none')
  P.setTaskbarProgress(win, 'working')
  P.setTaskbarProgress(win, 'working')
  P.setTaskbarProgress(win, 'blocked')
  P.setTaskbarProgress(win, 'none')
  assert.deepEqual(win.calls, [
    ['bar', 1, 'indeterminate'],
    ['bar', 1, 'error'],
    ['bar', -1, 'none'],
  ])
})

// Desktop notifications, one per pane, taken down when the pane is answered.
check('a pane keeps one notification, and answering it takes it down', () => {
  const log = []
  const note = (name) => {
    const handlers = {}
    return {
      show: () => log.push(['show', name]),
      close: () => {
        log.push(['close', name])
        handlers.close?.()
      },
      on: (event, fn) => (handlers[event] = fn),
    }
  }
  const notes = new N.PaneNotifications()
  notes.show('p1', note('a'))
  notes.show('p1', note('b'))
  notes.show('p2', note('c'))
  assert.equal(notes.size, 2)
  notes.dismiss('p1')
  notes.dismiss('p1')
  assert.deepEqual(log, [['show', 'a'], ['close', 'a'], ['show', 'b'], ['show', 'c'], ['close', 'b']])
  assert.equal(notes.size, 1)
})

console.log(`\n${passed} checks passed`)
