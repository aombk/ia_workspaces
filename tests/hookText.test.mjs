// The agent's own words from a hook payload, for notifications and the blocked
// bar. Payload shapes as Claude Code, Codex and Gemini send them.
//
// Bundled with esbuild so the real TypeScript runs, like every other suite.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const out = path.join(os.tmpdir(), 'iaw-hooktext-test')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
await build({
  entryPoints: { hookText: 'src/main/hookText.ts' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
})
const { hookText, HOOK_TEXT_MAX } = await import(`file://${out}/hookText.js`)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log('  ok', name)
}

check('Claude Code Notification: its message', () => {
  const hook = {
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash',
  }
  assert.equal(hookText(hook), 'Claude needs your permission to use Bash')
})

check('Stop: the end of the reply, on one line', () => {
  const hook = { hook_event_name: 'Stop', last_assistant_message: 'Done.\n\nAll **17** tests pass.' }
  assert.equal(hookText(hook), 'Done. All **17** tests pass.')
})

check('Gemini AfterAgent: its response', () => {
  assert.equal(hookText({ prompt_response: 'Refactored the parser.' }), 'Refactored the parser.')
})

check('Codex PermissionRequest: the tool and its command', () => {
  const hook = { tool_name: 'Bash', tool_input: { command: 'npm test -- --watch' } }
  assert.equal(hookText(hook), 'Bash: npm test -- --watch')
  assert.equal(hookText({ tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' } }), 'Edit: src/a.ts')
  assert.equal(hookText({ tool_name: 'WebSearch' }), 'WebSearch')
})

check('nothing readable gives null, so the fixed text stays', () => {
  assert.equal(hookText(null), null)
  assert.equal(hookText({ session_id: 'x' }), null)
  assert.equal(hookText({ message: '   \n ' }), null)
  assert.equal(hookText({ message: 42 }), null)
})

check('long text is capped at a character, with an ellipsis', () => {
  const text = hookText({ last_assistant_message: '😀'.repeat(500) })
  assert.equal(Array.from(text).length, HOOK_TEXT_MAX)
  assert.ok(text.endsWith('…'))
  assert.ok(!text.includes('�'))
})

check('escapes and direction overrides cannot reach a notification', () => {
  const text = hookText({ message: 'ok\x1b[31m red‮txt.exe\u0007' })
  assert.equal(text, 'ok [31m red txt.exe')
})

console.log(`\n${passed} checks passed`)
