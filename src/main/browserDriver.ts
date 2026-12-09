/**
 * Lets an agent drive a browser pane: open a page, read it, click, fill a
 * field, type, press keys, hover, drag, scroll, upload files, wait for
 * something to show up, answer the page's dialogs, see what the console said,
 * take a screenshot.
 *
 * `iaw browser …` from a terminal pane reaches here. The page itself lives in
 * the window's `<webview>`, but its WebContents is a main-process object, so
 * everything is done from this side: the renderer only says which WebContents
 * belongs to which pane (`bind`), and is checked when it does.
 *
 * Reaching into a browser pane is one pane acting on another, and the browser
 * may be signed in to things, so it asks you first like `iaw send` does (see
 * `CROSS_PANE`).
 *
 * ## Finding things
 *
 * Elements are named by a short ref from the last `snapshot` (`click --ref 7`)
 * or by a CSS selector. A ref is an attribute the snapshot put on the element,
 * so it stays put while the page does and simply stops matching when the page
 * changes; a new snapshot gives new ones. The page scripts (`browserScripts.ts`)
 * look inside web components' shadow roots, and each frame of the page, from
 * another site or not, is asked in turn: one numbering runs through them all.
 *
 * ## The mouse and the keyboard
 *
 * Clicks, hovers, drags and scrolls are real input, sent through the page's
 * DevTools protocol at the element's place on screen: the page sees the
 * pointer move, press and let go, as it does for a person, and something
 * covering the element gets the click instead, as it would for a person (then
 * the click is done by script, and the answer says what was in the way).
 *
 * ## Dialogs
 *
 * While an agent's command runs, and for a few seconds after, the protocol is
 * attached, and an alert, confirm or prompt the page opens is held for the
 * agent to answer (`dialog --accept`), instead of stopping everything behind
 * a window it cannot see. Kept that short on purpose: outside it the pane is
 * yours, and a dialog you cause there is yours to answer as usual. A held
 * dialog nobody answers within a minute is dismissed, as Cancel would.
 */
