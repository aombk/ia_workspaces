// End-to-end checks for the control channel: the real CLI talking to the real
// server over a real pipe, with a handler wired the way main.ts wires it.
//
// The unit tests cover the decisions; this covers the plumbing between them,
// which is where `ask` lives. Nothing else in the app holds a connection open
// waiting for a human, so nothing else would have caught a deferred reply that
// never arrives, arrives twice, or arrives out of order.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-control-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })

await build({
  entryPoints: {
    cli: 'src/main/cli.ts',
    controlServer: 'src/main/controlServer.ts',
    agentState: 'src/main/agentState.ts',
    controlSurface: 'src/main/controlSurface.ts',
    jobs: 'src/main/jobs.ts',
    pills: 'src/shared/statusPills.ts',
    messages: 'src/main/agentMessages.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
  external: ['electron'],
})

const { runCli } = await import(`file://${out}/cli.js`)
const { startControlServer } = await import(`file://${out}/controlServer.js`)
const { AgentStateRegistry } = await import(`file://${out}/agentState.js`)
const { buildTree, flattenPanes } = await import(`file://${out}/controlSurface.js`)
const { JobRegistry } = await import(`file://${out}/jobs.js`)
const { PillRegistry } = await import(`file://${out}/pills.js`)
const { MessageQueue } = await import(`file://${out}/messages.js`)

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------- fixtures

const PANE = 'pane-1'
const agents = new AgentStateRegistry(() => {})
const jobs = new JobRegistry(() => {})
const pills = new PillRegistry(() => {})
const mail = new MessageQueue()
const written = []
const state = {
  activeWorkspaceId: 'w1',
  workspaces: [
    {
      id: 'w1',
      name: 'api',
      cwd: 'C:\\api',
      activeTabId: 't1',
      tabs: [{ id: 't1', activePaneId: PANE, panes: [{ id: PANE, cwd: 'C:\\api', shell: 'powershell' }] }],
    },
  ],
}

// What the stand-in for "you" answers when one pane asks to act on another,
// and every question it was asked. See `approveCrossPane` in main.ts.
let approveAnswer = false
const approvals = []
const notified = []
const browsed = []
const screened = []

// The same dispatch main.ts installs, minus the parts that need a live PTY.
const server = startControlServer('test', (req, ctx) => {
  switch (req.method) {
    case 'ping':
      return { ok: true }
    case 'notify':
      notified.push({ title: req.title, body: req.body })
      return { ok: true }
    case 'report-agent':
      return agents.report(req.paneId, req) ? { ok: true } : { ok: false, error: 'rejected' }
    case 'ask':
      return new Promise((resolve) => {
        const requestId = `r${Date.now()}${Math.random()}`
        let settled = false
        const finish = (choice) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({
            ok: true,
            data: {
              choice: choice.id,
              label: choice.label,
              outcome: choice.id ? 'answered' : 'abandoned',
            },
          })
        }
        const timer = setTimeout(() => {
          agents.abandonAsk(PANE, requestId)
          finish({ id: '', label: '' })
        }, req.timeout ?? 120_000)
        ctx.onAbort(() => {
          agents.abandonAsk(PANE, requestId)
          finish({ id: '', label: '' })
        })
        const ok = agents.ask(req.paneId, req.question ?? '', req.choices ?? [], {
          requestId,
          settle: finish,
        })
        if (!ok) {
          clearTimeout(timer)
          settled = true
          resolve({ ok: false, error: 'no answerable choices' })
        }
      })
    case 'answer-agent': {
      const delivered = agents.deliverAnswer(req.paneId, req.choice)
      return delivered
        ? { ok: true, data: { label: delivered.label } }
        : { ok: false, error: 'pane is not waiting on a declared choice' }
    }
    case 'agent-state':
      return { ok: true, data: agents.agentStateFor?.(req.paneId) ?? agents.all() }
    case 'tree':
      return { ok: true, data: buildTree(state, () => true) }
    case 'list-panes': {
      const panes = flattenPanes(buildTree(state, () => true))
      return { ok: true, data: req.paneId ? panes.filter((p) => p.id === req.paneId) : panes }
    }
    case 'send':
      written.push(req.text ?? '')
      return { ok: true }
    case 'send-key':
      written.push(req.key ?? '')
      return { ok: true }
    case 'read-screen':
      return { ok: true, data: { text: 'line one\nline two' } }
    case 'job': {
      if (!req.job) return { ok: false, error: 'no job report' }
      const error = jobs.report(req.paneId, req.job)
      return error ? { ok: false, error } : { ok: true }
    }
    case 'message': {
      const res = mail.queue(req.paneId, { from: ctx.caller, fromLabel: 'builder', text: req.text, at: 1 })
      return 'error' in res ? { ok: false, error: res.error } : { ok: true, data: { waiting: res.count } }
    }
    case 'screen':
      screened.push({ caller: ctx.caller, ...req.screen })
      return { ok: true, data: { window: 'Paint', file: 'C:/s.png', width: 800, height: 600, of: 'Paint' } }
    case 'browser':
      browsed.push({ paneId: req.paneId, ...req.browser })
      return req.browser.action === 'snapshot'
        ? { ok: true, data: { title: 'Shop', url: 'https://shop.test/', elements: ['[1] button "Buy"'] } }
        : { ok: true, data: { url: 'https://shop.test/' } }
    case 'inbox':
      if (req.paneId !== ctx.caller) return { ok: false, error: 'a pane can only read its own messages' }
      return { ok: true, data: { messages: mail.drain(req.paneId) } }
    case 'status': {
      const error = pills.report(req.paneId, req.pill)
      return error ? { ok: false, error } : { ok: true }
    }
  }
  return { ok: false, error: 'unknown method' }
}, async (from, to, method) => {
  approvals.push({ from, to, method })
  return approveAnswer
})

