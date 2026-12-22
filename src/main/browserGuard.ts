/**
 * What a web page in the browser pane is allowed to do.
 *
 * The pane shows arbitrary sites, and Electron's default answer to every
 * permission a page asks for is yes — silently, with no prompt anywhere. In
 * an app whose clipboard routinely holds tokens and passwords copied out of
 * terminals, "any site may read the clipboard whenever it has focus" is the
 * sharpest of those, but the list went on: camera and microphone once the OS
 * had granted them to the app, location, notifications, and launching any
 * program registered for a URL scheme (`vscode:`, `ms-msdt:`, …) on a click.
 *
 * So the browser session answers no, except to the two things an ordinary page
 * needs to work and that cannot reach anything: going fullscreen, and writing
 * (never reading) the clipboard from a copy button.
 *
 * ## The webview itself
 *
 * A `<webview>` is configured by attributes the renderer sets, and a renderer
 * that had been compromised could set different ones — Node integration in the
 * guest, a preload of its choosing. `will-attach-webview` is where main gets
 * the final say, and it pins the guest to exactly what `browserView.ts` asks
 * for: our one guest preload or none, no Node, isolated, sandboxed, and only
 * web addresses to load.
 */
import { session, webContents, type BrowserWindow, type WebContents, type HandlerDetails, type WindowOpenHandlerResponse } from 'electron'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { IPC } from '../shared/ipc'
import { watchPaneDownloads } from './browserDownloads'

/** `tab` (guestId, url): a pane's page asked for a new tab. The driver listens, to tell the agent. */
export const newTabRequests = new EventEmitter()

/** The partition `browserView.ts` gives every browser pane. */
export const BROWSER_PARTITION = 'persist:browser'

/** The only permissions a page in the pane is granted. */
const ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write'])

/** Web addresses only: no `file:`, no `data:`, no app scheme. */
function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' || url === 'about:blank'
  } catch {
    return false
  }
}

/**
 * What a page asking for a new window gets. Exported for the tests.
 *
 * - Not a web address: nothing.
 * - A link meant for a new tab (`target=_blank`, a middle click): it opens in
 *   the same pane, which is the one place the pane has to show it.
 * - A popup (`window.open` with a size, how sign-in with Google, GitHub and
 *   payment pages work): a small window of its own, which the page that opened
 *   it can talk to, as sign-in needs. It is held to the same rules as the
 *   pane: same session, no Node, sandboxed, web addresses only.
 */
export function popupPolicy(details: Pick<HandlerDetails, 'url' | 'disposition'>): 'deny' | 'same-pane' | 'popup' {
  // A popup opened empty and pointed somewhere after, as some sign-in code does.
  if (details.url === 'about:blank') return details.disposition === 'new-window' ? 'popup' : 'deny'
  if (!isWebUrl(details.url)) return 'deny'
  return details.disposition === 'new-window' ? 'popup' : 'same-pane'
}

/** Rules for a page that may open windows: the pane's guest, or a popup it opened. */
function guardOpener(contents: WebContents): void {
  // A page cannot leave the web either: navigating to a `file:` path or an
  // app scheme from a link or a script is refused, the same rule the address
  // bar already applies to what is typed into it.
  contents.on('will-navigate', (e, url) => {
    if (!isWebUrl(url)) e.preventDefault()
  })
  contents.setWindowOpenHandler((details): WindowOpenHandlerResponse => {
    const policy = popupPolicy(details)
    if (policy === 'same-pane') {
      // A pane's page: a tab of its own in that pane, which the window draws.
      const host = contents.getType() === 'webview' ? contents.hostWebContents : null
      if (host && !host.isDestroyed()) {
        host.send(IPC.onBrowserNewTab, { guestId: contents.id, url: details.url, background: details.disposition === 'background-tab' })
        newTabRequests.emit('tab', contents.id, details.url)
        return { action: 'deny' }
      }
      // A popup window's page has no tabs: the page goes there instead.
      // After this answer: loaded from inside the handler, it is cancelled
      // along with the window that was denied (measured).
      setImmediate(() => {
        if (!contents.isDestroyed()) void contents.loadURL(details.url).catch(() => undefined)
      })
      return { action: 'deny' }
    }
    if (policy === 'deny') return { action: 'deny' }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 520,
        height: 680,
        autoHideMenuBar: true,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
      },
    }
  })
  contents.on('did-create-window', (popup) => guardOpener(popup.webContents))
}

/**
 * The page menu's Copy image. A `<webview>` has no `copyImageAt` of its own,
 * only its WebContents does, so the window asks here — and only about a
 * guest of its own.
 */
export function copyGuestImage(host: WebContents, guestId: number, x: number, y: number): void {
  const guest = webContents.fromId(guestId)
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== host) return
  guest.copyImageAt(Math.round(x), Math.round(y))
}

/**
 * A picture of one element of a window's own guest, with a little around it so
 * it can be seen in its place. Null when there is nothing to see.
 */
export async function guestPicture(host: WebContents, guestId: number, rect: { x: number; y: number; width: number; height: number }): Promise<Buffer | null> {
  const guest = webContents.fromId(guestId)
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== host) return null
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return null
  const zoom = guest.getZoomFactor()
  const around = 24
  const x = Math.max(0, Math.floor((rect.x - around) * zoom))
  const y = Math.max(0, Math.floor((rect.y - around) * zoom))
  const width = Math.min(8000, Math.ceil((rect.x + rect.width + around) * zoom) - x)
  const height = Math.min(8000, Math.ceil((rect.y + rect.height + around) * zoom) - y)
  if (width < 1 || height < 1) return null
  // A page that is not being drawn never answers.
  const image = await Promise.race([guest.capturePage({ x, y, width, height }).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 4000))])
  return image && !image.isEmpty() ? image.toPNG() : null
}

/** Exported for the tests: the permission decision on its own. */
export function allowBrowserPermission(permission: string): boolean {
  return ALLOWED.has(permission)
}

/**
 * Applies the rules to the browser session and to webviews in `win`.
 *
 * `guestPreload` is the absolute path of the one preload a guest may have.
 */
export function guardBrowserPane(win: BrowserWindow, guestPreload: string): void {
  const browser = session.fromPartition(BROWSER_PARTITION)
  watchPaneDownloads(BROWSER_PARTITION)
  browser.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(allowBrowserPermission(permission))
  })
  // The synchronous form, which pages use to ask "do I already have it" — a
  // page told yes here skips the request entirely.
  browser.setPermissionCheckHandler((_contents, permission) => allowBrowserPermission(permission))

  win.webContents.on('will-attach-webview', (event, prefs, params) => {
    // Whatever the attributes said, these are what a guest runs with.
    prefs.nodeIntegration = false
    prefs.nodeIntegrationInSubFrames = false
    prefs.contextIsolation = true
    prefs.sandbox = true
    prefs.webSecurity = true
    // Our guest preload, or nothing. Compared as resolved paths: the renderer
    // hands over a file URL and Electron converts it, so the spelling differs
    // while the file is the same.
    if (prefs.preload && path.resolve(prefs.preload) !== path.resolve(guestPreload)) delete prefs.preload
    if (params.src && !isWebUrl(params.src)) event.preventDefault()
  })

  win.webContents.on('did-attach-webview', (_event, guest: WebContents) => guardOpener(guest))
}
