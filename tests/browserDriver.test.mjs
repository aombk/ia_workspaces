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
const { parseChord, editCommand, fillScript, freePath, electronKey, keystrokes } = createRequire(import.meta.url)(path.join(out, 'driver.js'))
await build({ entryPoints: { scripts: 'src/main/browserScripts.ts' }, bundle: true, platform: 'node', format: 'cjs', outdir: out })
const scripts = createRequire(import.meta.url)(path.join(out, 'scripts.js'))
await build({ entryPoints: { tabs: 'src/shared/browserTabs.ts' }, bundle: true, platform: 'node', format: 'cjs', outdir: out })
const { isRunnable } = createRequire(import.meta.url)(path.join(out, 'tabs.js'))

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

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
