/** Handing a message to an agent in the same workspace: typed, never sent. */
import { paneLabel, store } from '../state'
import { showContextMenu } from './contextMenu'
import { typeIntoPane } from './paneInput'
import { showToast } from './toast'

/**
 * The agent panes in the same workspace as a pane, the one in front first: a
 * pane that has had a Claude session, or one whose agent has said what it is
 * doing.
 */
export function agentPanesNear(paneId: string): string[] {
  const workspace = store.workspaceOfPane(paneId)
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

/**
 * Types `message` into the agent near `paneId`, asking which when there are
 * several. With none, it goes on the clipboard. `what` names it: "Notes".
 * `landed` runs once it is somewhere you can use it.
 */
export function typeToAgent(paneId: string, message: string, anchor: HTMLElement, what: string, landed?: () => void): void {
  const send = (target: string) => {
    // Bracketed, so a multi-line message arrives as one paste rather than as
    // a line at a time, each of which an agent would take as Enter.
    void typeIntoPane(target, `\x1b[200~${message}\x1b[201~`).then((ok) => {
      if (!ok) return
      showToast(`${what} typed into the agent`, 'Read it over, then press Enter there to send.')
      landed?.()
    })
  }
  const agents = agentPanesNear(paneId)
  if (agents.length === 1) return send(agents[0])
  if (!agents.length) {
    void navigator.clipboard.writeText(message).then(
      () => {
        showToast('No agent pane in this workspace', `${what}: on the clipboard instead; paste into your agent.`)
        landed?.()
      },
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
