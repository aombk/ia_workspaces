/**
 * Whether anything in a project folder has changed, without running git.
 *
 * The git pane used to run `git status` (two or three `git.exe`) every 2.5
 * seconds for as long as it was on screen, whether or not anything had
 * happened. Here the folder is watched instead: the operating system reports
 * every change in it, `.git` included, and the pane asks for a status only
 * when the count has moved. A quiet project costs no processes at all.
 *
 * Windows and macOS only. There, one recursive watch is a single handle; on
 * Linux it is one inotify watch per folder, which a big tree runs out of, so
 * Linux keeps the timer (`touchCount` answers -1).
 *
 * A watch nobody has asked about for a while is closed, so a pane that went
 * away without saying so does not keep a handle open for the rest of the run.
 */
import { watch, type FSWatcher } from 'node:fs'

interface Touch {
  watcher: FSWatcher | null
  count: number
  askedAt: number
}

const touches = new Map<string, Touch>()
const IDLE_MS = 60_000
let sweep: NodeJS.Timeout | null = null

/** Can this platform watch a whole tree with one handle? */
const RECURSIVE = process.platform === 'win32' || process.platform === 'darwin'

/**
 * How many changes have been seen in `root` since it was first asked about.
 *
 * -1 means "cannot tell": no recursive watching here, or the watch failed (the
 * folder is gone, or is on a drive that does not report changes). The caller
 * then polls as it always did.
 */
export function touchCount(root: string): number {
  if (!RECURSIVE || !root) return -1
  let touch = touches.get(root)
  if (!touch) {
    touch = { watcher: null, count: 0, askedAt: Date.now() }
    try {
      const t = touch
      t.watcher = watch(root, { recursive: true, persistent: false }, () => {
        t.count++
      })
      t.watcher.on('error', () => {
        t.watcher?.close()
        t.watcher = null
      })
    } catch {
      touch.watcher = null
    }
    touches.set(root, touch)
    if (!sweep) sweep = setInterval(closeIdle, IDLE_MS)
  }
  touch.askedAt = Date.now()
  return touch.watcher ? touch.count : -1
}

function closeIdle(): void {
  const now = Date.now()
  for (const [root, touch] of touches) {
    if (now - touch.askedAt < IDLE_MS) continue
    touch.watcher?.close()
    touches.delete(root)
  }
  if (!touches.size && sweep) {
    clearInterval(sweep)
    sweep = null
  }
}

/** For quitting. */
export function closeAllTouches(): void {
  for (const touch of touches.values()) touch.watcher?.close()
  touches.clear()
  if (sweep) clearInterval(sweep)
  sweep = null
}
