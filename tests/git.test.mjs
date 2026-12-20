// The git panes, against a real git in a throwaway repository.
//
// Not mocked, for the same reason the worktree suite is not: everything worth
// getting wrong here is git's behaviour rather than ours — which column of
// `--porcelain=v2` means picked and which means changed, what `-z` does to a
// rename, whether unpicking works in a repository whose first save has not been
// made yet. A fake git would agree with whatever this file assumed, which is
// exactly the assumption under test.
//
// The graph layout is the exception and is tested on its own, with hand-built
// shapes: a fork and a merge are three lines of input and the whole picture
// turns on them, so they are worth stating in full rather than hoping a real
// repository happens to contain one.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

// A folder of its own per run, not a fixed one cleared at the start. Two runs
// at once (`build_windows.bat` testing while another build does) used to share
// it, and the second one's clearing pulled the repositories out from under the
// first, or failed on Windows with EBUSY because git in the other run still had
// one open. The retries are for the same lock on the way out: Windows can hold
// a folder a moment after the git process in it has exited.
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-git-test-'))
const removeOut = () => {
  try {
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    // Still locked after a second. A leftover temp folder is not a failed test.
  }
}

await build({
  entryPoints: {
    git: 'src/main/git.ts',
    graph: 'src/shared/gitGraph.ts',
    words: 'src/shared/gitWords.ts',
    patch: 'src/shared/diffPatch.ts',
    hosts: 'src/shared/gitHosts.ts',
    draft: 'src/shared/draftMessage.ts',
    size: 'src/shared/gitSize.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
  external: ['electron'],
})
const G = await import(`file://${out}/git.js`)
const Graph = await import(`file://${out}/graph.js`)
const Words = await import(`file://${out}/words.js`)
const Patch = await import(`file://${out}/patch.js`)
const Hosts = await import(`file://${out}/hosts.js`)
const Draft = await import(`file://${out}/draft.js`)
const Size = await import(`file://${out}/size.js`)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}
const checkAsync = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}

// --------------------------------------------------------------- the picture

const lay = (pairs) => Graph.layoutGraph(pairs.map(([sha, ...parents]) => ({ sha, parents })))

check('a straight line stays in one column', () => {
  const rows = lay([['c', 'b'], ['b', 'a'], ['a']])
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 0])
  assert.deepEqual(rows[0].in, [], 'the newest save has nothing pointing at it')
  assert.deepEqual(rows[0].out, [0])
  assert.deepEqual(rows[2].out, [], 'the first save in a project came from nothing')
  assert.equal(Graph.graphWidth(rows), 1)
})

check('two lines from one save get a column each, and meet again', () => {
  //   t1  t2      two tips...
  //    \  /
  //     a         ...both from the same save
  const rows = lay([['t1', 'a'], ['t2', 'a'], ['a']])
  assert.equal(rows[0].lane, 0)
  assert.equal(rows[1].lane, 1, 'the second tip is pushed into its own column')
  assert.deepEqual(rows[1].through, [0], "and the first tip's line passes it by")
  assert.deepEqual(rows[2].in.sort(), [0, 1], 'both columns converge on the save they share')
  assert.equal(rows[2].lane, 0, 'the leftmost column wins, so long lines do not drift right')
  assert.equal(Graph.graphWidth(rows), 2)
})

check('a join-up save forks downwards and the diamond closes', () => {
  //     m         a merge commit...
  //    / \
  //   a   b       ...of two lines...
  //    \ /
  //     c         ...that started from one save
  const rows = lay([['m', 'a', 'b'], ['a', 'c'], ['b', 'c'], ['c']])
  const [m, a, b, c] = rows
  assert.deepEqual(m.out.sort(), [0, 1], 'two saves before it means two lines leaving below')
  assert.deepEqual(a.through, [1], "b's line passes a by")
  assert.deepEqual(b.through, [0], "and a's line passes b by")
  assert.deepEqual(c.in.sort(), [0, 1], 'both come back together at the save they share')
  assert.equal(Graph.graphWidth(rows), 2, 'and it never needs a third column')
})

check('a column is reused once the line using it has ended', () => {
  // The side line ends at `a`; the next unrelated tip should take column 1 back
  // rather than starting a third.
  const rows = lay([['t1', 'a'], ['t2', 'a'], ['a'], ['t3', 'z'], ['z']])
  assert.equal(Graph.graphWidth(rows), 2)
  assert.equal(rows[3].lane, 0, 'a tip after everything closed starts at the left again')
})

// ------------------------------------------------------------- the glossary

/** A tooltip anybody actually finishes reading, in characters. */
const TOOLTIP_LIMIT = 90

check('every word has a plain word and explains itself without jargon', () => {
  assert.ok(Words.GIT_WORDS.length > 20)
  for (const word of Words.GIT_WORDS) {
    assert.ok(word.plain.trim(), `${word.term} has no plain word`)
    assert.ok(word.meaning.length > 20, `${word.term} is not explained`)
    assert.notEqual(word.plain, word.term, `${word.term} is not translated`)
  }
  // The rule the whole thing turns on: a git word appearing inside another
  // word's explanation is translated on the spot. Spot-check the ones most
  // likely to drift, since these are the explanations people read first.
  for (const term of ['staged', 'push', 'ahead', 'behind']) {
    const word = Words.gitWord(term)
    if (/\bcommits?\b/.test(word.meaning)) {
      assert.match(word.meaning, /saves? \(commits?\)|commits? \(saves?\)/, `"${term}" uses "commit" untranslated`)
    }
  }
})

check('origin/HEAD is not a line of saves and is never offered as one', () => {
  // git shortens `refs/remotes/origin/HEAD` to plain `origin`, so a filter on
  // the short name misses it and the branch list gains a chip called "origin"
  // that cannot be switched to.
  const raw = [
    ['refs/heads/main', 'main', 'origin/main', '', '*', 'aaaaaaa', '1700000000', '', 'a save'].join('\x1f'),
    ['refs/remotes/origin/HEAD', 'origin', '', '', ' ', 'aaaaaaa', '1700000000', '', 'a save'].join('\x1f'),
    ['refs/remotes/origin/main', 'origin/main', '', '', ' ', 'aaaaaaa', '1700000000', '', 'a save'].join('\x1f'),
  ].join('\n')
  assert.deepEqual(
    G.parseBranches(raw).map((b) => b.name),
    ['main', 'origin/main']
  )
  // And the same pointer must not become a badge on a row, where it would sit
  // beside the branch it merely names.
  assert.deepEqual(
    G.parseRefs('HEAD -> main, origin/main, origin/HEAD, tag: v1.00').map((r) => `${r.kind}:${r.name}`),
    ['head:main', 'remote:origin/main', 'tag:v1.00']
  )
})

check('the tooltip is one line, and the page keeps the long version', () => {
  // The distinction the two lengths exist for: a tooltip is read with the
  // cursor already moving, so a paragraph in one is a paragraph nobody
  // finishes. This is the check that stops `short` quietly growing into
  // `meaning` one helpful clause at a time.
  for (const word of Words.GIT_WORDS) {
    assert.ok(word.short?.trim(), `${word.term} has no one-line meaning`)
    assert.ok(
      word.short.length <= TOOLTIP_LIMIT,
      `${word.term}: the tooltip line is ${word.short.length} characters, over ${TOOLTIP_LIMIT}`
    )
    assert.ok(!word.short.includes('\n'), `${word.term}: a one-line meaning has one line`)
    assert.ok(
      word.short.length < word.meaning.length,
      `${word.term}: the short meaning is not shorter than the long one`
    )
  }
  const tip = Words.tooltipFor('commit')
  assert.match(tip, /commit — save/, 'the pair comes first, so hovering teaches the word')
  assert.ok(tip.length <= TOOLTIP_LIMIT + 40, 'and the whole tooltip stays hoverable')
})

