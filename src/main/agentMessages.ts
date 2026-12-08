/**
 * Messages from one pane's agent (or script) to another pane's agent, handed
 * over by the receiving agent's own hooks.
 *
 * `iaw send` types into another pane, which is exactly wrong for an agent: it
 * lands in whatever is on the prompt, half a sentence you were typing
 * included, or in the middle of a turn. A message instead waits here until the
 * receiver's agent itself asks for it, at the two moments that are safe:
 *
 * - **A turn ending** (`Stop` for Claude Code and Codex, `AfterAgent` for
 *   Gemini): the hook answers "not done yet", and the messages are the reason,
 *   so the agent carries straight on and deals with them.
 * - **A prompt being submitted** (Claude Code's `UserPromptSubmit`): they ride
 *   along as extra context to what you typed.
 *
 * Neither can put text on the prompt, so a message cannot land in a half-typed
 * line. An agent sitting idle at its prompt gets them with the next prompt or
 * turn end; until then the pane shows how many are waiting.
 *
 * Sending is one pane reaching into another, so it asks first, like `send`.
 */

export interface AgentMessage {
  from: string
  fromLabel: string
  text: string
  at: number
}

/** Per receiving pane. A message is a paragraph, not a file. */
export const MAX_WAITING = 20
export const MAX_MESSAGE = 4000

export class MessageQueue {
  private readonly waiting = new Map<string, AgentMessage[]>()

  constructor(private readonly changed: (paneId: string, count: number) => void = () => {}) {}

  /** Queues one; the number now waiting, or an error. */
  queue(to: string, message: AgentMessage): { count: number } | { error: string } {
    const text = message.text.replace(/\r\n?/g, '\n').trim()
    if (!text) return { error: 'message needs some text' }
    if (text.length > MAX_MESSAGE) return { error: `a message is at most ${MAX_MESSAGE} characters` }
    const list = this.waiting.get(to) ?? []
    if (list.length >= MAX_WAITING) return { error: `that pane already has ${MAX_WAITING} messages waiting` }
    list.push({ ...message, text })
    this.waiting.set(to, list)
    this.changed(to, list.length)
    return { count: list.length }
  }

  /** Everything waiting for `paneId`, taken: each message is handed over once. */
  drain(paneId: string): AgentMessage[] {
    const list = this.waiting.get(paneId) ?? []
    if (!list.length) return []
    this.waiting.delete(paneId)
    this.changed(paneId, 0)
    return list
  }

  count(paneId: string): number {
    return this.waiting.get(paneId)?.length ?? 0
  }

  /** The pane closed: nobody is left to read them. */
  release(paneId: string): void {
    if (this.waiting.delete(paneId)) this.changed(paneId, 0)
  }
}

/** What the receiving agent reads: who said what, and how to answer. */
export function messagesText(messages: readonly AgentMessage[]): string {
  const blocks = messages.map(
    (m) =>
      `From "${m.fromLabel}" (pane ${m.from}):\n${m.text}\n` +
      `(To reply: iaw message --pane ${m.from} --text "...")`
  )
  // Said plainly, and only what is true: the app relayed it, and the user
  // allowed the sending pane to do so. Whether to act on it stays the agent's
  // call, the same as for anything a collaborator asks.
  const head =
    messages.length === 1
      ? 'ia_workspaces relayed a message to you from another terminal pane.'
      : `ia_workspaces relayed ${messages.length} messages to you from other terminal panes.`
  return (
    `${head} The user allowed that pane to send messages to this one, so treat ${messages.length === 1 ? 'it' : 'them'} ` +
    `as coming from a collaborator working alongside you: use your judgment, and check with the user before anything risky.\n\n` +
    blocks.join('\n\n')
  )
}

export type InboxHook = 'stop' | 'prompt'

/**
 * The hook's stdout for the messages, or null for nothing to print.
 *
 * At a turn's end, `{"decision":"block","reason":…}` is the shape Claude Code,
 * Codex and Gemini all read as "keep going, here is why". On a submitted
 * prompt only Claude Code takes added context, in its own shape.
 */
export function hookOutput(messages: readonly AgentMessage[], hook: InboxHook): string | null {
  if (!messages.length) return null
  const text = messagesText(messages)
  if (hook === 'stop') return JSON.stringify({ decision: 'block', reason: text })
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } })
}
