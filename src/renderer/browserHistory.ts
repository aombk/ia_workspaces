/**
 * The browser pane's history: the pages you went to, for suggestions in the
 * address bar as you type.
 *
 * Kept in this window's local storage, on this computer only, and never sent
 * anywhere: the suggestions are matched here, against what you typed, with
 * no search engine asked. One list for every browser pane. A page an agent
 * drove the pane to counts too: it is a page the pane showed.
 */
export interface HistoryEntry {
  url: string
  title: string
  visits: number
  /** Last visit, ms since the epoch. */
  last: number
}

const KEY = 'iaw.browserHistory'
/** Most kept; the least recently visited go first. */
export const HISTORY_MAX = 1000

let cache: HistoryEntry[] | null = null

export function loadHistory(): HistoryEntry[] {
  if (cache) return cache
  cache = []
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]') as unknown
    if (Array.isArray(raw)) {
      cache = raw.filter(
        (e): e is HistoryEntry =>
          !!e && typeof e.url === 'string' && typeof e.title === 'string' && typeof e.visits === 'number' && typeof e.last === 'number'
      )
    }
  } catch {
    /* unreadable or blocked: start empty */
  }
  return cache
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
function save(): void {
  if (saveTimer) return
  // Batched: a page that redirects five times is one write, not five.
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      localStorage.setItem(KEY, JSON.stringify(cache ?? []))
    } catch {
      /* full or blocked: the suggestions just forget */
    }
  }, 1000)
}

/** Only web pages are remembered. */
function worthKeeping(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** A visit to `url`. Pure apart from the list it is given; exported for the tests. */
export function addVisit(list: HistoryEntry[], url: string, now: number): HistoryEntry[] {
  if (!worthKeeping(url)) return list
  const found = list.find((e) => e.url === url)
  if (found) {
    found.visits++
    found.last = now
  } else {
    list.push({ url, title: '', visits: 1, last: now })
    if (list.length > HISTORY_MAX) {
      list.sort((a, b) => b.last - a.last)
      list.length = HISTORY_MAX
    }
  }
  return list
}

export function recordVisit(url: string): void {
  addVisit(loadHistory(), url, Date.now())
  save()
}

export function recordTitle(url: string, title: string): void {
  const found = loadHistory().find((e) => e.url === url)
  if (!found || found.title === title) return
  found.title = title
  save()
}

export function forgetVisit(url: string): void {
  const list = loadHistory()
  const i = list.findIndex((e) => e.url === url)
  if (i < 0) return
  list.splice(i, 1)
  save()
}

/** The address without its scheme and `www.`, which is how people type it. */
function bare(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/^www\./i, '')
}

/**
 * The best matches for what is typed. Every word has to be in the address or
 * the title; an address that starts with the text ranks first, then the
 * pages visited most and most lately. Exported for the tests.
 */
export function suggest(list: HistoryEntry[], typed: string, now: number, limit = 8): HistoryEntry[] {
  const query = typed.trim().toLowerCase()
  if (!query) return []
  const words = query.split(/\s+/)
  const plain = bare(query)
  const scored: Array<[number, HistoryEntry]> = []
  for (const e of list) {
    const url = bare(e.url).toLowerCase()
    const title = e.title.toLowerCase()
    if (!words.every((w) => url.includes(bare(w)) || title.includes(w))) continue
    const days = (now - e.last) / 86_400_000
    let score = Math.log2(1 + e.visits) * 10 - Math.min(days, 60) / 2
    if (url.startsWith(plain)) score += 100
    else if (url.split('/')[0].includes(plain)) score += 40
    scored.push([score, e])
  }
  scored.sort((a, b) => b[0] - a[0] || b[1].last - a[1].last)
  return scored.slice(0, limit).map(([, e]) => e)
}