// Wait for the listener; a named pipe binds asynchronously.
await sleep(150)

process.env.IAW_PANE_ID = PANE
process.env.IAW_WORKSPACE_ID = 'w1'
process.env.IAW_PIPE = server.address
process.env.IAW_TOKEN = server.tokenFor(PANE)

// Output capture, attributed by async context rather than by swapping the
// stream around each call. Several of these tests run two CLI calls at once —
// that is the point of them — and a patch installed and torn down per call
// would hand one caller's output to the other, or drop it on the floor.
const capture = new AsyncLocalStorage()
const realWrite = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) }
process.stdout.write = (chunk, ...rest) => {
  const sink = capture.getStore()
  if (!sink) return realWrite.out(chunk, ...rest)
  sink.stdout.push(String(chunk))
  return true
}
process.stderr.write = (chunk, ...rest) => {
  const sink = capture.getStore()
  if (!sink) return realWrite.err(chunk, ...rest)
  sink.stderr.push(String(chunk))
  return true
}

/** Runs the CLI, returning its exit code and what it printed. */
function cli(...argv) {
  const sink = { stdout: [], stderr: [] }
  return capture.run(sink, async () => {
    const code = await runCli(argv, out)
    return { code, stdout: sink.stdout.join(''), stderr: sink.stderr.join('') }
  })
}

const CHOICES = JSON.stringify([
  { id: 'yes', label: 'Yes', key: 'y' },
  { id: 'no', label: 'No', key: 'n', isDefault: true },
])

// ---------------------------------------------------------------------- tests

console.log('Control channel')

await check('ping reaches the server', async () => {
  const res = await cli('ping')
  assert.equal(res.code, 0)
})

await check('an unauthorised caller is refused', async () => {
  const real = process.env.IAW_TOKEN
  process.env.IAW_TOKEN = 'not-the-token'
  const res = await cli('ping')
  process.env.IAW_TOKEN = real
  assert.equal(res.code, 1)
  assert.match(res.stderr, /unauthorized/)
})

console.log('ask')

