// The line typed to start a cloud session. The task is free text going onto a
// command line, so where a shell is here to ask, it is asked: the words must
// reach the program as one argument, and nothing in them may be run.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iaw-cloud-'))
const outfile = path.join(dir, 'cloud.mjs')
await build({ entryPoints: ['src/shared/cloudTask.ts'], bundle: true, platform: 'node', format: 'esm', outfile })
const { cloudCommand, cloudWarning } = await import('file://' + outfile.replace(/\\/g, '/'))

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}
const line = (task, shell) => cloudCommand({ kind: 'task', task }, shell)

console.log('Cloud tasks')
check('one line, trimmed, and nothing for nothing', () => {
  assert.equal(line('  fix\r\nthe\ttests \u001b[31m', 'bash'), "claude --cloud 'fix the tests [31m'")
  assert.equal(line(' \n ', 'bash'), null)
  assert.equal(cloudCommand({ kind: 'pickup' }, 'cmd'), 'claude --teleport')
})

const NASTY = `it's "odd" $(echo run) \`echo run\` $HOME %PATH% & echo run; | > x ‘curly’ 100% done! \\`
// What arrives: on Windows a double quote becomes a single one, and a last
// backslash is dropped.
const windows = NASTY.replace(/"/g, "'").replace(/\\$/, '')
const echo = path.join(dir, 'argv.cjs')
fs.writeFileSync(echo, "require('fs').writeFileSync(__dirname + '/got.json', JSON.stringify(process.argv.slice(2)))")
const got = () => JSON.parse(fs.readFileSync(path.join(dir, 'got.json'), 'utf8'))
const run = (shell, exe, args) => {
  const command = line(NASTY, shell).replace(/^claude/, `node ${shell === 'cmd' ? `"${echo}"` : `'${echo}'`}`)
  fs.rmSync(path.join(dir, 'got.json'), { force: true })
  execFileSync(exe, [...args, command], { stdio: 'pipe', windowsVerbatimArguments: shell === 'cmd' })
  return got()
}

if (process.platform === 'win32') {
  check('PowerShell hands it over whole', () => {
    // Through a file: -Command would put it through a second command line.
    const file = path.join(dir, 't.ps1')
    const command = line(NASTY, 'powershell').replace(/^claude/, `node '${echo}'`)
    fs.writeFileSync(file, '\ufeff' + command)
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { stdio: 'pipe' })
    assert.deepEqual(got(), ['--cloud', windows])
  })
  check('cmd hands it over whole, with no variable filled in', () => {
    const [flag, task] = run('cmd', 'cmd.exe', ['/d', '/c'])
    assert.equal(flag, '--cloud')
    assert.ok(!task.includes(process.env.PATH.slice(0, 20)))
    // Every % is followed by a space, which is what stops it naming a variable.
    assert.equal(task, windows.replace(/%/g, '% '))
  })
} else {
  check('sh hands it over exactly', () => {
    assert.deepEqual(run('sh', '/bin/sh', ['-c']), ['--cloud', NASTY])
  })
}
check('a shell of unknown rules gets nothing that means anything in any', () => {
  assert.doesNotMatch(line(NASTY, 'custom').slice('claude --cloud "'.length, -1), /["`$\\%!]/)
})

check('it says what the copy on GitHub is missing, and is quiet when nothing is', () => {
  const repo = { root: 'C:/p', hasRemote: true, ahead: 0, upstream: 'origin/main', branch: 'main', files: [] }
  assert.equal(cloudWarning(repo), '')
  assert.match(cloudWarning({ ...repo, ahead: 2, files: [1] }), /2 saves not sent yet, or 1 changed file not saved yet/)
  assert.match(cloudWarning({ ...repo, upstream: undefined }), /branch "main", which is only on this computer/)
  assert.match(cloudWarning({ ...repo, root: '' }), /not a git repository/)
  assert.match(cloudWarning({ ...repo, hasRemote: false }), /no copy on GitHub/)
})

console.log(`\n${passed} checks passed`)
