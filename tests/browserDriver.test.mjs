// `iaw browser`: key chords for press, the editing command a shortcut stands
// for, and the page script fill runs. (Driving a real page needs Electron; see
// the control test for the CLI side.)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-browserdriver-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({
  entryPoints: { driver: 'src/main/browserDriver.ts', guard: 'src/main/browserGuard.ts' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir: out,
  // Not loadable outside Electron, and nothing tested here touches it.
  plugins: [
    {
      name: 'no-electron',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const webContents = {}, session = {}, app = {}, BrowserWindow = {}, shell = {}', loader: 'js' }))
      },
    },
  ],
})
const { parseChord, editCommand, fillScript, freePath, electronKey, keystrokes, matcher } = createRequire(import.meta.url)(path.join(out, 'driver.js'))
await build({ entryPoints: { scripts: 'src/main/browserScripts.ts' }, bundle: true, platform: 'node', format: 'cjs', outdir: out })
const scripts = createRequire(import.meta.url)(path.join(out, 'scripts.js'))
await build({ entryPoints: { tabs: 'src/shared/browserTabs.ts' }, bundle: true, platform: 'node', format: 'cjs', outdir: out })
const { isRunnable } = createRequire(import.meta.url)(path.join(out, 'tabs.js'))
await build({ entryPoints: { gif: 'src/main/gifEncoder.ts' }, bundle: true, platform: 'node', format: 'cjs', outdir: out })
const { GifEncoder, lzw, paletteIndex, PALETTE } = createRequire(import.meta.url)(path.join(out, 'gif.js'))
await build({ entryPoints: { devices: 'src/shared/devices.ts' }, bundle: true, platform: 'node', format: 'cjs', outdir: out })
const { device, mobileUserAgent } = createRequire(import.meta.url)(path.join(out, 'devices.js'))

/** GIF's LZW backwards, to check the encoder against: the sub-blocks in, the indices out. */
function unlzw(blocks) {
  const min = blocks[0]
  const bytes = []
  for (let i = 1; blocks[i]; i += blocks[i] + 1) bytes.push(...blocks.subarray(i + 1, i + 1 + blocks[i]))
  const clear = 1 << min, eoi = clear + 1
  let size = min + 1, table = [], prev = null, bit = 0
  const reset = () => { table = []; for (let i = 0; i < clear; i++) table[i] = [i]; table[clear] = []; table[eoi] = []; size = min + 1; prev = null }
  reset()
  const out = []
  for (;;) {
    let code = 0
    for (let b = 0; b < size; b++, bit++) code |= ((bytes[bit >> 3] >> (bit & 7)) & 1) << b
    if (code === clear) { reset(); continue }
    if (code === eoi) break
    let entry
    if (code < table.length) entry = table[code]
    else entry = [...table[prev], table[prev][0]]
    out.push(...entry)
    if (prev !== null && table.length < 4096) table.push([...table[prev], entry[0]])
    prev = code
    if (table.length === 1 << size && size < 12) size++
  }
  return out
}

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

check('a pattern is a case-blind regular expression, or plain text when it is not one', () => {
  assert.ok(matcher('api/v[0-9]')('https://x.dev/API/v2/users'))
  assert.ok(!matcher('api/v[0-9]')('https://x.dev/api/vx'))
  assert.ok(matcher('(unclosed')('a (unclosed paren'), 'not a regular expression: plain text')
  assert.ok(matcher(undefined)('anything'))
})

check('GIF LZW decodes back to what went in', () => {
  const cases = [
    Uint8Array.from([5]),
    Uint8Array.from({ length: 1000 }, () => 7),
    Uint8Array.from({ length: 20000 }, (_, i) => (i * 7919) % 256),
    Uint8Array.from({ length: 60000 }, (_, i) => (i % 97) ^ (i >> 9)),
  ]
  for (const c of cases) assert.deepEqual(unlzw(lzw(c)), [...c], `length ${c.length}`)
})

