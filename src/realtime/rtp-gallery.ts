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

/** Cumulative packets of one incoming stream, and whose it is. */
export interface StreamProgress {
  sender?: string
  receiver?: string
  packetsReceived?: number
  packetsLost?: number
}

export interface AudioProgress extends StreamProgress {
  /** Cumulative inbound WebRTC audio samples including concealment. */
  totalSamplesReceived: number
  concealedSamples: number
}

/** Losses that would keep a reduced page from growing: 2% or more. */
const lossy = (good: number, lost: number) => lost > 0 && lost * 50 >= good + lost

function packetsSince(before: StreamProgress, now: StreamProgress) {
  const valid = (n?: number): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0
  if (!valid(now.packetsReceived) || !valid(now.packetsLost) || !valid(before.packetsReceived) || !valid(before.packetsLost)) return { received: 0, missing: 0 }
  return { received: now.packetsReceived - before.packetsReceived, missing: now.packetsLost - before.packetsLost }
}

/** Samples without trouble after which a connection has shown that it can
 * carry the whole page. */
const PROVEN = 10

/** Receiver-local feedback. The only value that leaves the device is the
 * new list of visible cameras. Don't average an impaired speaker away, but
 * don't give up everybody's cameras for one either: everything comes here
 * over one connection, so trouble of our own reaches other senders' streams
 * too. Somebody whose upload is bad is alone with it.
 *
 * One short hold-up anywhere on the way sounds just like a connection that is
 * too small. So a page that had long been whole comes back in one step. It
 * comes back a camera at a time when the trouble lasts, or comes soon after
 * there were more cameras: those may have been too many. */
export class RtpCameraBudget {
  #previous = new Map<string, AudioProgress>()
  #others = new Map<string, StreamProgress>()
  #pressure = new AudioPressure()
  #budget: number
  #wanted = 0
  #well = 0
  #atOnce = false

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 31) throw Error('Invalid camera budget')
    this.#budget = limit
  }

  visible(page: readonly string[]) {
    if (page.length > this.#wanted) this.#well = 0
    this.#wanted = page.length
    return page.slice(0, this.#budget)
  }

  /** Sample once a second. Missing, restarted or idle counters cannot
   * justify restoring camera traffic. Use 20 ms units at 48 kHz. `others`
   * are streams that are not being listened to: pictures, and muted sound. */
  sample(current: ReadonlyMap<string, AudioProgress>, expected = current.size, others: ReadonlyMap<string, StreamProgress> = new Map()): boolean {
    let complete = current.size > 0 && current.size === expected && current.size === this.#previous.size
    const next = new Map<string, AudioProgress>()
    const speakers: { sender: string; received: number; missing: number; played: number; missed: number }[] = []
    for (const [id, now] of current) {
      const { totalSamplesReceived: total, concealedSamples: concealed, receiver, sender = id } = now
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(concealed) || concealed < 0 || total < concealed) {
        complete = false
        continue
      }
      next.set(id, now)
      const before = this.#previous.get(id)
      if (!before || receiver !== before.receiver) { complete = false; continue }
      const count = total - before.totalSamplesReceived, lost = concealed - before.concealedSamples
      if (count <= 0 || lost < 0 || lost > count) { complete = false; continue }
      speakers.push({ sender, ...packetsSince(before, now), missed: lost / 960, played: (count - lost) / 960 })
    }
    const streams: { sender: string; received: number; missing: number }[] = [...speakers]
    for (const [id, now] of others) {
      const before = this.#others.get(id)
      if (before && before.receiver === now.receiver) streams.push({ sender: now.sender ?? id, ...packetsSince(before, now) })
    }
    this.#previous = next
    this.#others = new Map(others)

    const sum = (values: number[]) => values.reduce((n, value) => n + Math.max(0, value), 0)
    // Under twenty packets say too little.
    const clean = (good: number, lost: number) => good + lost >= 20 && !lossy(good, lost)
    const theirs = ({ sender, received, missing }: typeof speakers[number]) => {
      if (lossy(received, missing)) {
        const rest = streams.filter(stream => stream.sender !== sender)
        return clean(sum(rest.map(stream => stream.received)), sum(rest.map(stream => stream.missing)))
      }
      // It came too late to be played, but it came.
      const rest = speakers.filter(speaker => speaker.sender !== sender)
      return clean(sum(rest.map(speaker => speaker.played)), sum(rest.map(speaker => speaker.missed)))
    }
    const ours = speakers.filter(speaker => !((lossy(speaker.received, speaker.missing) || lossy(speaker.played, speaker.missed)) && theirs(speaker)))
    // Sustained transport loss can precede playout damage. Treat it
    // as an alternative warning, never add it to concealed samples.
    const packetPressure = ours.some(({ received, missing }) => hasAudioPressure(received, missing))
    const pressed = ({ played, missed }: { played: number; missed: number }) => Number(hasAudioPressure(played, missed))
    const { played, missed } = ours.sort((a, b) => pressed(b) - pressed(a) || b.missed * a.played - a.missed * b.played)[0] ??
      // Whoever is heard badly has only themselves to blame, and the rest is well.
      { played: sum(streams.map(stream => stream.received)), missed: 0 }
    if (!complete && !packetPressure && !hasAudioPressure(played, missed)) { this.#pressure.reset(); return false }
    const change = this.#pressure.sample(played, missed, this.#budget < this.limit, packetPressure)
    const old = this.#budget
    if (change === 'reduce') {
      this.#atOnce = this.#well >= PROVEN
      this.#budget = old > 1 ? 1 : 0
    }
    if (change === 'restore') {
      this.#budget = this.#atOnce ? this.limit : Math.min(this.limit, old + 1)
      this.#atOnce = false
    }
    this.#well = old >= this.#wanted && change !== 'reduce' ? this.#well + 1 : 0
    if (this.#budget !== old) this.#pressure.reset()
    return this.#budget !== old
  }
}
