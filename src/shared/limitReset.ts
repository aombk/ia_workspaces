/** An agent stopped at its usage limit: what is known about when that ends. */
export interface LimitWait {
  /** When the limit resets, epoch milliseconds. */
  until: number
  /** It will carry on then without you, as long as it is left running. */
  byItself: boolean
  /** Absent means Claude Code. Codex does not carry on by itself; the app tells it to. */
  tool?: 'codex'
}

/** Claude Code does not wait for a reset further off than this. */
export const CLAUDE_WAITS_MS = 24 * 60 * 60_000

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/**
 * When Claude's own message says the limit resets: "resets 2am (Europe/Athens)",
 * "resets 4:30pm", "resets Dec 3 at 2am". Read as this computer's time, which is
 * what Claude writes it in. Null when it says no time.
 */
export function limitResetIn(text: string, now: number): number | null {
  const m = /\bresets?\s+(?:at\s+|on\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+at|,)?\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)?\b/i.exec(text)
  if (!m) return null
  const [, month, day, hour, minute, half] = m
  if (!minute && !half) return null
  let h = Number(hour)
  if (half) h = (h % 12) + (half.toLowerCase() === 'pm' ? 12 : 0)
  if (h > 23 || Number(minute ?? 0) > 59) return null
  const at = new Date(now)
  at.setHours(h, Number(minute ?? 0), 0, 0)
  if (month) {
    const index = MONTHS.indexOf(month.toLowerCase())
    if (index < 0) return null
    at.setMonth(index, Number(day))
    if (at.getTime() < now - 24 * 60 * 60_000) at.setFullYear(at.getFullYear() + 1)
  } else if (at.getTime() <= now) at.setDate(at.getDate() + 1)
  return at.getTime()
}
