/**
 * Codex's conversation files, read as if Claude Code had written them.
 *
 * Both agents keep a conversation as one JSON object per line, and say the same
 * things in different words. Everything here that reads a conversation (the
 * prompt list, the token counts, find in the conversation, the turn summary)
 * was written for Claude Code's words, so a Codex line is put into those
 * instead of teaching each reader a second language.
 *
 * The shapes are those of Codex 0.179, checked by running it: `session_meta`
 * and `turn_context` say the folder and the model, `token_usage_record` is one
 * reply's count, and `event_msg` with `item_completed` carries what was said
 * and which files changed. Older versions wrote `user_message`,
 * `agent_message` and `patch_apply_end` for the last three.
 */
import { open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { UsageBucket, UsageReport } from '../shared/types'
import { codexHome } from './codexHome'

export function codexSessionsRoot(): string {
  return path.join(codexHome(), 'sessions')
}

const ROLLOUT = /^rollout-.*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i

/** The conversation a Codex file is, or null for a file that is not one. */
export function codexSessionOf(file: string): string | null {
  return ROLLOUT.exec(path.basename(file))?.[1] ?? null
}

/** Every conversation file, under `sessions/YYYY/MM/DD`, oldest day first. */
export async function codexFiles(root = codexSessionsRoot()): Promise<string[]> {
  let folders = [root]
  for (let depth = 0; depth < 3; depth++) {
    const next: string[] = []
    for (const folder of folders) {
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
      for (const e of entries) if (e.isDirectory() && /^\d+$/.test(e.name)) next.push(path.join(folder, e.name))
    }
    folders = next.sort()
  }
  const out: string[] = []
  for (const folder of folders) {
    for (const name of (await readdir(folder).catch(() => [])).sort()) {
      // Codex packs a file that has rested for a while. It is listed under the
      // name it had, so what was read from it before that is kept.
      const plain = name.replace(/\.zst$/, '')
      if (ROLLOUT.test(plain)) out.push(path.join(folder, plain))
    }
  }
  return [...new Set(out)]
}

/** What earlier lines said that later ones rely on. Kept with the file's offset. */
export interface RolloutState {
  cwd?: string
  model?: string
  branch?: string
  /** A conversation Codex started for itself: what is asked there, nobody typed. */
  child?: boolean
}

/** Lines that could matter, before the cost of parsing one. Tool output is most of a file and is not among them. */
export function rolloutLineMatters(line: string): boolean {
  return /"type":"(?:session_meta|turn_context|token_usage_record|user_message|agent_message|patch_apply_end|custom_tool_call|function_call|local_shell_call|UserMessage|AgentMessage|FileChange)"/.test(line)
}

/** One Codex line as the Claude Code rows that say the same, usually none or one. */
export function asClaudeRows(line: string, state: RolloutState): any[] {
  let raw: any
  try {
    raw = JSON.parse(line)
  } catch {
    return []
  }
  const p = raw?.payload
  if (!p || typeof p !== 'object') return []
  const base = { timestamp: raw.timestamp, cwd: state.cwd, gitBranch: state.branch }

  switch (raw.type) {
    case 'session_meta':
      // A fork can carry its parent's first line along; the file's own is first.
      if (state.cwd !== undefined) return []
      state.cwd = str(p.cwd)
      state.branch = str(p.git?.branch)
      state.child = Boolean(p.parent_thread_id) || (typeof p.source === 'object' && p.source !== null)
      return []
    case 'turn_context':
      state.cwd = str(p.cwd) ?? state.cwd
      state.model = str(p.model) ?? state.model
      return []
    case 'token_usage_record': {
      const u = p.usage
      if (!u || typeof u.output_tokens !== 'number') return []
      const cached = num(u.cached_input_tokens)
      const written = num(u.cache_write_input_tokens)
      return [
        {
          ...base,
          type: 'assistant',
          sessionId: str(p.thread_id),
          message: {
            id: str(p.response_id),
            model: str(p.model) ?? state.model,
            usage: {
              // Codex counts the part read from the cache inside its input.
              input_tokens: Math.max(0, num(u.input_tokens) - cached - written),
              cache_read_input_tokens: cached,
              cache_creation_input_tokens: written,
              output_tokens: u.output_tokens,
            },
          },
        },
      ]
    }
    case 'response_item': {
      if (!['custom_tool_call', 'function_call', 'local_shell_call'].includes(p.type)) return []
      return [{ ...base, type: 'assistant', message: { content: [{ type: 'tool_use', name: str(p.name) ?? 'shell', input: {} }] } }]
    }
    case 'event_msg':
      return fromEvent(p, base, state)
    default:
      return []
  }
}

function fromEvent(p: any, base: object, state: RolloutState): any[] {
  const said = (text: string, images: number): any[] =>
    state.child
      ? []
      : [
          {
            ...base,
            type: 'user',
            sessionId: str(p.thread_id),
            origin: { kind: 'human' },
            message: { role: 'user', content: [{ type: 'text', text }, ...Array.from({ length: images }, () => ({ type: 'image' }))] },
          },
        ]
  const replied = (text: string, id?: string): any[] => [
    { ...base, type: 'assistant', sessionId: str(p.thread_id), message: { id, content: [{ type: 'text', text }] } },
  ]
  const changed = (changes: unknown): any[] =>
    !changes || typeof changes !== 'object'
      ? []
      : Object.entries(changes as Record<string, any>).map(([file, c]) => ({
          ...base,
          type: 'user',
          sessionId: str(p.thread_id),
          toolUseResult: editOf(file, c),
        }))

  if (p.type === 'user_message') return said(str(p.message) ?? '', Array.isArray(p.images) ? p.images.length : 0)
  if (p.type === 'agent_message') return replied(str(p.message) ?? '')
  if (p.type === 'patch_apply_end') return p.success === false ? [] : changed(p.changes)
  if (p.type !== 'item_completed') return []

  const item = p.item
  if (item?.type === 'FileChange') return item.status && item.status !== 'completed' ? [] : changed(item.changes)
  const content: any[] = Array.isArray(item?.content) ? item.content : []
  const text = content.map((c) => str(c?.text)).filter(Boolean).join('\n')
  if (item?.type === 'UserMessage') return said(text, content.filter((c) => /image/i.test(String(c?.type))).length)
  if (item?.type === 'AgentMessage') return replied(text, str(item.id))
  return []
}

/** A change in the words of Claude Code's edit results. */
function editOf(file: string, change: any): object {
  if (change?.type === 'add') return { filePath: file, type: 'create', content: String(change.content ?? '').replace(/\n$/, '') }
  const lines =
    change?.type === 'delete'
      ? String(change.content ?? '').replace(/\n$/, '').split('\n').map((l) => `-${l}`)
      : String(change?.unified_diff ?? '').split('\n').filter((l) => !/^(@@|--- |\+\+\+ )/.test(l))
  return { filePath: str(change?.move_path) ?? file, structuredPatch: [{ lines }] }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}
function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** The end of a file, as whole lines. */
async function tail(file: string, bytes: number): Promise<string[]> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const from = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - from)
    await handle.read(buffer, 0, buffer.length, from)
    const lines = buffer.toString('utf8').split('\n')
    if (from > 0) lines.shift()
    return lines.filter(Boolean)
  } finally {
    await handle.close()
  }
}

