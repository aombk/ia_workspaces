// The session host's job object, for real: a contained process starts a
// grandchild that detaches and is orphaned, and ending only the contained
// process must end the grandchild too. That is the whole promise — nothing the
// host's shells start can outlive the host.
//
// Windows only; elsewhere there is no job object and nothing to check.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { build } from 'esbuild'

if (process.platform !== 'win32') {
  console.log('  skipped: job objects are Windows only')
  console.log('\n0 checks passed')
  process.exit(0)
}

const out = path.join(os.tmpdir(), 'iaw-jobcontain-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({ entryPoints: { job: 'src/host/jobContain.ts' }, bundle: true, platform: 'node', format: 'esm', outdir: out })
const { containInJob } = await import(`file://${out}/job.js`)

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log('  ok', name)
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A stand-in host: on "go" it starts a detached grandchild and prints its pid. */
function host() {
  const code =
    "process.stdin.once('data', () => {" +
    " const g = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { detached: true, stdio: 'ignore' });" +
    ' g.unref(); console.log(g.pid) });' +
    ' setInterval(() => {}, 1000)'
  return spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'inherit'] })
}

async function grandchildOf(child) {
  child.stdin.write('go\n')
  return new Promise((resolve) => child.stdout.once('data', (d) => resolve(Number(String(d).trim()))))
}

const cache = path.join(out, 'cache')

await check('ending the contained host ends the orphan it left behind', async () => {
  const h = host()
  // The first build is the C# compiler, which a cold CI runner can take more
  // than the host's own budget over; that case has its own check below.
  const contained = await containInJob(h.pid, cache, 60_000)
  assert.equal(contained.ok, true, contained.error)
  console.log(`    (contained in ${contained.ms} ms, helper built)`)
  const g = await grandchildOf(h)
  assert.ok(alive(g), 'the grandchild runs while the host does')
  execFileSync('taskkill.exe', ['/PID', String(h.pid), '/F'])
  await sleep(1000)
  const left = alive(g)
  if (left) process.kill(g)
  assert.equal(left, false, 'the orphan died with the host')
})

// The real shape: the host starts a shell through ConPTY, and something in
// that shell detaches. Neither the shell nor ConPTY may be a way out.
await check('an orphan from inside a ConPTY shell ends with the host too', async () => {
  const ptyPath = path.resolve('node_modules/@lydell/node-pty').replace(/\\/g, '/')
  const code =
    "process.stdin.once('data', () => {" +
    ` const pty = require(${JSON.stringify(ptyPath)});` +
    ' const t = pty.spawn(process.execPath, [\'-e\', "const g = require(\'child_process\').spawn(process.execPath, [\'-e\', \'setTimeout(() => {}, 600000)\'], { detached: true, stdio: \'ignore\' }); g.unref(); console.log(\'GC=\' + g.pid); setInterval(() => {}, 1000)"], { cols: 80, rows: 24 });' +
    " let buf = ''; t.onData((d) => { buf += d; const m = /GC=(\\d+)/.exec(buf); if (m) { console.log(m[1]); buf = '' } }) });" +
    ' setInterval(() => {}, 1000)'
  const h = spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'inherit'] })
  const contained = await containInJob(h.pid, cache, 60_000)
  assert.equal(contained.ok, true, contained.error)
  const g = await grandchildOf(h)
  assert.ok(g > 0 && alive(g), 'the shell started a detached process')
  execFileSync('taskkill.exe', ['/PID', String(h.pid), '/F'])
  await sleep(1500)
  const left = alive(g)
  if (left) process.kill(g)
  assert.equal(left, false, 'the orphan died with the host')
})

await check('the helper is built once: the next start loads it', async () => {
  assert.ok(fs.readdirSync(cache).some((f) => f.endsWith('.dll')))
  const h = host()
  const contained = await containInJob(h.pid, cache, 60_000)
  assert.equal(contained.ok, true, contained.error)
  console.log(`    (contained in ${contained.ms} ms from the cached helper)`)
  h.kill()
})

await check('a broken cached helper is thrown away, not a reason to stay uncontained', async () => {
  const broken = path.join(out, 'broken')
  fs.mkdirSync(broken, { recursive: true })
  const dll = fs.readdirSync(cache).find((f) => f.endsWith('.dll'))
  fs.writeFileSync(path.join(broken, dll), 'MZ cut short')
  const h = host()
  const contained = await containInJob(h.pid, broken, 60_000)
  h.kill()
  assert.equal(contained.ok, true, contained.error)
  assert.ok(!fs.existsSync(path.join(broken, dll)), 'the broken file is gone, so the next start builds it again')
})

await check('too slow to build: that start goes without, and the helper is built for the next', async () => {
  const slow = path.join(out, 'slow')
  const h = host()
  const contained = await containInJob(h.pid, slow, 1)
  h.kill()
  assert.equal(contained.ok, false)
  assert.match(contained.error, /timed out.*building the helper/)
  let built = false
  for (let i = 0; i < 120 && !built; i++) {
    await sleep(500)
    built = fs.existsSync(slow) && fs.readdirSync(slow).some((f) => f.endsWith('.dll'))
  }
  assert.ok(built, 'the build carried on by itself')
  await sleep(500)
  const next = host()
  const again = await containInJob(next.pid, slow, 60_000)
  next.kill()
  assert.equal(again.ok, true, again.error)
})

await check('a process that is not there is reported, not thrown', async () => {
  const contained = await containInJob(999_999_999, cache)
  assert.equal(contained.ok, false)
  assert.match(contained.error, /OpenProcess/)
})

console.log(`\n${passed} checks passed`)
