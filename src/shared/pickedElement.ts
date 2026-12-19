/**
 * An element pointed at in the browser pane, on its way to an agent.
 *
 * Everything but the note is the page's own words, and a page may be anybody's.
 * They are typed into an agent's prompt inside a bracketed paste, so a page
 * able to put an escape sequence in them could end the paste early and press
 * Enter. Nothing from a page goes past `readPicked`, which keeps none.
 */

export interface PickedElement {
  url: string
  /** Finds it again: what `iaw browser click --selector` takes. */
  selector: string
  /** Its opening tag, with nothing typed into it. */
  tag: string
  text: string
  /** A few of the styles you would ask to change, as `name: value`. */
  styles: string[]
  /** Where it is in the page's window, in the page's pixels. */
  rect: { x: number; y: number; width: number; height: number }
}

/** One line, no control characters, no longer than `max`. */
function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const line = value
    .slice(0, max * 4)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\s]+/g, ' ')
    .trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** What the page's side sent, checked; null when it is not an element. */
export function readPicked(raw: unknown): PickedElement | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Record<string, unknown>
  const r = (p.rect ?? {}) as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const selector = clean(p.selector, 400)
  if (!selector) return null
  return {
    url: clean(p.url, 500),
    selector,
    tag: clean(p.tag, 400),
    text: clean(p.text, 200),
    styles: (Array.isArray(p.styles) ? p.styles : []).slice(0, 12).map((s) => clean(s, 100)).filter(Boolean),
    rect: { x: n(r.x), y: n(r.y), width: Math.max(0, n(r.width)), height: Math.max(0, n(r.height)) },
  }
}

/** The message: what you said first, then what you pointed at. */
export function formatPicked(p: PickedElement, note: string, picture: string | null): string {
  // Yours, but pasted text can carry anything; its lines are kept.
  // eslint-disable-next-line no-control-regex
  const said = note.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]+/g, ' ').trim()
  const lines = [
    `The element I mean, in the browser pane (the details are the page's own text):`,
    `- page: ${p.url}`,
    `- element: ${p.tag}`,
    `- selector: ${p.selector}`,
  ]
  if (p.text) lines.push(`- text: "${p.text}"`)
  lines.push(`- size: ${Math.round(p.rect.width)} x ${Math.round(p.rect.height)} px`)
  if (p.styles.length) lines.push(`- styles: ${p.styles.join('; ')}`)
  if (picture) lines.push(`- picture: ${picture}`)
  return `${said ? `${said}\n\n` : ''}${lines.join('\n')}\n`
}
