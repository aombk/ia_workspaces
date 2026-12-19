/**
 * `iaw screen`: an agent looking at this computer's screen and using its mouse
 * and keyboard, for the programs no command line or browser pane reaches.
 *
 * What keeps it in hand:
 *
 * - A pane may do none of it until you allow that pane, and a panel on screen
 *   says who is at it, with a Stop button. Stop takes the permission back.
 * - It waits while you are using the mouse or keyboard, and typing stops if
 *   you start.
 * - It acts only on what the agent has seen. A click goes through only when the
 *   same program is still at that spot as in the screenshot, and typing only
 *   when the program last clicked, focused or pictured is still in front. You
 *   switching windows in the meantime must not send it into your own document.
 * - It will not click or type into this app. The question that grants the
 *   permission is in this app, and so is every other pane; an agent that could
 *   press those buttons would be answering for you.
 *
 * Positions are pixels of the last screenshot that pane took, which is the
 * picture the agent has in front of it. They are turned into desktop pixels
 * here, so nobody outside this file deals in scaling or monitors.
 *
 * Windows only for now; the helper it drives is `screenHelper.ts`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SCREEN_HELPER } from './screenHelper'

export interface ScreenCommand {
  action: 'windows' | 'focus' | 'screenshot' | 'click' | 'move' | 'drag' | 'scroll' | 'type' | 'press'
  /** A window: part of its title, its program's name, or its id. */
  window?: string
  /** Which monitor, from 1; 1 is the main one. */
  display?: number
  out?: string
  x?: number
  y?: number
  toX?: number
  toY?: number
  /** Notches of the wheel; down and right are positive. */
  dx?: number
  dy?: number
  button?: 'left' | 'right' | 'middle'
  double?: boolean
  text?: string
  key?: string
}

export interface ScreenWindow {
  hwnd: string
  pid: number
  title: string
  app: string
  x: number
  y: number
  w: number
  h: number
  minimized: boolean
  front: boolean
}

interface Display {
  x: number
  y: number
  w: number
  h: number
  primary: boolean
}

/** The piece of desktop a screenshot showed, and the size of the picture. */
export interface View {
  x: number
  y: number
  w: number
  h: number
  ow: number
  oh: number
}

/** A window's left, top, right, bottom and process, as the helper lists them front to back. */
export type Placed = readonly [number, number, number, number, number]

/** The process whose window shows at a point, or 0 for none. */
export function pidAt(stack: readonly Placed[], x: number, y: number): number {
  return stack.find(([l, t, r, b]) => x >= l && y >= t && x < r && y < b)?.[4] ?? 0
}

export type ScreenResult = { ok: true; data?: Record<string, unknown> } | { ok: false; error: string }

/** The longest side of a screenshot. Bigger only gets shrunk on its way to a model. */
const MAX_SIDE = 1600

/** How big a picture of `w` by `h` is made. Never enlarged. */
export function pictureSize(w: number, h: number): { ow: number; oh: number } {
  const k = Math.min(1, MAX_SIDE / Math.max(w, h))
  return { ow: Math.max(1, Math.round(w * k)), oh: Math.max(1, Math.round(h * k)) }
}

/** A point on the picture as a point on the desktop, or null when it is off the picture. */
export function toDesktop(view: View, x: number, y: number): { x: number; y: number } | null {
  if (!(x >= 0 && y >= 0 && x < view.ow && y < view.oh)) return null
  return {
    x: view.x + Math.min(view.w - 1, Math.floor(((x + 0.5) * view.w) / view.ow)),
    y: view.y + Math.min(view.h - 1, Math.floor(((y + 0.5) * view.h) / view.oh)),
  }
}

/** The window meant: by id, then exact title, then part of a title, then program. */
export function findWindow(windows: readonly ScreenWindow[], name: string): ScreenWindow | undefined {
  const want = name.trim().toLowerCase()
  if (!want) return undefined
  return (
    windows.find((w) => w.hwnd === want) ??
    windows.find((w) => w.title.toLowerCase() === want) ??
    windows.find((w) => w.title.toLowerCase().includes(want)) ??
    windows.find((w) => w.app.toLowerCase() === want.replace(/\.exe$/, ''))
  )
}

const KEYS = new Map<string, number>(
  Object.entries({
    ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, super: 0x5b, meta: 0x5b,
    enter: 0x0d, return: 0x0d, tab: 0x09, esc: 0x1b, escape: 0x1b, space: 0x20, backspace: 0x08,
    delete: 0x2e, del: 0x2e, insert: 0x2d, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
    left: 0x25, up: 0x26, right: 0x27, down: 0x28, menu: 0x5d, printscreen: 0x2c,
    plus: 0xbb, '=': 0xbb, minus: 0xbd, '-': 0xbd, ',': 0xbc, '.': 0xbe,
  })
)

