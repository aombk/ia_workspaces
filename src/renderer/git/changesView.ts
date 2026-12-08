/**
 * What has changed in this workspace, and the three steps that move it along.
 *
 * The question you have most often once an agent has been editing is "what did
 * it just do to my repo", and answering it used to mean typing `git diff` and
 * losing your prompt. This is that, standing still — and then the rest of it,
 * because showing someone what changed and then telling them the way to keep it
 * is in the terminal is only half an answer.
 *
 * The view is the three steps and nothing else:
 *
 *   pick (stage)  →  save (commit)  →  send (push)
 *
 * Each is a separate motion with its own gate, in that order, because the whole
 * confusion about git is that those three are three and not one: picked is not
 * saved, and saved is not online. A pane with one "Commit and push" button
 * would be quicker and would teach the opposite of the truth. Every git word on
 * screen carries its plain meaning beside it, for the same reason.
 *
 * Picking works at three sizes — the file, the block, the line — because a file
 * is the wrong unit on the day you have fixed a bug and also left a stray
 * `console.log` three lines further down. Git's own answer to that is `git add
 * -p` and sixteen single-letter replies; this is the same thing with the patch
 * on screen and a tick beside each line. See `src/shared/diffPatch.ts` for the
 * arithmetic, which is where all the difficulty actually is.
 *
 * Nothing here can destroy work. There is no discard and no force anything. The
 * two operations that *undo* — taking back the last save, and folding what is
 * picked into it — keep every file exactly as it is on disk and refuse outright
 * once the save has left this machine, which is the line between correcting
 * yourself and rewriting something somebody else already has.
 */
import { backend } from '../../backend'
import {
  buildPatch,
  hunkCounts,
  hunkLineIndices,
  parsePatch,
  type FilePatch,
  type Hunk,
  type PatchLine,
} from '../../shared/diffPatch'
import { draftMessage } from '../../shared/draftMessage'
import { hostLabel } from '../../shared/gitHosts'
import {
  formatSize,
  LARGE_FILE_BYTES,
  orderFiles,
  REFUSED_FILE_BYTES,
  sizeOn,
  totalOf,
} from '../../shared/gitSize'
import type { ChangedFile, RepoStatus } from '../../shared/types'
import { store } from '../state'
import { confirmDialog } from '../ui/confirm'
import { explain, gitButton, gitWordFirst, plainWord, setButtonLabel } from '../ui/gitWord'
import { patchElement, splitResizer, text } from './common'
import type { RepoSnapshot } from './repoWatch'
import type { GitContext, GitView } from './view'
import {
  addNote,
  clearNotes,
  forgetChangedViews,
  formatReview,
  isViewed,
  lineNumbers,
  notesOf,
  removeNote,
  setViewed,
  type ReviewNote,
} from './review'
import { typeIntoPane } from '../ui/paneInput'
import { showContextMenu } from '../ui/contextMenu'
import { showToast } from '../ui/toast'
import { paneLabel } from '../state'

/** Which of a file's two halves a row is showing. */
type Side = 'picked' | 'changed'

interface Selection {
  repoPath: string
  side: Side
}

export class ChangesView implements GitView {
  readonly element: HTMLDivElement
  private readonly listEl: HTMLDivElement
  private readonly diffEl: HTMLDivElement
  private readonly footEl: HTMLDivElement
  private readonly messageEl: HTMLTextAreaElement
  private readonly draftBtn: HTMLButtonElement
  private readonly saveBtn: HTMLButtonElement
  private readonly sendBtn: HTMLButtonElement
  private readonly footNoteEl: HTMLDivElement
  private readonly undoRow: HTMLDivElement
  /** Built once and relabelled, like the two above — see `renderUndo`. */
  private readonly undoLabel: HTMLSpanElement
  private readonly undoBtn: HTMLButtonElement
  private readonly amendBtn: HTMLButtonElement

  private snapshot: RepoSnapshot | null = null
  private selected: Selection | null = null
  /** The patch currently on screen, parsed, so a tick can be turned into one. */
  private patch: FilePatch | null = null
  /** Ticked line indices within that patch. Cleared whenever the patch is refetched. */
  private ticked = new Set<number>()
  /** The patch line a review note is being written on, if any. See `review.ts`. */
  private noting: number | null = null
  private disposed = false
  /** True once git has answered at all, so "no answer" stops reading as "no repository". */
  private answered = false
  /** Bumped per request so a slow diff can't overwrite a newer one. */
  private token = 0
  /**
   * The last draft this pane wrote into the message box, verbatim.
   *
   * Kept so a second press of *draft* can tell a draft nobody has touched from
   * a sentence somebody typed, and only ask before overwriting the second.
   */
  private lastDraft = ''
  /** True between the press that would overwrite typing and the one that does. */
  private confirmingDraft = false

  constructor(private readonly ctx: GitContext) {
    this.element = document.createElement('div')
    this.element.className = 'changes-view'

    const split = document.createElement('div')
    split.className = 'diff-split'

    this.listEl = document.createElement('div')
    this.listEl.className = 'diff-files'
    split.appendChild(this.listEl)

    split.appendChild(splitResizer(this.listEl, 'files'))

    this.diffEl = document.createElement('div')
    this.diffEl.className = 'diff-body'
    split.appendChild(this.diffEl)

    this.element.appendChild(split)

    // The save box is built once and never replaced, only relabelled. A view
    // that rebuilt it on the poll would take the message out from under
    // somebody halfway through typing it.
    this.footEl = document.createElement('div')
    this.footEl.className = 'diff-foot'

    this.messageEl = document.createElement('textarea')
    this.messageEl.className = 'diff-message'
    this.messageEl.rows = 2
    this.messageEl.spellcheck = false
    this.messageEl.placeholder = 'What did you change? One line is plenty.'
    this.messageEl.addEventListener('input', () => {
      // Typing is an answer to "replace what you typed?" — the answer being
      // that there is now something else here, so ask again next time.
      this.confirmingDraft = false
      this.updateFoot()
    })
    this.messageEl.addEventListener('keydown', (e) => {
      // Ctrl+Enter saves, the convention every commit box has. Enter alone
      // stays a newline: a message is allowed to be more than one line, and a
      // key that saves on the way past is a key that saves by accident.
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        void this.save()
      }
    })
    this.footEl.appendChild(this.messageEl)