check('a recording keeps changed rectangles only, and a still page adds no frames', () => {
  assert.equal(PALETTE.length, 768)
  const red = paletteIndex(255, 0, 0)
  assert.deepEqual([...PALETTE.subarray(red * 3, red * 3 + 3)], [255, 0, 0])
  const w = 20, h = 10
  const frame = (paint) => { const b = new Uint8Array(w * h * 4).fill(255); paint(b); return b }
  const gif = new GifEncoder(w, h)
  gif.addFrame(frame(() => {}), 0)
  gif.addFrame(frame(() => {}), 250)
  assert.equal(gif.frameCount, 1, 'the same picture again is not a frame')
  gif.addFrame(frame((b) => { const p = (3 * w + 5) * 4; b[p] = 0; b[p + 1] = 0; b[p + 2] = 255 }), 500)
  assert.equal(gif.frameCount, 2)
  const file = gif.finish(1500)
  assert.equal(file.subarray(0, 6).toString(), 'GIF89a')
  assert.equal(file.at(-1), 0x3b)
  // The second image: a 1x1 rectangle at (5, 3), shown after 0.5 s.
  const second = file.lastIndexOf(0x2c, file.length - 2)
  assert.deepEqual([...file.subarray(second + 1, second + 9)], [5, 0, 3, 0, 1, 0, 1, 0])
  const gce = file.lastIndexOf(0xf9, second)
  assert.equal(file[gce + 3] | (file[gce + 4] << 8), 100, 'the last frame lasts until the stop: 1 s')
})

