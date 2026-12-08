/**
 * Jumping between prompts in a pane's scrollback (Ctrl+Shift+Up / Down, or
 * Cmd+Up / Down on a Mac).
 *
 * The shell integration already marks every prompt with OSC 133;A. Each one
 * gets an xterm marker where it was drawn, and a marker moves with its line as
 * the scrollback grows and is dropped when its line falls off the top. So the
 * prompts are always known by line, and a jump is "the nearest one above or
 * below where I am".
 *
 * "Where I am" needs care at the bottom. There the viewport cannot scroll any
 * further down, so a prompt in the last screenful cannot be brought to the top
 * of it: the view stays put, and the next press would measure from the same
 * place and land on the same prompt for ever. So the line last jumped to is
 * remembered, and used for as long as the view is where that jump left it.
 */

export interface PromptLines {
  /** Absolute buffer lines of the prompts still in the scrollback, any order. */
  lines: number[]
  /** First line on screen. */
  viewportY: number
  /** The furthest the view can scroll: the first line of the last screenful. */
  baseY: number
  /** The cursor's absolute line: where the current prompt is, at the bottom. */
  cursorLine: number
}

/** Where a pane's last jump went, and where the view was left by it. */
export interface JumpMemory {
  line: number
  viewportY: number
}

/**
 * The prompt line to go to, or `'bottom'` for past the last one, or null when
 * there is nowhere to go.
 */
export function promptTarget(
  p: PromptLines,
  dir: -1 | 1,
  memory: JumpMemory | null
): number | 'bottom' | null {
  const anchor =
    memory && memory.viewportY === p.viewportY
      ? memory.line
      : p.viewportY >= p.baseY
        ? p.cursorLine
        : p.viewportY
  const sorted = [...p.lines].sort((a, b) => a - b)
  if (dir < 0) {
    for (let i = sorted.length - 1; i >= 0; i--) if (sorted[i] < anchor) return sorted[i]
    return null
  }
  for (const line of sorted) if (line > anchor && line < p.cursorLine) return line
  return p.viewportY < p.baseY || memory ? 'bottom' : null
}
