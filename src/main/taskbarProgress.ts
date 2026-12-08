/**
 * The agents' state, as the taskbar button's progress bar.
 *
 * Red and full while any pane is blocked on you, moving while any agent works,
 * nothing otherwise. It is the one place the whole app's state shows with the
 * window minimised or behind another, and it needs no count — the badge has
 * that.
 *
 * Windows draws it on the taskbar button, macOS on the Dock icon, and Linux
 * only on Unity; elsewhere Electron's call does nothing.
 */
import type { BrowserWindow } from 'electron'
import type { PaneAgentState } from '../shared/types'

export type TaskbarProgress = 'blocked' | 'working' | 'none'

export function taskbarProgressFor(states: readonly Pick<PaneAgentState, 'state'>[]): TaskbarProgress {
  if (states.some((s) => s.state === 'blocked')) return 'blocked'
  if (states.some((s) => s.state === 'working')) return 'working'
  return 'none'
}

type ProgressWindow = Pick<BrowserWindow, 'isDestroyed' | 'setProgressBar'>

/** What each window shows, so a status that changes nothing makes no call. */
const shown = new WeakMap<ProgressWindow, TaskbarProgress>()

export function setTaskbarProgress(win: ProgressWindow | null | undefined, progress: TaskbarProgress): void {
  if (!win || win.isDestroyed()) return
  if ((shown.get(win) ?? 'none') === progress) return
  shown.set(win, progress)
  if (progress === 'blocked') win.setProgressBar(1, { mode: 'error' })
  else if (progress === 'working') win.setProgressBar(1, { mode: 'indeterminate' })
  else win.setProgressBar(-1, { mode: 'none' })
}
