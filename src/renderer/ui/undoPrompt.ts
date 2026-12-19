/**
 * What one prompt changed, and putting it back. See `main/turnFiles.ts`.
 *
 * Three columns: the pane's prompts, the files the picked one changed, and what
 * it did to one of them. Files changed again since start unticked, because
 * putting those back loses the later change as well; the undo itself is listed
 * as a prompt is, so it can be undone the same way.
 */
import { backend } from '../../backend'
import { ago, patchElement } from '../git/common'
import { paneLabel, store } from '../state'
import { holdDialog } from './confirm'
import { showToast } from './toast'
import type { TurnCopy, TurnDetail, TurnFile } from '../../shared/turnFiles'

const known = new Map<string, TurnCopy[]>()
const asking = new Set<string>()
const listeners = new Set<() => void>()
let listening = false

/** Called when what `undoable` answers may have changed. */
export function watchCopies(fn: () => void): void {
  listeners.add(fn)
  if (listening) return
  listening = true
  backend().turnFiles?.onChange((paneId) => void refresh(paneId))
}

async function refresh(paneId: string): Promise<TurnCopy[]> {
  const list = (await backend().turnFiles?.list(paneId).catch(() => [])) ?? []
  known.set(paneId, list)
  for (const fn of listeners) fn()
  return list
}

/** The clocks of the two ends differ by how long the copy took. */
const SLACK_MS = 15_000

/** The copy that goes with a pane's last prompt, sent at `at`, when there is something to put back. */
export function undoable(paneId: string, at: number): TurnCopy | null {
  const list = known.get(paneId)
  if (!list) {
    if (!asking.has(paneId) && backend().turnFiles) {
      asking.add(paneId)
      void refresh(paneId)
    }
    return null
  }
  const last = list[0]
  return last && !last.undo && !last.undone && last.files && last.at >= at - SLACK_MS ? last : null
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag)
  e.className = className
  e.textContent = text
  return e
}

