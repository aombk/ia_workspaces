/**
 * The name another Claude Code session uses to message a running one.
 *
 * Claude Code sessions on one machine can talk to each other: each running
 * session registers itself in `~/.claude/sessions/<pid>.json` with its
 * conversation id and a short name (`ia-workspaces-d8`, or whatever `/rename`
 * made it), and a session told "message ia-workspaces-d8" finds it by that
 * name. A pane only knows the conversation id, from the hooks; this turns it
 * into the name, so "Copy Claude session name" copies something a session can
 * use.
 *
 * Read when asked, not watched: the name can change under a running session,
 * and the question is only ever asked when somebody is about to paste it.
 */
import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export interface ClaudePeer {
  /** What another session addresses it by. */
  name: string
  /** The conversation it was found by. */
  sessionId: string
}

interface Registration {
  pid?: unknown
  sessionId?: unknown
  name?: unknown
  updatedAt?: unknown
}

function sessionsDir(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR
  return path.join(configured || path.join(os.homedir(), '.claude'), 'sessions')
}

/** A registration left behind by a session that crashed names nobody. */
function alive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: it exists, it is just not ours to signal.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * For each conversation id asked about, the running session holding it.
 * Ids with no running session are left out.
 */
export async function claudePeers(sessionIds: readonly string[]): Promise<Record<string, ClaudePeer>> {
  const wanted = new Set(sessionIds.filter((id) => typeof id === 'string' && id))
  const found: Record<string, ClaudePeer & { at: number }> = {}
  if (!wanted.size) return {}

  const dir = sessionsDir()
  let files: string[]
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.json'))
  } catch {
    return {}
  }

  await Promise.all(
    files.map(async (file) => {
      let reg: Registration
      try {
        reg = JSON.parse(await readFile(path.join(dir, file), 'utf8')) as Registration
      } catch {
        return
      }
      const id = reg.sessionId
      if (typeof id !== 'string' || !wanted.has(id)) return
      if (typeof reg.name !== 'string' || !reg.name) return
      if (!alive(reg.pid)) return
      const at = typeof reg.updatedAt === 'number' ? reg.updatedAt : 0
      // Two live entries for one conversation — resumed in a second terminal —
      // the one heard from most recently is the one likely to answer.
      if (found[id] && found[id].at >= at) return
      found[id] = { name: reg.name, sessionId: id, at }
    })
  )

  const out: Record<string, ClaudePeer> = {}
  for (const [id, { name, sessionId }] of Object.entries(found)) out[id] = { name, sessionId }
  return out
}
