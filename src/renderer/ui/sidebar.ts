import { backend } from '../../backend'
import { revealLabel } from '../../shared/fileManager'
import { store, type SidebarRow } from '../state'
import { NESTING_GLYPHS, WORKSPACE_COLORS, type Workspace } from '../../shared/types'
import { findIcons } from '../../shared/workspaceIcons'
import { dressDot, iconSvg } from './workspaceIcon'
import { showContextMenu, type MenuEntry } from './contextMenu'
import { promptDialog } from './confirm'
import { showToast } from './toast'
import { claudeSessionEntries } from './claudePeer'
import { wslDistroOf, type WslAction } from '../../shared/wsl'
import { availableShells, shellLabel, sshHosts, sshMenuLabel } from '../shells'
import { attachInlineEditor } from './editing'
import { heldFocus, moveFocus, replaceChildrenKeeping, restoreFocus } from './rowList'
import { isPrimary } from './keys'
import { stepZoom, ZOOM_DEFAULT } from '../auxPane'
import { beginDrag, draggingTab, draggingWorkspace, endDrag } from './dragState'
import { dropOutside, endedOutside, isForeignDrag, markCrossDrag, readForeignDrag, takeForeignDrag } from './windowDrag'
import { relayWarning } from './relayMonitor'
import { programsMenu, refreshRunningAppsLazily } from './appsMenu'
import { spaceSizeOf } from '../spaceSizes'
import { formatSize } from '../../shared/gitSize'
import { describePullRequest, type PullRequestStatus } from '../../shared/pullRequest'
import type { UiActions } from './actions'
import { jobsSummary, type JobRow } from '../../shared/jobs'

let actions: UiActions
let renaming: string | null = null

export function initSidebar(a: UiActions): void {
  actions = a

  document.getElementById('add-workspace')!.addEventListener('click', () => actions.addWorkspace())
  document.getElementById('open-settings')!.addEventListener('click', () => actions.openSettings())
  document.getElementById('open-inbox')!.addEventListener('click', () => actions.openInbox(''))
  document.getElementById('collapse-sidebar')!.addEventListener('click', toggleCollapsed)

  wireListZoom(document.getElementById('workspace-list')!)

  // Jobs move several times a second and the rest of the row does not, so they
  // repaint only the bars — see `paintJobBars` — and never rebuild the list.
  store.onPaneJobs(scheduleJobBars)


  // The empty space under the list is the obvious place to reach for "new
  // workspace", and without a menu of its own WebView2 offers the browser's —
  // Back, Refresh, Print — in the middle of a terminal app.
  document.getElementById('sidebar')!.addEventListener('contextmenu', (e) => {
    if ((e.target as HTMLElement).closest('.workspace, button, input')) return
    e.preventDefault()
    showContextMenu(e.clientX, e.clientY, [
      { label: 'New workspace…', shortcut: 'Ctrl+Shift+N', onClick: () => actions.addWorkspace() },
      'separator',
      showsMenu(),
    ])
  })

  initResizer()
  applySidebarLayout()
}

/**
 * What each row shows, on the sidebar's own right-click.
 *
 * Here rather than in settings, and that is a move rather than an addition: both
 * of these used to be settings toggles and are not any more. They are decisions
 * about *this list*, taken while looking at it and reversed the same way —
 * walking to a settings panel to decide whether a list shows one more word was
 * always the wrong distance.
 *
 * Two entries, and there were briefly four. Token counts had a switch here when
 * they lived on the row's tooltip, and another for whether to say them in tokens
 * or in money. Both went when the numbers moved into a tab of their own: a tab
 * is opened or it is not, which is a switch the tab strip already provides.
 */
/**
 * The branch's pull request, as a pill after the branch name: its number, in
 * the colour of where it stands. Click to open it on GitHub.
 */
function pullRequestPill(pr: PullRequestStatus): HTMLElement {
  const pill = document.createElement('span')
  const tone =
    pr.state === 'merged' ? 'merged'
    : pr.state === 'closed' ? 'closed'
    : pr.checks === 'fail' || pr.review === 'changes' ? 'fail'
    : pr.checks === 'pending' ? 'pending'
    : pr.state === 'draft' ? 'draft'
    : pr.review === 'approved' || (pr.review === null && pr.checks === 'pass') ? 'ready'
    : 'open'
  pill.className = `workspace-pr pr-${tone}`
  pill.textContent = `#${pr.number}`
  pill.title = `${describePullRequest(pr)}\nClick to open it`
  pill.addEventListener('click', (e) => {
    e.stopPropagation()
    void backend().openExternal(pr.url)
  })
  return pill
}

function showsMenu(): MenuEntry {
  const s = store.settings
  return {
    label: 'Sidebar shows',
    submenu: [
      {
        label: 'git branch',
        checked: s.showGitBranch,
        onClick: () => store.updateSettings({ showGitBranch: !s.showGitBranch }),
      },
      {
        label: 'pull request',
        checked: s.showPullRequest,
        disabled: !s.showGitBranch,
        onClick: () => store.updateSettings({ showPullRequest: !s.showPullRequest }),
      },
      {
        label: 'tab counts',
        checked: s.showTabCount,
        onClick: () => store.updateSettings({ showTabCount: !s.showTabCount }),
      },
      {
        label: 'folder sizes',
        checked: s.showWorkspaceSize,
        onClick: () => store.updateSettings({ showWorkspaceSize: !s.showWorkspaceSize }),
      },
      {
        label: 'Relay warnings (uncommitted work on other machines)',
        checked: s.showRelayWarning,
        onClick: () => store.updateSettings({ showRelayWarning: !s.showRelayWarning }),
      },
    ],
  }
}

