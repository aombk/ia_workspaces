/**
 * A key or password typed into the app rather than into the chat.
 *
 * `iaw secret` asks; you type it into a box; it is written to a file only your
 * account can read, and the agent is told where. So it never passes through the
 * conversation, which is kept on disk and sent with every message. The agent
 * can still read the file: that is what it is for, and the box says so.
 *
 * Files go after a day. A request stays up when the command that made it has
 * stopped waiting, so asking again joins it rather than asking you twice.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { SecretRequest } from '../shared/secretRequest'

const KEEP_MS = 24 * 60 * 60_000
const MAX_VALUE = 64 * 1024

export type SecretAnswer = { path: string } | { declined: true } | { waiting: true }

interface Entry extends SecretRequest {
  answer: SecretAnswer | null
  waiters: Set<() => void>
}

export class SecretBox {
  private readonly entries = new Map<string, Entry>()

  constructor(
    private readonly dir: string,
    private readonly changed: (items: SecretRequest[], added?: SecretRequest) => void
  ) {
    this.sweep()
  }

  /** The ones waiting for you. */
  list(): SecretRequest[] {
    return [...this.entries.values()].filter((e) => !e.answer).map(shown)
  }

  /** Puts the question up, or joins it, and waits up to `ms` for the answer. */
  async ask(paneId: string, name: string, reason: string, ms: number, onAbort?: (fn: () => void) => void): Promise<SecretAnswer> {
    let entry = [...this.entries.values()].find((e) => e.paneId === paneId && e.name === name)
    if (!entry) {
      entry = { id: randomUUID(), paneId, name, reason, at: Date.now(), answer: null, waiters: new Set() }
      this.entries.set(entry.id, entry)
      this.changed(this.list(), shown(entry))
    }
    const mine = entry
    let gone = false
    if (!mine.answer) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          mine.waiters.delete(done)
          resolve()
        }
        const timer = setTimeout(done, ms)
        mine.waiters.add(done)
        onAbort?.(() => {
          gone = true
          done()
        })
      })
    }
    // Nobody is listening any more: the answer is kept for whoever asks next.
    if (!mine.answer || gone) return { waiting: true }
    this.entries.delete(mine.id)
    return mine.answer
  }

  /** What you typed. Returns what went wrong, or null. */
  save(id: string, value: string): string | null {
    const entry = this.entries.get(id)
    if (!entry || entry.answer) return 'That request is no longer waiting.'
    if (!value || value.length > MAX_VALUE) return 'Nothing was typed, or it is too long.'
    try {
      const folder = path.join(this.dir, randomUUID())
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const file = path.join(folder, entry.name)
      writeFileSync(file, value, { mode: 0o600, flag: 'wx' })
      this.answer(entry, { path: file.replace(/\\/g, '/') })
      return null
    } catch (err) {
      return err instanceof Error ? err.message : 'It could not be written.'
    }
  }

  decline(id: string): void {
    const entry = this.entries.get(id)
    if (entry && !entry.answer) this.answer(entry, { declined: true })
  }

  /** The pane is gone, and its questions with it. */
  forget(paneId: string): void {
    for (const e of [...this.entries.values()]) {
      if (e.paneId !== paneId) continue
      this.decline(e.id)
      this.entries.delete(e.id)
    }
  }

  /** Deletes files over a day old. */
  sweep(now = Date.now()): void {
    let names: string[] = []
    try {
      names = readdirSync(this.dir)
    } catch {
      return
    }
    for (const name of names) {
      const folder = path.join(this.dir, name)
      try {
        if (now - statSync(folder).mtimeMs > KEEP_MS) rmSync(folder, { recursive: true, force: true })
      } catch {
        /* next time */
      }
    }
  }

  private answer(entry: Entry, answer: SecretAnswer): void {
    entry.answer = answer
    for (const done of [...entry.waiters]) done()
    this.changed(this.list())
  }
}

function shown(e: Entry): SecretRequest {
  return { id: e.id, paneId: e.paneId, name: e.name, reason: e.reason, at: e.at }
}
