/**
 * A copy of a project's files from before each prompt, so what one prompt did
 * can be looked at and put back, whatever did it: Claude's own `/rewind` does
 * not cover files that only a command changed.
 *
 * The copies are git trees, in a store of the app's own beside its other data,
 * one per project. Nothing is written to the project or to its `.git`: no
 * hidden refs to turn up in a history view, and deleting the store's folder
 * removes every trace. What the project's git already holds is borrowed from it
 * (`alternates`), so only what differs costs space, and the store's own index
 * remembers what it has seen, so a copy where nothing changed is a directory
 * walk.
 *
 * Files are kept byte for byte: the project's line-ending, LFS and filter rules
 * are switched off here, since a copy that comes back different is not one.
 *
 * Not covered: files git ignores, other repositories inside the project, files
 * over `MAX_FILE`, and a folder that is not a git project.
 */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { gitArgs, gitEnv } from './gitEnv'
import type { TurnCopy, TurnDetail, TurnFile, UndoResult } from '../shared/turnFiles'

/** A file bigger than this is left out: every version of it would be another copy. */
export const MAX_FILE = 20 * 1024 * 1024
const KEEP_MS = 7 * 24 * 60 * 60_000
const KEEP_MAX = 400
/** How long a prompt waits for its copy. Past this the agent starts and the prompt has none. */
const WAIT_MS = 4000
const PROMPT_LENGTH = 300
const MAX_PATCH = 400_000

/** Files in the project that the copy does not hold: path to size and time. */
type Skipped = Record<string, string>

interface Snap {
  tree: string
  skipped: Skipped
  head: string
}

interface Turn extends TurnCopy {
  before: Snap
  after: Snap | null
  /** Another agent was at work in the same project at some point during it. */
  shared?: boolean
}

interface Run {
  ok: boolean
  out: string
}

export class TurnFiles {
  private turns: Turn[] = []
  private readonly file: string
  /** The prompt each pane is on. */
  private readonly current = new Map<string, string>()
  /** One thing at a time per project: the store has one index. */
  private readonly lanes = new Map<string, Promise<unknown>>()
  private readonly roots = new Map<string, string>()

  constructor(
    private readonly dir: string,
    private readonly changed: (paneId: string) => void = () => undefined,
    private readonly waitMs = WAIT_MS
  ) {
    this.file = path.join(dir, 'turns.json')
    try {
      const read = JSON.parse(readFileSync(this.file, 'utf8'))
      if (Array.isArray(read)) this.turns = read.filter((t) => t?.id && t.root && t.before?.tree)
    } catch {
      /* none yet */
    }
  }

  /** Reads a project ahead of its first prompt, which would otherwise wait for it. */
  async warm(cwd: string): Promise<void> {
    const root = await this.rootOf(cwd)
    if (root && !existsSync(path.join(this.store(root), 'index'))) await this.lane(root, () => this.snap(root)).catch(() => undefined)
  }

