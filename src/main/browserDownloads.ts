/**
 * The browser pane's downloads list: what main tells the window about each
 * download from a pane's page, and the list's buttons (open, show in folder,
 * cancel), which come back here by the download's number.
 *
 * Where a download is saved is not decided here. An agent's goes straight to
 * Downloads (see `watchDownloads` in `browserDriver.ts`); yours gets the Save
 * dialog, as in any browser. This only watches.
 *
 * A download from a sign-in popup window is not listed: that window has no
 * pane to list it in. It still saves, through the dialog.
 */
import { session, shell, type DownloadItem, type WebContents } from 'electron'
import path from 'node:path'
import { IPC } from '../shared/ipc'
import { isRunnable, type BrowserDownloadAction, type BrowserDownloadInfo } from '../shared/browserTabs'

/** How often progress is sent, at most. */
const PROGRESS_MS = 250
/** Ones kept for the buttons; the oldest finished ones go first. */
const KEEP = 200

interface Tracked {
  item: DownloadItem
  host: WebContents
  info: BrowserDownloadInfo
}

const tracked = new Map<number, Tracked>()
let seq = 0
let watching = false

/** Starts watching the browser pane's session. Once is enough, for every window. */
export function watchPaneDownloads(partition: string): void {
  if (watching) return
  watching = true
  session.fromPartition(partition).on('will-download', (_e, item, contents) => {
    if (!contents || contents.getType() !== 'webview') return
    const host = contents.hostWebContents
    if (!host || host.isDestroyed()) return
    const info: BrowserDownloadInfo = {
      id: ++seq,
      guestId: contents.id,
      url: item.getURL(),
      name: item.getFilename(),
      file: '',
      state: 'progressing',
      received: 0,
      total: item.getTotalBytes(),
    }
    const entry: Tracked = { item, host, info }
    tracked.set(info.id, entry)
    trim()
    let sentAt = 0
    const send = (force: boolean): void => {
      const now = Date.now()
      const file = item.getSavePath()
      // Its place being chosen is what puts it in the list: sent at once.
      if (!force && file === info.file && now - sentAt < PROGRESS_MS) return
      sentAt = now
      if (file) {
        info.file = file
        info.name = path.basename(file)
      }
      info.received = item.getReceivedBytes()
      info.total = item.getTotalBytes()
      if (!host.isDestroyed()) host.send(IPC.onBrowserDownload, { ...info })
    }
    item.on('updated', (_ev, state) => {
      const next = state === 'interrupted' ? 'interrupted' : 'progressing'
      const changed = next !== info.state
      info.state = next
      send(changed)
    })
    item.once('done', (_ev, state) => {
      info.state = state
      send(true)
    })
    send(true)
  })
}

/** A button in the list. Only the window the download was listed in may press it. */
export function downloadAction(sender: WebContents, id: number, action: BrowserDownloadAction): void {
  const entry = tracked.get(id)
  if (!entry || entry.host !== sender) return
  const { item, info } = entry
  if (action === 'cancel') {
    if (info.state === 'progressing' || info.state === 'interrupted') item.cancel()
    return
  }
  if (info.state !== 'completed' || !info.file) return
  if (action === 'show') shell.showItemInFolder(info.file)
  else if (action === 'open' && !isRunnable(info.file)) void shell.openPath(info.file)
}

/** Drops the oldest finished ones past `KEEP`. */
function trim(): void {
  if (tracked.size <= KEEP) return
  for (const [id, entry] of tracked) {
    if (tracked.size <= KEEP) break
    if (entry.info.state !== 'progressing') tracked.delete(id)
  }
}
