// Font files: the names written inside them, and a collection cut into
// standalone faces. Fonts are built here byte by byte, so nothing depends on
// what the machine running the tests has installed; a Windows collection is
// tried too when there is one.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-fonts-'))
const outfile = path.join(sandbox, 'fonts.mjs')
await build({ entryPoints: ['src/shared/fonts.ts'], bundle: true, platform: 'node', format: 'esm', outfile })
const { isFontPath, fontKind, splitFaces, sfntTable, woffTable, parseNames } = await import(
  'file://' + outfile.replace(/\\/g, '/')
)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

/** A `name` table: Windows English entries, plus a Mac one to be outranked. */
function nameTable(entries) {
  const recs = []
  const strings = []
  let offset = 0
  const add = (platform, encoding, language, id, bytes) => {
    recs.push([platform, encoding, language, id, bytes.length, offset])
    strings.push(bytes)
    offset += bytes.length
  }
  for (const [id, text] of Object.entries(entries)) {
    add(1, 0, 0, Number(id), Buffer.from('mac ' + text, 'latin1'))
    add(3, 1, 0x409, Number(id), Buffer.from(text, 'utf16le').swap16())
  }
  const head = Buffer.alloc(6 + recs.length * 12)
  head.writeUInt16BE(0, 0)
  head.writeUInt16BE(recs.length, 2)
  head.writeUInt16BE(head.length, 4)
  recs.forEach((r, i) => r.forEach((v, j) => head.writeUInt16BE(v, 6 + i * 12 + j * 2)))
  return Buffer.concat([head, ...strings])
}

/** An sfnt with the given tables, laid out from `base` (for a collection's offsets). */
function sfnt(tables, base = 0) {
  const tags = Object.keys(tables)
  const head = Buffer.alloc(12 + tags.length * 16)
  head.writeUInt32BE(0x00010000, 0)
  head.writeUInt16BE(tags.length, 4)
  let pos = base + head.length
  const bodies = []
  tags.forEach((tag, i) => {
    const data = tables[tag]
    head.write(tag, 12 + i * 16, 'latin1')
    head.writeUInt32BE(pos, 12 + i * 16 + 8)
    head.writeUInt32BE(data.length, 12 + i * 16 + 12)
    const padded = Buffer.alloc((data.length + 3) & ~3)
    data.copy(padded)
    bodies.push(padded)
    pos += padded.length
  })
  return Buffer.concat([head, ...bodies])
}

const regular = nameTable({ 1: 'Testa', 2: 'Regular', 4: 'Testa Regular', 5: 'Version 1.0' })
const bold = nameTable({ 1: 'Testa', 2: 'Bold', 4: 'Testa Bold', 16: 'Testa Family', 17: 'Heavy' })

console.log('Font files')
check('fonts are recognised by extension', () => {
  for (const name of ['a.ttf', 'B.OTF', 'c.ttc', 'd.woff', 'e.woff2', 'f.otc']) assert.ok(isFontPath(name), name)
  assert.ok(!isFontPath('a.txt'))
  assert.ok(!isFontPath('ttf'))
})

check('the names come from the Windows English entries', () => {
  const font = sfnt({ name: regular, glyf: Buffer.from('xyz') })
  assert.equal(fontKind(font), 'sfnt')
  const names = parseNames(sfntTable(font, 'name'))
  assert.equal(names.family, 'Testa')
  assert.equal(names.style, 'Regular')
  assert.equal(names.full, 'Testa Regular')
  assert.equal(names.version, 'Version 1.0')
})

check('the typographic family and style win over the plain ones', () => {
  const names = parseNames(bold)
  assert.equal(names.family, 'Testa Family')
  assert.equal(names.style, 'Heavy')
})

check('a single font is its own one face', () => {
  const font = sfnt({ name: regular })
  assert.deepEqual(splitFaces(font), [font])
})

check('a collection is cut into standalone faces', () => {
  const a = sfnt({ name: regular, glyf: Buffer.from('aaaa') }, 20)
  const b = sfnt({ name: bold, glyf: Buffer.from('bb') }, 20 + a.length)
  const header = Buffer.alloc(20)
  header.write('ttcf', 0, 'latin1')
  header.writeUInt32BE(0x00010000, 4)
  header.writeUInt32BE(2, 8)
  header.writeUInt32BE(20, 12)
  header.writeUInt32BE(20 + a.length, 16)
  const ttc = Buffer.concat([header, a, b])
  assert.equal(fontKind(ttc), 'ttcf')
  const faces = splitFaces(ttc)
  assert.equal(faces.length, 2)
  assert.equal(parseNames(sfntTable(faces[0], 'name')).style, 'Regular')
  assert.equal(parseNames(sfntTable(faces[1], 'name')).style, 'Heavy')
  assert.equal(Buffer.from(sfntTable(faces[1], 'glyf')).toString(), 'bb')
})

check('a WOFF table is found, and said to be compressed or not', () => {
  const woff = Buffer.alloc(44 + 20 + regular.length)
  woff.write('wOFF', 0, 'latin1')
  woff.writeUInt16BE(1, 12)
  woff.write('name', 44, 'latin1')
  woff.writeUInt32BE(64, 48)
  woff.writeUInt32BE(regular.length, 52)
  woff.writeUInt32BE(regular.length, 56)
  regular.copy(woff, 64)
  const table = woffTable(woff, 'name')
  assert.equal(table.compressed, false)
  assert.equal(parseNames(table.data).family, 'Testa')
})

check('anything else is not a font', () => {
  assert.equal(fontKind(Buffer.from('hello there, world')), null)
  assert.deepEqual(parseNames(Buffer.alloc(2)), { family: null, style: null, full: null, version: null, designer: null })
})

const sitka = 'C:/Windows/Fonts/Sitka.ttc'
if (fs.existsSync(sitka)) {
  check('a real Windows collection splits into its named faces', () => {
    const faces = splitFaces(new Uint8Array(fs.readFileSync(sitka)))
    assert.ok(faces.length >= 2)
    for (const face of faces) assert.match(parseNames(sfntTable(face, 'name')).family ?? '', /Sitka/)
  })
}

console.log(`\n${passed} checks passed`)
