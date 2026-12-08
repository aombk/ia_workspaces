/**
 * The app's first line of code: turns on Node's compile cache, then loads the
 * app.
 *
 * Node keeps the bytecode it compiled for a file and reuses it next time,
 * provided the cache is switched on before the file is loaded. The app is one
 * 900 KB bundle, so it has to be done from a file that loads it rather than
 * from inside it. The cache is keyed by the file's contents, so an update
 * simply compiles afresh once.
 *
 * `package.json`'s `main` still names `main/main.js`, which is this; the app
 * is `main/app.js` beside it, so every path the app works out from
 * `__dirname` is unchanged.
 */
import * as nodeModule from 'node:module'

try {
  ;(nodeModule as { enableCompileCache?: () => unknown }).enableCompileCache?.()
} catch {
  // An older runtime, or a cache folder it cannot write: start as before.
}

require('./app.js')
