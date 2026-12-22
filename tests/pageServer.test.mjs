// The address an HTML file is shown at: what it serves, and everything it
// must not. Real requests against the real server, in a folder of its own.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-pages-')))
const load = async (entry) => {
  const outfile = path.join(sandbox, path.basename(entry, '.ts') + '.mjs')
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile, external: ['electron'] })
  return import('file://' + outfile.replace(/\\/g, '/'))
}
const { PageServer } = await load('src/main/pageServer.ts')
const { isPagePath, pageFileName, samePage } = await load('src/shared/pages.ts')

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}

const home = path.join(sandbox, 'home')
const site = path.join(home, 'My Site')
const put = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
}
put(path.join(site, 'a page.html'), '<p>γειά</p>')
put(path.join(site, 'old.html'), Buffer.from([0x3c, 0x70, 0x3e, 0xe9]))
put(path.join(site, 'css', 'x.css'), 'a{}')
put(path.join(site, 'docs', 'index.html'), 'index')
put(path.join(site, 'v.mp4'), Buffer.from('0123456789'))
put(path.join(site, '.env'), 'secret')
put(path.join(site, '.git', 'config'), 'secret')
put(path.join(home, 'secret.txt'), 'secret')
put(path.join(home, 'loose.html'), 'loose')
put(path.join(home, 'beside.css'), 'b{}')

const saved = path.join(sandbox, 'pages.json')
const server = new PageServer(saved, [home])

/** Asks by hand: `fetch` would tidy the path and refuse the headers. */
const ask = (url, { path: at, headers = {}, method = 'GET', host } = {}) =>
  new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = http.request({ host: '127.0.0.1', port: u.port, path: at ?? u.pathname, method, headers: { host: host ?? u.host, ...headers } }, (res) => {
      const parts = []
      res.on('data', (c) => parts.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })

console.log('HTML files as pages')

const url = await server.address(path.join(site, 'a page.html'))

await check('an address names the folder, and has a part nobody can guess', () => {
  assert.match(url, /^http:\/\/my-site-[0-9a-f]{24}\.page\.localhost:\d+\/a%20page\.html$/)
})

await check('the page, its style sheet and a folder index are served', async () => {
  const page = await ask(url)
  assert.equal(page.status, 200)
  assert.equal(page.body, '<p>γειά</p>')
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.equal((await ask(url, { path: '/css/x.css?v=2' })).headers['content-type'], 'text/css; charset=utf-8')
  assert.equal((await ask(url, { path: '/docs/' })).body, 'index')
})

await check('a page that is not UTF-8 is not called UTF-8', async () => {
  assert.equal((await ask(url, { path: '/old.html' })).headers['content-type'], 'text/html')
})

await check('part of a video can be asked for', async () => {
  const part = await ask(url, { path: '/v.mp4', headers: { range: 'bytes=2-4' } })
  assert.equal(part.status, 206)
  assert.equal(part.body, '234')
  assert.equal(part.headers['content-range'], 'bytes 2-4/10')
})

await check('nothing above the folder, however it is written', async () => {
  for (const at of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/..%5csecret.txt', '/css/../../secret.txt', '//../secret.txt', '/%00', '/%zz', '/C:/Windows/win.ini'])
    assert.equal((await ask(url, { path: at })).status, 404, at)
})

await check('nothing that starts with a dot, and no folder listings', async () => {
  for (const at of ['/.env', '/%2eenv', '/.git/config', '/css', '/css/', '/']) assert.equal((await ask(url, { path: at })).status, 404, at)
})

await check('a link inside the folder does not lead out of it', async () => {
  // A junction: Windows lets anybody make one.
  fs.symlinkSync(path.join(home), path.join(site, 'out'), 'junction')
  assert.equal((await ask(url, { path: '/out/secret.txt' })).status, 404)
})

await check('another host name is refused', async () => {
  const { port } = new URL(url)
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `evil.example:${port}`, `my-site.page.localhost:${port}`]) assert.equal((await ask(url, { host })).status, 404, host)
})

await check('another site can link to the page but not take from it', async () => {
  const from = (site, dest) => ask(url, { headers: { 'sec-fetch-site': site, 'sec-fetch-dest': dest } })
  assert.equal((await from('cross-site', 'script')).status, 403)
  assert.equal((await from('cross-site', 'iframe')).status, 403)
  assert.equal((await from('same-site', 'empty')).status, 403)
  assert.equal((await from('cross-site', 'document')).status, 200)
  assert.equal((await from('same-origin', 'script')).status, 200)
})

await check('it only reads', async () => {
  assert.equal((await ask(url, { method: 'PUT' })).status, 405)
  const head = await ask(url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.body, '')
})

await check('a page in the home folder gets only what is beside it', async () => {
  const loose = await server.address(path.join(home, 'loose.html'))
  assert.equal((await ask(loose)).body, 'loose')
  assert.equal((await ask(loose, { path: '/beside.css' })).status, 200)
  assert.equal((await ask(loose, { path: '/My%20Site/css/x.css' })).status, 404)
})

await check('only HTML files that are there get an address', async () => {
  assert.equal(await server.address(path.join(site, 'css', 'x.css')), null)
  assert.equal(await server.address(path.join(site, 'none.html')), null)
  assert.equal(await server.address('a page.html'), null)
})

await check('the address is the same after a restart', async () => {
  server.close()
  const again = new PageServer(saved, [home])
  assert.equal(await again.address(path.join(site, 'a page.html')), url)
  again.close()
})

await check('with its port taken, a saved address is sent to the new one', async () => {
  const { port } = new URL(url)
  const other = http.createServer((_q, r) => r.end('someone else'))
  await new Promise((r) => other.listen(Number(port), '127.0.0.1', r))
  const again = new PageServer(saved, [home])
  let listener
  again.redirectOldPorts({ webRequest: { onBeforeRequest: (_filter, fn) => (listener = fn) } })
  const decide = (u) => new Promise((r) => listener({ url: u }, r))
  // Nothing has been opened yet this run: the saved tab's request starts it.
  const { redirectURL } = await decide(url)
  assert.notEqual(new URL(redirectURL).port, port)
  assert.ok(samePage(redirectURL, url))
  assert.equal((await ask(redirectURL)).status, 200)
  assert.deepEqual(await decide(redirectURL), {})
  again.close()
  other.close()
})

await check('names, for tabs and for finding the tab a page has', () => {
  assert.ok(isPagePath('C:\\x\\A.HTML') && isPagePath('/x/a.htm') && !isPagePath('/x/a.html.txt'))
  assert.equal(pageFileName(url), 'a page.html')
  assert.equal(pageFileName('http://localhost:5173/a.html'), null)
  assert.ok(samePage(url, url + '#part'))
  assert.ok(!samePage(url, url.replace('a%20page', 'old')))
  assert.ok(!samePage('http://localhost:1/a.html', 'http://localhost:1/a.html'))
})

fs.rmSync(sandbox, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
