/**
 * The small panel that says an agent is using this computer, with Stop on it.
 *
 * Up from the first thing it does until a few seconds after the last, on top
 * of everything, and left out of screenshots so it neither hides what is under
 * it nor puts itself in the agent's picture. It never takes the keyboard.
 */
import { BrowserWindow, screen } from 'electron'

/** How long it stays after the last action. */
const LINGER_MS = 8000

const WIDTH = 420
const HEIGHT = 44

export class ScreenPanel {
  private win: BrowserWindow | null = null
  private timer: NodeJS.Timeout | null = null
  private paneId = ''

  constructor(private readonly onStop: (paneId: string) => void) {}

  show(paneId: string, name: string): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.hide(), LINGER_MS)
    if (this.win && !this.win.isDestroyed() && this.paneId === paneId) return
    this.close()
    this.paneId = paneId
    const area = screen.getPrimaryDisplay().workArea
    const win = new BrowserWindow({
      x: Math.round(area.x + (area.width - WIDTH) / 2),
      y: area.y + 8,
      width: WIDTH,
      height: HEIGHT,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      backgroundColor: '#1c1c1c',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    this.win = win
    win.setAlwaysOnTop(true, 'screen-saver')
    win.setContentProtection(true)
    // The page has one thing to say, and its title is how it says it: no
    // preload and no channel into the app for a window that needs neither.
    win.on('page-title-updated', (_e, title) => {
      if (title === 'stop') this.onStop(paneId)
    })
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.showInactive()
    })
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(panelPage(name)))
  }

  /** Takes it down: Stop was pressed, the time is up, or the app is closing. */
  hide(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.close()
  }

  private close(): void {
    const win = this.win
    this.win = null
    if (win && !win.isDestroyed()) win.destroy()
  }
}

function panelPage(name: string): string {
  const safe = name.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
  return `<!doctype html><meta charset="utf-8"><title>panel</title><style>
body{margin:0;height:100vh;box-sizing:border-box;display:flex;align-items:center;gap:10px;padding:0 8px 0 14px;
border:1px solid #d1a45f;background:#1c1c1c;color:#dcdcdc;font:13px 'Segoe UI',system-ui,sans-serif;user-select:none;cursor:default}
span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
button{border:0;border-radius:4px;padding:5px 14px;background:#d16a63;color:#fff;font:inherit;font-weight:600;cursor:pointer}
</style><span>An agent is using this computer: ${safe}</span><button onclick="document.title='stop'">Stop</button>`
}
