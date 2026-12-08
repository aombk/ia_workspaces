/**
 * How far behind a pane's terminal is, and when to pause its shell.
 *
 * xterm.js queues what it is given and parses it a slice per frame. Handed
 * output faster than that — `cat` of a large log, a build spewing at full
 * speed — the queue grows without limit, every frame goes to parsing, and the
 * whole window stops answering. The shell was never told: it kept writing,
 * the session host kept reading, and the app kept forwarding.
 *
 * So every write is counted in and, when xterm says it has parsed it, counted
 * out. Past `high` the shell is paused; back under `low` it runs again. The
 * gap between the two is what keeps it from flapping on every chunk. A paused
 * shell simply blocks the program writing to it, which is what a slow terminal
 * has always done — nothing is dropped.
 *
 * Only for panes on screen. A hidden pane does not write to xterm at all; its
 * output is capped in `paneBuffer.ts`, and pausing it would stall a build
 * nobody is looking at for no gain.
 */

/** Unparsed output past which the shell is paused: a fraction of a second of parsing. */
export const FLOW_HIGH = 1024 * 1024
/** And under which it runs again. */
export const FLOW_LOW = 256 * 1024

export class WriteFlow {
  private inflight = 0
  private held = false

  constructor(
    private readonly setHeld: (held: boolean) => void,
    private readonly high = FLOW_HIGH,
    private readonly low = FLOW_LOW
  ) {}

  /** `size` was handed to the terminal. Returns the callback to give its write. */
  wrote(size: number): () => void {
    this.inflight += size
    if (!this.held && this.inflight > this.high) {
      this.held = true
      this.setHeld(true)
    }
    let done = false
    return () => {
      if (done) return
      done = true
      this.inflight = Math.max(0, this.inflight - size)
      if (this.held && this.inflight <= this.low) {
        this.held = false
        this.setHeld(false)
      }
    }
  }

  /** The terminal is gone or replaced: forget the count, and never leave the shell paused. */
  reset(): void {
    this.inflight = 0
    if (this.held) {
      this.held = false
      this.setHeld(false)
    }
  }

  get isHeld(): boolean {
    return this.held
  }
}
