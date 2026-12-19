// Codex: its hooks, its config line, its conversation files, its limits, and
// picking a conversation up again. The files in fixtures/ are Codex 0.179's
// own, from a run against a stand-in server.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-codex-test')
fs.rmSync(out, { recursive: true, force: true })
const home = path.join(out, 'home')
process.env.USERPROFILE = home
process.env.HOME = home
process.env.CODEX_HOME = path.join(home, '.codex')
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true })
await build({
  entryPoints: {
    hooks: 'src/main/agentHooks.ts',
    agents: 'src/main/agents.ts',
    home: 'src/main/codexHome.ts',
    rollout: 'src/main/codexRollout.ts',
    turns: 'src/main/turns.ts',
    tokens: 'src/main/tokenUsage.ts',
    find: 'src/main/conversationSearch.ts',
    sessions: 'src/main/agentSessions.ts',
    waits: 'src/main/limitWaits.ts',
    cloud: 'src/shared/cloudTask.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
  outExtension: { '.js': '.mjs' },
})
const load = (name) => import(`file://${out}/${name}.mjs`)
const { mergeHooks, readAgentHooks, setAgentHooks, stripHooks } = await load('hooks')
const { CODEX, GEMINI } = await load('agents')
const { withOwnProcess, withoutOwnProcess } = await load('home')
const { asClaudeRows, codexFiles, codexLimitAt, codexSessionOf, readCodexUsage } = await load('rollout')
const { readTurnIndex } = await load('turns')
const { readTokenUsage } = await load('tokens')
const { searchConversation } = await load('find')
const { acceptSession, forkCommand, resumeCommand } = await load('sessions')
const { LimitWaits } = await load('waits')
const { cloudCommand } = await load('cloud')

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}

const EDIT = '01a28fa7-9341-7db2-9a51-046449e73490'
const LIMIT = '01a28fa7-b4aa-7ca3-b94f-c214ca7544fb'
const day = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '19')
const put = (fixture, id, stamp) => {
  fs.mkdirSync(day, { recursive: true })
  const file = path.join(day, `rollout-2026-12-19T${stamp}-${id}.jsonl`)
  fs.copyFileSync(`tests/fixtures/${fixture}.jsonl`, file)
  return file
}
const RESET = 1797711863 * 1000
const BEFORE = RESET - 60 * 60_000

await check('every hook has a Windows line PowerShell can read', () => {
  const { hooks } = mergeHooks(CODEX, {}, 'C:\\Program Files\\iaw\\iaw')
  assert.deepEqual(Object.keys(hooks).sort(), ['Interrupt', 'PermissionRequest', 'SessionStart', 'Stop', 'UserPromptSubmit'])
  for (const [event, [group]] of Object.entries(hooks)) {
    const [h] = group.hooks
    assert.match(h.commandWindows, /^& "C:\/Program Files\/iaw\/iaw\.cmd" /, event)
    assert.match(h.commandWindows, /; exit 0$/, event)
    assert.doesNotMatch(h.commandWindows, /\/dev\/null|\|\|/, event)
    assert.match(h.command, /2>\/dev\/null \|\| true$/, event)
  }
})

if (process.platform === 'win32') {
  await check('and PowerShell runs it: both programs, the hook JSON to the first, never a failure', () => {
    const dir = path.join(out, 'a folder')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'iaw.cmd'), '@echo off\r\necho got %1 %4\r\nif "%1"=="session" findstr x\r\necho oops 1>&2\r\nexit /b 3\r\n')
    const line = mergeHooks(CODEX, {}, path.join(dir, 'iaw')).hooks.SessionStart[0].hooks[0].commandWindows
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', line], { input: '{"x":1}\r\n', encoding: 'utf8' })
    assert.equal(r.status, 0)
    assert.match(r.stdout, /got session codex\s+\{"x":1\}\s+got agent-context/)
  })
}

await check('hooks from before are brought up to date, and removed whole', () => {
  const old = { Stop: [{ hooks: [{ type: 'command', command: '"C:/x/iaw.cmd" notify --quiet 2>/dev/null || true' }, { type: 'command', command: 'mine' }] }] }
  const { hooks, added } = mergeHooks(CODEX, old, 'C:/x/iaw.cmd')
  assert.equal(added, 5)
  assert.ok(hooks.Stop[0].hooks[0].commandWindows)
  assert.equal(hooks.Stop[0].hooks[1].command, 'mine')
  assert.equal(mergeHooks(CODEX, hooks, '').added, 0)
  assert.deepEqual(stripHooks(CODEX, hooks).hooks, { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] })
  assert.ok(!('commandWindows' in mergeHooks(GEMINI, {}, 'x/iaw').hooks.AfterAgent[0].hooks[0]))
})