export function toggleCollapsed(): void {
  store.setSidebar(store.state.sidebarWidth, !store.state.sidebarCollapsed)
  applySidebarLayout()
}

function applySidebarLayout(): void {
  const app = document.getElementById('app')!
  const sidebar = document.getElementById('sidebar') as HTMLElement
  app.classList.toggle('sidebar-collapsed', store.state.sidebarCollapsed)
  sidebar.style.width = `${store.state.sidebarWidth}px`
}

function initResizer(): void {
  const resizer = document.getElementById('sidebar-resizer')!
  const sidebar = document.getElementById('sidebar') as HTMLElement

  resizer.addEventListener('mousedown', (down) => {
    if (store.state.sidebarCollapsed) return
    down.preventDefault()
    resizer.classList.add('dragging')
    const startX = down.clientX
    const startWidth = sidebar.offsetWidth

    const onMove = (move: MouseEvent) => {
      const next = Math.max(160, Math.min(420, startWidth + move.clientX - startX))
      sidebar.style.width = `${next}px`
    }
    const onUp = () => {
      resizer.classList.remove('dragging')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      store.setSidebar(sidebar.offsetWidth, false)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  })
}

/**
 * Ctrl+scroll over the workspace list scales it.
 *
 * The whole list, not its lettering: CSS `zoom` takes the rows, the colour dots,
 * the nesting indents and the text together, which is the same thing the
 * gesture does to a file tree and the reason it is the same helper — see
 * `DomZoom` in auxPane.ts. Sizing the text alone left 20px names in a 34px row.
 *
 * On the list rather than the whole sidebar. The header and the buttons under
 * it are furniture, not content, and the column's width is set by the resizer —
 * zooming that would have the wheel fighting the drag over the same number.
 *
 * `passive: false` so `preventDefault` sticks — without it Chromium zooms the
 * whole page underneath, which is its default for Ctrl+wheel and the one thing
 * that must not happen inside an app that is already a web page. Capture, for
 * the same reason the terminal's is: nothing below should get the chance to
 * swallow it first.
 */
function wireListZoom(list: HTMLElement): void {
  list.addEventListener(
    'wheel',
    (e) => {
      // Cmd+scroll on a Mac: Ctrl+scroll there is the system's own screen zoom,
      // and fighting it would be both rude and unwinnable.
      if (!isPrimary(e)) return
      e.preventDefault()
      e.stopPropagation()
      if (e.deltaY === 0) return
      adjustListZoom(e.deltaY < 0 ? 'in' : 'out')
    },
    { passive: false, capture: true }
  )
}

/**
 * The shared ladder of stops, held to the range a fixed-width column can use.
 *
 * A pane can go to 25% or 500% because it is as wide as you drag it. This one
 * is a list of names in a narrow column: below 75% they are unreadable and
 * above 200% every one of them is an ellipsis, so those are the ends. The stops
 * in between are the app's own, so a notch here is a notch anywhere.
 */
function adjustListZoom(direction: 'in' | 'out'): void {
  const current = store.settings.sidebarZoom || ZOOM_DEFAULT
  const next = Math.max(0.75, Math.min(2, stepZoom(current, direction)))
  if (next === current) return
  store.updateSettings({ sidebarZoom: next })
}

export function renderSidebar(): void {
  // Which programs are up, kept fresh for the menu that lists them. Here rather
  // than in the click handler because a menu is built synchronously, and one
  // that waited for the host to answer would appear a moment after the click.
  // Throttled — see `refreshRunningAppsLazily`.
  refreshRunningAppsLazily()
  const list = document.getElementById('workspace-list')!
  const active = store.state.activeWorkspaceId
  // Cleared rather than set to 1, so an untouched list carries no inline style
  // at all and is laid out exactly as the stylesheet describes it.
  const zoom = store.settings.sidebarZoom || ZOOM_DEFAULT
  if (zoom === ZOOM_DEFAULT) list.style.removeProperty('zoom')
  else list.style.zoom = String(zoom)

  // Both read before anything is replaced — see `rowList.ts`. The row being
  // renamed is kept, field and all: rebuilding it put a fresh field holding
  // the old name in front of you on every store change, mid-word.
  const focus = heldFocus(list, 'data-workspace-id')
  const editing = renaming
    ? list.querySelector<HTMLElement>(
        `.workspace[data-workspace-id="${CSS.escape(renaming)}"]:has(> .workspace-name-input)`
      )
    : null
  const rowsShown = store.sidebarRows(store.state.sidebarCollapsed)
  nextNoticeStep = Infinity
  // One row is reachable with Tab and the arrows move between them: the one
  // with the focus if a row has it, otherwise the workspace on screen.
  const roving =
    focus && rowsShown.some((r) => r.workspace.id === focus.key) ? focus.key : active

  const rows = rowsShown.map((row) => {
    const el = editing && row.workspace.id === renaming ? editing : workspaceRow(row, active)
    el.tabIndex = row.workspace.id === roving ? 0 : -1
    return el
  })
  // The other windows' lists, one line each, in place of their workspaces:
  // each window keeps its own list, and this is the way to the others.
  for (const { window, workspaces } of store.otherWindowLists()) {
    const away = document.createElement('button')
    away.className = 'sidebar-window-link'
    away.textContent = `${store.windowName(window)} · ${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'}`
    away.title = `${workspaces.map((w) => w.name).join('\n')}\n\nClick to go there`
    away.addEventListener('click', () => void backend().windows?.focus(window.id))
    rows.push(away)
  }

  replaceChildrenKeeping(list, rows, editing)
  restoreFocus(list, 'data-workspace-id', focus)

  // Nothing in the store changes when a notice crosses into its next step, so
  // the list asks to be redrawn at that moment itself.
  clearTimeout(noticeTimer)
  if (nextNoticeStep < Infinity) {
    noticeTimer = setTimeout(renderSidebar, Math.max(1000, nextNoticeStep - Date.now() + 50))
  }
}

/**
 * A finished workspace gets louder the longer it goes unvisited: the slow
 * breathing is right while you are still nearby, and too easy to stop seeing
 * once it has been waiting a while, so it turns into a quick double fade and a
 * pause, the pause shortening at the last step. Fades, never a hard on/off.
 * `ms` is one whole cycle and must match `.notice-step-*` in styles.css.
 * Visiting the workspace clears the notice, and with it the step.
 */
const NOTICE_STEPS = [
  { after: 0, ms: 2200 },
  { after: 2 * 60_000, ms: 3600 },
  { after: 10 * 60_000, ms: 1800 },
]

/** When the next row moves up a step, so the list is redrawn then. */
let nextNoticeStep = Infinity
let noticeTimer: ReturnType<typeof setTimeout> | undefined

/** One turn of the working spinner. Must match `.workspace-working` in styles.css. */
const WORKING_SPIN_MS = 900

/** How far one level of nesting indents, in pixels. */
const INDENT = 12

function workspaceRow(row: SidebarRow, active: string | null): HTMLElement {
  const { workspace, depth, hasChildren } = row

  // A shut parent is the one place a waiting agent could hide, so what is
  // nested under it counts towards what the row reports.
  const demand = store.workspaceDemand(workspace.id, workspace.collapsed)
  const needsInput = demand === 'blocked'
  const hasAttention = demand === 'notice'

  const marker = depth > 0 ? (NESTING_GLYPHS[store.settings.nestingMarker] ?? '') : ''

  const el = document.createElement('div')
  el.className =
    'workspace' +
    (workspace.id === active ? ' active' : '') +
    (needsInput ? ' needs-input' : '') +
    (hasAttention ? ' has-attention' : '')
  el.style.setProperty('--workspace-color', workspace.color)
  // The elbow, when there is one, is what fills this row's own level of indent
  // — so that level is spent on the glyph instead of on empty space.
  el.style.paddingLeft = `${8 + (depth - (marker ? 1 : 0)) * INDENT}px`
  el.dataset.workspaceId = workspace.id
  el.setAttribute('role', 'tab')
  el.setAttribute('aria-selected', String(workspace.id === active))
  // Name and folder, and nothing else. Token counts were briefly here, as a
  // badge and then as tooltip text, and are a tab of their own now — see
  // `tokensPane.ts`. A row in a list of places to go is not a place to read a
  // table, and hover text is not a place to read one either.
  el.title = `${workspace.name}
${workspace.cwd}`
  el.draggable = renaming !== workspace.id

  // The twisty only exists when there is something to fold. Its slot is kept
  // either way, so names stay aligned down a level.
  const twisty = document.createElement('span')
  twisty.className = 'workspace-twisty'
  if (hasChildren) {
    twisty.textContent = workspace.collapsed ? '›' : '⌄'
    twisty.title = workspace.collapsed ? 'Expand' : 'Collapse'
    twisty.addEventListener('click', (e) => {
      // Folding is not selecting — without this the click falls through to the
      // row and switches workspace as a side effect of tidying the sidebar.
      e.stopPropagation()
      store.toggleCollapsed(workspace.id)
    })
  }
  el.appendChild(twisty)

  // An elbow marking the row as somebody's child. Indentation alone says the
  // same thing, but only by comparison with the row above — and the row above
  // is often scrolled away, or is itself a child. A glyph says it outright.
  //
  // Between the twisty and the dot, which puts it in the column the parent's
  // colour dot occupies and hard against this row's own dot: it reads as a line
  // drawn from the parent down to this workspace, rather than as a third mark
  // floating on its own.
  //
  // One per row rather than one per level: it marks "this is nested", and a
  // ladder of them at depth 3 reads as a drawing rather than a label. Decorative
  // to a screen reader, which gets the structure from the list itself.
  if (marker) {
    const elbow = document.createElement('span')
    elbow.className = 'workspace-elbow'
    elbow.textContent = marker
    elbow.setAttribute('aria-hidden', 'true')
    el.appendChild(elbow)
  }

  const dot = document.createElement('span')
  dot.className = 'workspace-dot'
  dressDot(dot, workspace.icon)
  dot.title = needsInput
    ? 'A terminal in here is waiting for your answer'
    : hasAttention
      ? 'A terminal in here needs attention'
      : ''
  if (hasAttention) {
    // The longer it has waited, the faster and deeper it fades — see
    // `NOTICE_STEPS`. Phased off the clock like the spinner, so a rebuild does
    // not restart the fade.
    const since = store.workspaceNoticeSince(workspace.id, workspace.collapsed) ?? Date.now()
    const waited = Date.now() - since
    const step = NOTICE_STEPS.reduce((at, s, i) => (waited >= s.after ? i : at), 0)
    const next = NOTICE_STEPS[step + 1]
    if (next) nextNoticeStep = Math.min(nextNoticeStep, since + next.after)
    if (step > 0) el.classList.add(`notice-step-${step}`)
    const phase = `-${Date.now() % NOTICE_STEPS[step].ms}ms`
    dot.style.animationDelay = phase
    el.style.animationDelay = phase
  }
  el.appendChild(dot)

  if (renaming === workspace.id) {
    const input = document.createElement('input')
    input.className = 'workspace-name-input'
    input.value = workspace.name
    input.spellcheck = false
    el.appendChild(input)
    attachInlineEditor(input, {
      onCommit: (value) => {
        renaming = null
        store.renameWorkspace(workspace.id, value)
      },
      onCancel: () => {
        renaming = null
        renderSidebar()
      },
    })
  } else {
    const label = document.createElement('span')
    label.className = 'workspace-label'

    const name = document.createElement('span')
    name.className = 'workspace-name'
    name.textContent = workspace.name
    label.appendChild(name)

    const branchName = store.settings.showGitBranch ? workspace.branch : undefined
    if (branchName) {
      const branch = document.createElement('span')
      branch.className = 'workspace-branch'
      branch.textContent = branchName
      branch.title = `On branch ${branchName}`
      const pr = store.settings.showPullRequest ? workspace.pullRequest : null
      // First, so a long branch name is what the ellipsis cuts, not the pill.
      if (pr) branch.prepend(pullRequestPill(pr))
      label.appendChild(branch)
    }
    el.appendChild(label)

    // The folder's size from its last measurement, on the row beside the name
    // like the tab count — the label is a column, and in it the size sat under
    // the name, sharing a line with the branch. Only once something has
    // measured it: a size the sidebar worked out itself would be a disk walk
    // per workspace on every start.
    const size = store.settings.showWorkspaceSize ? spaceSizeOf(workspace.cwd) : undefined
    if (size && !size.error) {
      const badge = document.createElement('span')
      badge.className = 'workspace-size'
      badge.textContent = formatSize(size.bytes)
      badge.title = `${formatSize(size.bytes)} on disk (${formatSize(size.apparentBytes)} uncompressed), measured ${new Date(size.measuredAt).toLocaleString()}`
      el.appendChild(badge)
    }

    // On the row rather than inside the label: `.workspace-label` is a column,
    // so anything added there lands *under* the name beside the branch. This
    // belongs next to the name, where the tab count is.
    //
    // A mark only when another machine has something you have not seen. There
    // is deliberately no calm state and no slot kept for one: a workspace whose
    // work is committed and pushed is not news, and a badge on every row is a
    // badge that stops being looked at before the day it matters. Hovering is
    // the deliberate "tell me about this one", and the tooltip has room for the
    // machine, the commits and the files where a glyph does not.
    // Named statuses scripts set with `iaw status`, beside the name.
    for (const pill of store.workspacePills(workspace.id)) {
      const el2 = document.createElement('span')
      el2.className = `workspace-pill pill-${pill.tone}`
      el2.textContent = pill.text
      el2.title = `${pill.key}: ${pill.text}`
      el.appendChild(el2)
    }

    const warning = store.settings.showRelayWarning ? relayWarning(workspace.cwd) : null
    if (warning) {
      const mark = document.createElement('span')
      mark.className = 'workspace-relay-warn'
      mark.textContent = '⚠'
      mark.title = warning.title
      // Its own hover text, and the row's must not win: the row's tooltip is
      // the name and the folder, which is not what somebody hovering a warning
      // triangle is asking about.
      mark.addEventListener('mouseenter', () => {
        el.dataset.rowTitle = el.title
        el.title = ''
      })
      mark.addEventListener('mouseleave', () => {
        el.title = el.dataset.rowTitle ?? el.title
      })
      el.appendChild(mark)
    }

    // No token badge here. The counts are on the row's tooltip instead — a
    // sidebar is a list of places to go, and a number beside every name is a
    // statistic competing with the thing you are actually reading. Hovering is
    // the deliberate act that means "tell me about this one", and it has room
    // for the whole picture rather than one rounded figure. See `tokenTooltip`.

    // An agent at work in here. Beside the name rather than on the dot: the
    // dot already speaks for questions and finished runs, and "busy" is a
    // different kind of fact — ongoing, not something waiting on you.
    const working = store.workspaceWorking(workspace.id, workspace.collapsed)
    if (working) {
      const spin = document.createElement('span')
      spin.className = `workspace-working ${working}`
      spin.title =
        working === 'agent' ? 'An agent in here is working' : 'A command in here is running'
      // The row is rebuilt on every store change, and a fresh element starts
      // its animation from zero — so a busy sidebar would jerk the spinner back
      // to twelve o'clock each time. Phased off the clock instead, every
      // spinner is wherever it would have been had it never been rebuilt.
      spin.style.animationDelay = `-${Date.now() % WORKING_SPIN_MS}ms`
      el.appendChild(spin)
    }

    // Listed here as a guest: it lives in another window and has tabs here.
    if (!store.ownsWorkspace(workspace)) {
      el.classList.add('guest')
      const home = store.homeWindowOf(workspace)
      if (home) el.title = `Lives in ${store.windowName(home)}; some of its tabs are in this window`
    }

    // Which other windows this workspace is open in, by number — what makes a
    // workspace spread over several monitors visible as one.
    const away = store.elsewhere(workspace)
    if (away.length) {
      const where = document.createElement('span')
      where.className = 'workspace-window'
      where.textContent = away.map(({ window }) => (window.kind === 'main' ? '1' : String(window.number))).join(',')
      where.title = away
        .map(({ window, tabs }) => `${tabs.length} tab${tabs.length === 1 ? '' : 's'} in ${store.windowName(window)}`)
        .join('\n')
      el.appendChild(where)
    }

    const count = workspace.tabs.length
    if (count && store.settings.showTabCount) {
      const badge = document.createElement('span')
      badge.className = 'workspace-count'
      badge.textContent = String(count)
      el.appendChild(badge)
    }
  }

  el.addEventListener('click', () => {
    if (renaming === workspace.id) return
    actions.selectWorkspace(workspace.id)
  })
  // The keyboard's way in. F2 is the app's own shortcut, which renames the
  // focused row when one has the focus — see `wireKeyboard` in app.ts.
  el.addEventListener('keydown', (e) => {
    if (e.target !== el || e.altKey || e.ctrlKey || e.metaKey) return
    const step =
      e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : e.key === 'Home' ? 'first' : e.key === 'End' ? 'last' : null
    if (step !== null) {
      e.preventDefault()
      moveFocus(el, '.workspace', step)
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      actions.selectWorkspace(workspace.id)
    }
  })
  el.addEventListener('dblclick', () => startRename(workspace.id))
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    openWorkspaceMenu(e.clientX, e.clientY, workspace.id)
  })

  // What the jobs bar sums up, kept on the row so a repaint between rebuilds
  // can find it. A folded parent speaks for what is under it, as its dot and
  // spinner do — except on the rail, where every child has a row of its own.
  if (workspace.collapsed && hasChildren && !store.state.sidebarCollapsed) el.dataset.jobsSubtree = '1'
  // The name's column: indent, twisty and dot, plus the elbow when there is one.
  el.dataset.jobsLeft = String(8 + (depth - (marker ? 1 : 0)) * INDENT + 36 + (marker ? 19 : 0))
  el.dataset.baseTitle = el.title
  paintJobBar(el, Date.now())

  wireDragAndDrop(el)
  return el
}

