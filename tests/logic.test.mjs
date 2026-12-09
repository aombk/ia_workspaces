// Behavioural checks for the new pure-logic modules. Bundled with esbuild so
// the real TypeScript runs, not a re-implementation of it.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-logic-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })

await build({
  entryPoints: {
    activityMonitor: 'src/main/activityMonitor.ts',
    agentState: 'src/main/agentState.ts',
    powerLock: 'src/shared/powerLock.ts',
    scrollback: 'src/main/scrollback.ts',
    replaySafe: 'src/main/replaySafe.ts',
    replayRender: 'src/main/replayRender.ts',
    claudeConfig: 'src/main/claudeConfig.ts',
    phantomExit: 'src/main/phantomExit.ts',
    controlSurface: 'src/main/controlSurface.ts',
    browserPane: 'src/renderer/browserPane.ts',
    browserHistory: 'src/renderer/browserHistory.ts',
    // The zoom ladder moved here when every pane learned to use it.
    auxPane: 'src/renderer/auxPane.ts',
    platform: 'src/shared/platform.ts',
    orphans: 'src/main/orphans.ts',
    events: 'src/main/events.ts',
    vault: 'src/main/vault.ts',
    paneBuffer: 'src/renderer/paneBuffer.ts',
    programWheel: 'src/renderer/programWheel.ts',
    agentSessions: 'src/main/agentSessions.ts',
    version: 'src/shared/version.ts',
    screenplay: 'src/shared/screenplay.ts',
    emojiWidth: 'src/renderer/emojiWidth.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
  external: ['electron'],
})

const { ActivityMonitor } = await import(`file://${out}/activityMonitor.js`)
const { AgentStateRegistry, keyBytes, encodeKey } = await import(`file://${out}/agentState.js`)
const { STALE_REPORT_MS } = await import(`file://${out}/powerLock.js`)
const { RingBuffer, ScrollbackStore, stripEscapes, splitHeader } = await import(`file://${out}/scrollback.js`)
const { stripInteractive, sanitizeReplay, REPLAY_RESET } = await import(`file://${out}/replaySafe.js`)
const { renderReplay } = await import(`file://${out}/replayRender.js`)
const { isPhantomExit, classifyReapIdentity, mayReap } = await import(
  `file://${out}/phantomExit.js`
)
const { buildTree, flattenPanes } = await import(`file://${out}/controlSurface.js`)
const { normalise, addressOrSearch, tabAfterClose, dropIndex, pageMenuEntries, downloadMeta, formatBytes } = await import(`file://${out}/browserPane.js`)
const { stepZoom } = await import(`file://${out}/auxPane.js`)
const { addVisit, suggest, HISTORY_MAX } = await import(`file://${out}/browserHistory.js`)
const {
  withBinDir,
  ipcAddress,
  isPipeAddress,
  pathAncestors,
  parentDir,
  samePath,
  isInsideDir,
  parseUserPath,
} =
  await import(`file://${out}/platform.js`)
const { isOrphan, selectOrphans, ORPHAN_GRACE_MS } = await import(`file://${out}/orphans.js`)
const { EventLog, parseCategories } = await import(`file://${out}/events.js`)
const { SessionVault } = await import(`file://${out}/vault.js`)
const { bufferWhileHidden, drainPending, clearPending } = await import(
  `file://${out}/paneBuffer.js`
)
const { wheelTicks } = await import(`file://${out}/programWheel.js`)
const { acceptSession, resumeCommand, RECORD_REFRESH_MS } = await import(
  `file://${out}/agentSessions.js`
)
const { isNewer } = await import(`file://${out}/version.js`)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------- ActivityMonitor
console.log('ActivityMonitor')
{
  const events = []
  const m = new ActivityMonitor(
    { onActive: (id) => events.push(`active:${id}`), onIdle: (id) => events.push(`idle:${id}`) },
    () => 1000
  )
  m.start('p1')

  check('below threshold is not active', () => {
    m.feed('p1', 500)
    assert.equal(events.length, 0)
    assert.equal(m.isActive('p1'), false)
  })

  check('crossing the threshold fires active once', () => {
    m.feed('p1', 1600)
    m.feed('p1', 100)
    m.feed('p1', 100)
    assert.deepEqual(events, ['active:p1'])
  })

  await sleep(1300)
  check('going quiet fires idle exactly once', () => {
    assert.deepEqual(events, ['active:p1', 'idle:p1'])
  })

  check('a trickle after idle does not re-fire', () => {
    m.feed('p1', 50)
    m.feed('p1', 50)
    assert.deepEqual(events, ['active:p1', 'idle:p1'])
  })

  check('a fresh burst re-arms the cycle', () => {
    m.feed('p1', 2500)
    assert.deepEqual(events, ['active:p1', 'idle:p1', 'active:p1'])
  })

  m.stop('p1')
}
{
  // The short-agent-reply case the throughput detector alone cannot see.
  const events = []
  const m = new ActivityMonitor(
    { onActive: (id) => events.push(`active:${id}`), onIdle: (id) => events.push(`idle:${id}`) },
    () => 1000
  )
  m.start('p2')
  m.beginTurn('p2')
  check('beginTurn makes a tiny reply count as a turn', () => {
    m.feed('p2', 6) // "Done.\n" — nowhere near 2 KB
    assert.deepEqual(events, ['active:p2'])
  })
  await sleep(1300)
  check('and that turn still resolves to idle', () => {
    assert.deepEqual(events, ['active:p2', 'idle:p2'])
  })
  m.stop('p2')
}

// -------------------------------------------------------- AgentStateRegistry
console.log('AgentStateRegistry')
{
  const seen = []
  const r = new AgentStateRegistry((s) => seen.push(s))

  check('never reported is unknown', () => {
    assert.equal(r.snapshot('a').state, 'unknown')
  })

  check('run refcount nests', () => {
    r.report('a', { runStart: true })
    r.report('a', { runStart: true })
    assert.equal(r.snapshot('a').state, 'working')
    r.report('a', { runEnd: true })
    assert.equal(r.snapshot('a').state, 'working', 'inner subagent must not clear the outer run')
    r.report('a', { runEnd: true })
    assert.equal(r.snapshot('a').state, 'idle')
  })

  check('replayed reports are dropped by seq', () => {
    r.report('a', { runStart: true, seq: 5 })
    assert.equal(r.snapshot('a').runDepth, 1)
    assert.equal(r.report('a', { runEnd: true, seq: 3 }), false)
    assert.equal(r.snapshot('a').runDepth, 1)
    r.report('a', { runEnd: true, seq: 6 })
    assert.equal(r.snapshot('a').runDepth, 0)
  })

  check('an interrupted turn does not leave the count one deeper forever', () => {
    // `Stop` is what brings the refcount down, and it does not fire for a turn
    // somebody interrupted. Before this, every Ctrl+C left the pane one deeper
    // and reading 'working' for the rest of the session — a real pane in this
    // project was found sitting at nine, holding a wake lock for an agent that
    // had not existed for hours.
    let clock = 1_700_000_000_000
    const t = new AgentStateRegistry(() => {}, () => clock)

    t.report('a', { runStart: true })
    assert.equal(t.snapshot('a').runDepth, 1)

    // The turn is interrupted: no `runEnd` ever arrives, and the pane goes
    // quiet for longer than a run is believed without a word.
    clock += STALE_REPORT_MS + 1
    t.report('a', { runStart: true })
    assert.equal(t.snapshot('a').runDepth, 1, 'the new turn rebases rather than piling on')

    clock += STALE_REPORT_MS + 1
    t.report('a', { runStart: true })
    t.report('a', { runEnd: true })
    assert.equal(t.snapshot('a').state, 'idle', 'and one runEnd is still enough to finish it')
  })

  check('rebasing does not break a subagent inside a live turn', () => {
    // The nesting this refcount exists for. A subagent starting a second
    // inside its parent's turn is a report arriving while the pane is anything
    // but silent, so it counts up as it always did.
    let clock = 1_700_000_000_000
    const t = new AgentStateRegistry(() => {}, () => clock)

    t.report('a', { runStart: true })
    clock += 1000
    t.report('a', { runStart: true })
    assert.equal(t.snapshot('a').runDepth, 2)
    t.report('a', { runEnd: true })
    assert.equal(t.snapshot('a').state, 'working', 'the outer run is still running')
    t.report('a', { runEnd: true })
    assert.equal(t.snapshot('a').state, 'idle')
  })

  check('blocked beats a running turn', () => {
    r.report('b', { runStart: true })
    r.report('b', { blocked: 'permission: Bash' })
    const s = r.snapshot('b')
    assert.equal(s.state, 'blocked')
    assert.equal(s.blockedReason, 'permission: Bash')
  })

  check('unanswerable choices are rejected at report time', () => {
    assert.equal(
      r.report('c', { blocked: 'pick', choices: [{ id: 'x', label: 'X' }] }),
      false,
      'a choice with neither key nor text cannot be sent'
    )
    assert.equal(r.snapshot('c').state, 'unknown')
  })

  check('a mixed set keeps only the sendable choices', () => {
    r.report('d', {
      blocked: 'Run it?',
      choices: [
        { id: 'y', label: 'Yes', key: '1', isDefault: true },
        { id: 'bad', label: 'Nope' },
        { id: 'n', label: 'No', text: 'no\r' },
      ],
    })
    assert.deepEqual(
      r.snapshot('d').choices.map((c) => c.id),
      ['y', 'n']
    )
  })

  check('answering requires a blocked pane', () => {
    assert.equal(r.resolveAnswer('a', 'y'), null)
  })

  check('answering requires a declared choice', () => {
    assert.equal(r.resolveAnswer('d', 'not-declared'), null)
  })

  check('a declared choice resolves to the bytes it declared', () => {
    assert.equal(r.resolveAnswer('d', 'y').data, '1')
    assert.equal(r.resolveAnswer('d', 'n').data, 'no\r')
    assert.equal(r.resolveAnswer('d').data, '1', 'no id named picks the default')
  })

  check('answering does NOT clear blocked', () => {
    r.markAnswered('d')
    const s = r.snapshot('d')
    assert.equal(s.state, 'blocked', 'only the agent may declare itself unblocked')
    assert.ok(s.answeredAt)
  })

  check('the agent clearing it is what unblocks', () => {
    r.report('d', { unblocked: true })
    assert.equal(r.snapshot('d').state, 'idle')
    assert.deepEqual(r.snapshot('d').choices, [])
  })

  check('metadata expires', async () => {
    r.report('e', { model: 'opus', ttl: 30 })
    assert.equal(r.snapshot('e').model, 'opus')
  })

  check('release returns the pane to unknown', () => {
    r.release('e')
    assert.equal(r.snapshot('e').state, 'unknown')
  })

  check('the key vocabulary is closed', () => {
    assert.equal(keyBytes('enter'), '\r')
    assert.equal(keyBytes('3'), '3')
    assert.equal(keyBytes('ctrl+c'), '\x03')
    assert.equal(keyBytes('rm -rf /'), null)
    assert.equal(keyBytes('F13'), null)
  })
}
{
  const r = new AgentStateRegistry(() => {})
  r.report('t', { model: 'opus', ttl: 30 })
  await sleep(60)
  check('stale metadata is not shown', () => {
    assert.equal(r.snapshot('t').model, undefined)
  })
}

// ----------------------------------------------------------------- RingBuffer
console.log('RingBuffer')
{
  check('reads back in order before wrapping', () => {
    const ring = new RingBuffer(64)
    ring.write(Buffer.from('hello '))
    ring.write(Buffer.from('world'))
    assert.equal(ring.readAll().toString(), 'hello world')
  })

  check('keeps the newest bytes after wrapping', () => {
    const ring = new RingBuffer(8)
    ring.write(Buffer.from('abcdefghij'))
    assert.equal(ring.readAll().toString(), 'cdefghij')
  })

  check('wraps across several writes', () => {
    const ring = new RingBuffer(8)
    for (const c of 'abcdefghijkl') ring.write(Buffer.from(c))
    assert.equal(ring.readAll().toString(), 'efghijkl')
  })

  check('grows instead of reserving the ceiling up front', () => {
    const ring = new RingBuffer(1024 * 1024)
    ring.write(Buffer.from('x'.repeat(10)))
    assert.equal(ring.readAll().toString(), 'x'.repeat(10))
    ring.write(Buffer.from('y'.repeat(200_000)))
    const all = ring.readAll().toString()
    assert.equal(all.length, 200_010)
    assert.ok(all.startsWith('xxxxxxxxxx'))
  })
}

// ---------------------------------------------------------------- phantom exit
console.log('Phantom exit')
{
  const alive = () => true
  const dead = () => false

  check('a code-less, signal-less exit with a live pid is a phantom', () => {
    assert.equal(isPhantomExit(null, undefined, 4242, alive), true)
    assert.equal(isPhantomExit(undefined, null, 4242, alive), true)
  })

  check('an exit that reports a code is real, even code 0', () => {
    assert.equal(isPhantomExit(0, undefined, 4242, alive), false)
    assert.equal(isPhantomExit(1, undefined, 4242, alive), false)
  })

  check('a signalled death is real — the signal is what killed it', () => {
    assert.equal(isPhantomExit(null, 9, 4242, alive), false)
  })

  check('a code-less exit whose pid is gone is just an exit', () => {
    assert.equal(isPhantomExit(null, undefined, 4242, dead), false)
  })

  check('no usable pid means no claim either way', () => {
    assert.equal(isPhantomExit(null, undefined, undefined, alive), false)
    assert.equal(isPhantomExit(null, undefined, 0, alive), false)
    assert.equal(isPhantomExit(null, undefined, -1, alive), false)
  })

  check('a start time close to ours is proof enough to reap', () => {
    const identity = classifyReapIdentity({
      spawnedAt: 1_000_000,
      currentStartTime: 1_000_400,
      looksLikeOurShell: true,
    })
    assert.equal(identity, 'start-time')
    assert.equal(mayReap(identity), true)
  })

  check('a start time that disagrees is a recycled pid — never reap', () => {
    const identity = classifyReapIdentity({
      spawnedAt: 1_000_000,
      currentStartTime: 9_000_000,
      // A fresh powershell.exe wearing our old number still looks like ours,
      // which is exactly why the clock has to win over the image name.
      looksLikeOurShell: true,
    })
    assert.equal(identity, 'unconfirmed')
    assert.equal(mayReap(identity), false)
  })

  check('an unreadable start time falls back to the image name', () => {
    assert.equal(
      classifyReapIdentity({ spawnedAt: 1, currentStartTime: null, looksLikeOurShell: true }),
      'heuristic'
    )
    assert.equal(
      classifyReapIdentity({ spawnedAt: 1, currentStartTime: null, looksLikeOurShell: false }),
      'unconfirmed'
    )
  })
}

// ------------------------------------------------------------------ ask waiter
console.log('Ask waiter')
{
  const choices = [
    { id: 'yes', label: 'Yes', key: 'y' },
    { id: 'no', label: 'No', key: 'n', isDefault: true },
  ]
  const waiterFor = (settled) => ({ requestId: 'r1', settle: (c) => settled.push(c) })

  check('an ask blocks the pane and shows its choices', () => {
    const r = new AgentStateRegistry(() => {})
    assert.equal(r.ask('p', 'Run it?', choices, waiterFor([])), true)
    const state = r.snapshot('p')
    assert.equal(state.state, 'blocked')
    assert.equal(state.blockedReason, 'Run it?')
    assert.equal(state.choices.length, 2)
  })

  check('an ask with nothing answerable is refused', () => {
    const r = new AgentStateRegistry(() => {})
    assert.equal(r.ask('p', 'Run it?', [{ id: 'x', label: 'X' }], waiterFor([])), false)
    assert.equal(r.snapshot('p').state, 'unknown')
  })

  check('answering settles the waiter and clears blocked', () => {
    const settled = []
    const r = new AgentStateRegistry(() => {})
    r.ask('p', 'Run it?', choices, waiterFor(settled))
    const delivered = r.deliverAnswer('p', 'yes')
    assert.equal(delivered.id, 'yes')
    assert.deepEqual(settled.map((c) => c.id), ['yes'])
    // Unlike the typed relay, this one knows the answer arrived.
    assert.equal(r.snapshot('p').state, 'idle')
    assert.equal(r.snapshot('p').choices.length, 0)
  })

  check('no choice named picks the default', () => {
    const settled = []
    const r = new AgentStateRegistry(() => {})
    r.ask('p', 'Run it?', choices, waiterFor(settled))
    assert.equal(r.deliverAnswer('p').id, 'no')
  })

  check('a pane with no waiter falls through to the typed relay', () => {
    const r = new AgentStateRegistry(() => {})
    r.report('p', { blocked: 'Run it?', choices })
    assert.equal(r.deliverAnswer('p', 'yes'), null)
    assert.equal(r.resolveAnswer('p', 'yes').data, 'y')
  })

  check('abandoning settles the waiter with nothing and unblocks', () => {
    const settled = []
    const r = new AgentStateRegistry(() => {})
    r.ask('p', 'Run it?', choices, waiterFor(settled))
    r.abandonAsk('p', 'r1')
    assert.deepEqual(settled.map((c) => c.id), [''])
    assert.equal(r.snapshot('p').state, 'idle')
  })

  check('a stale timeout cannot clear a newer question', () => {
    const first = []
    const second = []
    const r = new AgentStateRegistry(() => {})
    r.ask('p', 'One?', choices, { requestId: 'r1', settle: (c) => first.push(c) })
    r.ask('p', 'Two?', choices, { requestId: 'r2', settle: (c) => second.push(c) })
    // Replacing the first ask owes its caller an answer.
    assert.deepEqual(first.map((c) => c.id), [''])
    r.abandonAsk('p', 'r1')
    assert.equal(r.snapshot('p').blockedReason, 'Two?')
    assert.equal(second.length, 0)
  })

  check('closing the pane settles anything parked on it', () => {
    const settled = []
    const r = new AgentStateRegistry(() => {})
    r.ask('p', 'Run it?', choices, waiterFor(settled))
    r.release('p')
    assert.deepEqual(settled.map((c) => c.id), [''])
  })

  check('an agent that says it is unblocked settles its own ask', () => {
    const settled = []
    const r = new AgentStateRegistry(() => {})
    r.ask('p', 'Run it?', choices, waiterFor(settled))
    r.report('p', { unblocked: true })
    assert.deepEqual(settled.map((c) => c.id), [''])
    assert.equal(r.snapshot('p').state, 'idle')
  })
}

// -------------------------------------------------------------------- send-key
console.log('Key encoding')
{
  check('ctrl on a letter is the classic subtraction', () => {
    assert.equal(encodeKey('c', { ctrl: true }), '\x03')
    assert.equal(encodeKey('d', { ctrl: true }), '\x04')
  })

  check('alt is an escape prefix', () => {
    assert.equal(encodeKey('b', { alt: true }), '\x1bb')
  })

  check('shift capitalises a letter and leaves the rest alone', () => {
    assert.equal(encodeKey('a', { shift: true }), 'A')
    assert.equal(encodeKey('enter', { shift: true }), '\r')
  })

  check('named keys still resolve, and unknown ones do not', () => {
    assert.equal(encodeKey('enter', {}), '\r')
    assert.equal(encodeKey('up', {}), '\x1b[A')
    assert.equal(encodeKey('f13', {}), null)
    assert.equal(keyBytes('f13'), null)
  })
}

// -------------------------------------------------------------- escape strippi
console.log('Escape stripping')
{
  check('colour and cursor sequences go, the text stays', () => {
    assert.equal(stripEscapes('\x1b[31mred\x1b[0m'), 'red')
    assert.equal(stripEscapes('a\x1b[2Kb'), 'ab')
  })

  check('an OSC title report goes, however it is terminated', () => {
    assert.equal(stripEscapes('\x1b]0;a title\x07text'), 'text')
    assert.equal(stripEscapes('\x1b]7;file://x\x1b\\text'), 'text')
  })

  check('carriage returns go so lines split cleanly', () => {
    assert.deepEqual(stripEscapes('one\r\ntwo\r\n').split('\n'), ['one', 'two', ''])
  })

  check('newlines and tabs survive; other control bytes do not', () => {
    assert.equal(stripEscapes('a\tb\nc\x00\x07d'), 'a\tb\ncd')
  })
}

// ------------------------------------------------------------ replay safety
console.log('Scrollback replay')
{
  // The stream a restored pane was being handed, in miniature: an agent turning
  // mouse reporting on, asking the terminal what it is, painting a couple of
  // frames in absolute coordinates for an 80-column pane, and never cleaning up
  // because it was killed rather than exited.
  const SAVED =
    '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h' +
    '\x1b[c\x1b[>0c\x1b[6n\x1b[?u\x1b]11;?\x07' +
    '\x1b[2J\x1b[H\x1b[1;1Hthinking…' +
    '\x1b[1;1H\x1b[2K\x1b[32mDone.\x1b[0m Ran \x1b[1mbuild_windows.bat\x1b[0m\r\n' +
    '\x1b[2;1HNext: the installer step.\r\n'

  check('every mouse and focus mode is dropped from a replay', () => {
    const safe = stripInteractive(SAVED)
    // The reported bug, one mode at a time. 1003 is the one that fires on every
    // pixel of movement, which is why the pane filled with `35;24;9M`.
    for (const mode of [1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016, 9, 1]) {
      assert.ok(!safe.includes(`\x1b[?${mode}h`), `mode ${mode} survived the filter`)
    }
    // The alternate screen goes too: a replay that ends inside it leaves the
    // pane showing a buffer the new shell is not writing to.
    assert.ok(!safe.includes('\x1b[?1049h'))
    assert.ok(!safe.includes('\x1b[?2004h'))
  })

  check('nothing left in a replay can make the terminal answer', () => {
    const safe = stripInteractive(SAVED)
    // Each of these is answered *into the pty*, which is a shell. The device
    // attributes reply is the one that produced `zsh: command not found: 1` and
    // turned an injected `claude --resume …` into `1;2cclaude --resume …`.
    assert.ok(!safe.includes('\x1b[c'), 'primary device attributes')
    assert.ok(!safe.includes('\x1b[>0c'), 'secondary device attributes')
    assert.ok(!safe.includes('\x1b[6n'), 'cursor position report')
    assert.ok(!safe.includes('\x1b[?u'), 'kitty keyboard flags')
    assert.ok(!safe.includes('\x1b]11;?'), 'background colour query')
  })

  check('what draws the screen is left alone', () => {
    const safe = stripInteractive(SAVED)
    assert.ok(safe.includes('\x1b[32m'), 'colour is the reason the replay is byte-exact at all')
    assert.ok(safe.includes('\x1b[1m'))
    assert.ok(safe.includes('\x1b[2J'))
    assert.ok(safe.includes('Done.') && safe.includes('installer step'))
  })

  check('an OSC that sets a colour is not mistaken for one that asks', () => {
    // The distinction is the trailing `?`, and getting it wrong either way is a
    // bug: strip the setter and the pane loses its colours, keep the query and
    // the shell gets sent an answer.
    assert.equal(stripInteractive('\x1b]11;?\x07'), '')
    assert.equal(stripInteractive('\x1b]11;#1e1e2e\x07'), '\x1b]11;#1e1e2e\x07')
    // A window title is a string somebody wrote, and may end in a question mark.
    assert.equal(stripInteractive('\x1b]0;is it done?\x07'), '\x1b]0;is it done?\x07')
  })

  check('a mode set carrying several modes keeps the ones that draw', () => {
    // xterm allows `CSI ? 1000 ; 25 h`, so dropping the whole sequence would
    // take the cursor with the mouse.
    assert.equal(stripInteractive('\x1b[?1000;25;1003h'), '\x1b[?25h')
    assert.equal(stripInteractive('\x1b[?1000;1006h'), '')
    assert.equal(stripInteractive('\x1b[?25h'), '\x1b[?25h')
  })

  check('the reset turns off everything the filter drops', () => {
    for (const mode of [1000, 1002, 1003, 1004, 1006, 1049, 2004]) {
      assert.ok(REPLAY_RESET.includes(`\x1b[?${mode}l`), `the reset leaves mode ${mode} on`)
    }
    // A program killed with the cursor hidden leaves a pane with no cursor at
    // its prompt, and hiding it is a drawing instruction the filter keeps.
    assert.ok(REPLAY_RESET.includes('\x1b[?25h'))
    assert.ok(sanitizeReplay('x').endsWith(REPLAY_RESET))
  })

  check('the reset leaves the cursor where the replay put it', () => {
    // Leaving the alternate screen restores the saved cursor, and with none
    // saved that is the top-left corner: the new shell then printed over the
    // restored screen. Saved before, put back after.
    const save = REPLAY_RESET.indexOf('\x1b7')
    const leave = REPLAY_RESET.indexOf('\x1b[?1049l')
    const restore = REPLAY_RESET.lastIndexOf('\x1b8')
    assert.ok(save !== -1 && save < leave && leave < restore, 'save, leave the alternate screen, restore')
  })

  check('a saved size rides in front of the bytes, and an old file still restores', () => {
    const framed = Buffer.concat([Buffer.from('\0iaw1 120 30\n', 'ascii'), Buffer.from('hello', 'utf8')])
    assert.deepEqual(splitHeader(framed), { body: Buffer.from('hello'), cols: 120, rows: 30 })

    // Written by a build from before the header existed. Terminal output does
    // not begin with a null byte, so there is no way to confuse the two — and
    // these must still restore, with no size, which is what they always had.
    const legacy = Buffer.from('\x1b[32mplain output', 'utf8')
    assert.deepEqual(splitHeader(legacy), { body: legacy, cols: null, rows: null })

    // Truncated inside the header: the bytes after it are not a stream.
    assert.equal(splitHeader(Buffer.from('\0iaw1 120', 'ascii')).body.length, 0)
    assert.equal(splitHeader(Buffer.from('\0iaw1 0 0\nx', 'ascii')).cols, null, 'a nonsense width is no width')
  })
}

// The store's own round trip, because the header is written in two places — the
// rolling dump and the synchronous one at quit — and only one of them is on a
// path anything else here exercises.
console.log('Scrollback store')
await (async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-scrollback-'))
  const store = new ScrollbackStore(dir, () => true)

  store.track('p1')
  store.setSize('p1', 132, 43)
  store.push('p1', '\x1b[32mhello\x1b[0m')
  await store.flush('p1')
  const restored = store.read('p1')

  check('a pane comes back with its bytes and the width that drew them', () => {
    assert.ok(restored)
    assert.equal(restored.data, '\x1b[32mhello\x1b[0m')
    assert.equal(restored.cols, 132)
    assert.equal(restored.rows, 43)
  })

  check('reading does not consume, so a pane that reattached keeps its history', () => {
    // The restore has to be *prepared* before the shell starts and *used* only
    // if the spawn turned out to be a new shell rather than a reattach. A read
    // that consumed would throw the history away in the case that did not use it.
    assert.equal(store.read('p1').data, '\x1b[32mhello\x1b[0m')
  })

  check('consuming it stops a respawned pane being given it twice', () => {
    store.consume('p1')
    assert.equal(store.read('p1'), null)
  })

  // A pane the app never resized still gets a size, because `spawn` records one
  // — but a store that was never told is the case that must not write a header
  // claiming a width of NaN.
  store.track('p2')
  store.push('p2', 'no size was ever set')
  await store.flush('p2')
  const sizeless = store.read('p2')

  check('a pane with no recorded size restores anyway, with none', () => {
    assert.equal(sizeless.data, 'no size was ever set')
    assert.equal(sizeless.cols, null)
  })

  store.dispose()
  fs.rmSync(dir, { recursive: true, force: true })
})()

