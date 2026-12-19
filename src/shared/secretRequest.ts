/** An agent asking for a key or a password. See `main/secretBox.ts`. */
export interface SecretRequest {
  id: string
  paneId: string
  /** What it is, as a variable name: `OPENAI_API_KEY`. Also the file's name. */
  name: string
  reason: string
  at: number
}

/** The request as asked for, cleaned; or what is wrong with it. */
export function readSecretAsk(name: unknown, reason: unknown): { name: string; reason: string } | { error: string } {
  const n = typeof name === 'string' ? name.trim() : ''
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(n)) return { error: 'secret needs --name, letters, digits and _ only, like OPENAI_API_KEY' }
  const r = typeof reason === 'string' ? reason : ''
  // The agent's words, which may be a web page's: no control or
  // direction-changing characters in a box that asks for a password.
  const clean = r
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
  if (!clean) return { error: 'secret needs --reason: what it is for, in a few words' }
  return { name: n, reason: clean }
}
