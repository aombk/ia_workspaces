/**
 * Holding the machine awake while an agent is working.
 *
 * The Electron half. Everything that decides *whether* to hold it lives in
 * `shared/powerLock.ts` as a pure function over a list of panes — this file
 * owns the blocker itself, the mains-or-battery signal, and the clock. The
 * split is the point: the part with judgement in it can be tested without an
 * app, and the part that cannot be tested has no judgement in it.
 *
 * The problem being solved costs a whole night when it happens. An agent is
 * given a long job, the machine is left to get on with it, and it suspends ten
 * minutes later with the job a tenth done. Nothing is lost and nothing
 * happened, and you find out in the morning.
 *
 * ## One blocker, never two
 *
 * `powerSaveBlocker.start` hands back an id and will happily hand back a second
 * one. Two ids is a leak with no symptom — the machine simply stops sleeping
 * forever, and nobody notices a laptop *not* suspending until the battery is
 * flat. So there is exactly one id here at any moment, `stop` is only ever
 * called on an id that is live, and the field is cleared before the call rather
 * than after it so a throw cannot leave a dead id behind.
 *
 * ## Why there is a timer as well as events
 *
 * Staleness is the safety net — a pane that claims to be working but has gone
 * quiet stops counting after `STALE_REPORT_MS`. That is a fact about the
 * passage of time, and time does not raise an event. Without a timer, the last
 * agent state change would be the last evaluation, and a crashed agent would
 * hold the lock until the app was quit: precisely the failure the staleness
 * rule exists to prevent.
 *
 * ## Why the timer is not always running
 *
 * Because for almost the whole life of the app there is nothing for it to
 * notice. A timer that ticks every fifteen seconds from launch to quit spends
 * the overwhelming majority of those ticks filtering an empty array on a
 * machine where no agent has run for hours — and the entire point of this file
 * is not wasting a laptop's power on things that do not need doing.
 *
 * So it runs only while something could actually change under it: the gate is
 * open — the feature is on, and the power source allows it — and at least one
 * pane still claims to be working. Nothing claiming to work means nothing to
 * expire, and the report that starts the next run is itself an event that
 * arms this again.
 */
import { powerMonitor, powerSaveBlocker } from 'electron'
import { shouldHoldAwake, type AwakeVerdict, type KeepAwakeMode } from '../shared/powerLock'
import type { PaneAgentState } from '../shared/types'

/**
 * How often the verdict is recomputed with nothing else prompting it.
 *
 * This used to be fifteen seconds, justified by needing to beat the shortest
 * sleep timer anybody sets so that an agent *starting* work was covered before
 * the machine went down. That reasoning was left over from before the fast
 * path existed: starting is an event, and `main.ts` calls `evaluate` on it. So
 * is a power source changing, a setting changing, and a quiet pane finding its
 * voice again. Nothing that begins a hold waits for this timer.
 *
 * What is left is the one transition with no event behind it — a pane going
 * quiet — and being slow to notice that costs nothing but a little extra
 * wakefulness. Thirty seconds against a five-minute staleness window is a tenth
 * of the deadline, and half the wakeups.
 */
const POLL_MS = 30_000

export interface PowerLockStatus extends AwakeVerdict {
  /**
   * Whether this machine can actually be held awake.
   *
   * Not a platform check. Linux needs a session manager over DBus and quietly
   * does nothing without one, so the only honest test is to ask for a blocker
   * and then ask whether it took. Reported rather than hidden, because a lock
   * we do not really hold is worth saying out loud — the alternative is a user
   * who trusts a promise the app is not keeping.
   */
  supported: boolean
}

export class PowerLock {
  /** The live blocker, or null. Never more than one. */
  private id: number | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private disposed = false
  /** Set once a blocker has been asked for and refused. See `supported`. */
  private refused = false
  private last: AwakeVerdict = { hold: false, reason: 'idle', holding: [] }

