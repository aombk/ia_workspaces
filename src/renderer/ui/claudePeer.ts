/**
 * "Copy Claude session name": what you paste into one Claude Code session to
 * have it talk to the one running in another pane.
 *
 * Sessions on one machine can message each other by name. The pane knows its
 * conversation id from the hooks; main turns that into the name the running
 * session is registered under. See `claudePeers` in main.
 */
import { backend } from '../../backend'
import { paneLabel, store } from '../state'
import type { PaneState } from '../../shared/types'
import type { MenuEntry } from './contextMenu'
import { showToast } from './toast'

/**
 * Every id this pane may be running under. The pending one first: a session
 * just started or `/clear`ed runs under an id whose transcript is not written
 * yet, and that is the one registered as running.
 */
function idsOf(pane: PaneState): string[] {
  const s = pane.agentSession
  if (!s || s.tool !== 'claude') return []
  return [s.pending?.id, s.id].filter((id): id is string => Boolean(id))
}

/** Terminal panes that have had a Claude session in them. */
export function claudePanes(panes: readonly PaneState[]): PaneState[] {
  return panes.filter((p) => idsOf(p).length > 0)
}

async function nameOf(pane: PaneState): Promise<string | null> {
  const ids = idsOf(pane)
  if (!ids.length) return null
  const peers = await backend().claude.peers(ids)
  for (const id of ids) if (peers[id]) return peers[id].name
  return null
}

/** Looks the name up now — it can change under a running session — and copies it. */
export async function copyClaudeSessionName(paneId: string): Promise<void> {
  const pane = store.pane(paneId)
  let name: string | null = null
  try {
    name = pane ? await nameOf(pane) : null
  } catch {
    name = null
  }
  if (!name) {
    showToast(
      'No Claude session running here',
      'Start Claude Code in this pane (or say something to it), then try again.',
      { kind: 'warn' }
    )
    return
  }
  try {
    await navigator.clipboard.writeText(name)
  } catch {
    showToast('Could not copy', name, { kind: 'error' })
    return
  }
  showToast(`Copied ${name}`, `Paste it into another Claude session, e.g. "talk to ${name} about …"`)
}

/**
 * The menu entry for a set of panes: one item for a single Claude pane, a
 * submenu naming each when there are several, nothing when there is none.
 */
export function claudeSessionEntries(panes: readonly PaneState[]): MenuEntry[] {
  const found = claudePanes(panes)
  const hint = 'The name another Claude Code session uses to talk to this one'
  if (!found.length) return []
  if (found.length === 1) {
    return [{ label: 'Copy Claude session name', hint, onClick: () => void copyClaudeSessionName(found[0].id) }]
  }
  return [
    {
      label: 'Copy Claude session name',
      hint,
      submenu: found.map((p) => ({ label: paneLabel(p), onClick: () => void copyClaudeSessionName(p.id) })),
    },
  ]
}
