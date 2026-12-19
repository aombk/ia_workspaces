/**
 * "Waiting for you", as a panel rather than a tab.
 *
 * It lists every agent in the app, so it is not a property of any one
 * workspace — putting it in a tab meant opening it inside a project that had
 * nothing to do with most of what it showed. It lives with the sidebar's own
 * controls instead, and slides over like the notification panel.
 *
 * The list itself is `InboxPane`, unchanged: the same rows, the same relayed
 * answers. Only where it is mounted moved.
 */
import { InboxPane, type InboxPaneHooks } from '../inboxPane'
import { store } from '../state'
import { backend } from '../../backend'
import { showToast } from './toast'
import type { SuggestedTask } from '../../shared/suggestedTask'
import type { SecretRequest } from '../../shared/secretRequest'

let pane: InboxPane | null = null
let suggested: SuggestedTask[] = []
let secrets: SecretRequest[] = []

const root = () => document.getElementById('inbox-panel') as HTMLElement
const button = () => document.getElementById('open-inbox') as HTMLElement
const count = () => document.getElementById('inbox-count') as HTMLElement

export function initInbox(hooks: InboxPaneHooks): void {
  pane = new InboxPane('inbox-panel', hooks)
  root().replaceChildren(pane.element)

  const show = (items: SuggestedTask[]): void => {
    suggested = items
    renderInbox()
  }
  backend().onSuggestions?.(({ items, added }) => {
    show(items)
    // Only where its workspace is, when windows hold different ones.
    const mine = added && store.workspaces.some((w) => w.id === added.workspaceId)
    if (mine) showToast('Suggested task', added.title, { timeout: 8000, onClick: openInbox })
  })
  void backend().suggestions?.().then(show, () => undefined)

  const asked = (items: SecretRequest[]): void => {
    secrets = items
    renderInbox()
  }
  // Said by the pane's own alert, so no toast of its own.
  backend().secrets?.onChange(({ items }) => asked(items))
  void backend().secrets?.list().then(asked, () => undefined)

  // A click anywhere else dismisses it, the way the notification panel does.
  document.addEventListener('mousedown', (e) => {
    if (root().hidden) return
    const target = e.target as HTMLElement
    if (root().contains(target) || button().contains(target)) return
    closeInbox()
  })
}

export function toggleInbox(): void {
  if (root().hidden) openInbox()
  else closeInbox()
}

export function openInbox(): void {
  root().hidden = false
  button().classList.add('active')
  pane?.sync()
}

export function closeInbox(): void {
  root().hidden = true
  button().classList.remove('active')
}

/**
 * Keeps the sidebar button's badge current, and the list if it is open.
 *
 * The badge is the whole reason this is reachable without opening anything:
 * the number of agents stuck on you is the thing you want visible, and the
 * list is what you open when it is not zero.
 */
export function renderInbox(): void {
  const asks = secrets.filter((s) => store.workspaceOfPane(s.paneId))
  const waiting = store.blockedPanes().length + asks.length
  const badge = count()
  badge.hidden = waiting === 0
  badge.textContent = String(waiting)
  button().classList.toggle('has-waiting', waiting > 0)
  // One whose workspace is gone has nowhere to start.
  const tasks = suggested.filter((s) => store.workspaces.some((w) => w.id === s.workspaceId))
  const more = document.getElementById('inbox-suggested') as HTMLElement
  more.hidden = tasks.length === 0
  more.textContent = String(tasks.length)
  pane?.setSuggested(tasks)
  pane?.setSecrets(asks)
  if (!root().hidden) pane?.sync()
}
