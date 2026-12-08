/**
 * What an agent's hook payload says, as one line fit for a notification.
 *
 * The hooks used to send fixed text — "is waiting for you", "finished
 * responding" — so a toast, the blocked bar and a phone push all said the same
 * thing whatever the agent wanted. The payload on the hook's stdin already
 * carries the real words: the question Claude is asking, the command Codex
 * wants to run, the end of the reply. This picks them out.
 *
 * Field names, per agent and event:
 * - Claude Code `Notification`, Gemini `Notification`: `message`
 * - Claude Code and Codex `Stop`: `last_assistant_message`
 * - Gemini `AfterAgent`: `prompt_response`
 * - Codex `PermissionRequest`: `tool_name` with `tool_input.command`
 *
 * Unknown shapes give null, and the caller keeps its fixed text: a payload we
 * cannot read is not a reason to send a blank notification.
 */

/** Longest text a notification carries. A toast shows two lines of it at best. */
export const HOOK_TEXT_MAX = 200

export function hookText(hook: Record<string, unknown> | null): string | null {
  if (!hook) return null
  for (const field of ['message', 'last_assistant_message', 'prompt_response']) {
    const text = clean(hook[field])
    if (text) return text
  }
  const tool = clean(hook.tool_name)
  if (tool) {
    const input = hook.tool_input
    const detail =
      input && typeof input === 'object'
        ? clean((input as Record<string, unknown>).command) ??
          clean((input as Record<string, unknown>).file_path) ??
          clean((input as Record<string, unknown>).description)
        : null
    return cap(detail ? `${tool}: ${detail}` : tool)
  }
  return null
}

/**
 * One line, no control or direction-changing characters, capped.
 *
 * The text is the agent's, which means it may be the model quoting a file or a
 * web page: a bidi override in it could make a notification read as something
 * other than what it says, and a newline or escape has no business in a toast.
 */
function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? cap(text) : null
}

function cap(text: string): string {
  if (text.length <= HOOK_TEXT_MAX) return text
  // Cut at a code point, not inside a surrogate pair.
  return Array.from(text).slice(0, HOOK_TEXT_MAX - 1).join('').trimEnd() + '…'
}
