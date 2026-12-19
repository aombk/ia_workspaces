// Waiting for the usage limit, keeping a Claude alive that still has something
// to do by itself, and keys typed into the app rather than the chat.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-limits-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({
  entryPoints: {
    reset: 'src/shared/limitReset.ts',
    waits: 'src/main/limitWaits.ts',
    box: 'src/main/secretBox.ts',
    ask: 'src/shared/secretRequest.ts',
    idle: 'src/shared/idleShells.ts',
    power: 'src/shared/powerLock.ts',
    state: 'src/main/agentState.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
})
const load = (name) => import(`file://${out}/${name}.js`)
const { limitResetIn } = await load('reset')
const { LimitWaits } = await load('waits')
const { SecretBox } = await load('box')
const { readSecretAsk } = await load('ask')
const { mayRelease } = await load('idle')
const { shouldHoldAwake } = await load('power')
const { AgentStateRegistry } = await load('state')

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}
const MIN = 60_000
const HOUR = 60 * MIN
const at = (...args) => new Date(...args).getTime()
const NOW = at(2026, 11, 19, 14, 0)

await check('the reset time is read from Claude’s own message', () => {
  const read = (text) => limitResetIn(text, NOW)
  assert.equal(read("You've hit your weekly limit · resets 2am (Europe/Athens) · out of usage credits"), at(2026, 11, 20, 2, 0))
  assert.equal(read("You've hit your session limit · resets 4:30pm (Europe/Athens)"), at(2026, 11, 19, 16, 30))
  assert.equal(read('resets at 16:30'), at(2026, 11, 19, 16, 30))
  assert.equal(read('resets 12am'), at(2026, 11, 20, 0, 0))
  assert.equal(read('resets Dec 22 at 9am'), at(2026, 11, 22, 9, 0))
  assert.equal(read('resets Jan 2, 9am'), at(2027, 0, 2, 9, 0))
  assert.equal(read('resets in 3 hours'), null)
  assert.equal(read('Overloaded'), null)
})

const setup = (over = {}) => {
  const s = { now: NOW, panes: { p: undefined }, told: [], spoke: 0 }
  const deps = {
    mark: (id, limit) => id in s.panes && ((s.panes[id] = limit ?? undefined), true),
    marked: (id) => s.panes[id] !== undefined,
    fullUntil: async () => null,
    spokeAt: () => s.spoke,
    carriesOn: () => true,
    tell: (id, title) => s.told.push(`${id}: ${title}`),
    now: () => s.now,
    ...over,
  }
  return { s, make: () => new LimitWaits(path.join(out, 'waits.json'), deps) }
}

await check('a pane at its limit is marked, and you are told when Claude did not carry on', async () => {
  const { s, make } = setup()
  const waits = make()
  await waits.hit('p', 'hit your limit · resets 4pm')
  assert.deepEqual(s.panes.p, { until: NOW + 2 * HOUR, byItself: true })
  s.now += 2 * HOUR + MIN
  waits.check()
  assert.deepEqual(s.told, [])
  s.now += 3 * MIN
  waits.check()
  assert.deepEqual(s.told, ['p: The usage limit has reset'])
  assert.equal(s.panes.p, undefined)
  waits.check()
  assert.equal(s.told.length, 1)
})

await check('nothing is said when it did carry on, with or without saying so', async () => {
  for (const how of ['hook', 'transcript']) {
    const { s, make } = setup()
    const waits = make()
    await waits.hit('p', 'resets 4pm')
    s.now += 2 * HOUR + 4 * MIN
    if (how === 'hook') s.panes.p = undefined
    else s.spoke = NOW + 2 * HOUR + MIN
    waits.check()
    assert.deepEqual(s.told, [], how)
  }
})

await check('it survives a restart of the app, and waits for the pane to come back', async () => {
  const { s, make } = setup()
  await make().hit('p', 'resets 4pm')
  s.panes = {}
  const again = make()
  again.check()
  s.panes = { p: undefined }
  again.check()
  assert.equal(s.panes.p.until, NOW + 2 * HOUR)
})

await check('a reset over a day away, or switched off, is not one Claude waits for', async () => {
  const far = setup()
  await far.make().hit('p', 'resets Dec 22 at 9am')
  assert.equal(far.s.panes.p.byItself, false)
  const off = setup({ carriesOn: () => false })
  await off.make().hit('p', 'resets 4pm')
  assert.equal(off.s.panes.p.byItself, false)
})

await check('a message without a time asks the account', async () => {
  const { s, make } = setup({ fullUntil: async () => NOW + HOUR })
  await make().hit('p', 'limit reached')
  assert.equal(s.panes.p.until, NOW + HOUR)
})

await check('the next turn takes the mark off', () => {
  const states = new AgentStateRegistry(() => undefined)
  states.report('p', { limit: { until: 5, byItself: true } })
  states.report('p', { runDepth: 0, unblocked: true, failed: true })
  assert.equal(states.snapshot('p').limit.until, 5)
  states.report('p', { runStart: true, runDepth: 1 })
  assert.equal(states.snapshot('p').limit, undefined)
})

