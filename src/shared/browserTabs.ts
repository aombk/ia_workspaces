/**
 * `iaw browser tabs` and `tab`: an agent asking about a browser pane's tabs,
 * which only the window knows (see `browserPane.ts`). Main asks, the window
 * answers, matched by `id`.
 */
export type BrowserTabOp = 'list' | 'new' | 'select' | 'close'

export interface BrowserTabsRequest {
  id: number
  paneId: string
  op: BrowserTabOp
  /** `new`: where the tab starts (the pane's home page without one). */
  url?: string
  /** `select` and `close`: which tab, counting from 1. */
  index?: number
}

export interface BrowserTabInfo {
  index: number
  url: string
  title: string
  active: boolean
}

export type BrowserTabsReply = { id: number; ok: true; tabs: BrowserTabInfo[] } | { id: number; ok: false; error: string }

/**
 * A download from a browser pane's page, as main reports it to the window
 * (see `browserDownloads.ts`). Sent again on progress and when it ends.
 */
export interface BrowserDownloadInfo {
  /** Main's number for it, which the window's buttons send back. */
  id: number
  /** The page it came from, by WebContents id. */
  guestId: number
  url: string
  /** The file's name, from where it is being saved once that is chosen. */
  name: string
  /** Where it is saved; empty until the Save dialog is answered. */
  file: string
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'
  received: number
  /** 0 when the server did not say. */
  total: number
}

export type BrowserDownloadAction = 'open' | 'show' | 'cancel'

/**
 * Whether opening the file would run it rather than show it. Those get "Show
 * in folder" only: one click in a menu is not how a program you just
 * downloaded should start. Shared, so the button and main agree.
 */
export function isRunnable(name: string): boolean {
  return /\.(exe|com|scr|bat|cmd|msi|msix|appx|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|pif|cpl|reg|jar|sh|app|command|dmg|pkg|deb|rpm|appimage)$/i.test(name.trim())
}
