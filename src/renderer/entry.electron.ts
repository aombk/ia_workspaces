import { setBackend } from '../backend'
import { createElectronBackend } from '../backend/electron'
import { start } from './app'
import { applyEarlyChrome } from './themes'

applyEarlyChrome(new URLSearchParams(location.search).get('chrome'))
setBackend(createElectronBackend())
void start()
