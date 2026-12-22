/**
 * The prompt index, sent as what changed rather than whole.
 *
 * It holds every prompt of every conversation, megabytes after a few months,
 * and was copied to every window each time one conversation grew by a reply.
 * A window now says which revision it has and is sent the conversations that
 * changed since. The order is decided here, once, for both ends.
 */
import type { AgentTurn, ConversationRecord, TurnIndex } from './types'

/**
 * Newest first. The tie-break is not decoration: two prompts in the same
 * millisecond would otherwise trade places between two identical scans.
 */
export const byNewestTurn = (a: AgentTurn, b: AgentTurn): number =>
  b.at - a.at || a.session.localeCompare(b.session) || b.n - a.n

export const byNewestConversation = (a: ConversationRecord, b: ConversationRecord): number =>
  (b.lastAt ?? 0) - (a.lastAt ?? 0)

/** `next` laid over `had`: whole when it is whole, else only the conversations it names. */
export function mergeTurnIndex(had: TurnIndex | null, next: TurnIndex): TurnIndex {
  if (!next.only || !had) return next
  if (!next.only.length) return { ...had, rev: next.rev, scannedAt: next.scannedAt }
  const replaced = new Set(next.only)
  const turns = [...had.turns.filter((t) => !replaced.has(t.file)), ...next.turns].sort(byNewestTurn)
  const conversations = [...had.conversations.filter((c) => !replaced.has(c.file)), ...next.conversations].sort(byNewestConversation)
  return { status: turns.length ? 'ok' : 'none', turns, conversations, scannedAt: next.scannedAt, rev: next.rev }
}
