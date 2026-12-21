import { rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Clears the intermediate and artifact folders. `out/` can be deleted whole. */
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

for (const dir of ['out', 'build']) {
  rmSync(path.join(root, dir), { recursive: true, force: true })
}

console.log('[clean] removed out, build')
