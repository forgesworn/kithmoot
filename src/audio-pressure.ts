export function hasAudioPressure(played: number, missed: number): boolean {
  return played >= 0 && missed >= 3 && missed * 20 >= played + missed
}

/** Hysteresis shared by forwarded audio deadlines and WebRTC loss reports.
 * Count one observation per fresh sample. The caller chooses the media
 * budget, sample interval and expiry when observations stop. */
export class AudioPressure {
  #bad = 0
  #recovery: { played: number; missed: number }[] = []

  reset(): void {
    this.#bad = this.#recovery.length = 0
  }

  sample(played: number, missed: number, reduced: boolean, packetPressure = false): 'reduce' | 'restore' | undefined {
    const pressure = packetPressure || hasAudioPressure(played, missed)
    this.#bad = pressure ? this.#bad + 1 : 0
    if (packetPressure) this.#recovery.length = 0
    else if (reduced && played > 0 && missed >= 0) {
      this.#recovery.push({ played, missed })
      if (this.#recovery.length > 5) this.#recovery.shift()
    } else this.#recovery.length = 0
    if (this.#bad >= 2) return 'reduce'
    // Allow the occasional miss while the path recovers.
    if (!pressure && this.#recovery.length === 5) {
      const losses = this.#recovery.reduce((n, tick) => n + tick.missed, 0)
      const received = this.#recovery.reduce((n, tick) => n + tick.played, 0)
      if (losses * 50 <= received + losses) return 'restore'
    }
    return undefined
  }
}
