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
  /** Pictures that come only while the camera is chosen. */
  camera?: boolean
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
 * carry the cameras that it has. */
const PROVEN = 10
/** Samples before a number of cameras that was too many is tried again, the
 * first time and at most. Every try costs a second or two of everybody's voice. */
const FIRST_WAIT = 10, LONGEST_WAIT = 30
/** Samples at most in which a smaller choice has yet to take effect. */
const SETTLE = 4

/** Receiver-local feedback. The only value that leaves the device is the
 * new list of visible cameras. Don't average an impaired speaker away, but
 * don't give up everybody's cameras for one either: everything comes here
 * over one connection, so trouble of our own reaches other senders' streams
 * too. Somebody whose upload is bad is alone with it.
 *
 * One short hold-up anywhere on the way sounds just like a connection that is
 * too small. So as many as had long been well come back in one step. They
 * come back a camera at a time when the trouble lasts. When it comes soon after
 * there were more cameras, those were too many: go back to the number before,
 * and leave longer each time before trying that many again.
 *
 * Lost sound is sent again and mostly comes in time, so voices alone can sound
 * nearly well over a connection that loses half of every picture. When the
 * pictures of several people have holes, keep as many as there is room for.
 * When voices are heard badly too, one is enough until they are well. */
export class RtpCameraBudget {
  #previous = new Map<string, AudioProgress>()
  #others = new Map<string, StreamProgress>()
  /** Cameras that came during the last sample, and what came and what was
   * missing of all of them since their pictures have had holes. */
  #coming = new Set<string>()
  #holes = { received: 0, missing: 0 }
  #pressure = new AudioPressure()
  #budget: number
  #wanted = 0
  #well = 0
  /** How many to come back to in one step. */
  #back = 0
  /** Cameras before there were last more of them, and samples since then. */
  #before = 0
  #since = Infinity
  /** What was too many, samples until it is tried again, and the wait after that. */
  #tooMany = Infinity
  #wait = 0
  #nextWait = FIRST_WAIT
  /** Samples left for fewer cameras to arrive as chosen. */
  #settling = 0

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 31) throw Error('Invalid camera budget')
    this.#budget = limit
  }

  visible(page: readonly string[]) {
    const shown = this.#shown
    if (page.length > this.#wanted) this.#well = 0
    this.#wanted = page.length
    this.#more(shown)
    return page.slice(0, this.#budget)
  }
  get #shown() { return Math.min(this.#budget, this.#wanted) }
  #more(before: number) {
    if (this.#shown <= before) return
    this.#before = before
    this.#since = 0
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
    const fitting = this.#room(others)
    // With nobody to hear there is no voice to put first, and nothing that
    // would bring the cameras back.
    const room = current.size ? fitting : undefined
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
    const voicesLost = ours.some(({ received, missing }) => hasAudioPressure(received, missing))
    const packetPressure = room !== undefined || voicesLost
    const pressed = ({ played, missed }: { played: number; missed: number }) => Number(hasAudioPressure(played, missed))
    const { played, missed } = ours.sort((a, b) => pressed(b) - pressed(a) || b.missed * a.played - a.missed * b.played)[0] ??
      // Whoever is heard badly has only themselves to blame, and the rest is well.
      { played: sum(streams.map(stream => stream.received)), missed: 0 }
    if (!complete && !packetPressure && !hasAudioPressure(played, missed)) { this.#pressure.reset(); return false }
    const old = this.#budget, shown = this.#shown
    this.#since++
    if (this.#wait) this.#wait--
    // More come than were chosen. What is heard now is of the number before.
    if (this.#coming.size > shown && this.#settling > 0) { this.#settling--; this.#pressure.reset(); return false }
    let change = this.#pressure.sample(played, missed, this.#budget < this.limit, packetPressure)
    // One more camera is only being tried. Do not wait for a second bad sample.
    if (shown > 1 && this.#before > 0 && this.#since < PROVEN && (packetPressure || hasAudioPressure(played, missed))) change = 'reduce'
    if (change === 'reduce') {
      const tooMany = shown > 1 && this.#since < PROVEN
      const heardBadly = voicesLost || hasAudioPressure(played, missed)
      const fits = Math.max(1, Math.min(shown - 1, room ?? 1))
      if (tooMany) {
        // The try itself shows how many there is room for. The number before
        // it was well.
        if (room !== undefined) {
          this.#before = Math.min(shown - 1, Math.max(this.#before, fits))
          this.#tooMany = this.#before + 1
        } else this.#tooMany = shown
        this.#wait = this.#nextWait
        this.#nextWait = Math.min(LONGEST_WAIT, 2 * this.#nextWait)
      }
      this.#back = old <= 1 ? 0 : this.#well >= PROVEN ? this.limit : tooMany ? this.#before : shown
      this.#budget = old <= 1 ? 0 : heardBadly ? 1 : fits
      // Fewer are not being tried. What waits in line on the way can still
      // spoil a second or two of them.
      this.#since = Infinity
    } else if (this.#since >= PROVEN && shown >= this.#tooMany) {
      // It is not too many any more.
      this.#tooMany = Infinity
      this.#nextWait = FIRST_WAIT
    }
    if (change === 'restore') {
      const next = Math.max(old + 1, this.#back)
      this.#budget = Math.max(old, Math.min(this.limit, this.#wait ? Math.min(next, this.#tooMany - 1) : next))
      this.#more(shown)
    }
    this.#well = old >= this.#wanted && change !== 'reduce' ? this.#well + 1 : 0
    if (this.#budget !== old) {
      this.#pressure.reset()
      this.#settling = this.#budget < old ? SETTLE : 0
    }
    return this.#budget !== old
  }

  /** How many cameras there is room for, if a tenth or more of the pictures is
   * missing even without the worst of them: those of one person, or of fewer
   * than half, who may have a bad upload. Undefined if there is room for all. */
  #room(others: ReadonlyMap<string, StreamProgress>): number | undefined {
    const coming = new Set<string>(), people = new Map<string, { received: number; missing: number }>()
    let count = 0
    for (const [id, now] of others) {
      const before = this.#others.get(id)
      if (!now.camera || !before || before.receiver !== now.receiver) continue
      const { received, missing } = packetsSince(before, now)
      if (received <= 0) continue
      coming.add(id)
      // What a camera did not send while it was not chosen can look like loss
      // when it comes back.
      if (!this.#coming.has(id)) continue
      count++
      const sender = now.sender ?? id, one = people.get(sender) ?? { received: 0, missing: 0 }
      people.set(sender, { received: one.received + received, missing: one.missing + missing })
    }
    this.#coming = coming
    const total = (rows: { received: number; missing: number }[]) =>
      rows.reduce((sum, one) => ({ received: sum.received + one.received, missing: sum.missing + one.missing }), { received: 0, missing: 0 })
    const rows = [...people.values()].sort((a, b) => b.missing / b.received - a.missing / a.received)
    const rest = total(rows.slice(Math.max(1, Math.ceil(rows.length / 2) - 1)))
    let { received, missing } = total(rows)
    // While more come than were chosen, the last change has yet to arrive.
    if (coming.size > this.#shown || rest.received + rest.missing < 5 || rest.missing * 10 < rest.received + rest.missing) {
      this.#holes = { received: 0, missing: 0 }
      return undefined
    }
    // Packets sent again are missing in one second and there in the next.
    received = this.#holes.received += received
    missing = this.#holes.missing += missing
    return Math.floor(count * received / (received + missing) + .1)
  }
}