// The reconstruction, which is the half that needs a terminal to do its work.
console.log('Scrollback reconstruction')
await (async () => {
  // Painted for 100 columns: a word at the left of each row and a marker at
  // column 80, which is the shape that produces the run-together mangling when
  // it is replayed at some other width.
  let painted = '\x1b[2J\x1b[H\x1b[?1003h\x1b[?1004h'
  const words = ['through', 'it', 'anyway,', 'so']
  words.forEach((w, i) => {
    painted += `\x1b[${i + 1};1H${w}\x1b[${i + 1};80Hmark`
  })
  painted += '\x1b[6;1H\x1b[33mthinking…\x1b[0m'
  painted += '\x1b[6;1H\x1b[2K\x1b[33mthe answer\x1b[0m'

  const rendered = await renderReplay(painted, 100, 24)
  const noSize = await renderReplay(painted, null, null)
  const empty = await renderReplay('', 100, 24)

  check('the screen comes back as the frame that survived, not every frame', () => {
    assert.ok(rendered, 'nothing was reconstructed')
    // The whole point. Replaying the raw stream shows `thinking…` and then the
    // answer that replaced it, one after the other, because a full-screen
    // program paints rather than prints.
    assert.ok(!rendered.includes('thinking…'), 'an overwritten frame came back with the screen')
    assert.ok(rendered.includes('the answer'))
    assert.ok(rendered.includes('\x1b[33m'), 'colour survives the round trip')
  })

  check('each word keeps its own line, which is what the width buys', () => {
    // Reconstructed at 60 instead of 100, these run together on one line —
    // `through·cit80·canyway,` — which is the reported symptom exactly.
    const lines = rendered.split('\r\n')
    for (const word of words) {
      assert.ok(
        lines.some((line) => line.includes(word) && line.includes('mark')),
        `${word} did not stay on a row of its own`
      )
    }
  })

  check('the reconstruction cannot reintroduce what the filter removed', () => {
    // Measured, not assumed: SerializeAddon's job is to reproduce terminal
    // *state*, so given a stream that turned mouse reporting on it writes
    // `?1003h` back out. That is the original bug arriving by a second route,
    // and it is why the filter runs on both sides of this.
    assert.ok(!rendered.includes('\x1b[?1003h'), 'mouse reporting came back out of the serialiser')
    assert.ok(!rendered.includes('\x1b[?1004h'))
    assert.ok(!rendered.includes('\x1b[?1049h'))
  })

  check('without a saved width there is nothing to gain, and it says so', () => {
    // Reconstructing at a guessed width mangles exactly as replaying at a
    // guessed width does, with a dependency in the way. Null sends the caller
    // to the filtered stream instead.
    assert.equal(noSize, null)
    assert.equal(empty, null)
  })
})()

