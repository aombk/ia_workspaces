/**
 * Serves an HTML file's folder to the browser pane.
 *
 * The pane refuses `file:` and keeps refusing it: a web page must not be able
 * to reach the disk. A page of yours needs its own scripts, styles and data
 * though, so its folder gets an address on this computer.
 *
 * ## What can be reached, and by whom
 *
 * - Listens on 127.0.0.1 only, so nothing outside this computer reaches it.
 * - Each folder has a host name with a random part, and a request for any other
 *   host is refused. That is what keeps other programs, and sites that point a
 *   name of theirs at 127.0.0.1, from asking.
 * - A page tells the sites it loads things from where it is (`Referer`), so the
 *   name is not relied on alone: a request another site makes is refused by
 *   `Sec-Fetch-Site`, which a page cannot set.
 * - Only files in the folder and below, after links are followed. Nothing whose
 *   name, or a folder on the way, starts with a dot (`.env`, `.ssh`, `.git`).
 * - For a page lying in the home folder, or in one above it or above the app's
 *   data, only the files right beside it: "everything below" would be
 *   everything you have.
 * - Read only, and no listings of folders.
 *
 * ## Addresses that outlive a run
 *
 * A browser pane saves its address and comes back to it. The folders' names are
 * kept in `pages.json`, and last time's port is tried first. When it is taken,
 * `redirectOldPorts` sends the saved address to the new one, and starts the
 * server when it has not been needed yet this run.
 */
import http from 'node:http'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { createReadStream, readFileSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { Session } from 'electron'
import { PAGE_HOST_SUFFIX, isPagePath } from '../shared/pages'
import { parseRange } from '../shared/media'
import { writeDurable } from './durableWrite'

/** Folders remembered; the ones longest unused go first. */
const MAX_FOLDERS = 500
/** Text up to this size is read whole, to say what encoding it is in. */
const MAX_TEXT = 16 * 1024 * 1024

const TEXT: Record<string, string> = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
  json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json', xml: 'text/xml', svg: 'image/svg+xml',
  txt: 'text/plain', md: 'text/plain', csv: 'text/csv', tsv: 'text/tab-separated-values', vtt: 'text/vtt',
  glsl: 'text/plain', vert: 'text/plain', frag: 'text/plain', wgsl: 'text/plain', obj: 'text/plain', gltf: 'model/gltf+json',
}
const BINARY: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm', pdf: 'application/pdf', glb: 'model/gltf-binary',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime',
}

interface Folder {
  /** The host name in front of `.page.localhost`. */
  name: string
  dir: string
  /** Last opened, ms since the epoch. */
  at: number
}

/** `a` is `b` or a folder above it. */
function holds(a: string, b: string): boolean {
  const rel = path.relative(a, b)
  return rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..')
}

export class PageServer {
  private folders: Folder[] = []
  private port = 0
  private listening: Promise<number> | null = null
  private server: http.Server | null = null