  constructor(
    private readonly panes: () => PaneAgentState[],
    private readonly mode: () => KeepAwakeMode,
    private readonly now: () => number = () => Date.now()
  ) {
    // A power source that changes is the one event that must not wait for the
    // poll: unplugging a laptop under `'ac'` should drop the lock there and
    // then, while the user is still holding the cable and able to connect the
    // two events.
    powerMonitor.on('on-ac', this.evaluate)
    powerMonitor.on('on-battery', this.evaluate)
    // Belt and braces. The machine is going down anyway — if it is going down
    // with our blocker still registered, that is a state worth not being in.
    powerMonitor.on('suspend', this.release)

    this.evaluate()
  }

  /**
   * Recompute and act. Safe to call as often as anything likes: it is a filter
   * over a short array and a comparison, and it only touches the blocker when
   * the answer actually changed.
   */
  evaluate = (): void => {
    if (this.disposed) return

    const panes = this.panes().map((p) => ({
      paneId: p.paneId,
      state: p.state,
      updatedAt: p.updatedAt,
      lastOutputAt: p.lastOutputAt,
      waitingUntil: p.limit?.byItself ? p.limit.until : undefined,
    }))
    const verdict = shouldHoldAwake(panes, this.mode(), powerMonitor.onBatteryPower, this.now())
    this.last = verdict

    if (verdict.hold) this.acquire()
    else this.release()

    // Armed on what could still change without anyone saying so. A pane that
    // claims to be working can go quiet; nothing else here moves on its own.
    // `'off'` and `'battery'` are the gate being shut, and it only reopens on
    // an event that calls this again.
    const gateOpen = verdict.reason !== 'off' && verdict.reason !== 'battery'
    this.arm(gateOpen && panes.some((p) => p.state === 'working' || p.waitingUntil !== undefined))
  }

  /** Starts or stops the safety-net poll. Idempotent in both directions. */
  private arm(wanted: boolean): void {
    if (wanted === (this.timer !== null)) return
    if (!wanted) {
      if (this.timer) clearInterval(this.timer)
      this.timer = null
      return
    }
    this.timer = setInterval(() => this.evaluate(), POLL_MS)
    // Unreferenced so this interval alone can never be the reason the process
    // stays alive. A wake lock that keeps the app running would be a joke at
    // its own expense.
    this.timer.unref?.()
  }

  private acquire(): void {
    if (this.id !== null) return

    // `prevent-app-suspension` and not `prevent-display-sleep`. The screen is
    // allowed to go dark — we are keeping the machine running, not the monitor
    // lit, and holding a display up all night to watch a build run is a
    // different feature and a worse one.
    const id = powerSaveBlocker.start('prevent-app-suspension')

    // Asked rather than assumed, because this is where Linux tells the truth:
    // with no session manager to talk to, `start` returns an id for a blocker
    // that was never established. An id we cannot rely on is worse than none,
    // so it is stopped immediately and the answer remembered.
    if (!powerSaveBlocker.isStarted(id)) {
      this.refused = true
      try {
        powerSaveBlocker.stop(id)
      } catch {
        // Nothing to undo — it was never started. Swallowed because the only
        // thing a throw here could mean is the same "no" said twice.
      }
      return
    }

    this.refused = false
    this.id = id
  }

  /** Idempotent, and safe to call from a shutdown path that may run twice. */
  release = (): void => {
    const id = this.id
    if (id === null) return
    // Cleared first, so a throw inside `stop` cannot leave this object
    // believing it still owns a blocker it has already let go of.
    this.id = null
    try {
      powerSaveBlocker.stop(id)
    } catch {
      // Already stopped, or the process is on its way down. Either way there is
      // no blocker left to worry about, which is the outcome we wanted.
    }
  }

  /** What is being held and why, for anything that wants to show it. */
  status(): PowerLockStatus {
    return { ...this.last, supported: !this.refused }
  }

  dispose(): void {
    this.disposed = true
    this.arm(false)
    powerMonitor.off('on-ac', this.evaluate)
    powerMonitor.off('on-battery', this.evaluate)
    powerMonitor.off('suspend', this.release)
    this.release()
  }
}
