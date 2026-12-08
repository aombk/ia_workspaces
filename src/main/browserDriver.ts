/**
 * Lets an agent drive a browser pane: open a page, read it, click, fill a
 * field, press a key, see what the console said, take a screenshot.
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
 * Elements are named by a short ref from the last `snapshot` (`click --ref 7`)
 * or by a CSS selector. A ref is an attribute the snapshot put on the element,
 * so it stays put while the page does and simply stops matching when the page
 * changes; a new snapshot gives new ones.
 */
import { webContents, type WebContents } from 'electron'
import { writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export interface BrowserCommand {
  action: 'open' | 'text' | 'snapshot' | 'click' | 'fill' | 'type' | 'press' | 'console' | 'screenshot' | 'back' | 'reload'
  url?: string
  ref?: string
  selector?: string
  text?: string
  key?: string
  out?: string
  errors?: boolean
}

export type BrowserResult = { ok: true; data: unknown } | { ok: false; error: string }

interface ConsoleLine {
  level: string
  text: string
  source: string
  at: number
}

const MAX_CONSOLE = 300
const MAX_TEXT = 100_000

/** Web addresses only, as the address bar allows. */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

/** The page-side script that finds one element, by ref or selector. JSON-quoted in. */
function finder(cmd: BrowserCommand): string | null {
  if (cmd.ref && /^\d{1,6}$/.test(cmd.ref)) return `document.querySelector('[data-iaw-ref="${cmd.ref}"]')`
  if (cmd.selector) return `document.querySelector(${JSON.stringify(cmd.selector)})`
  return null
}

/**
 * The page-side script that sets a field's text. Answers `ok`, `missing`, or
 * what went wrong.
 *
 * A field gets the native `value` setter (setting `.value` alone is invisible
 * to React and friends) and the events a framework listens for. The setter is
 * the one the element's own prototype chain has, not one picked by
 * `instanceof`: that test fails for an element from another frame, and the
 * input setter called on a textarea throws "Illegal invocation". An editable
 * region (a rich editor) gets the text through the browser's own editing,
 * which is what such editors listen to.
 */
export function fillScript(find: string, text: string): string {
  return `(() => { try {
    const el = ${find}; if (!el) return 'missing';
    el.scrollIntoView({ block: 'center' }); el.focus();
    const text = ${JSON.stringify(text)};
    if (el.isContentEditable) {
      const doc = el.ownerDocument, range = doc.createRange(), sel = doc.getSelection();
      range.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(range);
      if (!doc.execCommand('insertText', false, text)) { el.textContent = text; el.dispatchEvent(new Event('input', { bubbles: true })) }
      return 'ok';
    }
    let proto = Object.getPrototypeOf(el), desc;
    while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, 'value'))) proto = Object.getPrototypeOf(proto);
    if (!desc || !desc.set) return 'that element takes no text (fill works on inputs, textareas, selects and editable regions; try type)';
    desc.set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  } catch (e) { return 'fill failed in the page: ' + (e && e.message || e) } })()`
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

const WATCH_KEY = `(() => { window.__iawKey = null;
  addEventListener('keydown', (e) => { window.__iawKey = { prevented: e.defaultPrevented, focused: document.hasFocus() } }, { once: true }) })()`
const READ_KEY = `new Promise((r) => setTimeout(() => r(window.__iawKey), 30))`

/**
 * Every visible thing a person could click or type into, numbered. What the
 * agent reads instead of a screenshot when it wants to act.
 */
const SNAPSHOT = `(() => {
  const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[contenteditable=true],[onclick]'
  const out = []
  let n = 0
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect()
    const st = getComputedStyle(el)
    if (r.width < 1 || r.height < 1 || st.visibility === 'hidden' || st.display === 'none') continue
    if (el.disabled) continue
    const ref = String(++n)
    el.setAttribute('data-iaw-ref', ref)
    const tag = el.tagName.toLowerCase()
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? 'input:' + (el.type || 'text') : tag)
    const name = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
    const extra = tag === 'a' ? ' -> ' + el.getAttribute('href') : ''
    out.push('[' + ref + '] ' + role + ' "' + name + '"' + extra + (r.top > innerHeight || r.bottom < 0 ? ' (off screen)' : ''))
    if (n >= 400) break
  }
  return { url: location.href, title: document.title, elements: out }
})()`

/**
 * A picture of the page as the pane shows it.
 *
 * Asked of the guest first. A `<webview>` guest cannot always answer
 * (measured: Electron 43 fails it with `UnknownVizError`), so the fallback is
 * the window around it, cut to the element's box: the same pixels.
 */
async function capture(guest: WebContents): Promise<Electron.NativeImage> {
  try {
    const image = await guest.capturePage()
    if (!image.isEmpty()) return image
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
  return image
}

export class BrowserDriver {
  private readonly panes = new Map<string, WebContents>()
  private readonly consoles = new Map<number, ConsoleLine[]>()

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
    if (!this.consoles.has(guest.id)) {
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
        for (const [pane, wc] of this.panes) if (wc === guest) this.panes.delete(pane)
      })
    }
    return true
  }

  async run(paneId: string, cmd: BrowserCommand): Promise<BrowserResult> {
    const wc = this.panes.get(paneId)
    if (!wc || wc.isDestroyed()) {
      return { ok: false, error: 'that pane is not a browser pane on screen (open it with iaw open --url, then try again)' }
    }
    try {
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
          const text = String(await wc.executeJavaScript('document.body ? document.body.innerText : ""', true))
          return { ok: true, data: { url: wc.getURL(), title: wc.getTitle(), text: text.slice(0, MAX_TEXT) } }
        }
        case 'snapshot':
          return { ok: true, data: await wc.executeJavaScript(SNAPSHOT, true) }
        case 'click': {
          const find = finder(cmd)
          if (!find) return { ok: false, error: 'click needs --ref N (from snapshot) or --selector CSS' }
          const done = await wc.executeJavaScript(
            `(() => { const el = ${find}; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.focus?.(); el.click(); return true })()`,
            true
          )
          return done ? { ok: true, data: { url: wc.getURL() } } : { ok: false, error: 'no such element (take a new snapshot)' }
        }
        case 'fill': {
          const find = finder(cmd)
          if (!find) return { ok: false, error: 'fill needs --ref N or --selector CSS' }
          if (cmd.text === undefined) return { ok: false, error: 'fill needs --text' }
          const done = String(await wc.executeJavaScript(fillScript(find, cmd.text), true))
          if (done === 'ok') return { ok: true, data: {} }
          if (done === 'missing') return { ok: false, error: 'no such element (take a new snapshot)' }
          return { ok: false, error: done }
        }
        case 'type': {
          // Text as if typed: it goes through the page's own editing, so rich
          // editors that ignore a set value (Summernote, CodeMirror, ...) take it.
          // It lands at the caret, or replaces the selection (press Ctrl+a
          // first to replace everything); an element named here that did not
          // have the keyboard gets the caret at its end.
          if (!cmd.text) return { ok: false, error: 'type needs --text' }
          const find = finder(cmd)
          if (find) {
            const found = await wc.executeJavaScript(
              `(() => { const el = ${find}; if (!el) return false; el.scrollIntoView({ block: 'center' });
                const had = el.ownerDocument.activeElement === el; el.focus();
                if (!had) {
                  if (el.isContentEditable) { const sel = el.ownerDocument.getSelection(); sel.selectAllChildren(el); sel.collapseToEnd() }
                  else if (typeof el.setSelectionRange === 'function') { try { const n = el.value.length; el.setSelectionRange(n, n) } catch {} }
                }
                return true })()`,
              true
            )
            if (!found) return { ok: false, error: 'no such element (take a new snapshot)' }
          }
          await wc.insertText(cmd.text)
          return { ok: true, data: {} }
        }
        case 'press': {
          const chord = parseChord(cmd.key ?? '')
          if (!chord) return { ok: false, error: 'press needs --key, e.g. Enter, Tab, Escape, ArrowDown, a, Ctrl+a, Shift+Tab' }
          const { modifiers } = chord
          // A letter with a modifier is named in capitals (`Ctrl+A`). Measured:
          // a lower-case one with Ctrl held never reaches the page at all.
          const key = modifiers.length && /^[a-z]$/.test(chord.key) ? chord.key.toUpperCase() : chord.key
          const command = editCommand(chord)
          // Whether the page took the key itself, read after every listener
          // on the way has had it (the window is the last stop).
          if (command) await wc.executeJavaScript(WATCH_KEY, true)
          wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers })
          // A printable key types its character, unless a modifier other than
          // Shift turns it into a shortcut.
          if (key.length === 1 && modifiers.every((m) => m === 'shift')) wc.sendInputEvent({ type: 'char', keyCode: key, modifiers })
          wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers })
          if (command) {
            // The browser runs Ctrl+A, Ctrl+V and friends only in a page that
            // has the keyboard, and the browser pane usually does not: you are
            // typing somewhere else. Measured: the page sees Ctrl+A, nothing
            // gets selected. So unless the page handled the key itself, do
            // what the key means. Never both: a paste twice is two pastes.
            const seen = (await wc.executeJavaScript(READ_KEY, true)) as { prevented: boolean; focused: boolean } | null
            if (seen && !seen.prevented && !seen.focused) wc[command]()
          }
          return { ok: true, data: {} }
        }
        case 'console': {
          const lines = this.consoles.get(wc.id) ?? []
          const shown = cmd.errors ? lines.filter((l) => l.level === 'error' || l.level === 'warning') : lines
          return { ok: true, data: shown.slice(-100) }
        }
        case 'screenshot': {
          const image = await capture(wc)
          const file = cmd.out
            ? path.resolve(cmd.out)
            : path.join(os.tmpdir(), 'iaw-browser', `shot-${Date.now()}.png`)
          if (!file.toLowerCase().endsWith('.png')) return { ok: false, error: '--out must be a .png file' }
          await mkdir(path.dirname(file), { recursive: true })
          await writeFile(file, image.toPNG())
          return { ok: true, data: { file } }
        }
      }
      return { ok: false, error: 'unknown browser action' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}