// --------------------------------------------------------------- control tree
console.log('Control surface')
{
  const state = {
    activeWorkspaceId: 'w1',
    workspaces: [
      {
        id: 'w1',
        name: 'api',
        cwd: 'C:\\api',
        branch: 'main',
        activeTabId: 't1',
        tabs: [
          {
            id: 't1',
            customTitle: null,
            activePaneId: 'p2',
            panes: [
              { id: 'p1', cwd: 'C:\\api', autoTitle: 'pwsh', shell: 'powershell' },
              { id: 'p2', kind: 'diff', cwd: 'C:\\api', customTitle: 'Changes', shell: 'powershell' },
            ],
          },
        ],
      },
      { id: 'w2', name: 'web', parentId: 'w1', cwd: 'C:\\web', tabs: [] },
    ],
  }

  check('the document projects to workspaces, tabs and panes', () => {
    const tree = buildTree(state, (id) => id === 'p1')
    assert.equal(tree.workspaces.length, 2)
    assert.equal(tree.workspaces[0].active, true)
    assert.equal(tree.workspaces[1].parentId, 'w1')
    assert.equal(tree.workspaces[0].tabs[0].panes[0].live, true)
    assert.equal(tree.workspaces[0].tabs[0].panes[1].live, false)
  })

  check('a pane with no kind is a terminal', () => {
    const tree = buildTree(state, () => false)
    assert.equal(tree.workspaces[0].tabs[0].panes[0].kind, 'terminal')
    assert.equal(tree.workspaces[0].tabs[0].panes[1].kind, 'diff')
  })

  check('an unnamed tab is shown by its active pane', () => {
    const tree = buildTree(state, () => false)
    assert.equal(tree.workspaces[0].tabs[0].title, 'Changes')
  })

  check('flattening gives every pane once', () => {
    assert.deepEqual(
      flattenPanes(buildTree(state, () => false)).map((p) => p.id),
      ['p1', 'p2']
    )
  })

  check('a shape we do not recognise is empty, not an error', () => {
    assert.deepEqual(buildTree(null, () => false).workspaces, [])
    assert.deepEqual(buildTree('nonsense', () => false).workspaces, [])
    assert.deepEqual(buildTree({ workspaces: 'no' }, () => false).workspaces, [])
    assert.deepEqual(buildTree({ workspaces: [{ noId: true }] }, () => false).workspaces, [])
  })
}

