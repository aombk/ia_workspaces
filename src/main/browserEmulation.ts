/**
 * Seeing a browser pane's page as another device: laid out at a phone's,
 * a tablet's or a given size, without the pane changing size.
 *
 * Electron's device emulation, unscaled: measured, a scaled one stops the
 * agent's clicks from landing, and a size larger than the pane is simply
 * cut, so the pane fits a big layout into itself by zooming the page out
 * instead (see `browserPane.ts`) and asks here only for sizes it can show.
 *
 * One place for it, because the pane and an agent both set it, a sized
 * screenshot has to put it back after, and the pane shows which is in force.
 */
import { webContents, type WebContents } from 'electron'
import { IPC } from '../shared/ipc'
import { mobileUserAgent, type BrowserEmulationInfo } from '../shared/devices'

export interface EmulationSpec {
  width: number
  height: number
  mobile: boolean
  label: string | null
  byAgent: boolean
}

const current = new Map<number, EmulationSpec>()
/** Each page's own user agent, to put back. */
const ownAgent = new Map<number, string>()

export function emulation(wc: WebContents): EmulationSpec | undefined {
  return current.get(wc.id)
}

/** Lays the page out as `spec`, or as itself again with null; the pane is told. */
export function emulate(wc: WebContents, spec: EmulationSpec | null): void {
  if (wc.isDestroyed()) return
  if (!ownAgent.has(wc.id)) {
    ownAgent.set(wc.id, wc.getUserAgent())
    wc.once('destroyed', () => {
      current.delete(wc.id)
      ownAgent.delete(wc.id)
    })
  }
  if (spec) {
    apply(wc, spec)
    current.set(wc.id, spec)
    const own = ownAgent.get(wc.id)!
    wc.setUserAgent(spec.mobile ? mobileUserAgent(own, spec.width < 600) : own)
  } else {
    wc.disableDeviceEmulation()
    current.delete(wc.id)
    wc.setUserAgent(ownAgent.get(wc.id)!)
  }
  tell(wc)
}

/** Puts it back after something (a sized screenshot) cleared it. */
export function reapply(wc: WebContents): void {
  const spec = current.get(wc.id)
  if (spec && !wc.isDestroyed()) apply(wc, spec)
}

function apply(wc: WebContents, spec: EmulationSpec): void {
  wc.enableDeviceEmulation({
    screenPosition: spec.mobile ? 'mobile' : 'desktop',
    screenSize: { width: spec.width, height: spec.height },
    viewPosition: { x: 0, y: 0 },
    deviceScaleFactor: 0,
    viewSize: { width: spec.width, height: spec.height },
    scale: 1,
  })
}

function tell(wc: WebContents): void {
  const host = wc.hostWebContents
  if (!host || host.isDestroyed()) return
  const spec = current.get(wc.id)
  const info: BrowserEmulationInfo = {
    guestId: wc.id,
    width: spec?.width ?? null,
    height: spec?.height ?? null,
    mobile: spec?.mobile ?? false,
    label: spec?.label ?? null,
    byAgent: spec?.byAgent ?? false,
  }
  host.send(IPC.onBrowserEmulation, info)
}

/** The pane's device button. Only a guest of the window that asks. */
export function emulateFromPane(sender: WebContents, guestId: number, spec: unknown): void {
  const guest = webContents.fromId(guestId)
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== sender) return
  if (spec === null) return emulate(guest, null)
  const s = spec as Partial<EmulationSpec>
  const ok = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 200 && n <= 4000
  if (!ok(s.width) || !ok(s.height)) return
  emulate(guest, { width: s.width!, height: s.height!, mobile: s.mobile === true, label: typeof s.label === 'string' ? s.label.slice(0, 40) : null, byAgent: false })
}
