/**
 * The icons a workspace can wear in the sidebar instead of its dot.
 *
 * Outlines on a 24 by 24 grid rather than an icon font or emoji: they are
 * painted in the workspace's own colour, which an emoji cannot be, and they
 * look the same on every machine. Ids are what is saved, so an id never
 * changes meaning; a new icon is a new entry. The common ones are drawn here;
 * the rest, in `workspaceIconSet.ts`, are picked from Lucide.
 */
import { ICON_SET } from './workspaceIconSet'

export interface WorkspaceIcon {
  id: string
  label: string
  /** SVG path data, stroked and not filled. */
  d: string
  /** The heading it sits under in the picker. */
  group?: string
  /** Other words the picker's search finds it by. */
  words?: string
}

const COMMON: readonly WorkspaceIcon[] = [
  { id: 'folder', label: 'Folder', d: 'M3 6h6l2 3h10v10H3z' },
  { id: 'code', label: 'Code', d: 'M8 6l-6 6 6 6M16 6l6 6-6 6' },
  { id: 'terminal', label: 'Terminal', d: 'M4 6l6 6-6 6M12 19h8' },
  { id: 'globe', label: 'Web', d: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M3 12h18M12 3c-5 5-5 13 0 18c5-5 5-13 0-18' },
  { id: 'database', label: 'Database', d: 'M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0M4 6v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0' },
  { id: 'server', label: 'Server', d: 'M3 4h18v7H3zM3 13h18v7H3zM7 7.5h1M7 16.5h1' },
  { id: 'cube', label: '3D', d: 'M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10' },
  { id: 'layers', label: 'Layers', d: 'M12 3l10 5-10 5L2 8zM2 13l10 5 10-5' },
  { id: 'image', label: 'Image', d: 'M3 4h18v16H3zM3 17l5-5 4 4 4-5 5 5M8 8h.5' },
  { id: 'film', label: 'Video', d: 'M3 4h18v16H3zM10 8.5v7l6-3.5z' },
  { id: 'music', label: 'Music', d: 'M9 18V5l11-2v13M3 18a3 3 0 1 0 6 0a3 3 0 1 0-6 0M14 16a3 3 0 1 0 6 0a3 3 0 1 0-6 0' },
  { id: 'wave', label: 'Audio', d: 'M3 10v4M7.5 6v12M12 3v18M16.5 7v10M21 10v4' },
  { id: 'pen', label: 'Writing', d: 'M4 20l1-5L16 4l4 4L9 19zM13 7l4 4' },
  { id: 'book', label: 'Book', d: 'M12 6c-3-2-6-2-9-1v14c3-1 6-1 9 1c3-2 6-2 9-1V5c-3-1-6-1-9 1v14' },
  { id: 'chart', label: 'Chart', d: 'M3 3v18h18M8 17v-5M13 17V7M18 17v-8' },
  { id: 'flask', label: 'Experiment', d: 'M8 3h8M10 3v6L4 20h16L14 9V3M7 15h10' },
  { id: 'bug', label: 'Bug', d: 'M7 13a5 6 0 1 0 10 0a5 6 0 1 0-10 0M9 8a3 3 0 0 1 6 0M12 9v10M2 13h5M17 13h5M4 6l4 4M20 6l-4 4M4 20l4-3M20 20l-4-3' },
  { id: 'bolt', label: 'Bolt', d: 'M13 2L4 14h7l-1 8 10-13h-8z' },
  { id: 'game', label: 'Game', d: 'M7 7h10a5 5 0 0 1 5 6l-1 4a2 2 0 0 1-4 1l-2-3H9l-2 3a2 2 0 0 1-4-1l-1-4a5 5 0 0 1 5-6M8 9.5v3M6.5 11h3M16 11h.5' },
  { id: 'phone', label: 'Phone', d: 'M6 2h12v20H6zM11 18.5h2' },
  { id: 'cart', label: 'Shop', d: 'M2 4h3l3 12h11l2-9H6M8 20.5h1M17 20.5h1' },
  { id: 'lock', label: 'Lock', d: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4' },
  { id: 'home', label: 'Home', d: 'M3 11l9-8 9 8M5 9.5V21h14V9.5M10 21v-6h4v6' },
  { id: 'star', label: 'Star', d: 'M12 2.5l3 6.3 6.8.9-5 4.8 1.3 6.9-6.1-3.4-6.1 3.4 1.3-6.9-5-4.8 6.8-.9z' },
  { id: 'heart', label: 'Heart', d: 'M12 21C5 16 2 12 2 8a5 5 0 0 1 10-2a5 5 0 0 1 10 2c0 4-3 8-10 13z' },
  { id: 'flag', label: 'Flag', d: 'M5 22V3h14l-3 5 3 5H5' },
  { id: 'cloud', label: 'Cloud', d: 'M7 19a5 5 0 0 1-.5-10a6 6 0 0 1 11.5 1a4.5 4.5 0 0 1-.5 9z' },
]

export const WORKSPACE_ICONS: readonly WorkspaceIcon[] = [
  ...COMMON.map((icon) => ({ ...icon, group: 'Common' })),
  ...ICON_SET.filter((icon) => !COMMON.some((c) => c.id === icon.id)),
]

/** Icons matching every word typed, by name first. All of them for nothing. */
export function findIcons(query: string): readonly WorkspaceIcon[] {
  const words = query.toLowerCase().split(/[\s-]+/).filter(Boolean)
  if (!words.length) return WORKSPACE_ICONS
  const name = (icon: WorkspaceIcon) => `${icon.label} ${icon.id}`.toLowerCase()
  const hits = WORKSPACE_ICONS.filter((icon) => {
    const all = `${name(icon)} ${icon.words ?? ''} ${icon.group ?? ''}`.toLowerCase()
    return words.every((w) => all.includes(w))
  })
  const byName = (icon: WorkspaceIcon) => (words.every((w) => name(icon).includes(w)) ? 0 : 1)
  return [...hits].sort((a, b) => byName(a) - byName(b))
}

const BY_ID = new Map(WORKSPACE_ICONS.map((icon) => [icon.id, icon]))

/** Null for no icon, and for one this build does not have: both draw the dot. */
export function workspaceIcon(id: string | undefined): WorkspaceIcon | null {
  return (id && BY_ID.get(id)) || null
}

/**
 * An icon id as read from disk. Kept even when this build does not know it, so
 * opening a newer build's state does not throw the choice away.
 */
export function readWorkspaceIcon(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z0-9-]{1,32}$/.test(value) ? value : undefined
}
