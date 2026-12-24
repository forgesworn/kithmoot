/** Asks for a packet of sound again if it was lost on its way here. Werift
 * does that only for pictures. Sound comes every 20 ms, so the next packets
 * serve as the clock, and nobody who stops talking leaves a timer behind.
 *
 * What arrives late is worth less every moment, so ask at once, then twice
 * more for when the request or the repeat was itself lost, and leave it. */
export const ASK_AT_MS = [0, 100, 200] as const
/** More missing than this is a pause or a dead network, not a lost packet. */
const LONGEST_GAP = 16

export class LostSound {
  #last?: number
  readonly #missing = new Map<number, { since: number; asked: number }>()

  /** Note a packet, and say which others to ask for now, oldest first. */
  arrived(sequence: number, now: number): number[] {
    if (this.#last === undefined) { this.#last = sequence; return [] }
    const ahead = (sequence - this.#last) & 0xffff
    if (ahead >= 0x8000 || !ahead) this.#missing.delete(sequence)
    else {
      if (ahead > LONGEST_GAP) this.#missing.clear()
      else for (let i = 1; i < ahead; i++) this.#missing.set((this.#last + i) & 0xffff, { since: now, asked: 0 })
      this.#last = sequence
    }
    const ask: number[] = []
    for (const [lost, entry] of this.#missing) {
      if (now - entry.since < ASK_AT_MS[entry.asked]!) continue
      ask.push(lost)
      if (++entry.asked === ASK_AT_MS.length) this.#missing.delete(lost)
    }
    return ask
  }
}