// ------------------------------------------------------------ browser address
console.log('Browser address bar')
{
  check('a bare host:port is an address, not a scheme', () => {
    assert.equal(normalise('localhost:5173'), 'http://localhost:5173')
    assert.equal(normalise('127.0.0.1:8080/app'), 'http://127.0.0.1:8080/app')
  })

  check('a bare host gets http', () => {
    assert.equal(normalise('example.com'), 'http://example.com')
    assert.equal(normalise('localhost'), 'http://localhost')
  })

  check('a real URL is left alone', () => {
    assert.equal(normalise('https://example.com/a?b=c'), 'https://example.com/a?b=c')
    assert.equal(normalise('  http://x.dev  '), 'http://x.dev')
  })

  check('a dragged tab takes the place of a neighbour once past its middle', () => {
    const mids = [50, 150, 250, 350]
    assert.equal(dropIndex(mids, 140, 0), 0, 'not past the next one yet')
    assert.equal(dropIndex(mids, 160, 0), 1)
    assert.equal(dropIndex(mids, 400, 0), 3, 'all the way right')
    assert.equal(dropIndex(mids, 10, 3), 0, 'all the way left')
    assert.equal(dropIndex(mids, 240, 2), 2, 'over itself')
  })

  check('address bar suggestions come from history, best first', () => {
    const now = 1e12
    const list = []
    addVisit(list, 'https://github.com/aombk/ia_workspaces', now - 1000)
    addVisit(list, 'https://github.com/aombk/ia_workspaces', now - 500)
    addVisit(list, 'https://docs.github.com/en/actions', now - 100)
    addVisit(list, 'https://www.example.com/', now - 100)
    addVisit(list, 'file:///C:/secret.txt', now)
    list[1].title = 'GitHub Actions documentation'
    assert.equal(list.length, 3, 'a file: page is not remembered')
    assert.equal(list[0].visits, 2, 'a second visit counts, not a second row')
    assert.deepEqual(suggest(list, 'git', now).map((e) => e.url)[0], 'https://github.com/aombk/ia_workspaces', 'the address that starts with it first')
    assert.deepEqual(suggest(list, 'actions docs', now).map((e) => e.url), ['https://docs.github.com/en/actions'], 'every word, in the address or the title')
    assert.deepEqual(suggest(list, 'example', now).map((e) => e.url), ['https://www.example.com/'], 'www. is not needed')
    assert.deepEqual(suggest(list, '   ', now), [])
    for (let i = 0; i < HISTORY_MAX + 5; i++) addVisit(list, `https://x.dev/${i}`, now + i)
    assert.equal(list.length, HISTORY_MAX)
    assert.ok(!list.some((e) => e.url === 'https://x.dev/0'), 'the oldest goes')
  })

  check('words typed in the address bar are a search; an address is not', () => {
    assert.equal(addressOrSearch('localhost:5173'), 'http://localhost:5173')
    assert.equal(addressOrSearch('example.com'), 'http://example.com')
    assert.equal(addressOrSearch('  electron webview tabs  '), 'https://duckduckgo.com/?q=electron%20webview%20tabs')
    assert.equal(addressOrSearch('a&b=c'), 'https://duckduckgo.com/?q=a%26b%3Dc')
    assert.equal(addressOrSearch('   '), '')
  })

  check('closing a browser tab shows the one after it, or the last', () => {
    assert.equal(tabAfterClose(1, 1, 3), 1, 'the one after takes its place')
    assert.equal(tabAfterClose(2, 2, 2), 1, 'the last one closed: the one before')
    assert.equal(tabAfterClose(2, 0, 3), 1, 'one before the shown tab: it keeps showing')
    assert.equal(tabAfterClose(0, 2, 2), 0, 'one after it: nothing moves')
  })

  check('a download says how far it got, or how it ended', () => {
    assert.equal(formatBytes(1023), '1023 B')
    assert.equal(formatBytes(1536), '1.5 KB')
    assert.equal(formatBytes(12 * 1024 * 1024), '12 MB')
    assert.equal(downloadMeta({ state: 'progressing', received: 512 * 1024, total: 2 * 1024 * 1024 }), '25% · 512 KB of 2.0 MB')
    assert.equal(downloadMeta({ state: 'progressing', received: 2048, total: 0 }), '2.0 KB')
    assert.equal(downloadMeta({ state: 'completed', received: 2048, total: 2048 }), '2.0 KB')
    assert.equal(downloadMeta({ state: 'cancelled', received: 1, total: 9 }), 'Cancelled')
  })

  check('the page menu offers what was under the pointer', () => {
    const calls = []
    const act = new Proxy({}, { get: (_t, k) => (k === 'back' || k === 'forward' ? undefined : (...a) => calls.push([k, ...a])) })
    const flags = { canUndo: false, canRedo: false, canCut: false, canCopy: true, canPaste: true, canSelectAll: true }
    const base = { x: 1, y: 2, menuX: 1, menuY: 2, linkURL: '', srcURL: '', mediaType: 'none', selectionText: '', isEditable: false, editFlags: flags }
    const labels = (p) => pageMenuEntries({ ...base, ...p }, act).map((e) => (e === 'separator' ? '-' : e.label + (e.disabled ? '(off)' : '')))
    assert.deepEqual(labels({}), ['Back(off)', 'Forward(off)', 'Reload', 'Print…', '-', 'Inspect'])
    const link = labels({ linkURL: 'https://a.dev/x' })
    assert.ok(link.includes('Open link in new tab') && link.includes('Copy link address') && !link.includes('Reload'))
    assert.ok(!labels({ linkURL: 'javascript:alert(1)' }).includes('Open link in new tab'), 'no rows for a link that is not a web address')
    assert.ok(labels({ mediaType: 'image', srcURL: 'https://a.dev/i.png' }).includes('Copy image'))
    assert.deepEqual(labels({ isEditable: true }).slice(0, 8), ['Undo(off)', 'Redo(off)', '-', 'Cut(off)', 'Copy', 'Paste', 'Select all', '-'])
    const sel = pageMenuEntries({ ...base, selectionText: '  hello   world  ' }, act)
    sel.find((e) => e.label?.startsWith('Find')).onClick()
    assert.deepEqual(calls.pop(), ['find', 'hello world'])
    pageMenuEntries({ ...base, linkURL: 'https://a.dev/x' }, act).find((e) => e.label === 'Copy link address').onClick()
    assert.deepEqual(calls.pop(), ['copyText', 'https://a.dev/x'])
  })

  check('file:, data: and javascript: are refused', () => {
    assert.equal(normalise('file:///C:/Windows/win.ini'), '')
    assert.equal(normalise('data:text/html,<script>alert(1)</script>'), '')
    assert.equal(normalise('javascript:alert(1)'), '')
  })

  check('a search phrase is refused rather than guessed at', () => {
    // Turning this into a query would hand what was typed to a search engine.
    assert.equal(normalise('how do i exit vim'), '')
    assert.equal(normalise(''), '')
  })
}

