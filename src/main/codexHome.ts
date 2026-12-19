/**
 * Where Codex keeps its things, and the one setting of its own we change.
 *
 * Codex starts a single background server and runs every conversation in it.
 * Its hooks then run in that server, with the environment of whichever pane
 * happened to start it first, so `iaw` in a hook would report for the wrong
 * pane, or for one closed yesterday. With `daemon_auto_start` off, each Codex
 * is its own program in its own pane, as Claude Code is.
 *
 * The line carries a comment naming us, which is how it is found again to be
 * taken out. A value you set yourself is never touched.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function codexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
}

const MARK = '# added by ia_workspaces'
const KEY = 'daemon_auto_start'

/** The config with every Codex in its own pane, or the same text when it is already decided there. */
export function withOwnProcess(toml: string): string {
  const eol = toml.includes('\r\n') ? '\r\n' : '\n'
  const lines = toml.split(/\r?\n/)
  if (lines.some((l) => new RegExp(`^\\s*(features\\s*\\.\\s*)?"?${KEY}"?\\s*=`).test(l))) return toml
  const table = lines.findIndex((l) => /^\s*\[\s*features\s*\]\s*(#.*)?$/.test(l))
  if (table >= 0) {
    lines.splice(table + 1, 0, `${KEY} = false ${MARK}`)
    return lines.join(eol)
  }
  // `features = { … }` on one line cannot be added to without rewriting it.
  if (lines.some((l) => /^\s*features\s*=/.test(l))) return toml
  // A dotted key at the top, before any table. It is right whether or not the
  // file has other `features.x` lines, which a `[features]` table is not.
  return [`features.${KEY} = false ${MARK}`, ...lines].join(eol)
}

/** The config without our line. */
export function withoutOwnProcess(toml: string): string {
  const eol = toml.includes('\r\n') ? '\r\n' : '\n'
  return toml
    .split(/\r?\n/)
    .filter((l) => !(l.includes(KEY) && l.includes(MARK)))
    .join(eol)
}

export function setOwnProcess(on: boolean): void {
  const file = path.join(codexHome(), 'config.toml')
  const had = existsSync(file)
  if (!had && !on) return
  const before = had ? readFileSync(file, 'utf8') : ''
  const after = on ? withOwnProcess(before) : withoutOwnProcess(before)
  if (after === before) return
  if (had) copyFileSync(file, file + '.iaw-backup')
  else mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, after, 'utf8')
}