const TAIL_BYTES = 256 * 1024

interface Window {
  used_percent?: unknown
  window_minutes?: unknown
  resets_at?: unknown
}

function eventsOf(lines: string[]): any[] {
  const out: any[] = []
  for (const line of lines) {
    try {
      const row = JSON.parse(line)
      if (row?.type === 'event_msg' && row.payload) out.push(row.payload)
    } catch {
      /* half a line */
    }
  }
  return out
}

/**
 * When the usage limit that ended this conversation's last turn resets, and
 * which turn that was. Null when the last turn did not end that way, or
 * something has happened since.
 */
export async function codexLimitAt(file: string, now: number): Promise<{ turn: string; until: number } | null> {
  const events = eventsOf(await tail(file, TAIL_BYTES))
  let last = -1
  for (let i = events.length - 1; i >= 0 && last < 0; i--) {
    if (events[i].type === 'task_started') return null
    if (events[i].type === 'task_complete') last = i
  }
  if (last < 0 || events[last].error?.codex_error_info !== 'usage_limit_exceeded') return null
  for (let i = last; i >= 0; i--) {
    const limits = events[i].type === 'token_count' ? events[i].rate_limits : null
    if (!limits) continue
    const full = [limits.primary, limits.secondary]
      .filter((w: Window | null) => w && num(w.used_percent) >= 100 && num(w.resets_at) * 1000 > now)
      .map((w: Window) => num(w.resets_at) * 1000)
    return full.length ? { turn: String(events[last].turn_id ?? last), until: Math.max(...full) } : null
  }
  return null
}

/** Newest conversations looked in for the limits. One just opened has not been told them yet. */
const LOOK_IN = 6

/**
 * How much of the ChatGPT plan is used, as Codex was last told.
 *
 * Every reply carries it and Codex writes it down, so this asks nobody
 * anything and needs no sign-in. It is as old as the last reply, on this
 * computer. Null when Codex has no conversation here that says.
 */
export async function readCodexUsage(now = Date.now()): Promise<UsageReport | null> {
  const files = await codexFiles()
  // The newest few days, by when they were last written: a conversation goes on
  // in the file of the day it began.
  const dated = await Promise.all(
    files.slice(-200).map(async (file) => ({ file, at: (await stat(file).catch(() => null))?.mtimeMs ?? 0 }))
  )
  dated.sort((a, b) => b.at - a.at)
  for (const { file, at } of dated.slice(0, LOOK_IN)) {
    if (!at) continue
    const events = eventsOf(await tail(file, TAIL_BYTES).catch(() => []))
    for (let i = events.length - 1; i >= 0; i--) {
      const limits = events[i].type === 'token_count' ? events[i].rate_limits : null
      // Some models have an allowance of their own, under another name.
      if (!limits || (limits.limit_id && limits.limit_id !== 'codex')) continue
      const buckets = [bucketOf('primary', limits.primary, now), bucketOf('secondary', limits.secondary, now)].filter(
        (b): b is UsageBucket => b !== null
      )
      if (buckets.length) return { status: 'ok', buckets }
    }
  }
  return null
}

function bucketOf(id: string, w: Window | null | undefined, now: number): UsageBucket | null {
  if (!w || typeof w.used_percent !== 'number') return null
  const minutes = num(w.window_minutes)
  const label = !minutes ? 'limit' : minutes % 1440 === 0 ? `${minutes / 1440} day` : minutes % 60 === 0 ? `${minutes / 60} hour` : `${minutes} min`
  const resets = num(w.resets_at) * 1000
  // That window is over, and nothing has been used since.
  const over = resets > 0 && resets <= now
  return {
    id,
    label,
    percent: over ? 0 : Math.round(w.used_percent * 10) / 10,
    resetsAt: resets && !over ? new Date(resets).toISOString() : null,
    ...(over ? { note: 'has reset' } : {}),
  }
}
