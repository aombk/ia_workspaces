/**
 * Named status pills a script puts on its workspace's row.
 *
 * `iaw status set deploy "staging ✓" --tone ok` from any pane shows a small
 * labelled pill beside the workspace's name; setting the same name again
 * replaces it, and `iaw status clear deploy` takes it away. For the things a
 * person wants to see at a glance without opening the workspace: which
 * environment a deploy reached, whether the dev server is up, how many tests
 * failed in the last watch run.
 *
 * Owned by the pane that set them, so they go when its shell does: a pill
 * saying "server up" must not outlive the server's terminal.
 */

export type PillTone = 'neutral' | 'info' | 'ok' | 'warn' | 'error'

export interface StatusPill {
  key: string
  text: string
  tone: PillTone
}

export type PillReport =
  | { action: 'set'; key: string; text: string; tone?: string }
  | { action: 'clear'; key?: string }

export const PILL_TONES: readonly PillTone[] = ['neutral', 'info', 'ok', 'warn', 'error']

/** Per pane, so one runaway loop cannot fill a row. */
export const MAX_PILLS = 6
export const MAX_PILL_TEXT = 40
const KEY = /^[A-Za-z0-9][\w.-]{0,31}$/

/** A pane's pills after a report, or an error saying what was wrong with it. */
export function applyPill(current: readonly StatusPill[], report: PillReport): { pills: StatusPill[] } | { error: string } {
  if (report.action === 'clear') {
    if (report.key === undefined) return { pills: [] }
    return { pills: current.filter((p) => p.key !== report.key) }
  }
  if (!KEY.test(report.key)) return { error: 'a status name is letters, digits, dots, dashes and underscores, up to 32' }
  const text = report.text
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return { error: 'status set needs some text' }
  const tone = (report.tone ?? 'neutral') as PillTone
  if (!PILL_TONES.includes(tone)) return { error: `--tone is one of ${PILL_TONES.join(', ')}` }
  const pill: StatusPill = {
    key: report.key,
    text: text.length > MAX_PILL_TEXT ? `${text.slice(0, MAX_PILL_TEXT - 1)}…` : text,
    tone,
  }
  const at = current.findIndex((p) => p.key === pill.key)
  if (at >= 0) return { pills: current.map((p, i) => (i === at ? pill : p)) }
  if (current.length >= MAX_PILLS) return { error: `a pane can show ${MAX_PILLS} statuses; clear one first` }
  return { pills: [...current, pill] }
}

/** Every pane's pills on one row, one per name: the last pane to set a name wins. */
export function mergePills(lists: ReadonlyArray<readonly StatusPill[]>): StatusPill[] {
  const byKey = new Map<string, StatusPill>()
  for (const list of lists) for (const pill of list) byKey.set(pill.key, pill)
  return [...byKey.values()]
}

/** Pills per pane, reporting every change to whoever draws them. */
export class PillRegistry {
  private readonly panes = new Map<string, StatusPill[]>()

  constructor(private readonly changed: (paneId: string, pills: StatusPill[]) => void) {}

  report(paneId: string, report: PillReport): string | null {
    const result = applyPill(this.panes.get(paneId) ?? [], report)
    if ('error' in result) return result.error
    if (result.pills.length) this.panes.set(paneId, result.pills)
    else if (!this.panes.delete(paneId)) return null
    this.changed(paneId, result.pills)
    return null
  }

  snapshot(paneId: string): StatusPill[] {
    return this.panes.get(paneId) ?? []
  }

  /** The pane's shell is gone, and what it said goes with it. */
  release(paneId: string): void {
    if (this.panes.delete(paneId)) this.changed(paneId, [])
  }
}