// ----------------------------------------------------------------- page zoom
console.log('Browser zoom steps')
{
  check('stepping lands on the stops a browser has', () => {
    assert.equal(stepZoom(1, 'in'), 1.1)
    assert.equal(stepZoom(1.1, 'in'), 1.25)
    assert.equal(stepZoom(1, 'out'), 0.9)
  })

  check('it comes back to exactly 100%', () => {
    // The whole reason for discrete stops: a multiplier never returns to 1.
    assert.equal(stepZoom(stepZoom(1, 'in'), 'out'), 1)
    assert.equal(stepZoom(stepZoom(1, 'out'), 'in'), 1)
  })

  check('both ends clamp instead of running off', () => {
    assert.equal(stepZoom(5, 'in'), 5)
    assert.equal(stepZoom(0.25, 'out'), 0.25)
  })

  check('a factor between stops snaps to the nearest before stepping', () => {
    // Nothing writes one of these today, but a value restored from a future
    // build's document must not send the zoom to an extreme.
    // 1.13 is nearest 1.1, so it steps from there rather than from 1.25.
    assert.equal(stepZoom(1.13, 'in'), 1.25)
    assert.equal(stepZoom(1.13, 'out'), 1)
  })
}

// ------------------------------------------------------------- withBinDir
{
  // The regression these guard is not hypothetical: spreading `process.env`
  // and then setting `PATH` handed every Windows pane two PATH keys, which
  // took `iaw` off the PATH in PowerShell and broke every git command that
  // shells out. See `withBinDir`'s comment.
  check('windows keeps the OS spelling and emits exactly one PATH', () => {
    const env = withBinDir({ Path: 'C:\\one;C:\\two', WINDIR: 'C:\\WINDOWS' }, 'C:\\bin', 'windows')
    const keys = Object.keys(env).filter((k) => /^path$/i.test(k))
    assert.deepEqual(keys, ['Path'])
    assert.equal(env.Path, 'C:\\bin;C:\\one;C:\\two')
    assert.equal(env.WINDIR, 'C:\\WINDOWS')
  })

  check('a block that already carries both cases collapses to one', () => {
    // Belt and braces: whatever upstream hands us, the child gets one.
    const env = withBinDir({ Path: 'C:\\a', PATH: 'C:\\b' }, 'C:\\bin', 'windows')
    assert.equal(Object.keys(env).filter((k) => /^path$/i.test(k)).length, 1)
  })

  check('posix uses a colon and the posix spelling', () => {
    const env = withBinDir({ PATH: '/usr/bin:/bin' }, '/home/u/.bin', 'linux')
    assert.deepEqual(Object.keys(env).filter((k) => /^path$/i.test(k)), ['PATH'])
    assert.equal(env.PATH, '/home/u/.bin:/usr/bin:/bin')
  })

  check('no bin directory leaves the value untouched', () => {
    assert.equal(withBinDir({ PATH: '/usr/bin' }, null, 'linux').PATH, '/usr/bin')
  })

  check('a missing PATH still yields one, not undefined', () => {
    const env = withBinDir({ HOME: '/home/u' }, '/home/u/.bin', 'macos')
    assert.equal(env.PATH, '/home/u/.bin:')
  })

  check('undefined entries are dropped rather than stringified', () => {
    // `process.env` reads back undefined for a variable that is not set, and
    // 'undefined' is a plausible-looking directory name.
    const env = withBinDir({ PATH: '/bin', NOPE: undefined }, null, 'linux')
    assert.equal('NOPE' in env, false)
  })
}

// ------------------------------------------------------------- ipcAddress
{
  check('windows gets a named pipe, posix a socket file', () => {
    const dirs = { runtime: '/run/user/1000/ia_workspaces', tmp: '/tmp' }
    assert.equal(ipcAddress('windows', 'ptyhost', dirs), '\\\\.\\pipe\\iaw-ptyhost')
    assert.equal(ipcAddress('linux', 'ptyhost', dirs), '/run/user/1000/ia_workspaces/ptyhost.sock')
  })

  check('an over-long socket path falls back to the temp directory', () => {
    // sun_path is 104 bytes on macOS; a deep home must not silently truncate.
    const deep = `/Users/${'x'.repeat(90)}/Library/Application Support/ia_workspaces`
    const addr = ipcAddress('macos', 'ptyhost', { runtime: deep, tmp: '/tmp' })
    assert.equal(addr, '/tmp/iaw-ptyhost.sock')
  })

  check('pipe addresses are recognised, socket paths are not', () => {
    assert.equal(isPipeAddress('\\\\.\\pipe\\iaw-ptyhost'), true)
    assert.equal(isPipeAddress('/run/user/1000/ia_workspaces/ptyhost.sock'), false)
  })
}

// ------------------------------------------------------------- tree paths
{
  check('crumbs keep the root they need to still be paths', () => {
    assert.deepEqual(
      pathAncestors('macos', '/Users/me/dev').map((c) => c.path),
      ['/Users', '/Users/me', '/Users/me/dev']
    )
    // A bare drive letter is not a directory; `C:\` is.
    assert.deepEqual(
      pathAncestors('windows', 'C:\\Users\\me').map((c) => c.path),
      ['C:\\', 'C:\\Users', 'C:\\Users\\me']
    )
  })

  check('going up stops at the root instead of walking past it', () => {
    assert.equal(parentDir('macos', '/Users/me/dev'), '/Users/me')
    assert.equal(parentDir('macos', '/Users'), '/')
    assert.equal(parentDir('macos', '/'), '/')
    assert.equal(parentDir('windows', 'C:\\Users\\me'), 'C:\\Users')
    assert.equal(parentDir('windows', 'C:\\Users'), 'C:\\')
    assert.equal(parentDir('windows', 'C:\\'), 'C:\\')
  })

  // A WSL folder seen from Windows. Losing the leading `\\` made every crumb
  // and "go up" a relative path that could not be read.
  check('a network path keeps its \\\\server\\share root', () => {
    assert.deepEqual(pathAncestors('windows', '\\\\wsl.localhost\\Ubuntu\\home\\me'), [
      { name: 'Ubuntu', path: '\\\\wsl.localhost\\Ubuntu\\' },
      { name: 'home', path: '\\\\wsl.localhost\\Ubuntu\\home' },
      { name: 'me', path: '\\\\wsl.localhost\\Ubuntu\\home\\me' },
    ])
    assert.equal(parentDir('windows', '\\\\wsl.localhost\\Ubuntu\\home\\me'), '\\\\wsl.localhost\\Ubuntu\\home')
    assert.equal(parentDir('windows', '\\\\wsl.localhost\\Ubuntu\\home'), '\\\\wsl.localhost\\Ubuntu\\')
    assert.equal(parentDir('windows', '\\\\wsl.localhost\\Ubuntu\\'), '\\\\wsl.localhost\\Ubuntu\\')
    assert.equal(parentDir('windows', '//wsl$/Debian/root'), '\\\\wsl$\\Debian\\')
  })

  check('path equality follows the filesystem, not the app', () => {
    assert.equal(samePath('macos', '/Users/Me/', '/users/me'), true)
    assert.equal(samePath('linux', '/home/Me', '/home/me'), false)
    assert.equal(samePath('windows', 'C:\\Dev\\', 'c:\\dev'), true)
  })

  check('a folder is inside itself, and inside everything above it', () => {
    // What the file tree asks before it will move anything: the answer being
    // wrong the permissive way is a folder copied into its own subtree until
    // the disk fills.
    assert.equal(isInsideDir('macos', '/a/b/c', '/a/b'), true)
    assert.equal(isInsideDir('macos', '/a/b', '/a/b'), true)
    assert.equal(isInsideDir('macos', '/a/b', '/a/b/c'), false)
    assert.equal(isInsideDir('macos', '/a/b', '/a'), true)

    // A prefix of the name is not a parent. `/a/bcd` starts with `/a/b` as a
    // string and is nowhere near it as a path, which is the whole reason this
    // compares against the separator rather than the bare prefix.
    assert.equal(isInsideDir('macos', '/a/bcd', '/a/b'), false)
    assert.equal(isInsideDir('linux', '/a/bcd', '/a/b'), false)

    // Trailing separators mean nothing, on either platform.
    assert.equal(isInsideDir('macos', '/a/b/c', '/a/b/'), true)
    assert.equal(isInsideDir('windows', 'C:\\a\\b\\c', 'C:\\a\\b\\'), true)

    // Case, exactly as `samePath` has it: significant on Linux, nowhere else.
    assert.equal(isInsideDir('windows', 'C:\\A\\b', 'c:\\a'), true)
    assert.equal(isInsideDir('macos', '/A/b', '/a'), true)
    assert.equal(isInsideDir('linux', '/A/b', '/a'), false)
  })

  check('a pasted path survives being pasted', () => {
    // The bug: a POSIX path copied out of one file tree came back as
    // `\Users\me\dev` in the next one, and the tree said "No such folder".
    assert.equal(parseUserPath('macos', '/Users/me/dev'), '/Users/me/dev')
    assert.equal(parseUserPath('macos', '  "/Users/me/my code"  '), '/Users/me/my code')
    assert.equal(parseUserPath('windows', 'C:/Users/me'), 'C:\\Users\\me')
  })

  check('~ expands, and only where it is a home directory', () => {
    assert.equal(parseUserPath('macos', '~/dev', '/Users/me'), '/Users/me/dev')
    assert.equal(parseUserPath('macos', '~', '/Users/me'), '/Users/me')
    // Somebody else's home on POSIX, and an ordinary folder name anywhere.
    assert.equal(parseUserPath('macos', '~root/bin', '/Users/me'), '~root/bin')
    // No home known: left alone rather than mangled into a relative path.
    assert.equal(parseUserPath('macos', '~/dev'), '~/dev')
  })
}