// ------------------------------------------------------------------- jobs bar

/** How long a finished job's bar pulses. Must match `.workspace-jobs.flash`: 600 ms × 5. */
const JOBS_FLASH_MS = 3000
/** One pass of the indeterminate band. Must match `job-sweep` in styles.css. */
const SWEEP_MS = 1400

let jobBarsFrame = 0
let jobBarsTimer: ReturnType<typeof setInterval> | null = null

/** Several panes reporting in the same frame repaint once. */
function scheduleJobBars(): void {
  if (jobBarsFrame) return
  jobBarsFrame = requestAnimationFrame(() => {
    jobBarsFrame = 0
    paintJobBars()
  })
}

/**
 * Every row's bar, against one clock. Each one compares what it would draw
 * with what it drew and touches nothing when they agree, so a job moving in one
 * workspace costs the others a lookup and a string compare.
 */
function paintJobBars(): void {
  const now = Date.now()
  let any = false
  for (const row of document.querySelectorAll<HTMLElement>('#workspace-list .workspace[data-workspace-id]')) {
    if (paintJobBar(row, now)) any = true
  }
  if (!any && jobBarsTimer !== null) {
    clearInterval(jobBarsTimer)
    jobBarsTimer = null
  }
}

/**
 * The bar under one workspace's name, or none. Returns whether one shows.
 *
 * A second's tick runs while any bar is up, because a job goes stale, and a
 * finished one stops pulsing, without anybody saying so — the main process
 * only speaks when a report arrives or a job is dropped.
 */
