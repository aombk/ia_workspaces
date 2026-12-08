/**
 * Desktop notifications, kept by pane: a new one replaces that pane's last,
 * and answering the pane takes its notification out of the Action Center.
 *
 * Before, every alert made a notification and let go of it. Three questions
 * from one agent left three toasts in the Action Center, and all of them were
 * still there after you had answered the pane in the app — stale "needs you"
 * that had to be cleared by hand.
 *
 * Holding the reference is also what keeps it working: Electron can only
 * close a notification it still has, and one nothing refers to can be
 * collected and lose its click handler (electron#32260). Idea from OpenCode's
 * desktop app (MIT), `notifications/index.ts`.
 */

/** The part of Electron's `Notification` this needs. */
export interface PaneNotification {
  show(): void
  close(): void
  on(event: 'close' | 'click', listener: () => void): unknown
}

/** More than this many panes with a notification up, and the oldest goes. */
const MAX_KEPT = 40

export class PaneNotifications {
  private readonly byPane = new Map<string, PaneNotification>()

  /** Shows `notification` for `paneId`, closing the one that pane had up. */
  show(paneId: string, notification: PaneNotification): void {
    this.dismiss(paneId)
    this.byPane.set(paneId, notification)
    // Closed by the person, or by Windows when it expires from the Action
    // Center: forget it, unless it has already been replaced.
    notification.on('close', () => {
      if (this.byPane.get(paneId) === notification) this.byPane.delete(paneId)
    })
    if (this.byPane.size > MAX_KEPT) {
      const oldest = this.byPane.keys().next().value
      if (oldest !== undefined) this.dismiss(oldest)
    }
    notification.show()
  }

  /** The pane was answered or looked at: its notification has nothing left to say. */
  dismiss(paneId: string): void {
    const notification = this.byPane.get(paneId)
    if (!notification) return
    this.byPane.delete(paneId)
    try {
      notification.close()
    } catch {
      /* already gone; nothing to take down */
    }
  }

  get size(): number {
    return this.byPane.size
  }
}
