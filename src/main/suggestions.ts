/** The suggested tasks, kept for every window and across restarts. See `shared/suggestedTask.ts`. */
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { addSuggestion, readSuggestions, type SuggestedTask } from '../shared/suggestedTask'

export class Suggestions {
  private items: SuggestedTask[] = []

  constructor(
    private readonly file: string,
    private readonly changed: (items: SuggestedTask[], added?: SuggestedTask) => void
  ) {
    try {
      this.items = readSuggestions(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      /* none yet */
    }
  }

  list(): SuggestedTask[] {
    return this.items
  }

  add(from: { paneId: string; workspaceId: string }, title: string, task: string): string | null {
    const next = addSuggestion(this.items, { id: randomUUID(), ...from, title, task, at: Date.now() })
    if ('error' in next) return next.error
    this.set(next, next[next.length - 1])
    return null
  }

  /** Off the list, and whether it was still on it: so two windows cannot both start it. */
  take(id: string): boolean {
    const left = this.items.filter((s) => s.id !== id)
    if (left.length === this.items.length) return false
    this.set(left)
    return true
  }

  private set(items: SuggestedTask[], added?: SuggestedTask): void {
    this.items = items
    try {
      writeFileSync(this.file, JSON.stringify(items))
    } catch {
      /* kept for this run */
    }
    this.changed(items, added)
  }
}