function paintJobBar(row: HTMLElement, now: number): boolean {
  const id = row.dataset.workspaceId!
  const summary = store.hasJobs() ? jobsSummary(store.workspaceJobs(id, row.dataset.jobsSubtree === '1'), now) : null
  let bar = row.querySelector<HTMLElement>(':scope > .workspace-jobs')
  if (!summary) {
    if (bar) {
      bar.remove()
      setRowJobsTitle(row, '')
    }
    return false
  }
  if (jobBarsTimer === null) jobBarsTimer = setInterval(paintJobBars, 1000)

  const flashing = summary.endedAt !== undefined && now - summary.endedAt < JOBS_FLASH_MS
  const tip = summary.rows.map(describeJob).join('\n')
  const signature = [summary.state, summary.pct?.toFixed(1), summary.failed, flashing, tip].join('|')
  if (bar?.dataset.signature === signature) return true

  if (!bar) {
    bar = document.createElement('span')
    bar.className = 'workspace-jobs'
    bar.setAttribute('aria-hidden', 'true')
    bar.appendChild(document.createElement('span')).className = 'workspace-jobs__fill'
    row.appendChild(bar)
  }
  bar.dataset.signature = signature
  bar.style.left = `${row.dataset.jobsLeft ?? 8}px`
  bar.dataset.state = summary.state
  bar.classList.toggle('has-failure', summary.failed && !['failed', 'error'].includes(summary.state))
  const indeterminate = summary.pct === undefined
  bar.classList.toggle('indeterminate', indeterminate)
  if (indeterminate) bar.style.setProperty('--sweep-delay', `-${now % SWEEP_MS}ms`)
  bar.classList.toggle('flash', flashing)
  if (flashing) bar.style.setProperty('--flash-delay', `-${now - summary.endedAt!}ms`)
  const fill = bar.firstElementChild as HTMLElement
  fill.style.width = indeterminate ? '0%' : `${Math.max(0, Math.min(100, summary.pct!)).toFixed(1)}%`
  setRowJobsTitle(row, tip)
  return true
}

