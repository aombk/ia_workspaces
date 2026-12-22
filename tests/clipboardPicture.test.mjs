// What a paste finds on the clipboard: a copied picture file, or a picture.
//
// The real part puts things on the system's clipboard, so it runs only on
// GitHub's Windows machines, never over what you have copied. It is there
// because Electron 44 replaced the whole clipboard interface.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-clip-'))
const stub = { name: 'stub', setup(b) {
  b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
  b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const clipboard = {}, nativeImage = {}' }))
} }
await build({ entryPoints: { pure: 'src/main/clipboardPicture.ts' }, bundle: true, platform: 'node', format: 'esm', outdir: out, plugins: [stub] })
const { pathsOf } = await import(pathToFileURL(path.join(out, 'pure.js')))

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

check('a list of copied files, spaces, letters and all; anything else is passed over', () => {
  const files = process.platform === 'win32' ? ['C:\\a b\\φωτο #1.png', 'D:\\x.txt'] : ['/a b/φωτο #1.png', '/x.txt']
  const list = files.map((f) => pathToFileURL(f).href)
  assert.deepEqual(pathsOf(`# a comment\r\n${list.join('\r\n')}\r\nhttps://example.com/a.png\r\n\0`), files)
  assert.deepEqual(pathsOf(''), [])
})

if (process.platform === 'win32' && process.env.GITHUB_ACTIONS) {
  const picture = path.join(out, 'φωτο a.png')
  const ps = (script) => execFileSync('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand',
    Buffer.from(`$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ${script}`, 'utf16le').toString('base64')])
  ps(`$b=New-Object Drawing.Bitmap 40,30; $b.SetPixel(1,1,[Drawing.Color]::Red); $b.Save('${picture}')`)
  await build({ stdin: { contents: `
    import { app } from 'electron'; import { clipboard } from 'electron'; import { clipboardPicture } from './src/main/clipboardPicture'
    app.whenReady().then(async () => {
      const types = (await clipboard.read()).flatMap((i) => i.types)
      const { file, image } = await clipboardPicture()
      require('fs').writeFileSync(process.env.CLIP_OUT, JSON.stringify({ types, file, size: image && image.getSize() }))
      app.exit(0)
    })`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: path.join(out, 'main.cjs') })
  const electron = createRequire(import.meta.url)('electron')
  const found = () => {
    const to = path.join(out, 'found.json')
    execFileSync(electron, [path.join(out, 'main.cjs')], { env: { ...process.env, CLIP_OUT: to }, timeout: 60_000 })
    const r = JSON.parse(fs.readFileSync(to, 'utf8'))
    console.log('    ', JSON.stringify(r))
    return r
  }
  check('a picture file copied in Explorer is that file, not its icon', () => {
    ps(`$l=New-Object Collections.Specialized.StringCollection; [void]$l.Add('${picture}'); [Windows.Forms.Clipboard]::SetFileDropList($l)`)
    assert.equal(found().file, picture)
  })
  check('a screen capture is its pixels', () => {
    ps(`[Windows.Forms.Clipboard]::SetImage([Drawing.Image]::FromFile('${picture}'))`)
    const r = found()
    assert.equal(r.file, null)
    assert.deepEqual(r.size, { width: 40, height: 30 })
  })
  check('text is no picture', () => {
    ps(`[Windows.Forms.Clipboard]::SetText('photo.png')`)
    const r = found()
    assert.deepEqual([r.file, r.size], [null, null])
  })
}

fs.rmSync(out, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
