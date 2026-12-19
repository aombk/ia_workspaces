/**
 * The only script that runs inside a browser pane's page.
 *
 * A `<webview>` guest is somebody else's web page and gets nothing from us — no
 * node, no context bridge, no way to reach the app. This is the exception, and
 * it exists for one reason: Chromium's Ctrl+scroll zoom is implemented by the
 * browser's own chrome, not by the page, so a bare `<webview>` does not zoom.
 * The wheel event is delivered to the guest and stops there, where the host has
 * no way to see it.
 *
 * The same is true of the browser's own shortcuts (Ctrl+T, Ctrl+W, Ctrl+Tab,
 * Ctrl+F, Ctrl+L, F12): a browser takes them before the page does, and here the
 * page is all that sees them. They are handed up by name on a second channel.
 *
 * So the guest forwards the gesture and does nothing else. It reports the
 * direction of a Ctrl+wheel and a Ctrl+0, and the host decides what that means
 * and applies it with `setZoomLevel`. Nothing is read out of the page, nothing
 * is written into it, and the channel carries one string in one direction.
 *
 * The exception is the pane's "point at an element" button: from that press to
 * your next click, the page is outlined under the pointer and the element you
 * click is described. See `elementPicker.ts`.
 *
 * `sendToHost` reaches only the `<webview>` element that owns this guest — it
 * cannot address the main process or another pane.
 */
import { ipcRenderer } from 'electron'
import { startPicking, stopPicking } from './elementPicker'

/** Matches the channel the pane listens on. */
const CHANNEL = 'iaw:zoom'

window.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey) return
    // The page must not also scroll, or a zoom gesture jumps the document.
    e.preventDefault()
    ipcRenderer.sendToHost(CHANNEL, e.deltaY < 0 ? 'in' : 'out')
  },
  // Not passive, because preventing the default scroll is the point.
  { passive: false, capture: true }
)

window.addEventListener(
  'keydown',
  (e) => {
    if (!e.ctrlKey) return
    // The digits a browser uses: 0 resets, +/- step. A page that wants Ctrl+0
    // for itself loses it here, which is the same trade every browser makes.
    if (e.key === '0') ipcRenderer.sendToHost(CHANNEL, 'reset')
    else if (e.key === '+' || e.key === '=') ipcRenderer.sendToHost(CHANNEL, 'in')
    else if (e.key === '-') ipcRenderer.sendToHost(CHANNEL, 'out')
    else return
    e.preventDefault()
  },
  { capture: true }
)

/** Matches the channel the pane listens on for the browser's own shortcuts. */
const SHORTCUT = 'iaw:shortcut'

// Ones a page never gets in a real browser either: taken before it sees them.
window.addEventListener(
  'keydown',
  (e) => {
    // DevTools: F12, or Ctrl+Shift+I as in Chrome.
    const devtools = (e.key === 'F12' && !e.ctrlKey && !e.metaKey && !e.altKey) || ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'i')
    if (!devtools && (!(e.ctrlKey || e.metaKey) || e.altKey)) return
    const key = e.key.toLowerCase()
    let name = ''
    if (devtools) name = 'devtools'
    else if (key === 't' && !e.shiftKey) name = 'new-tab'
    else if (key === 'w' && !e.shiftKey) name = 'close-tab'
    else if (e.key === 'Tab') name = e.shiftKey ? 'previous-tab' : 'next-tab'
    else if (key === 'l' && !e.shiftKey) name = 'address'
    else return
    e.preventDefault()
    e.stopImmediatePropagation()
    ipcRenderer.sendToHost(SHORTCUT, name)
  },
  { capture: true }
)

// A press anywhere in the page, which the host cannot see: it closes the
// pane's right-click menu, as a click outside any menu does. No position,
// no target, nothing about the page.
window.addEventListener('pointerdown', () => ipcRenderer.sendToHost('iaw:press'), { capture: true, passive: true })

// Where a right-click was, in the page's own pixels, for placing the pane's
// menu there. Electron's own report of the point is from the window's
// corner as the page last knew it, which lags when the pane's layout moves
// the page (measured: off by the tab strip's height). Only the point, and
// only for a right-click the page let through.
window.addEventListener('contextmenu', (e) => {
  if (!e.defaultPrevented) ipcRenderer.sendToHost('iaw:menu-at', e.clientX, e.clientY)
})

// Find, unless the page has a find of its own and took the key (a web app's
// editor does): then it is the page's, as in a real browser.
window.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'f') return
  e.preventDefault()
  ipcRenderer.sendToHost(SHORTCUT, 'find')
})

// The pane's button, on and off. Only the window that owns this page can send it.
ipcRenderer.on('iaw:pick', (_e, on: unknown) => {
  if (on === true) startPicking((picked) => ipcRenderer.sendToHost('iaw:picked', picked))
  else stopPicking()
})