export async function openUndo(paneId: string, pick?: string): Promise<void> {
  const api = backend().turnFiles
  if (!api) return
  let list = await refresh(paneId)
  const pane = store.pane(paneId)

  const overlay = document.getElementById('overlay') as HTMLElement
  const wasHidden = overlay.hidden
  overlay.hidden = false
  const release = holdDialog()
  const panel = el('div', 'settings-panel undo-panel')
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', 'Undo what a prompt changed')
  const head = el('div', 'settings-head')
  head.append(el('h2', '', `Undo what a prompt changed${pane ? ` · ${paneLabel(pane)}` : ''}`))
  const body = el('div', 'undo-body')
  const prompts = el('div')
  const files = el('div')
  const patch = el('div')
  body.append(prompts, files, patch)
  const foot = el('div', 'undo-foot')
  const said = el('span', 'undo-dim')
  const close = el('button', 'btn', 'Close')
  const go = el('button', 'btn primary')
  foot.append(said, close, go)
  panel.append(head, body, foot)
  document.body.appendChild(panel)

  let closed = false
  const finish = (): void => {
    closed = true
    release()
    window.removeEventListener('keydown', onKey, true)
    panel.remove()
    overlay.hidden = wasHidden
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return
    e.stopPropagation()
    finish()
  }
  window.addEventListener('keydown', onKey, true)
  close.addEventListener('click', finish)
  queueMicrotask(() => close.focus())

  let current: TurnCopy | undefined
  let detail: TurnDetail | null = null
  let shownFile = ''
  const ticked = new Set<string>()

  const drawFoot = (): void => {
    const n = ticked.size
    go.disabled = n === 0
    go.textContent = n === 1 ? 'Put 1 file back' : `Put ${n} files back`
    said.textContent = n ? 'You can undo this too: it is added to the list.' : ''
  }

  const drawPrompts = (): void => {
    prompts.replaceChildren()
    const any = list.filter((c) => c.files !== 0)
    if (!any.length) {
      prompts.append(
        el('p', 'undo-note', 'Nothing here yet. Copies are made when you send Claude a prompt in a git project, and are kept for a week.')
      )
    }
    for (const c of any) {
      const row = el('button', 'undo-prompt' + (c.id === current?.id ? ' active' : ''))
      const n = c.files === null ? 'not finished' : c.files === 1 ? '1 file' : `${c.files} files`
      row.append(el('span', 'undo-prompt__text', c.prompt || '(no text)'), el('span', 'undo-dim', `${ago(c.at)} · ${n}${c.undone ? ' · put back' : ''}`))
      row.title = c.prompt
      row.addEventListener('click', () => void select(c))
      prompts.append(row)
    }
  }

  const showDiff = async (file: TurnFile): Promise<void> => {
    if (!current) return
    const id = current.id
    shownFile = file.path
    drawFiles()
    const text = await api.diff(id, file.path)
    if (closed || current?.id !== id || shownFile !== file.path) return
    patch.replaceChildren(text ? patchElement(text) : el('p', 'undo-note', 'There is nothing to show for this one.'))
  }

  const drawFiles = (): void => {
    files.replaceChildren()
    if (!detail) return
    for (const note of detail.notes) files.append(el('p', 'undo-note', note))
    for (const f of detail.files) {
      const row = el('label', 'undo-file' + (f.path === shownFile ? ' active' : ''))
      const box = el('input')
      box.type = 'checkbox'
      box.checked = ticked.has(f.path)
      box.disabled = !!f.kept
      box.addEventListener('change', () => {
        if (box.checked) ticked.add(f.path)
        else ticked.delete(f.path)
        drawFoot()
      })
      const name = el('span', 'undo-file__name', f.path)
      const why = f.kept ? `Left alone: ${f.kept}` : f.since ? 'Changed again since. Putting it back loses that change too.' : ''
      if (why) name.append(el('span', 'undo-file__why undo-dim', why))
      const did = f.change === 'added' ? 'new' : f.change === 'deleted' ? 'deleted' : f.added === null ? 'changed' : `+${f.added} −${f.removed}`
      row.append(box, name, el('span', 'undo-dim', did))
      // The name shows the file; only the box ticks it.
      row.addEventListener('click', (e) => {
        if (e.target === box) return
        e.preventDefault()
        void showDiff(f)
      })
      files.append(row)
    }
  }

  const select = async (c: TurnCopy | undefined): Promise<void> => {
    current = c
    detail = null
    shownFile = ''
    ticked.clear()
    drawPrompts()
    drawFoot()
    patch.replaceChildren()
    files.replaceChildren()
    if (!c) return
    files.append(el('p', 'undo-note', 'Looking at the files…'))
    const got = await api.detail(c.id).catch(() => null)
    if (closed || current?.id !== c.id) return
    detail = got
    if (!got) {
      files.replaceChildren(el('p', 'undo-note', 'The project’s files could not be read.'))
      return
    }
    for (const f of got.files) if (!f.kept && !f.since) ticked.add(f.path)
    drawFiles()
    drawFoot()
    if (got.files[0]) void showDiff(got.files[0])
  }

  go.addEventListener('click', async () => {
    if (!current) return
    go.disabled = true
    said.textContent = 'Putting them back…'
    const res = await api.undo(current.id, [...ticked])
    if (!res.ok) {
      showToast('Nothing was put back', res.error, { kind: 'warn' })
      if (!closed) drawFoot()
      return
    }
    if (res.failed.length) {
      showToast(`${res.failed.length} could not be put back`, `In use by another program? ${res.failed.slice(0, 5).join(', ')}`, { kind: 'warn' })
    } else {
      showToast(res.put === 1 ? '1 file put back' : `${res.put} files put back`, 'Claude has not been told. Say so if you go on from here.')
    }
    if (closed) return
    list = await refresh(paneId)
    await select(list.find((c) => c.id === res.undoId))
  })

  await select(list.find((c) => c.id === pick) ?? list.find((c) => c.files !== 0))
}
