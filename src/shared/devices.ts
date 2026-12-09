/**
 * The devices a browser pane's page can be seen as: by you from the pane's
 * device button, by an agent with `iaw browser viewport --device NAME`.
 *
 * Sizes are CSS pixels, a common model of each kind rather than any one
 * product; `mobile` lays the page out as a phone or tablet browser does
 * (the page's viewport meta tag counts) and sends a mobile browser's user
 * agent, so sites that pick their phone version by it serve that.
 */
export interface DevicePreset {
  name: DeviceName
  label: string
  width: number
  height: number
  mobile: boolean
}

export type DeviceName = 'phone' | 'tablet' | 'laptop' | 'desktop'

export const DEVICES: readonly DevicePreset[] = [
  { name: 'phone', label: 'Phone', width: 390, height: 844, mobile: true },
  { name: 'tablet', label: 'Tablet', width: 820, height: 1180, mobile: true },
  { name: 'laptop', label: 'Laptop', width: 1366, height: 768, mobile: false },
  { name: 'desktop', label: 'Desktop', width: 1920, height: 1080, mobile: false },
]

export function device(name: string): DevicePreset | undefined {
  return DEVICES.find((d) => d.name === name.trim().toLowerCase())
}

/** What the page is being shown as, for a pane to say so. */
export interface BrowserEmulationInfo {
  guestId: number
  /** Null when it is the pane's own size again. */
  width: number | null
  height: number | null
  mobile: boolean
  /** The preset's label, or null for a size given by hand. */
  label: string | null
  /** Set by an agent, not from the pane. */
  byAgent: boolean
}

/**
 * The user agent a mobile layout is sent with: the browser's own, as Chrome
 * on Android words it (a phone says `Mobile`, a tablet does not). Exported
 * for the tests.
 */
export function mobileUserAgent(desktop: string, phone: boolean): string {
  const ua = desktop.replace(/\([^)]*\)/, '(Linux; Android 14; K)').replace(/\s+Electron\/\S+/, '').replace(/\s+ia[_-]?workspaces\/\S+/i, '')
  return phone ? ua.replace(/\s+Safari\//, ' Mobile Safari/') : ua
}
