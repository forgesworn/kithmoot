import type { CompressedFrame } from './wire.js'

type AudioFrame = CompressedFrame & { sequence: number }

// A missing packet must never delay the next one when the speaker is
// running out of audio. Reserve one Opus period for decoding and handoff.
const RESERVE_MS = 20
const MAX_WAIT_MS = 40
const MAX_DISTANCE = 4
const MAX_BYTES = 1500

/** One authenticated audio publication. Use only the existing PCM lead.
 * Missing packets never create more latency on an empty or unknown queue. */
export class AudioFrameOrder {
  #cursor = -1
  #highest = -1
  #pending: AudioFrame[] = []
  #until = Infinity
  #closed = false
  #recovered = 0
  #skipped = 0
  constructor(
    private readonly submit: (frame: AudioFrame) => boolean,
    private readonly now: () => number,
    private readonly leadMs?: () => number,
  ) {}

  #budget(): number {
    const lead = this.leadMs?.() ?? 0
    return Number.isFinite(lead) ? Math.min(MAX_WAIT_MS, lead - RESERVE_MS) : 0
  }

  #emit(frame: AudioFrame) {
    if (this.#closed) return
    if (frame.sequence <= this.#cursor) { this.#skipped++; return }
    if (this.submit(frame)) {
      if (frame.sequence < this.#highest) this.#recovered++
      this.#cursor = frame.sequence
    }
  }

  #drain(force: boolean) {
    while (this.#pending.length && (force || this.#pending[0].sequence === this.#cursor + 1))
      this.#emit(this.#pending.shift()!)
    if (!this.#pending.length) this.#until = Infinity
  }

  push(frame: AudioFrame) {
    if (this.#closed) return
    if (this.#pending.length) this.tick()
    this.#highest = Math.max(this.#highest, frame.sequence)
    const distance = frame.sequence - this.#cursor
    if (distance <= 1) {
      this.#emit(frame)
      if (this.#pending.length) this.#drain(false)
      return
    }
    const budget = this.#cursor >= 0 && distance <= MAX_DISTANCE &&
      frame.durationUs === 20_000 && frame.data.length <= MAX_BYTES ? this.#budget() : 0
    if (budget <= 0 && !this.#pending.length) {
      this.#emit(frame)
      return
    }
    // The opener has already rejected replays. At most three distinct
    // successors fit, and later arrivals cannot extend the first deadline.
    this.#until = Math.min(this.#until, this.now() + budget)
    this.#pending.push(frame)
    this.#pending.sort((a, b) => a.sequence - b.sequence)
    if (budget <= 0) this.#drain(true)
  }

  tick() {
    if (this.#pending.length && (this.now() >= this.#until || this.#budget() <= 0)) this.#drain(true)
  }

  reset() {
    this.#pending.length = 0
    this.#cursor = this.#highest
    this.#until = Infinity
  }
  close() { this.#closed = true; this.reset() }
  stats() { return { pending: this.#pending.length, recovered: this.#recovered, skipped: this.#skipped } }
}