await check('ask waits, then prints the choice a human picked', async () => {
  const pending = cli('ask', '--question', 'Run it?', '--choices', CHOICES)
  // The CLI has to have reached the server and blocked before the answer goes
  // in, or this would be testing a race rather than the wait.
  await sleep(250)
  assert.equal(agents.snapshot(PANE).state, 'blocked')

  const delivered = agents.deliverAnswer(PANE, 'yes')
  assert.equal(delivered.id, 'yes')

  const res = await pending
  assert.equal(res.code, 0)
  assert.equal(res.stdout.trim(), 'yes')
})

await check('the pane is unblocked once the answer is delivered', () => {
  assert.equal(agents.snapshot(PANE).state, 'idle')
})

await check('--json carries the label and the outcome', async () => {
  const pending = cli('ask', '--question', 'Run it?', '--choices', CHOICES, '--json')
  await sleep(250)
  agents.deliverAnswer(PANE, 'no')
  const res = await pending
  assert.equal(res.code, 0)
  assert.deepEqual(JSON.parse(res.stdout), { choice: 'no', label: 'No', outcome: 'answered' })
})

await check('nobody answering exits 2 with nothing on stdout', async () => {
  const res = await cli('ask', '--question', 'Run it?', '--choices', CHOICES, '--timeout', '0.4')
  assert.equal(res.code, 2)
  assert.equal(res.stdout, '')
  assert.match(res.stderr, /nobody answered/)
  // …and the pane is not left showing a question nobody is waiting on.
  assert.equal(agents.snapshot(PANE).state, 'idle')
})

await check('an ask with no answerable choice is refused outright', async () => {
  const res = await cli('ask', '--question', 'Run it?', '--choices', '[{"id":"x","label":"X"}]')
  assert.equal(res.code, 1)
  assert.match(res.stderr, /no answerable choices/)
})

await check('choices can come from a file, as a hook has to send them', async () => {
  const file = path.join(out, 'choices.json')
  fs.writeFileSync(file, CHOICES)
  const pending = cli('ask', '--question', 'Run it?', '--choices', `@${file}`)
  await sleep(250)
  agents.deliverAnswer(PANE, 'yes')
  assert.equal((await pending).stdout.trim(), 'yes')
})

await check('a second ask displaces the first, and the first still answers', async () => {
  const one = cli('ask', '--question', 'One?', '--choices', CHOICES)
  await sleep(250)
  const two = cli('ask', '--question', 'Two?', '--choices', CHOICES)
  await sleep(250)

  // The displaced caller is owed an answer even though it is not the one on
  // screen any more.
  const first = await one
  assert.equal(first.code, 2)

  assert.equal(agents.snapshot(PANE).blockedReason, 'Two?')
  agents.deliverAnswer(PANE, 'yes')
  assert.equal((await two).stdout.trim(), 'yes')
})

await check('a slow ask does not block another pane\'s call', async () => {
  const pending = cli('ask', '--question', 'Run it?', '--choices', CHOICES, '--timeout', '3')
  await sleep(250)
  // Same connection pool, different request: this must answer immediately
  // rather than queue behind the ask.
  const start = Date.now()
  assert.equal((await cli('ping')).code, 0)
  assert.ok(Date.now() - start < 1500, 'ping waited on the parked ask')

  agents.deliverAnswer(PANE, 'yes')
  await pending
})

console.log('looking around')

await check('tree returns the workspace document', async () => {
  const res = await cli('tree')
  assert.equal(res.code, 0)
  const tree = JSON.parse(res.stdout)
  assert.equal(tree.workspaces[0].name, 'api')
  assert.equal(tree.workspaces[0].tabs[0].panes[0].id, PANE)
})

await check('list-panes narrows to one pane when asked', async () => {
  const all = JSON.parse((await cli('list-panes')).stdout)
  assert.equal(all.length, 1)
  const one = JSON.parse((await cli('list-panes', '--pane', PANE)).stdout)
  assert.equal(one[0].id, PANE)
  const none = JSON.parse((await cli('list-panes', '--pane', 'nope')).stdout)
  assert.equal(none.length, 0)
})

