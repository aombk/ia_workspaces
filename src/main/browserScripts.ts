/**
 * The scripts `browserDriver.ts` runs inside the page, one frame at a time.
 *
 * Every script starts with `PRELUDE`, which finds elements the way a person
 * sees them rather than the way `document.querySelector` does: through open
 * shadow roots (web components keep their insides there), so a button inside
 * `<my-uploader>` is found like any other. Frames are the driver's business:
 * each frame, from another site or not, runs its own copy of the script.
 *
 * What is passed in goes through `JSON.stringify`, never pasted into the
 * source as is.
 */

/** Defines `__iaw` in the script's scope. */
const PRELUDE = `const __iaw = (() => {
  const walk = (root, sel, out, one) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.matches(sel)) { out.push(el); if (one) return true }
      if (el.shadowRoot && walk(el.shadowRoot, sel, out, one) && one) return true
    }
    return false
  };
  const all = (sel) => { const out = []; walk(document, sel, out, false); return out };
  const first = (sel) => document.querySelector(sel) || (() => { const out = []; walk(document, sel, out, true); return out[0] || null })();
  /** The element under a point, inside shadow roots too. */
  const at = (x, y) => { let el = document.elementFromPoint(x, y); while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner } return el };
  /** Whether a click at the point lands on el: on it, inside it, or on a label for it. */
  const lands = (el, x, y) => {
    for (let n = at(x, y); n; n = n.parentNode || n.host) { if (n === el) return true; if (n.tagName === 'LABEL' && n.control === el) return true }
    return false
  };
  const describe = (el) => el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '') : 'nothing';
  return { all, first, at, lands, describe };
})();
`

/** A script with the prelude, as one expression. */
const wrap = (body: string): string => `(() => { ${PRELUDE} ${body} })()`

/** The expression for the element a command names: a ref from the last snapshot, or a CSS selector. */
export function finder(ref: string | undefined, selector: string | undefined): string | null {
  if (ref && /^\d{1,6}$/.test(ref)) return `__iaw.first(${JSON.stringify(`[data-iaw-ref="${ref}"]`)})`
  if (selector) return `__iaw.first(${JSON.stringify(selector)})`
  return null
}

/** Whether this frame has the element. Answers true, false, or an error string (a bad selector). */
export const hasScript = (find: string): string => wrap(`try { return !!(${find}) } catch (e) { return 'bad selector: ' + e.message }`)

/**
 * Every visible thing a person could click or type into in this frame,
 * numbered from `start`. What the agent reads instead of a screenshot when it
 * wants to act. Refs from an earlier snapshot are taken off first, so an
 * element that has gone hidden cannot answer to a number that is now another's.
 */
export const snapshotScript = (start: number, max: number): string =>
  wrap(`
  for (const old of __iaw.all('[data-iaw-ref]')) old.removeAttribute('data-iaw-ref');
  const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],[role=combobox],[role=textbox],[contenteditable=true],[contenteditable=""],[onclick],[draggable=true]';
  const out = [];
  let n = ${start};
  for (const el of __iaw.all(sel)) {
    if (n - ${start} >= ${max}) break;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    // A file field is listed even hidden: uploaders hide the real one behind
    // a styled button, and upload needs it.
    const fileField = el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'file';
    const hidden = r.width < 1 || r.height < 1 || st.visibility === 'hidden' || st.display === 'none';
    if (hidden && !fileField) continue;
    if (el.disabled) continue;
    const ref = String(++n);
    el.setAttribute('data-iaw-ref', ref);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? 'input:' + (el.type || 'text') : el.isContentEditable ? 'editor' : tag);
    const name = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const extra = tag === 'a' ? ' -> ' + el.getAttribute('href') : '';
    const where = el.getRootNode() !== document ? ' (inside ' + __iaw.describe(el.getRootNode().host) + ')' : '';
    const state = fileField && (hidden || Number(st.opacity) === 0 || r.right < 0 || r.width < 2) ? ' (hidden file field)'
      : r.top > innerHeight || r.bottom < 0 ? ' (off screen)' : '';
    out.push('[' + ref + '] ' + role + ' "' + name + '"' + extra + where + state);
  }
  return { url: location.href, title: document.title, elements: out, next: n };
`)

/** The text a person reads in this frame, shadow roots included. */
export const textScript = wrap(`
  const parts = [document.body ? document.body.innerText : ''];
  for (const host of __iaw.all('*')) if (host.shadowRoot) { const t = host.shadowRoot.textContent.replace(/\\s+/g, ' ').trim(); if (t) parts.push(t) }
  return parts.join('\\n');
`)

/**
 * Brings the element into view and answers the middle of its box in this
 * frame's viewport, and whether a click there would land on it (and if not,
 * what is in the way). Null when there is no such element.
 */
export const pointScript = (find: string, scroll = true): string =>
  wrap(`
  const el = ${find}; if (!el) return null;
  ${scroll ? "el.scrollIntoView({ block: 'center', inline: 'center' });" : ''}
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return { x: 0, y: 0, visible: false, lands: false, blocker: 'it has no size on screen' };
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const lands = __iaw.lands(el, x, y);
  return { x, y, visible: true, lands, blocker: lands ? '' : __iaw.describe(__iaw.at(x, y)) };
`)

/** The element brought into view, and its box on the frame's screen. */
export const rectScript = (find: string): string =>
  wrap(`
  const el = ${find}; if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
`)

