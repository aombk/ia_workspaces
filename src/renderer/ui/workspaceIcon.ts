import { workspaceIcon, type WorkspaceIcon } from '../../shared/workspaceIcons'

const SVG = 'http://www.w3.org/2000/svg'

/** The icon as an element, in the text colour of whatever it sits in. */
export function iconSvg(icon: Pick<WorkspaceIcon, 'd'>): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('workspace-icon')
  const path = document.createElementNS(SVG, 'path')
  path.setAttribute('d', icon.d)
  svg.appendChild(path)
  return svg
}

/** Puts a workspace's icon, if it has one, in the element that is its dot. */
export function dressDot(dot: HTMLElement, id: string | undefined): void {
  const icon = workspaceIcon(id)
  if (!icon) return
  dot.classList.add('has-icon')
  dot.appendChild(iconSvg(icon))
}
