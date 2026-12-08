/**
 * Which input modes a running program has switched on in its terminal.
 *
 * A full-screen program (OpenCode, vim, htop) sets them once, when it starts:
 * mouse reporting, focus events, bracketed paste, application cursor keys.
 * The terminal remembers them from then on, and the program assumes it does.
 *
 * Two things lose that memory while the program keeps running:
 *
 * - **A window that takes a pane over** (a reload, a crash recovery, a pane
 *   moved to another window) rebuilds the screen with `REPLAY_RESET` on the
 *   end, which switches every input mode off: right for a fresh shell, wrong
 *   for an OpenCode that is still there. Mouse clicks stop reaching it, a
 *   multi-line paste arrives as separate lines, and it never hears about focus.
 * - **A session host ring that has wrapped.** It keeps the last 2 MB of
 *   output, and the mode sets were in the first few bytes.
 *
 * So the modes are followed as the output goes by, and `restore()` gives the
 * sequence that puts a blank terminal back into the same state.
 *
 * The alternate screen is left out on purpose. A rebuilt screen is drawn in the
 * normal buffer; switching to the alternate one after it would show an empty
 * screen until the program next redraws.
 *
 * Pure, so the session host and the app can both use it.
 */

/** Private modes whose `h` changes what the keyboard, mouse or paste send. */
const TRACKED = new Set([
  1, // DECCKM: arrows send SS3
  9, // X10 mouse
  1000, // mouse: press and release
  1001, // mouse: highlight
  1002, // mouse: drag
  1003, // mouse: any motion
  1004, // focus in/out
  1005, // UTF-8 mouse encoding
  1006, // SGR mouse encoding
  1007, // wheel sends arrows on the alternate screen
  1015, // urxvt mouse encoding
  1016, // SGR pixel mouse encoding
  2004, // bracketed paste
])

/** Private mode 25 (cursor visible) is on by default; a TUI usually hides it. */
const CURSOR = 25

const SEQUENCE = /\x1b(?:\[\?([\d;]*)([hl])|\[!p|([=>c]))/g

/** The tail of a chunk that may be the start of one of the sequences above. */
const PARTIAL = /\x1b(?:\[(?:\?[\d;]*|!)?)?$/

/** A partial sequence longer than this is not one we follow. */
const MAX_CARRY = 64

export class TermModes {
  private readonly on = new Set<number>()
  private keypad = false
  private cursorHidden = false
  private carry = ''

  feed(data: string): void {
    let text = this.carry + data
    this.carry = ''
    const partial = PARTIAL.exec(text)
    if (partial && text.length - partial.index <= MAX_CARRY) {
      this.carry = text.slice(partial.index)
      text = text.slice(0, partial.index)
    }
    SEQUENCE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = SEQUENCE.exec(text))) {
      if (m[2]) {
        const set = m[2] === 'h'
        for (const part of m[1].split(';')) {
          const mode = Number(part)
          if (part === '') continue
          if (mode === CURSOR) this.cursorHidden = !set
          else if (TRACKED.has(mode)) {
            if (set) this.on.add(mode)
            else this.on.delete(mode)
          }
        }
      } else if (m[3] === '=') this.keypad = true
      else if (m[3] === '>') this.keypad = false
      else this.reset() // `ESC c` (full reset) or `CSI ! p` (soft reset)
    }
  }

  /** Back to how a new terminal starts. */
  reset(): void {
    this.on.clear()
    this.keypad = false
    this.cursorHidden = false
  }

  /** True when nothing differs from a new terminal. */
  get isDefault(): boolean {
    return this.on.size === 0 && !this.keypad && !this.cursorHidden
  }

  /**
   * The bytes that switch a terminal in its starting state into this one.
   * Empty when there is nothing to switch.
   */
  restore(): string {
    let out = ''
    for (const mode of [...this.on].sort((a, b) => a - b)) out += `\x1b[?${mode}h`
    if (this.keypad) out += '\x1b='
    if (this.cursorHidden) out += '\x1b[?25l'
    return out
  }
}