  /** A prompt was sent. Resolves once its copy is made, or has taken too long. */
  async begin(paneId: string, cwd: string, prompt: string): Promise<void> {
    const last = this.currentOf(paneId)
    this.current.delete(paneId)
    const root = await this.rootOf(cwd)
    if (!root) return
    let late = false
    const work = this.lane(root, async () => {
      const before = await this.snap(root)
      // The one before never said it ended (Esc, Ctrl+C): it ended by now.
      if (last && !last.after && last.root === root && before) await this.close(last, before)
      // Too late to be a copy of before. It has still filled the store, so the
      // next prompt's is quick.
      if (late || !before) return
      const turn: Turn = {
        id: randomUUID(),
        paneId,
        root,
        prompt: prompt.replace(/\s+/g, ' ').trim().slice(0, PROMPT_LENGTH),
        at: Date.now(),
        endedAt: null,
        files: null,
        before,
        after: null,
      }
      for (const other of this.openIn(root)) {
        other.shared = true
        turn.shared = true
      }
      this.turns.push(turn)
      this.current.set(paneId, turn.id)
      this.save()
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      work.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          late = true
          resolve()
        }, this.waitMs)
      }),
    ])
    clearTimeout(timer)
  }

  /** The agent stopped. Comes again for the same prompt when it carried on by itself. */
  async end(paneId: string): Promise<void> {
    const turn = this.currentOf(paneId)
    if (!turn) return
    await this.lane(turn.root, async () => {
      const after = await this.snap(turn.root)
      if (after) await this.close(turn, after)
    }).catch(() => undefined)
  }

  private async close(turn: Turn, after: Snap): Promise<void> {
    turn.after = after
    turn.endedAt = Date.now()
    turn.files = (await this.compare(turn.root, turn.before, after)).size
    this.save()
    this.changed(turn.paneId)
  }

  /** The prompts of one pane, newest first. */
  list(paneId: string): TurnCopy[] {
    return this.turns
      .filter((t) => t.paneId === paneId)
      .reverse()
      .map((t) => ({
        id: t.id,
        paneId: t.paneId,
        root: t.root,
        prompt: t.prompt,
        at: t.at,
        endedAt: t.endedAt,
        files: t.files,
        undo: t.undo,
        undone: t.undone,
      }))
  }

  async detail(id: string): Promise<TurnDetail | null> {
    const turn = this.turns.find((t) => t.id === id)
    if (!turn) return null
    return this.lane(turn.root, async () => (await this.look(turn))?.detail ?? null)
  }

  /** What the prompt did to one file, as a patch. */
  async diff(id: string, file: string): Promise<string> {
    const turn = this.turns.find((t) => t.id === id)
    if (!turn) return ''
    return this.lane(turn.root, async () => {
      const after = turn.after ?? (await this.snap(turn.root))
      if (!after) return ''
      const args = ['--literal-pathspecs', 'diff-tree', '-r', '-p', '--no-renames', '--no-ext-diff', '--no-textconv']
      const { out } = await this.git(turn.root, [...args, turn.before.tree, after.tree, '--', file])
      return out.length > MAX_PATCH ? out.slice(0, MAX_PATCH) + '\n(cut here: the rest is too long to show)' : out
    })
  }

  /** Puts `files` back to how they were before the prompt. The undo is listed, and can be undone. */
  async undo(id: string, files: readonly string[]): Promise<UndoResult> {
    const turn = this.turns.find((t) => t.id === id)
    if (!turn) return { ok: false, error: 'That copy is no longer kept.' }
    return this.lane(turn.root, async (): Promise<UndoResult> => {
      const seen = await this.look(turn)
      if (!seen) return { ok: false, error: 'The project’s files could not be read.' }
      // Only what the comparison itself found: nothing the window says can name
      // any other path.
      const asked = new Set(files)
      const chosen = seen.detail.files.filter((f) => asked.has(f.path) && !f.kept)
      if (!chosen.length) return { ok: false, error: 'None of those files can be put back.' }

      const back = chosen.filter((f) => f.change !== 'added').map((f) => f.path)
      // Deletions first, so a file whose name only changed its capitals is not
      // put back and then deleted by its other name.
      for (const f of chosen) {
        if (f.change !== 'added') continue
        const full = path.join(turn.root, f.path)
        await rm(full, { force: true }).catch(() => undefined)
        await this.dropEmpty(turn.root, path.dirname(full))
      }
      if (back.length) {
        const index = path.join(this.store(turn.root), 'index.undo')
        const env = { GIT_INDEX_FILE: index }
        await this.git(turn.root, ['read-tree', turn.before.tree], { env })
        await this.git(turn.root, ['checkout-index', '-f', '-z', '--stdin'], { env, input: back.join('\0') + '\0' })
        rmSync(index, { force: true })
      }

      const now = await this.snap(turn.root)
      if (!now) return { ok: false, error: 'The files were put back, but could not be checked.' }
      const still = await this.compare(turn.root, turn.before, now)
      const failed = chosen.filter((f) => still.has(f.path)).map((f) => f.path)
      const undo: Turn = {
        id: randomUUID(),
        paneId: turn.paneId,
        root: turn.root,
        prompt: (turn.undo ? 'Put back again: ' : 'Undid: ') + turn.prompt.replace(/^(Undid|Put back again): /, ''),
        at: Date.now(),
        endedAt: Date.now(),
        files: (await this.compare(turn.root, seen.now, now)).size,
        undo: true,
        before: seen.now,
        after: now,
      }
      this.turns.push(undo)
      if (!failed.length) turn.undone = true
      this.save()
      this.changed(turn.paneId)
      return { ok: true, put: chosen.length - failed.length, failed, undoId: undo.id }
    })
  }

  /**
   * Before a project's git history is cleaned out, or removed.
   *
   * The store does not hold what the project's own git already has; it borrows
   * it. Cleaning drops whatever no commit refers to any more — a file added and
   * then changed again, a commit since amended — and a copy that needed it
   * could never be put back. So those are copied over first. What is in the
   * newest commit stays in the project and need not be, unless `all`: its git
   * is about to go entirely.
   */
  async keepOwn(dir: string, all: boolean): Promise<void> {
    const objects = path.join(path.resolve(dir), '.git', 'objects')
    const same = (a: string, b: string): boolean =>
      process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
    for (const root of new Set(this.turns.map((t) => t.root))) {
      await this.lane(root, async () => {
        const store = this.store(root)
        // By what it borrows from, not by folder: a worktree borrows from the
        // project it was made from.
        const from = readFileSync(path.join(store, 'objects', 'info', 'alternates'), 'utf8').trim()
        if (!same(path.resolve(from), objects)) return
        const trees = [...new Set(this.turns.filter((t) => t.root === root).flatMap((t) => [t.before.tree, t.after?.tree]))].filter((t): t is string => !!t)
        const head = all ? '' : (await run(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'])).out.trim()
        const pack = (wanted: string[]): Promise<Run> =>
          this.git(root, ['pack-objects', '--quiet', '--revs', path.join(store, 'objects', 'pack', 'pack').replace(/\\/g, '/')], {
            input: [...wanted, ...(head ? [`^${head}`] : [])].join('\n') + '\n',
            timeout: 300_000,
          })
        // One that is already broken stops them all; then each on its own.
        if (trees.length && !(await pack(trees)).ok) for (const tree of trees) await pack([tree])
      }).catch(() => undefined)
    }
  }

  /** Throws away copies over a week old, and the space they took. */
  async tidy(now = Date.now()): Promise<void> {
    const keep = this.turns.filter((t) => now - t.at < KEEP_MS).slice(-KEEP_MAX)
    const gone = this.turns.filter((t) => !keep.includes(t))
    if (!gone.length) return
    this.turns = keep
    this.save()
    for (const root of new Set(gone.map((t) => t.root))) {
      await this.lane(root, async () => {
        const left = this.turns.filter((t) => t.root === root)
        if (!left.length) return rmSync(this.store(root), { recursive: true, force: true })
        const used = new Set(left.flatMap((t) => [t.before.tree, t.after?.tree]))
        const trees = new Set(gone.filter((t) => t.root === root).flatMap((t) => [t.before.tree, t.after?.tree]))
        for (const tree of trees) {
          if (tree && !used.has(tree)) await this.git(root, ['update-ref', '-d', `refs/copies/${tree}`])
        }
        await this.git(root, ['gc', '--quiet', '--prune=now'], { timeout: 300_000 })
      }).catch(() => undefined)
    }
  }

  // ------------------------------------------------------------------ inside

  private currentOf(paneId: string): Turn | undefined {
    const id = this.current.get(paneId)
    return id ? this.turns.find((t) => t.id === id) : undefined
  }

  /** The prompts still being worked on in a project. */
  private openIn(root: string): Turn[] {
    return [...this.current.values()]
      .map((id) => this.turns.find((t) => t.id === id))
      .filter((t): t is Turn => !!t && t.root === root && t.endedAt === null)
  }

  private lane<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.lanes.get(root) ?? Promise.resolve()).then(fn)
    this.lanes.set(
      root,
      next.catch(() => undefined)
    )
    return next
  }

  private save(): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.turns))
    } catch {
      /* kept for this run */
    }
  }

  private async rootOf(cwd: string): Promise<string | null> {
    // A project over a network or inside WSL would take seconds each time.
    if (!cwd || !path.isAbsolute(cwd) || /^[\\/]{2}/.test(cwd)) return null
    const known = this.roots.get(cwd)
    if (known && existsSync(known)) return known
    const res = await run(cwd, ['rev-parse', '--show-toplevel'])
    const root = res.ok && res.out.trim() ? path.resolve(res.out.trim()) : null
    // Not remembered when there is none: the next thing done there may be `git init`.
    if (root) this.roots.set(cwd, root)
    return root
  }

  private store(root: string): string {
    const key = process.platform === 'win32' ? root.toLowerCase() : root
    return path.join(this.dir, createHash('sha256').update(key).digest('hex').slice(0, 16))
  }

  private git(root: string, args: string[], opts: RunOptions = {}): Promise<Run> {
    return run(root, args, { ...opts, env: { GIT_DIR: this.store(root), GIT_WORK_TREE: root, ...opts.env } })
  }

  /** Makes the project's store on first use. Answers where the project keeps its own git data. */
  private async prepare(root: string): Promise<string | null> {
    const store = this.store(root)
    const common = await run(root, ['rev-parse', '--git-common-dir'])
    // Its git was removed since. The copies made before that can still be used.
    if (!common.ok) return existsSync(path.join(store, 'ready')) && !existsSync(path.join(root, '.git')) ? store : null
    const gitDir = path.resolve(root, common.out.trim())
    if (!existsSync(path.join(store, 'ready'))) {
      mkdirSync(store, { recursive: true })
      const made = await run(this.dir, ['init', '--quiet', '--bare', store])
      if (!made.ok) return null
      const settings = { 'core.bare': 'false', 'core.autocrlf': 'false', 'core.safecrlf': 'false', 'core.longpaths': 'true', 'gc.auto': '0' }
      for (const [key, value] of Object.entries(settings)) await this.git(root, ['config', key, value])
      mkdirSync(path.join(store, 'info'), { recursive: true })
      // The one attributes file that beats the project's own.
      writeFileSync(path.join(store, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n')
      mkdirSync(path.join(store, 'objects', 'info'), { recursive: true })
      writeFileSync(path.join(store, 'objects', 'info', 'alternates'), path.join(gitDir, 'objects').replace(/\\/g, '/') + '\n')
      writeFileSync(path.join(store, 'ready'), root)
    }
    // Left by an app that was killed half way.
    const lock = path.join(store, 'index.lock')
    try {
      if (Date.now() - statSync(lock).mtimeMs > 60_000) rmSync(lock, { force: true })
    } catch {
      /* no lock */
    }
    return gitDir
  }

  /** The project's files as they are now. Called inside the project's lane. */
  private async snap(root: string): Promise<Snap | null> {
    const gitDir = await this.prepare(root)
    if (!gitDir) return null
    const exclude = path.join(gitDir, 'info', 'exclude')
    const rules = ['--exclude-standard', ...(existsSync(exclude) ? [`--exclude-from=${exclude}`] : [])]
    const first = !existsSync(path.join(this.store(root), 'index'))
    const none: Run = { ok: true, out: '' }
    // `diff-files` rather than `ls-files -m`, which answers the same and is ten
    // times slower on a project of 40,000 files.
    const [touched, others, forced, head] = await Promise.all([
      first ? none : this.git(root, ['diff-files', '--name-only', '-z']),
      this.git(root, ['ls-files', '-z', '-o', ...rules]),
      // Tracked by the project although its rules ignore them. Once in the
      // store's index they are followed like any other.
      first ? run(root, ['ls-files', '-z', '-c', '-i', '--exclude-standard']) : none,
      run(root, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    ])
    if (!touched.ok || !others.ok) return null

    const skipped: Skipped = {}
    const take: string[] = []
    const drop: string[] = []
    // A name ending in a slash is another repository inside this one.
    const paths = [...new Set([touched, others, forced].flatMap((r) => zero(r.out)))].filter((p) => !p.endsWith('/'))
    await each(paths, async (p) => {
      const info = await stat(path.join(root, p)).catch(() => null)
      if (info?.isFile() && info.size > MAX_FILE) {
        skipped[p] = `${info.size}:${Math.round(info.mtimeMs)}`
        drop.push(p)
      } else take.push(p)
    })
    // In order, so a name comes before what is inside it. Where a file became a
    // folder, git refuses the old name once something in the folder is there.
    const add = (list: string[]): Promise<Run> =>
      this.git(root, ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input: list.sort().join('\0') + '\0' })
    if (take.length && !(await add(take)).ok) {
      // One file that cannot be read stops git at once. Find those, leave them out.
      const readable: string[] = []
      await each(take, async (p) => {
        try {
          await (await open(path.join(root, p), 'r')).close()
          readable.push(p)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code === 'ENOENT' || code === 'EISDIR') readable.push(p)
          else {
            skipped[p] = 'unreadable'
            drop.push(p)
          }
        }
      })
      if (readable.length && !(await add(readable)).ok) return null
    }
    if (drop.length) await this.git(root, ['update-index', '--force-remove', '-z', '--stdin'], { input: drop.join('\0') + '\0' })

    const tree = (await this.git(root, ['write-tree'])).out.trim()
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return null
    // Named, so clearing out the old ones does not take this one with them.
    await this.git(root, ['update-ref', `refs/copies/${tree}`, tree])
    return { tree, skipped, head: head.ok ? head.out.trim() : '' }
  }

  /** The files that differ between two copies. */
  private async compare(root: string, from: Snap, to: Snap): Promise<Map<string, TurnFile>> {
    const out = new Map<string, TurnFile>()
    if (from.tree === to.tree) return out
    const args = ['diff-tree', '-r', '-z', '--no-renames', '--no-ext-diff', '--no-textconv']
    const [names, lines] = await Promise.all([
      this.git(root, [...args, '--name-status', from.tree, to.tree]),
      this.git(root, [...args, '--numstat', from.tree, to.tree]),
    ])
    // Not "nothing changed": a copy that git can no longer read.
    if (!names.ok) throw new Error('the copy could not be read')
    const status = zero(names.out)
    for (let i = 0; i + 1 < status.length; i += 2) {
      const change = status[i] === 'A' ? 'added' : status[i] === 'D' ? 'deleted' : 'changed'
      out.set(status[i + 1], { path: status[i + 1], change, added: null, removed: null })
    }
    for (const row of zero(lines.out)) {
      const m = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(row)
      const file = m && out.get(m[3])
      if (!m || !file) continue
      file.added = Number(m[1])
      file.removed = Number(m[2])
    }
    return out
  }

  /** What a prompt changed, against what is there now. */
  private async look(turn: Turn): Promise<{ detail: TurnDetail; now: Snap } | null> {
    const now = await this.snap(turn.root)
    if (!now) return null
    const after = turn.after ?? now
    const [did, since] = await Promise.all([this.compare(turn.root, turn.before, after), this.compare(turn.root, after, now)])
    const noCopy = 'too big, or could not be read, so there is no copy of it'
    const rulesChanged = [...did.keys()].some((p) => path.posix.basename(p) === '.gitignore')
    const lost = await this.lost(turn, [...did.values()].filter((f) => f.change !== 'added').map((f) => f.path))
    const files: TurnFile[] = []
    for (const file of did.values()) {
      if (since.has(file.path)) file.since = true
      if (turn.before.skipped[file.path] || after.skipped[file.path] || now.skipped[file.path]) {
        file.kept = noCopy
      } else if (lost.has(file.path)) {
        file.kept = 'the project’s git history was cleaned since, and the earlier version went with it'
      } else if (file.change === 'added' && rulesChanged) {
        // What git ignores changed too, so "new" may only mean "no longer
        // ignored", and deleting it would lose a file of yours.
        const info = await stat(path.join(turn.root, file.path)).catch(() => null)
        if (info && info.birthtimeMs < turn.at) file.kept = 'it was there before; git only stopped ignoring it'
      }
      files.push(file)
    }
    for (const p of new Set([...Object.keys(turn.before.skipped), ...Object.keys(after.skipped)])) {
      if (did.has(p) || turn.before.skipped[p] === after.skipped[p]) continue
      files.push({ path: p, change: 'changed', added: null, removed: null, kept: noCopy })
    }
    files.sort((a, b) => a.path.localeCompare(b.path))

    const notes: string[] = []
    if (turn.shared) notes.push('Another agent was working in this project at the same time, so its changes may be in here too.')
    if (!turn.after) notes.push('It has not said it finished, so this is everything that changed from its start until now.')
    if (turn.before.head !== after.head && !turn.undo) {
      notes.push('A save (commit), a switch of branch or a pull happened during it. Only the files are put back; the saves stay.')
    }
    return { detail: { files, notes }, now }
  }

  /** Which of `paths` can no longer be read from the copy made before the prompt. */
  private async lost(turn: Turn, paths: string[]): Promise<Set<string>> {
    if (!paths.length) return new Set()
    // Names first, then whether each one's contents are there.
    const { out } = await this.git(turn.root, ['--literal-pathspecs', 'ls-tree', '-r', '-z', turn.before.tree])
    const wanted = new Set(paths)
    const ids = new Map<string, string>()
    for (const row of zero(out)) {
      const m = /^\d+ \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(row)
      if (m && wanted.has(m[2])) ids.set(m[2], m[1])
    }
    const known = paths.filter((p) => ids.has(p))
    const asked = await this.git(turn.root, ['cat-file', '--batch-check'], { input: known.map((p) => ids.get(p)).join('\n') + '\n' })
    const answers = asked.out.split('\n')
    return new Set(paths.filter((p) => !ids.has(p) || !asked.ok || / missing$/.test(answers[known.indexOf(p)] ?? ' missing')))
  }

  /** Removes the folders a deleted file leaves empty, as git does. */
  private async dropEmpty(root: string, from: string): Promise<void> {
    for (let dir = from; dir.length > root.length && dir.startsWith(root); dir = path.dirname(dir)) {
      try {
        await rmdir(dir)
      } catch {
        return
      }
    }
  }
}

const zero = (text: string): string[] => text.split('\0').filter(Boolean)

async function each<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(32, items.length) }, async () => {
      while (next < items.length) await fn(items[next++])
    })
  )
}

interface RunOptions {
  env?: Record<string, string>
  input?: string
  timeout?: number
}

function run(cwd: string, args: string[], opts: RunOptions = {}): Promise<Run> {
  return new Promise((resolve) => {
    const env = gitEnv({ GIT_PAGER: 'cat', LC_ALL: 'C' })
    // The app may itself have been started from inside a git hook.
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key]
    const child = execFile(
      'git',
      gitArgs(args),
      { cwd, windowsHide: true, timeout: opts.timeout ?? 120_000, maxBuffer: 128 * 1024 * 1024, env: { ...env, ...opts.env } },
      (error, stdout) => resolve({ ok: !error, out: stdout ?? '' })
    )
    // It may be done before it has read this. How it went is its exit code; an
    // unheard 'error' here would take the whole app down.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(opts.input ?? '')
  })
}
