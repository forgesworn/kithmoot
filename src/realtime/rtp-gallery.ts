import { AudioPressure, hasAudioPressure } from '../audio-pressure.js'
import type { SourceBinding } from './adapter.js'
import { planRealtimeSubscriptions } from './subscriptions.js'

/** Per-viewer operator state. Bind the object to one authenticated connection
 * and one audience generation. A camera selection can only narrow that grant.
 * The control channel must deliver selections reliably, in sequence. */
export class RtpSubscriptions {
  #always = new Set<string>()
  #cameras = new Set<string>()
  #visible = new Set<string>()
  #sequence = 0
  #closed = false

  constructor(remote: readonly SourceBinding[], readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 31) throw Error('Invalid camera budget')
    const all = planRealtimeSubscriptions(remote, new Set(remote.flatMap(r => r.video ? [r.video.id] : [])))
    for (const source of all.remote) {
      if (source.audio) this.#always.add(source.audio.id)
      if (source.video) (source.role === 'camera' ? this.#cameras : this.#always).add(source.video.id)
    }
  }

  select(sequence: number, ids: readonly string[]): boolean {
    if (this.#closed || !Number.isSafeInteger(sequence) || sequence <= this.#sequence ||
      !Array.isArray(ids) || ids.length > this.limit || new Set(ids).size !== ids.length ||
      ids.some(id => !this.#cameras.has(id))) return false
    this.#visible = new Set(ids)
    this.#sequence = sequence
    return true
  }

  allows(id: string): boolean {
    return !this.#closed && (this.#always.has(id) || this.#visible.has(id))
  }

  close(): void {
    this.#closed = true
    this.#always.clear()
    this.#visible.clear()
    this.#cameras.clear()
  }
}

export interface AudioProgress {
  /** Cumulative inbound WebRTC audio samples including concealment. */
  totalSamplesReceived: number
  concealedSamples: number
  receiver?: string
  packetsReceived?: number
  packetsLost?: number
}

/** Receiver-local feedback. The only value that leaves the device is the
 * new list of visible cameras. Don't average an impaired speaker away. */
export class RtpCameraBudget {
  #previous = new Map<string, AudioProgress>()
  #pressure = new AudioPressure()
  #budget: number

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 31) throw Error('Invalid camera budget')
    this.#budget = limit
  }

  visible(page: readonly string[]) { return page.slice(0, this.#budget) }

  /** Sample once a second. Missing, restarted or idle counters cannot
   * justify restoring camera traffic. Use 20 ms units at 48 kHz. */
  sample(current: ReadonlyMap<string, AudioProgress>, expected = current.size): boolean {
    let packetPressure = false
    let missed = 0, played = 0, complete = current.size > 0 && current.size === expected && current.size === this.#previous.size
    const next = new Map<string, AudioProgress>()
    for (const [id, { totalSamplesReceived: total, concealedSamples: concealed, receiver, packetsReceived, packetsLost }] of current) {
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(concealed) || concealed < 0 || total < concealed) {
        complete = false
        continue
      }
      next.set(id, { totalSamplesReceived: total, concealedSamples: concealed, receiver, packetsReceived, packetsLost })
      const before = this.#previous.get(id)
      if (!before || receiver !== before.receiver) { complete = false; continue }
      const count = total - before.totalSamplesReceived, lost = concealed - before.concealedSamples
      if (count <= 0 || lost < 0 || lost > count) { complete = false; continue }
      // Sustained transport loss can precede playout damage. Treat it
      // as an alternative warning, never add it to concealed samples.
      const valid = (n?: number): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0
      if (valid(packetsReceived) && valid(packetsLost) && valid(before.packetsReceived) && valid(before.packetsLost)) {
        const received = packetsReceived - before.packetsReceived, missing = packetsLost - before.packetsLost
        if (hasAudioPressure(received, missing)) packetPressure = true
      }
      const m = lost / 960, p = (count - lost) / 960
      if (played + missed === 0 || (hasAudioPressure(p, m) && !hasAudioPressure(played, missed)) ||
        (hasAudioPressure(p, m) === hasAudioPressure(played, missed) && m * played > missed * p)) {
        missed = m
        played = p
      }
    }
    this.#previous = next
    if (!complete && !packetPressure && !hasAudioPressure(played, missed)) { this.#pressure.reset(); return false }
    const change = this.#pressure.sample(played, missed, this.#budget < this.limit, packetPressure)
    const old = this.#budget
    if (change === 'reduce') this.#budget = old > 1 ? 1 : 0
    if (change === 'restore') this.#budget = Math.min(this.limit, old + 1)
    if (this.#budget !== old) this.#pressure.reset()
    return this.#budget !== old
  }
}
