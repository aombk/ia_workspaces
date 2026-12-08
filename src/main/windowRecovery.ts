/**
 * A window whose page crashed or froze, brought back.
 *
 * Before, a renderer that died left a blank window with nothing to click, and
 * one that hung left a frozen one — and the way out of either was to quit,
 * which is the one thing that looked like it would lose the terminals. It does
 * not: the shells live in the session host, or in this process, never in the
 * page. A reloaded page asks for its panes again, and asking for a pane whose
 * shell is already running takes it over and rebuilds its screen (see
 * `takeOver` in `main.ts`). So a reload costs a second and loses nothing.
 *
 * A crash reloads by itself, unless the page keeps crashing — then reloading
 * would only loop, and the choice is handed to you. A hang is not reloaded
 * without asking: the page may be busy rather than stuck, and it may come
 * back. You are asked once it has been unresponsive, and the question goes
 * away by itself if it recovers.
 *
 * Idea from OpenCode's desktop app (MIT), `windows/recovery.ts`.
 */
import { dialog, type BrowserWindow } from 'electron'

/** This many crashes inside `CRASH_WINDOW_MS` and the next one asks instead of reloading. */
export const MAX_AUTO_RELOADS = 3
export const CRASH_WINDOW_MS = 5 * 60_000

/** Remembers recent crashes, to tell one crash from a crash loop. */
export class CrashLoopGuard {
  private crashes: number[] = []

  constructor(
    private readonly max = MAX_AUTO_RELOADS,
    private readonly windowMs = CRASH_WINDOW_MS
  ) {}

  /** Records a crash at `now`. True when reloading on our own is still reasonable. */
  record(now: number): boolean {
    this.crashes = this.crashes.filter((at) => now - at < this.windowMs)
    this.crashes.push(now)
    return this.crashes.length <= this.max
  }
}

type RecoverableWindow = Pick<BrowserWindow, 'isDestroyed' | 'webContents'>

/**
 * Watches one window's page for crashes and hangs. `log` gets one line per
 * event, for the app log.
 */
export function watchWindowHealth(win: RecoverableWindow & BrowserWindow, log: (line: string) => void): void {
  const guard = new CrashLoopGuard()
  let hang: AbortController | null = null

  const reload = () => {
    if (!win.isDestroyed()) win.webContents.reload()
  }

  win.webContents.on('render-process-gone', (_e, details) => {
    hang?.abort()
    hang = null
    // Closing the window or quitting ends the page on purpose.
    if (details.reason === 'clean-exit' || win.isDestroyed()) return
    log(`[window] page gone (${details.reason}, exit code ${details.exitCode})`)
    if (guard.record(Date.now())) {
      reload()
      return
    }
    void dialog
      .showMessageBox(win, {
        type: 'error',
        title: 'ia_workspaces',
        message: 'This window keeps crashing.',
        detail:
          `It stopped ${MAX_AUTO_RELOADS + 1} times in a few minutes (${details.reason}). ` +
          'Your shells and everything running in them are fine — they do not live in the window.',
        buttons: ['Reload', 'Leave it closed'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      .then(({ response }) => {
        if (response === 0) reload()
      })
  })

  win.webContents.on('unresponsive', () => {
    if (hang || win.isDestroyed()) return
    log('[window] page not responding')
    hang = new AbortController()
    const asking = hang
    void dialog
      .showMessageBox(win, {
        type: 'warning',
        title: 'ia_workspaces',
        message: 'This window is not responding.',
        detail:
          'Reloading it is safe: your shells and everything running in them carry on, ' +
          'and every pane comes back as it was.',
        buttons: ['Reload', 'Wait'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        signal: asking.signal,
      })
      .then(({ response }) => {
        if (hang === asking) hang = null
        if (asking.signal.aborted || response !== 0 || win.isDestroyed()) return
        log('[window] reloading a page that stopped responding')
        // A hung page cannot be asked to reload; ending it runs the crash path
        // above, which reloads.
        win.webContents.forcefullyCrashRenderer()
      })
  })

  win.webContents.on('responsive', () => {
    if (!hang) return
    log('[window] page responding again')
    hang.abort()
    hang = null
  })
}