check('a term we do not carry comes back untouched rather than empty', () => {
  assert.equal(Words.plainOf('bisect'), 'bisect')
  assert.equal(Words.plainOf('commit'), 'save')
})

// ------------------------------------------------------ what git said, plainly

check('a refused push is explained as protection, not as damage', () => {
  const hint = G.hintFor('! [rejected] main -> main (non-fast-forward)')
  assert.match(hint, /GitHub has saves/)
  assert.match(hint, /nothing is lost/i, 'the sentence people need at that moment')
})

check('the errors worth explaining all have a sentence', () => {
  const cases = [
    'fatal: could not read Username for https://github.com: terminal prompts disabled',
    'Please tell me who you are.',
    'nothing to commit, working tree clean',
    'CONFLICT (content): Merge conflict in a.txt',
    'error: Your local changes to the following files would be overwritten by checkout',
    'fatal: The current branch main has no upstream branch',
    'fatal: unable to access https://github.com/: Could not resolve host: github.com',
    'fatal: Unable to create index.lock: another git process seems to be running',
  ]
  for (const text of cases) assert.ok(G.hintFor(text), `no plain sentence for: ${text}`)
  assert.equal(G.hintFor('some message git has never printed'), undefined)
})

// ------------------------------------------------------ against a real git

const repo = path.join(out, 'repo')
fs.mkdirSync(repo)
const git = (...args) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()

git('init', '--initial-branch=main')
git('config', 'user.email', 'test@example.com')
git('config', 'user.name', 'Test Person')
git('config', 'commit.gpgsign', 'false')

await checkAsync('a folder git is not watching is reported, not guessed at', async () => {
  const outside = path.join(out, 'not-a-repo')
  fs.mkdirSync(outside, { recursive: true })
  const status = await G.repoStatus(outside)
  assert.equal(status.root, '', 'no root means no repository, and every caller checks that first')
  assert.deepEqual(status.files, [])
})

await checkAsync('an untracked file is listed as new to git, and is not picked', async () => {
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
  const status = await G.repoStatus(repo)
  assert.ok(status.root, 'a folder git is watching answers with its root')
  assert.equal(status.files.length, 1)
  const [file] = status.files
  assert.equal(file.repoPath, 'a.txt')
  assert.equal(file.untracked, true)
  assert.equal(file.picked, '', 'nothing is picked until you pick it')
  assert.equal(status.branch, 'main')
})

await checkAsync('picking moves a file into the next save without touching disk', async () => {
  const before = fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')
  const res = await G.pick(repo, ['a.txt'])
  assert.equal(res.ok, true, res.error)
  const status = await G.repoStatus(repo)
  assert.equal(status.files[0].picked, 'A')
  assert.equal(status.files[0].untracked, false)
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), before, 'the file itself is untouched')
})

await checkAsync('unpicking works before the first save exists', async () => {
  // The case `git restore --staged` cannot do, and the reason this uses reset:
  // there is no HEAD yet to restore from, and picking-then-changing-your-mind
  // is the first thing anyone does in a new project.
  const res = await G.unpick(repo, ['a.txt'])
  assert.equal(res.ok, true, res.error)
  const status = await G.repoStatus(repo)
  assert.equal(status.files[0].untracked, true, 'back to being new to git')
  await G.pick(repo, ['a.txt'])
})

await checkAsync('a save with no message is refused before git is asked', async () => {
  const res = await G.save(repo, '   ')
  assert.equal(res.ok, false)
  assert.match(res.hint, /saying what it is/)
})

await checkAsync('saving keeps the picked files and clears the list', async () => {
  const res = await G.save(repo, 'first save')
  assert.equal(res.ok, true, res.error)
  const status = await G.repoStatus(repo)
  assert.deepEqual(status.files, [], 'nothing is different from the last save any more')
  assert.ok(status.head, 'and there is now a save to be sitting on')
})

await checkAsync('with nowhere to send to, no save is singled out as unsent', async () => {
  // The band says "this project has no copy anywhere else" once. Marking every
  // row as well would be the same sentence, repeated per save.
  const status = await G.repoStatus(repo)
  assert.equal(status.hasRemote, false)
  assert.deepEqual(status.unsent, [])
})

await checkAsync('the two halves of a part-picked file are told apart', async () => {
  // Pick one change, then make another. Git's whole point here is that these
  // are two different things, and a pane that showed one number would be lying
  // about what the next save contains.
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n')
  await G.pick(repo, ['a.txt'])
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n')

  const status = await G.repoStatus(repo)
  assert.equal(status.files.length, 1)
  assert.equal(status.files[0].picked, 'M', 'part of it is going into the next save')
  assert.equal(status.files[0].changed, 'M', 'and part of it is not')

  const picked = await G.fileDiff(repo, 'a.txt', { picked: true })
  const notPicked = await G.fileDiff(repo, 'a.txt', {})
  assert.match(picked, /\+two/)
  assert.ok(!/\+three/.test(picked), 'the picked half must not show the change made after picking')
  assert.match(notPicked, /\+three/)
})

await checkAsync('a rename keeps both names', async () => {
  await G.save(repo, 'second save')
  git('mv', 'a.txt', 'b.txt')
  const status = await G.repoStatus(repo)
  const [file] = status.files
  assert.equal(file.repoPath, 'b.txt')
  assert.equal(file.picked, 'R')
  assert.equal(file.from, 'a.txt', 'where it came from, which is the whole content of a rename')
  await G.save(repo, 'third save')
})

await checkAsync('the list of saves comes back newest first, with its shape', async () => {
  const commits = await G.history(repo)
  assert.equal(commits.length, 3)
  assert.equal(commits[0].subject, 'third save')
  assert.equal(commits[2].subject, 'first save')
  assert.equal(commits[2].parents.length, 0, 'the oldest came from nothing')
  assert.equal(commits[0].parents[0], commits[1].sha, 'and each one points at the one before it')
  assert.equal(commits[0].author, 'Test Person')
  assert.ok(commits[0].at > 0)
  assert.ok(commits[0].refs.some((r) => r.kind === 'head' && r.name === 'main'), 'HEAD is where you are')
})

await checkAsync('a message with blank lines in it survives the round trip', async () => {
  // The reason the log format uses its own separators rather than newlines.
  fs.writeFileSync(path.join(repo, 'c.txt'), 'x\n')
  await G.pick(repo, ['c.txt'])
  await G.save(repo, 'subject line\n\nA body with a blank line above it.\n\nAnd another.')
  const [newest] = await G.history(repo)
  assert.equal(newest.subject, 'subject line')
  assert.match(newest.body, /blank line above it/)
  assert.match(newest.body, /And another\./)
})

await checkAsync('starting a line of saves puts you on it, changing nothing else', async () => {
  const before = await G.history(repo)
  const res = await G.startBranch(repo, 'side')
  assert.equal(res.ok, true, res.error)
  const status = await G.repoStatus(repo)
  assert.equal(status.branch, 'side')
  assert.deepEqual((await G.history(repo)).map((c) => c.sha), before.map((c) => c.sha), 'no save was made')
})

await checkAsync('the picture of a real fork and a real merge is two columns wide', async () => {
  fs.writeFileSync(path.join(repo, 'side.txt'), 'side\n')
  await G.pick(repo, ['side.txt'])
  await G.save(repo, 'a save on the side line')

  git('switch', 'main')
  fs.writeFileSync(path.join(repo, 'main.txt'), 'main\n')
  await G.pick(repo, ['main.txt'])
  await G.save(repo, 'a save on the main line')
  git('merge', '--no-ff', 'side', '-m', 'glue the side line back in')

  const commits = await G.history(repo)
  const rows = Graph.layoutGraph(commits)
  assert.equal(commits[0].parents.length, 2, 'the newest save is a join-up save')
  assert.equal(rows[0].out.length, 2, 'so the picture forks below it')
  assert.ok(Graph.graphWidth(rows) >= 2, 'and needs a second column to draw')
  assert.ok(
    rows.some((r) => r.in.length > 1),
    'and somewhere below, the two columns come back together'
  )
})