const idle = (over) => ({ spawned: true, hibernated: false, disposed: false, deferred: true, deferredAt: NOW - 5 * HOUR, resumable: true, indicator: 'failed', ...over })
await check('a Claude waiting for the limit keeps its shell until it has carried on', () => {
  assert.equal(mayRelease(idle(), 44 * MIN, NOW), true)
  assert.equal(mayRelease(idle({ limitUntil: NOW + HOUR }), 44 * MIN, NOW), false)
  assert.equal(mayRelease(idle({ limitUntil: NOW - 5 * MIN }), 44 * MIN, NOW), false)
  assert.equal(mayRelease(idle({ limitUntil: NOW - 11 * MIN }), 44 * MIN, NOW), true)
})
await check('a long conversation keeps its shell for the hour in which Claude shortens it', () => {
  assert.equal(mayRelease(idle({ context: 250_000, repliedAt: NOW - 50 * MIN }), 44 * MIN, NOW), false)
  assert.equal(mayRelease(idle({ context: 250_000, repliedAt: NOW - 61 * MIN }), 44 * MIN, NOW), true)
  assert.equal(mayRelease(idle({ context: 90_000, repliedAt: NOW - 50 * MIN }), 44 * MIN, NOW), true)
})
await check('the computer is kept awake for a reset within six hours', () => {
  const pane = (waitingUntil) => [{ paneId: 'p', state: 'failed', updatedAt: NOW, waitingUntil }]
  assert.deepEqual(shouldHoldAwake(pane(NOW + 2 * HOUR), 'on', false, NOW), { hold: true, reason: 'limit', holding: ['p'] })
  assert.equal(shouldHoldAwake(pane(NOW + 7 * HOUR), 'on', false, NOW).hold, false)
  assert.equal(shouldHoldAwake(pane(NOW - 6 * MIN), 'on', false, NOW).hold, false)
  assert.equal(shouldHoldAwake(pane(NOW + HOUR), 'ac', true, NOW).hold, false)
  assert.equal(shouldHoldAwake(pane(NOW + HOUR), 'off', false, NOW).hold, false)
})

await check('what a key is asked for with is checked and cleaned', () => {
  assert.deepEqual(readSecretAsk('API_KEY', ' to\ncall\u202e it '), { name: 'API_KEY', reason: 'to call it' })
  for (const bad of ['', '../x', 'a b', 'A.txt/..', '1A', undefined]) assert.ok(readSecretAsk(bad, 'why').error, String(bad))
  assert.ok(readSecretAsk('A', ' ').error)
})

const keys = path.join(out, 'keys')
await check('a key goes into a file, and only its path to the agent', async () => {
  const events = []
  const box = new SecretBox(keys, (items, added) => events.push([items.length, added?.name]))
  const asked = box.ask('p', 'API_KEY', 'why', 5000)
  const [item] = box.list()
  assert.deepEqual(Object.keys(item).sort(), ['at', 'id', 'name', 'paneId', 'reason'])
  assert.equal(box.save(item.id, 's3cret "x" $y'), null)
  const answer = await asked
  assert.equal(path.basename(answer.path), 'API_KEY')
  assert.equal(fs.readFileSync(answer.path, 'utf8'), 's3cret "x" $y')
  assert.deepEqual(events, [[1, 'API_KEY'], [0, undefined]])
  assert.ok(!JSON.stringify(events).includes('s3cret'))
  assert.ok(box.save(item.id, 'again'), 'once')
})

await check('one that nobody answered in time stays up, and asking again joins it', async () => {
  const box = new SecretBox(keys, () => undefined)
  assert.deepEqual(await box.ask('p', 'A', 'why', 10), { waiting: true })
  assert.equal(box.list().length, 1)
  const second = box.ask('p', 'A', 'why', 5000)
  assert.equal(box.list().length, 1)
  box.decline(box.list()[0].id)
  assert.deepEqual(await second, { declined: true })
  assert.deepEqual(box.list(), [])
})

await check('answered while nobody was waiting, it is handed to the next one who asks', async () => {
  const box = new SecretBox(keys, () => undefined)
  let hangUp
  const first = box.ask('p', 'A', 'why', 5000, (fn) => (hangUp = fn))
  hangUp()
  await first
  box.save(box.list()[0].id, 'v')
  assert.ok((await box.ask('p', 'A', 'why', 5000)).path)
})

await check('closing the pane takes its question away, and files go after a day', async () => {
  const box = new SecretBox(keys, () => undefined)
  const asked = box.ask('p', 'A', 'why', 5000)
  box.forget('p')
  assert.deepEqual(await asked, { declined: true })
  assert.ok(fs.readdirSync(keys).length >= 2)
  box.sweep()
  assert.ok(fs.readdirSync(keys).length >= 2)
  box.sweep(Date.now() + 25 * HOUR)
  assert.deepEqual(fs.readdirSync(keys), [])
})

fs.rmSync(out, { recursive: true, force: true })
console.log(`\n${passed} passed`)
