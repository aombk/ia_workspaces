/**
 * Font files, shown from their own bytes.
 *
 * The reader pane draws a font by loading the file's bytes into a `FontFace`
 * under a family name of ours, never the font's own: asked for by its real
 * name, the engine would happily draw an installed font of the same name
 * instead, and the pane would show the system's copy rather than the file.
 * (That is what Windows' own font viewer gets wrong.)
 *
 * What is here is the little reading that loading cannot do for us: the
 * names written inside the file, and the faces of a collection (`.ttc`), which
 * the engine would load only the first of, cut out one per face.
 */
import { extensionOf } from './editorModes'

export const FONT_EXTENSIONS = ['ttf', 'otf', 'ttc', 'otc', 'woff', 'woff2'] as const

export function isFontPath(path: string): boolean {
  // A file called just `ttf` is not one; `extensionOf` reads a bare name as all extension.
  return /\.[^.\\/]+$/.test(path) && (FONT_EXTENSIONS as readonly string[]).includes(extensionOf(path))
}

export interface FontNames {
  family: string | null
  style: string | null
  full: string | null
  version: string | null
  designer: string | null
}

const tagAt = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3])
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength)

/** `sfnt` for a TrueType/OpenType font, `ttcf`, `wOFF`, `wOF2`, or null. */
export function fontKind(b: Uint8Array): 'sfnt' | 'ttcf' | 'woff' | 'woff2' | null {
  if (b.length < 12) return null
  const tag = tagAt(b, 0)
  if (tag === 'ttcf') return 'ttcf'
  if (tag === 'wOFF') return 'woff'
  if (tag === 'wOF2') return 'woff2'
  if (tag === 'OTTO' || tag === 'true' || tag === 'typ1' || (b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0)) return 'sfnt'
  return null
}

/**
 * One standalone font per face of a collection; any other file is its own
 * single face. A face is cut out by copying the tables it lists after a header
 * of its own; tables the faces share are simply copied into each.
 */
export function splitFaces(b: Uint8Array): Uint8Array[] {
  if (fontKind(b) !== 'ttcf') return [b]
  const d = view(b)
  const count = d.getUint32(8)
  const faces: Uint8Array[] = []
  for (let i = 0; i < count && 12 + i * 4 + 4 <= b.length; i++) {
    const at = d.getUint32(12 + i * 4)
    try {
      faces.push(cutFace(b, at))
    } catch {
      // A face that does not add up is left out rather than failing the rest.
    }
  }
  return faces
}

function cutFace(b: Uint8Array, at: number): Uint8Array {
  const d = view(b)
  const numTables = d.getUint16(at + 4)
  const tables: { tag: number; sum: number; data: Uint8Array }[] = []
  for (let t = 0; t < numTables; t++) {
    const rec = at + 12 + t * 16
    const offset = d.getUint32(rec + 8)
    const length = d.getUint32(rec + 12)
    if (offset + length > b.length) throw new Error('table past the end')
    tables.push({ tag: d.getUint32(rec), sum: d.getUint32(rec + 4), data: b.subarray(offset, offset + length) })
  }
  const head = 12 + numTables * 16
  const size = tables.reduce((n, t) => n + ((t.data.length + 3) & ~3), head)
  const out = new Uint8Array(size)
  const o = view(out)
  out.set(b.subarray(at, at + 12), 0)
  let pos = head
  tables.forEach((t, i) => {
    const rec = 12 + i * 16
    o.setUint32(rec, t.tag)
    o.setUint32(rec + 4, t.sum)
    o.setUint32(rec + 8, pos)
    o.setUint32(rec + 12, t.data.length)
    out.set(t.data, pos)
    pos += (t.data.length + 3) & ~3
  })
  return out
}

/** A table of a TrueType/OpenType font, or null. */
export function sfntTable(b: Uint8Array, tag: string): Uint8Array | null {
  if (fontKind(b) !== 'sfnt') return null
  const d = view(b)
  const n = d.getUint16(4)
  for (let t = 0; t < n; t++) {
    const rec = 12 + t * 16
    if (rec + 16 > b.length) return null
    if (tagAt(b, rec) !== tag) continue
    const offset = d.getUint32(rec + 8)
    const length = d.getUint32(rec + 12)
    return offset + length <= b.length ? b.subarray(offset, offset + length) : null
  }
  return null
}

/** A table of a WOFF (1) file, and whether it is still zlib-compressed. */
export function woffTable(b: Uint8Array, tag: string): { data: Uint8Array; compressed: boolean } | null {
  if (fontKind(b) !== 'woff') return null
  const d = view(b)
  const n = d.getUint16(12)
  for (let t = 0; t < n; t++) {
    const rec = 44 + t * 20
    if (rec + 20 > b.length) return null
    if (tagAt(b, rec) !== tag) continue
    const offset = d.getUint32(rec + 4)
    const compLength = d.getUint32(rec + 8)
    const origLength = d.getUint32(rec + 12)
    if (offset + compLength > b.length) return null
    return { data: b.subarray(offset, offset + compLength), compressed: compLength < origLength }
  }
  return null
}

/**
 * The names in a `name` table: the typographic family and style where given
 * (they group a big family properly), else the ordinary ones. English on
 * Windows first, then any Windows entry, then Mac, then Unicode.
 */
export function parseNames(table: Uint8Array): FontNames {
  const names: FontNames = { family: null, style: null, full: null, version: null, designer: null }
  if (table.length < 6) return names
  const d = view(table)
  const count = d.getUint16(2)
  const strings = d.getUint16(4)
  const best = new Map<number, { rank: number; text: string }>()
  for (let i = 0; i < count; i++) {
    const rec = 6 + i * 12
    if (rec + 12 > table.length) break
    const platform = d.getUint16(rec)
    const encoding = d.getUint16(rec + 2)
    const language = d.getUint16(rec + 4)
    const id = d.getUint16(rec + 6)
    const length = d.getUint16(rec + 8)
    const offset = strings + d.getUint16(rec + 10)
    if (offset + length > table.length) continue
    let rank: number
    if (platform === 3 && (encoding === 1 || encoding === 10)) rank = language === 0x409 ? 0 : 1
    else if (platform === 1 && encoding === 0) rank = language === 0 ? 2 : 3
    else if (platform === 0) rank = 4
    else continue
    const held = best.get(id)
    if (held && held.rank <= rank) continue
    const raw = table.subarray(offset, offset + length)
    const text = platform === 1 ? latin1(raw) : utf16be(raw)
    if (text.trim()) best.set(id, { rank, text: text.trim() })
  }
  const get = (id: number) => best.get(id)?.text ?? null
  names.family = get(16) ?? get(1)
  names.style = get(17) ?? get(2)
  names.full = get(4)
  names.version = get(5)
  names.designer = get(9)
  return names
}

function utf16be(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1])
  return s
}

function latin1(b: Uint8Array): string {
  let s = ''
  for (const c of b) s += String.fromCharCode(c)
  return s
}