/**
 * The jobs, one line each, under the row's name and folder in its tooltip.
 * The bar is two pixels high — too thin to aim a pointer at — so the row it
 * sits on is where hovering asks about it.
 */
function setRowJobsTitle(row: HTMLElement, tip: string): void {
  const title = tip ? `${row.dataset.baseTitle ?? ''}\n\n${tip}` : (row.dataset.baseTitle ?? '')
  // The relay mark blanks the row's tooltip while it is hovered and puts it
  // back from `rowTitle` after; write there then, or the mark's own would lose.
  if (row.title === '' && row.dataset.rowTitle !== undefined) row.dataset.rowTitle = title
  else row.title = title
}

/** One job as a tooltip line: what it is and how it stands, in the strip's words. */
function describeJob(row: JobRow): string {
  const pct = row.pct !== undefined ? `${row.state === 'done' ? Math.round(row.pct) : Math.floor(row.pct)}%` : ''
  const parts: string[] = []
  switch (row.state) {
    case 'done':
      parts.push(`done in ${row.elapsed}`)
      break
    case 'failed':
      parts.push(row.note ? `failed: ${row.note}` : 'failed')
      break
    case 'stale':
      if (pct) parts.push(pct)
      parts.push(row.note ?? 'stale')
      break
    case 'paused':
    case 'error':
      if (pct) parts.push(pct)
      parts.push(row.state)
      break
    default:
      parts.push(pct || row.count || (row.indeterminate ? 'working' : row.elapsed))
      if (row.eta) parts.push(row.eta)
  }
  return `${row.title} — ${parts.join(' · ')}`
}



