/**
 * What the clipboard is offering as a picture, and by which of two routes.
 *
 * A copied *file* is judged by its name and answered with its path, never with
 * the picture beside it. Both macOS and Windows put the file's *icon* up as the
 * picture for a file copy, so reading the pixels gets a grey PNG document
 * however good the screenshot was — which bit twice: once here, and once in the
 * agent that was handed the keystroke and read the same icon for itself.
 *
 * The pixels are believed only when there is no file at all. That is the
 * screen-capture case, where they are the only copy of the thing and there is
 * no path anybody could paste instead.
 *
 * Copying a file also puts its display name up as plain text, which is why
 * pasting a screenshot once typed `Screenshot 2026-08-25 at 9.20.21 PM` into a
 * pane: whoever asked for text got an answer, and stopped looking.
 */
import { clipboard, nativeImage, type ClipboardItem } from 'electron'
import { fileURLToPath } from 'node:url'

/** Files worth treating as a picture. */
export const PICTURE_FILE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|avif)$/i

/** Every system's list of copied files: `CF_HDROP`, `NSFilenamesPboardType`, `text/uri-list`. */
const FILES = 'text/uri-list'
/** Formats of the system's own that name a file, for a copy that comes without the list. */
const WINDOWS_FILE = 'electron application/osclipboard;format="FileNameW"'
const MAC_FILE = 'electron application/osclipboard;format="public.file-url"'

async function bytes(item: ClipboardItem, type: string): Promise<Buffer | null> {
  if (!item.types.includes(type)) return null
  try {
    return Buffer.from(await (await item.getType(type) as Blob).arrayBuffer())
  } catch {
    // Something else was copied while this was being read.
    return null
  }
}

/** `file://` addresses, one a line, as paths. Anything else on a line is passed over. */
export function pathsOf(list: string): string[] {
  const out: string[] = []
  for (const line of list.replace(/\0+$/, '').split(/\r?\n/)) {
    if (!/^file:/i.test(line.trim())) continue
    try {
      out.push(fileURLToPath(line.trim()))
    } catch {
      // A host this system cannot name a path on.
    }
  }
  return out
}

async function files(items: readonly ClipboardItem[]): Promise<string[]> {
  const out: string[] = []
  for (const item of items) {
    for (const type of [FILES, MAC_FILE]) {
      const list = await bytes(item, type)
      if (list) out.push(...pathsOf(list.toString('utf8')))
    }
    const wide = (await bytes(item, WINDOWS_FILE))?.toString('ucs2').replace(/\0+$/, '').trim()
    if (wide) out.push(wide)
  }
  return out
}

/** A picture file that was copied, or else the picture itself. Neither when there is none. */
export async function clipboardPicture(): Promise<{ file: string | null; image: Electron.NativeImage | null }> {
  const items = await clipboard.read().catch(() => [])
  const file = (await files(items)).find((f) => PICTURE_FILE.test(f))
  if (file) return { file, image: null }
  for (const item of items) {
    for (const type of ['image/png', 'image/jpeg']) {
      const data = await bytes(item, type)
      const image = data && nativeImage.createFromBuffer(data)
      if (image && !image.isEmpty()) return { file: null, image }
    }
  }
  return { file: null, image: null }
}
