export const MAX_LATE_AUDIO_MS = 200
const REBASE_AFTER_MS = 1_000
const MAX_SAMPLE_GAP_MS = 250
const MAX_CLOCK_DRIFT_PER_MS = .001

/** Track excess delay against the fastest observed arrival for this source.
 * Sender and listener monotonic clocks do not share an origin. */
export class RealtimeAudioTiming {
  #offset = Infinity
  #lastArrival = 0
  #lateRun?: { firstArrival: number; firstTimestamp: number; lowestOffset: number }

  observe(timestampUs: number, now: number): boolean {
    const timestamp = timestampUs / 1_000
    const offset = now - timestamp
    this.#offset = Math.min(offset, this.#offset + (now - this.#lastArrival) * MAX_CLOCK_DRIFT_PER_MS)
    if (now - this.#lastArrival > MAX_SAMPLE_GAP_MS) this.#lateRun = undefined
    this.#lastArrival = now

    if (!this.isLate(timestampUs, now)) {
      this.#lateRun = undefined
      return true
    }

    const late = this.#lateRun ??= { firstArrival: now, firstTimestamp: timestamp, lowestOffset: offset }
    late.lowestOffset = Math.min(late.lowestOffset, offset)
    // A real delay step can persist on a new route. Require sustained
    // arrivals and sender time advancing at playback pace before rebasing.
    const elapsed = now - late.firstArrival
    if (elapsed < REBASE_AFTER_MS) return false
    if (timestamp - late.firstTimestamp < elapsed - MAX_LATE_AUDIO_MS) {
      // Delay is still growing. Keep rejecting stale audio, but measure
      // the next second from here. A stream that settles at normal pace
      // cannot make up a permanent deficit from the start of the stall.
      this.#lateRun = { firstArrival: now, firstTimestamp: timestamp, lowestOffset: offset }
      return false
    }
    this.#offset = late.lowestOffset
    this.#lateRun = undefined
    return !this.isLate(timestampUs, now)
  }

  isLate(timestampUs: number, now: number): boolean {
    return now - timestampUs / 1_000 - this.#offset > MAX_LATE_AUDIO_MS
  }

  reset(): void {
    this.#offset = Infinity
    this.#lastArrival = 0
    this.#lateRun = undefined
  }
}