await check('read-screen prints the text as text', async () => {
  const res = await cli('read-screen', '--lines', '50')
  assert.equal(res.code, 0)
  assert.equal(res.stdout, 'line one\nline two\n')
})

await check('send takes its text positionally, and --enter is opt-in', async () => {
  written.length = 0
  await cli('send', 'npm test')
  await cli('send', 'npm test', '--enter')
  assert.deepEqual(written, ['npm test', 'npm test\r'])
})

await check('send-key takes its key positionally', async () => {
  written.length = 0
  await cli('send-key', 'c', '--ctrl')
  assert.deepEqual(written, ['c'])
})

// ------------------------------------------------------------ one pane, another
//
// Every pane used to share one token, and a request merely named the pane it
// was about — so a script in one pane could read another's screen, type into
// it, or approve the agent waiting there, indistinguishable from that pane
// acting on itself. Now each pane's token is its own, and reaching into a
// different pane waits for a person.

await check('a pane cannot pass itself off as another', async () => {
  const own = process.env.IAW_TOKEN
  // The token names its pane; renaming it without the secret breaks the seal.
  process.env.IAW_TOKEN = own.replace(PANE, 'someone-else')
  const res = await cli('ping')
  process.env.IAW_TOKEN = own
  assert.notEqual(res.code, 0)
  assert.match(res.stderr, /unauthorized/)
})

await check('acting on its own pane asks nobody', async () => {
  approvals.length = 0
  const res = await cli('read-screen')
  assert.equal(res.code, 0, res.stderr)
  assert.deepEqual(approvals, [])
})

await check('reading another pane\u2019s screen asks first, and a no is a no', async () => {
  approvals.length = 0
  approveAnswer = false
  const res = await cli('read-screen', '--pane', 'other-pane')
  assert.notEqual(res.code, 0)
  assert.match(res.stderr, /denied/)
  // Asked about exactly this, by the pane the token belongs to — not by
  // whatever the request claimed.
  assert.deepEqual(approvals, [{ from: PANE, to: 'other-pane', method: 'read-screen' }])
})

await check('and with a yes it goes through', async () => {
  approveAnswer = true
  const res = await cli('read-screen', '--pane', 'other-pane')
  assert.equal(res.code, 0, res.stderr)
  assert.match(res.stdout, /line one/)
})

await check('typing and keys into another pane are asked about the same way', async () => {
  approvals.length = 0
  approveAnswer = false
  written.length = 0
  const typed = await cli('send', '--pane', 'other-pane', '--text', 'rm -rf ~')
  const keyed = await cli('send-key', '--pane', 'other-pane', '--key', 'enter')
  assert.notEqual(typed.code, 0)
  assert.notEqual(keyed.code, 0)
  assert.deepEqual(written, [], 'nothing reached the other pane')
  assert.deepEqual(
    approvals.map((a) => a.method),
    ['send', 'send-key']
  )
})

console.log('message')

await check('a message to another pane asks first, then waits for that agent', async () => {
  approvals.length = 0
  approveAnswer = false
  let res = await cli('message', '--pane', 'other-pane', '--text', 'tests are green, go ahead')
  assert.notEqual(res.code, 0)
  assert.equal(mail.count('other-pane'), 0)
  assert.deepEqual(approvals.map((a) => a.method), ['message'])
  approveAnswer = true
  res = await cli('message', '--pane', 'other-pane', '--text', 'tests are green, go ahead')
  assert.equal(res.code, 0, res.stderr)
  assert.match(res.stdout, /queued/)
  assert.equal(mail.count('other-pane'), 1)
  approveAnswer = false
  const stolen = await cli('inbox', '--pane', 'other-pane')
  assert.equal(mail.count('other-pane'), 1, 'another pane cannot take them')
  assert.equal(stolen.stdout, '')
})