await check('the config line goes in where TOML allows it, and comes out again', () => {
  for (const before of [
    '',
    'model = "x"\n',
    'model = "x"\r\n\r\n[tui]\r\nanimations = false\r\n',
    '[features]\nfoo = true\n',
    'features.foo = true\n[tui]\na = 1\n',
  ]) {
    const after = withOwnProcess(before)
    assert.match(after, /daemon_auto_start = false/)
    assert.equal(withoutOwnProcess(after), before)
    assert.equal(withOwnProcess(after), after)
  }
  assert.match(withOwnProcess('[features] # mine\nfoo = true\n'), /^\[features\] # mine\ndaemon_auto_start/)
  for (const decided of ['[features]\ndaemon_auto_start = true\n', 'features.daemon_auto_start = true\n', 'features = { foo = true }\n']) {
    assert.equal(withOwnProcess(decided), decided)
    assert.equal(withoutOwnProcess(decided), decided)
  }
})

await check('installing writes both files, removing puts both back', () => {
  const config = path.join(process.env.CODEX_HOME, 'config.toml')
  fs.writeFileSync(config, 'model = "x"\n')
  assert.ok(setAgentHooks(CODEX, true, 'C:/x/iaw.cmd').ok)
  assert.ok(readAgentHooks(CODEX).hooksInstalled)
  assert.match(fs.readFileSync(config, 'utf8'), /^features\.daemon_auto_start = false/)
  assert.ok(setAgentHooks(CODEX, false, 'C:/x/iaw.cmd').ok)
  assert.equal(fs.readFileSync(config, 'utf8'), 'model = "x"\n')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, 'hooks.json'), 'utf8')), {})
})

const edit = put('codex-edit', EDIT, '20-54-13')

await check('a Codex conversation is in the prompt list, with its files and model', async () => {
  assert.equal(codexSessionOf(edit), EDIT)
  assert.deepEqual(await codexFiles(), [edit])
  const { status, turns } = await readTurnIndex(out)
  assert.equal(status, 'ok')
  assert.equal(turns.length, 1)
  const [t] = turns
  assert.equal(t.prompt, 'please edit the file')
  assert.equal(t.session, EDIT)
  assert.equal(t.model, 'gpt-5.5')
  assert.equal(t.cwd, 'C:\\work\\demo')
  assert.deepEqual(t.tools, { apply_patch: 1 })
  assert.deepEqual(
    t.edited.map((e) => [path.win32.basename(e.path), e.added, e.removed]).sort(),
    [['a.txt', 1, 1], ['b.txt', 1, 0]]
  )
  // Two replies: 3000 in, 1200 of it from the cache, 100 out; the last carried 2000.
  assert.deepEqual([t.totals.input, t.totals.cacheRead, t.totals.output, t.context], [1800, 1200, 100, 2000])
})

await check('and in the token counts', async () => {
  const report = await readTokenUsage(out)
  assert.equal(report.status, 'ok')
  const [p] = report.projects
  assert.equal(p.cwd, 'C:\\work\\demo')
  assert.deepEqual([p.totals.input, p.totals.output, p.totals.messages], [1800, 100, 2])
  assert.deepEqual(p.unpricedModels, ['gpt-5.5'])
  assert.equal(report.sessions[0].id, EDIT)
})

await check('what is added later is counted once, with the folder known from before', async () => {
  const turn = fs.readFileSync(edit, 'utf8').split('\n').filter((l) => /"type":"(UserMessage|token_usage_record)"/.test(l)).slice(0, 2)
  fs.appendFileSync(edit, turn.join('\n').replaceAll('resp1', 'resp9') + '\n')
  const { turns } = await readTurnIndex(out)
  assert.equal(turns.length, 2)
  assert.ok(turns.every((t) => t.cwd === 'C:\\work\\demo' && t.model === 'gpt-5.5'))
  put('codex-edit', EDIT, '20-54-13')
})

await check('find reads it, and no other file', async () => {
  const found = await searchConversation(edit, 'done')
  assert.deepEqual(found.hits.map((h) => [h.who, h.text]), [['claude', 'All done.']])
  assert.equal((await searchConversation(edit, 'edit')).hits[0].who, 'you')
  assert.equal(await searchConversation(path.join(process.env.CODEX_HOME, 'sessions', 'other.jsonl'), 'x'), null)
})