export function startRename(workspaceId: string): void {
  renaming = workspaceId
  renderSidebar()
}

function wireDragAndDrop(row: HTMLElement): void {
  row.addEventListener('dragstart', (e) => {
    const id = row.dataset.workspaceId
    if (!id) return
    beginDrag({ kind: 'workspace', id })
    e.dataTransfer?.setData('text/plain', id)
    markCrossDrag(e, 'workspace', id)
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
  })

  row.addEventListener('dragover', (e) => {
    // A workspace, tab or pane from another window: it comes into this one.
    if (isForeignDrag(e)) {
      e.preventDefault()
      e.dataTransfer!.dropEffect = 'move'
      row.classList.add('drop-into')
      return
    }
    // A tab dropped anywhere on the row moves into that workspace — there is no
    // "before" or "after" for a tab in a list it is not in yet.
    const tab = draggingTab()
    if (tab && tab.from !== row.dataset.workspaceId) {
      e.preventDefault()
      row.classList.add('drop-into')
      return
    }

    const moved = draggingWorkspace()
    if (!moved || moved === row.dataset.workspaceId) return
    e.preventDefault()
    const rect = row.getBoundingClientRect()
    const offset = (e.clientY - rect.top) / rect.height
    const into = offset > 0.25 && offset < 0.75
    row.classList.toggle('drop-into', into)
    row.classList.toggle('drop-before', !into && offset <= 0.25)
    row.classList.toggle('drop-after', !into && offset >= 0.75)
  })

  const clear = () => row.classList.remove('drop-before', 'drop-after', 'drop-into')
  row.addEventListener('dragleave', clear)
  row.addEventListener('dragend', (e) => {
    clear()
    // Dragged off the window: the whole workspace goes to the monitor it was
    // dropped on — its window there, or a new one.
    const id = row.dataset.workspaceId
    if (id && draggingWorkspace() === id && endedOutside(e)) {
      dropOutside({ kind: 'workspace', id, windowId: store.windowId }, e)
    }
    endDrag()
  })

  row.addEventListener('drop', (e) => {
    e.preventDefault()
    clear()
    const ontoId = row.dataset.workspaceId

    const foreign = readForeignDrag(e)
    if (foreign) {
      takeForeignDrag(foreign)
      return
    }

    // A tab from the strip: file it under this workspace and go there.
    const tab = draggingTab()
    if (tab) {
      endDrag()
      if (ontoId) store.moveTabToWorkspace(tab.id, ontoId)
      return
    }

    const moved = draggingWorkspace()
    endDrag()
    if (!moved) return
    if (!ontoId || moved === ontoId) return
    const onto = store.workspaces.find((w) => w.id === ontoId)
    if (!onto) return

    // Three bands. The middle half of a row nests the dropped workspace inside
    // it; the top and bottom quarters reorder as a sibling, which is how the
    // list worked before nesting existed and still needs to.
    const rect = row.getBoundingClientRect()
    const offset = (e.clientY - rect.top) / rect.height
    if (offset > 0.25 && offset < 0.75) {
      store.setWorkspaceParent(moved, ontoId)
      return
    }

    // Reordering as a sibling means adopting the target's parent, then moving.
    // Sorted by use, the drop rewrites the places, and it holds until use
    // clearly says otherwise; by name or size only the parent changes.
    store.setWorkspaceParent(moved, onto.parentId ?? null)
    store.placeWorkspaceBeside(moved, ontoId, offset >= 0.75)
  })
}

/**
 * Which shell this workspace's new panes start with.
 *
 * The distributions are listed individually rather than behind a "WSL" entry
 * plus a second picker: on a machine with one distro that is one click, and on
 * a machine with three the names are what you are choosing between anyway.
 */
async function openShellMenu(x: number, y: number, workspaceId: string): Promise<void> {
  const workspace = store.workspaces.find((w) => w.id === workspaceId)
  if (!workspace) return
  const distros = await backend().wslDistros()
  const hosts = sshHosts()

  // Whatever this machine actually has, rather than a written-down list. This
  // used to name PowerShell, pwsh and cmd outright, which was correct while the
  // app was Windows-only and became three entries a Mac cannot run the moment
  // it was not. WSL and SSH are handled below, because neither is one entry.
  const plain = availableShells().filter(
    (p) => p.kind !== 'wsl' && p.kind !== 'ssh' && p.kind !== 'custom'
  )

  showContextMenu(x, y, [
    {
      label: `Default (${store.settings.shell})`,
      checked: !workspace.shell,
      onClick: () => store.setWorkspaceShell(workspaceId, undefined),
    },
    ...plain.map((profile) => ({
      label: profile.label,
      checked: workspace.shell === profile.kind,
      onClick: () => store.setWorkspaceShell(workspaceId, profile.kind),
    })),
    ...(distros.length ? ['separator' as const] : []),
    ...distros.map((distro) => ({
      label: `WSL · ${distro}`,
      checked: workspace.shell === 'wsl' && workspace.wslDistro === distro,
      onClick: () => store.setWorkspaceShell(workspaceId, 'wsl', { wslDistro: distro }),
    })),
    'separator' as const,
    ...hosts.map((host) => ({
      label: sshMenuLabel(host),
      checked: workspace.shell === 'ssh' && workspace.sshHost === host.alias,
      onClick: () => store.setWorkspaceShell(workspaceId, 'ssh', { sshHost: host.alias }),
    })),
    {
      label: hosts.length ? 'SSH · other host…' : 'SSH…',
      onClick: () => void chooseSshHost(workspaceId),
    },
  ])
}

