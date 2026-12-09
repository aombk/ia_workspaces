/**
 * A small animated GIF writer, for `iaw browser record`.
 *
 * Written here rather than taken from a package: it is a hundred lines, and a
 * recording of a web page asks little of it. Colours go to one fixed palette
 * (6 levels of red, 7 of green, 6 of blue, and four greys), which is coarse
 * on a photo and fine on the flat colours and text of a page. Each frame
 * after the first stores only the rectangle that changed, and a frame that
 * changed nothing just makes the one before it last longer, so a page that
 * sits still costs nothing.
 *
 * Frames come in as BGRA bytes, which is what Electron's `toBitmap` gives on
 * the platforms this app runs on.
 */

/** The palette, as RGB triples: index = r * 42 + g * 6 + b, then four greys. */
export const PALETTE: Uint8Array = (() => {
  const p = new Uint8Array(256 * 3)
  let i = 0
  for (let r = 0; r < 6; r++)
    for (let g = 0; g < 7; g++)
      for (let b = 0; b < 6; b++) {
        p[i++] = Math.round((r * 255) / 5)
        p[i++] = Math.round((g * 255) / 6)
        p[i++] = Math.round((b * 255) / 5)
      }
  for (const v of [32, 96, 160, 224]) {
    p[i++] = v
    p[i++] = v
    p[i++] = v
  }
  return p
})()

/** The palette index nearest a colour, near enough. */
export function paletteIndex(r: number, g: number, b: number): number {
  return Math.round((r * 5) / 255) * 42 + Math.round((g * 6) / 255) * 6 + Math.round((b * 5) / 255)
}

/** GIF's LZW, 8-bit codes, as data sub-blocks. Follows omggif's encoder. */
export function lzw(indices: Uint8Array): Uint8Array {
  const minCodeSize = 8
  const clear = 1 << minCodeSize
  const eoi = clear + 1
  let codeSize = minCodeSize + 1
  let next = eoi + 1
  const out: number[] = []
  let cur = 0
  let shift = 0
  const emit = (code: number): void => {
    cur |= code << shift
    shift += codeSize
    while (shift >= 8) {
      out.push(cur & 0xff)
      cur >>>= 8
      shift -= 8
    }
  }
  let table = new Map<number, number>()
  emit(clear)
  let prefix = indices[0] ?? 0
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i]
    const key = (prefix << 8) | k
    const code = table.get(key)
    if (code !== undefined) {
      prefix = code
      continue
    }
    emit(prefix)
    if (next === 4096) {
      emit(clear)
      next = eoi + 1
      codeSize = minCodeSize + 1
      table = new Map()
    } else {
      if (next >= 1 << codeSize) codeSize++
      table.set(key, next++)
    }
    prefix = k
  }
  emit(prefix)
  emit(eoi)
  if (shift > 0) out.push(cur & 0xff)
  // Sub-blocks of at most 255 bytes, then the empty one that ends them.
  const blocks = new Uint8Array(out.length + Math.ceil(out.length / 255) + 2)
  let o = 0
  blocks[o++] = minCodeSize
  for (let i = 0; i < out.length; i += 255) {
    const n = Math.min(255, out.length - i)
    blocks[o++] = n
    for (let j = 0; j < n; j++) blocks[o++] = out[i + j]
  }
  blocks[o++] = 0
  return blocks.subarray(0, o)
}

interface Frame {
  x: number
  y: number
  w: number
  h: number
  data: Uint8Array
  /** Hundredths of a second. */
  delay: number
}

export class GifEncoder {
  private readonly frames: Frame[] = []
  private prev: Uint8Array | null = null
  private prevAt = 0

  constructor(
    readonly width: number,
    readonly height: number
  ) {}

  get frameCount(): number {
    return this.frames.length
  }

  /** A frame captured at `atMs`; it shows until the next one that differs. */
  addFrame(bgra: Uint8Array, atMs: number): void {
    const { width, height } = this
    const indices = new Uint8Array(width * height)
    for (let i = 0, p = 0; i < indices.length; i++, p += 4) indices[i] = paletteIndex(bgra[p + 2], bgra[p + 1], bgra[p])
    const prev = this.prev
    let x0 = 0
    let y0 = 0
    let x1 = width - 1
    let y1 = height - 1
    if (prev) {
      // The rectangle that changed; nothing changed, nothing to add.
      x0 = width
      y0 = height
      x1 = -1
      y1 = -1
      for (let y = 0; y < height; y++) {
        const row = y * width
        for (let x = 0; x < width; x++) {
          if (indices[row + x] === prev[row + x]) continue
          if (x < x0) x0 = x
          if (x > x1) x1 = x
          if (y < y0) y0 = y
          y1 = y
        }
      }
      if (x1 < 0) return
      this.frames[this.frames.length - 1].delay = centis(atMs - this.prevAt)
    }
    const w = x1 - x0 + 1
    const h = y1 - y0 + 1
    const part = new Uint8Array(w * h)
    for (let y = 0; y < h; y++) part.set(indices.subarray((y0 + y) * width + x0, (y0 + y) * width + x0 + w), y * w)
    this.frames.push({ x: x0, y: y0, w, h, data: lzw(part), delay: 10 })
    this.prev = indices
    this.prevAt = atMs
  }

  /** The file. `endMs` is when the recording stopped, for the last frame's time. */
  finish(endMs: number): Buffer {
    if (this.frames.length) this.frames[this.frames.length - 1].delay = Math.max(centis(endMs - this.prevAt), 50)
    const parts: Uint8Array[] = []
    const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff]
    parts.push(Buffer.from('GIF89a', 'ascii'))
    parts.push(Uint8Array.from([...u16(this.width), ...u16(this.height), 0xf7, 0, 0]))
    parts.push(PALETTE)
    // Loop for ever.
    parts.push(Uint8Array.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'ascii'), 0x03, 0x01, 0, 0, 0]))
    for (const f of this.frames) {
      // Disposal 1: leave it, so the next frame's rectangle draws over it.
      parts.push(Uint8Array.from([0x21, 0xf9, 0x04, 0x04, ...u16(f.delay), 0, 0]))
      parts.push(Uint8Array.from([0x2c, ...u16(f.x), ...u16(f.y), ...u16(f.w), ...u16(f.h), 0]))
      parts.push(f.data)
    }
    parts.push(Uint8Array.from([0x3b]))
    return Buffer.concat(parts)
  }
}

/** Milliseconds to the hundredths a GIF counts in; at least 2, which every viewer honours. */
function centis(ms: number): number {
  return Math.min(65535, Math.max(2, Math.round(ms / 10)))
}
