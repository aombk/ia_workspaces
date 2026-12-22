// The copies of a project's files before each prompt, against a real git.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(fs.realpathSync.native(os.tmpdir()), 'iaw-turnfiles-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({ entryPoints: { turnFiles: 'src/main/turnFiles.ts' }, bundle: true, platform: 'node', format: 'esm', outdir: out, external: ['electron'] })
const { TurnFiles, MAX_FILE } = await import(`file://${out}/turnFiles.js`)

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}
const repo = path.join(out, 'project')
fs.mkdirSync(repo)
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const put = (name, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true })
  fs.writeFileSync(path.join(repo, name), text)
}
const read = (name) => fs.readFileSync(path.join(repo, name), 'utf8')
const has = (name) => fs.existsSync(path.join(repo, name))
git('init', '-q')
git('config', 'user.name', 't')
git('config', 'user.email', 't@t')
git('config', 'core.autocrlf', 'true')
const mixed = 'one\r\ntwo\nthree\r\n'
put('.gitattributes', '* text=auto\n')
put('.gitignore', 'secret.txt\nbuild/\n')
put('a.txt', mixed)
put('sub/b.txt', 'b\n')
put('gone.txt', 'was here\n')
put('secret.txt', 'mine\n')
put('build/out.bin', 'x')
git('add', '-A')
git('commit', '-qm', 'one')
put('mine.txt', 'not saved yet\n')

const heard = []
const copies = new TurnFiles(path.join(out, 'store'), (p) => heard.push(p), 30_000)
const ownGit = () => git('for-each-ref') + git('count-objects', '-v')
const ownBefore = ownGit()
const turn = async (pane, prompt, work) => {
  await copies.begin(pane, repo, prompt)
  await work?.()
  await copies.end(pane)
  return copies.list(pane)[0]
}
const names = (d) => d.files.map((f) => `${f.change} ${f.path}`)

await check('a prompt that changes, adds and deletes is listed with its files', async () => {
  const t = await turn('p1', 'do  it\nnow', () => {
    put('a.txt', 'changed\n')
    put('new/deep/c.txt', 'c\n')
    fs.rmSync(path.join(repo, 'gone.txt'))
    put('mine.txt', 'agent wrote over it\n')
  })
  assert.equal(t.prompt, 'do it now')
  assert.equal(t.files, 4)
  assert.deepEqual(heard, ['p1'])
  const d = await copies.detail(t.id)
  assert.deepEqual(names(d), ['changed a.txt', 'deleted gone.txt', 'changed mine.txt', 'added new/deep/c.txt'])
  assert.deepEqual(d.notes, [])
  assert.match(await copies.diff(t.id, 'a.txt'), /^\+changed/m)
})

await check('undo puts every file back byte for byte, even one never saved to git', async () => {
  const t = copies.list('p1')[0]
  const all = (await copies.detail(t.id)).files.map((f) => f.path)
  const res = await copies.undo(t.id, all)
  assert.deepEqual([res.ok, res.put, res.failed], [true, 4, []])
  assert.equal(read('a.txt'), mixed)
  assert.equal(read('gone.txt'), 'was here\n')
  assert.equal(read('mine.txt'), 'not saved yet\n')
  assert.ok(!has('new'), 'the folders it made go too')
})

await check('an undo can be undone', async () => {
  const [undo, original] = copies.list('p1')
  assert.ok(undo.undo && original.undone)
  const res = await copies.undo(undo.id, (await copies.detail(undo.id)).files.map((f) => f.path))
  assert.equal(res.ok, true)
  assert.equal(read('a.txt'), 'changed\n')
  assert.equal(read('new/deep/c.txt'), 'c\n')
  assert.ok(!has('gone.txt'))
})

await check('a file changed again since is marked, and only the picked files are touched', async () => {
  const t = await turn('p1', 'two', () => {
    put('a.txt', 'second\n')
    put('sub/b.txt', 'second\n')
  })
  put('a.txt', 'me, by hand\n')
  fs.writeFileSync(path.join(out, 'outside.txt'), 'safe')
  const d = await copies.detail(t.id)
  assert.deepEqual(d.files.map((f) => [f.path, !!f.since]), [['a.txt', true], ['sub/b.txt', false]])
  await copies.undo(t.id, ['sub/b.txt', '../outside.txt', 'mine.txt'])
  assert.equal(read('sub/b.txt'), 'b\n')
  assert.equal(read('a.txt'), 'me, by hand\n')
  assert.equal(read('mine.txt'), 'agent wrote over it\n')
  assert.equal(fs.readFileSync(path.join(out, 'outside.txt'), 'utf8'), 'safe')
})

await check('a file git only stopped ignoring is not deleted', async () => {
  const t = await turn('p1', 'three', () => put('.gitignore', 'build/\n'))
  const d = await copies.detail(t.id)
  assert.match(d.files.find((f) => f.path === 'secret.txt').kept, /there before/)
  await copies.undo(t.id, ['secret.txt', '.gitignore'])
  assert.equal(read('secret.txt'), 'mine\n')
  assert.match(read('.gitignore'), /secret/)
})

await check('a very big file is left out, said so, and never touched', async () => {
  const t = await turn('p1', 'four', () => {
    fs.writeFileSync(path.join(repo, 'big.bin'), Buffer.alloc(MAX_FILE + 1))
    put('a.txt', 'four\n')
  })
  const d = await copies.detail(t.id)
  assert.match(d.files.find((f) => f.path === 'big.bin').kept, /too big/)
  await copies.undo(t.id, ['big.bin', 'a.txt'])
  assert.ok(has('big.bin'))
  assert.equal(read('a.txt'), 'me, by hand\n')
  fs.rmSync(path.join(repo, 'big.bin'))
})