await checkAsync('branches are listed with which one you are on', async () => {
  const branches = await G.branches(repo)
  const names = branches.map((b) => b.name).sort()
  assert.deepEqual(names, ['main', 'side'])
  const current = branches.find((b) => b.current)
  assert.equal(current.name, 'main')
  assert.equal(branches.every((b) => !b.remote), true, 'none of these are on GitHub')
  assert.ok(branches.every((b) => b.head && b.at > 0))
})

await checkAsync('going to another line of saves is refused rather than destructive', async () => {
  // A file that only exists on one line, changed but not saved, is the case
  // where git protects you — and the case where a client that forced it would
  // lose work. This asserts we do not force it.
  fs.writeFileSync(path.join(repo, 'main.txt'), 'changed and not saved\n')
  const res = await G.goTo(repo, 'side')
  const status = await G.repoStatus(repo)
  if (res.ok) {
    // Git carried the change across, which it does when the file is the same on
    // both lines. Nothing was lost either way, which is the thing under test.
    assert.match(fs.readFileSync(path.join(repo, 'main.txt'), 'utf8'), /changed and not saved/)
    assert.equal(status.branch, 'side')
    git('switch', 'main')
  } else {
    assert.equal(status.branch, 'main', 'a refusal leaves you where you were')
    assert.ok(res.hint, 'and says in plain words what it protected')
  }
})

await checkAsync('a save on any line GitHub has not got is marked, not just the one you are on', async () => {
  // A bare repository standing in for GitHub, so this exercises the real
  // push/track path rather than a fabricated remote.
  // The check above deliberately left an unsaved change behind; it would block
  // the switching this one does.
  git('checkout', '--', '.')
  const bare = path.join(out, 'origin.git')
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { encoding: 'utf8', windowsHide: true })
  git('remote', 'add', 'origin', bare)
  git('switch', 'main')
  git('push', '--quiet', '--set-upstream', 'origin', 'main')

  let status = await G.repoStatus(repo)
  assert.equal(status.hasRemote, true)
  assert.deepEqual(status.unsent, [], 'everything reachable was just sent')

  // One save on a *different* line, which the ahead count for `main` will
  // never mention — and which is exactly as absent from GitHub.
  git('switch', 'side')
  fs.writeFileSync(path.join(repo, 'only-here.txt'), 'x\n')
  await G.pick(repo, ['only-here.txt'])
  await G.save(repo, 'a save on a line nobody sent')
  git('switch', 'main')

  status = await G.repoStatus(repo)
  assert.equal(status.ahead, 0, 'the line you are on is level, so the headline says nothing')
  assert.ok(status.unsent.length > 0, 'but the save on the other line is still only on this machine')
})

await checkAsync('a save that stopped part-way is noticed and reported', async () => {
  // A merge conflict left sitting there: the state where "save" would mean
  // something other than what the button says, so both panes refuse.
  // The check above may have left an unsaved change behind — deliberately, since
  // that is what it was testing — and it would block the switch below.
  git('checkout', '--', '.')
  git('switch', 'side')
  fs.writeFileSync(path.join(repo, 'clash.txt'), 'from the side line\n')
  await G.pick(repo, ['clash.txt'])
  await G.save(repo, 'side version')
  git('switch', 'main')
  fs.writeFileSync(path.join(repo, 'clash.txt'), 'from the main line\n')
  await G.pick(repo, ['clash.txt'])
  await G.save(repo, 'main version')

  try {
    git('merge', 'side')
  } catch {
    /* the conflict is the point */
  }
  const status = await G.repoStatus(repo)
  assert.equal(status.inProgress, 'merge')
  assert.ok(
    status.files.some((f) => f.conflicted),
    'and the file git is asking about is marked as a question, not as a change'
  )
  git('merge', '--abort')
})

// --------------------------------------------- what git says it is doing

check('git\'s progress lines are read into a phase, a percentage and a count', () => {
  const writing = G.parseProgress('Writing objects:  62% (8/13)')
  assert.equal(writing.phase, 'Writing objects')
  assert.equal(writing.plain, 'Uploading', 'and said in words somebody can act on')
  assert.equal(writing.percent, 62)
  assert.equal(writing.current, 8)
  assert.equal(writing.total, 13)
  assert.equal(writing.remote, false)

  // The far end's phases are the same shape with a prefix, and they matter:
  // "it has gone quiet" and "the server is thinking" look identical otherwise.
  const remote = G.parseProgress('remote: Resolving deltas: 100% (4/4), done.')
  assert.equal(remote.remote, true)
  assert.equal(remote.percent, 100)
  assert.match(remote.plain, /other end/)

  // The phases with no total to count against, which is why the bar has an
  // indeterminate state at all.
  const counting = G.parseProgress('Enumerating objects: 13, done.')
  assert.equal(counting.percent, undefined)
  assert.equal(counting.current, 13)
})

check('anything that is not progress is not shown as though it were', () => {
  // A host's banner arrives on the same stream as the progress does, and a bar
  // that put "remote: Welcome to GitLab!" in its label would be reporting a
  // greeting as work.
  for (const line of [
    '',
    'remote: ',
    'remote: Welcome to GitLab!',
    'To https://github.com/you/thing.git',
    '   abc1234..def5678  main -> main',
    'hint: Updates were rejected because the tip of your current branch is behind',
  ]) {
    assert.equal(G.parseProgress(line), null, `treated as progress: ${line}`)
  }
})

// -------------------------------------------------- where the copy lives

check('a remote address is read in all three shapes git accepts', () => {
  // The scp-like one is the reason this is hand-written: `github.com:you/thing`
  // has no scheme and a colon that is not a port, so a URL parser reads the
  // host as `github.com` and the port as `you`, or rejects it outright.
  for (const url of [
    'git@github.com:you/thing.git',
    'ssh://git@github.com/you/thing.git',
    'https://github.com/you/thing.git',
    'https://github.com/you/thing',
  ]) {
    const info = Hosts.readRemote(url)
    assert.ok(info, `unreadable: ${url}`)
    assert.equal(info.host.id, 'github', url)
    assert.equal(info.owner, 'you', url)
    assert.equal(info.repo, 'thing', url)
    assert.equal(info.webUrl, 'https://github.com/you/thing', url)
  }
})

check('a company GitLab is called GitLab, not by its domain', () => {
  // The users every hardcoded "GitHub" was wrong for.
  const info = Hosts.readRemote('git@gitlab.example.com:team/thing.git')
  assert.equal(info.host.id, 'gitlab')
  assert.equal(info.domain, 'gitlab.example.com')
  assert.equal(Hosts.hostLabel(info), 'GitLab')
  assert.equal(info.webUrl, 'https://gitlab.example.com/team/thing')
})

check('a host nobody has heard of is named by its domain rather than guessed at', () => {
  const info = Hosts.readRemote('https://code.someplace.net/me/thing.git')
  assert.equal(info.host.id, 'unknown')
  assert.equal(Hosts.hostLabel(info), 'code.someplace.net')
  assert.equal(Hosts.commitWebUrl(info, 'abc123'), null, 'a link that would 404 is not offered')
  assert.equal(Hosts.hostLabel(null), 'the copy online', 'and with no remote at all, nothing is named')
})

check('a folder on this disk is not mistaken for a host', () => {
  // `C:/code/thing` matches the scp shape exactly, and it is a perfectly good
  // git remote — another folder.
  assert.equal(Hosts.readRemote('C:/code/thing'), null)
  assert.equal(Hosts.readRemote('/home/me/thing.git'), null)
  assert.equal(Hosts.readRemote('   '), null)
})

check('one save has a web address on the hosts that have one', () => {
  const gh = Hosts.readRemote('https://github.com/you/thing.git')
  assert.equal(Hosts.commitWebUrl(gh, 'abc'), 'https://github.com/you/thing/commit/abc')
  const bb = Hosts.readRemote('https://bitbucket.org/you/thing.git')
  assert.equal(Hosts.commitWebUrl(bb, 'abc'), 'https://bitbucket.org/you/thing/commits/abc', 'bitbucket says commits')
})