/**
 * Starting and stopping the WSL a workspace lives in.
 *
 * Its own menu rather than three more lines on the workspace one, and only for
 * workspaces that are in WSL at all: this is machine housekeeping, not part of
 * what a workspace is. What it exists for is the memory — a distribution holds
 * its RAM from the moment it starts until something stops it, and until now the
 * only way to give that back was a terminal and `wsl --shutdown`.
 *
 * Built after asking what is running, so the entries that cannot do anything
 * are visibly greyed rather than silently doing nothing.
 */
async function openWslMenu(x: number, y: number, workspaceId: string): Promise<void> {
  const workspace = store.workspaces.find((w) => w.id === workspaceId)
  if (!workspace) return
  const distro = wslDistroOf(workspace)
  if (!distro) return

  const running = await backend()
    .wslRunning()
    .catch(() => [] as string[])
  const up = running.some((d) => d.toLowerCase() === distro.toLowerCase())

  const run = async (action: WslAction, done: string) => {
    const result = await backend()
      .wslControl(action, distro)
      .catch((err: unknown) => ({ ok: false, error: String(err) }))
    if (result.ok) showToast(done, action === 'shutdown' ? 'Every distribution is stopped.' : distro)
    else showToast('WSL', result.error ?? 'That did not work.', { kind: 'error' })
  }

  showContextMenu(x, y, [
    { label: up ? `${distro} · running` : `${distro} · stopped`, disabled: true },
    'separator',
    {
      label: `Start ${distro}`,
      disabled: up,
      onClick: () => void run('start', 'WSL started'),
    },
    {
      label: `Stop ${distro} (frees its memory)`,
      disabled: !up,
      onClick: () => void run('terminate', 'WSL stopped'),
    },
    'separator',
    {
      label: 'Stop all of WSL',
      disabled: !running.length,
      onClick: () => void run('shutdown', 'WSL shut down'),
    },
  ])
}

/** Asks for a host not in `~/.ssh/config`, then points the workspace at it. */
async function chooseSshHost(workspaceId: string): Promise<void> {
  const host = await promptDialog({
    title: 'Point this workspace at an SSH host',
    body: 'Host to connect to — an alias from ~/.ssh/config, a hostname, or user@host. New panes here will open on it.',
    placeholder: 'user@example.com',
  })
  if (host) store.setWorkspaceShell(workspaceId, 'ssh', { sshHost: host })
}

/**
 * A workspace to another screen: all of it into a new window, all of it into
 * one already open, or a new window on it with nothing moved. Nothing at all
 * where the host has only the one window.
 */
function windowEntries(workspaceId: string): MenuEntry[] {
  if (!backend().windows) return []
  const others = store.otherTabWindows()
  return [
    'separator',
    {
      label: 'Move to new window',
      onClick: () => actions.moveWorkspaceToNewWindow(workspaceId),
    },
    ...(others.length
      ? [
          {
            label: 'Move to window',
            submenu: others.map((w) => ({
              label: store.windowName(w),
              onClick: () => actions.moveWorkspaceToWindow(workspaceId, w.id),
            })),
          },
        ]
      : []),
    { label: 'Open in another window', onClick: () => actions.newWindow(workspaceId) },
    // How one workspace comes to span several monitors: a terminal of it in
    // each, without taking anything away from where it is.
    ...(others.length
      ? [
          {
            label: 'New tab in window',
            submenu: others.map((w) => ({
              label: store.windowName(w),
              onClick: () => actions.newTabInWindow(workspaceId, w.id),
            })),
          },
        ]
      : []),
    { label: 'Overview of every workspace', shortcut: 'Ctrl+Shift+O', onClick: () => actions.openOverview() },
    {
      label: 'Windows',
      submenu: [
        {
          label: 'Separate — each window its own list',
          checked: !store.linked,
          onClick: () => store.setWindowMode('separate'),
        },
        {
          label: 'Linked — one list switches every monitor',
          checked: store.linked,
          onClick: () => store.setWindowMode('linked'),
        },
      ],
    },
  ]
}

/**
 * Presets: the tabs you set up in every new workspace, saved once and laid out
 * again in any workspace, folders relative to its own. See
 * `shared/workspacePreset.ts`.
 */
function presetsMenu(workspaceId: string): MenuEntry {
  const presets = store.presets
  const starting = store.settings.newWorkspacePreset
  return {
    label: 'Presets',
    submenu: [
      ...presets.map((p) => ({
        label: `Load "${p.name}"`,
        onClick: () => actions.loadPreset(workspaceId, p.name),
      })),
      ...(presets.length ? (['separator'] as MenuEntry[]) : []),
      { label: 'Save tabs as preset…', onClick: () => actions.savePreset(workspaceId) },
      ...(presets.length
        ? [
            {
              label: 'New workspaces start with',
              submenu: [
                { label: 'One terminal', checked: !starting, onClick: () => store.setNewWorkspacePreset('') },
                ...presets.map((p) => ({
                  label: p.name,
                  checked: starting === p.name,
                  onClick: () => store.setNewWorkspacePreset(p.name),
                })),
              ],
            },
            {
              label: 'Delete preset',
              submenu: presets.map((p) => ({
                label: p.name,
                danger: true,
                onClick: () => store.deletePreset(p.name),
              })),
            },
          ]
        : []),
    ],
  }
}

