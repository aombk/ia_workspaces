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