check('a folder name becomes something a host will accept', () => {
  assert.equal(Hosts.suggestRepoName('C:\\code\\my new thing'), 'my-new-thing')
  assert.equal(Hosts.suggestRepoName('/home/me/thing/'), 'thing')
  assert.equal(Hosts.suggestRepoName(''), 'project')
})

// ------------------------------------------------- cutting a patch down

/** The patch used by the picking checks: two changes in one file, far apart. */
const TWO_CHANGES = [
  'diff --git a/a.txt b/a.txt',
  'index 1111111..2222222 100644',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1,3 +1,4 @@ header()',
  ' one',
  '+the fix',
  ' two',
  ' three',
  '@@ -10,3 +11,4 @@ footer()',
  ' eight',
  '+console.log("stray")',
  ' nine',
  ' ten',
  '',
].join('\n')

check('a patch is split into its file and its blocks', () => {
  const [file] = Patch.parsePatch(TWO_CHANGES)
  assert.equal(file.path, 'a.txt')
  assert.equal(file.oldPath, 'a.txt')
  assert.equal(file.binaryOrEmpty, false)
  assert.equal(file.hunks.length, 2)
  assert.equal(file.hunks[0].newStart, 1)
  assert.equal(file.hunks[1].newStart, 11)
  assert.deepEqual(Patch.hunkCounts(file.hunks[0]), { added: 1, removed: 0 })
  // Every changed line is numbered across the whole file, so a tick names one
  // line and one line only — which "line 2 of the file" could not, since an
  // added and a removed line can share a screen row.
  assert.deepEqual(Patch.hunkLineIndices(file.hunks[0]), [1])
  assert.deepEqual(Patch.hunkLineIndices(file.hunks[1]), [5])
})

check('picking one block leaves the other out of the patch entirely', () => {
  const [file] = Patch.parsePatch(TWO_CHANGES)
  const built = Patch.buildPatch(file, [file.hunks[0]], new Set([1]), 'pick')
  assert.match(built, /\+the fix/)
  assert.ok(!/stray/.test(built), 'the block that was not picked is not in the patch at all')
  assert.match(built, /^@@ -1,3 \+1,4 @@ header\(\)$/m, 'and the counts still describe what is there')
  assert.ok(built.endsWith('\n'), 'git apply wants a final newline')
})

check('an unticked removal stays as context when picking, and vanishes when unpicking', () => {
  // The rule the whole file turns on, and the one that is not obvious: a patch
  // whose context does not match what it is applied against is a patch git
  // rejects. Which unticked lines are still *there* depends on the direction.
  const raw = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,3 +1,3 @@',
    ' keep',
    '-gone',
    '+added',
    ' tail',
    '',
  ].join('\n')
  const [file] = Patch.parsePatch(raw)
  assert.equal(file.hunks[0].lines.length, 4, 'the newline the patch ends with is not a line of it')

  // Tick only the addition — ' keep' is 0, '-gone' is 1, '+added' is 2.
  const added = file.hunks[0].lines.find((l) => l.kind === 'add').index
  const picking = Patch.buildPatch(file, file.hunks, new Set([added]), 'pick')
  assert.match(picking, /^ gone$/m, 'picking: the removal is still in the file, so it is context')
  assert.match(picking, /^\+added$/m)
  assert.match(picking, /^@@ -1,3 \+1,4 @@/m, 'three lines in, four out')

  const unpicking = Patch.buildPatch(file, file.hunks, new Set([added]), 'unpick')
  assert.ok(!/^[ -]gone$/m.test(unpicking), 'unpicking: the removal already happened, so it is not there')
  assert.match(unpicking, /^\+added$/m)
  assert.match(unpicking, /^@@ -1,2 \+1,3 @@/m)
})

check('a selection with nothing changed in it builds no patch at all', () => {
  const [file] = Patch.parsePatch(TWO_CHANGES)
  assert.equal(Patch.buildPatch(file, file.hunks, new Set(), 'pick'), null)
})

check('a binary file is reported as having nothing to tick', () => {
  const raw = [
    'diff --git a/logo.png b/logo.png',
    'index 1111111..2222222 100644',
    'Binary files a/logo.png and b/logo.png differ',
    '',
  ].join('\n')
  const [file] = Patch.parsePatch(raw)
  assert.equal(file.binaryOrEmpty, true)
  assert.equal(file.hunks.length, 0)
})

// -------------------------------------------- the new operations, for real

const repo2 = path.join(out, 'repo2')
fs.mkdirSync(repo2)
const git2 = (...args) =>
  execFileSync('git', args, { cwd: repo2, encoding: 'utf8', windowsHide: true }).trim()

await checkAsync('an untracked folder can be started, and only then', async () => {
  const res = await G.initRepo(repo2)
  assert.equal(res.ok, true, res.error)
  const status = await G.repoStatus(repo2)
  assert.ok(status.root, 'git is watching it now')
  assert.equal(status.lastSave, undefined, 'and there is nothing saved in it yet')

  const again = await G.initRepo(repo2)
  assert.equal(again.ok, false, 'a folder already tracked is not tracked twice')
  assert.match(again.hint, /already/)
})

git2('config', 'user.email', 'test@example.com')
git2('config', 'user.name', 'Test Person')
git2('config', 'commit.gpgsign', 'false')

const lines = (...values) => values.join('\n') + '\n'
const fileIn2 = (name) => path.join(repo2, name)

await checkAsync('one block of a file can go into a save while the rest stays out', async () => {
  fs.writeFileSync(fileIn2('a.txt'), lines('one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'))
  await G.pick(repo2, ['a.txt'])
  await G.save(repo2, 'the starting point')

  // A fix near the top and a stray line near the bottom: the exact case the
  // file-sized unit cannot express.
  fs.writeFileSync(
    fileIn2('a.txt'),
    lines('one', 'the fix', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'console.log("stray")', 'nine', 'ten')
  )

  const raw = await G.fileDiff(repo2, 'a.txt', {})
  const [file] = Patch.parsePatch(raw)
  assert.equal(file.hunks.length, 2, 'far enough apart to be two blocks')

  const built = Patch.buildPatch(file, [file.hunks[0]], new Set(Patch.hunkLineIndices(file.hunks[0])), 'pick')
  const res = await G.applyLines(repo2, built, 'pick')
  assert.equal(res.ok, true, res.error)

  const picked = await G.fileDiff(repo2, 'a.txt', { picked: true })
  assert.match(picked, /\+the fix/)
  assert.ok(!/stray/.test(picked), 'the stray line is not going into this save')

  const left = await G.fileDiff(repo2, 'a.txt', {})
  assert.match(left, /stray/, 'and it is still sitting there, changed and not picked')

  // The file on disk is untouched by either half — the property that makes
  // this safe enough to offer at all.
  assert.match(fs.readFileSync(fileIn2('a.txt'), 'utf8'), /console\.log\("stray"\)/)
})

await checkAsync('the same block can be taken back out again', async () => {
  const raw = await G.fileDiff(repo2, 'a.txt', { picked: true })
  const [file] = Patch.parsePatch(raw)
  const built = Patch.buildPatch(file, file.hunks, new Set(Patch.hunkLineIndices(file.hunks[0])), 'unpick')
  const res = await G.applyLines(repo2, built, 'unpick')
  assert.equal(res.ok, true, res.error)

  const status = await G.repoStatus(repo2)
  assert.equal(status.files[0].picked, '', 'nothing is picked any more')
  assert.match(fs.readFileSync(fileIn2('a.txt'), 'utf8'), /the fix/, 'and the file still has both changes')
})

