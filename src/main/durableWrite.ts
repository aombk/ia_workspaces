/**
 * Writing a file so that losing power does not lose the file.
 *
 * The obvious version of this is wrong in a way that looks right, and the app
 * shipped the wrong version twice. Both are worth naming, because each one
 * reads as correct until a machine actually stops.
 *
 * **Writing straight over the live file** loses everything on a crash: there is
 * a moment where the old contents are gone and the new ones are not there yet.
 *
 * **Writing to a temporary file and renaming** fixes that for a *process*
 * dying, and not at all for a machine stopping. `writeFileSync` returns when
 * the bytes reach the operating system's cache; the rename is a metadata change
 * the filesystem journals on its own schedule. The rename can therefore land
 * while the data blocks have never been written, publishing a file with the
 * right name and the right length and no contents — which reads back as NUL
 * bytes. That is not theoretical: it is how this app lost every workspace on a
 * real machine, from code whose comment said it could not happen.
 *
 * So: write to a temporary file, **flush it to the disk**, keep the version
 * being replaced, and only then rename. The flush is the part that makes the
 * rename safe, and the copy is what covers everything the flush cannot — a disk
 * that lies about flushing, a file truncated by something else, a bug in a
 * future version of this app writing something unparseable.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { copyFile, open } from 'node:fs/promises'

export interface DurableOptions {
  /**
   * Keep the version being replaced at `<file>.bak`.
   *
   * On for anything a person would miss. Off for files the app can rebuild from
   * something else, where a second copy is disk and confusion for no gain.
   */
  backup?: boolean
}

/**
 * Writes `text` to `file` so that a crash leaves either the old file or the new
 * one, never a half of either.
 *
 * Throws only if the real write fails. A backup that cannot be written is not
 * allowed to fail the save it was meant to protect — the fallback copy is worth
 * less than the thing it is a copy of.
 */
export function writeDurable(file: string, text: string, options: DurableOptions = {}): void {
  const tmp = `${file}.tmp`

  const handle = openSync(tmp, 'w')
  try {
    writeFileSync(handle, text, 'utf8')
    fsyncSync(handle)
  } finally {
    closeSync(handle)
  }

  if (options.backup) {
    try {
      // Before the rename, not after: there must be no moment with neither a
      // good live file nor a good copy of one.
      if (existsSync(file)) copyFileSync(file, `${file}.bak`)
    } catch {
      /* the save itself still matters more */
    }
  }

  renameWithRetry(tmp, file)
}

/**
 * `writeDurable` without holding up the thread while the disk catches up.
 *
 * The flush to disk is what makes the write safe and also what takes the time,
 * and on the main process that time is time terminal output waits. Here it is
 * done off the thread. `stillWanted` is asked just before the rename: a newer
 * write that has landed meanwhile (a synchronous one on quit, say) must not be
 * replaced by this older one. Resolves false when it was not wanted.
 */
export async function writeDurableAsync(
  file: string,
  text: string,
  options: DurableOptions & { stillWanted?: () => boolean } = {}
): Promise<boolean> {
  // Its own temporary name, so a synchronous write starting meanwhile cannot
  // write into the same file.
  const tmp = `${file}.async.tmp`
  const handle = await open(tmp, 'w')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  if (options.backup) {
    try {
      if (existsSync(file)) await copyFile(file, `${file}.bak`)
    } catch {
      /* the save itself still matters more */
    }
  }
  if (options.stillWanted && !options.stillWanted()) return false
  // Synchronous, and straight after the check: nothing can come between them.
  renameWithRetry(tmp, file)
  return true
}

/**
 * Windows: a virus scanner or a reader can hold the destination for a few
 * milliseconds, and the rename fails EPERM, EACCES or EBUSY. Tried again a few
 * times, briefly, before the save counts as failed. See `scrollback.ts`.
 */
function renameWithRetry(from: string, to: string): void {
  for (const wait of [20, 50, 100, 0]) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (!wait || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw err
      // Synchronous like the rest of this write: it runs on quit as well.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
    }
  }
}

/**
 * Reads a file that `writeDurable` wrote, falling back to its backup.
 *
 * `parse` is given the text and returns the value, or throws. Anything it
 * throws on is treated as damage — as is a file of nothing at all, which is
 * what a power cut leaves and which must never be mistaken for a document that
 * legitimately holds nothing. That distinction is the difference between
 * recovering from a crash and completing one.
 *
 * `onRecovered` fires when the backup was used, so a caller can put the good
 * contents back and say so.
 */
export function readDurable<T>(
  file: string,
  parse: (text: string) => T,
  onRecovered?: () => void
): T | null {
  const read = (path: string): T | null => {
    try {
      if (!existsSync(path)) return null
      const raw = readFileSync(path, 'utf8')
      if (!raw.trim()) return null
      return parse(raw)
    } catch {
      return null
    }
  }

  const live = read(file)
  if (live !== null) return live

  const backup = read(`${file}.bak`)
  if (backup !== null) onRecovered?.()
  return backup
}
