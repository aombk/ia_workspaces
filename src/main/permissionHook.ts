/**
 * Claude Code's permission questions, answered from the app.
 *
 * Claude runs a `PermissionRequest` hook when it is about to ask you to allow
 * a tool, and draws its own dialog at the same time: whichever answers first
 * wins (checked against Claude Code 2.1.333 — the dialog was on screen a
 * second after the hook started, and answering it did not stop the hook). So
 * the hook asks the app, over `iaw ask`, and prints the decision if you pick
 * one there; the dialog in the terminal keeps working exactly as before.
 *
 * Printing nothing is "no decision": Claude carries on waiting on its dialog.
 * That is what happens on a timeout, outside our panes, and when the question
 * is one we should not answer for you (see `SKIPPED`).
 */
import type { AgentChoice } from '../shared/types'
import { hookText } from './hookText'

/**
 * Tools whose "permission" is really a question with its own answers —
 * AskUserQuestion's options, ExitPlanMode's plan review. Allow and Deny are
 * the wrong buttons for them, so they are left to the terminal.
 */
const SKIPPED = new Set(['AskUserQuestion', 'ExitPlanMode'])

export interface PermissionAsk {
  question: string
  choices: AgentChoice[]
}

/**
 * The question and buttons for a permission hook's payload, or null when this
 * one is not ours to ask.
 *
 * The keys are Claude's own for its dialog — 1 for yes, 2 for "don't ask
 * again", Esc for no — so should the answer ever have to be typed rather than
 * handed back, it still picks the right thing.
 */
export function permissionAsk(hook: Record<string, unknown> | null): PermissionAsk | null {
  const tool = typeof hook?.tool_name === 'string' ? hook.tool_name : ''
  if (!tool || SKIPPED.has(tool)) return null
  const choices: AgentChoice[] = [{ id: 'allow', label: 'Allow', key: '1' }]
  if (suggestions(hook).length) choices.push({ id: 'always', label: 'Allow, don’t ask again', key: '2' })
  choices.push({ id: 'deny', label: 'Deny', key: 'esc' })
  return { question: `Allow ${hookText(hook) ?? tool}?`, choices }
}

/**
 * What the hook prints for the choice picked, or null for none.
 *
 * "Don't ask again" applies the permission updates Claude itself suggested for
 * this request, which is what its own second option does — the docs describe
 * echoing `permission_suggestions` back as `updatedPermissions` for this.
 */
export function permissionDecision(hook: Record<string, unknown> | null, choice: string): string | null {
  let decision: Record<string, unknown>
  if (choice === 'allow') decision = { behavior: 'allow' }
  else if (choice === 'always') decision = { behavior: 'allow', updatedPermissions: suggestions(hook) }
  else if (choice === 'deny') decision = { behavior: 'deny', message: 'Denied from ia_workspaces.' }
  else return null
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } })
}

function suggestions(hook: Record<string, unknown> | null): unknown[] {
  const list = hook?.permission_suggestions
  return Array.isArray(list) ? list.filter((s) => s && typeof s === 'object') : []
}
