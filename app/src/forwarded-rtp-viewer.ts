import type { RtpAudioRoles, RtpMediaRoles } from './forwarded-rtp-audio.js'
import { RtpCameraBudget, type AudioProgress, type StreamProgress } from '../../src/realtime/rtp-gallery.js'
import type { RtpEndpointSlot } from './forwarded-rtp-layout.js'

export type RtpViewSlot = Pick<RtpEndpointSlot, 'id' | 'sender' | 'local' | 'sibling' | 'screen' | 'video'>

/** Create a fresh sink for the selected camera. Synchronously detach
 * and clear its picture on abort. The receiver belongs to the call. */
export type MountCamera = (index: number, track: MediaStreamTrack, signal: AbortSignal) => void

/** Private controls for one approved viewer. Send only the selected
 * camera publication IDs to the operator. Playback gains, sibling flags,
 * pins and audio counters remain local. No implicit microphone playback. */
export class RtpViewer {
  readonly #audio = new Map<string, string>()
  readonly #sound = new Map<string, MediaStreamTrack>()
  readonly #senders = new Map<string, string>()
  readonly #cameras = new Map<string, { index: number; track: MediaStreamTrack }>()
  readonly #cameraLinks = new Set<string>()
  readonly #mounted = new Map<string, AbortController>()
  #changing = false
  readonly #screens = new Map<string, { index: number; track: MediaStreamTrack }>()
  readonly #presenting = new Map<string, { reference: string; controller: AbortController }>()
  readonly #budget: RtpCameraBudget
  readonly #limit: number
  #gains = new Map<string, number>()
  #page: string[] = []
  #selected: string[] = []
  #sequence = 0
  #closed = false

