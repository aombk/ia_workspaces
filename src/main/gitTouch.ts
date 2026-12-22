/**
 * Whether anything in a project folder has changed, without running git.
 *
 * The git pane used to run `git status` (two or three `git.exe`) every 2.5
 * seconds for as long as it was on screen, whether or not anything had
 * happened. Here the folder is watched instead, `.git` included, and the pane
 * asks for a status only when the count has moved. A quiet project costs no
 * processes at all.
 *
 * **The watch closes at the first change it sees**, and opens again when the
 * pane next asks. One change is all there is to know, and hearing about the
 * rest is dear: on Windows each event costs about half a millisecond of this
 * thread, the one that passes on every terminal's output, and a build writing
 * eight thousand files kept it busy for all but a moment of the build.
 *
 * Windows and macOS only. There, one recursive watch is a single handle; on
 * Linux it is one inotify watch per folder, which a big tree runs out of, so
 * Linux keeps the timer (`touchCount` answers -1). So does a network folder or
 * one inside WSL, which may not report changes at all.
 *
 * A watch nobody has asked about for a few seconds is closed: while it is open
 * Windows refuses to rename the folders above it.
 */
import { watch, type FSWatcher } from 'node:fs'

interface Touch {
  /** Null once a change was seen, until the next time it is asked about. */
  watcher: FSWatcher | null
  count: number
  askedAt: number
}

const touches = new Map<string, Touch>()
/** Never the same twice, so a watch begun afresh cannot look like "no change". */
let changes = 0
const IDLE_MS = 10_000
let sweep: NodeJS.Timeout | null = null

/** Can this platform watch a whole tree with one handle? */
const RECURSIVE = process.platform === 'win32' || process.platform === 'darwin'

/**
 * A number that is different from last time if `root` may have changed since.
 *
 * -1 means "cannot tell": no recursive watching here, or the watch failed (the
 * folder is gone). The caller then polls as it always did.
 */
export function touchCount(root: string): number {
  if (!RECURSIVE || !root || /^[\\/]{2}/.test(root)) return -1
  let touch = touches.get(root)
  if (!touch) {
    touch = { watcher: null, count: ++changes, askedAt: 0 }
    touches.set(root, touch)
    sweep ??= setInterval(closeIdle, IDLE_MS / 2)
    sweep.unref?.()
  }
  touch.askedAt = Date.now()
  if (!touch.watcher && !arm(root, touch)) {
    touches.delete(root)
    return -1
  }
  return touch.count
}

/** Watches for the next change. Before the answer goes out, so nothing after it is missed. */
function arm(root: string, touch: Touch): boolean {
  try {
    const watcher = watch(root, { recursive: true, persistent: false })
    const seen = (): void => {
      if (touch.watcher !== watcher) return
      touch.watcher = null
      touch.count = ++changes
      watcher.close()
    }
    watcher.on('change', seen)
    watcher.on('error', seen)
    touch.watcher = watcher
    return true
  } catch {
    return false
  }
}

function closeIdle(): void {
  const now = Date.now()
  for (const [root, touch] of touches) {
    if (now - touch.askedAt < IDLE_MS) continue
    touch.watcher?.close()
    touches.delete(root)
  }
  if (!touches.size) stopSweep()
}

function stopSweep(): void {
  if (sweep) clearInterval(sweep)
  sweep = null
}

/** For the tests: lets go of everything at once. */
export function closeAllTouches(): void {
  for (const touch of touches.values()) touch.watcher?.close()
  touches.clear()
  stopSweep()
}
