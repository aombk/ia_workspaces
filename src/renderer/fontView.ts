/**
 * A font file, drawn from its own bytes: the reader pane's view of one, and
 * the images pane's preview of one selected in the tree.
 *
 * Each face is loaded under a family name of ours (`iaw-font-N`) and drawn
 * only by that name, so an installed font with the same name can never stand
 * in for it: what is on screen is the file. Synthesis is off, so a face the
 * file lacks is not faked by slanting or thickening another. A character the
 * font has no glyph for still falls back to a system font, as anywhere in a
 * browser. `shared/fonts.ts` reads the names and cuts collections apart.
 */
import { backend } from '../backend'
import { fontKind, parseNames, sfntTable, splitFaces, woffTable, type FontNames } from '../shared/fonts'

/** Every face loaded in this window gets a family name of its own. */
let fontLoads = 0

const SAMPLE = 'The quick brown fox jumps over the lazy dog'
const SIZES = [12, 16, 24, 36, 48, 72]
const GLYPHS = [
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  'abcdefghijklmnopqrstuvwxyz',
  '0123456789 !?&@#%*()[]{}/\\<>+=-_.,:;\'"',
  'ÀÉÎÕÜ àéîõü ßæøåç ÆØÅ € £ ¥ © ® ™ — – … « » “ ” ‘ ’',
]

/** The `name` table of a face, wherever its format keeps it. Null for WOFF2. */
async function namesOf(face: Uint8Array): Promise<FontNames | null> {
  const kind = fontKind(face)
  if (kind === 'sfnt') {
    const table = sfntTable(face, 'name')
    return table ? parseNames(table) : null
  }
  if (kind === 'woff') {
    const table = woffTable(face, 'name')
    if (!table) return null
    if (!table.compressed) return parseNames(table.data)
    const stream = new Blob([table.data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'))
    return parseNames(new Uint8Array(await new Response(stream).arrayBuffer()))
  }
  return null
}

export class FontView {
  readonly element: HTMLDivElement
  /** Faces added to the document, to take out again. */
  private fonts: FontFace[] = []
  private token = 0
  private shown = ''

  constructor() {
    this.element = document.createElement('div')
    this.element.className = 'font-view'
  }

  /** The file `path`; a second call for the same file does nothing unless `again`. */
  async show(path: string, again = false): Promise<void> {
    if (path === this.shown && !again) return
    this.shown = path
    const token = ++this.token
    this.clear()
    const bytes = await backend().readFontBytes(path)
    if (token !== this.token) return
    if (!bytes) return this.fail('This font file could not be read (it may be missing, or past 64 MB).')
    const raw = new Uint8Array(bytes)
    if (!fontKind(raw)) return this.fail('This is not a font file that can be shown.')

    const faces: { family: string; names: FontNames | null }[] = []
    const loaded: FontFace[] = []
    for (const data of splitFaces(raw)) {
      const family = `iaw-font-${++fontLoads}`
      const face = new FontFace(family, data.slice().buffer as ArrayBuffer)
      try {
        await face.load()
      } catch {
        continue
      }
      loaded.push(face)
      faces.push({ family, names: await namesOf(data).catch(() => null) })
    }
    if (token !== this.token) return
    for (const face of loaded) document.fonts.add(face)
    this.fonts = loaded
    if (!faces.length) return this.fail('This font would not load: the file is damaged, or a format the engine does not take.')
    this.draw(faces)
  }

  private draw(faces: { family: string; names: FontNames | null }[]): void {
    const input = document.createElement('input')
    input.className = 'font-sample-input'
    input.value = SAMPLE
    input.placeholder = 'Type to try it out'
    input.spellcheck = false
    this.element.appendChild(input)
    const samples: HTMLElement[] = []

    if (faces.length > 1) {
      const count = document.createElement('div')
      count.className = 'font-count'
      count.textContent = `${faces.length} faces in this file`
      this.element.appendChild(count)
    }

    faces.forEach(({ family, names }, i) => {
      const block = document.createElement('section')
      block.className = 'font-face'
      const title = document.createElement('h2')
      title.className = 'font-name'
      title.textContent = names?.full || [names?.family, names?.style].filter(Boolean).join(' ') || `Face ${i + 1}`
      block.appendChild(title)
      const meta = [names?.family && `Family: ${names.family}`, names?.style && `Style: ${names.style}`, names?.version, names?.designer && `By ${names.designer}`]
        .filter(Boolean)
        .join(' · ')
      if (meta) {
        const line = document.createElement('div')
        line.className = 'font-meta'
        line.textContent = meta
        block.appendChild(line)
      }
      const inFace = (el: HTMLElement) => {
        el.style.fontFamily = `"${family}"`
        el.style.fontSynthesis = 'none'
        return el
      }
      for (const text of GLYPHS) {
        const glyphs = inFace(document.createElement('div'))
        glyphs.className = 'font-glyphs'
        glyphs.textContent = text
        block.appendChild(glyphs)
      }
      for (const size of SIZES) {
        const row = document.createElement('div')
        row.className = 'font-size-row'
        const label = document.createElement('span')
        label.className = 'font-size-label'
        label.textContent = String(size)
        const sample = inFace(document.createElement('span'))
        sample.className = 'font-sample'
        sample.style.fontSize = `${size}px`
        sample.textContent = SAMPLE
        samples.push(sample)
        row.append(label, sample)
        block.appendChild(row)
      }
      this.element.appendChild(block)
    })

    input.addEventListener('input', () => {
      for (const sample of samples) sample.textContent = input.value || SAMPLE
    })
  }

  private fail(message: string): void {
    this.clear()
    const problem = document.createElement('div')
    problem.className = 'reader-error'
    problem.textContent = message
    this.element.appendChild(problem)
  }

  private clear(): void {
    for (const face of this.fonts) document.fonts.delete(face)
    this.fonts = []
    this.element.replaceChildren()
  }

  /** Lets the faces go; the view can show another file after. */
  reset(): void {
    this.token++
    this.shown = ''
    this.clear()
  }
}
