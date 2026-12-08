/**
 * How many panes need you, drawn over the taskbar button: a red disc with
 * 1 to 9, then "9+".
 *
 * Flashing says *something* happened and stops once you look; the count stays
 * until the panes are answered, and tells two from ten at a glance. Windows has
 * no badge API, only an overlay icon, so the disc is drawn here, in plain
 * JavaScript, at the display's scale — no image files to ship or keep in step.
 *
 * Adapted from OpenCode's desktop app (MIT), `taskbar-badge.ts` and
 * `taskbar-badge-icon.ts`.
 */
import { nativeImage, screen, type BrowserWindow, type NativeImage } from 'electron'

type BadgeWindow = Pick<BrowserWindow, 'isDestroyed' | 'getBounds' | 'setOverlayIcon'>

interface Shown {
  count: number
  scale: number
}

/** What each window shows, so a repeat makes no shell call at all. */
const shown = new WeakMap<BadgeWindow, Shown>()
const icons = new Map<string, NativeImage>()

/** Shows `count` over the window's taskbar button; 0 clears it. Windows only. */
export function setTaskbarBadge(win: BadgeWindow | null | undefined, count: number): void {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return
  const last = shown.get(win)
  if (count <= 0) {
    if (!last) return
    shown.delete(win)
    win.setOverlayIcon(null, '')
    return
  }
  const scale = Math.max(1, screen.getDisplayMatching(win.getBounds()).scaleFactor)
  // Any change of count is drawn, even 12 to 15 under the same "9+": the
  // description is what a screen reader says, and it should be the real number.
  if (last && last.count === count && last.scale === scale) return
  shown.set(win, { count, scale })
  const description = count === 1 ? '1 pane needs you' : `${count} panes need you`
  win.setOverlayIcon(badgeIcon(Math.min(count, 10), Math.round(16 * scale)), description)
}

/** Draws the badge again after the window moved, in case that display has another scale. */
export function refreshTaskbarBadge(win: BadgeWindow): void {
  const last = shown.get(win)
  if (!last) return
  shown.delete(win)
  setTaskbarBadge(win, last.count)
}

function badgeIcon(glyph: number, size: number): NativeImage {
  const key = `${glyph}@${size}`
  const cached = icons.get(key)
  if (cached) return cached
  const bitmap = renderBadgeBitmap(glyph, size)
  const icon = nativeImage.createFromBitmap(bitmap.buffer, {
    width: bitmap.width,
    height: bitmap.height,
    scaleFactor: bitmap.width / 16,
  })
  icons.set(key, icon)
  return icon
}

// Windows 11's critical red, #C42B1C, under a white count.
const DISC = { r: 0xc4, g: 0x2b, b: 0x1c }

/** 5×7 digits for 1 to 9, and a smaller "9+" for ten or more. */
const GLYPHS: readonly (readonly string[])[] = [
  [],
  ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  ['.###.', '#...#', '....#', '..##.', '.#...', '#....', '#####'],
  ['.###.', '#...#', '....#', '..##.', '....#', '#...#', '.###.'],
  ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  ['.###.', '#....', '####.', '#...#', '#...#', '#...#', '.###.'],
  ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
  ['.##.....', '#..#..#.', '.###.###', '...#..#.', '.##.....'],
]

/**
 * A square, premultiplied-BGRA bitmap of the badge at `size` physical pixels —
 * the layout `nativeImage.createFromBitmap` expects on Windows.
 */
export function renderBadgeBitmap(count: number, size: number): { width: number; height: number; buffer: Buffer } {
  const clamped = Math.min(Math.max(1, Math.floor(count)), 10)
  const dimension = Math.max(16, Math.round(size))
  const glyph = GLYPHS[clamped]
  const rows = glyph.length
  const cols = glyph[0].length
  const glyphHeight = dimension * (clamped >= 10 ? 0.48 : 0.62)
  const cell = glyphHeight / rows
  const originX = (dimension - cell * cols) / 2
  const originY = (dimension - glyphHeight) / 2
  const radius = dimension / 2
  const buffer = Buffer.alloc(dimension * dimension * 4)

  // 4×4 supersampling keeps the digits crisp at 16, 20, 24 and 32 pixels.
  const samples = 4
  for (let y = 0; y < dimension; y++) {
    for (let x = 0; x < dimension; x++) {
      const disc = Math.max(0, Math.min(1, radius - Math.hypot(x + 0.5 - radius, y + 0.5 - radius)))
      let hits = 0
      for (let sy = 0; sy < samples; sy++) {
        const row = Math.floor((y + (sy + 0.5) / samples - originY) / cell)
        if (row < 0 || row >= rows) continue
        for (let sx = 0; sx < samples; sx++) {
          const col = Math.floor((x + (sx + 0.5) / samples - originX) / cell)
          if (col >= 0 && col < cols && glyph[row][col] === '#') hits++
        }
      }
      const ink = hits / (samples * samples)
      const mix = (channel: number) => Math.round((channel * (1 - ink) + 255 * ink) * disc)
      const offset = (y * dimension + x) * 4
      buffer[offset] = mix(DISC.b)
      buffer[offset + 1] = mix(DISC.g)
      buffer[offset + 2] = mix(DISC.r)
      buffer[offset + 3] = Math.round(disc * 255)
    }
  }
  return { width: dimension, height: dimension, buffer }
}
