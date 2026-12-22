/**
 * HTML files on disk, shown as the pages they are.
 *
 * The browser pane takes web addresses only, so main serves the file's folder
 * at an address of its own (see `main/pageServer.ts`) and the pane opens that:
 * `http://<folder>-<secret>.page.localhost:<port>/preview.html`. This file is
 * what both sides need to know about such an address.
 */
export const PAGE_HOST_SUFFIX = '.page.localhost'

export function isPagePath(path: string): boolean {
  return /\.html?$/i.test(path)
}

function pageUrl(url: string | undefined): URL | null {
  try {
    const parsed = new URL(url ?? '')
    return parsed.protocol === 'http:' && parsed.hostname.endsWith(PAGE_HOST_SUFFIX) ? parsed : null
  } catch {
    return null
  }
}

/** The file name behind one of our addresses, for a tab's label; null for any other address. */
export function pageFileName(url: string | undefined): string | null {
  const page = pageUrl(url)
  if (!page) return null
  const leaf = page.pathname.split('/').pop() || 'index.html'
  try {
    return decodeURIComponent(leaf)
  } catch {
    return leaf
  }
}

/** Whether two addresses are the same file. The port can differ: it is the server's of that day. */
export function samePage(a: string | undefined, b: string | undefined): boolean {
  const x = pageUrl(a)
  const y = pageUrl(b)
  return !!x && !!y && x.hostname === y.hostname && x.pathname === y.pathname
}