// ---------------------------------------------------------- wheel to a program
{
  // A 15px cell, which is what 13px type at line-height 1 measures.
  const CELL = 15
  const ROWS = 24
  const px = (deltaY) => ({ deltaY, deltaMode: 0 })
  // Whether the event opens a gesture. Most of these are mid-stroke.
  const MID = false
  const START = true

  check('a wheel notch reaches the program as the lines it turned, not one', () => {
    // The bug this file exists for, and it is xterm's rather than ours:
    // `CoreMouseService.consumeWheelEvent` works out how many lines the wheel
    // came to and then `CoreBrowserTerminal` uses that number only to decide
    // whether to report *anything*. One notch in, one report out, however far
    // it turned — so Claude Code moved a line where a real terminal moves three.
    assert.equal(wheelTicks(px(40), CELL, ROWS, 0, MID).ticks, 3)
    assert.equal(wheelTicks(px(-40), CELL, ROWS, 0, MID).ticks, -3)
  })

  check('a notch covers the ground the pane itself would have covered', () => {
    // 100px of wheel scrolls the pane's own scrollback 125px, which is 8 lines
    // of a 15px cell. The program gets the same 8, so one pane does not behave
    // as two depending on which half of it is reading the wheel.
    assert.equal(wheelTicks(px(100), CELL, ROWS, 0, MID).ticks, 8)
  })

  check('a trackpad accumulates instead of rounding away to nothing', () => {
    // Half a line each. Two of them are a line; on its own, one is nothing yet.
    const first = wheelTicks(px(6), CELL, ROWS, 0, MID)
    assert.equal(first.ticks, 0)
    assert.equal(wheelTicks(px(6), CELL, ROWS, first.carry, MID).ticks, 1)
  })

  check('a reversal drops the carry rather than paying it the wrong way', () => {
    // The regression this replaced: carry from a downward stroke was applied to
    // the upward one, which cost the first line of travel and left a whole line
    // of debt behind. Reverse a few times and the pane sticks against you.
    const down = wheelTicks(px(6), CELL, ROWS, 0, MID)
    assert.equal(down.carry, 0.5)
    const up = wheelTicks(px(-6), CELL, ROWS, down.carry, MID)
    // The stroke back is worth exactly what the stroke out was: half a line
    // held, not half a line cancelled.
    assert.equal(up.ticks, 0)
    assert.equal(up.carry, -0.5)
  })

  check('the same stroke travels the same distance in both directions', () => {
    const stroke = [1, 3, 8, 14, 18, 14, 8, 3]
    const travel = (sign) => {
      let carry = 0
      let total = 0
      stroke.forEach((dy, i) => {
        const r = wheelTicks(px(dy * sign), CELL, ROWS, carry, i === 0)
        carry = r.carry
        total += r.ticks
      })
      return Math.abs(total)
    }
    assert.equal(travel(1), travel(-1))
  })

  check('the first event of a gesture always moves at least one line', () => {
    // macOS reports a mouse detent as about four pixels turned slowly — a
    // third of a line here, so three detents in a row would move nothing at all
    // while the carry filled up. That is "the mouse wheel never worked".
    assert.equal(wheelTicks(px(4), CELL, ROWS, 0, MID).ticks, 0)
    assert.equal(wheelTicks(px(4), CELL, ROWS, 0, START).ticks, 1)
    assert.equal(wheelTicks(px(-4), CELL, ROWS, 0, START).ticks, -1)
  })

  check('a floored event carries nothing into the next', () => {
    // It has been paid a line it did not earn; letting the remainder ride as
    // well would hand the next event a stray one on top.
    assert.equal(wheelTicks(px(4), CELL, ROWS, 0, START).carry, 0)
  })

  check('the floor does not fire when the gesture already came to a line', () => {
    // Only the too-small first event is topped up. A real flick is untouched,
    // so opening a stroke fast is not quietly rounded down to one line.
    assert.equal(wheelTicks(px(100), CELL, ROWS, 0, START).ticks, 8)
  })

  check('a stuck device cannot fire a thousand lines at a program', () => {
    // A screen at a time is the ceiling, so a real page-mode wheel still gets
    // its whole page and nothing gets a hundred of them.
    assert.equal(wheelTicks(px(100_000), CELL, ROWS, 0, MID).ticks, ROWS)
    assert.equal(wheelTicks(px(-100_000), CELL, ROWS, 0, MID).ticks, -ROWS)
  })

  check('line and page deltas are read in their own units', () => {
    // Firefox reports lines; nothing Chromium does reports pages, but the
    // conversion is one line each way and cheaper than being wrong.
    assert.equal(wheelTicks({ deltaY: 3, deltaMode: 1 }, CELL, ROWS, 0, MID).ticks, 3)
    assert.equal(wheelTicks({ deltaY: 1, deltaMode: 2 }, CELL, ROWS, 0, MID).ticks, ROWS)
  })

  check('a trackpad stroke is not chunked into notches', () => {
    // The trackpad regression, stated as a test: a finger moving straight down
    // the pad with whole-number deltas used to be judged a mouse and moved
    // three lines an event. Measured, this stroke is worth five lines in total
    // and arrives smoothly rather than in threes.
    let carry = 0
    const ticks = []
    ;[1, 3, 8, 14, 18, 14, 8, 3].forEach((dy, i) => {
      const r = wheelTicks(px(dy), CELL, ROWS, carry, i === 0)
      carry = r.carry
      ticks.push(r.ticks)
    })
    assert.ok(Math.max(...ticks) <= 2, `no event should jump: ${ticks.join(' ')}`)
    assert.equal(ticks.reduce((a, b) => a + b, 0), 6)
  })
}

// --------------------------------------------------------------- orphans
{
  // The only judgement in the app that ends a process the user did not ask to
  // end, so every one of these is a case where it must NOT fire.
  const NOW = 1_000_000_000
  const old = NOW - ORPHAN_GRACE_MS - 1
  const session = (over) => ({ id: 'p1', attached: 0, startedAt: old, ...over })

  check('an unreferenced, unattached, old session is an orphan', () => {
    assert.equal(isOrphan(session(), new Set(['other']), NOW), true)
  })

  check('a referenced pane is never an orphan', () => {
    // Referenced by ANY workspace, not just the open one — a closed workspace
    // can be reopened and must find its shells.
    assert.equal(isOrphan(session(), new Set(['p1']), NOW), false)
  })

  check('a session another instance is attached to is never an orphan', () => {
    assert.equal(isOrphan(session({ attached: 1 }), new Set(['other']), NOW), false)
  })

  check('a session younger than the grace period is never an orphan', () => {
    // The pane exists; the document just has not caught up yet.
    assert.equal(isOrphan(session({ startedAt: NOW - 1000 }), new Set(['other']), NOW), false)
  })

  check('the boundary of the grace period is not an orphan', () => {
    assert.equal(isOrphan(session({ startedAt: NOW - ORPHAN_GRACE_MS }), new Set(['x']), NOW), false)
  })

  check('an empty live set reaps nothing at all', () => {
    // A workspace document that failed to load is indistinguishable from a
    // fresh install, and acting on it would kill every shell the user has.
    assert.deepEqual(selectOrphans([session(), session({ id: 'p2' })], new Set(), NOW), [])
  })

  check('a sweep picks out only the abandoned ones', () => {
    const sessions = [
      session({ id: 'referenced' }),
      session({ id: 'attached-elsewhere', attached: 2 }),
      session({ id: 'just-created', startedAt: NOW - 5 }),
      session({ id: 'abandoned' }),
    ]
    const live = new Set(['referenced', 'some-other-pane'])
    assert.deepEqual(
      selectOrphans(sessions, live, NOW).map((s) => s.id),
      ['abandoned']
    )
  })
}