/** `ctrl+shift+s` as key codes, or null when a part of it is not a key we know. */
export function keyCodes(combo: string): number[] | null {
  const codes: number[] = []
  for (const part of combo.toLowerCase().split('+').map((p) => p.trim())) {
    const f = /^f(\d{1,2})$/.exec(part)
    const named = KEYS.get(part)
    if (/^[a-z0-9]$/.test(part)) codes.push(part.toUpperCase().charCodeAt(0))
    else if (f && Number(f[1]) >= 1 && Number(f[1]) <= 24) codes.push(0x6f + Number(f[1]))
    else if (named !== undefined) codes.push(named)
    else return null
  }
  return codes
}

/** JSON for the helper, whose input is read in the machine's own code page. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x00-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

/** Long enough for the helper's first start, which compiles it, and a long text typed. */
const CALL_TIMEOUT_MS = 60_000

/** How long the person must have been still, and how long to wait for that. */
const QUIET_MS = 1200
const TURN_MS = 15_000

/** About what fits in `CALL_TIMEOUT_MS`. */
const MAX_TYPED = 5000

export interface ScreenDeps {
  /** Where the helper script is written. */
  dataDir: string
  /** Whether a window is this app's, which nothing here may act on. */
  isOurs(win: { pid: number; app: string }): boolean
  /** Said each time a pane does something, for the panel on screen. */
  onUse(paneId: string): void
}

export class ScreenControl {
  private helper: ChildProcess | null = null
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>()
  private readonly views = new Map<string, View & { stack: readonly Placed[] }>()
  /** The process each pane's typing is meant for: see the note at the top. */
  private readonly into = new Map<string, number>()
  /** One thing at a time: two panes at one mouse would be neither's doing. */
  private queue: Promise<unknown> = Promise.resolve()
  /** Bumped by Stop, so what was already waiting in line does not run. */
  private readonly stops = new Map<string, number>()
  private shots = 0

  constructor(private readonly deps: ScreenDeps) {}