  constructor(slots: readonly RtpViewSlot[], links: readonly RTCRtpTransceiver[], limit: number,
      signal: AbortSignal, private readonly mountCamera?: MountCamera) {
    if (signal.aborted || slots.length !== links.length || !slots.length || slots.length > 68 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 9) throw Error('Invalid viewer layout')
    this.#limit = limit
    this.#budget = new RtpCameraBudget(limit)
    const ids = new Set<string>(), mids = new Set<string>()
    for (const [i, slot] of slots.entries()) {
      const { id, sender, local, sibling, video, screen } = slot
      const link = links[i], mid = link.mid
      if (!mid || mids.has(mid) || ids.has(id) || !/^[0-9a-f]{32}$/.test(id) ||
          link.receiver.track.kind !== (video ? 'video' : 'audio') ||
          link.currentDirection !== (local ? 'sendonly' : 'recvonly')) throw Error('Invalid viewer slot')
      ids.add(id)
      mids.add(mid)
      if (local) continue
      if (!link.receiver.transform) throw Error('Missing receiver transform')
      this.#senders.set(mid, sender)
      if (video && screen) {
        link.receiver.track.enabled = false
        this.#screens.set(id, { index: i, track: link.receiver.track })
      } else if (video) {
        link.receiver.track.enabled = false
        this.#cameras.set(id, { index: i, track: link.receiver.track })
        this.#cameraLinks.add(mid)
      } else {
        // Every incoming sound starts disabled, including sibling tracks.
        link.receiver.track.enabled = false
        if (sibling === false) {
          this.#audio.set(id, mid)
          this.#sound.set(id, link.receiver.track)
        }
      }
    }
    signal.addEventListener('abort', this.#close, { once: true })
  }

  #close = () => {
    this.#closed = true
    for (const { track } of this.#cameras.values()) track.enabled = false
    for (const mount of this.#mounted.values()) mount.abort()
    this.#mounted.clear()
    this.#gains.clear()
    this.#cameras.clear()
    for (const track of this.#sound.values()) track.enabled = false
    this.#sound.clear()
    this.#audio.clear()
    for (const { track } of this.#screens.values()) track.enabled = false
    for (const { controller } of this.#presenting.values()) controller.abort()
    this.#presenting.clear()
    this.#screens.clear()
    this.#page = this.#selected = []
  }

  /** Apply before attaching audio and on each change in monitor ownership.
   * Return the current gains by publication so omitted sinks can be detached. */
  monitor(owner: boolean, gains: ReadonlyMap<string, number>) {
    const next = new Map<string, number>()
    try {
      if (!this.#closed && owner) for (const [id, gain] of gains) {
        if (!Number.isFinite(gain) || gain < 0 || gain > 1) throw Error('Invalid playback gain')
        if (gain > 0 && this.#audio.has(id)) next.set(id, gain)
      }
    } catch (error) {
      next.clear()
      throw error
    } finally {
      // Withdraw all old playback before allowing a replacement.
      for (const [id, track] of this.#sound) if (!next.has(id)) track.enabled = false
      for (const id of next.keys()) this.#sound.get(id)!.enabled = true
      this.#gains = next
    }
    return new Map(next)
  }

  /** Preserve local listening choices. A muted or inactive source must
   * also leave the set of counters driving camera degradation. */
  monitorRoom(roles: RtpAudioRoles, gains: ReadonlyMap<string, number>) {
    const active = new Set(roles.audible)
    return this.monitor(roles.monitorOwner, new Map([...gains].filter(([id]) => active.has(id))))
  }

  gain(id: string) { return this.#gains.get(id) ?? 0 }
  visible(id: string) { return this.#presenting.has(id) || this.#selected.includes(id) }

  /** Follow the current room independently of paging and playout.
   * A changed reference ends the previous sink even when the intermediate
   * withdrawal was missed. Only approved receiver slots can be mounted. */
  presentations(active: RtpMediaRoles['screens'], mount: MountCamera) {
    if (this.#closed || this.#changing) throw Error('Cannot update RTP presentations')
    this.#changing = true
    try {
      const next = new Map(active.map(({ id, reference }) => [id, reference]))
      if (next.size !== active.length || next.size > 2 ||
          active.some(({ id, reference }) => !this.#screens.has(id) || !reference))
        throw Error('Invalid RTP presentation')
      for (const [id, old] of this.#presenting) {
        if (next.get(id) === old.reference) continue
        this.#presenting.delete(id)
        this.#screens.get(id)!.track.enabled = false
        old.controller.abort()
      }
      for (const [id, reference] of next) {
        if (this.#closed) throw Error('Viewer withdrawn')
        if (this.#presenting.has(id)) continue
        const { index, track } = this.#screens.get(id)!
        const controller = new AbortController()
        this.#presenting.set(id, { reference, controller })
        track.enabled = true
        mount(index, track, controller.signal)
      }
      if (this.#closed) throw Error('Viewer withdrawn')
    } catch (error) {
      this.#close()
      throw error
    } finally { this.#changing = false }
  }

  #selection() {
    if (this.#changing) throw Error('Camera page change in progress')
    this.#changing = true
    try {
      const ids = this.#selected = this.#budget.visible(this.#page)
      // Block late pictures locally before asking the operator to switch.
      // A slow acknowledgement must not leave a hidden receiver enabled.
      for (const [id, { track }] of this.#cameras) if (track.enabled && !ids.includes(id)) track.enabled = false
      // Keep a retained pin attached throughout the change.
      for (const [id, mount] of this.#mounted) if (!ids.includes(id)) {
        this.#mounted.delete(id)
        mount.abort()
      }
      for (const id of ids) {
        if (this.#closed) throw Error('Viewer withdrawn')
        const { index, track } = this.#cameras.get(id)!
        if (!track.enabled) track.enabled = true
        if (!this.mountCamera || this.#mounted.has(id)) continue
        const mount = new AbortController()
        this.#mounted.set(id, mount)
        this.mountCamera(index, track, mount.signal)
      }
      if (this.#closed) throw Error('Viewer withdrawn')
      return { sequence: ++this.#sequence, ids: ids.slice() }
    } catch (error) {
      this.#close()
      throw error
    } finally { this.#changing = false }
  }

  /** Plan only from approved remote cameras. Keep the pin on every page,
   * including the last partial page. One tile with a pin is a spotlight.
   * Only the ordered publication IDs go into page() and on to the relay. */
  cameraPage(index: number, size = this.#limit, pin?: string) {
    if (this.#closed || !Number.isSafeInteger(index) || index < 0 ||
        !Number.isSafeInteger(size) || size < 1 || size > this.#limit ||
        this.#cameras.size > 31 || (pin !== undefined && !this.#cameras.has(pin)))
      throw Error('Invalid camera gallery')
    const fixed = pin === undefined ? [] : [pin]
    const rest = [...this.#cameras.keys()].filter(id => id !== pin)
    const width = size - fixed.length
    const count = width ? Math.max(1, Math.ceil(rest.length / width)) : 1
    if (index >= count) throw Error('Unknown camera page')
    return { count, ids: fixed.concat(rest.slice(index * width, (index + 1) * width)) }
  }

  /** The caller puts any pin first. Page changes never reset pressure. */
  page(ids: readonly string[]) {
    if (this.#closed || this.#changing || ids.length > this.#limit || new Set(ids).size !== ids.length ||
        ids.some(id => !this.#cameras.has(id))) throw Error('Invalid viewer camera page')
    this.#page = ids.slice()
    return this.#selection()
  }

  /** Sample the currently played audio roughly once a second. A missing
   * or ambiguous receiver must never count as clean speech. */
  sample(stats?: RTCStatsReport) {
    if (this.#closed || this.#changing) return
    const streams = new Map<string, AudioProgress>()
    const ids = new Map([...this.#gains.keys()].map(id => [this.#audio.get(id)!, id]))
    const others = new Map<string, StreamProgress>()
    const seen = new Set<string>()
    for (const row of stats?.values() ?? []) {
      const sender = row.type === 'inbound-rtp' && this.#senders.get(row.mid)
      if (!sender) continue
      const id = row.kind === 'audio' && ids.get(row.mid)
      const packets = { sender, receiver: row.id, packetsReceived: row.packetsReceived, packetsLost: row.packetsLost }
      if (!id) { others.set(`${row.mid} ${row.id}`, { ...packets, camera: this.#cameraLinks.has(row.mid) }); continue }
      if (seen.has(id)) { streams.delete(id); continue }
      seen.add(id)
      streams.set(id, { ...packets, totalSamplesReceived: row.totalSamplesReceived, concealedSamples: row.concealedSamples })
    }
    const changed = this.#budget.sample(streams, ids.size, others)
    if (changed && this.#budget.visible(this.#page).length !== this.#selected.length) return this.#selection()
  }
}