// ------------------------------------------------------------- event log
console.log('Event log')
{
  check('events are numbered from one and come back in order', () => {
    const log = new EventLog()
    log.emit('pane', 'exit', { paneId: 'p1' })
    log.emit('agent', 'blocked', { paneId: 'p2' })
    const page = log.since(0)
    assert.deepEqual(page.events.map((e) => e.seq), [1, 2])
    assert.deepEqual(page.events.map((e) => e.type), ['exit', 'blocked'])
    assert.equal(page.cursor, 2)
    assert.equal(page.gap, false)
  })

  check('a cursor returns only what came after it', () => {
    const log = new EventLog()
    log.emit('pane', 'a')
    log.emit('pane', 'b')
    log.emit('pane', 'c')
    assert.deepEqual(log.since(2).events.map((e) => e.type), ['c'])
  })

  check('a caught-up reader gets an empty page, not a gap', () => {
    const log = new EventLog()
    log.emit('pane', 'a')
    const page = log.since(1)
    assert.deepEqual(page.events, [])
    assert.equal(page.gap, false)
  })

  check('a cursor from another boot is a gap, not silence', () => {
    // The failure this prevents: a reader holding seq 900 across a restart
    // being told "nothing new" by a log that has only reached 2 — forever.
    const log = new EventLog()
    log.emit('pane', 'a')
    log.emit('pane', 'b')
    const page = log.since(900, { boot: 'a-previous-run' })
    assert.equal(page.gap, true)
    assert.equal(page.events.length, 2, 'and it is given everything still held')
    assert.notEqual(page.boot, 'a-previous-run')
  })

  check('the matching boot is not a gap', () => {
    const log = new EventLog()
    log.emit('pane', 'a')
    assert.equal(log.since(0, { boot: log.boot }).gap, false)
  })

  check('categories filter without renumbering', () => {
    const log = new EventLog()
    log.emit('pane', 'exit')
    log.emit('agent', 'blocked')
    log.emit('alert', 'bell')
    const page = log.since(0, { categories: ['agent', 'alert'] })
    assert.deepEqual(page.events.map((e) => e.seq), [2, 3])
    assert.equal(page.cursor, 3, 'the cursor tracks the log, not the filtered view')
  })

  check('a limit keeps the newest, not the oldest', () => {
    const log = new EventLog()
    for (let i = 0; i < 10; i++) log.emit('pane', `e${i}`)
    const page = log.since(0, { limit: 3 })
    assert.deepEqual(page.events.map((e) => e.type), ['e7', 'e8', 'e9'])
  })

  check('unknown categories are dropped rather than matching nothing', () => {
    assert.deepEqual(parseCategories('agent,nonsense,alert'), ['agent', 'alert'])
    assert.equal(parseCategories('nonsense'), undefined)
    assert.equal(parseCategories(''), undefined)
    assert.equal(parseCategories(undefined), undefined)
  })

  await (async () => {
    const log = new EventLog()
    log.emit('pane', 'already here')
    const t0 = Date.now()
    await log.wait(0, 5000, () => {})
    passed++
    console.log('  ok', 'waiting returns at once when something is already newer')
    assert.ok(Date.now() - t0 < 200)
  })()

  await (async () => {
    const log = new EventLog()
    const waited = log.wait(0, 5000, () => {})
    setTimeout(() => log.emit('agent', 'blocked'), 40)
    await waited
    passed++
    console.log('  ok', 'waiting wakes when an event arrives')
    assert.equal(log.lastSeq, 1)
  })()

  await (async () => {
    const log = new EventLog()
    const t0 = Date.now()
    // The deadline timer is unref'd on purpose — in the app a follower's own
    // socket is what keeps the loop alive, and a pending poll should never be
    // the reason the process cannot exit. Here there is no socket, so the test
    // supplies the reference itself.
    const keepAlive = setTimeout(() => {}, 5000)
    await log.wait(0, 60, () => {})
    clearTimeout(keepAlive)
    passed++
    console.log('  ok', 'waiting gives up at its deadline')
    assert.ok(Date.now() - t0 >= 50)
  })()

  await (async () => {
    // A caller that hangs up must not leave a waiter holding the connection
    // until its deadline.
    const log = new EventLog()
    let abort = () => {}
    const waited = log.wait(0, 60_000, (fn) => (abort = fn))
    abort()
    await waited
    passed++
    console.log('  ok', 'a caller hanging up releases the waiter')
  })()
}