    const buttons = document.createElement('div')
    buttons.className = 'diff-foot__buttons'

    this.saveBtn = gitButton('save what you picked', 'git commit', { className: 'diff-btn primary' })
    this.saveBtn.addEventListener('click', () => void this.save())
    explain(this.saveBtn, 'commit')
    buttons.appendChild(this.saveBtn)

    this.sendBtn = gitButton('send your saves', 'git push', { className: 'diff-btn' })
    this.sendBtn.addEventListener('click', () => void this.send())
    explain(this.sendBtn, 'push', 'origin')
    buttons.appendChild(this.sendBtn)

    // On its own line under save and send, and never in the primary style: the
    // message is the part you write, and a button offering to start it should
    // not look like the one that finishes.
    const draftRow = document.createElement('div')
    draftRow.className = 'diff-foot__draft'
    this.draftBtn = gitButton('write a first message from what is picked', 'git diff --cached', {
      className: 'diff-btn',
    })
    this.draftBtn.addEventListener('click', () => void this.draft())
    explain(this.draftBtn, 'diff', 'staged')
    draftRow.appendChild(this.draftBtn)
    buttons.appendChild(draftRow)

    this.footNoteEl = document.createElement('div')
    this.footNoteEl.className = 'diff-foot__note'
    buttons.appendChild(this.footNoteEl)

    this.footEl.appendChild(buttons)

    // The two ways back, on their own line under the two ways forward. Below
    // rather than beside, and never in the primary style: these are for the
    // minute after a save you did not mean to make, not part of the loop.
    //
    // Built once and kept, rather than built when they apply. They used to come
    // and go with the last save's state, and a row that appears under the save
    // button is a row that moves the save button — including in the half-second
    // after you press it, which is the worst possible moment for it to happen.
    this.undoRow = document.createElement('div')
    this.undoRow.className = 'diff-foot__undo'

    this.undoLabel = document.createElement('span')
    this.undoLabel.className = 'diff-foot__undo-label'
    this.undoRow.appendChild(this.undoLabel)

    this.undoBtn = gitButton('undo the last save, keep my files', 'git reset --soft HEAD~1', {
      className: 'diff-btn',
    })
    this.undoBtn.addEventListener('click', () => void this.undoLastSave())
    this.undoRow.appendChild(this.undoBtn)

    this.amendBtn = gitButton('add what is picked to the last save', 'git commit --amend', {
      className: 'diff-btn',
    })
    this.amendBtn.addEventListener('click', () => void this.amend())
    this.undoRow.appendChild(this.amendBtn)

    this.footEl.appendChild(this.undoRow)

    this.element.appendChild(this.footEl)

