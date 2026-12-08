/**
 * Reviewing an agent's changes in the git pane: notes on lines, sent back to
 * the agent in one message, and files marked as viewed.
 *
 * The loop this closes: an agent edits, you read the diff, and what you
 * thought had to be retyped into the agent's prompt with a file name and a
 * line number each time. Now a note goes on the line itself, and "Send to
 * agent" types all of them into the agent's prompt as one paste, each with its
 * place and the line it is about. Typed, not sent: you read it and press Enter,
 * the rule every feature that types into a pane follows.
 *
 * "Viewed" is the other half of reading a long diff: which files you are done
 * with. A mark remembers the file's size and time, and goes away by itself
 * when the file changes again, so a viewed file is never one with lines you
 * have not seen.
 *
 * Both are kept in this window's local storage, per repository: a review
 * survives the app restarting, and stays out of the saved workspace document.
 */
import type { Hunk } from '../../shared/diffPatch'

export interface ReviewNote {
  /** Repository-relative path, as git says it. */
  repoPath: string
  /** The line number in the file as it is now; for a removed line, as it was. */
  line: number
  /** Whether that number is in the old file (a removed line). */
  old: boolean
  /** The line's text, so the agent knows which line even if numbers moved. */
  text: string
  note: string
  at: number
}

/** Old and new line numbers of every line in a hunk, by its patch index. */
export function lineNumbers(hunk: Hunk): Map<number, { old?: number; new?: number }> {
  const out = new Map<number, { old?: number; new?: number }>()
  let oldNo = hunk.oldStart
  let newNo = hunk.newStart
  for (const line of hunk.lines) {
    if (line.kind === 'ctx') out.set(line.index, { old: oldNo++, new: newNo++ })
    else if (line.kind === 'del') out.set(line.index, { old: oldNo++ })
    else if (line.kind === 'add') out.set(line.index, { new: newNo++ })
  }
  return out
}

/** The message the agent gets: one block per note, in file and line order. */
export function formatReview(notes: readonly ReviewNote[]): string {
  const sorted = [...notes].sort((a, b) => a.repoPath.localeCompare(b.repoPath) || a.line - b.line)
  const blocks = sorted.map((n) => {
    const where = `${n.repoPath}:${n.line}${n.old ? ' (removed line)' : ''}`
    const quoted = n.text.trim() ? `\n  > ${n.text.trim().slice(0, 200)}` : ''
    const body = n.note.trim().replace(/\r?\n/g, '\n  ')
    return `- ${where}${quoted}\n  ${body}`
  })
  return `Review notes on the uncommitted changes:\n\n${blocks.join('\n\n')}\n`
}

const NOTES_KEY = 'iaw.review.notes:'
const VIEWED_KEY = 'iaw.review.viewed:'

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* storage full or blocked: the review lasts as long as the window */
  }
}

const memory = new Map<string, unknown>()
function load<T>(key: string, fallback: T): T {
  if (!memory.has(key)) memory.set(key, read(key, fallback))
  return memory.get(key) as T
}
function save(key: string, value: unknown): void {
  memory.set(key, value)
  write(key, value)
}

export function notesOf(root: string): ReviewNote[] {
  return load<ReviewNote[]>(NOTES_KEY + root, [])
}

export function addNote(root: string, note: ReviewNote): void {
  const notes = notesOf(root).filter((n) => !(n.repoPath === note.repoPath && n.line === note.line && n.old === note.old))
  save(NOTES_KEY + root, [...notes, note])
}

export function removeNote(root: string, note: ReviewNote): void {
  save(NOTES_KEY + root, notesOf(root).filter((n) => n !== note && !(n.at === note.at && n.repoPath === note.repoPath)))
}

export function clearNotes(root: string): void {
  save(NOTES_KEY + root, [])
}

interface ViewedMark {
  mtime: number
  size: number
}

function viewedOf(root: string): Record<string, ViewedMark> {
  return load<Record<string, ViewedMark>>(VIEWED_KEY + root, {})
}

export function isViewed(root: string, repoPath: string): boolean {
  return repoPath in viewedOf(root)
}

export function setViewed(root: string, repoPath: string, stamp: ViewedMark | null): void {
  const marks = { ...viewedOf(root) }
  if (stamp) marks[repoPath] = stamp
  else delete marks[repoPath]
  save(VIEWED_KEY + root, marks)
}

/**
 * Drops marks on files that have changed since they were viewed. Returns
 * whether any went, so the list knows to redraw.
 */
export async function forgetChangedViews(
  root: string,
  stampOf: (repoPath: string) => Promise<ViewedMark | null>
): Promise<boolean> {
  const marks = viewedOf(root)
  let dropped = false
  for (const [repoPath, mark] of Object.entries(marks)) {
    const now = await stampOf(repoPath)
    if (!now || now.mtime !== mark.mtime || now.size !== mark.size) {
      setViewed(root, repoPath, null)
      dropped = true
    }
  }
  return dropped
}