await check('a pane may only report for itself: no session, state, pill or notice for another', async () => {
  for (const argv of [
    ['session', '--id', 'forged'],
    ['report-agent', '--blocked', 'x'],
    ['notify', '--title', 't', '--body', 'b'],
    ['status', 'set', '--name', 'n', '--text', 't'],
  ]) {
    const res = await cli(argv[0], '--pane', 'other-pane', ...argv.slice(1))
    assert.equal(res.code, 1, argv.join(' '))
    assert.match(res.stderr, /only report for itself/, argv.join(' '))
  }
  assert.equal(pills.forPane?.('other-pane')?.length ?? 0, 0)
})

await check("the hook prints the block that keeps the agent going, once, and nothing when empty", async () => {
  approveAnswer = true
  await cli('message', '--pane', PANE, '--text', 'rebase onto main first')
  const stop = await cli('inbox', '--hook', 'stop')
  assert.equal(stop.code, 0)
  const parsed = JSON.parse(stop.stdout)
  assert.equal(parsed.decision, 'block')
  assert.match(parsed.reason, /From "builder" \(pane pane-1\):\nrebase onto main first/)
  assert.match(parsed.reason, /iaw message --pane pane-1/)
  const again = await cli('inbox', '--hook', 'stop')
  assert.equal(again.stdout, '', 'handed over once')
  await cli('message', '--pane', PANE, '--text', 'one more')
  const prompt = JSON.parse((await cli('inbox', '--hook', 'prompt')).stdout)
  assert.equal(prompt.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(prompt.hookSpecificOutput.additionalContext, /one more/)
  approveAnswer = false
})

console.log('screen')

await check('screen sends what was asked, with numbers as numbers', async () => {
  const shot = await cli('screen', 'screenshot', '--window', 'Paint', '--out', 's.png')
  assert.match(shot.stdout, /s\.png\n\(800 x 600, Paint/)
  assert.equal((await cli('screen', 'click', '--x', '10', '--y', '20.5', '--double', '--button', 'right')).code, 0)
  assert.equal((await cli('screen', 'drag', '--x', '1', '--y', '2', '--to-x', '3', '--to-y', '4')).code, 0)
  assert.equal((await cli('screen', 'scroll', '--x', '1', '--y', '2', '--dy', '-3')).code, 0)
  const [s, c, d, w] = screened
  assert.equal(s.window, 'Paint')
  assert.ok(path.isAbsolute(s.out))
  assert.deepEqual(c, { caller: PANE, action: 'click', double: true, button: 'right', x: 10, y: 20.5 })
  assert.deepEqual([d.toX, d.toY], [3, 4])
  assert.equal(w.dy, -3)
  assert.match((await cli('screen', 'click', '--x', 'left')).stderr, /--x needs a number/)
  assert.match((await cli('screen', 'dance')).stderr, /screen needs an action/)
})

console.log('browser')

await check('browser drives the browser pane in this workspace, after asking', async () => {
  const tab = state.workspaces[0].tabs[0]
  tab.panes.push({ id: 'web-1', kind: 'browser', cwd: 'C:/api', url: 'https://shop.test/' })
  try {
    approvals.length = 0
    approveAnswer = true
    const snap = await cli('browser', 'snapshot')
    assert.equal(snap.code, 0, snap.stderr)
    assert.equal(snap.stdout, 'Shop\nhttps://shop.test/\n[1] button "Buy"\n')
    assert.deepEqual(approvals.map((a) => [a.to, a.method]), [['web-1', 'browser']], 'found without --pane, and asked about')
    const shot = await cli('browser', 'screenshot', '--out', 'shot.png')
    assert.equal(shot.code, 0, shot.stderr)
    assert.ok(path.isAbsolute(browsed.at(-1).out), 'resolved against this shell, not the app')
    const up = await cli('browser', 'upload', '--ref', '2', '--file', 'a b.zip', 'c.webp', '--file=d.zip', '--drop')
    assert.equal(up.code, 0, up.stderr)
    const sent = browsed.at(-1)
    assert.deepEqual(sent.files.map((f) => path.basename(f)), ['a b.zip', 'c.webp', 'd.zip'], 'every --file, and the paths after one')
    assert.ok(sent.files.every((f) => path.isAbsolute(f)), 'resolved against this shell')
    assert.equal(sent.drop, true)
    assert.equal(sent.ref, '2')
    assert.equal((await cli('browser', 'drag', '--ref', '3', '--to-ref', '5')).code, 0)
    assert.deepEqual([browsed.at(-1).ref, browsed.at(-1).toRef], ['3', '5'])
    assert.equal((await cli('browser', 'scroll', '--dy', '-400')).code, 0)
    assert.equal(browsed.at(-1).dy, -400, 'a negative number is a value, not a flag')
    assert.equal((await cli('browser', 'wait', '--text', 'Saved', '--gone', '--timeout', '9')).code, 0)
    assert.deepEqual([browsed.at(-1).text, browsed.at(-1).gone, browsed.at(-1).timeout], ['Saved', true, 9])
    assert.equal((await cli('browser', 'dialog', '--dismiss')).code, 0)
    assert.equal(browsed.at(-1).accept, false)
    assert.equal((await cli('browser', 'type', '--text', 'blender', '--keys')).code, 0)
    assert.equal(browsed.at(-1).keys, true)
    assert.equal((await cli('browser', 'type', '--text', 'long', '--paste')).code, 0)
    assert.equal(browsed.at(-1).keys, false)
    assert.equal((await cli('browser', 'type', '--text', 'x')).code, 0)
    assert.equal(browsed.at(-1).keys, undefined, 'unset: the app picks')
    assert.equal((await cli('browser', 'tab', '--new', 'https://x.test/')).code, 0)
    assert.deepEqual([browsed.at(-1).action, browsed.at(-1).tabOp, browsed.at(-1).url], ['tab', 'new', 'https://x.test/'])
    assert.equal((await cli('browser', 'tab', '--select', '2')).code, 0)
    assert.deepEqual([browsed.at(-1).tabOp, browsed.at(-1).index], ['select', 2])
    assert.match((await cli('browser', 'tab', '--close', 'x')).stderr, /--close needs a tab number/)
    assert.equal((await cli('browser', 'tabs')).code, 0)
    assert.equal((await cli('browser', 'eval', '--js', 'document.title')).code, 0)
    assert.deepEqual([browsed.at(-1).action, browsed.at(-1).js], ['eval', 'document.title'])
    const script = path.join(os.tmpdir(), `iaw-eval-${process.pid}.js`)
    fs.writeFileSync(script, 'location.href\n')
    try {
      assert.equal((await cli('browser', 'eval', '--file', script)).code, 0)
      assert.equal(browsed.at(-1).js, 'location.href\n', 'the script from the file')
      assert.equal(browsed.at(-1).files, undefined, 'not an upload')
    } finally {
      fs.rmSync(script, { force: true })
    }
    assert.match((await cli('browser', 'eval')).stderr, /eval needs --js/)
    assert.equal((await cli('browser', 'network', '--failed', '--pattern', 'api/')).code, 0)
    assert.deepEqual([browsed.at(-1).failed, browsed.at(-1).pattern], [true, 'api/'])
    assert.equal((await cli('browser', 'viewport', '--width', '390', '--height', '844', '--mobile')).code, 0)
    assert.deepEqual([browsed.at(-1).width, browsed.at(-1).height, browsed.at(-1).mobile], [390, 844, true])
    assert.equal((await cli('browser', 'viewport', '--device', 'tablet')).code, 0)
    assert.equal(browsed.at(-1).device, 'tablet')
    assert.equal((await cli('browser', 'record', '--stop', '--out', 'r.gif')).code, 0)
    assert.equal(browsed.at(-1).recordOp, 'stop')
    assert.ok(path.isAbsolute(browsed.at(-1).out))
    assert.match((await cli('browser', 'record')).stderr, /record needs --start or --stop/)
    assert.equal((await cli('browser', 'find', '--text', 'buy')).code, 0)
    assert.match((await cli('browser', 'scroll', '--dy', 'lots')).stderr, /--dy needs a number/)
    assert.match((await cli('browser', 'dance')).stderr, /browser needs an action/)
  } finally {
    tab.panes.pop()
    approveAnswer = false
  }
  const none = await cli('browser', 'text')
  assert.equal(none.code, 1)
  assert.match(none.stderr, /no browser pane in this workspace/)
})

console.log('status')

await check('a status set and cleared from the command line lands on this pane', async () => {
  let res = await cli('status', 'set', '--name', 'deploy', '--text', 'staging up', '--tone', 'ok')
  assert.equal(res.code, 0, res.stderr)
  assert.deepEqual(pills.snapshot(PANE), [{ key: 'deploy', text: 'staging up', tone: 'ok' }])
  res = await cli('status', 'set', '--name', 'deploy', '--text', 'x', '--tone', 'purple')
  assert.equal(res.code, 1)
  assert.match(res.stderr, /--tone/)
  assert.equal((await cli('status', 'set', '--text', 'x')).code, 1, 'no --name')
  assert.equal((await cli('status', 'clear', '--name', 'deploy')).code, 0)
  assert.deepEqual(pills.snapshot(PANE), [])
})

console.log('job')

await check('a job reported from the command line lands on this pane', async () => {
  let res = await cli('job', 'start', '--id', 'render', '--title', 'render v2 portrait', '--total', '200')
  assert.equal(res.code, 0, res.stderr)
  res = await cli('job', 'update', '--id', 'render', '--done', '50', '--detail', 'frame 50')
  assert.equal(res.code, 0, res.stderr)
  const [job] = jobs.snapshot(PANE)
  assert.equal(job.title, 'render v2 portrait')
  assert.equal(job.fraction, 0.25)
  assert.equal(job.detail, 'frame 50')
  assert.equal(res.stdout, '', 'a script calling this in a loop gets nothing on stdout')
})

await check('done and fail reach it too', async () => {
  assert.equal((await cli('job', 'done', '--id', 'render')).code, 0)
  assert.equal(jobs.snapshot(PANE)[0].state, 'done')
  await cli('job', 'start', '--id', 'upload', '--title', 'upload')
  assert.equal((await cli('job', 'fail', '--id', 'upload', '--reason', 'network down')).code, 0)
  const failed = jobs.snapshot(PANE).find((j) => j.id === 'upload')
  assert.equal(failed.reason, 'network down')
})

await check('the app refusing an update is an error, and --quiet silences it', async () => {
  const loud = await cli('job', 'update', '--id', 'upload', '--pct', '10')
  assert.equal(loud.code, 1)
  assert.match(loud.stderr, /already finished/)
  const quiet = await cli('job', 'update', '--id', 'upload', '--pct', '10', '--quiet')
  assert.equal(quiet.code, 0)
  assert.equal(quiet.stderr, '')
})

await check('a malformed job is refused before it is sent', async () => {
  const res = await cli('job', 'update', '--id', 'render')
  assert.equal(res.code, 1)
  assert.match(res.stderr, /--done N or --pct P/)
})

await check('with no app to talk to, --quiet is silence and a zero exit', async () => {
  const saved = { ...process.env }
  delete process.env.IAW_PANE_ID
  delete process.env.IAW_PIPE
  delete process.env.IAW_TOKEN
  try {
    const quiet = await cli('job', 'update', '--id', 'r', '--pct', '10', '--quiet')
    assert.equal(quiet.code, 0)
    assert.equal(quiet.stderr, '')
    const loud = await cli('job', 'update', '--id', 'r', '--pct', '10')
    assert.equal(loud.code, 1)
  } finally {
    Object.assign(process.env, saved)
  }
  // And an app that has gone away, with the environment still pointing at it.
  const real = process.env.IAW_PIPE
  process.env.IAW_PIPE = path.join(out, 'nothing-listening-here.sock')
  try {
    const gone = await cli('job', 'update', '--id', 'r', '--pct', '10', '--quiet')
    assert.equal(gone.code, 0)
    assert.equal(gone.stderr, '')
  } finally {
    process.env.IAW_PIPE = real
  }
})

console.log('notify')

// The Claude Notification hook is this one command: the toast and the blocked
// bar both carry its text, because the hook's stdin can only be read once.
await check('notify --block raises the alert and marks the pane blocked with the same words', async () => {
  agents.report(PANE, { unblocked: true })
  const res = await cli('notify', '--quiet', '--block', '--title', 'Claude Code', '--body', 'Claude needs your permission to use Bash')
  assert.equal(res.code, 0)
  assert.deepEqual(notified.at(-1), { title: 'Claude Code', body: 'Claude needs your permission to use Bash' })
  assert.equal(agents.snapshot(PANE).state, 'blocked')
  assert.equal(agents.snapshot(PANE).blockedReason, 'Claude needs your permission to use Bash')
  agents.report(PANE, { unblocked: true })
})

// The real path: a separate process with the hook JSON on its stdin, as the
// agent runs it. In-process, stdin is this test runner's and cannot be fed.
await check('notify --from-hook takes the text from the hook JSON on stdin', async () => {
  const { spawn } = await import('node:child_process')
  const script = `import(${JSON.stringify(`file://${out}/cli.js`)}).then((m) => m.runCli(process.argv.slice(1), ${JSON.stringify(out)})).then((c) => process.exit(c))`
  const child = spawn(
    process.execPath,
    ['-e', script, 'notify', '--from-hook', '--block', '--title', 'Codex CLI', '--body', 'is waiting for you'],
    { env: process.env, stdio: ['pipe', 'ignore', 'pipe'] }
  )
  child.stdin.end(JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }))
  const code = await new Promise((r) => child.on('exit', r))
  assert.equal(code, 0)
  assert.deepEqual(notified.at(-1), { title: 'Codex CLI', body: 'Bash: rm -rf build' })
  assert.equal(agents.snapshot(PANE).blockedReason, 'Bash: rm -rf build')
  agents.report(PANE, { unblocked: true })
})