check('devices by name, and the user agent a phone or tablet sends', () => {
  assert.deepEqual([device('Phone').width, device(' tablet ').mobile, device('desktop').width], [390, true, 1920])
  assert.equal(device('watch'), undefined)
  const desk = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Electron/43.0.0 Safari/537.36'
  assert.equal(mobileUserAgent(desk, true), 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36')
  assert.equal(mobileUserAgent(desk, false), 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 'a tablet does not say Mobile')
})

check('a downloaded program is not opened from the list', () => {
  for (const name of ['setup.exe', 'run.BAT', 'x.ps1', 'a.msi', 'tool.js', 'link.lnk ']) assert.ok(isRunnable(name), name)
  for (const name of ['photo.png', 'doc.pdf', 'notes.txt', 'archive.zip', 'model.blend', 'exe']) assert.ok(!isRunnable(name), name)
})

check('single keys stay as they were', () => {
  assert.deepEqual(parseChord('Enter'), { key: 'Enter', modifiers: [] })
  assert.deepEqual(parseChord('a'), { key: 'a', modifiers: [] })
  assert.deepEqual(parseChord('ArrowDown'), { key: 'ArrowDown', modifiers: [] })
})

check('modifier chords, in any spelling', () => {
  for (const k of ['Control+a', 'Ctrl+a', 'ctrl+a', 'CTRL+a']) assert.deepEqual(parseChord(k), { key: 'a', modifiers: ['control'] }, k)
  assert.deepEqual(parseChord('Ctrl+Shift+Tab'), { key: 'Tab', modifiers: ['control', 'shift'] })
  assert.deepEqual(parseChord('Cmd+v'), { key: 'v', modifiers: ['meta'] })
  assert.deepEqual(parseChord('Alt+F4'), { key: 'F4', modifiers: ['alt'] })
  assert.deepEqual(parseChord('Ctrl++'), { key: '+', modifiers: ['control'] })
})

check('not a key', () => {
  for (const k of ['', 'Hyper+a', 'Ctrl+', 'a b', 'Ctrl+thisiswaytoolongforakey']) assert.equal(parseChord(k), null, k)
})

check('shortcuts that are editing commands', () => {
  const cmd = (k) => editCommand(parseChord(k))
  assert.equal(cmd('Ctrl+a'), 'selectAll')
  assert.equal(cmd('Cmd+c'), 'copy')
  assert.equal(cmd('Ctrl+x'), 'cut')
  assert.equal(cmd('Ctrl+v'), 'paste')
  assert.equal(cmd('Ctrl+z'), 'undo')
  assert.equal(cmd('Ctrl+Shift+z'), 'redo')
  assert.equal(cmd('Ctrl+y'), 'redo')
  assert.equal(cmd('Ctrl+Alt+a'), null)
  assert.equal(cmd('Ctrl+Shift+a'), null)
  assert.equal(cmd('a'), null)
  assert.equal(cmd('Alt+v'), null)
})

check('fill uses the element’s own value setter, never the input one by type', () => {
  const script = fillScript('document.querySelector("#x")', 'it\'s "quoted"\n')
  assert.doesNotMatch(script, /instanceof/)
  assert.doesNotMatch(script, /HTMLInputElement\.prototype/)
  assert.match(script, /Object\.getPrototypeOf\(el\)/)
  assert.match(script, /execCommand\('insertText'/)
  assert.ok(script.includes(JSON.stringify('it\'s "quoted"\n')), 'text goes in JSON-quoted')
  new Function(script) // it parses
})

check('upload finds the file field behind a styled button', () => {
  const script = scripts.markFileFieldScript(scripts.finder('3'), 'tok', 2)
  assert.match(script, /el\.control/, 'a label stands for its field')
  assert.match(script, /querySelectorAll\('input\[type=file\]'\)/, 'or the one field in the box around it')
  new Function(script)
})

check('every page script parses, and looks inside shadow roots', () => {
  const find = scripts.finder(undefined, 'a[href="x"]')
  assert.match(find, /__iaw\.first\("a\[href=\\"x\\"\]"\)/, 'the selector goes in JSON-quoted')
  assert.equal(scripts.finder('7; alert(1)', undefined), null, 'a ref is a number or nothing')
  for (const s of [
    scripts.hasScript(find),
    scripts.snapshotScript(0, 400),
    scripts.textScript,
    scripts.pointScript(find),
    scripts.pointScript(find, false),
    scripts.scriptClickScript(find),
    scripts.frameOffsetFromInside,
    scripts.childFrameOffsets,
    scripts.fillScript(find, 'x'),
    scripts.focusScript(find),
    scripts.markedFileFieldExpression('tok'),
  ]) {
    new Function(s)
    assert.match(s, /shadowRoot/)
  }
})

check('a download the agent caused gets a free name in Downloads', () => {
  const taken = new Set([path.join('D', 'report.zip'), path.join('D', 'report (2).zip')])
  assert.equal(freePath('D', 'report.zip', (p) => taken.has(p)), path.join('D', 'report (3).zip'))
  assert.equal(freePath('D', 'new.zip', (p) => taken.has(p)), path.join('D', 'new.zip'))
  assert.equal(freePath('D', '../../evil.exe', () => false), path.join('D', 'evil.exe'), 'never outside the folder')
  assert.equal(freePath('D', 'a:b?.txt', () => false), path.join('D', 'a_b_.txt'))
})

check('popups: a new tab opens in the pane, a popup gets a window, anything else nothing', () => {
  const { popupPolicy } = createRequire(import.meta.url)(path.join(out, 'guard.js'))
  assert.equal(popupPolicy({ url: 'https://a.test/x', disposition: 'foreground-tab' }), 'same-pane')
  assert.equal(popupPolicy({ url: 'https://a.test/x', disposition: 'background-tab' }), 'same-pane')
  assert.equal(popupPolicy({ url: 'https://accounts.test/signin', disposition: 'new-window' }), 'popup')
  assert.equal(popupPolicy({ url: 'about:blank', disposition: 'new-window' }), 'popup')
  assert.equal(popupPolicy({ url: 'about:blank', disposition: 'foreground-tab' }), 'deny')
  assert.equal(popupPolicy({ url: 'file:///C:/Windows/win.ini', disposition: 'new-window' }), 'deny')
  assert.equal(popupPolicy({ url: 'vscode://x', disposition: 'foreground-tab' }), 'deny')
})

check('arrow keys go to Electron by its own names', () => {
  assert.equal(electronKey('ArrowDown'), 'Down')
  assert.equal(electronKey('ArrowLeft'), 'Left')
  assert.equal(electronKey('Enter'), 'Enter')
  assert.equal(electronKey('a'), 'a')
})

check('typing key by key: Shift for capitals, Enter for a new line, the rest as characters', () => {
  assert.deepEqual(keystrokes('a').map((k) => [k.type, k.keyCode, k.modifiers.join()]), [['keyDown', 'a', ''], ['char', 'a', ''], ['keyUp', 'a', '']])
  assert.deepEqual(keystrokes('B')[0].modifiers, ['shift'])
  assert.deepEqual(keystrokes('?')[0].modifiers, [])
  assert.deepEqual(keystrokes('é'), [{ type: 'char', keyCode: 'é', modifiers: [] }])
  assert.deepEqual(keystrokes('\n').map((k) => k.keyCode), ['Enter', '\r', 'Enter'])
  assert.deepEqual(keystrokes('\r'), [])
})

console.log(`browserDriver: ${passed} passed`)
