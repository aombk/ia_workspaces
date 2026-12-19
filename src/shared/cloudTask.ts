/**
 * Handing work to Claude Code's cloud sessions, from a workspace's menu.
 *
 * The app types the command into a new terminal tab rather than running it out
 * of sight: whatever the CLI has to say - sign in first, this branch is not on
 * GitHub, here is the link - is said where you can read it and answer.
 */
import type { ShellKind } from './types'

/**
 * What a new pane should run first: a task for the cloud, picking one up, or
 * an agent here with a first message (a suggested task, `suggestedTask.ts`).
 */
export type CloudStart = { kind: 'task'; task: string } | { kind: 'pickup' } | { kind: 'prompt'; task: string; tool?: 'codex' }

/** Longer than anybody types in a box, shorter than cmd's line. */
const MAX_TASK = 6000

/**
 * The line to type for it, quoted for the shell it goes into.
 *
 * The task is somebody's free text going onto a command line, so it is made
 * one line with no control characters, and quoted so that nothing in it is the
 * shell's: no `$(...)`, no `%`-anything, no closing quote. On Windows a double
 * quote inside becomes a single one, because the older PowerShell loses them
 * on the way to a program and cmd has no reliable way to escape one.
 */
export function cloudCommand(start: CloudStart, shell: ShellKind): string | null {
  if (start.kind === 'pickup') return 'claude --teleport'
  // eslint-disable-next-line no-control-regex
  const task = start.task.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, ' ').trim().slice(0, MAX_TASK)
  if (!task) return null
  if (start.kind === 'task') return `claude --cloud ${quoteFor(asWords(task), shell)}`
  if (start.kind === 'prompt' && start.tool === 'codex') return `codex --no-daemon ${quoteFor(asWords(task), shell)}`
  return `claude ${quoteFor(asWords(task), shell)}`
}

/**
 * Text that starts like an option (`--dangerously-…`), a slash command or a
 * shell line would be taken as one, however it is quoted.
 */
function asWords(task: string): string {
  return /^[-/!#]/.test(task) ? `Task: ${task}` : task
}

function quoteFor(text: string, shell: ShellKind): string {
  switch (shell) {
    case 'powershell':
    case 'pwsh':
      // PowerShell takes the curly quotes for the straight one, so all of them
      // are doubled. A backslash at the end would escape the closing quote
      // PowerShell adds for the program.
      return `'${text.replace(/"/g, "'").replace(/\\+$/, '').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`
    case 'cmd':
      return `"${text.replace(/"/g, "'").replace(/\\+$/, '').replace(/%/g, '% ')}"`
    case 'fish':
      return `'${text.replace(/[\\']/g, '\\$&')}'`
    case 'custom':
      // Whose rules it follows is unknown, so nothing that means something in
      // any of them is kept.
      return `"${text.replace(/["`$\\%!]/g, "'")}"`
    default:
      return `'${text.replace(/'/g, `'\\''`)}'`
  }
}

/**
 * What the cloud will not have, for the box that asks for the task: it works
 * from the copy on GitHub, not from this folder.
 */
export function cloudWarning(repo: { root: string; hasRemote: boolean; ahead: number; upstream?: string; branch?: string; files: readonly unknown[] }): string {
  if (!repo.root) return 'This folder is not a git repository, so the cloud has no copy of it to work on. Claude will say so if it cannot start.'
  if (!repo.hasRemote) return 'This project has no copy on GitHub. Claude may upload the repository from this computer instead.'
  const missing: string[] = []
  if (!repo.upstream && repo.branch) missing.push(`the branch "${repo.branch}", which is only on this computer`)
  else if (repo.ahead) missing.push(`${repo.ahead} save${repo.ahead === 1 ? '' : 's'} not sent yet`)
  if (repo.files.length) missing.push(`${repo.files.length} changed file${repo.files.length === 1 ? '' : 's'} not saved yet`)
  return missing.length ? `The cloud works from the copy on GitHub, which does not have ${missing.join(', or ')}. Send them first if the task needs them.` : ''
}
