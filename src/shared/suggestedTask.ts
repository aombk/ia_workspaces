/**
 * Work an agent noticed on the way and suggests as a session of its own.
 *
 * The alternative is a line at the end of a long answer, which is read once
 * and lost, or the agent doing it unasked. Here it is a card under "Waiting
 * for you", and it starts only when you press Start.
 *
 * The text is an agent's, which may be repeating something it read. So the
 * card shows all of it, and nothing runs before you press.
 */

export interface SuggestedTask {
  id: string
  /** The pane whose agent suggested it. */
  paneId: string
  workspaceId: string
  title: string
  /** Everything the new session is told. */
  task: string
  at: number
}

/** More than this waiting is a list nobody reads. */
export const MAX_SUGGESTIONS = 30
export const MAX_TITLE = 100
export const MAX_TASK = 4000

/** One paragraph per line, with nothing a terminal would act on or hide. */
export function cleanTask(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, ' ')
    .trim()
}

/**
 * The list with a suggestion added, or why not. The same title from the same
 * pane replaces the one waiting: an agent that says it twice means it once.
 */
export function addSuggestion(list: readonly SuggestedTask[], next: SuggestedTask): SuggestedTask[] | { error: string } {
  const title = cleanTask(next.title).replace(/\s+/g, ' ')
  const task = cleanTask(next.task)
  if (!title || !task) return { error: 'suggest needs --title and --task' }
  if (title.length > MAX_TITLE) return { error: `the title is at most ${MAX_TITLE} characters` }
  if (task.length > MAX_TASK) return { error: `the task is at most ${MAX_TASK} characters; say where to read the rest` }
  const others = list.filter((s) => !(s.paneId === next.paneId && s.title === title))
  if (others.length >= MAX_SUGGESTIONS) return { error: 'there are already enough suggestions waiting' }
  return [...others, { ...next, title, task }]
}

/** What was saved, with anything that is not a suggestion left out. */
export function readSuggestions(raw: unknown): SuggestedTask[] {
  if (!Array.isArray(raw)) return []
  let out: SuggestedTask[] = []
  for (const s of raw as Record<string, unknown>[]) {
    if (!s || ![s.id, s.paneId, s.workspaceId, s.title, s.task].every((v) => typeof v === 'string') || typeof s.at !== 'number') continue
    const added = addSuggestion(out, s as unknown as SuggestedTask)
    if (Array.isArray(added)) out = added
  }
  return out
}

/** `task/fix-the-login-x1y2`: a new branch each time, so an old one is never reused. */
export function branchFor(s: Pick<SuggestedTask, 'id' | 'title'>): string {
  const words = s.title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
  return `task/${words || 'suggested'}-${s.id.replace(/[^a-z0-9]/gi, '').slice(0, 4).toLowerCase()}`
}