await checkAsync('undoing the last save keeps every file exactly as it is', async () => {
  await G.pick(repo2, ['a.txt'])
  await G.save(repo2, 'a save to take back')
  const before = fs.readFileSync(fileIn2('a.txt'), 'utf8')

  const status = await G.repoStatus(repo2)
  assert.equal(status.lastSave.subject, 'a save to take back', 'the save is named, so the button can say which')

  const res = await G.undoLastSave(repo2)
  assert.equal(res.ok, true, res.error)

  assert.equal(fs.readFileSync(fileIn2('a.txt'), 'utf8'), before, 'not one character of the file changed')
  const after = await G.repoStatus(repo2)
  assert.equal(after.lastSave.subject, 'the starting point', 'the save is gone')
  assert.equal(after.files[0].picked, 'M', 'and what it held is picked again, ready to be saved differently')
})

await checkAsync('adding to the last save makes one save rather than two', async () => {
  const countBefore = (await G.history(repo2)).length
  const res = await G.amend(repo2, 'the fix, and the stray line')
  assert.equal(res.ok, true, res.error)
  const commits = await G.history(repo2)
  assert.equal(commits.length, countBefore, 'no new save was added')
  assert.equal(commits[0].subject, 'the fix, and the stray line')
})

await checkAsync('a save that has been sent can be neither undone nor added to', async () => {
  const bare = path.join(out, 'origin2.git')
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { encoding: 'utf8', windowsHide: true })
  git2('remote', 'add', 'origin', bare)
  git2('push', '--quiet', '--set-upstream', 'origin', 'main')

  const undo = await G.undoLastSave(repo2)
  assert.equal(undo.ok, false, 'rewriting something somebody else may have is where this pane stops')
  assert.match(undo.hint, /already/)

  const add = await G.amend(repo2, 'nope')
  assert.equal(add.ok, false)
  assert.match(add.hint, /already/)
})

await checkAsync('undoing what a save did makes a new save rather than removing it', async () => {
  // The undo that is safe at any age, which is why it is the one offered on
  // every row of the history rather than on only the newest.
  const before = await G.history(repo2)
  const target = before[0]
  const res = await G.revertSave(repo2, target.sha)
  assert.equal(res.ok, true, res.error)

  const after = await G.history(repo2)
  assert.equal(after.length, before.length + 1, 'a save was added, not taken away')
  assert.ok(after.some((c) => c.sha === target.sha), 'and the one it undid is still there')
  assert.match(after[0].subject, /Revert/)
})

await checkAsync('a name can be put on a save, and not silently moved off another', async () => {
  const [newest] = await G.history(repo2)
  const res = await G.addTag(repo2, newest.sha, 'v1.0')
  assert.equal(res.ok, true, res.error)
  assert.match(git2('tag', '--list'), /v1\.0/)

  const again = await G.addTag(repo2, newest.parents[0], 'v1.0')
  assert.equal(again.ok, false, 'a name already in use is a question, not something to overwrite')
})

await checkAsync('the list of saves can be narrowed without breaking on a filter nobody matches', async () => {
  // A save of its own, on a file nothing else touches, so the path filter has
  // something to exclude rather than trivially matching everything.
  fs.writeFileSync(fileIn2('notes.md'), '# notes\n')
  await G.pick(repo2, ['notes.md'])
  await G.save(repo2, 'a distinctive message about pelicans')

  const all = await G.history(repo2)
  assert.ok(all.length >= 3, `expected a few saves, got ${all.length}`)

  const byMessage = await G.history(repo2, 400, { text: 'pelicans' })
  assert.equal(byMessage.length, 1)
  assert.equal(byMessage[0].subject, 'a distinctive message about pelicans')

  const byAuthor = await G.history(repo2, 400, { author: 'Test Person' })
  assert.equal(byAuthor.length, all.length, 'one person made all of them')

  const byPath = await G.history(repo2, 400, { path: 'notes.md' })
  assert.equal(byPath.length, 1, 'only the one save that touched it')
  assert.equal(byPath[0].subject, 'a distinctive message about pelicans')

  // `-S`: when did this text start or stop appearing in the code. The question
  // no amount of reading save messages will answer.
  const byContent = await G.history(repo2, 400, { content: 'console.log' })
  assert.ok(byContent.length >= 1, 'the save that introduced it is found by the code, not by its message')

  const nothing = await G.history(repo2, 400, { text: 'a phrase nobody wrote' })
  assert.deepEqual(nothing, [], 'and no match is an empty list rather than a failure')
})

await checkAsync('picking says which file it is on, as it goes', async () => {
  // The only per-file progress any of these operations can offer, and the one
  // that matters when an agent has just rewritten forty files.
  const seen = []
  G.onGitProgress((e) => seen.push(e))
  try {
    fs.writeFileSync(fileIn2('p1.txt'), 'one\n')
    fs.writeFileSync(fileIn2('p2.txt'), 'two\n')
    const res = await G.pick(repo2, [])
    assert.equal(res.ok, true, res.error)
  } finally {
    G.onGitProgress(null)
  }

  const files = seen.filter((e) => e.op === 'pick' && e.file).map((e) => e.file)
  assert.ok(files.includes('p1.txt'), `expected p1.txt among ${JSON.stringify(files)}`)
  assert.ok(files.includes('p2.txt'))
  assert.ok(
    seen.some((e) => e.done),
    'and the operation says when it is over, so the bar can go away'
  )
  await G.save(repo2, 'two more files')
})

await checkAsync('sending reports git\'s own phases while it is sending', async () => {
  // Against the bare repository standing in for a host. A local push is fast,
  // but it still goes through the same phases and prints the same lines — which
  // is the thing under test: that `--progress` is passed, that stderr is split
  // on carriage returns, and that the phases reach the sink at all.
  const seen = []
  G.onGitProgress((e) => seen.push(e))
  let res
  try {
    res = await G.send(repo2)
  } finally {
    G.onGitProgress(null)
  }
  assert.equal(res.ok, true, res.error)

  const phases = seen.filter((e) => e.op === 'send' && e.phase)
  assert.ok(phases.length > 0, 'a push that reports nothing is a frozen window')
  assert.ok(
    phases.every((e) => e.plain && e.cwd),
    'every report says what it is in plain words, and which folder it is about'
  )
  assert.equal(seen[seen.length - 1].done, true, 'the last word is that it has finished')
})

await checkAsync('pointing a project at a copy online refuses to move one already set', async () => {
  const res = await G.setOrigin(repo2, 'https://github.com/someone/else.git')
  assert.equal(res.ok, false, 'repointing by accident sends the next push somewhere forgotten')
  assert.match(res.hint, /already points at/)
})

// ----------------------------------------------- the message, drafted for you

// A repository of its own, because these checks care about exactly which files
// are picked, and the two above have been picked over by thirty other checks.
const repo3 = path.join(out, 'repo3')
fs.mkdirSync(repo3)
const git3 = (...args) =>
  execFileSync('git', args, { cwd: repo3, encoding: 'utf8', windowsHide: true }).trim()

git3('init', '--initial-branch=main')
git3('config', 'user.email', 'test@example.com')
git3('config', 'user.name', 'Test Person')
git3('config', 'commit.gpgsign', 'false')

/** A message as a reader takes it in, with the folding of long lines undone. */
const flat = (message) => message.replace(/\s+/g, ' ')

/** What the pane does: the picked files, and the patch they will be saved as. */
const draftNow = async () => {
  const status = await G.repoStatus(repo3)
  return Draft.draftMessage(status.files, await G.pickedDiff(repo3))
}

const write = (repoPath, text) => {
  const full = path.join(repo3, repoPath)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
}

await checkAsync('nothing picked drafts nothing at all', async () => {
  write('src/one.ts', 'export function one() {}\n')
  assert.equal(await draftNow(), '', 'a message for a save that would be refused is worse than none')
})