    const waiting = document.createElement('div')
    waiting.className = 'diff-empty'
    waiting.textContent = 'Reading what has changed…'
    this.listEl.replaceChildren(waiting)
  }

  // ------------------------------------------------------------------ state

  update(snapshot: RepoSnapshot | null): void {
    // Nothing has come back yet. The placeholder the constructor put up stays,
    // because "Reading what has changed…" and "this folder is not a project"
    // are different sentences and only one of them is true at this point — and
    // on a cold start the first answer queues behind whatever the main process
    // is doing to get going, which is long enough to read the wrong one.
    if (!snapshot && !this.answered) {
      this.footEl.hidden = true
      return
    }
    if (snapshot) this.answered = true

    this.snapshot = snapshot
    const status = snapshot?.status

    // A file that stopped being changed should not leave its diff on screen.
    if (this.selected && !status?.files.some((f) => f.repoPath === this.selected!.repoPath)) {
      this.selected = null
    }

    this.render()
    void this.loadDiff()
  }

  private render(): void {
    this.renderList()
    this.updateFoot()
  }

  // ------------------------------------------------------------- file list

  private renderList(): void {
    this.listEl.replaceChildren()
    const status = this.snapshot?.status

    if (!status?.root) {
      const note = document.createElement('div')
      note.className = 'diff-empty'
      note.textContent = 'This folder is not part of a project git is watching.'
      this.listEl.appendChild(note)
      return
    }

    const files = status.files
    // A file viewed and changed since is not viewed any more.
    const root = this.ctx.root()
    void forgetChangedViews(root, (repoPath) => {
      const file = files.find((f) => f.repoPath === repoPath)
      return file ? backend().fileStamp(file.path) : Promise.resolve(null)
    }).then((dropped) => {
      if (dropped && !this.disposed && this.ctx.root() === root) this.renderList()
    })

    // With nothing changed there is nothing to sort into groups, and two
    // headings explaining which half of nothing you are looking at read as a
    // contradiction. One sentence.
    if (!files.length) {
      const empty = document.createElement('div')
      empty.className = 'diff-empty'
      empty.textContent = 'Nothing has changed since the last save.'
      this.listEl.appendChild(empty)
      return
    }

    this.listEl.appendChild(this.orderControl())

    const order = store.settings.gitFileOrder
    const conflicted = files.filter((f) => f.conflicted)
    const picked = orderFiles(
      files.filter((f) => f.picked && !f.conflicted),
      'picked',
      order
    )
    const changed = orderFiles(
      files.filter((f) => f.changed && !f.conflicted),
      'changed',
      order
    )

    if (conflicted.length) {
      this.group(
        [gitWordFirst('conflict'), text(' — both sides changed the same lines')],
        `${conflicted.length} file${conflicted.length === 1 ? '' : 's'} git cannot decide for you. ` +
          'Open each one, delete the <<<<<<< ======= >>>>>>> marker lines, keep the code you want, then tick it.',
        conflicted.map((file) => this.fileRow(file, 'changed', 'conflict'))
      )
    }

    // "picked (staged)" rather than "Picked" with the git word hidden in a
    // tooltip. A word you have to hover for is a word you never learn: the
    // whole point is that both are on screen at once, every time, until the
    // pair stops needing to be a pair.
    // Both group actions are always drawn, and greyed rather than dropped when
    // there is nothing for them to do. A button that comes and go with the file
    // counts is a button that moves the heading beneath it every time a save
    // lands — and these headings are two rows apart.
    this.group(
      [plainWord('staged'), text(' — going into the next save'), groupSize(picked, 'picked')],
      picked.length
        ? 'Untick to take one back out. Nothing on disk changes either way.'
        : 'Nothing is picked yet, so a save right now would hold nothing. Tick something below.',
      picked.map((file) => this.fileRow(file, 'picked')),
      {
        label: 'unpick everything',
        command: 'git reset',
        enabled: picked.length > 0,
        run: () => this.unpick([]),
      }
    )

    this.group(
      [text('Not picked (not staged) — changed, and staying out'), groupSize(changed, 'changed')],
      changed.length
        ? 'Tick to put one into the next save, or open it to pick part of it.'
        : 'Everything that has changed is already picked.',
      changed.map((file) => this.fileRow(file, 'changed')),
      {
        label: 'pick everything',
        command: 'git add -A',
        enabled: changed.length > 0,
        run: () => this.pick([]),
      }
    )
  }

  /**
   * "Order: name · size", above the groups.
   *
   * One control for both groups rather than one each: the question it answers
   * — where are the big ones — is asked of the whole list, and two toggles that
   * could disagree would make the list read as two different kinds of thing.
   */
  private orderControl(): HTMLElement {
    const bar = document.createElement('div')
    bar.className = 'diff-order'
    const label = document.createElement('span')
    label.className = 'diff-order__label'
    label.textContent = 'Order:'
    bar.appendChild(label)

    const current = store.settings.gitFileOrder
    const option = (value: 'name' | 'size', text: string, hint: string) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'diff-order__btn' + (current === value ? ' on' : '')
      btn.textContent = text
      btn.title = hint
      btn.setAttribute('aria-pressed', String(current === value))
      btn.addEventListener('click', () => {
        if (store.settings.gitFileOrder === value) return
        store.updateSettings({ gitFileOrder: value })
        this.renderList()
      })
      bar.appendChild(btn)
    }
    option('name', 'name', 'By path, the way git lists them — a folder\u2019s files stay together.')
    option('size', 'size', 'Biggest first, so whatever is making the save large is the first row.')
    return bar
  }

  private group(
    title: Node[],
    note: string,
    rows: HTMLElement[],
    // Optional only for the conflict group, which has no single command that
    // resolves one — the two groups that do always carry theirs, enabled or not.
    action?: { label: string; command: string; enabled: boolean; run: () => void | Promise<void> }
  ): void {
    const head = document.createElement('div')
    head.className = 'diff-group'

    const label = document.createElement('span')
    label.className = 'diff-group__title'
    label.append(...title)
    head.appendChild(label)

    if (action) {
      const btn = gitButton(action.label, action.command, { className: 'diff-group__action' })
      btn.disabled = this.ctx.busy() || !action.enabled
      btn.addEventListener('click', () => void action.run())
      head.appendChild(btn)
    }

    this.listEl.appendChild(head)

    const hint = document.createElement('div')
    hint.className = 'diff-group__note'
    hint.textContent = note
    this.listEl.appendChild(hint)

    for (const row of rows) this.listEl.appendChild(row)
  }

  private fileRow(file: ChangedFile, side: Side, flavour?: 'conflict'): HTMLElement {
    const row = document.createElement('div')
    const active = this.selected?.repoPath === file.repoPath && this.selected.side === side
    row.className = 'diff-file' + (active ? ' active' : '') + (flavour ? ` ${flavour}` : '')
    row.title = file.repoPath

    const tick = document.createElement('input')
    tick.type = 'checkbox'
    tick.className = 'diff-tick'
    tick.checked = side === 'picked'
    tick.disabled = this.ctx.busy() || flavour === 'conflict'
    tick.title =
      side === 'picked'
        ? `Picked for the next save. Untick to take it out — your file is not touched.\n\ngit reset -- ${file.repoPath}`
        : `Tick to pick this file (stage it) for the next save.\n\ngit add -- ${file.repoPath}`
    tick.addEventListener('click', (e) => {
      e.stopPropagation()
      void (side === 'picked' ? this.unpick([file.repoPath]) : this.pick([file.repoPath]))
    })
    row.appendChild(tick)

    const letter = document.createElement('span')
    const code = (side === 'picked' ? file.picked : file.changed) || 'M'
    letter.className = `diff-status diff-status--${file.untracked ? 'new' : code.toLowerCase()}`
    letter.textContent = file.untracked ? '?' : code
    letter.title = letterMeaning(file, side)
    row.appendChild(letter)

    const name = document.createElement('button')
    name.className = 'diff-file__name'
    name.textContent = file.from ? `${file.repoPath} (was ${file.from})` : file.repoPath
    name.addEventListener('click', () => this.select({ repoPath: file.repoPath, side }))
    row.appendChild(name)
    if (isViewed(this.ctx.root(), file.repoPath)) {
      row.classList.add('viewed')
      name.title = `${file.repoPath}\nViewed, and unchanged since`
    }

    row.appendChild(fileSize(file, side))

    // "Where did this file come from" is a question you have while looking at
    // what it has just become, and it is one filter away in the other view.
    const past = document.createElement('button')
    past.className = 'diff-file__past'
    past.textContent = '⟲'
    past.title = `Every save that touched ${file.repoPath}.`
    past.addEventListener('click', (e) => {
      e.stopPropagation()
      this.ctx.showFileHistory(file.repoPath)
    })
    if (!file.untracked) row.appendChild(past)

    return row
  }

  private select(selection: Selection | null): void {
    this.selected = selection
    this.ticked.clear()
    this.renderList()
    void this.loadDiff()
  }

  // ----------------------------------------------------------------- patch

  private async loadDiff(): Promise<void> {
    const token = ++this.token
    const status = this.snapshot?.status
    if (!status?.root) {
      this.diffEl.replaceChildren()
      return
    }

    const selection = this.selected
    const file = selection ? status.files.find((f) => f.repoPath === selection.repoPath) : undefined

    let raw: string
    try {
      raw =
        selection && file
          ? await backend().git.fileDiff(this.ctx.root(), file.repoPath, {
              picked: selection.side === 'picked',
              untracked: file.untracked && selection.side === 'changed',
            })
          : await backend().git.pickedDiff(this.ctx.root())
    } catch (err) {
      if (token !== this.token || this.disposed) return
      const problem = document.createElement('div')
      problem.className = 'diff-empty'
      problem.textContent = err instanceof Error ? err.message : String(err)
      this.diffEl.replaceChildren(problem)
      return
    }
    if (token !== this.token || this.disposed) return

    // A patch that has been refetched is a patch whose line numbers may have
    // moved, and a tick held against the old one would pick a different line.
    // Dropping the selection is the only honest option — see the "patch does
    // not apply" hint, which is what would happen otherwise.
    this.ticked.clear()
    this.patch = null

    this.diffEl.replaceChildren()

    const caption = document.createElement('div')
    caption.className = 'diff-caption'
    caption.textContent = selection
      ? selection.side === 'picked'
        ? `${selection.repoPath} — the part that is picked, and going into the next save.`
        : `${selection.repoPath} — the part that is not picked, and staying out of the next save.`
      : 'Everything picked, together — this is exactly what the next save will hold.'
    this.diffEl.appendChild(caption)

    if (!raw.trim()) {
      const empty = document.createElement('div')
      empty.className = 'diff-empty'
      empty.textContent = selection
        ? 'No changed lines on this side of the file.'
        : 'Nothing is picked, so the next save would hold nothing. Tick a file on the left.'
      this.diffEl.appendChild(empty)
      return
    }

    // Only a single file's patch can be ticked. The "everything picked" view is
    // several files at once and its unit is already the file, which the list on
    // the left does better; and an untracked file has no patch git can apply
    // part of, because git has never seen a version of it to apply against.
    const pickable = !!selection && !!file && !(file.untracked && selection.side === 'changed')
    if (!pickable) {
      if (file?.untracked) {
        const note = document.createElement('div')
        note.className = 'diff-note'
        note.textContent =
          'Git has never been told about this file, so it goes into a save whole or not at all — there is no earlier version of it to pick lines against.'
        this.diffEl.appendChild(note)
      }
      this.diffEl.appendChild(patchElement(raw))
      return
    }

    const files = parsePatch(raw)
    this.patch = files[0] ?? null
    if (!this.patch || this.patch.binaryOrEmpty) {
      const note = document.createElement('div')
      note.className = 'diff-note'
      note.textContent = this.patch
        ? 'This change has no lines to pick — it is a rename, a permission change, or a file git treats as binary.'
        : 'Git returned something this pane could not read as a patch. It is shown as it came.'
      this.diffEl.appendChild(note)
      this.diffEl.appendChild(patchElement(raw))
      return
    }

    this.renderPatch()
  }

  /**
   * The patch, with a tick against every changed line.
   *
   * Redrawn in full whenever a tick moves. A patch is at most a few hundred
   * lines — the pane caps what it fetches long before this matters — and the
   * alternative is holding a node per line and keeping two models in step,
   * which is the bug that ships.
   */
  private renderPatch(): void {
    const patch = this.patch
    const selection = this.selected
    if (!patch || !selection) return

    // Everything after the caption belongs to the patch.
    while (this.diffEl.children.length > 1) this.diffEl.lastElementChild!.remove()

    const picked = selection.side === 'picked'
    const bar = document.createElement('div')
    bar.className = 'hunk-bar'

    const count = this.ticked.size
    const summary = document.createElement('span')
    summary.className = 'hunk-bar__note'
    summary.textContent = count
      ? `${count} line${count === 1 ? '' : 's'} ticked`
      : 'Tick single lines, or take a whole block with the button beside it.'
    bar.appendChild(summary)

    // Both drawn from the start, greyed until something is ticked. They used to
    // appear on the first tick, which pushed the entire patch down by a row
    // under a cursor that was mid-way through ticking the next line.
    const apply = gitButton(
      picked
        ? `unpick ${count || 'the'} ticked line${count === 1 ? '' : 's'}`
        : `pick ${count || 'the'} ticked line${count === 1 ? '' : 's'}`,
      picked ? 'git apply --cached -R' : 'git apply --cached',
      { className: 'diff-btn primary' }
    )
    apply.disabled = this.ctx.busy() || count === 0
    apply.addEventListener('click', () => void this.applyTicked(patch.hunks))
    bar.appendChild(apply)

    const clear = document.createElement('button')
    clear.className = 'diff-btn'
    clear.textContent = 'Clear ticks'
    clear.disabled = count === 0
    clear.addEventListener('click', () => {
      this.ticked.clear()
      this.renderPatch()
    })
    bar.appendChild(clear)

    this.diffEl.appendChild(bar)
    this.diffEl.appendChild(this.reviewBar(selection.repoPath))

    for (const hunk of patch.hunks) {
      this.diffEl.appendChild(this.hunkElement(patch, hunk, picked))
    }
  }

  private hunkElement(patch: FilePatch, hunk: Hunk, picked: boolean): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'hunk'

    const head = document.createElement('div')
    head.className = 'hunk-head'

    const { added, removed } = hunkCounts(hunk)
    const where = document.createElement('span')
    where.className = 'hunk-head__where'
    // The line number people can act on is the one in the file as it is now.
    where.textContent = `line ${hunk.newStart}`
    head.appendChild(where)

    const counts = document.createElement('span')
    counts.className = 'hunk-head__counts'
    counts.textContent = `${added ? `+${added}` : ''}${added && removed ? ' ' : ''}${removed ? `−${removed}` : ''}`
    head.appendChild(counts)

    const context = hunk.header.replace(/^@@[^@]*@@\s*/, '')
    if (context) {
      const inWhat = document.createElement('span')
      inWhat.className = 'hunk-head__context'
      inWhat.textContent = context
      head.appendChild(inWhat)
    }

    const whole = gitButton(
      picked ? 'unpick this block' : 'pick this block',
      picked ? 'git apply --cached -R' : 'git apply --cached',
      { className: 'diff-btn hunk-head__action' }
    )
    whole.title = picked
      ? 'Take these lines back out of the next save. Your file is not touched.'
      : 'Put these lines into the next save, and leave the rest of the file out.'
    whole.disabled = this.ctx.busy()
    whole.addEventListener('click', () => void this.applyHunk(patch, hunk))
    head.appendChild(whole)

    wrap.appendChild(head)

    const body = document.createElement('div')
    body.className = 'hunk-body'
    const numbers = lineNumbers(hunk)
    for (const line of hunk.lines) {
      const at = this.noteAnchor(line, numbers.get(line.index))
      body.appendChild(this.lineElement(line, at))
      const note = at && this.noteAt(at)
      if (note) body.appendChild(this.noteElement(note))
      if (at && this.noting === line.index) body.appendChild(this.noteEditor(line.index, at, note ?? null))
    }
    wrap.appendChild(body)

    return wrap
  }

  /** Notes waiting to go to the agent, and this file's Viewed mark. */
  private reviewBar(repoPath: string): HTMLElement {
    const root = this.ctx.root()
    const bar = document.createElement('div')
    bar.className = 'review-bar'

    const notes = notesOf(root)
    const label = document.createElement('span')
    label.className = 'hunk-bar__note'
    label.textContent = notes.length
      ? `${notes.length} review note${notes.length === 1 ? '' : 's'}`
      : 'Notes for the agent: ✎ on a line.'
    bar.appendChild(label)

    const send = document.createElement('button')
    send.className = 'diff-btn primary'
    send.textContent = 'Send to agent'
    send.title = 'Types every note, with its file and line, into the agent pane in this workspace. You press Enter there.'
    send.disabled = !notes.length
    send.addEventListener('click', () => this.sendNotes(send))
    bar.appendChild(send)

    const clear = document.createElement('button')
    clear.className = 'diff-btn'
    clear.textContent = 'Clear notes'
    clear.disabled = !notes.length
    clear.addEventListener('click', () => {
      clearNotes(root)
      this.renderPatch()
    })
    bar.appendChild(clear)

    const viewed = document.createElement('label')
    viewed.className = 'review-viewed'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = isViewed(root, repoPath)
    box.addEventListener('change', () => {
      const file = this.snapshot?.status?.files.find((f) => f.repoPath === repoPath)
      if (!box.checked || !file) {
        setViewed(root, repoPath, null)
        this.renderList()
        return
      }
      void backend()
        .fileStamp(file.path)
        .then((stamp) => {
          // A file that is gone (a deletion) has no stamp; it cannot change
          // again, so any constant does.
          setViewed(root, repoPath, stamp ?? { mtime: 0, size: 0 })
          this.renderList()
        })
    })
    viewed.append(box, text(' Viewed'))
    viewed.title = 'Mark this file done. The mark goes away by itself if the file changes again.'
    bar.appendChild(viewed)
    return bar
  }

  /** Where a note on this line is kept: its number in the file, and its text. */
  private noteAnchor(
    line: PatchLine,
    numbers: { old?: number; new?: number } | undefined
  ): { line: number; old: boolean; text: string } | null {
    if (!numbers || (line.kind !== 'add' && line.kind !== 'del' && line.kind !== 'ctx')) return null
    if (numbers.new !== undefined) return { line: numbers.new, old: false, text: line.text }
    if (numbers.old !== undefined) return { line: numbers.old, old: true, text: line.text }
    return null
  }

  private noteAt(at: { line: number; old: boolean }): ReviewNote | undefined {
    const repoPath = this.selected?.repoPath
    return notesOf(this.ctx.root()).find((n) => n.repoPath === repoPath && n.line === at.line && n.old === at.old)
  }

  private noteElement(note: ReviewNote): HTMLElement {
    const row = document.createElement('div')
    row.className = 'review-note'
    const textEl = document.createElement('span')
    textEl.className = 'review-note__text'
    textEl.textContent = note.note
    row.appendChild(textEl)
    const remove = document.createElement('button')
    remove.className = 'review-note__remove'
    remove.textContent = '×'
    remove.title = 'Remove this note'
    remove.addEventListener('click', () => {
      removeNote(this.ctx.root(), note)
      this.renderPatch()
    })
    row.appendChild(remove)
    return row
  }

  private noteEditor(index: number, at: { line: number; old: boolean; text: string }, existing: ReviewNote | null): HTMLElement {
    const row = document.createElement('div')
    row.className = 'review-editor'
    const box = document.createElement('textarea')
    box.className = 'review-editor__box'
    box.rows = 3
    box.placeholder = 'A note for the agent about this line. Ctrl+Enter to keep it, Esc to drop it.'
    box.value = existing?.note ?? ''
    const keep = () => {
      const text = box.value.trim()
      const repoPath = this.selected?.repoPath
      if (text && repoPath) addNote(this.ctx.root(), { repoPath, ...at, note: text, at: Date.now() })
      this.noting = null
      this.renderPatch()
    }
    box.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        keep()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.noting = null
        this.renderPatch()
      }
    })
    row.appendChild(box)
    const add = document.createElement('button')
    add.className = 'diff-btn primary'
    add.textContent = existing ? 'Keep note' : 'Add note'
    add.addEventListener('click', keep)
    row.appendChild(add)
    queueMicrotask(() => box.focus())
    void index
    return row
  }

  /** Every note in this repository, typed into an agent pane's prompt as one paste. */
  private sendNotes(anchor: HTMLElement): void {
    const notes = notesOf(this.ctx.root())
    if (!notes.length) return
    const message = formatReview(notes)
    const send = (paneId: string) => {
      // Bracketed, so a multi-line message arrives as one paste rather than as
      // a line at a time, each of which an agent would take as Enter.
      void typeIntoPane(paneId, `\x1b[200~${message}\x1b[201~`).then((landed) => {
        if (landed) showToast('Notes typed into the agent', 'Read them over, then press Enter there to send.')
      })
    }
    const agents = agentPanesNear(this.ctx.paneId)
    if (agents.length === 1) return send(agents[0])
    if (!agents.length) {
      void navigator.clipboard.writeText(message).then(
        () => showToast('No agent pane in this workspace', 'The notes are on the clipboard instead; paste them into your agent.'),
        () => showToast('No agent pane in this workspace', 'Start Claude Code, OpenCode or Codex in a pane here first.', { kind: 'warn' })
      )
      return
    }
    const box = anchor.getBoundingClientRect()
    showContextMenu(
      box.left,
      box.bottom,
      agents.map((id) => {
        const pane = store.pane(id)
        return { label: pane ? paneLabel(pane) : id, onClick: () => send(id) }
      })
    )
  }

  private lineElement(line: PatchLine, at: { line: number; old: boolean; text: string } | null = null): HTMLElement {
    const row = document.createElement('div')
    const kind = line.kind === 'add' ? 'add' : line.kind === 'del' ? 'del' : line.kind === 'ctx' ? 'ctx' : 'meta'
    const changeable = line.kind === 'add' || line.kind === 'del'
    const on = changeable && this.ticked.has(line.index)
    row.className = `hunk-line hunk-line--${kind}` + (on ? ' ticked' : '') + (changeable ? ' pickable' : '')

    const mark = document.createElement('span')
    mark.className = 'hunk-line__mark'
    mark.textContent = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : line.kind === 'nonewline' ? '\\' : ' '
    row.appendChild(mark)

    const body = document.createElement('span')
    body.className = 'hunk-line__text'
    // textContent, always: this is the content of files we did not write.
    body.textContent = line.text || ' '
    row.appendChild(body)

    if (at) {
      const comment = document.createElement('button')
      comment.className = 'hunk-line__note'
      comment.textContent = '✎'
      comment.title = `Add a note for the agent on line ${at.line}`
      comment.tabIndex = -1
      comment.addEventListener('click', (e) => {
        // Not a tick: the row's own click picks the line.
        e.stopPropagation()
        this.noting = this.noting === line.index ? null : line.index
        this.renderPatch()
      })
      row.appendChild(comment)
    }

    if (changeable) {
      row.tabIndex = 0
      row.setAttribute('role', 'checkbox')
      row.setAttribute('aria-checked', String(on))
      const toggle = () => {
        if (this.ticked.has(line.index)) this.ticked.delete(line.index)
        else this.ticked.add(line.index)
        this.renderPatch()
      }
      row.addEventListener('click', toggle)
      row.addEventListener('keydown', (e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault()
          toggle()
        }
      })
    }
    return row
  }

  // ------------------------------------------------------------ operations

  private pick(paths: string[]): Promise<void> {
    return this.ctx.run(
      () => backend().git.pick(this.ctx.root(), paths),
      paths.length ? 'Picked. Nothing is saved yet.' : 'Picked everything. Nothing is saved yet.',
      paths.length ? 'Picking' : 'Picking everything'
    )
  }

  private unpick(paths: string[]): Promise<void> {
    return this.ctx.run(
      () => backend().git.unpick(this.ctx.root(), paths),
      'Taken back out. Your files were not touched.',
      'Taking them back out'
    )
  }

  /** One block, whichever way the side it is on implies. */
  private applyHunk(patch: FilePatch, hunk: Hunk): Promise<void> {
    return this.applyLines(patch, [hunk], new Set(hunkLineIndices(hunk)))
  }

  private applyTicked(hunks: readonly Hunk[]): Promise<void> {
    const patch = this.patch
    if (!patch) return Promise.resolve()
    // Only the blocks with something ticked in them: a block that contributes
    // nothing but context is a block git has to check and can only reject.
    const touched = hunks.filter((h) => h.lines.some((l) => this.ticked.has(l.index)))
    return this.applyLines(patch, touched, new Set(this.ticked))
  }

  private async applyLines(patch: FilePatch, hunks: readonly Hunk[], lines: Set<number>): Promise<void> {
    const side = this.selected?.side ?? 'changed'
    const direction = side === 'picked' ? 'unpick' : 'pick'
    const built = buildPatch(patch, hunks, lines, direction)
    if (!built) return

    const count = lines.size
    await this.ctx.run(
      () => backend().git.applyLines(this.ctx.root(), built, direction),
      direction === 'pick'
        ? `${count} line${count === 1 ? '' : 's'} picked. Nothing is saved yet.`
        : `${count} line${count === 1 ? '' : 's'} taken back out. Your file was not touched.`,
      direction === 'pick' ? 'Picking the lines you ticked' : 'Taking those lines back out'
    )
    // The ticks named lines in a patch that has just been refetched, and the
    // same numbers now mean different lines. The shell forces the redraw that
    // refetches it — picking part of a file leaves the porcelain letters
    // unchanged, so nothing else would notice anything had happened.
    this.ticked.clear()
  }

  /**
   * Fills the message box with what the patch says, for you to edit.
   *
   * Fills it rather than suggesting it: what was wanted here is a message that
   * is already written when you arrive, and a placeholder you have to accept is
   * a thing to do before the thing you came to do. The box stays a box — every
   * word of it is yours to change, and nothing is saved until you press save.
   *
   * The one thing it will not do is quietly take away a sentence you wrote. If
   * the box holds anything other than a draft this pane put there, the first
   * press asks and the second replaces.
   */
  private async draft(): Promise<void> {
    const status = this.snapshot?.status
    if (!status) return

    const typed = this.messageEl.value
    if (typed.trim() && typed !== this.lastDraft && !this.confirmingDraft) {
      this.confirmingDraft = true
      this.updateFoot()
      return
    }

    const diff = await backend().git.pickedDiff(this.ctx.root())
    // Read from `status.files` rather than from the snapshot at press time, so a
    // file picked while the diff was in flight is in the message it describes.
    const message = draftMessage(this.snapshot?.status.files ?? status.files, diff)
    if (!message) return

    this.messageEl.value = message
    this.lastDraft = message
    this.confirmingDraft = false
    // Grown to fit, up to a point: a two-row box showing the first line of a
    // ten-line draft hides the very thing it just wrote. Capped because the box
    // shares the pane with the patch, and drag-resizable either way.
    this.messageEl.rows = Math.min(10, message.split('\n').length + 1)
    // The cursor lands at the end of the subject, which is the line worth
    // rewriting — the list under it is already what it is.
    const subjectEnd = message.indexOf('\n') === -1 ? message.length : message.indexOf('\n')
    this.messageEl.focus()
    this.messageEl.setSelectionRange(subjectEnd, subjectEnd)
    this.messageEl.scrollTop = 0
    this.updateFoot()
  }

  /** After a save has taken the message, the box goes back to how it started. */
  private clearMessage(): void {
    this.messageEl.value = ''
    this.messageEl.rows = 2
    this.lastDraft = ''
    this.confirmingDraft = false
  }

  private async save(): Promise<void> {
    const message = this.messageEl.value.trim()
    if (!message) return
    await this.ctx.run(async () => {
      const res = await backend().git.save(this.ctx.root(), message)
      // Only cleared on success: a message thrown away because git refused for
      // a reason you then fixed is a message you have to write again.
      if (res.ok) this.clearMessage()
      return res
    }, 'Saved — on this machine. Nowhere else has it until you send it.', 'Saving')
  }

  private async send(): Promise<void> {
    const status = this.snapshot?.status
    if (!status) return
    const where = hostLabel(this.snapshot?.remote)
    const ok = await confirmDialog({
      title: `Send your saves to ${where}?`,
      body:
        `This sends ${status.ahead || 'every'} save${status.ahead === 1 ? '' : 's'} on "${status.branch ?? 'this line'}" to ${where} (push to origin). ` +
        'It is the only step that leaves this machine. Nothing here changes, and nothing is deleted anywhere.',
      confirmLabel: 'Send',
    })
    if (!ok) return
    await this.ctx.run(
      () => backend().git.send(this.ctx.root()),
      `Sent. Your saves are on ${where}.`,
      'Sending your saves',
      true
    )
  }

  private async undoLastSave(): Promise<void> {
    const status = this.snapshot?.status
    const last = status?.lastSave
    if (!last) return
    const ok = await confirmDialog({
      title: `Undo the save "${last.subject}"?`,
      body:
        'Every file stays exactly as it is on disk — not one character changes. What the save held goes back to being picked, ' +
        'ready to be saved again with a different message or split into two. ' +
        'This is git reset --soft, and it is the reversible one: the --hard you will find online deletes the work, and this pane does not offer it.',
      confirmLabel: 'Undo the save',
    })
    if (!ok) return
    await this.ctx.run(
      () => backend().git.undoLastSave(this.ctx.root()),
      'Undone. Your files are untouched and the changes are picked again.',
      'Undoing the last save'
    )
  }

  private async amend(): Promise<void> {
    const status = this.snapshot?.status
    const last = status?.lastSave
    if (!last) return
    const message = this.messageEl.value.trim()
    const ok = await confirmDialog({
      title: `Add this to "${last.subject}"?`,
      body:
        'What is picked goes into the save that already exists rather than into a new one, so the two changes end up as one. ' +
        (message
          ? `Its message becomes "${message}".`
          : 'Its message stays as it is — leave the box empty to keep it, or type to replace it.') +
        ' Only offered while the save has not left this machine.',
      confirmLabel: 'Add to it',
    })
    if (!ok) return
    await this.ctx.run(async () => {
      const res = await backend().git.amend(this.ctx.root(), message)
      if (res.ok) this.clearMessage()
      return res
    }, 'Added. It is one save, not two.', 'Adding to the last save')
  }

  // ------------------------------------------------------------- save box

  /**
   * Relabels the save box for what is currently true.
   *
   * Labels rather than a rebuild, because this runs on every keystroke in the
   * message and on every poll, and because the message box has to survive both.
   */
  private updateFoot(): void {
    const status = this.snapshot?.status
    this.footEl.hidden = !status?.root

    const picked = status?.files.filter((f) => f.picked && !f.conflicted).length ?? 0
    const conflicts = status?.files.some((f) => f.conflicted) ?? false
    const hasMessage = this.messageEl.value.trim().length > 0
    const busy = this.ctx.busy()

    setButtonLabel(
      this.draftBtn,
      this.confirmingDraft
        ? 'press again to replace what you typed'
        : picked
          ? `write a first message from ${picked} picked file${picked === 1 ? '' : 's'}`
          : 'write a first message from what is picked'
    )
    // Nothing picked means nothing to describe. Conflicts are not a reason to
    // withhold it — a message can be written while git waits — but an
    // in-progress merge or rebase is, for the same reason saving is.
    this.draftBtn.disabled = busy || picked === 0 || !!status?.inProgress

    // The size of the save, on the button that makes it — the same figure as
    // the heading over the picked files, repeated where the decision is made.
    const pickedFiles = status?.files.filter((f) => f.picked && !f.conflicted) ?? []
    const pickedTotal = totalOf(pickedFiles, 'picked')
    const pickedSize = pickedTotal.known ? ` · ${pickedTotal.atLeast ? '≥ ' : ''}${formatSize(pickedTotal.bytes)}` : ''
    setButtonLabel(
      this.saveBtn,
      picked ? `save ${picked} picked file${picked === 1 ? '' : 's'}${pickedSize}` : 'save what you picked'
    )
    this.saveBtn.disabled = busy || picked === 0 || !hasMessage || conflicts || !!status?.inProgress

    const ahead = status?.ahead ?? 0
    const where = hostLabel(this.snapshot?.remote)
    const sending = this.ctx.sendSize()
    const sendSize = sending && sending.saves > 0 ? ` · ${formatSize(sending.bytes)}` : ''
    setButtonLabel(
      this.sendBtn,
      (ahead ? `send ${ahead} save${ahead === 1 ? '' : 's'} to ${where}` : `send your saves to ${where}`) + sendSize
    )
    this.sendBtn.disabled =
      busy || !status?.hasRemote || (ahead === 0 && !!status?.upstream) || !!status?.inProgress

    this.footNoteEl.replaceChildren()
    if (status?.inProgress) {
      this.footNoteEl.textContent = `A ${status.inProgress} stopped part-way and is waiting. Finish it in the terminal beside this pane first — saving now would mean something else.`
    } else if (conflicts) {
      this.footNoteEl.textContent =
        'Sort the files git is asking about first. Nothing is lost while they sit there.'
    } else if (this.confirmingDraft) {
      this.footNoteEl.textContent =
        'That would replace the message you typed. Press again to let it, or carry on typing to keep what you have.'
    } else if (picked && !hasMessage) {
      this.footNoteEl.textContent =
        'A save needs a line saying what it is — write one, or start from what changed and edit it.'
    } else if (picked) {
      this.footNoteEl.append(text('Saving keeps it on this machine only — that is all a '))
      this.footNoteEl.appendChild(gitWordFirst('commit'))
      this.footNoteEl.append(text(' is. Sending is the step that puts it somewhere else.'))
    } else if (ahead) {
      this.footNoteEl.textContent = `${ahead} save${ahead === 1 ? '' : 's'} here that ${where} has not got.`
    } else {
      this.footNoteEl.textContent = ''
    }

    this.renderUndo(status, picked, busy)
  }

  /**
   * The two ways back, always in the same place, greyed when they do not apply.
   *
   * They used to be hidden outright whenever they were not offerable, on the
   * reasoning that a greyed button invites a hunt for the way to enable it.
   * That reasoning cost more than it bought: this row is directly under the save
   * button, so it appeared the instant a save landed and vanished the instant it
   * was sent, moving the thing you had just pressed — twice, in the ten seconds
   * either side of the two operations you use most.
   *
   * So the row is permanent and the label carries the reason, which answers the
   * hunt better than an absence ever did: once a save has left this machine
   * there is no way to change it from here, because the operation that would is
   * a rewrite, and it lives in the terminal where it reads as one.
   */
  private renderUndo(status: RepoStatus | undefined, picked: number, busy: boolean): void {
    const last = status?.lastSave
    const sent = !!last && !!status?.hasRemote && !status.unsent.includes(last.sha)
    const changeable = !!last && !status?.inProgress && !sent

    this.undoLabel.textContent = !last
      ? 'No saves yet — once you make one, it can be undone or added to from here until you send it.'
      : status?.inProgress
        ? `Last save: “${truncate(last.subject, 48)}” — cannot be changed while a ${status.inProgress} is part-way through.`
        : sent
          ? `Last save: “${truncate(last.subject, 48)}” — already sent, so it can no longer be changed from here.`
          : `Last save: “${truncate(last.subject, 48)}” — not sent yet, so it can still be changed:`

    this.undoBtn.title = changeable
      ? 'Takes the save back. Every file stays exactly as it is, and what it held becomes picked again.'
      : 'Only the last save, and only while it has not been sent anywhere.'
    this.undoBtn.disabled = busy || !changeable

    this.amendBtn.title = !changeable
      ? 'Only the last save, and only while it has not been sent anywhere.'
      : picked
        ? 'Folds what is picked into that save instead of making a second one.'
        : 'Nothing is picked, so there is nothing to add to it yet.'
    this.amendBtn.disabled = busy || !changeable || picked === 0
  }

  dispose(): void {
    this.disposed = true
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/**
 * A row's size, at the end of the row where a column of them can be read.
 *
 * Coloured only past GitHub's own lines — 50 MB, where it warns, and 100 MB,
 * where it refuses the whole push — because those are the two sizes that change
 * what you should do. Everything under them is information, not a warning.
 */
/**
 * The agent panes in the same workspace as the git pane, the one in front
 * first: a pane that has had a Claude session, or one whose agent has said
 * what it is doing.
 */
function agentPanesNear(gitPaneId: string): string[] {
  const workspace = store.workspaceOfPane(gitPaneId)
  if (!workspace) return []
  const out: string[] = []
  for (const tab of workspace.tabs) {
    for (const pane of tab.panes) {
      if (pane.kind && pane.kind !== 'terminal') continue
      if (pane.agentSession || store.paneAgent(pane.id)) {
        if (tab.id === workspace.activeTabId && pane.id === tab.activePaneId) out.unshift(pane.id)
        else out.push(pane.id)
      }
    }
  }
  return out
}

function fileSize(file: ChangedFile, side: Side): HTMLElement {
  const el = document.createElement('span')
  el.className = 'diff-file__size'

  const deleted = (side === 'picked' ? file.picked : file.changed) === 'D'
  if (deleted) {
    el.textContent = '—'
    el.title = 'Deleted: this adds nothing to the save.'
    return el
  }

  const bytes = sizeOn(file, side)
  if (bytes === undefined) return el

  const floor = file.sizeAtLeast ? '≥ ' : ''
  el.textContent = floor + formatSize(bytes)

  const lines = [
    side === 'picked' && file.pickedSize !== undefined && file.size !== undefined && file.pickedSize !== file.size
      ? `${formatSize(file.pickedSize)} picked — the file on disk is ${formatSize(file.size)} now, and the save will hold the picked version.`
      : file.repoPath.endsWith('/')
        ? `${floor}${formatSize(bytes)} across the new files in this folder that git would add (ignored files left out).`
        : `${formatSize(bytes)}`,
  ]
  if (bytes >= REFUSED_FILE_BYTES) {
    el.classList.add('refused')
    lines.push(
      'Over 100 MB: GitHub refuses any push containing a file this big, after uploading all of it. ' +
        'Leave it out of the save, or use Git LFS for it.'
    )
  } else if (bytes >= LARGE_FILE_BYTES) {
    el.classList.add('large')
    lines.push('Over 50 MB: GitHub will warn about this file when it is pushed, and refuses anything over 100 MB.')
  }
  el.title = lines.join('\n\n')
  return el
}

/**
 * "· 12 files · 3.4 MB" after a group's heading.
 *
 * The number that answers "how big is this save going to be" before it is made
 * — which is the one moment it can still be changed by an untick.
 */
function groupSize(files: readonly ChangedFile[], side: Side): Node {
  const el = document.createElement('span')
  el.className = 'diff-group__size'
  if (!files.length) return el
  const { bytes, known, atLeast } = totalOf(files, side)
  const count = `${files.length} file${files.length === 1 ? '' : 's'}`
  el.textContent = known ? ` · ${count} · ${atLeast ? '≥ ' : ''}${formatSize(bytes)}` : ` · ${count}`
  el.title =
    side === 'picked'
      ? 'The size of what the next save will hold, as picked.'
      : 'The size of the changed files you have not picked, as they are on disk.'
  return el
}

/** What a porcelain letter means, spelled out, since one character cannot. */
function letterMeaning(file: ChangedFile, side: Side): string {
  if (file.conflicted) return 'Both sides changed the same lines here, and git is waiting for you to say which wins.'
  if (file.untracked) return 'New — git has never been told about this file. It will not be in any save until you pick it.'
  const code = side === 'picked' ? file.picked : file.changed
  switch (code) {
    case 'M':
      return 'Changed.'
    case 'A':
      return 'Added — this file is new to the project, and picked.'
    case 'D':
      return 'Deleted.'
    case 'R':
      return `Renamed${file.from ? ` from ${file.from}` : ''}.`
    case 'C':
      return 'Copied from another file.'
    case 'T':
      return 'Changed kind — a file became a link, or the other way round.'
    default:
      return 'Changed.'
  }
}