/** Send to top or bottom, and in a sorted list, letting it go again. */
function orderEntries(workspace: Workspace): MenuEntry[] {
  const pin = workspace.usage?.pin
  const sorted = store.settings.workspaceOrder !== 'manual'
  return [
    { label: 'Send to top', checked: sorted && pin === 'top' ? true : undefined, onClick: () => store.sendWorkspace(workspace.id, 'top') },
    { label: 'Send to bottom', checked: sorted && pin === 'bottom' ? true : undefined, onClick: () => store.sendWorkspace(workspace.id, 'bottom') },
    ...(sorted && pin
      ? [{ label: 'Let it sort again', onClick: () => store.unpinWorkspace(workspace.id) }]
      : []),
  ]
}

/** What the icon picker shows for having no icon. */
function plainDot(): HTMLElement {
  const dot = document.createElement('span')
  dot.className = 'workspace-dot'
  return dot
}

function openWorkspaceMenu(x: number, y: number, workspaceId: string): void {
  const workspace = store.workspaces.find((w) => w.id === workspaceId)
  if (!workspace) return

  showContextMenu(x, y, [
    // The kinds of tab a workspace can open are on the tab strip's + button,
    // where tabs are made; this menu is about the workspace.
    {
      label: store.treeVisible ? 'Hide docked tree' : 'Dock file tree',
      shortcut: 'Ctrl+Shift+E',
      onClick: () => actions.toggleFileTree(),
    },
    'separator',
    presetsMenu(workspaceId),
    'separator',
    {
      label: 'Save workspace…',
      onClick: () => actions.saveWorkspace(workspaceId),
    },
    {
      label: 'Save all workspaces…',
      onClick: () => actions.saveAllWorkspaces(),
    },
    {
      label: 'Load workspaces…',
      onClick: () => actions.loadWorkspaces(),
    },
    ...windowEntries(workspaceId),
    // For telling one Claude session to talk to one in this workspace.
    ...claudeSessionEntries(workspace.tabs.flatMap((t) => t.panes)),
    'separator',
    ...orderEntries(workspace),
    // Nesting is mostly done by dragging; this is the keyboard-reachable way
    // to the same thing, and the only way to un-nest without a drag.
    ...(workspace.parentId
      ? [
          {
            label: 'Move to top level',
            onClick: () => store.setWorkspaceParent(workspaceId, null),
          },
        ]
      : []),
    ...(store.childrenOf(workspaceId).length
      ? [
          {
            label: workspace.collapsed ? 'Expand' : 'Collapse',
            onClick: () => store.toggleCollapsed(workspaceId),
          },
        ]
      : []),
    'separator',
    {
      label: workspace.shell
        ? `Shell: ${shellLabel(workspace.shell, workspace)}`
        : 'Shell…',
      onClick: () => void openShellMenu(x, y, workspaceId),
    },
    // Only where there is a distribution to start or stop. On a workspace that
    // has nothing to do with WSL the entry would be permanently greyed, which
    // is a line spent saying "not this one".
    ...(wslDistroOf(workspace)
      ? [
          {
            label: `WSL · ${wslDistroOf(workspace)}…`,
            onClick: () => void openWslMenu(x, y, workspaceId),
          },
        ]
      : []),
    'separator',
    { label: 'Rename…', shortcut: 'F2', onClick: () => startRename(workspaceId) },
    { label: 'Change folder…', onClick: () => actions.changeWorkspaceFolder(workspaceId) },
    { label: 'New worktree…', onClick: () => actions.newWorktree(workspaceId) },
    // Not on an SSH workspace: its repository is on that machine, and so would
    // the sign-in have to be.
    ...(workspace.shell !== 'ssh'
      ? [
          {
            label: 'Cloud',
            submenu: [
              { label: 'Run in the cloud…', hint: "Claude works on it on Anthropic's servers", onClick: () => actions.runInCloud(workspaceId) },
              { label: 'Bring a cloud session here…', hint: 'Continue one in a terminal', onClick: () => actions.pickUpFromCloud(workspaceId) },
              { label: 'Open claude.ai/code', onClick: () => void backend().openExternal('https://claude.ai/code') },
            ],
          },
        ]
      : []),
    { label: revealLabel(backend().capabilities.platform), onClick: () => actions.openInExplorer(workspace.cwd) },
    // The programs this workspace opens, and whether their windows come and go
    // with it. Absent entirely on a host that cannot place another program's
    // window — see `programsMenu`.
    ...programsMenu(workspaceId, workspace.cwd),
    // The same submenu the empty space below the list offers. It is about every
    // row rather than this one, and it is here because this is the menu people
    // actually open — right-clicking a workspace is the gesture, and hunting for
    // a patch of empty sidebar to right-click instead is not.
    showsMenu(),
    {
      label: 'Icon',
      submenu: [
        {
          kind: 'icons',
          color: workspace.color,
          find: (query) => [
            ...(query ? [] : [{ id: '', label: 'Plain dot', group: 'Common', draw: plainDot }]),
            ...findIcons(query).map((icon) => ({ ...icon, draw: () => iconSvg(icon) })),
          ],
          selected: workspace.icon ?? '',
          onPick: (icon) => store.setWorkspaceIcon(workspaceId, icon || undefined),
        },
      ],
    },
    {
      kind: 'swatches',
      colors: WORKSPACE_COLORS,
      selected: workspace.color,
      onPick: (color) => store.setWorkspaceColor(workspaceId, color),
    },
    'separator',
    { label: 'Remove workspace', danger: true, onClick: () => actions.removeWorkspace(workspaceId) },
  ])
}