await checkAsync('a new file is described by the sentence at the top of it', async () => {
  write(
    'src/one.ts',
    ['/**', ' * The one thing this file is for.', ' */', 'export function one() {}', ''].join('\n')
  )
  await G.pick(repo3, ['src/one.ts'])
  const [subject, blank, ...body] = (await draftNow()).split('\n')
  assert.equal(subject, 'add one.ts: the one thing this file is for')
  assert.equal(blank, '', 'a subject and a body are separated by a blank line, as git expects')
  assert.deepEqual(body, ['- one'], 'and it still says what the file now holds')
})

await checkAsync('a changed file that is not picked stays out of the message', async () => {
  write('src/two.ts', 'export function two() {}\n')
  const message = await draftNow()
  assert.equal(message.includes('two'), false, 'the message describes the save, not the folder')
})

await checkAsync('several files each say what they now hold, biggest first', async () => {
  write('src/one.ts', `export function one() {}\n${'// filler\n'.repeat(20)}`)
  write('src/deep/three.ts', 'export const three = 3\n')
  await G.pick(repo3, ['src/one.ts', 'src/two.ts', 'src/deep/three.ts'])
  const lines = (await draftNow()).split('\n')
  assert.equal(lines[0], 'add one.ts: one (+2 more files)', 'the headline is a name, not a count')
  assert.equal(lines[2], '- add one.ts (+21 -0): one', 'the biggest change is the first line')
  assert.equal(
    lines.some((l) => l === '- add deep/three.ts (+1 -0): three'),
    true,
    'paths are shortened against the folder the subject already named'
  )
})

await checkAsync('a method added to a class that already existed is named', async () => {
  git3('commit', '-m', 'first')
  write(
    'src/pane.ts',
    ['export class Pane {', '  private async draft(): Promise<void> {', '  }', '}', ''].join('\n')
  )
  await G.pick(repo3, ['src/pane.ts'])
  git3('commit', '-m', 'a class')
  write(
    'src/pane.ts',
    [
      'export class Pane {',
      '  private async draft(): Promise<void> {',
      '    if (this.busy()) {',
      '    }',
      '  }',
      '  private clearMessage(): void {',
      '  }',
      '}',
      '',
    ].join('\n')
  )
  await G.pick(repo3, ['src/pane.ts'])
  const message = await draftNow()
  assert.equal(
    flat(message).includes('clearMessage'),
    true,
    'nothing new is exported, so a reader that only knew about exports said nothing at all'
  )
  assert.equal(message.includes('if'), false, 'a call with a brace after it is not a definition')
})

await checkAsync('a patch that adds tests is described by their names', async () => {
  git3('commit', '-m', 'the method')
  write(
    'tests/thing.test.mjs',
    [
      "check('a rename says both names', () => {})",
      "check('a delete is named by the side it has', () => {})",
      "check('an apostrophe in git's own words survives', () => {})",
      '',
    ].join('\n')
  )
  await G.pick(repo3, ['tests/thing.test.mjs'])
  const message = await draftNow()
  assert.equal(flat(message).includes('3 new checks'), true)
  assert.equal(
    flat(message).includes('"a rename says both names"'),
    true,
    'a test name is already a sentence about behaviour, and worth quoting as one'
  )
  assert.equal(
    flat(message).includes('"a delete is named by the side it has"'),
    true,
    'the second is quoted too, and the rest are the count'
  )
})

await checkAsync('a dependency that appeared is named as one', async () => {
  git3('commit', '-m', 'the tests')
  write('package.json', '{\n  "version": "1.2.0",\n  "dependencies": {}\n}\n')
  await G.pick(repo3, ['package.json'])
  git3('commit', '-m', 'a manifest')
  write(
    'package.json',
    '{\n  "version": "1.2.1",\n  "dependencies": {\n    "left-pad": "^1.3.0"\n  }\n}\n'
  )
  await G.pick(repo3, ['package.json'])
  const [subject, , ...body] = (await draftNow()).split('\n')
  assert.equal(subject, 'version 1.2.1', 'a bump is the one change whose message is just a number')
  assert.deepEqual(
    body,
    ['- adds left-pad'],
    'the version field is version-shaped too, and is not itself a dependency'
  )
})

await checkAsync('a rename says both names and does not invent a change', async () => {
  git3('commit', '-m', 'a dependency')
  git3('mv', 'src/two.ts', 'src/five.ts')
  const message = await draftNow()
  assert.equal(message, 'rename src/two.ts to src/five.ts')
  assert.equal(message.includes(': two'), false, 'a name that only moved is not a name that arrived')
})

await checkAsync('a mixture of kinds is described as an update', async () => {
  git3('commit', '-m', 'a rename')
  write('src/one.ts', 'export function one() {}\nexport function six() {}\n')
  fs.rmSync(path.join(repo3, 'src/five.ts'))
  await G.pick(repo3, ['src/one.ts', 'src/five.ts'])
  const lines = (await draftNow()).split('\n')
  assert.equal(lines[0].startsWith('update one.ts: six'), true, 'the name that arrived is the headline')
  assert.equal(
    lines.some((l) => l.startsWith('- remove five.ts')),
    true,
    "git's D is a removal in words"
  )
})

check('a file is described by what it exports, not by its private helpers', () => {
  // The helper is written above the export, which is the ordinary way round and
  // the case a first-match-wins reading gets wrong every time.
  const diff = [
    'diff --git a/src/thing.ts b/src/thing.ts',
    '--- a/src/thing.ts',
    '+++ b/src/thing.ts',
    '@@ -0,0 +1,3 @@',
    '+function truncate(value) {}',
    '+',
    '+export function draftMessage() {}',
  ].join('\n')
  assert.deepEqual(Draft.readDiff(diff).get('src/thing.ts').adds, ['draftMessage'])
})

check('a patch with nothing exported is still described by a name', () => {
  const diff = [
    'diff --git a/tools/clean.mjs b/tools/clean.mjs',
    '--- a/tools/clean.mjs',
    '+++ b/tools/clean.mjs',
    '@@ -1,0 +1,1 @@',
    '+function sweep() {}',
  ].join('\n')
  assert.deepEqual(Draft.readDiff(diff).get('tools/clean.mjs').adds, ['sweep'])
})

check('the sentence at the top is only read from a file that is new', () => {
  // The same doc comment, arriving in the middle of a file that already exists.
  const diff = [
    'diff --git a/src/thing.ts b/src/thing.ts',
    '--- a/src/thing.ts',
    '+++ b/src/thing.ts',
    '@@ -40,0 +41,3 @@',
    '+/**',
    '+ * What this one helper does.',
    '+ */',
  ].join('\n')
  assert.equal(
    Draft.readDiff(diff).get('src/thing.ts').purpose,
    '',
    'a comment forty lines in is about the lines around it, not about the file'
  )
})

check('the patch is split per file, and a delete is named by the side it has', () => {
  const diff = [
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-one',
    '-two',
    'diff --git a/logo.png b/logo.png',
    'Binary files a/logo.png and b/logo.png differ',
  ].join('\n')
  const parsed = Draft.readDiff(diff)
  assert.equal(parsed.get('gone.txt').minus, 2, 'a file with no +++ path is still a file')
  assert.equal(parsed.get('gone.txt').plus, 0)
  assert.equal(parsed.get('logo.png').binary, true, 'counting lines in a PNG would be a lie')
})

check('a long line is folded where git log can read it', () => {
  const names = Array.from({ length: 8 }, (_, i) => `+export function name${i}Long() {}`)
  const diff = [
    'diff --git a/src/wide.ts b/src/wide.ts',
    '--- a/src/wide.ts',
    '+++ b/src/wide.ts',
    '@@ -0,0 +1,8 @@',
    ...names,
    'diff --git a/src/other.ts b/src/other.ts',
    '--- a/src/other.ts',
    '+++ b/src/other.ts',
    '@@ -1,0 +1,1 @@',
    '+export const other = 1',
  ].join('\n')
  const files = [
    { repoPath: 'src/wide.ts', path: '', picked: 'A', changed: '', untracked: false, conflicted: false },
    { repoPath: 'src/other.ts', path: '', picked: 'A', changed: '', untracked: false, conflicted: false },
  ]
  const lines = Draft.draftMessage(files, diff).split('\n')
  assert.ok(
    lines.every((line) => line.length <= 72),
    `a body line ran past what a terminal shows: ${lines.find((l) => l.length > 72)}`
  )
  assert.equal(
    lines.some((line) => line.startsWith('  ')),
    true,
    'a folded line continues under the text of its bullet, not under the dash'
  )
})