await check('two agents in one project at once are said', async () => {
  await copies.begin('p1', repo, 'six')
  await copies.begin('p2', path.join(repo, 'sub'), 'other')
  put('a.txt', 'six\n')
  await copies.end('p1')
  await copies.end('p2')
  assert.match((await copies.detail(copies.list('p1')[0].id)).notes.join(), /Another agent/)
})

await check('a prompt that was interrupted ends when the next one starts', async () => {
  await copies.begin('p1', repo, 'seven')
  put('a.txt', 'seven\n')
  await copies.begin('p1', repo, 'eight')
  const [now, before] = copies.list('p1')
  assert.deepEqual([now.files, before.files], [null, 1])
  assert.match((await copies.detail(now.id)).notes.join(), /not said it finished/)
})

await check('an agent that carries on after stopping has the rest counted too', async () => {
  const t = await turn('p1', 'again', () => put('a.txt', 'x\n'))
  assert.equal(t.files, 1)
  put('sub/b.txt', 'later\n')
  await copies.end('p1')
  assert.equal(copies.list('p1')[0].files, 2)
  await copies.undo(t.id, ['a.txt', 'sub/b.txt'])
})

await check('a folder that became a file, and back', async () => {
  const t = await turn('p1', 'nine', () => {
    fs.rmSync(path.join(repo, 'sub'), { recursive: true })
    put('sub', 'a file now\n')
  })
  const res = await copies.undo(t.id, (await copies.detail(t.id)).files.map((f) => f.path))
  assert.deepEqual(res.failed, [])
  assert.equal(read('sub/b.txt'), 'b\n')
})

await check('nothing is written to the project’s own git', () => assert.equal(ownGit(), ownBefore))

await check('a commit during it is said', async () => {
  const t = await turn('p1', 'five', () => {
    put('a.txt', 'five\n')
    git('add', 'a.txt')
    git('commit', '-qm', 'agent')
  })
  assert.match((await copies.detail(t.id)).notes.join(), /save \(commit\)/)
})

await check('a folder that is not a git project has no copies', async () => {
  const plain = path.join(os.tmpdir(), 'iaw-turnfiles-plain')
  fs.mkdirSync(plain, { recursive: true })
  await copies.begin('p9', plain, 'x')
  assert.deepEqual(copies.list('p9'), [])
  fs.rmSync(plain, { recursive: true })
})

await check('taking too long gives the prompt no copy rather than a wrong one', async () => {
  const hasty = new TurnFiles(path.join(out, 'store2'), () => undefined, 1)
  await hasty.begin('p1', repo, 'x')
  await hasty.end('p1')
  assert.deepEqual(hasty.list('p1'), [])
  await hasty.lane(repo, async () => undefined)
  assert.deepEqual(hasty.list('p1'), [])
})

await check('cleaning the project’s history leaves the copies whole; one cleaned behind our back says so', async () => {
  // Contents only the project's git has, that no commit holds afterwards.
  const staged = (name, text) => {
    put(name, text)
    git('add', name)
  }
  staged('kept.txt', 'the version to come back to\n')
  const t = await turn('gc', 'cleaned', () => staged('kept.txt', 'after\n'))
  git('commit', '-qm', 'later')
  await copies.keepOwn(repo, false)
  git('gc', '-q', '--prune=now')
  let d = await copies.detail(t.id)
  assert.equal(d.files.find((f) => f.path === 'kept.txt').kept, undefined)
  assert.ok((await copies.undo(t.id, ['kept.txt'])).ok)
  assert.equal(read('kept.txt').trim(), 'the version to come back to')

  staged('lost.txt', 'gone for good\n')
  const u = await turn('gc', 'not kept', () => staged('lost.txt', 'after\n'))
  git('commit', '-qam', 'later still')
  git('gc', '-q', '--prune=now')
  d = await copies.detail(u.id)
  assert.match(d.files.find((f) => f.path === 'lost.txt').kept, /history was cleaned/)
  assert.equal((await copies.undo(u.id, ['lost.txt'])).ok, false)
  assert.equal(read('lost.txt').trim(), 'after', 'and the file is left alone')
})

await check('they outlive the project’s own git', async () => {
  put('a.txt', 'before it went\n')
  git('add', '-A')
  git('commit', '-qm', 'saved')
  const t = await turn('rm', 'then its git is removed', () => put('a.txt', 'after\n'))
  await copies.keepOwn(repo, true)
  fs.renameSync(path.join(repo, '.git'), path.join(out, 'git-away'))
  assert.ok((await copies.undo(t.id, ['a.txt'])).ok)
  assert.equal(read('a.txt').trim(), 'before it went')
  fs.renameSync(path.join(out, 'git-away'), path.join(repo, '.git'))
})

await check('they survive a restart, and go after a week', async () => {
  const again = new TurnFiles(path.join(out, 'store'))
  const kept = again.list('p1')
  assert.ok(kept.length > 5)
  await again.tidy()
  assert.equal(again.list('p1').length, kept.length)
  assert.ok((await again.detail(kept[0].id)).files)
  await again.tidy(Date.now() + 8 * 24 * 3600_000)
  assert.deepEqual(again.list('p1'), [])
  assert.deepEqual(fs.readdirSync(path.join(out, 'store')), ['turns.json'])
})

fs.rmSync(out, { recursive: true, force: true })
console.log(`\n${passed} passed`)