import { app, BrowserWindow, webContents, type DownloadItem, type Session, type WebContents, type WebFrameMain } from 'electron'
import { existsSync } from 'node:fs'
import { writeFile, mkdir, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { IPC } from '../shared/ipc'
import type { BrowserTabOp, BrowserTabsReply } from '../shared/browserTabs'
import { newTabRequests } from './browserGuard'
import { GifEncoder } from './gifEncoder'
import { emulate, emulation, reapply } from './browserEmulation'
import { DEVICES, device } from '../shared/devices'
import {
  finder,
  hasScript,
  snapshotScript,
  textScript,
  pointScript,
  rectScript,
  scriptClickScript,
  frameOffsetFromInside,
  childFrameOffsets,
  fillScript,
  focusScript,
  markFileFieldScript,
  markedFileFieldExpression,
} from './browserScripts'

export { fillScript } from './browserScripts'

export interface BrowserCommand {
  action:
    | 'open'
    | 'text'
    | 'snapshot'
    | 'click'
    | 'hover'
    | 'drag'
    | 'scroll'
    | 'fill'
    | 'type'
    | 'press'
    | 'upload'
    | 'wait'
    | 'dialog'
    | 'console'
    | 'screenshot'
    | 'back'
    | 'reload'
    | 'close'
    | 'downloads'
    | 'tabs'
    | 'tab'
    | 'eval'
    | 'network'
    | 'find'
    | 'viewport'
    | 'record'
  url?: string
  ref?: string
  selector?: string
  text?: string
  key?: string
  out?: string
  errors?: boolean
  /** Absolute paths, for `upload`. */
  files?: string[]
  /** `upload` by dropping the files on the element, for a drop zone with no file field. */
  drop?: boolean
  /** `drag` to this element, or by `dx`/`dy`. */
  toRef?: string
  toSelector?: string
  /** CSS pixels, for `drag` and `scroll`. */
  dx?: number
  dy?: number
  /** `click` twice. */
  double?: boolean
  /** `wait` for what is named to go away instead. */
  gone?: boolean
  /** `wait` this many milliseconds, or at most this many seconds (`timeout`). */
  ms?: number
  timeout?: number
  /** `dialog`: true accepts, false dismisses. */
  accept?: boolean
  /** `screenshot` of the whole page, not just what shows. */
  full?: boolean
  /** Act on the newest popup window the pane's page opened, not the pane. */
  popup?: boolean
  /** `tab`: what to do, and to which tab (from 1). */
  tabOp?: Exclude<BrowserTabOp, 'list'>
  index?: number
  /** `viewport`: a device preset (see `shared/devices.ts`). */
  device?: string
  /** `type` key by key (true) or all at once (false); unset, it picks (see `type`). */
  keys?: boolean
  /** `eval`: the script, run in the page as the console would. */
  js?: string
  /** `console`, `network`: only lines matching this (a regular expression, any case). */
  pattern?: string
  /** `network`: only requests that failed or got a 4xx/5xx. */
  failed?: boolean
  /** `viewport`: the page's size in CSS pixels, as a phone or not; `reset` undoes it. */
  width?: number
  height?: number
  mobile?: boolean
  reset?: boolean
  /** `record`: start or stop, and frames a second. */
  recordOp?: 'start' | 'stop'
  fps?: number
}

export type BrowserResult = { ok: true; data: unknown } | { ok: false; error: string }

interface ConsoleLine {
  level: string
  text: string
  source: string
  at: number
}

interface NetLine {
  method: string
  url: string
  /** 0 when it failed before an answer. */
  status: number
  type: string
  error?: string
  cached?: boolean
  at: number
}

interface Recording {
  wc: WebContents
  gif: GifEncoder | null
  started: number
  stopped: number
  stop: boolean
  done: Promise<void>
  frames: number
}

/**
 * A pattern from the command line, as a case-blind regular expression; text
 * that is not one is matched as plain text. Exported for the tests.
 */
export function matcher(pattern: string | undefined): (text: string) => boolean {
  if (!pattern) return () => true
  try {
    const re = new RegExp(pattern, 'i')
    return (text) => re.test(text)
  } catch {
    const lower = pattern.toLowerCase()
    return (text) => text.toLowerCase().includes(lower)
  }
}

interface Dialog {
  type: string
  message: string
  defaultPrompt?: string
}

interface Point {
  x: number
  y: number
  visible: boolean
  lands: boolean
  blocker: string
}

const MAX_CONSOLE = 300
const MAX_NETWORK = 500
const MAX_EVAL_OUT = 20_000
const EVAL_TIMEOUT_MS = 30_000
/** A recording stops itself after this long, and is kept for `record --stop`. */
const RECORD_MAX_MS = 180_000
/** A recording is scaled down to at most this wide. */
const RECORD_MAX_WIDTH = 960
const MAX_TEXT = 100_000
const MAX_ELEMENTS = 400
/** `type` goes key by key on its own up to this many characters (see `type`). */
const KEYS_AUTO_MAX = 200
const KEYS_MAX = 5000
const KEY_GAP_MS = 8
const MAX_UPLOAD_FILES = 200
const MAX_WAIT_S = 120
/** How long the protocol stays attached after the agent's last command. */
const ATTACHED_FOR_MS = 5_000
/** How long a dialog the agent caused waits for its answer before it is dismissed. */
const DIALOG_ANSWER_MS = 60_000

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * A script that has to answer soon, or is taken as `fallback`. Measured: asked
 * of a page that closes itself meanwhile (a sign-in popup on its button),
 * `executeJavaScript` never settles at all.
 */
function soon<T>(run: Promise<unknown>, fallback: T, ms = 2000): Promise<T> {
  return Promise.race([run.then((v) => v as T, () => fallback), sleep(ms).then(() => fallback)])
}

/** Web addresses only, as the address bar allows. */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

type Modifier = 'shift' | 'control' | 'alt' | 'meta'
const MODIFIERS: Record<string, Modifier> = {
  shift: 'shift',
  ctrl: 'control',
  control: 'control',
  alt: 'alt',
  option: 'alt',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
  win: 'meta',
}

/** `Ctrl+Shift+Tab` → the key and its modifiers; null when it is not a key. */
export function parseChord(text: string): { key: string; modifiers: Modifier[] } | null {
  const parts = text.trim().split('+')
  // `Ctrl++` is Ctrl and the plus key.
  if (parts.length > 1 && parts[parts.length - 1] === '' && parts[parts.length - 2] === '') parts.splice(-2, 2, '+')
  const key = parts.pop() ?? ''
  if (!/^(?:[A-Za-z0-9]{1,16}|[^\sA-Za-z0-9])$/.test(key)) return null
  const modifiers: Modifier[] = []
  for (const p of parts) {
    const m = MODIFIERS[p.trim().toLowerCase()]
    if (!m) return null
    if (!modifiers.includes(m)) modifiers.push(m)
  }
  return { key, modifiers }
}

/**
 * The name `sendInputEvent` knows a key by, where it differs from the web's.
 * Measured: given `ArrowDown`, the page gets a keydown with no key at all.
 */
export function electronKey(key: string): string {
  return ({ ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' } as Record<string, string>)[key] ?? key
}

type Stroke = { type: 'keyDown' | 'char' | 'keyUp'; keyCode: string; modifiers: Modifier[] }

/**
 * The key events one character is typed with, as a keyboard sends them.
 * Measured: a capital needs Shift held or the page sees a small letter's key;
 * a character no US keyboard has gets a keydown with no key, so it goes in
 * as the character alone, which is what the page gets from a layout or an
 * input method that has it.
 */
export function keystrokes(ch: string): Stroke[] {
  if (ch === '\r') return []
  if (ch === '\n') return [{ type: 'keyDown', keyCode: 'Enter', modifiers: [] }, { type: 'char', keyCode: '\r', modifiers: [] }, { type: 'keyUp', keyCode: 'Enter', modifiers: [] }]
  if (ch === '\t') return [{ type: 'keyDown', keyCode: 'Tab', modifiers: [] }, { type: 'keyUp', keyCode: 'Tab', modifiers: [] }]
  if (!/^[\x20-\x7e]$/.test(ch)) return [{ type: 'char', keyCode: ch, modifiers: [] }]
  const modifiers: Modifier[] = /^[A-Z]$/.test(ch) ? ['shift'] : []
  return (['keyDown', 'char', 'keyUp'] as const).map((type) => ({ type, keyCode: ch, modifiers }))
}

type EditCommand = 'selectAll' | 'copy' | 'cut' | 'paste' | 'undo' | 'redo'

/** The editing command a shortcut stands for, Ctrl or Cmd alike. */
export function editCommand(chord: { key: string; modifiers: Modifier[] }): EditCommand | null {
  const mods = chord.modifiers.filter((m) => m !== 'shift')
  if (mods.length !== 1 || (mods[0] !== 'control' && mods[0] !== 'meta')) return null
  const shift = chord.modifiers.includes('shift')
  const k = chord.key.toLowerCase()
  if (k === 'z') return shift ? 'redo' : 'undo'
  if (shift) return null
  return ({ a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', y: 'redo' } as Record<string, EditCommand>)[k] ?? null
}

interface KeySeen {
  prevented: boolean
  focused: boolean
}

/**
 * Watches for the next key at the page's last stop (the window), so what the
 * page did with it is known. A key for a field inside a frame never reaches
 * this window; then the answer is 'frame', and nothing is sent again.
 */
const WATCH_KEY = `(() => { window.__iawKey = null;
  const a = document.activeElement; window.__iawKeyFrame = !!a && (a.tagName === 'IFRAME' || a.tagName === 'FRAME');
  addEventListener('keydown', (e) => { window.__iawKey = { prevented: e.defaultPrevented, focused: document.hasFocus() } }, { once: true }) })()`
// Measured: the key can take a few hundred milliseconds to arrive, so this
// waits for it rather than for a fixed time.
const READ_KEY = `new Promise((r) => { const t0 = Date.now();
  const tick = () => (window.__iawKeyFrame ? r('frame') : window.__iawKey || Date.now() - t0 > 1000 ? r(window.__iawKey) : setTimeout(tick, 15)); tick() })`

/** Whether a mouse press reached the frame (see `click`). */
const WATCH_PRESS = `(() => { window.__iawPress = false;
  addEventListener('pointerdown', () => { window.__iawPress = true }, { capture: true, once: true }) })()`
const READ_PRESS = `new Promise((r) => { const t0 = Date.now();
  const tick = () => (window.__iawPress || Date.now() - t0 > 400 ? r(window.__iawPress) : setTimeout(tick, 15)); tick() })`

/** A frame named for the snapshot: where it comes from, short. */
function frameLabel(frame: WebFrameMain): string {
  try {
    const u = new URL(frame.url)
    return (u.host + u.pathname).slice(0, 60)
  } catch {
    return frame.url.slice(0, 60)
  }
}

/**
 * The page's DevTools protocol, attached while an agent's command runs and let
 * go a few seconds after the last one ends (see "Dialogs" above).
 */
class Protocol {
  dialog: Dialog | null = null
  private ours = false
  private busy = 0
  private idle: NodeJS.Timeout | null = null
  private dialogTimer: NodeJS.Timeout | null = null
  private readonly dialogWaiters = new Set<(d: Dialog) => void>()
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>()

  constructor(private readonly wc: WebContents) {}

  /** Attached, and kept so for a while. False when it cannot be (another debugger has it). */
  async ensure(): Promise<boolean> {
    if (!(await this.attach())) return false
    this.busy++
    if (this.idle) clearTimeout(this.idle)
    return true
  }

  private async attach(): Promise<boolean> {
    const dbg = this.wc.debugger
    if (dbg.isAttached()) return true
    try {
      dbg.attach('1.3')
    } catch {
      return false
    }
    this.ours = true
    this.dialog = null
    dbg.on('message', this.onMessage)
    dbg.once('detach', () => {
      this.ours = false
      dbg.off('message', this.onMessage)
    })
    await dbg.sendCommand('Page.enable').catch(() => undefined)
    return true
  }

  /** Let go for a moment (see `press`); false when it cannot be, so nothing is to be resumed. */
  async pause(): Promise<boolean> {
    if (!this.ours || this.dialog || this.wc.isDestroyed()) return false
    try {
      this.wc.debugger.detach()
    } catch {
      return false
    }
    return true
  }

  async resume(): Promise<void> {
    if (!this.wc.isDestroyed()) await this.attach()
  }

  /** A command is over; let go soon after, if no other is running. */
  done(): void {
    this.busy = Math.max(0, this.busy - 1)
    if (!this.busy) this.touch()
  }

  send<T = unknown>(method: string, params?: object): Promise<T> {
    return this.wc.debugger.sendCommand(method, params) as Promise<T>
  }

  on(method: string, fn: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(method)
    if (!set) this.listeners.set(method, (set = new Set()))
    set.add(fn)
    return () => set.delete(fn)
  }

  /** Settles when the page opens a dialog. */
  dialogOpened(): { promise: Promise<Dialog>; cancel: () => void } {
    let fn: (d: Dialog) => void = () => undefined
    const promise = new Promise<Dialog>((resolve) => {
      fn = resolve
      this.dialogWaiters.add(fn)
    })
    return { promise, cancel: () => this.dialogWaiters.delete(fn) }
  }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(() => this.release(), ATTACHED_FOR_MS)
    this.idle.unref?.()
  }

  /** Let go, unless a command runs or a dialog still waits on the agent. */
  private release(): void {
    if (this.busy || this.dialog) return
    if (!this.ours || this.wc.isDestroyed()) return
    try {
      this.wc.debugger.detach()
    } catch {
      /* already gone */
    }
  }

  private readonly onMessage = (_e: unknown, method: string, params: Record<string, unknown>): void => {
    if (method === 'Page.javascriptDialogOpening') {
      this.dialog = { type: String(params.type), message: String(params.message ?? '').slice(0, 2000), defaultPrompt: params.defaultPrompt as string | undefined }
      for (const fn of this.dialogWaiters) fn(this.dialog)
      this.dialogWaiters.clear()
      if (this.dialogTimer) clearTimeout(this.dialogTimer)
      this.dialogTimer = setTimeout(() => {
        if (!this.dialog || this.wc.isDestroyed()) return
        void this.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => undefined)
      }, DIALOG_ANSWER_MS)
      this.dialogTimer.unref?.()
    } else if (method === 'Page.javascriptDialogClosed') {
      this.dialog = null
      if (this.dialogTimer) clearTimeout(this.dialogTimer)
      if (!this.busy) this.touch()
    }
    for (const fn of this.listeners.get(method) ?? []) fn(params)
  }
}

/**
 * A picture of the page as the pane shows it, or all of it (`full`).
 *
 * Asked of the protocol first; then of the guest, which cannot always answer
 * (measured: Electron 43 fails it with `UnknownVizError`); then of the window
 * around it, cut to the pane's box: the same pixels.
 */
async function capture(guest: WebContents, proto: Protocol | null, full: boolean): Promise<Buffer> {
  if (proto) {
    try {
      const params: Record<string, unknown> = { format: 'png' }
      if (full) {
        const m = await proto.send<{ cssContentSize: { width: number; height: number } }>('Page.getLayoutMetrics')
        params.captureBeyondViewport = true
        params.clip = { x: 0, y: 0, width: Math.ceil(m.cssContentSize.width), height: Math.min(Math.ceil(m.cssContentSize.height), 16_000), scale: 1 }
      }
      const shot = await soon<{ data: string } | null>(proto.send<{ data: string }>('Page.captureScreenshot', params), null, 8000)
      const png = Buffer.from(shot?.data ?? '', 'base64')
      if (png.length) return png
    } catch {
      /* the guest below */
    }
  }
  try {
    const image = await soon<Electron.NativeImage | null>(guest.capturePage(), null, 5000)
    if (image && !image.isEmpty()) return image.toPNG()
  } catch {
    /* the window below */
  }
  const host = guest.hostWebContents
  if (!host) throw new Error('the browser pane has no window to capture')
  const box = (await host.executeJavaScript(
    `(() => { const v = [...document.querySelectorAll('webview')].find((w) => w.getWebContentsId && w.getWebContentsId() === ${guest.id});
      if (!v) return null; const r = v.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } })()`,
    true
  )) as Electron.Rectangle | null
  if (!box || box.width < 1 || box.height < 1) throw new Error('the browser pane is not on screen; show it, then try again')
  const image = await host.capturePage(box)
  if (image.isEmpty()) throw new Error('the browser pane is not on screen; show it, then try again')
  return image.toPNG()
}

/**
 * Whether the pane's page is drawn at all: its window up and not minimised,
 * and its `<webview>` shown (not on a hidden tab or workspace). A page that
 * is not drawn cannot be captured.
 */
async function onScreen(guest: WebContents): Promise<boolean> {
  const host = guest.hostWebContents
  const win = host ? BrowserWindow.fromWebContents(host) : BrowserWindow.fromWebContents(guest)
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return false
  if (!host) return true
  const shown = await soon(
    host.executeJavaScript(
      `(() => { const v = [...document.querySelectorAll('webview')].find((w) => w.getWebContentsId && w.getWebContentsId() === ${guest.id});
        return !!v && v.checkVisibility({ visibilityProperty: true }) && v.getBoundingClientRect().width > 0 })()`,
      true
    ),
    false
  )
  return shown === true
}

/**
 * The page's address loaded again in a window nobody sees (Chromium's
 * offscreen rendering, which draws without a screen), with the pane's
 * session, so its sign-ins, and captured at `width` by `height`.
 */
async function captureOutOfSight(guest: WebContents, width: number, height: number, full: boolean, scroll: { x: number; y: number }): Promise<Buffer> {
  const url = guest.getURL()
  if (!isWebUrl(url)) throw new Error('the pane is not on screen and its page cannot be loaded again; show the pane, then try again')
  const twin = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    // Or Windows trims it to the screen's working area (measured: 1080 came out 1050).
    enableLargerThanScreen: true,
    webPreferences: { offscreen: true, session: guest.session, sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  try {
    const page = twin.webContents
    page.setWindowOpenHandler(() => ({ action: 'deny' }))
    page.on('will-navigate', (e, next) => {
      if (!isWebUrl(next)) e.preventDefault()
    })
    page.audioMuted = true
    twin.setContentSize(width, height)
    await Promise.race([page.loadURL(url).catch(() => undefined), sleep(20_000)])
    // A moment for late images and fonts, then the spot the pane was at.
    await sleep(600)
    if (full) {
      const tall = Number(await soon(page.executeJavaScript('document.documentElement.scrollHeight', true), height))
      twin.setContentSize(width, Math.min(Math.max(height, tall), 16_000))
      await sleep(400)
    } else if (scroll.x || scroll.y) {
      await soon(page.executeJavaScript(`scrollTo(${Number(scroll.x) || 0}, ${Number(scroll.y) || 0})`, true), undefined)
      await sleep(200)
    }
    const image = await soon<Electron.NativeImage | null>(page.capturePage(), null, 10_000)
    if (!image || image.isEmpty()) throw new Error('the page did not draw out of sight either; show the pane, then try again')
    return image.toPNG()
  } finally {
    twin.destroy()
  }
}

const NO_ELEMENT = 'no such element (take a new snapshot)'

/** How soon after an agent's command a download is taken as the agent's. */
const AGENT_DOWNLOAD_MS = 15_000
const MAX_DOWNLOADS = 50

interface Download {
  url: string
  file: string
  state: string
  byAgent: boolean
  at: number
}

/** `name.zip`, or `name (2).zip` when that is taken. */
export function freePath(dir: string, name: string, taken: (p: string) => boolean = existsSync): string {
  // The last part by hand: `path.basename` reads `a:b` as a drive and a name.
  const safe = (name.split(/[\\/]/).pop() ?? '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'download'
  const ext = path.extname(safe)
  const stem = safe.slice(0, safe.length - ext.length)
  let file = path.join(dir, safe)
  for (let n = 2; taken(file); n++) file = path.join(dir, `${stem} (${n})${ext}`)
  return file
}

export class BrowserDriver {
  private readonly panes = new Map<string, WebContents>()
  private readonly consoles = new Map<number, ConsoleLine[]>()
  private readonly network = new Map<number, NetLine[]>()
  /** `record`, by the pane page's id. */
  private readonly recordings = new Map<number, Recording>()
  private readonly netSessions = new WeakSet<Session>()
  private readonly protocols = new Map<number, Protocol>()
  /** Popup windows a pane's page opened (and theirs), oldest first, by the pane page's id. */
  private readonly popups = new Map<number, WebContents[]>()
  /** The pane page a page belongs to: itself, or the one whose popup it is. */
  private readonly rootOf = new Map<number, number>()
  private readonly lastAct = new Map<number, number>()
  private readonly downloads = new Map<number, Download[]>()
  private readonly sessions = new WeakSet<Session>()
  private tabSeq = 0
  private readonly tabWaiters = new Map<number, { host: WebContents; resolve: (r: BrowserTabsReply) => void }>()

  /**
   * The renderer saying which page belongs to a browser pane. Only a guest of
   * the window that sent it is accepted, so a window cannot hand over some
   * other WebContents — its own, or another window's.
   */
  bind(paneId: string, guestId: number, host: WebContents): boolean {
    const guest = webContents.fromId(guestId)
    if (!guest || guest.isDestroyed() || guest.hostWebContents !== host || guest.getType() !== 'webview') return false
    if (this.panes.get(paneId) === guest) return true
    this.panes.set(paneId, guest)
    this.watch(guest, guest.id)
    return true
  }

  /** Console lines, popups, downloads and clean-up for a page the driver can act on. */
  private watch(guest: WebContents, root: number): void {
    if (this.consoles.has(guest.id)) return
    this.rootOf.set(guest.id, root)
    guest.on('did-create-window', (win) => {
      const list = this.popups.get(root) ?? []
      list.push(win.webContents)
      this.popups.set(root, list)
      this.watch(win.webContents, root)
    })
    this.watchDownloads(guest.session)
    this.watchNetwork(guest.session)
    this.network.set(guest.id, [])
    const lines: ConsoleLine[] = []
    this.consoles.set(guest.id, lines)
    guest.on('console-message', (event) => {
      const e = event as unknown as { level?: string | number; message?: string; sourceId?: string; lineNumber?: number }
      const level = typeof e.level === 'number' ? (['verbose', 'info', 'warning', 'error'][e.level] ?? 'info') : String(e.level ?? 'info')
      lines.push({ level, text: String(e.message ?? '').slice(0, 2000), source: `${e.sourceId ?? ''}:${e.lineNumber ?? ''}`, at: Date.now() })
      if (lines.length > MAX_CONSOLE) lines.splice(0, lines.length - MAX_CONSOLE)
    })
    guest.once('destroyed', () => {
      this.consoles.delete(guest.id)
      this.network.delete(guest.id)
      this.protocols.delete(guest.id)
      this.rootOf.delete(guest.id)
      const list = this.popups.get(root)
      if (list) this.popups.set(root, list.filter((w) => w !== guest))
      if (guest.id === root) {
        this.popups.delete(root)
        this.downloads.delete(root)
        this.lastAct.delete(root)
      }
      for (const [pane, wc] of this.panes) if (wc === guest) this.panes.delete(pane)
    })
  }

  private protocol(wc: WebContents): Protocol {
    let p = this.protocols.get(wc.id)
    if (!p) this.protocols.set(wc.id, (p = new Protocol(wc)))
    return p
  }

  /**
   * Every request a page the driver watches makes, for `network`: what was
   * asked, and the answer's status or why there was none. Not the bodies.
   * The session's `webRequest` takes one listener per event, and nothing
   * else in the app listens on the browser session.
   */
  private watchNetwork(ses: Session): void {
    if (this.netSessions.has(ses)) return
    this.netSessions.add(ses)
    const add = (id: number | undefined, line: NetLine): void => {
      const list = id === undefined ? undefined : this.network.get(id)
      if (!list) return
      list.push(line)
      if (list.length > MAX_NETWORK) list.splice(0, list.length - MAX_NETWORK)
    }
    ses.webRequest.onCompleted((d) => {
      add(d.webContentsId, { method: d.method, url: d.url, status: d.statusCode, type: d.resourceType, cached: d.fromCache || undefined, at: Date.now() })
    })
    ses.webRequest.onErrorOccurred((d) => {
      add(d.webContentsId, { method: d.method, url: d.url, status: 0, type: d.resourceType, error: d.error, at: Date.now() })
    })
  }

  /**
   * Downloads from a pane's page. One that starts within a few seconds of an
   * agent's command is the agent's: it is saved straight to your Downloads
   * folder, no Save dialog (the agent cannot answer one), and `downloads`
   * says where. Any other goes the usual way, through the Save dialog.
   */
  private watchDownloads(ses: Session): void {
    if (this.sessions.has(ses)) return
    this.sessions.add(ses)
    ses.on('will-download', (_e, item: DownloadItem, contents) => {
      const root = contents ? this.rootOf.get(contents.id) : undefined
      if (root === undefined) return
      const byAgent = Date.now() - (this.lastAct.get(root) ?? 0) < AGENT_DOWNLOAD_MS
      const entry: Download = { url: item.getURL(), file: '', state: 'downloading', byAgent, at: Date.now() }
      if (byAgent) {
        entry.file = freePath(app.getPath('downloads'), item.getFilename())
        item.setSavePath(entry.file)
      }
      item.once('done', (_d, state) => {
        entry.state = state
        entry.file = item.getSavePath() || entry.file
      })
      const list = this.downloads.get(root) ?? []
      list.push(entry)
      if (list.length > MAX_DOWNLOADS) list.splice(0, list.length - MAX_DOWNLOADS)
      this.downloads.set(root, list)
    })
  }

  /**
   * The pane's tabs, which only its window knows: asked over IPC and answered
   * by the pane (see `forAgent` in `browserPane.ts`). A tab put on show is
   * waited for until it is the page commands act on.
   */
  private async tabs(paneId: string, cmd: BrowserCommand): Promise<BrowserResult> {
    const guest = this.panes.get(paneId)
    if (!guest || guest.isDestroyed()) return { ok: false, error: 'that browser pane has not shown a page yet' }
    const host = guest.hostWebContents
    if (!host || host.isDestroyed()) return { ok: false, error: 'that browser pane has no window' }
    const op: BrowserTabOp | undefined = cmd.action === 'tabs' ? 'list' : cmd.tabOp
    if (!op) return { ok: false, error: 'tab needs --new [URL], --select N or --close N (iaw browser tabs lists them)' }
    if ((op === 'select' || op === 'close') && !(Number.isInteger(cmd.index) && cmd.index! > 0)) return { ok: false, error: `tab --${op} needs a tab number, from 1` }
    const id = ++this.tabSeq
    const reply = await new Promise<BrowserTabsReply | null>((resolve) => {
      const timer = setTimeout(() => {
        this.tabWaiters.delete(id)
        resolve(null)
      }, 3000)
      this.tabWaiters.set(id, {
        host,
        resolve: (r) => {
          clearTimeout(timer)
          this.tabWaiters.delete(id)
          resolve(r)
        },
      })
      host.send(IPC.onBrowserTabs, { id, paneId, op, url: cmd.url, index: cmd.index })
    })
    if (!reply) return { ok: false, error: 'the window did not answer (restart the app if it predates browser tabs)' }
    if (!reply.ok) return { ok: false, error: reply.error }
    const shown = reply.tabs.find((t) => t.active)
    if (op !== 'list' && shown && this.panes.get(paneId) === guest && (op === 'new' || guest.getURL() !== shown.url)) {
      if (!(await this.rebound(paneId, guest, 5000))) return { ok: true, data: { tabs: reply.tabs, note: 'the tab on show has not loaded yet; commands act on it once it has' } }
    }
    return { ok: true, data: { tabs: reply.tabs } }
  }

  /**
   * A browser pane on a tab not looked at since the app started has no page
   * yet: the windows are asked to make it, hidden, and it is waited for.
   */
  private async wake(paneId: string): Promise<void> {
    const have = this.panes.get(paneId)
    if (have && !have.isDestroyed()) return
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.onBrowserWake, paneId)
    for (let waited = 0; waited < 10_000; waited += 100) {
      const now = this.panes.get(paneId)
      if (now && !now.isDestroyed()) return
      await sleep(100)
    }
  }

  /** The window answering `tabs`; only the window that was asked is heard. */
  tabsReply(sender: WebContents, reply: unknown): void {
    const r = reply as BrowserTabsReply | null
    if (!r || typeof r !== 'object' || typeof r.id !== 'number') return
    const waiter = this.tabWaiters.get(r.id)
    if (waiter && waiter.host === sender) waiter.resolve(r)
  }

  /** Until the pane's page is no longer `was` (a tab came on show); false after `ms`. */
  private async rebound(paneId: string, was: WebContents, ms: number): Promise<boolean> {
    for (let waited = 0; waited < ms; waited += 50) {
      if (this.panes.get(paneId) !== was) return true
      await sleep(50)
    }
    return false
  }

  private livePopups(root: number): WebContents[] {
    return (this.popups.get(root) ?? []).filter((w) => !w.isDestroyed())
  }

  /** The page a command acts on: the pane's, or with `popup` the newest popup it opened. */
  private target(paneId: string, cmd: BrowserCommand): WebContents | { error: string } {
    const wc = this.panes.get(paneId)
    if (!wc || wc.isDestroyed()) return { error: 'that pane is not a browser pane on screen (open it with iaw open --url, then try again)' }
    if (!cmd.popup) return wc
    const popup = this.livePopups(wc.id).at(-1)
    return popup ?? { error: 'no popup window is open from that pane' }
  }

  async run(paneId: string, cmd: BrowserCommand): Promise<BrowserResult> {
    await this.wake(paneId)
    if (cmd.action === 'tabs' || cmd.action === 'tab') return this.tabs(paneId, cmd)
    const wc = this.target(paneId, cmd)
    if ('error' in wc) return { ok: false, error: wc.error }
    const root = this.rootOf.get(wc.id) ?? wc.id
    if (cmd.action === 'downloads') return { ok: true, data: (this.downloads.get(root) ?? []).slice(-20) }
    if (cmd.action === 'close') {
      if (!cmd.popup) return { ok: false, error: 'close is for a popup window: iaw browser close --popup' }
      BrowserWindow.fromWebContents(wc)?.close()
      return { ok: true, data: {} }
    }
    this.lastAct.set(root, Date.now())
    const popupsBefore = this.livePopups(root).length
    // A link the command followed that opens a new tab (see `tabs`).
    let newTab: string | null = null
    const onNewTab = (guestId: number, url: string): void => {
      if (guestId === wc.id) newTab = url
    }
    newTabRequests.on('tab', onNewTab)
    const proto = this.protocol(wc)
    const attached = await proto.ensure()
    // Whatever the command does, a dialog the page opens meanwhile stops it
    // from answering (the page is waiting on the dialog); say so instead.
    const opened = attached ? proto.dialogOpened() : null
    try {
      if (proto.dialog && cmd.action !== 'dialog' && cmd.action !== 'console' && cmd.action !== 'screenshot') {
        return { ok: false, error: `the page is showing a ${proto.dialog.type} dialog: "${proto.dialog.message}". Answer it first: iaw browser dialog --accept (or --dismiss)` }
      }
      const work = this.act(wc, attached ? proto : null, cmd)
      const result = opened
        ? await Promise.race([work, opened.promise.then((d): BrowserResult => ({ ok: true, data: { dialog: d } }))])
        : await work
      work.catch(() => undefined)
      // A popup the command made the page open: say so, and how to reach it.
      if (result.ok && newTab && !cmd.popup) {
        const now = await this.rebound(paneId, wc, 5000)
        const data = (result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data : {}) as Record<string, unknown>
        const note = now ? 'it opened in a new tab, which commands now act on (iaw browser tabs lists them)' : 'it asked for a new tab, which has not loaded yet'
        return { ok: true, data: { ...data, tab: newTab, note } }
      }
      const popups = this.livePopups(root)
      if (result.ok && popups.length > popupsBefore) {
        const data = (result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data : {}) as Record<string, unknown>
        return { ok: true, data: { ...data, popup: popups.at(-1)!.getURL() || 'a new window' } }
      }
      return result
    } catch (err) {
      // A popup closing itself in answer (a sign-in's Allow button) is the
      // command working, not failing.
      if (wc.isDestroyed()) return { ok: true, data: { note: 'the window closed' } }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      newTabRequests.off('tab', onNewTab)
      opened?.cancel()
      if (attached) proto.done()
      this.lastAct.set(root, Date.now())
    }
  }

  private async act(wc: WebContents, proto: Protocol | null, cmd: BrowserCommand): Promise<BrowserResult> {
    const needProto = (what: string): Protocol => {
      if (!proto) throw new Error(`${what} needs the page's DevTools protocol, which something else is holding; close the pane's DevTools and try again`)
      return proto
    }
    switch (cmd.action) {
      case 'open': {
        if (!cmd.url || !isWebUrl(cmd.url)) return { ok: false, error: 'open needs an http or https --url' }
        await wc.loadURL(cmd.url).catch(() => undefined)
        return { ok: true, data: { url: wc.getURL(), title: wc.getTitle() } }
      }
      case 'back':
        wc.navigationHistory.goBack()
        return { ok: true, data: { url: wc.getURL() } }
      case 'reload':
        wc.reload()
        return { ok: true, data: { url: wc.getURL() } }
      case 'text': {
        const parts: string[] = []
        for (const frame of this.frames(wc)) {
          const text = await frame.executeJavaScript(textScript, true).catch(() => '')
          if (!String(text).trim()) continue
          parts.push(frame === wc.mainFrame ? String(text) : `\n--- frame ${frameLabel(frame)} ---\n${text}`)
        }
        return { ok: true, data: { url: wc.getURL(), title: wc.getTitle(), text: parts.join('\n').slice(0, MAX_TEXT) } }
      }
      case 'snapshot':
        return { ok: true, data: await this.snapshot(wc) }
      case 'click': {
        const p = needProto('click')
        const at = await this.point(wc, cmd.ref, cmd.selector)
        if ('error' in at) return { ok: false, error: at.error }
        if (!at.point.visible || !at.point.lands) {
          // A person could not click it either; a script can, and the answer
          // says why it came to that.
          await at.frame.executeJavaScript(scriptClickScript(at.find), true)
          // A page off screen finds nothing at any point, so nothing is "in the way".
          const offScreen = !at.point.blocker || at.point.blocker === 'nothing'
          const why = offScreen ? 'the pane is not on screen, where a mouse could reach it' : at.point.visible ? `${at.point.blocker} was in the way` : at.point.blocker
          return { ok: true, data: { url: wc.getURL(), note: `clicked by script: ${why}` } }
        }
        // Measured: the first click after the protocol attaches can go
        // missing. So the frame watches for the press; one that never came is
        // sent again, and then done by script.
        const count = cmd.double ? 2 : 1
        for (let attempt = 0; attempt < 2; attempt++) {
          await soon(at.frame.executeJavaScript(WATCH_PRESS, true), undefined)
          await this.mouseClick(p, at.point.x, at.point.y, count)
          const pressed = await soon(at.frame.executeJavaScript(READ_PRESS, true), true)
          if (pressed !== false) return { ok: true, data: { url: wc.getURL() } }
        }
        await at.frame.executeJavaScript(scriptClickScript(at.find), true)
        return { ok: true, data: { url: wc.getURL(), note: 'clicked by script: the mouse click did not arrive' } }
      }
      case 'hover': {
        const p = needProto('hover')
        const at = await this.point(wc, cmd.ref, cmd.selector)
        if ('error' in at) return { ok: false, error: at.error }
        if (!at.point.visible) return { ok: false, error: `cannot hover it: ${at.point.blocker}` }
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.point.x, y: at.point.y })
        return { ok: true, data: { note: at.point.lands ? undefined : `${at.point.blocker} is over it` } }
      }
      case 'drag':
        return this.drag(wc, needProto('drag'), cmd)
      case 'scroll': {
        const p = needProto('scroll')
        if (cmd.ref || cmd.selector) {
          const at = await this.point(wc, cmd.ref, cmd.selector)
          if ('error' in at) return { ok: false, error: at.error }
          if (cmd.dy === undefined && cmd.dx === undefined) return { ok: true, data: {} }
          await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.point.x, y: at.point.y, deltaX: cmd.dx ?? 0, deltaY: cmd.dy ?? 0 })
        } else {
          const view = (await wc.executeJavaScript('({ w: innerWidth, h: innerHeight })', true)) as { w: number; h: number }
          await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: view.w / 2, y: view.h / 2, deltaX: cmd.dx ?? 0, deltaY: cmd.dy ?? Math.round(view.h * 0.8) })
        }
        await sleep(150)
        const pos = (await wc.executeJavaScript('({ x: scrollX, y: scrollY, height: document.documentElement.scrollHeight, view: innerHeight })', true)) as Record<string, number>
        return { ok: true, data: { scroll: pos } }
      }
      case 'fill': {
        if (cmd.text === undefined) return { ok: false, error: 'fill needs --text' }
        const at = await this.locate(wc, cmd.ref, cmd.selector, 'fill')
        if ('error' in at) return { ok: false, error: at.error }
        const done = String(await at.frame.executeJavaScript(fillScript(at.find, cmd.text), true))
        if (done === 'ok') return { ok: true, data: {} }
        return { ok: false, error: done === 'missing' ? NO_ELEMENT : done }
      }
      case 'type': {
        // Text as if typed: it goes through the page's own editing, so rich
        // editors that ignore a set value (Summernote, CodeMirror, ...) take it.
        // It lands at the caret, or replaces the selection (press Ctrl+a
        // first to replace everything); an element named here that did not
        // have the keyboard gets the caret at its end.
        if (!cmd.text) return { ok: false, error: 'type needs --text' }
        if (cmd.ref || cmd.selector) {
          const at = await this.locate(wc, cmd.ref, cmd.selector, 'type')
          if ('error' in at) return { ok: false, error: at.error }
          if (!(await at.frame.executeJavaScript(focusScript(at.find), true))) return { ok: false, error: NO_ELEMENT }
        }
        // Short text goes in key by key, like a person typing: some fields
        // only listen to keys (Selectize-style tag and pick lists filter on
        // keyup, and never see text that just appears). Long or multi-line
        // text goes in at once, because key by key a code editor would
        // auto-indent and auto-close it into something else.
        const keys = cmd.keys ?? (cmd.text.length <= KEYS_AUTO_MAX && !/[\r\n\t]/.test(cmd.text))
        if (!keys) {
          await wc.insertText(cmd.text)
          return { ok: true, data: {} }
        }
        if (cmd.text.length > KEYS_MAX) return { ok: false, error: `--keys types at most ${KEYS_MAX} characters; leave it off for long text` }
        return this.typeKeys(wc, proto, cmd.text)
      }
      case 'press':
        return this.press(wc, proto, cmd)
      case 'upload':
        return this.upload(wc, needProto('upload'), cmd)
      case 'wait':
        return this.wait(wc, cmd)
      case 'dialog': {
        const p = needProto('dialog')
        if (!p.dialog) return { ok: false, error: 'no dialog is open' }
        if (cmd.accept === undefined) return { ok: false, error: 'dialog needs --accept or --dismiss' }
        const was = p.dialog
        await p.send('Page.handleJavaScriptDialog', { accept: cmd.accept, promptText: cmd.text })
        p.dialog = null
        return { ok: true, data: { answered: was.type, accepted: cmd.accept } }
      }
      case 'console': {
        const lines = this.consoles.get(wc.id) ?? []
        const match = matcher(cmd.pattern)
        const shown = lines.filter((l) => (!cmd.errors || l.level === 'error' || l.level === 'warning') && match(l.text))
        return { ok: true, data: shown.slice(-100) }
      }
      case 'network': {
        const match = matcher(cmd.pattern)
        const shown = (this.network.get(wc.id) ?? []).filter((l) => (!cmd.failed || l.status === 0 || l.status >= 400) && match(l.url))
        return { ok: true, data: shown.slice(-100) }
      }
      case 'eval':
        return this.evaluate(wc, proto, cmd)
      case 'find': {
        if (!cmd.text) return { ok: false, error: 'find needs --text: words on the element (its label, its text, its role)' }
        const snap = await this.snapshot(wc)
        const words = cmd.text.toLowerCase().split(/\s+/).filter(Boolean)
        const found = snap.elements.filter((line) => words.every((w) => line.toLowerCase().includes(w)))
        return { ok: true, data: { ...snap, elements: found.slice(0, 40), find: cmd.text } }
      }
      case 'viewport':
        return this.viewport(wc, cmd)
      case 'record':
        return this.record(wc, cmd)
      case 'screenshot':
        return this.screenshot(wc, proto, cmd)
    }
    return { ok: false, error: 'unknown browser action' }
  }

  /**
   * `screenshot`. What the pane shows, at the screen's resolution; or, with
   * `--width`/`--height`, the page laid out at that size just for the shot.
   *
   * A page that is not on screen (its pane is on another tab or workspace,
   * the window is minimised) draws nothing, and Chromium's capture then never
   * answers (measured, every way there is). So that page is not asked: the
   * same address is loaded again out of sight, with the same sign-ins, and
   * that is what is captured, with a note saying so.
   */
  private async screenshot(wc: WebContents, proto: Protocol | null, cmd: BrowserCommand): Promise<BrowserResult> {
    const file = cmd.out ? path.resolve(cmd.out) : path.join(os.tmpdir(), 'iaw-browser', `shot-${Date.now()}.png`)
    if (!file.toLowerCase().endsWith('.png')) return { ok: false, error: '--out must be a .png file' }
    const sized = cmd.width !== undefined || cmd.height !== undefined
    const size = (n: number | undefined, fallback: number) => (n === undefined ? fallback : n)
    if (sized && ![cmd.width, cmd.height].every((n) => n === undefined || (Number.isInteger(n) && n >= 200 && n <= 4000))) {
      return { ok: false, error: '--width and --height go from 200 to 4000' }
    }
    let png: Buffer
    let note: string | undefined
    if (!(await onScreen(wc))) {
      if (cmd.ref || cmd.selector) return { ok: false, error: 'the pane is not on screen, and a screenshot of one element needs it to be; take the whole page instead, or show the pane' }
      const view = (await soon(wc.executeJavaScript('({ w: innerWidth, h: innerHeight, x: scrollX, y: scrollY })', true), null)) as { w: number; h: number; x: number; y: number } | null
      png = await captureOutOfSight(wc, size(cmd.width, view?.w || 1280), size(cmd.height, view?.h || 800), !!cmd.full, view ?? { x: 0, y: 0 })
      note = 'the pane is not on screen, so this is its page loaded again out of sight: same address and sign-ins, but not what was typed or opened on it since'
    } else if (cmd.ref || cmd.selector) {
      // Just that element, close up, at the screen's full resolution.
      const at = await this.locate(wc, cmd.ref, cmd.selector, 'screenshot')
      if ('error' in at) return { ok: false, error: at.error }
      const r = (await at.frame.executeJavaScript(rectScript(at.find), true)) as { x: number; y: number; width: number; height: number } | null
      if (!r || r.width < 1 || r.height < 1) return { ok: false, error: 'it has no size on screen' }
      const off = await this.frameOffset(at.frame)
      await sleep(100)
      const zoom = wc.getZoomFactor()
      const view = (await wc.executeJavaScript('({ w: innerWidth, h: innerHeight })', true)) as { w: number; h: number }
      const x = Math.max(0, r.x + off.x)
      const y = Math.max(0, r.y + off.y)
      const rect = {
        x: Math.floor(x * zoom),
        y: Math.floor(y * zoom),
        width: Math.ceil(Math.min(r.width, view.w - x) * zoom),
        height: Math.ceil(Math.min(r.height, view.h - y) * zoom),
      }
      if (rect.width < 1 || rect.height < 1) return { ok: false, error: 'it is not on screen' }
      const image = await soon<Electron.NativeImage | null>(wc.capturePage(rect), null, 5000)
      if (!image || image.isEmpty()) return { ok: false, error: 'the page did not draw it; show the pane, then try again' }
      png = image.toPNG()
    } else if ((sized || emulation(wc)) && proto) {
      // Laid out at that size for the moment of the shot, then put back. A
      // page seen as a device is shot whole at the device's size, not cut to
      // the part the pane has room for.
      const view = (await wc.executeJavaScript('({ w: innerWidth, h: innerHeight })', true)) as { w: number; h: number }
      const em = emulation(wc)
      await proto.send('Emulation.setDeviceMetricsOverride', {
        width: size(cmd.width, em?.width ?? view.w),
        height: size(cmd.height, em?.height ?? view.h),
        deviceScaleFactor: 1,
        mobile: em?.mobile ?? false,
      })
      try {
        await sleep(200)
        png = await capture(wc, proto, !!cmd.full)
      } finally {
        await proto.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined)
        // Clearing that clears a `viewport` too (measured): put it back.
        reapply(wc)
      }
    } else {
      png = await capture(wc, proto, !!cmd.full)
    }
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, png)
    return { ok: true, data: { file, note } }
  }

  /**
   * `eval`: a script in the page, run as the DevTools console runs one: the
   * last expression's value is the answer, `await` works at the top, a
   * promise is waited for, and an error comes back as the page's own message.
   * In the top frame, with the page's own variables. An element comes back as
   * its HTML, anything else that is not plain data as JSON or its name.
   */
  private async evaluate(wc: WebContents, proto: Protocol | null, cmd: BrowserCommand): Promise<BrowserResult> {
    if (!cmd.js?.trim()) return { ok: false, error: 'eval needs --js CODE (or --file F.js)' }
    const answer = proto ? this.evaluateByProtocol(proto, cmd.js) : this.evaluateByScript(wc, cmd.js)
    const r = await Promise.race([answer, sleep(EVAL_TIMEOUT_MS).then(() => ({ error: `no answer within ${EVAL_TIMEOUT_MS / 1000} s` }))])
    if ('error' in r) return { ok: false, error: r.error }
    const cut = r.text.length > MAX_EVAL_OUT
    return { ok: true, data: { value: cut ? r.text.slice(0, MAX_EVAL_OUT) : r.text, note: cut ? `cut to ${MAX_EVAL_OUT} characters of ${r.text.length}` : undefined } }
  }

  private async evaluateByProtocol(p: Protocol, js: string): Promise<{ text: string } | { error: string }> {
    type Remote = { type: string; subtype?: string; value?: unknown; unserializableValue?: string; description?: string; objectId?: string }
    const r = await p.send<{ result: Remote; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression: js,
      replMode: true,
      awaitPromise: true,
      userGesture: true,
      returnByValue: false,
    })
    if (r.exceptionDetails) return { error: (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).split('\n').slice(0, 4).join('\n') }
    let v = r.result
    // A promise as the last value (not awaited in the script): its result,
    // as the console shows once it settles.
    if (v.subtype === 'promise' && v.objectId) {
      const settled = await p.send<{ result: Remote; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.awaitPromise', { promiseObjectId: v.objectId, returnByValue: false })
      if (settled.exceptionDetails) return { error: `the promise failed: ${settled.exceptionDetails.exception?.description ?? settled.exceptionDetails.text}` }
      v = settled.result
    }
    if (v.type === 'undefined') return { text: 'undefined' }
    if (v.unserializableValue) return { text: v.unserializableValue }
    if (!v.objectId) return { text: typeof v.value === 'string' ? v.value : JSON.stringify(v.value) }
    try {
      const fn =
        v.subtype === 'node'
          ? 'function () { return this.outerHTML !== undefined ? this.outerHTML : this.nodeName + " " + (this.textContent || "").slice(0, 2000) }'
          : v.type === 'function'
            ? 'function () { return String(this) }'
            : 'function () { try { const s = JSON.stringify(this, null, 2); return s === undefined ? String(this) : s } catch (e) { return String(this) } }'
      const out = await p.send<{ result: Remote }>('Runtime.callFunctionOn', { objectId: v.objectId, functionDeclaration: fn, returnByValue: true })
      return { text: String(out.result.value ?? v.description ?? '') }
    } finally {
      await p.send('Runtime.releaseObject', { objectId: v.objectId }).catch(() => undefined)
    }
  }

  /** Without the protocol (another debugger has it): no top-level `await`, plain values only. */
  private async evaluateByScript(wc: WebContents, js: string): Promise<{ text: string } | { error: string }> {
    try {
      const value = await wc.executeJavaScript(js, true)
      if (value === undefined) return { text: 'undefined' }
      return { text: typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value)) }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * `viewport`: the page laid out at another size, a phone's or a small
   * window's, without the pane changing; `--reset` puts it back.
   */
  private async viewport(wc: WebContents, cmd: BrowserCommand): Promise<BrowserResult> {
    if (cmd.reset) {
      emulate(wc, null)
    } else if (cmd.device) {
      const d = device(cmd.device)
      if (!d) return { ok: false, error: `no device called ${cmd.device}: ${DEVICES.map((x) => x.name).join(', ')}` }
      emulate(wc, { width: d.width, height: d.height, mobile: d.mobile, label: d.label, byAgent: true })
    } else {
      const { width, height } = cmd
      const ok = (n: number | undefined) => n !== undefined && Number.isInteger(n) && n >= 200 && n <= 4000
      if (!ok(width) || !ok(height)) return { ok: false, error: `viewport needs --device (${DEVICES.map((x) => x.name).join(', ')}), or --width and --height from 200 to 4000, or --reset` }
      emulate(wc, { width: width!, height: height!, mobile: !!cmd.mobile, label: null, byAgent: true })
    }
    await sleep(150)
    const size = (await wc.executeJavaScript('({ width: innerWidth, height: innerHeight })', true)) as { width: number; height: number }
    const mobileNote = emulation(wc)?.mobile ? "laid out as a mobile browser, with its user agent from the next load on (iaw browser reload for a site's phone version)" : undefined
    return { ok: true, data: { viewport: size, note: mobileNote } }
  }

  /**
   * `record --start` / `--stop`: what the page shows, as an animated GIF, for
   * a person to watch what was done. Frames are taken a few times a second
   * while it runs, whatever does the changing, and a still page adds nothing.
   */
  private async record(wc: WebContents, cmd: BrowserCommand): Promise<BrowserResult> {
    const root = this.rootOf.get(wc.id) ?? wc.id
    const was = this.recordings.get(root)
    if (cmd.recordOp === 'start') {
      if (was && !was.stop) return { ok: false, error: 'already recording; iaw browser record --stop --out F.gif ends it' }
      const fps = Math.min(10, Math.max(1, Math.round(cmd.fps ?? 4)))
      const rec: Recording = { wc, gif: null, started: Date.now(), stopped: 0, stop: false, done: Promise.resolve(), frames: 0 }
      rec.done = this.recordLoop(rec, 1000 / fps)
      this.recordings.set(root, rec)
      return { ok: true, data: { note: `recording at ${fps} frames a second; iaw browser record --stop --out F.gif saves it` } }
    }
    if (cmd.recordOp !== 'stop') return { ok: false, error: 'record needs --start or --stop' }
    if (!was) return { ok: false, error: 'nothing is being recorded (iaw browser record --start)' }
    const file = cmd.out ? path.resolve(cmd.out) : path.join(os.tmpdir(), 'iaw-browser', `recording-${Date.now()}.gif`)
    if (!file.toLowerCase().endsWith('.gif')) return { ok: false, error: '--out must be a .gif file' }
    was.stop = true
    await was.done
    this.recordings.delete(root)
    if (!was.gif || !was.gif.frameCount) return { ok: false, error: 'nothing was captured: a recording is of what the pane draws, and it was not on screen' }
    const bytes = was.gif.finish(was.stopped || Date.now())
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
    return { ok: true, data: { file, frames: was.gif.frameCount, seconds: Math.round(((was.stopped || Date.now()) - was.started) / 100) / 10 } }
  }

  private async recordLoop(rec: Recording, every: number): Promise<void> {
    while (!rec.stop && !rec.wc.isDestroyed() && Date.now() - rec.started < RECORD_MAX_MS) {
      const t = Date.now()
      try {
        // A page off screen draws nothing and its capture never answers, so it is
        // not asked: the recording simply has no new frame while it is away.
        let image = (await onScreen(rec.wc)) ? await soon<Electron.NativeImage | null>(rec.wc.capturePage(), null, 2000) : null
        if (image && !image.isEmpty()) {
          if (!rec.gif) {
            const size = image.getSize()
            const scale = Math.min(1, RECORD_MAX_WIDTH / size.width)
            rec.gif = new GifEncoder(Math.max(1, Math.round(size.width * scale)), Math.max(1, Math.round(size.height * scale)))
          }
          const s = image.getSize()
          if (s.width !== rec.gif.width || s.height !== rec.gif.height) image = image.resize({ width: rec.gif.width, height: rec.gif.height, quality: 'good' })
          rec.gif.addFrame(image.toBitmap(), t)
        }
      } catch {
        /* a frame missed; the next one is taken as usual */
      }
      await sleep(Math.max(10, every - (Date.now() - t)))
    }
    rec.stopped = Date.now()
  }

  /** The page's frames, the top one first. */
  private frames(wc: WebContents): WebFrameMain[] {
    return wc.mainFrame.framesInSubtree.filter((f) => !f.detached)
  }

  private async snapshot(wc: WebContents): Promise<{ url: string; title: string; elements: string[] }> {
    const elements: string[] = []
    let n = 0
    for (const frame of this.frames(wc)) {
      if (n >= MAX_ELEMENTS) break
      const r = (await frame.executeJavaScript(snapshotScript(n, MAX_ELEMENTS - n), true).catch(() => null)) as {
        elements: string[]
        next: number
      } | null
      if (!r) continue
      const label = frame === wc.mainFrame ? '' : ` (in frame ${frameLabel(frame)})`
      for (const line of r.elements) elements.push(line + label)
      n = r.next
    }
    return { url: wc.getURL(), title: wc.getTitle(), elements }
  }

  /** The frame that has the element a command names. */
  private async locate(
    wc: WebContents,
    ref: string | undefined,
    selector: string | undefined,
    verb: string
  ): Promise<{ frame: WebFrameMain; find: string } | { error: string }> {
    const find = finder(ref, selector)
    if (!find) return { error: `${verb} needs --ref N (from snapshot) or --selector CSS` }
    for (const frame of this.frames(wc)) {
      const has = await frame.executeJavaScript(hasScript(find), true).catch(() => false)
      if (has === true) return { frame, find }
      if (typeof has === 'string') return { error: has }
    }
    return { error: NO_ELEMENT }
  }

  /**
   * Where a frame's content starts on the page. Each frame is asked where its
   * own `<iframe>` is; one whose parent is another site cannot see that, and
   * is found among its parent's frames by order instead.
   */
  private async frameOffset(frame: WebFrameMain): Promise<{ x: number; y: number }> {
    const parent = frame.parent
    if (!parent) return { x: 0, y: 0 }
    let own = (await frame.executeJavaScript(frameOffsetFromInside, true).catch(() => null)) as { x: number; y: number } | null
    if (!own) {
      const all = (await parent.executeJavaScript(childFrameOffsets, true).catch(() => [])) as Array<{ x: number; y: number }>
      const index = parent.frames.findIndex((f) => f.frameTreeNodeId === frame.frameTreeNodeId)
      own = all[index] ?? { x: 0, y: 0 }
    }
    const up = await this.frameOffset(parent)
    return { x: own.x + up.x, y: own.y + up.y }
  }

  /** The element brought into view, and the middle of it on the page. */
  private async point(
    wc: WebContents,
    ref: string | undefined,
    selector: string | undefined,
    verb = 'that'
  ): Promise<{ frame: WebFrameMain; find: string; point: Point } | { error: string }> {
    const at = await this.locate(wc, ref, selector, verb)
    if ('error' in at) return at
    const point = (await at.frame.executeJavaScript(pointScript(at.find), true)) as Point | null
    if (!point) return { error: NO_ELEMENT }
    const off = await this.frameOffset(at.frame)
    // Measured: a click sent at once into a frame from another site, just
    // scrolled into view, goes nowhere; the browser learns where that frame
    // now is a moment later.
    if (at.frame.parent) await sleep(80)
    return { ...at, point: { ...point, x: point.x + off.x, y: point.y + off.y } }
  }

  private async mouseClick(p: Protocol, x: number, y: number, count: number): Promise<void> {
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    for (let i = 1; i <= count; i++) {
      await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: i })
      await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: i })
    }
  }

  /**
   * Press, move in steps, let go: what sortable lists, sliders and
   * drag-and-drop all listen to. A page that starts a real drag (HTML
   * drag-and-drop) has it caught and finished as a drop on the target, which
   * plain mouse moves cannot do.
   */
  private async drag(wc: WebContents, p: Protocol, cmd: BrowserCommand): Promise<BrowserResult> {
    const from = await this.point(wc, cmd.ref, cmd.selector, 'drag')
    if ('error' in from) return { ok: false, error: from.error }
    if (!from.point.visible) return { ok: false, error: `cannot drag it: ${from.point.blocker}` }
    let to: { x: number; y: number }
    if (cmd.toRef || cmd.toSelector) {
      const target = await this.locate(wc, cmd.toRef, cmd.toSelector, 'drag --to')
      if ('error' in target) return { ok: false, error: `drag target: ${target.error}` }
      // Not scrolled to: that would move what is being dragged.
      const rect = (await target.frame.executeJavaScript(pointScript(target.find, false), true)) as Point | null
      if (!rect || !rect.visible) return { ok: false, error: `drag target: ${rect ? rect.blocker : NO_ELEMENT}` }
      const off = await this.frameOffset(target.frame)
      to = { x: rect.x + off.x, y: rect.y + off.y }
      const view = (await wc.executeJavaScript('({ w: innerWidth, h: innerHeight })', true)) as { w: number; h: number }
      if (to.y < 0 || to.y > view.h || to.x < 0 || to.x > view.w) {
        return { ok: false, error: 'the drag target is not on screen together with what is dragged; scroll so both show, or drag by --dx/--dy' }
      }
    } else if (cmd.dx !== undefined || cmd.dy !== undefined) {
      to = { x: from.point.x + (cmd.dx ?? 0), y: from.point.y + (cmd.dy ?? 0) }
    } else {
      return { ok: false, error: 'drag needs --to-ref N, --to-selector CSS, or --dx/--dy' }
    }

    let dragData: unknown = null
    const off = p.on('Input.dragIntercepted', (params) => {
      dragData = params.data
    })
    await p.send('Input.setInterceptDrags', { enabled: true })
    try {
      const { x, y } = from.point
      await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
      const steps = 12
      for (let i = 1; i <= steps; i++) {
        const mx = x + ((to.x - x) * i) / steps
        const my = y + ((to.y - y) * i) / steps
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y: my, button: 'left', buttons: 1 })
        await sleep(20)
        if (dragData) break
      }
      // Measured: the page's drag can be reported a moment after the moves.
      for (let waited = 0; !dragData && waited < 500; waited += 25) await sleep(25)
      if (dragData) {
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await p.send('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: dragData })
          await sleep(20)
        }
      }
      await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
    } finally {
      off()
      await p.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined)
    }
    return { ok: true, data: { note: dragData ? 'dropped (the page started a drag-and-drop)' : undefined } }
  }

  private async press(wc: WebContents, proto: Protocol | null, cmd: BrowserCommand): Promise<BrowserResult> {
    const chord = parseChord(cmd.key ?? '')
    if (!chord) return { ok: false, error: 'press needs --key, e.g. Enter, Tab, Escape, ArrowDown, a, Ctrl+a, Shift+Tab' }
    const { modifiers } = chord
    // A letter with a modifier is named in capitals (`Ctrl+A`). Measured: a
    // lower-case one with Ctrl held never reaches the page at all.
    const key = modifiers.length && /^[a-z]$/.test(chord.key) ? chord.key.toUpperCase() : chord.key
    const command = editCommand(chord)
    const send = () => {
      const code = electronKey(key)
      wc.sendInputEvent({ type: 'keyDown', keyCode: code, modifiers })
      // A printable key types its character, unless a modifier other than
      // Shift turns it into a shortcut.
      if (key.length === 1 && modifiers.every((m) => m === 'shift')) wc.sendInputEvent({ type: 'char', keyCode: code, modifiers })
      wc.sendInputEvent({ type: 'keyUp', keyCode: code, modifiers })
    }
    // Keys go in as the app's own input, with the protocol let go meanwhile.
    // Measured: with it attached, a key sent this way sometimes never arrives;
    // sent through the protocol instead, none does, because the pane does not
    // have the keyboard (and taking it would take it from you). Right after
    // letting go, keys still went missing now and then; a moment's wait, and
    // watching for the key to arrive, settle it.
    const paused = proto ? await proto.pause() : false
    let seen: KeySeen | 'frame' | null = null
    try {
      if (paused) await sleep(100)
      for (let attempt = 0; attempt < 2 && !seen; attempt++) {
        await soon(wc.executeJavaScript(WATCH_KEY, true), undefined)
        send()
        // A key that took the page somewhere else (Enter on a form) leaves
        // nothing to ask: it arrived.
        seen = await soon<KeySeen | 'frame' | null>(wc.executeJavaScript(READ_KEY, true), 'frame')
      }
      // The browser runs Ctrl+A, Ctrl+V and friends only in a page that has
      // the keyboard, and the browser pane usually does not: you are typing
      // somewhere else. Measured: the page sees Ctrl+A, nothing gets
      // selected. So unless the page handled the key itself, do what the key
      // means. Never both: a paste twice is two pastes.
      if (command && seen && seen !== 'frame' && !seen.prevented && !seen.focused) wc[command]()
    } finally {
      if (paused) await proto!.resume()
    }
    return { ok: true, data: seen ? {} : { note: 'the page did not report the key; check it with snapshot or text' } }
  }



  /** Text typed key by key (see `type`), with the protocol let go meanwhile, as for `press`. */
  private async typeKeys(wc: WebContents, proto: Protocol | null, text: string): Promise<BrowserResult> {
    const paused = proto ? await proto.pause() : false
    let seen: KeySeen | 'frame' | null = null
    try {
      if (paused) await sleep(100)
      // Keys are known to flow before any text goes: a Shift tap, which
      // types nothing, is watched for, the way `press` watches its key.
      for (let attempt = 0; attempt < 2 && !seen; attempt++) {
        await soon(wc.executeJavaScript(WATCH_KEY, true), undefined)
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Shift', modifiers: ['shift'] })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Shift', modifiers: [] })
        seen = await soon<KeySeen | 'frame' | null>(wc.executeJavaScript(READ_KEY, true), 'frame')
      }
      for (const ch of text) {
        for (const stroke of keystrokes(ch)) wc.sendInputEvent(stroke)
        await sleep(KEY_GAP_MS)
      }
      // The last keys handled before the protocol takes the page again.
      await soon(wc.executeJavaScript('0', true), undefined)
    } finally {
      if (paused) await proto!.resume()
    }
    return { ok: true, data: seen ? { typed: 'keys' } : { typed: 'keys', note: 'the page did not report keys arriving; check it with snapshot or text' } }
  }

  /**
   * Until something shows up (or, with `gone`, goes away): text anywhere on
   * the page, an element, or an address. Or just a pause (`ms`).
   */
  private async wait(wc: WebContents, cmd: BrowserCommand): Promise<BrowserResult> {
    const started = Date.now()
    if (cmd.ms !== undefined && !cmd.text && !cmd.ref && !cmd.selector && !cmd.url) {
      const ms = Math.min(Math.max(0, cmd.ms), MAX_WAIT_S * 1000)
      await sleep(ms)
      return { ok: true, data: { waited: ms } }
    }
    const find = finder(cmd.ref, cmd.selector)
    if (!cmd.text && !find && !cmd.url) return { ok: false, error: 'wait needs --text T, --selector CSS, --ref N, --url PART, or --ms N' }
    const limit = Math.min(Math.max(1, cmd.timeout ?? 30), MAX_WAIT_S) * 1000
    const present = async (): Promise<boolean> => {
      if (cmd.url && !wc.getURL().includes(cmd.url)) return false
      for (const frame of this.frames(wc)) {
        if (find) {
          const has = await frame.executeJavaScript(hasScript(find), true).catch(() => false)
          if (typeof has === 'string') throw new Error(has)
          if (has === true && !cmd.text) return true
          if (has !== true) continue
        }
        if (cmd.text) {
          const text = String(await frame.executeJavaScript(textScript, true).catch(() => ''))
          if (text.includes(cmd.text)) return true
          continue
        }
        if (!find) return true
      }
      return !find && !cmd.text
    }
    for (;;) {
      const is = await present()
      if (is !== !!cmd.gone) return { ok: true, data: { waited: Date.now() - started, url: wc.getURL() } }
      if (Date.now() - started > limit) {
        return { ok: false, error: `still ${cmd.gone ? 'there' : 'not there'} after ${Math.round(limit / 1000)} s` }
      }
      await sleep(250)
    }
  }

  /**
   * Files from disk into the page, the way choosing them in the file dialog
   * (or dragging them in from Explorer) would: through the browser's own
   * DevTools protocol, which takes paths. Page script cannot do this; it is
   * not allowed to make a File from a path. The page then sees the usual
   * input and change events (or dragenter/dragover/drop), so uploaders react.
   */
  private async upload(wc: WebContents, p: Protocol, cmd: BrowserCommand): Promise<BrowserResult> {
    const files = cmd.files ?? []
    if (!files.length) return { ok: false, error: 'upload needs --file PATH (more than one is fine)' }
    if (files.length > MAX_UPLOAD_FILES) return { ok: false, error: `upload takes at most ${MAX_UPLOAD_FILES} files at once` }
    for (const f of files) {
      if (!path.isAbsolute(f)) return { ok: false, error: `not a full path: ${f}` }
      const st = await stat(f).catch(() => null)
      if (!st?.isFile()) return { ok: false, error: `no such file: ${f}` }
    }
    if (cmd.drop) {
      const at = await this.point(wc, cmd.ref, cmd.selector, 'upload')
      if ('error' in at) return { ok: false, error: at.error }
      if (!at.point.visible) return { ok: false, error: `cannot drop on it: ${at.point.blocker}` }
      const data = { items: [], files, dragOperationsMask: 1 | 2 | 16 }
      for (const type of ['dragEnter', 'dragOver', 'drop']) await p.send('Input.dispatchDragEvent', { type, x: at.point.x, y: at.point.y, data })
      return { ok: true, data: { count: files.length, dropped: true } }
    }
    const at = await this.locate(wc, cmd.ref, cmd.selector, 'upload')
    if ('error' in at) return { ok: false, error: at.error }
    const token = randomUUID()
    const marked = String(await at.frame.executeJavaScript(markFileFieldScript(at.find, token, files.length), true))
    if (marked === 'nofield') return this.uploadByChooser(wc, p, cmd, files)
    if (marked !== 'ok') return { ok: false, error: marked === 'missing' ? NO_ELEMENT : marked }
    // The field is reached from the top frame, which can look into frames
    // from the same site; one from another site is out of its reach.
    const found = await p.send<{ result: { subtype?: string; objectId?: string } }>('Runtime.evaluate', {
      expression: markedFileFieldExpression(token),
      returnByValue: false,
    })
    const objectId = found.result.subtype === 'node' ? found.result.objectId : undefined
    if (!objectId) return { ok: false, error: 'that file field is inside a frame from another site, which upload cannot reach; try --drop on its drop area' }
    try {
      await p.send('DOM.setFileInputFiles', { files, objectId })
    } finally {
      await p.send('Runtime.releaseObject', { objectId }).catch(() => undefined)
    }
    return { ok: true, data: { count: files.length, dropped: false } }
  }

  /**
   * A button with no file field behind it: the page makes one when clicked
   * and opens the file dialog from it (itch.io's "Upload files" does). So it
   * is clicked with the dialog caught by the protocol before it would show,
   * and answered with the files. Nothing appears on your screen.
   */
  private async uploadByChooser(wc: WebContents, p: Protocol, cmd: BrowserCommand, files: string[]): Promise<BrowserResult> {
    const nothing = 'no file field at that element, and clicking it opened no file dialog; for a drop area, add --drop'
    const at = await this.point(wc, cmd.ref, cmd.selector, 'upload')
    if ('error' in at) return { ok: false, error: at.error }
    let opened: { mode?: string; backendNodeId?: number } | null = null
    const off = p.on('Page.fileChooserOpened', (params) => {
      opened = params as typeof opened
    })
    await p.send('Page.setInterceptFileChooserDialog', { enabled: true })
    try {
      // A file dialog opens only for a real click (the page needs a user
      // gesture), so a covered or hidden button is clicked by script with
      // one granted.
      if (at.point.visible && at.point.lands) await this.mouseClick(p, at.point.x, at.point.y, 1)
      else if (!at.frame.parent) await p.send('Runtime.evaluate', { expression: scriptClickScript(at.find), userGesture: true })
      else return { ok: false, error: `cannot click it: ${at.point.blocker}` }
      for (let waited = 0; !opened && waited < 3000; waited += 50) await sleep(50)
      const chooser = opened as { mode?: string; backendNodeId?: number } | null
      if (!chooser?.backendNodeId) return { ok: false, error: nothing }
      if (chooser.mode === 'selectSingle' && files.length > 1) {
        await p.send('DOM.setFileInputFiles', { files: [], backendNodeId: chooser.backendNodeId }).catch(() => undefined)
        return { ok: false, error: 'that button takes one file; upload them one at a time' }
      }
      await p.send('DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId })
    } finally {
      off()
      await p.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined)
    }
    return { ok: true, data: { count: files.length, dropped: false, note: 'answered the file dialog the button opened' } }
  }
}