/** The click a script can do, for an element no mouse can reach. */
export const scriptClickScript = (find: string): string =>
  wrap(`const el = ${find}; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.focus && el.focus(); el.click(); return true`)

/**
 * Where this frame's content starts inside its parent frame, worked out from
 * inside (it can see its own `<iframe>` element when the parent is the same
 * site). Null when it cannot: the parent is another site.
 */
export const frameOffsetFromInside = wrap(`
  try {
    const fe = window.frameElement; if (!fe) return null;
    const r = fe.getBoundingClientRect(), cs = getComputedStyle(fe);
    return { x: r.left + fe.clientLeft + parseFloat(cs.paddingLeft || '0'), y: r.top + fe.clientTop + parseFloat(cs.paddingTop || '0') };
  } catch (e) { return null }
`)

/** Where each `<iframe>` of this frame has its content, in document order (shadow roots too). */
export const childFrameOffsets = wrap(`
  return __iaw.all('iframe,frame').map((fe) => {
    const r = fe.getBoundingClientRect(), cs = getComputedStyle(fe);
    return { x: r.left + fe.clientLeft + parseFloat(cs.paddingLeft || '0'), y: r.top + fe.clientTop + parseFloat(cs.paddingTop || '0') };
  });
`)

/**
 * Sets a field's text. Answers `ok`, `missing`, or what went wrong.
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
  return wrap(`try {
    const el = ${find}; if (!el) return 'missing';
    el.scrollIntoView({ block: 'center' }); el.focus();
    const text = ${JSON.stringify(text)};
    if (el.isContentEditable) {
      const doc = el.ownerDocument, range = doc.createRange(), root = el.getRootNode(), sel = (root.getSelection ? root : doc).getSelection();
      range.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(range);
      if (!doc.execCommand('insertText', false, text)) { el.textContent = text; el.dispatchEvent(new Event('input', { bubbles: true })) }
      return 'ok';
    }
    let proto = Object.getPrototypeOf(el), desc;
    while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, 'value'))) proto = Object.getPrototypeOf(proto);
    if (!desc || !desc.set) return 'that element takes no text (fill works on inputs, textareas, selects and editable regions; try type)';
    desc.set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  } catch (e) { return 'fill failed in the page: ' + (e && e.message || e) }`)
}

/**
 * Gives the element the keyboard, for `type`. An element that did not have it
 * gets the caret at the end of its text, so typing adds to it.
 */
export const focusScript = (find: string): string =>
  wrap(`
  const el = ${find}; if (!el) return false; el.scrollIntoView({ block: 'center' });
  const root = el.getRootNode();
  const had = (root.activeElement || document.activeElement) === el; el.focus();
  if (!had) {
    if (el.isContentEditable) { const sel = (root.getSelection ? root : document).getSelection(); sel.selectAllChildren(el); sel.collapseToEnd() }
    else if (typeof el.setSelectionRange === 'function') { try { const n = el.value.length; el.setSelectionRange(n, n) } catch (e) {} }
  }
  return true;
`)

/**
 * The file field an element stands for: itself, the field a label is for, or
 * the one file field inside the nearest box around it that has exactly one.
 * Uploaders (FilePond, Dropzone, ...) hide the real field behind a styled
 * button or drop area, and that is what a snapshot lists. Marks it with
 * `data-iaw-upload` and answers `ok`, or a string saying why there is none.
 */
/** 'nofield' when there is none: the page may make one when clicked (see `uploadByChooser`). */
export function markFileFieldScript(find: string, token: string, count: number): string {
  return wrap(`
    const el = ${find}; if (!el) return 'missing';
    const isFile = (e) => !!e && e.tagName === 'INPUT' && String(e.type).toLowerCase() === 'file';
    let field = null;
    if (isFile(el)) field = el;
    else if (el.tagName === 'LABEL' && isFile(el.control)) field = el.control;
    else {
      for (let box = el; box && box.nodeType === 1; box = box.parentElement || (box.getRootNode().host || null)) {
        const all = [...box.querySelectorAll('input[type=file]')].concat(box.shadowRoot ? [...box.shadowRoot.querySelectorAll('input[type=file]')] : []);
        if (all.length === 1) { field = all[0]; break }
        if (all.length > 1) return 'that element has no file field of its own; name one from the snapshot, or add --drop for a drop area';
      }
    }
    if (!field) return 'nofield';
    if (field.files && !field.multiple && ${count} > 1) return 'that file field takes one file; upload them one at a time';
    field.setAttribute('data-iaw-upload', ${JSON.stringify(token)});
    return 'ok';
  `)
}

/** The marked file field, found from the top frame through any same-site frames. */
export const markedFileFieldExpression = (token: string): string =>
  wrap(`
  const sel = ${JSON.stringify(`[data-iaw-upload="${token}"]`)};
  const look = (doc) => {
    const hit = doc.querySelector(sel); if (hit) return hit;
    const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) { const h = el.shadowRoot.querySelector(sel) || walk(el.shadowRoot); if (h) return h } } return null };
    const deep = walk(doc); if (deep) return deep;
    for (const f of doc.querySelectorAll('iframe,frame')) { try { const d = f.contentDocument; if (d) { const h = look(d); if (h) return h } } catch (e) {} }
    return null;
  };
  const field = look(document); if (field) field.removeAttribute('data-iaw-upload');
  return field;
`)