console.log('permission')

/** `iaw permission` as Claude Code runs it: its own process, the hook JSON on stdin. */
async function permissionHook(payload, answer) {
  const { spawn } = await import('node:child_process')
  const script = `import(${JSON.stringify(`file://${out}/cli.js`)}).then((m) => m.runCli(process.argv.slice(1), ${JSON.stringify(out)})).then((c) => process.exit(c))`
  const child = spawn(process.execPath, ['-e', script, 'permission', '--quiet'], {
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  child.stdout.on('data', (d) => (stdout += d))
  child.stdin.end(JSON.stringify(payload))
  const exited = new Promise((r) => child.on('exit', r))
  await answer()
  return { code: await exited, stdout }
}

const BASH_REQUEST = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'npm test' },
  permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
}

await check('permission: the pane asks, and the answer picked in the app is printed for Claude', async () => {
  const res = await permissionHook(BASH_REQUEST, async () => {
    for (let i = 0; i < 40 && agents.snapshot(PANE).state !== 'blocked'; i++) await sleep(50)
    assert.equal(agents.snapshot(PANE).blockedReason, 'Allow Bash: npm test?')
    assert.deepEqual(
      agents.snapshot(PANE).choices.map((c) => c.id),
      ['allow', 'always', 'deny']
    )
    agents.deliverAnswer(PANE, 'always')
  })
  assert.equal(res.code, 0)
  assert.deepEqual(JSON.parse(res.stdout).hookSpecificOutput.decision, {
    behavior: 'allow',
    updatedPermissions: BASH_REQUEST.permission_suggestions,
  })
})

await check('permission: nobody answering in the app prints nothing, leaving the terminal dialog', async () => {
  const res = await permissionHook(BASH_REQUEST, async () => {
    for (let i = 0; i < 40 && agents.snapshot(PANE).state !== 'blocked'; i++) await sleep(50)
    agents.dismiss(PANE)
  })
  assert.equal(res.code, 0)
  assert.equal(res.stdout, '')
})

server.close()
console.log(`\n${passed} checks passed`)