  constructor(
    /** Where the folders' names are kept. */
    private readonly file: string,
    /** Folders whose surroundings are private: home, and the app's data. */
    private readonly personal: string[]
  ) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { port?: unknown; folders?: unknown }
      if (Number.isInteger(saved.port) && (saved.port as number) > 1023 && (saved.port as number) < 65536) this.port = saved.port as number
      if (Array.isArray(saved.folders)) {
        this.folders = saved.folders.filter(
          (f): f is Folder => !!f && typeof f.name === 'string' && /^[a-z0-9-]+$/.test(f.name) && typeof f.dir === 'string' && typeof f.at === 'number'
        )
      }
    } catch {
      /* none yet, or unreadable: saved addresses say "not found" and the file opens again as ever */
    }
  }

  /** The address of an HTML file; null when it is not one, or not there. */
  async address(target: string): Promise<string | null> {
    if (!isPagePath(target) || !path.isAbsolute(target)) return null
    try {
      const real = await realpath(target)
      if (!(await stat(real)).isFile()) return null
      const folder = this.folderFor(path.dirname(real))
      const port = await this.listen()
      this.save()
      return `http://${folder.name}${PAGE_HOST_SUFFIX}:${port}/${encodeURIComponent(path.basename(real))}`
    } catch {
      return null
    }
  }

  /** The port, listening from the first time it is needed. */
  listen(): Promise<number> {
    this.listening ??= this.start().catch((err) => {
      this.listening = null
      throw err
    })
    return this.listening
  }

  private async start(): Promise<number> {
    const server = http.createServer((req, res) => {
      void this.answer(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
    const on = (port: number): Promise<void> =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
    if (this.port) await on(this.port).catch(() => on(0))
    else await on(0)
    // The app may quit with a page still open.
    server.unref()
    this.server = server
    const port = (server.address() as { port: number }).port
    if (port !== this.port) {
      this.port = port
      this.save()
    }
    return port
  }

  close(): void {
    this.server?.closeAllConnections()
    this.server?.close()
    this.server = null
    this.listening = null
  }

  private folderFor(dir: string): Folder {
    let folder = this.folders.find((f) => path.relative(f.dir, dir) === '')
    if (!folder) {
      // The folder's own name first, so an address says what it is.
      const readable = path.basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30).replace(/^-+|-+$/g, '')
      folder = { name: `${readable || 'page'}-${randomBytes(12).toString('hex')}`, dir, at: 0 }
      this.folders.push(folder)
    }
    folder.at = Date.now()
    if (this.folders.length > MAX_FOLDERS) this.folders = this.folders.sort((a, b) => b.at - a.at).slice(0, MAX_FOLDERS)
    return folder
  }

  private save(): void {
    try {
      writeDurable(this.file, JSON.stringify({ port: this.port, folders: this.folders }, null, 2))
    } catch {
      /* the page still opens; only its saved tab will not find it next time */
    }
  }

  /** The file a request is for, or null for one it may not have. */
  private async resolve(folder: Folder, pathname: string): Promise<string | null> {
    let parts: string[]
    try {
      parts = decodeURIComponent(pathname).split('/').filter(Boolean)
    } catch {
      return null
    }
    // A colon names a drive or a hidden stream of a file on Windows.
    if (parts.some((p) => p.startsWith('.') || /[\\\0]/.test(p) || (process.platform === 'win32' && p.includes(':')))) return null
    if (pathname.endsWith('/')) parts.push('index.html')
    let real: string
    let root: string
    try {
      root = await realpath(folder.dir)
      real = await realpath(path.join(root, ...parts))
    } catch {
      return null
    }
    // Asked again of the real place: a link, or a short name, can spell another.
    if (!holds(root, real)) return null
    const inside = path.relative(root, real).split(path.sep)
    if (inside.some((p) => p.startsWith('.'))) return null
    if (inside.length > 1 && this.personal.some((p) => holds(root, p))) return null
    return real
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const refuse = (status: number, text: string): void => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(req.method === 'HEAD' ? undefined : text)
    }
    const host = (req.headers.host ?? '').toLowerCase()
    const folder = this.folders.find((f) => host === `${f.name}${PAGE_HOST_SUFFIX}:${this.port}`)
    if (!folder) return refuse(404, 'This page is no longer known here. Open its file again.')
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405, 'Read only.')
    // Going to the page is fine from anywhere; taking things from it is not.
    const from = req.headers['sec-fetch-site']
    if ((from === 'cross-site' || from === 'same-site') && req.headers['sec-fetch-dest'] !== 'document') return refuse(403, 'Not for other sites.')

    const file = await this.resolve(folder, (req.url ?? '/').split(/[?#]/)[0])
    const info = file ? await stat(file).catch(() => null) : null
    if (!file || !info?.isFile()) return refuse(404, 'Not found.')

    const ext = path.extname(file).slice(1).toLowerCase()
    // Never kept: the next load has to show what is on disk by then.
    const headers: http.OutgoingHttpHeaders = { 'cache-control': 'no-store', 'content-type': TEXT[ext] ?? BINARY[ext] ?? 'application/octet-stream' }

    if (TEXT[ext] && info.size <= MAX_TEXT) {
      const bytes = await readFile(file)
      // Without this, a page that does not name its encoding is taken for
      // Windows-1252. One that is not UTF-8 is left to say so itself.
      if (isUtf8(bytes)) headers['content-type'] += '; charset=utf-8'
      headers['content-length'] = bytes.length
      res.writeHead(200, headers)
      res.end(req.method === 'HEAD' ? undefined : bytes)
      return
    }

    headers['accept-ranges'] = 'bytes'
    const range = parseRange(req.headers.range ?? null, info.size)
    headers['content-length'] = range ? range.end - range.start + 1 : info.size
    if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${info.size}`
    res.writeHead(range ? 206 : 200, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(file, range ? { start: range.start, end: range.end } : undefined)
    stream.on('error', () => res.destroy())
    // A video skipped through drops requests half way; the file must not stay open.
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  }

  /** Saved addresses from a run on another port, sent to this one. */
  redirectOldPorts(session: Session): void {
    session.webRequest.onBeforeRequest({ urls: [`http://*${PAGE_HOST_SUFFIX}/*`] }, (details, callback) => {
      this.listen().then(
        (port) => {
          const url = new URL(details.url)
          if (url.port === String(port)) return callback({})
          url.port = String(port)
          callback({ redirectURL: url.toString() })
        },
        () => callback({ cancel: true })
      )
    })
  }
}