// ------------------------------------------------------------------ sizes
//
// How big a save and a push are, before either is made. Against a real git for
// the same reason as everything above: the figures come from what git says an
// object weighs, and a fake would only agree with this file's guess.
console.log('Sizes')

check('git progress quantities are read in bytes', () => {
  assert.equal(Size.parseGitQuantity('512', 'bytes'), 512)
  assert.equal(Size.parseGitQuantity('1.50', 'KiB'), 1536)
  assert.equal(Size.parseGitQuantity('2.00', 'MiB'), 2 * 1024 * 1024)
  assert.equal(Size.parseGitQuantity('3', 'furlongs'), undefined, 'an unknown unit is unknown, not zero')
})

check('sizes read the way the file tree reads them', () => {
  assert.equal(Size.formatSize(0), '0 B')
  assert.equal(Size.formatSize(812), '812 B')
  assert.equal(Size.formatSize(4300), '4.2 KB')
  assert.equal(Size.formatSize(37 * 1024 * 1024), '37 MB')
})

check('an upload line carries how much has moved and how fast', () => {
  const line = G.parseProgress('Writing objects:  46% (6/13), 1.20 MiB | 1.10 MiB/s')
  assert.equal(line.current, 6)
  assert.equal(line.total, 13)
  assert.equal(line.bytes, 1.2 * 1024 * 1024)
  assert.equal(line.rate, 1.1 * 1024 * 1024)
})

check('the last upload line, with no speed, still carries the amount', () => {
  const line = G.parseProgress('Writing objects: 100% (13/13), 3.41 MiB | 2.02 MiB/s, done.')
  assert.equal(line.bytes, 3.41 * 1024 * 1024)
  const bare = G.parseProgress('Writing objects: 100% (3/3), 290 bytes, done.')
  assert.equal(bare.bytes, 290)
  assert.equal(bare.rate, undefined)
})

check('a phase that moves no data parses exactly as it always did', () => {
  const line = G.parseProgress('Counting objects: 100% (25/25), done.')
  assert.equal(line.total, 25)
  assert.equal(line.bytes, undefined)
})

const sized = path.join(out, 'sized')
fs.mkdirSync(sized)
const sgit = (...args) =>
  execFileSync('git', args, { cwd: sized, encoding: 'utf8', windowsHide: true }).trim()
sgit('init', '--initial-branch=main')
sgit('config', 'user.email', 'test@example.com')
sgit('config', 'user.name', 'Test Person')
sgit('config', 'commit.gpgsign', 'false')
const fileIn = (name) => (status) => status.files.find((f) => f.repoPath === name)

await checkAsync('a changed file carries its size on disk', async () => {
  fs.writeFileSync(path.join(sized, 'kept.txt'), 'x'.repeat(1000))
  const status = await G.repoStatus(sized)
  assert.equal(fileIn('kept.txt')(status).size, 1000)
})

// The case that needs two figures: pick a file, then keep editing it. The save
// holds what was picked, so the "staged" row must say that size, not the disk's.
await checkAsync('a file picked then edited is two sizes, and the save holds the picked one', async () => {
  fs.writeFileSync(path.join(sized, 'edited.txt'), 'a'.repeat(300))
  await G.pick(sized, ['edited.txt'])
  fs.writeFileSync(path.join(sized, 'edited.txt'), 'a'.repeat(900))
  const file = fileIn('edited.txt')(await G.repoStatus(sized))
  assert.equal(file.pickedSize, 300)
  assert.equal(file.size, 900)
  assert.equal(Size.sizeOn(file, 'picked'), 300)
  assert.equal(Size.sizeOn(file, 'changed'), 900)
})

// The folder someone adds by accident is full of ignored build output. Counting
// what is on disk would report all of it; `git add` would take none of it.
await checkAsync('a new folder is sized by what git would add, ignored files left out', async () => {
  fs.mkdirSync(path.join(sized, 'newdir'))
  fs.writeFileSync(path.join(sized, 'newdir', 'real.txt'), 'r'.repeat(200))
  fs.writeFileSync(path.join(sized, 'newdir', 'huge.log'), 'l'.repeat(50_000))
  fs.writeFileSync(path.join(sized, '.gitignore'), '*.log\n')
  const folder = fileIn('newdir/')(await G.repoStatus(sized))
  assert.ok(folder, 'git lists an untracked folder as one line')
  assert.equal(folder.size, 200)
  assert.ok(!folder.sizeAtLeast)
})

await checkAsync('a deleted file adds nothing', async () => {
  await G.pick(sized, [])
  await G.save(sized, 'first')
  fs.rmSync(path.join(sized, 'kept.txt'))
  let file = fileIn('kept.txt')(await G.repoStatus(sized))
  assert.equal(file.size, 0)
  await G.pick(sized, ['kept.txt'])
  file = fileIn('kept.txt')(await G.repoStatus(sized))
  assert.equal(file.pickedSize, 0)
  await G.save(sized, 'removed one')
})

check('by size puts the biggest first, unknown sizes last, ties by path', () => {
  const f = (repoPath, size, pickedSize) => ({
    repoPath, path: `/${repoPath}`, picked: pickedSize === undefined ? '' : 'M', changed: 'M',
    untracked: false, conflicted: false, size, pickedSize,
  })
  const files = [f('a.txt', 10), f('b.txt', undefined), f('c.txt', 500), f('d.txt', 10), f('e.txt', 0)]
  assert.deepEqual(
    Size.orderFiles(files, 'changed', 'size').map((x) => x.repoPath),
    ['c.txt', 'a.txt', 'd.txt', 'e.txt', 'b.txt']
  )
  // By name is git's order untouched — the same array, not a re-sort of it.
  assert.equal(Size.orderFiles(files, 'changed', 'name'), files)
  // A picked row ranks by what the save will hold, not by the file on disk.
  const picked = [f('small-now.txt', 1, 900), f('big-now.txt', 800, 2)]
  assert.deepEqual(
    Size.orderFiles(picked, 'picked', 'size').map((x) => x.repoPath),
    ['small-now.txt', 'big-now.txt']
  )
})

check('a group total adds its files and says when any is only a floor', () => {
  const files = [
    { repoPath: 'a', path: '/a', picked: 'M', changed: '', untracked: false, conflicted: false, size: 10, pickedSize: 5 },
    { repoPath: 'b/', path: '/b', picked: '', changed: '?', untracked: true, conflicted: false, size: 20, sizeAtLeast: true },
  ]
  assert.deepEqual(Size.totalOf(files, 'picked'), { bytes: 25, known: 2, atLeast: true })
})

await checkAsync('a push is weighed before it is made: saves, files and bytes', async () => {
  const bare = path.join(out, 'sized-origin.git')
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { encoding: 'utf8', windowsHide: true })
  sgit('remote', 'add', 'origin', bare)
  sgit('push', '--quiet', '--set-upstream', 'origin', 'main')
  assert.deepEqual(
    await G.sendSize(sized),
    { saves: 0, files: 0, bytes: 0, upload: 0, objects: 0 },
    'a level branch has nothing to send'
  )

  fs.writeFileSync(path.join(sized, 'one.bin'), 'a'.repeat(4000))
  fs.writeFileSync(path.join(sized, 'two.bin'), 'b'.repeat(6000))
  await G.pick(sized, ['one.bin', 'two.bin'])
  await G.save(sized, 'two files')
  fs.writeFileSync(path.join(sized, 'one.bin'), 'c'.repeat(8000))
  await G.pick(sized, ['one.bin'])
  await G.save(sized, 'one of them again')

  const size = await G.sendSize(sized)
  assert.equal(size.saves, 2)
  // One file in two saves is still one file, but both versions are sent.
  assert.equal(size.files, 2)
  assert.equal(size.bytes, 4000 + 6000 + 8000)
  assert.deepEqual(size.largest, { path: 'one.bin', bytes: 8000 })
  assert.ok(size.upload > 0 && size.upload < size.bytes, 'the upload is compressed contents, and these compress')
  assert.ok(size.objects >= size.saves + 3, 'every save, every version and every folder listing is an object')
})