// ------------------------------------------------------------ session vault
console.log('Session vault')
{
  const dir = path.join(out, 'vault')
  const vault = new SessionVault(dir)
  const meta = { label: 'npm run build', cwd: 'C:\proj', workspace: 'w1' }

  check('a substantial transcript is written', () => {
    const file = vault.archive('x'.repeat(500), meta)
    assert.ok(file, 'a path comes back')
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, /^# npm run build/, 'the label is the first line')
    assert.match(text, /# folder:\s+C:\proj/)
    assert.ok(text.includes('x'.repeat(500)), 'and the body survives intact')
  })

  check('a trivial one is not', () => {
    // A pane opened and closed by accident should not leave a file behind.
    assert.equal(vault.archive('hi', meta), null)
    assert.equal(vault.archive('', meta), null)
  })

  check('listing reads the label back out of the file', () => {
    const entries = vault.list()
    assert.ok(entries.length >= 1)
    assert.equal(entries[0].label, 'npm run build')
    assert.ok(entries[0].bytes > 500)
  })

  check('a label that is a path does not become one', () => {
    // The label reaches a filename, and a pane titled with a path would
    // otherwise try to write into directories that do not exist.
    const file = vault.archive('y'.repeat(400), {
      label: 'C:/rootCloud/dev/../x?*|',
      cwd: '',
      workspace: '',
    })
    assert.ok(file)
    assert.equal(path.dirname(file), dir, 'it stays in the vault folder')
    assert.equal(/[?*|]/.test(path.basename(file)), false)
  })

  check('an unwritable folder degrades rather than throwing', () => {
    // A read-only data directory should cost the feature, not the app.
    const nope = new SessionVault(path.join(out, 'vault', 'file-not-a-dir', 'deeper'))
    assert.doesNotThrow(() => nope.list())
  })
}

// ----------------------------------------------------------- hidden panes
{
  const buf = () => ({ pending: [], pendingBytes: 0, pendingTruncated: false })

  check('output is held rather than dropped', () => {
    const b = buf()
    bufferWhileHidden(b, 'one ')
    bufferWhileHidden(b, 'two')
    assert.deepEqual(drainPending(b), { text: 'one two', truncated: false })
  })

  check('draining empties the buffer', () => {
    const b = buf()
    bufferWhileHidden(b, 'x')
    drainPending(b)
    assert.deepEqual(drainPending(b), { text: '', truncated: false })
    assert.equal(b.pendingBytes, 0)
  })

  check('the cap drops the oldest and says so', () => {
    // The tail is what a revealed pane shows; the head is what nobody reads
    // first. So overflow costs the middle, and the pane admits it.
    const b = buf()
    for (const c of ['aaaa', 'bbbb', 'cccc']) bufferWhileHidden(b, c, 8)
    const out = drainPending(b)
    assert.equal(out.text, 'bbbbcccc')
    assert.equal(out.truncated, true)
  })

  check('a single chunk larger than the cap is kept, not discarded', () => {
    // Dropping it would leave a revealed pane blank rather than merely
    // trimmed, which is a worse answer than showing too much.
    const b = buf()
    bufferWhileHidden(b, 'x'.repeat(50), 8)
    assert.equal(drainPending(b).text.length, 50)
  })

  check('an empty write changes nothing', () => {
    const b = buf()
    bufferWhileHidden(b, '')
    assert.equal(b.pending.length, 0)
  })

  check('bytes are counted, not chunks', () => {
    const b = buf()
    bufferWhileHidden(b, 'abc')
    bufferWhileHidden(b, 'de')
    assert.equal(b.pendingBytes, 5)
  })

  check('clearing forgets a replaced shell output', () => {
    const b = buf()
    bufferWhileHidden(b, 'from the old shell', 4)
    clearPending(b)
    assert.deepEqual(drainPending(b), { text: '', truncated: false })
  })
}

// ------------------------------------------------------- agent conversations
{
  console.log('\nRecording an agent conversation')

  const NOW = 1_700_000_000_000
  const TRANSCRIPT = '/home/u/.claude/projects/-home-u-work/aaaaaaaa-bbbb-cccc.jsonl'
  // The transcript of a conversation that has had a turn; anything else has not
  // been written yet, which is what Claude Code does until the first turn ends.
  const onDisk = (p) => p === TRANSCRIPT
  const known = (over) => ({ tool: 'claude', id: 'old-session-id', at: NOW - 60_000, ...over })

  check('a pane with nothing recorded takes what it is given', () => {
    const rec = acceptSession(undefined, { id: 'new-id-9', transcript: '/nope' }, NOW, onDisk)
    assert.equal(rec.id, 'new-id-9')
    // Kept even though the file is not there yet: it is where the conversation
    // will be written, and resuming is what checks whether it was.
    assert.equal(rec.transcript, '/nope')
  })

  check('a startup id does not displace the conversation a pane was having', () => {
    const rec = acceptSession(
      known(),
      { id: 'fresh-id-1', transcript: '/nope', hookEvent: 'SessionStart' },
      NOW,
      onDisk
    )
    // Refused, and held: the record still names the conversation the pane was
    // having, with the unproven id beside it.
    assert.equal(rec.id, 'old-session-id')
    assert.equal(rec.pending.id, 'fresh-id-1')
  })

  check('an id with nowhere to write is refused outright — there is nothing to check later', () => {
    assert.equal(
      acceptSession(known(), { id: 'fresh-id-1', hookEvent: 'SessionStart' }, NOW, onDisk),
      null
    )
  })

  check('the same claim reported twice is not written through again', () => {
    const held = known({ pending: { id: 'fresh-id-1', transcript: '/nope', at: NOW } })
    const rec = acceptSession(
      held,
      { id: 'fresh-id-1', transcript: '/nope', hookEvent: 'SessionStart' },
      NOW,
      onDisk
    )
    assert.equal(rec, null)
  })

  check('a held claim becomes the record once its transcript is written', () => {
    // This is the pane that started a second conversation: the id was refused
    // at SessionStart because nothing was on disk yet, and the transcript
    // arrived when the first turn finished. No hook says so, so the file is
    // what says so — here, on the next report of any kind.
    const held = known({ pending: { id: 'second-conv', transcript: TRANSCRIPT, at: NOW - 30_000 } })
    const rec = acceptSession(held, { id: 'third-id-1', transcript: '/nope' }, NOW, onDisk)
    assert.equal(rec.id, 'second-conv')
    assert.equal(rec.at, NOW - 30_000)
    assert.equal(rec.pending.id, 'third-id-1')
  })

  check('a conversation with a transcript on disk does displace it', () => {
    const rec = acceptSession(
      known(),
      { id: 'resumed-id', transcript: TRANSCRIPT, hookEvent: 'SessionStart' },
      NOW,
      onDisk
    )
    assert.equal(rec.id, 'resumed-id')
  })

  check('so does one the user has just submitted a prompt to', () => {
    const rec = acceptSession(
      known(),
      { id: 'second-conv', transcript: '/nope', hookEvent: 'UserPromptSubmit' },
      NOW,
      onDisk
    )
    assert.equal(rec.id, 'second-conv')
  })

  check('the same conversation re-reporting is not written through every time', () => {
    const rec = acceptSession(
      known({ id: 'same-id-1' }),
      { id: 'same-id-1', hookEvent: 'UserPromptSubmit' },
      NOW,
      onDisk
    )
    assert.equal(rec, null)
  })

  check('but it is written through often enough to keep its TTL fresh', () => {
    const at = NOW - RECORD_REFRESH_MS - 1
    const rec = acceptSession(known({ id: 'same-id-1', at }), { id: 'same-id-1' }, NOW, onDisk)
    assert.equal(rec.at, NOW)
  })

  console.log('\nResuming an agent conversation')

  check('a recorded conversation whose transcript is there is resumed', () => {
    const line = resumeCommand(known({ id: 'aaaaaaaa-bbbb', transcript: TRANSCRIPT }), NOW, onDisk)
    assert.equal(line, 'claude --resume aaaaaaaa-bbbb')
  })

  check('one whose transcript has gone is not — that is the error in the pane', () => {
    const line = resumeCommand(known({ id: 'aaaaaaaa-bbbb', transcript: '/gone' }), NOW, onDisk)
    assert.equal(line, null)
  })

  check('a record from before transcripts were carried is taken at its word', () => {
    const line = resumeCommand(known({ id: 'aaaaaaaa-bbbb' }), NOW, onDisk)
    assert.equal(line, 'claude --resume aaaaaaaa-bbbb')
  })

  check('a fortnight-old conversation is not reopened', () => {
    const at = NOW - 15 * 24 * 60 * 60 * 1000
    assert.equal(resumeCommand(known({ id: 'aaaaaaaa-bbbb', at }), NOW, onDisk), null)
  })

  check('an id that is not one Claude Code would issue never reaches a shell', () => {
    const id = 'x; rm -rf /'
    assert.equal(resumeCommand(known({ id, transcript: TRANSCRIPT }), NOW, onDisk), null)
  })

  check('a pane with no recorded conversation opens at a plain prompt', () => {
    assert.equal(resumeCommand(undefined, NOW, onDisk), null)
  })

  check('a held claim that has since been written is the one resumed', () => {
    // The bug this exists for: without it the line below reopens `aaaaaaaa-old`
    // — the conversation before the one the pane was actually having.
    const line = resumeCommand(
      known({
        id: 'aaaaaaaa-old',
        transcript: '/gone',
        pending: { id: 'aaaaaaaa-new', transcript: TRANSCRIPT, at: NOW - 60_000 },
      }),
      NOW,
      onDisk
    )
    assert.equal(line, 'claude --resume aaaaaaaa-new')
  })

  check('a claim that never wrote anything leaves the record standing', () => {
    const line = resumeCommand(
      known({
        id: 'aaaaaaaa-bbbb',
        transcript: TRANSCRIPT,
        pending: { id: 'aaaaaaaa-idle', transcript: '/nope', at: NOW },
      }),
      NOW,
      onDisk
    )
    assert.equal(line, 'claude --resume aaaaaaaa-bbbb')
  })
}

// -------------------------------------------------------------- release versions
{
  console.log('\nWhich release is newer')

  check('a later patch, minor or major is newer', () => {
    assert.ok(isNewer('1.0.1', '1.0.0'))
    assert.ok(isNewer('1.1.0', '1.0.9'))
    assert.ok(isNewer('2.0.0', '1.9.9'))
  })

  check('10 is after 9, which is where string comparison goes wrong', () => {
    assert.ok(isNewer('1.10.0', '1.9.0'))
    assert.ok(!isNewer('1.9.0', '1.10.0'))
    assert.ok(isNewer('1.0.10', '1.0.9'))
  })

  check('the same version is not an update, however it is spelled', () => {
    assert.ok(!isNewer('1.0.0', '1.0.0'))
    assert.ok(!isNewer('1.2', '1.2.0'))
    assert.ok(!isNewer('1.2.0', '1.2'))
  })

  check('an older release never offers itself', () => {
    assert.ok(!isNewer('1.0.0', '1.0.1'))
    assert.ok(!isNewer('0.9.9', '1.0.0'))
  })

  check('a version this cannot rank stays quiet rather than nagging', () => {
    // The one that caught the first spelling of this: `1.2.0-beta.1` split on
    // dots is four fields, and the fourth made a pre-release outrank the
    // release it precedes. Now anything but a plain dotted number declines.
    assert.ok(!isNewer('1.2.0-beta.1', '1.2.0'))
    assert.ok(!isNewer('1.3.0-rc.1', '1.2.0'))
    assert.ok(!isNewer('', '1.0.0'))
    assert.ok(!isNewer('latest', '1.0.0'))
  })
}

console.log(`\n${passed} checks passed`)

// ---------------------------------------------------------------- screenplay

const { isSceneHeading, outlineOf } = await import(`file://${out}/screenplay.js`)

const SCRIPT = [
  'Title: The Long Walk',
  'Author: Nobody',
  '',
  'INT. KITCHEN - DAY',
  '',
  'He puts the kettle on.',
  '',
  'BOB',
  'I said no.',
  '',
  'ANNA (V.O.)',
  'You always say no.',
  '',
  'BOB',
  '(quietly)',
  'Not always.',
  '',
  'THE END',
  '',
  'EXT. STREET - NIGHT',
  '',
  '/* cut for now',
  'GHOST',
  'I am not in this film.',
  'back in */',
  '',
].join('\n')

check('outlineOf finds the scenes, forced ones included', () => {
  const { scenes } = outlineOf(`${SCRIPT}\n.BLACK\n`)
  assert.deepEqual(
    scenes.map((s) => s.heading),
    ['INT. KITCHEN - DAY', 'EXT. STREET - NIGHT', 'BLACK']
  )
})

check('outlineOf counts cues, not lines, and sorts by who talks most', () => {
  const { characters } = outlineOf(SCRIPT)
  assert.deepEqual(
    characters.map((c) => [c.name, c.cues]),
    [
      ['BOB', 2],
      ['ANNA', 1],
    ]
  )
})

check('outlineOf ignores a shout with nothing under it', () => {
  const { characters } = outlineOf(SCRIPT)
  assert.ok(!characters.some((c) => c.name === 'THE END'))
})

check('outlineOf leaves the boneyard out of the cast', () => {
  const { characters } = outlineOf(SCRIPT)
  assert.ok(!characters.some((c) => c.name === 'GHOST'))
})

check('outlineOf points at the line the name is on', () => {
  const { characters } = outlineOf(SCRIPT)
  const bob = characters.find((c) => c.name === 'BOB')
  assert.equal(SCRIPT.split('\n')[bob.line], 'BOB')
})

check('isSceneHeading takes both orders of the combined slug', () => {
  for (const slug of [
    'INT. KITCHEN - DAY',
    'EXT. STREET - NIGHT',
    'EST. TOWN - DAY',
    'INT./EXT. CAR - DAY',
    'INT/EXT CAR - DAY',
    // These two were refused: the pattern allowed INT before /EXT and not the
    // reverse, so half the combined slugs were missing from the outline too.
    'EXT./INT. CAR - DAY',
    'EXT/INT CAR - DAY',
    'I/E CAR - DAY',
  ]) {
    assert.ok(isSceneHeading(slug), slug)
  }
})

check('outlineOf keeps the shouting elements out of the cast', () => {
  const script = ['>THE END<', 'under it', '', '~LA LA LA', 'under it', ''].join('\n')
  assert.deepEqual(outlineOf(script).characters, [])
})

// ---------------------------------------------------------------- emoji width

import xtermHeadless from '@xterm/headless'
import unicode11 from '@xterm/addon-unicode11'

const { emojiWidthProvider, EMOJI_WIDTH_VERSION } = await import(`file://${out}/emojiWidth.js`)

/** Columns the cursor has advanced after writing `text`, with or without the fix. */
function columns(text, fixed) {
  const term = new xtermHeadless.Terminal({ cols: 200, rows: 10, allowProposedApi: true })
  if (fixed) {
    term.unicode.register(emojiWidthProvider())
    term.unicode.activeVersion = EMOJI_WIDTH_VERSION
  } else {
    term.loadAddon(new unicode11.Unicode11Addon())
    term.unicode.activeVersion = '11'
  }
  return new Promise((done) => term.write(text, () => done(term.buffer.active.cursorX)))
}

check('an emoji presentation sequence takes two cells', async () => {
  // Both sides were measured before this existed: xterm said 1, `string-width`
  // — which every Node CLI lays its output out with — said 2. That one column
  // per emoji is what shifted a repainted line onto the wrong cells.
  for (const [name, seq] of [
    ['warning', '\u26A0\uFE0F'],
    ['info', '\u2139\uFE0F'],
    ['gear', '\u2699\uFE0F'],
    ['pencil', '\u270F\uFE0F'],
  ]) {
    assert.equal(await columns(seq, false), 1, `${name} was already right`)
    assert.equal(await columns(seq, true), 2, name)
  }
})

check('everything else keeps the width Unicode 11 gave it', async () => {
  for (const [name, text] of [
    ['plain letter', 'a'],
    ['bare warning, no selector', '\u26A0'],
    ['emoji codepoint', '\u{1F680}'],
    ['sparkles', '\u2728'],
    ['CJK', '\u6F22'],
    ['combining accent', 'e\u0301'],
    ['a whole word', 'sliders'],
  ]) {
    assert.equal(await columns(text, true), await columns(text, false), name)
  }
})

check('the packed property layout this depends on still holds', async () => {
  // `charProperties` returns a number xterm packs itself and the public API
  // gives no way to read — bit 0 joins, bits 1-2 are the width. emojiWidth.ts
  // reproduces that, so it is checked here against the real provider rather
  // than trusted. If xterm ever repacks these, this fails before a terminal does.
  let inner = null
  new unicode11.Unicode11Addon().activate({ unicode: { register: (p) => (inner = p) } })
  assert.ok(inner, 'the addon registered no provider')

  const plain = inner.charProperties(0x61, 0)
  assert.equal((plain >> 1) & 3, 1, 'a is one cell')
  assert.equal(plain & 1, 0, 'a joins nothing')

  const wide = inner.charProperties(0x1f680, 0)
  assert.equal((wide >> 1) & 3, 2, 'a rocket is two cells')
})
