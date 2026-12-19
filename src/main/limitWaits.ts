/**
 * Panes whose Claude stopped at the usage limit.
 *
 * Claude Code waits for the reset and carries on by itself, but only while it
 * is left running. So this is about not getting in its way: the pane says what
 * it is waiting for, its shell is not released meanwhile, and the computer is
 * kept awake for it. When the reset has come and gone and nothing happened, you
 * are told, instead of finding out hours later.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { CLAUDE_WAITS_MS, limitResetIn, type LimitWait } from '../shared/limitReset'

/** How long after the reset Claude gets to carry on before you are told it did not. */
const GRACE_MS = 3 * 60_000

export interface LimitDeps {
  /** Marks the pane. False when there is no such pane (yet). */
  mark(paneId: string, limit: LimitWait | null): boolean
  /** Whether the pane is still marked: a turn starting clears it. */
  marked(paneId: string): boolean
  /** The latest reset among the limits that are used up, from Claude's account. */
  fullUntil(): Promise<number | null>
  /** When the pane's conversation last grew, or 0. */
  spokeAt(paneId: string): number
  /** False when Claude Code has been told not to carry on by itself. */
  carriesOn(): boolean
  tell(paneId: string, title: string, body: string): void
  now(): number
}

export class LimitWaits {
  private waits: Record<string, LimitWait> = {}
  /** Those the running app has put on their pane; after a restart, not yet. */
  private readonly shown = new Set<string>()

  constructor(
    private readonly file: string,
    private readonly deps: LimitDeps
  ) {
    try {
      for (const [id, w] of Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, LimitWait>)) {
        if (typeof w?.until === 'number') this.waits[id] = { until: w.until, byItself: w.byItself === true }
      }
    } catch {
      /* none */
    }
  }

  /** Claude said it hit the limit, in these words. */
  async hit(paneId: string, text: string): Promise<void> {
    const until = limitResetIn(text, this.deps.now()) ?? (await this.deps.fullUntil().catch(() => null))
    if (until === null || until <= this.deps.now()) return
    this.waits[paneId] = { until, byItself: this.deps.carriesOn() && until - this.deps.now() < CLAUDE_WAITS_MS }
    this.shown.delete(paneId)
    this.check()
    this.save()
  }

  check(): void {
    const now = this.deps.now()
    let changed = false
    const drop = (id: string): void => {
      delete this.waits[id]
      this.shown.delete(id)
      changed = true
    }
    for (const [id, wait] of Object.entries(this.waits)) {
      if (!this.shown.has(id)) {
        if (this.deps.mark(id, wait)) this.shown.add(id)
        else if (now > wait.until + GRACE_MS) drop(id)
        continue
      }
      // Something was sent there, by you or by Claude itself.
      if (!this.deps.marked(id)) drop(id)
      else if (now > wait.until + GRACE_MS) {
        this.deps.mark(id, null)
        if (this.deps.spokeAt(id) < wait.until) {
          this.deps.tell(id, 'The usage limit has reset', 'Claude has not carried on here. Type "continue" in this pane when you want it to.')
        }
        drop(id)
      }
    }
    if (changed) this.save()
  }

  private save(): void {
    try {
      writeFileSync(this.file, JSON.stringify(this.waits))
    } catch {
      /* kept for this run */
    }
  }
}
