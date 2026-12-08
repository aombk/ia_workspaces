// Claude Code's permission questions, answered from the app: the question and
// buttons a hook payload becomes, the JSON each answer prints, and the two
// registry rules that keep it honest while Claude's own dialog is on screen.
//
// Payloads as Claude Code 2.1.333 sends them.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-permission-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({
  entryPoints: { permission: 'src/main/permissionHook.ts', agents: 'src/main/agentState.ts' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
})
const { permissionAsk, permissionDecision } = await import(`file://${out}/permission.js`)
const { AgentStateRegistry } = await import(`file://${out}/agents.js`)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

const bash = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'touch iaw_probe_file.txt', description: 'Create empty probe file' },
  permission_suggestions: [
    { type: 'addDirectories', directories: ['X:\\probe'], destination: 'session' },
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
  ],
}

check('a Bash request becomes a question with Allow, always, and Deny', () => {
  const ask = permissionAsk(bash)
  assert.equal(ask.question, 'Allow Bash: touch iaw_probe_file.txt?')
  assert.deepEqual(
    ask.choices.map((c) => [c.id, c.key]),
    [
      ['allow', '1'],
      ['always', '2'],
      ['deny', 'esc'],
    ]
  )
})

check('no suggestions, no "don\u2019t ask again"', () => {
  const ask = permissionAsk({ ...bash, permission_suggestions: undefined })
  assert.deepEqual(
    ask.choices.map((c) => c.id),
    ['allow', 'deny']
  )
})

check('questions with answers of their own are left to the terminal', () => {
  assert.equal(permissionAsk({ tool_name: 'AskUserQuestion', tool_input: {} }), null)
  assert.equal(permissionAsk({ tool_name: 'ExitPlanMode', tool_input: {} }), null)
  assert.equal(permissionAsk({}), null)
  assert.equal(permissionAsk(null), null)
})

check('each answer prints the decision Claude reads', () => {
  const read = (choice) => JSON.parse(permissionDecision(bash, choice)).hookSpecificOutput
  assert.deepEqual(read('allow'), { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } })
  assert.deepEqual(read('always').decision, {
    behavior: 'allow',
    updatedPermissions: bash.permission_suggestions,
  })
  assert.equal(read('deny').decision.behavior, 'deny')
  assert.equal(permissionDecision(bash, ''), null, 'nobody answered: print nothing')
  assert.equal(permissionDecision(bash, 'other'), null)
})

check('a keystroke lets a permission ask go, and only that kind of ask', () => {
  const reg = new AgentStateRegistry(() => {})
  const settled = []
  const ask = (pane, releaseOnInput) =>
    reg.ask(pane, 'Allow?', [{ id: 'allow', label: 'Allow', key: '1' }], {
      requestId: pane,
      settle: (c) => settled.push([pane, c.id]),
      releaseOnInput,
    })
  ask('perm', true)
  ask('plain', false)
  reg.typedByHuman('perm')
  reg.typedByHuman('plain')
  assert.deepEqual(settled, [['perm', '']], 'answered in the terminal: the hook goes, unanswered')
  assert.equal(reg.snapshot('perm').state === 'blocked', false)
  assert.equal(reg.snapshot('plain').state, 'blocked', 'an iaw ask is not about what is on screen')
})

check("Claude's own notification does not wipe the buttons off the question", () => {
  const reg = new AgentStateRegistry(() => {})
  reg.ask('p', 'Allow Bash: npm test?', [{ id: 'allow', label: 'Allow', key: '1' }], {
    requestId: 'r',
    settle() {},
    releaseOnInput: true,
  })
  reg.report('p', { blocked: 'Claude needs your permission to use Bash' })
  const snap = reg.snapshot('p')
  assert.equal(snap.blockedReason, 'Allow Bash: npm test?')
  assert.deepEqual(
    snap.choices.map((c) => c.id),
    ['allow']
  )
})

// What the StopFailure hook reports: a working pane, its turn killed by an API
// error, must read failed — not working, and not a turn that went fine.
check('a turn ended by an API error reads failed, and the next turn clears it', () => {
  const reg = new AgentStateRegistry(() => {})
  reg.report('p', { runStart: true, runDepth: 1, unblocked: true })
  assert.equal(reg.snapshot('p').state, 'working')
  reg.report('p', { runDepth: 0, unblocked: true, failed: true })
  assert.equal(reg.snapshot('p').state, 'failed')
  reg.report('p', { runStart: true, runDepth: 1, unblocked: true })
  assert.equal(reg.snapshot('p').state, 'working')
})

console.log(`\n${passed} checks passed`)
