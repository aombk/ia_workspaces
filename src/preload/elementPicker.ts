/**
 * Pointing at an element of the page in a browser pane.
 *
 * Runs in the guest preload's isolated world, and only between the pane's
 * button being pressed and one click or Escape. While it is on, the page gets
 * no mouse: the click that picks a Delete button must not press it. What is
 * sent is the one element you clicked, never what is typed into it.
 */

let stop: (() => void) | null = null

const SWALLOWED = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'touchstart', 'touchend'] as const

export function stopPicking(): void {
  stop?.()
}

export function startPicking(done: (picked: object | null) => void): void {
  stopPicking()
  // A closed shadow root: the page can neither style the outline nor read it.
  const host = document.createElement('div')
  host.style.cssText = 'all:initial;position:fixed;inset:0;width:100%;height:100%;margin:0;border:0;padding:0;background:none;pointer-events:none;z-index:2147483647'
  const root = host.attachShadow({ mode: 'closed' })
  const box = document.createElement('div')
  box.style.cssText = 'position:fixed;display:none;box-sizing:border-box;border:2px solid #3b82f6;background:rgba(59,130,246,.18);border-radius:2px'
  const label = document.createElement('div')
  label.style.cssText = 'position:fixed;display:none;font:11px/1.5 system-ui,sans-serif;color:#fff;background:#1d4ed8;padding:1px 6px;border-radius:3px;white-space:nowrap;max-width:90vw;overflow:hidden;text-overflow:ellipsis'
  root.append(box, label)
  document.documentElement.appendChild(host)
  // Over the page's own dialogs too, which are drawn above any z-index.
  try {
    host.setAttribute('popover', 'manual')
    host.showPopover()
  } catch {
    /* drawn by z-index alone */
  }

  let over: Element | null = null
  const outline = (): void => {
    const r = over?.isConnected ? over.getBoundingClientRect() : null
    box.style.display = label.style.display = r ? 'block' : 'none'
    if (!r || !over) return
    box.style.left = `${r.left}px`
    box.style.top = `${r.top}px`
    box.style.width = `${r.width}px`
    box.style.height = `${r.height}px`
    label.textContent = `${shortName(over)}  ${Math.round(r.width)} × ${Math.round(r.height)}`
    label.style.left = `${Math.max(0, Math.min(r.left, innerWidth - 120))}px`
    label.style.top = `${r.top >= 22 ? r.top - 20 : Math.min(r.bottom + 2, innerHeight - 20)}px`
  }
  const at = (e: Event): Element | null => {
    const first = e.composedPath()[0]
    return first instanceof Element ? first : null
  }

  const move = (e: PointerEvent): void => {
    if (!e.isTrusted) return
    e.stopImmediatePropagation()
    over = at(e)
    outline()
  }
  let picked = false
  let finish: (() => void) | null = null
  const press = (e: Event): void => {
    if (!e.isTrusted) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (picked && (e.type === 'pointerup' || e.type === 'click')) setTimeout(() => finish?.(), 120)
    // On the press, not the click: a disabled button gets no click.
    if (picked || e.type !== 'pointerdown' || (e as PointerEvent).button !== 0) return
    const element = at(e)
    if (!element) return
    picked = true
    const what = describe(element)
    host.remove()
    // The rest of this click is still the picker's, however long it is held,
    // and by then the outline is off the screen for the picture.
    finish = () => {
      if (stop !== end) return
      end()
      done(what)
    }
  }
  const key = (e: KeyboardEvent): void => {
    if (!e.isTrusted || e.key !== 'Escape') return
    e.preventDefault()
    e.stopImmediatePropagation()
    end()
    done(null)
  }
  const end = (): void => {
    if (stop !== end) return
    stop = null
    host.remove()
    window.removeEventListener('pointermove', move, true)
    window.removeEventListener('scroll', outline, true)
    window.removeEventListener('keydown', key, true)
    for (const name of SWALLOWED) window.removeEventListener(name, press, true)
  }
  stop = end
  window.addEventListener('pointermove', move, true)
  window.addEventListener('scroll', outline, true)
  window.addEventListener('keydown', key, true)
  for (const name of SWALLOWED) window.addEventListener(name, press, { capture: true, passive: false })
}

function shortName(el: Element): string {
  const classes = [...el.classList].slice(0, 2).map((c) => `.${c}`)
  return el.localName + (el.id ? `#${el.id}` : classes.join(''))
}

function describe(el: Element): object {
  const r = el.getBoundingClientRect()
  return { url: location.href, selector: selectorFor(el), tag: openingTag(el), text: textOf(el), styles: stylesOf(el), rect: { x: r.x, y: r.y, width: r.width, height: r.height } }
}

/** `<button class="…">`, without a field's value: it may be a password. */
function openingTag(el: Element): string {
  const copy = el.cloneNode(false) as Element
  copy.removeAttribute('value')
  copy.removeAttribute('srcdoc')
  for (const a of [...copy.attributes]) if (a.value.length > 120) copy.setAttribute(a.name, `${a.value.slice(0, 119)}…`)
  return copy.outerHTML.replace(/<\/[^<>]*>$/, '')
}

function textOf(el: Element): string {
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)) return ''
  return (el instanceof HTMLElement ? el.innerText : el.textContent ?? '').slice(0, 800)
}

function stylesOf(el: Element): string[] {
  const s = getComputedStyle(el)
  const names = ['display', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'padding', 'margin', 'border-radius']
  const dull = new Set(['0px', 'rgba(0, 0, 0, 0)', ''])
  return names.map((n) => [n, s.getPropertyValue(n)]).filter(([, v]) => !dull.has(v)).map(([n, v]) => `${n}: ${v}`)
}

/** The shortest of the usual ways to name an element that names only it. */
function selectorFor(el: Element): string {
  const root = el.getRootNode() as Document | ShadowRoot
  const only = (selector: string): boolean => {
    try {
      return root.querySelectorAll(selector).length === 1
    } catch {
      return false
    }
  }
  const own = (e: Element): string | null => {
    if (e.id && only(`#${CSS.escape(e.id)}`)) return `#${CSS.escape(e.id)}`
    for (const name of ['data-testid', 'data-test', 'name', 'aria-label']) {
      const value = e.getAttribute(name)
      const selector = value && value.length < 80 ? `${e.localName}[${name}="${CSS.escape(value)}"]` : ''
      if (selector && only(selector)) return selector
    }
    return null
  }
  const parts: string[] = []
  for (let e: Element | null = el; e; e = e.parentElement) {
    const named = own(e)
    if (named) {
      parts.unshift(named)
      break
    }
    const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.localName === e!.localName) : []
    parts.unshift(CSS.escape(e.localName) + (same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ''))
    if (parts.length > 1 && only(parts.join(' > '))) break
  }
  return parts.join(' > ')
}