  run(paneId: string, cmd: ScreenCommand): Promise<ScreenResult> {
    const stops = this.stops.get(paneId) ?? 0
    const stopped = () => (this.stops.get(paneId) ?? 0) !== stops
    const turn = this.queue.then(async (): Promise<ScreenResult> => {
      if (stopped()) return { ok: false, error: STOPPED }
      this.deps.onUse(paneId)
      try {
        return await this.act(paneId, cmd, () => {
          if (stopped()) throw new Error(STOPPED)
        })
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    })
    this.queue = turn
    return turn
  }

  /** The Stop button: drops what this pane has waiting, and what is running. */
  stop(paneId: string): void {
    this.stops.set(paneId, (this.stops.get(paneId) ?? 0) + 1)
    this.views.delete(paneId)
    this.into.delete(paneId)
    this.end(STOPPED)
  }

  dispose(): void {
    this.end('the app is closing')
  }

  /** `check` throws once Stop was pressed; called before anything is touched. */
  private async act(paneId: string, cmd: ScreenCommand, check: () => void): Promise<ScreenResult> {
    switch (cmd.action) {
      case 'windows': {
        const all = await this.desktop()
        return { ok: true, data: { windows: all.windows, displays: all.displays } }
      }
      case 'focus': {
        if (!cmd.window) return { ok: false, error: 'focus needs --window' }
        const found = await this.bringUp(cmd.window, check)
        this.into.set(paneId, found.pid)
        return { ok: true, data: { window: found.title } }
      }
      case 'screenshot':
        return this.screenshot(paneId, cmd, check)
      case 'click':
      case 'move':
      case 'scroll':
      case 'drag': {
        const view = this.views.get(paneId)
        if (!view) return { ok: false, error: 'take a screenshot first: positions are pixels of the last one (iaw screen screenshot)' }
        if (cmd.x === undefined || cmd.y === undefined) return { ok: false, error: `${cmd.action} needs --x and --y, in pixels of the last screenshot` }
        const at = toDesktop(view, cmd.x, cmd.y)
        const to = cmd.action === 'drag' ? toDesktop(view, cmd.toX ?? -1, cmd.toY ?? -1) : null
        if (!at || (cmd.action === 'drag' && !to)) return { ok: false, error: `that is outside the last screenshot, which is ${view.ow} x ${view.oh}` }
        await this.turn()
        // Looked at after the wait: a window can have moved while waiting.
        const target = await this.call<ScreenWindow | null>({ op: 'at', ...at })
        const end = to ? await this.call<ScreenWindow | null>({ op: 'at', ...to }) : null
        if (cmd.action !== 'move') {
          const now = await this.call<Placed[]>({ op: 'stack' })
          for (const p of to ? [at, to] : [at]) {
            if (pidAt(now, p.x, p.y) !== pidAt(view.stack, p.x, p.y)) {
              return { ok: false, error: 'another window is there now than in the last screenshot; nothing was done. Take a new one' }
            }
          }
          await this.allowed(target)
          await this.allowed(end)
        }
        check()
        const pid = target?.pid ?? 0
        if (cmd.action === 'move') await this.call({ op: 'move', ...at })
        else if (cmd.action === 'click') await this.call({ op: 'click', ...at, button: cmd.button ?? 'left', times: cmd.double ? 2 : 1, pid })
        else if (cmd.action === 'scroll') await this.call({ op: 'scroll', ...at, dx: notches(cmd.dx), dy: notches(cmd.dy ?? (cmd.dx === undefined ? 3 : 0)), pid })
        else await this.call({ op: 'drag', ...at, tx: to!.x, ty: to!.y, pid, toPid: end?.pid ?? 0 })
        if (cmd.action === 'click' || cmd.action === 'drag') this.into.set(paneId, pid)
        return { ok: true, data: { window: nameOf(target) } }
      }
      case 'type':
      case 'press': {
        const vks = cmd.action === 'press' ? keyCodes(cmd.key ?? '') : null
        const text = cmd.text ?? ''
        if (cmd.action === 'press' && !vks) return { ok: false, error: 'press needs --key, such as enter, f5 or ctrl+shift+s' }
        if (cmd.action === 'type' && !text) return { ok: false, error: 'type needs --text' }
        if (text.length > MAX_TYPED) return { ok: false, error: `that is ${text.length} characters; type at most ${MAX_TYPED} at a time` }
        if (cmd.window) this.into.set(paneId, (await this.bringUp(cmd.window, check)).pid)
        const pid = this.into.get(paneId)
        if (pid === undefined) return { ok: false, error: `say where: --window, or click in the window first (or take a screenshot, and it goes to what was in front then)` }
        await this.turn()
        const target = await this.call<ScreenWindow | null>({ op: 'front' })
        await this.allowed(target)
        if (target?.pid !== pid) return { ok: false, error: `"${nameOf(target)}" is in front now, not the window you were using; nothing was typed. Use --window, or take a new screenshot` }
        check()
        if (vks) await this.call({ op: 'press', vks, pid })
        else {
          const typed = await this.call<number>({ op: 'type', text, pid })
          if (typed < text.length) {
            return { ok: false, error: `typing stopped after ${typed} of ${text.length} characters: the window changed, or the mouse or keyboard was used` }
          }
        }
        return { ok: true, data: { window: nameOf(target) } }
      }
      default:
        return { ok: false, error: 'unknown screen action' }
    }
  }

  private async screenshot(paneId: string, cmd: ScreenCommand, check: () => void): Promise<ScreenResult> {
    let area: { x: number; y: number; w: number; h: number }
    let of: string
    const { displays } = await this.desktop()
    if (cmd.window) {
      const found = await this.bringUp(cmd.window, check)
      // Cut to the desktop: a maximised window reaches a little past its edge.
      const x = Math.max(found.x, Math.min(...displays.map((d) => d.x)))
      const y = Math.max(found.y, Math.min(...displays.map((d) => d.y)))
      const right = Math.min(found.x + found.w, Math.max(...displays.map((d) => d.x + d.w)))
      const bottom = Math.min(found.y + found.h, Math.max(...displays.map((d) => d.y + d.h)))
      area = { x, y, w: right - x, h: bottom - y }
      if (area.w < 1 || area.h < 1) return { ok: false, error: 'that window is off the screen' }
      of = found.title
    } else {
      const n = cmd.display ?? 1
      const d = displays[n - 1]
      if (!d) return { ok: false, error: `there is no display ${n}; this computer has ${displays.length}` }
      area = { x: d.x, y: d.y, w: d.w, h: d.h }
      of = displays.length > 1 ? `display ${n} of ${displays.length}` : 'the screen'
    }
    const size = pictureSize(area.w, area.h)
    const file = cmd.out ?? path.join(os.tmpdir(), `iaw-screen-${process.pid}-${++this.shots}.png`)
    mkdirSync(path.dirname(file), { recursive: true })
    check()
    await this.call({ op: 'capture', ...area, ...size, file })
    this.views.set(paneId, { ...area, ...size, stack: await this.call<Placed[]>({ op: 'stack' }) })
    const front = await this.call<ScreenWindow | null>({ op: 'front' })
    if (front) this.into.set(paneId, front.pid)
    return { ok: true, data: { file, width: size.ow, height: size.oh, of } }
  }

  private async desktop(): Promise<{ windows: ScreenWindow[]; displays: Display[] }> {
    return this.call({ op: 'windows' })
  }

  /** Throws when a window may not be acted on, saying why. */
  private async allowed(win: ScreenWindow | null): Promise<void> {
    if (!win) return
    if (this.deps.isOurs(win)) {
      throw new Error('that is ia_workspaces itself, which this does not click or type into; use the other iaw commands, or --window to bring another program to the front')
    }
    if (!(await this.call<boolean>({ op: 'reach', pid: win.pid }))) {
      throw new Error(`"${nameOf(win)}" runs as administrator, and Windows keeps other programs from controlling it`)
    }
  }

  private async bringUp(name: string, check: () => void): Promise<ScreenWindow> {
    const { windows } = await this.desktop()
    const found = findWindow(windows.filter((w) => !this.deps.isOurs(w)), name)
    if (!found) throw new Error(`no window matches "${name}" (iaw screen windows lists them)`)
    if (found.front && !found.minimized) return found
    await this.turn()
    check()
    if (!(await this.call<boolean>({ op: 'focus', hwnd: found.hwnd }))) throw new Error(`Windows would not bring "${found.title}" to the front`)
    // Again: restoring a minimised window is what gives it a place.
    const now = (await this.desktop()).windows.find((w) => w.hwnd === found.hwnd)
    if (!now) throw new Error('that window has closed')
    return now
  }

  private async turn(): Promise<void> {
    if (!(await this.call<boolean>({ op: 'turn', quiet: QUIET_MS, max: TURN_MS }))) {
      throw new Error('the person is using the mouse or keyboard; try again in a moment')
    }
  }

  // ------------------------------------------------------------- the helper

  private call<T>(request: Record<string, unknown>): Promise<T> {
    const child = this.helper ?? this.start()
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => this.end('the screen helper did not answer'), CALL_TIMEOUT_MS)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      child.stdin!.write(asciiJson({ ...request, id }) + '\n')
    })
  }

  private start(): ChildProcess {
    const script = path.join(this.deps.dataDir, 'screen-helper.ps1')
    writeFileSync(script, SCREEN_HELPER, 'ascii')
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let problem = ''
    this.buffer = ''
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      if (this.helper === child) this.read(chunk)
    })
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (chunk: string) => (problem = (problem + chunk).slice(0, 500)))
    child.stdin!.on('error', () => {})
    const gone = (why: string) => {
      if (this.helper === child) this.end(why)
    }
    child.on('error', (err) => gone(`the screen helper did not start: ${err.message}`))
    child.on('exit', () => gone(`the screen helper stopped${problem.trim() ? `: ${problem.trim()}` : ''}`))
    this.helper = child
    return child
  }

  private read(chunk: string): void {
    this.buffer += chunk
    for (let cut = this.buffer.indexOf('\n'); cut !== -1; cut = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, cut).trim()
      this.buffer = this.buffer.slice(cut + 1)
      let reply: { id?: number; value?: unknown; error?: string }
      try {
        reply = JSON.parse(line)
      } catch {
        continue
      }
      const call = this.pending.get(reply.id ?? -1)
      if (!call) continue
      this.pending.delete(reply.id!)
      clearTimeout(call.timer)
      if (reply.error) call.reject(new Error(reply.error))
      else call.resolve(reply.value ?? null)
    }
  }

  private end(why: string): void {
    const child = this.helper
    this.helper = null
    child?.kill()
    const waiting = [...this.pending.values()]
    this.pending.clear()
    for (const call of waiting) {
      clearTimeout(call.timer)
      call.reject(new Error(why))
    }
  }
}

const STOPPED = 'stopped by the person at the computer'

function notches(n: number | undefined): number {
  return Math.max(-50, Math.min(50, Math.round(n ?? 0)))
}

function nameOf(win: ScreenWindow | null): string {
  return win?.title || win?.app || 'the desktop'
}