await checkAsync('once pushed, there is nothing left to weigh', async () => {
  const res = await G.send(sized)
  assert.ok(res.ok, res.error)
  const size = await G.sendSize(sized)
  assert.equal(size.saves, 0)
  assert.equal(size.bytes, 0)
})

// ------------------------------------------------------------------- stop
//
// A push that is taking too long, stopped, and the save taken back so the
// files can be picked differently. The remote here is git's `ext::` transport
// running `sleep`: a server that accepts the connection and then never says a
// word, which is exactly what a push stuck on a bad connection looks like from
// this side.
console.log('Stopping')

const stuck = path.join(out, 'stuck')
fs.mkdirSync(stuck)
const kgit = (...args) =>
  execFileSync('git', args, { cwd: stuck, encoding: 'utf8', windowsHide: true }).trim()
kgit('init', '--initial-branch=main')
kgit('config', 'user.email', 'test@example.com')
kgit('config', 'user.name', 'Test Person')
kgit('config', 'commit.gpgsign', 'false')
kgit('config', 'protocol.ext.allow', 'always')
// A duration nothing else on the machine uses, so the check below can find
// exactly this process and no other, another run of these tests included.
const HANG = `sleep ${1_000_000 + process.pid}`
// `ext::` splits on spaces itself, so no shell and no quoting: the command and
// its argument are the two words.
kgit('remote', 'add', 'origin', `ext::${HANG}`)
const hangRunning = () => {
  try {
    if (process.platform === 'win32') {
      // Not counting this PowerShell, whose own command line names it too.
      const ps = `@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${HANG}*' }).Count`
      return Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim()) > 0
    }
    return execFileSync('pgrep', ['-f', HANG], { encoding: 'utf8' }).trim().length > 0
  } catch {
    return false
  }
}

await checkAsync('with nothing running, Stop has nothing to stop', async () => {
  assert.equal(await G.stopOperation(stuck), false)
})

await checkAsync('a push that hangs can be stopped, and says so rather than failing', async () => {
  fs.writeFileSync(path.join(stuck, 'first.txt'), 'first\n')
  await G.pick(stuck, ['first.txt'])
  await G.save(stuck, 'first')
  fs.writeFileSync(path.join(stuck, 'wrong.txt'), 'meant to leave this out\n')
  await G.pick(stuck, ['wrong.txt'])
  await G.save(stuck, 'too much in this one')

  const pushing = G.send(stuck)
  // Until git is connected and waiting on the far end, however long that takes.
  for (let i = 0; i < 100 && !hangRunning(); i++) await new Promise((r) => setTimeout(r, 100))
  const started = Date.now()
  assert.equal(await G.stopOperation(stuck), true, 'the push was running, so there was something to stop')
  // Raced against a deadline rather than awaited bare. If Stop killed git but
  // not the helper it started, the helper keeps git's pipes open and the push
  // never settles at all — which should fail here, not hang the suite.
  const res = await Promise.race([
    pushing,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('the push never ended after Stop — a helper is holding it open')), 10_000)
    ),
  ])

  assert.equal(res.ok, false)
  assert.equal(res.stopped, true)
  assert.match(res.hint, /Nothing was sent/)
  assert.ok(Date.now() - started < 10_000, 'it ended when stopped, not at the two-minute network timeout')
})

await checkAsync('stopping ends the connection helper too, not just git', async () => {
  // The transport's own process is what holds a stuck connection open.
  // Killing git alone would leave it running — and, on Windows, holding this
  // folder so the next run cannot clear it.
  for (let i = 0; i < 20 && hangRunning(); i++) await new Promise((r) => setTimeout(r, 300))
  assert.equal(hangRunning(), false, `"${HANG}" is still running after Stop`)
})

await checkAsync('after a stopped push the last save can be taken back, files kept and picked', async () => {
  let status = await G.repoStatus(stuck)
  assert.equal(status.lastSave.subject, 'too much in this one')
  const res = await G.undoLastSave(stuck)
  assert.ok(res.ok, res.error)

  status = await G.repoStatus(stuck)
  assert.equal(status.lastSave.subject, 'first', 'the save is gone')
  const wrong = status.files.find((f) => f.repoPath === 'wrong.txt')
  assert.ok(wrong, 'the file is still here')
  assert.equal(wrong.picked, 'A', 'and still picked, ready to be picked differently')
  assert.ok(fs.existsSync(path.join(stuck, 'wrong.txt')), 'nothing on disk was touched')

  // Picked differently: that file out, and the save made again without it.
  await G.unpick(stuck, ['wrong.txt'])
  status = await G.repoStatus(stuck)
  assert.equal(status.files.find((f) => f.repoPath === 'wrong.txt').picked, '')
})

// ---------------------------------------------------- what bringing in would do

await checkAsync('before bringing in, the files it changes and the ones you changed too are named', async () => {
  const origin = path.join(out, 'incoming-origin.git')
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
  execFileSync('git', ['init', '--bare', '--initial-branch=main', origin], { encoding: 'utf8', windowsHide: true })
  const clone = (name) => {
    const dir = path.join(out, name)
    execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, dir], { encoding: 'utf8', windowsHide: true })
    run(dir, 'config', 'user.email', 'test@example.com')
    run(dir, 'config', 'user.name', 'Test Person')
    run(dir, 'config', 'commit.gpgsign', 'false')
    return dir
  }
  const here = clone('incoming-here')
  run(here, 'checkout', '-q', '-b', 'main')
  for (const f of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) fs.writeFileSync(path.join(here, f), `${f}\n`)
  run(here, 'add', '.')
  run(here, 'commit', '-q', '-m', 'start')
  run(here, 'push', '-q', '-u', 'origin', 'main')

  // The other machine changes three files and sends them.
  const there = clone('incoming-there')
  for (const f of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(there, f), `${f} from there\n`)
  run(there, 'commit', '-q', '-am', 'there')
  run(there, 'push', '-q', 'origin', 'main')

  // Here: b.txt in a save not sent yet, a.txt changed and not saved, d.txt untouched by them.
  fs.writeFileSync(path.join(here, 'b.txt'), 'b here\n')
  run(here, 'commit', '-q', '-am', 'here')
  fs.writeFileSync(path.join(here, 'a.txt'), 'a here\n')
  fs.writeFileSync(path.join(here, 'd.txt'), 'd here\n')
  run(here, 'fetch', '-q')

  const status = await G.repoStatus(here)
  assert.equal(status.behind, 1)
  assert.deepEqual(status.incomingFiles.map((f) => `${f.change} ${f.repoPath}`).sort(), ['M a.txt', 'M b.txt', 'M c.txt'])
  assert.deepEqual(
    status.bothChanged.map((b) => `${b.repoPath}:${b.here}`).sort(),
    ['a.txt:unsaved', 'b.txt:unsent'],
    'only what both sides touched, and where it is here'
  )

  // Level again: nothing is said.
  run(here, 'checkout', '-q', '--', 'a.txt', 'd.txt')
  run(here, 'pull', '-q', '--rebase', '-X', 'theirs')
  const level = await G.repoStatus(here)
  assert.equal(level.behind, 0)
  assert.equal(level.incomingFiles, undefined)
})

removeOut()
console.log(`\n${passed} checks passed`)