await check('older words mean the same; what Codex asks itself is not your prompt', () => {
  const ev = (payload) => JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T00:00:00Z', payload })
  assert.equal(asClaudeRows(ev({ type: 'user_message', message: 'hi' }), {})[0].message.content[0].text, 'hi')
  assert.equal(asClaudeRows(ev({ type: 'agent_message', message: 'yo' }), {})[0].type, 'assistant')
  assert.equal(asClaudeRows(ev({ type: 'patch_apply_end', success: false, changes: { a: {} } }), {}).length, 0)
  const child = {}
  asClaudeRows(JSON.stringify({ type: 'session_meta', payload: { cwd: 'C:\\x', source: { subagent: 'review' } } }), child)
  assert.equal(asClaudeRows(ev({ type: 'user_message', message: 'hi' }), child).length, 0)
  assert.deepEqual(asClaudeRows('{"half', {}), [])
})

await check('the plan’s limits come from the last reply', async () => {
  const usage = await readCodexUsage(BEFORE)
  assert.deepEqual(usage.buckets.map((b) => [b.label, b.percent]), [['5 hour', 37.5], ['7 day', 12]])
  assert.equal((await readCodexUsage(RESET + 60_000)).buckets[0].percent, 0)
})

await check('a turn ended by the limit is seen until something follows it', async () => {
  const file = put('codex-limit', LIMIT, '20-54-22')
  const hit = await codexLimitAt(file, BEFORE)
  assert.equal(hit.until, RESET)
  assert.equal(await codexLimitAt(edit, BEFORE), null)
  assert.equal(await codexLimitAt(file, RESET + 1), null)
  fs.appendFileSync(file, '{"type":"event_msg","payload":{"type":"task_started"}}\n')
  assert.equal(await codexLimitAt(file, BEFORE), null)
})

await check('Codex is told to continue once, after the reset; you are told when it cannot be', () => {
  const run = (running, until = RESET) => {
    const s = { now: BEFORE, mark: undefined, typed: 0, told: 0 }
    const file = path.join(out, `waits-${Math.random()}.json`)
    const deps = {
      mark: (_id, l) => ((s.mark = l ?? undefined), true),
      marked: () => s.mark !== undefined,
      fullUntil: async () => null,
      spokeAt: () => 0,
      carriesOn: () => true,
      tell: () => s.told++,
      carryOn: () => (running ? (s.typed++, true) : false),
      now: () => s.now,
    }
    new LimitWaits(file, deps).hitCodex('p', until)
    // The app may have been restarted since.
    return { s, w: new LimitWaits(file, deps) }
  }
  const a = run(true)
  a.w.check()
  assert.equal(a.s.mark.byItself, true)
  a.s.now = RESET + 1000
  a.w.check()
  assert.equal(a.s.typed, 0)
  a.s.now = RESET + 31_000
  a.w.check()
  a.w.check()
  assert.deepEqual([a.s.typed, a.s.told, a.s.mark], [1, 0, undefined])

  const gone = run(false)
  gone.w.check()
  gone.s.now = RESET + 31_000
  gone.w.check()
  assert.deepEqual([gone.s.typed, gone.s.told], [0, 1])

  // You carried on yourself.
  const you = run(true)
  you.w.check()
  you.s.mark = undefined
  you.s.now = RESET + 31_000
  you.w.check()
  assert.deepEqual([you.s.typed, you.s.told], [0, 0])

  // Days away is not something to do behind your back.
  const week = run(true, RESET + 3 * 24 * 60 * 60_000)
  week.w.check()
  assert.equal(week.s.mark.byItself, false)
})

await check('a Codex pane comes back with Codex, and forks with it', () => {
  const now = Date.now()
  const rec = acceptSession(undefined, { id: EDIT, transcript: 'f', tool: 'codex' }, now)
  assert.equal(resumeCommand(rec, now, () => true), `codex resume ${EDIT} --no-daemon`)
  assert.equal(forkCommand(rec, now, () => true), `codex fork ${EDIT} --no-daemon`)
  assert.ok(resumeCommand(rec, now, (f) => f === 'f.zst'))
  assert.equal(resumeCommand(rec, now, () => false), null)
  // Claude was here first; Codex started, and wrote its file later.
  const claude = acceptSession(undefined, { id: LIMIT, transcript: 'c' }, now)
  const held = acceptSession(claude, { id: EDIT, transcript: 'f', tool: 'codex', hookEvent: 'SessionStart' }, now, (f) => f === 'c')
  assert.equal(resumeCommand(held, now, (f) => f === 'c'), `claude --resume ${LIMIT}`)
  assert.equal(resumeCommand(held, now, () => true), `codex resume ${EDIT} --no-daemon`)
})

await check('a task Codex suggests starts in Codex', () => {
  assert.equal(cloudCommand({ kind: 'prompt', task: "it's", tool: 'codex' }, 'pwsh'), "codex --no-daemon 'it''s'")
  assert.equal(cloudCommand({ kind: 'prompt', task: 'x' }, 'pwsh'), "claude 'x'")
})

console.log(`\ncodex: ${passed} checks passed`)
