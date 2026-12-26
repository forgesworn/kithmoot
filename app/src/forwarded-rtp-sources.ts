import type { SpeechLimit } from '../../src/camera-budget.js'
import { SpeechPriority } from './speech-priority.js'
import { confirmRtpRelayPair } from './forwarded-rtp-route.js'
import { shareBitrate } from '../../src/share-encoding.js'
import type { TrackAdvert, TrackRole } from '../../src/types.js'
import type { RtpEndpointSlot } from './forwarded-rtp-layout.js'

type Slot = Pick<RtpEndpointSlot, 'local' | 'video' | 'screen'>
export const rtpSlotRole = (slot: Slot): TrackRole => slot.screen
  ? slot.video ? 'screen' : 'screen-audio'
  : slot.video ? 'camera' : 'mic'

/** Room presence uses independent public references. Stopping a share
 * removes both its picture and its sound. A muted microphone keeps its
 * own reference so that other devices can still show the mute state. */
export function rtpSourceAdverts(references: readonly TrackAdvert[], live: readonly TrackRole[]): TrackAdvert[] {
  const allowed = new Set(references.map(t => t.role))
  const active = new Set(live)
  if (allowed.size !== references.length || active.size !== live.length ||
      live.some(role => !allowed.has(role)) || (active.has('screen-audio') && !active.has('screen')))
    throw Error('Invalid RTP source roles')
  const tracks: TrackAdvert[] = []
  for (const { role, trackId } of references) {
    if (active.has(role)) tracks.push({ role, trackId })
    else if (role === 'mic') tracks.push({ role, trackId, muted: true })
  }
  return tracks
}

/** Reserve the sender without enabling its encoder. Only the owner of an
 * admitted source may turn it on. Keep speech ahead of camera motion. */
export function rtpSenderEncoding(slot: Slot): RTCRtpEncodingParameters {
  if (!slot.video) return { active: false, priority: 'high', maxBitrate: slot.screen ? 64_000 : 24_000 }
  return { active: false, priority: slot.screen ? 'medium' : 'very-low', maxFramerate: 12,
    maxBitrate: slot.screen ? shareBitrate(1280 * 720) : 200_000, scaleResolutionDownBy: 1 }
}

// Keep text at source resolution. Give up motion first, then stop only
// the camera. Each recovery step still caps the two video encoders.
type Pressure = 'paused' | SpeechLimit | undefined
function publishingEncoding(slot: Slot, pressure: Pressure): RTCRtpEncodingParameters {
  const encoding = { ...rtpSenderEncoding(slot), active: true }
  if (!slot.video || !pressure) return encoding
  if (slot.screen) {
    const [maxFramerate, maxBitrate] = {
      paused: [2, 400_000], low: [4, 800_000], medium: [8, 1_600_000],
    }[pressure]
    return { ...encoding, maxFramerate, maxBitrate }
  }
  if (pressure === 'paused') return { ...encoding, active: false }
  return { ...encoding, maxFramerate: pressure === 'low' ? 6 : 9, maxBitrate: pressure === 'low' ? 120_000 : 160_000 }
}

// Chromium can apply media-level a=ptime without including it in the
// codec's fmtp statistics. Only use the duration from the active mic in
// this generation's applied answer. The share has its own audio section.
function microphoneDuration(answer: RTCSessionDescription | null, mid: string): 40 | 60 | undefined {
  if (answer?.type !== 'answer') return
  const sections = answer.sdp.split(/^m=/m).slice(1).map(section => section.trimEnd().split(/\r?\n/))
    .filter(lines => lines.includes('a=mid:' + mid))
  if (sections.length !== 1) return
  const [lines] = sections
  if (!/^audio [1-9]\d* /.test(lines[0]) || !lines.includes('a=recvonly')) return
  const times = lines.filter(line => line.startsWith('a=ptime:'))
  if (times.length !== 1) return
  if (times[0] === 'a=ptime:40') return 40
  if (times[0] === 'a=ptime:60') return 60
}

interface RtpSourceAuthority {
  /** The current verified generation. Abort before detaching its peer. */
  signal: AbortSignal
  current(): boolean
  /** Live capture consent, including mic ownership and separate sound consent. */
  allows(role: TrackRole, track: MediaStreamTrack): boolean
  /** Reflect attached sources in room presence, scoped to this generation. */
  presence(live: readonly TrackRole[]): Promise<void>
  retire(): void
  /** The caller keeps its captures, to use again in the next audience, and
   * closes the peer in the same step as it aborts `signal`. Otherwise every
   * capture ends with its generation. */
  loaned?: boolean
}

type Owned = { track: MediaStreamTrack; ended(): void }

/** A generation takes ownership of each supplied track. A system share
 * stop also ends its sound. Neither stop affects the microphone. No new
 * capture, content expansion, or resumption on a replacement audience. */
export async function openRtpSources(
  peer: RTCPeerConnection, slots: readonly Slot[], links: readonly RTCRtpTransceiver[], authority: RtpSourceAuthority,
) {
  const { signal } = authority
  const local = new Map<TrackRole, { link: RTCRtpTransceiver; slot: Slot }>()
  const owned = new Map<TrackRole, Owned>()
  const pending = new Map<TrackRole, Promise<void>>()
  const live = new Set<TrackRole>()
  const speech = new SpeechPriority(() => {}, false)
  let pressure: Pressure
  let micPacketMs: 40 | 60 | undefined
  let polling: ReturnType<typeof setInterval> | undefined
  let reading = false
  let closed = false
  let published = Promise.resolve()
  let previous = ''
  function announce() {
    // Send the latest snapshot after any in-flight change. A pending
    // presence write must never delay disabling a native sender.
    published = published.then(async () => {
      if (closed || signal.aborted) return
      if (!authority.current()) throw Error('Inactive RTP presence')
      const snapshot = [...live].sort()
      const key = snapshot.join(',')
      if (key === previous) return
      previous = key
      await authority.presence(snapshot)
    }).catch(error => { fail(); throw error })
    return published
  }

  function release(role: TrackRole) {
    const source = owned.get(role)
    if (!source) return
    owned.delete(role)
    live.delete(role)
    source.track.removeEventListener('ended', source.ended)
    if (!authority.loaned) {
      source.track.enabled = false
      source.track.stop()
    }
    if (role === 'mic') {
      clearInterval(polling)
      if (!closed) speech.update('publisher', undefined, [])
    }
  }
  function close() {
    if (closed) return
    closed = true
    speech.clear()
    signal.removeEventListener('abort', close)
    for (const role of owned.keys()) release(role)
  }
  function fail() {
    if (!closed) {
      close()
      authority.retire()
    }
  }
  // A login renewal leaves our own offer outstanding for a round trip or
  // more, every few minutes. The negotiated descriptions still apply, and
  // media stays on the verified relay pair until a signed answer replaces
  // it. The renewal checks its own offer, answer and deadline. Capture may
  // only be opened on a settled connection.
  let opened = false
  function negotiated() {
    return peer.signalingState === 'stable' || (opened && peer.signalingState === 'have-local-offer' &&
      !!peer.currentLocalDescription && !!peer.currentRemoteDescription)
  }
  // A connection that loses its way is mended or given up by its owner, soon.
  // What it already sends waits for that, and can still be stopped. Nothing
  // new starts meanwhile.
  function check(starting = !opened) {
    const up = peer.connectionState === 'connected' || !starting && ['disconnected', 'failed', 'connecting'].includes(peer.connectionState)
    if (closed || signal.aborted || !authority.current() || !up ||
        !negotiated() || peer.getConfiguration().iceTransportPolicy !== 'relay' ||
        peer.getConfiguration().bundlePolicy !== 'max-bundle') throw Error('Inactive RTP transport')
  }
  try {
    check()
    if (slots.length !== links.length || !slots.length || slots.length > 68) throw Error('Missing RTP slots')
    const active = peer.getTransceivers().filter(t => t.direction !== 'inactive')
    if (active.length !== links.length || links.some((link, i) => active[i] !== link))
      throw Error('Unrecognised RTP senders')
    for (const [i, slot] of slots.entries()) {
      if (!slot.local) continue
      const link = links[i], role = rtpSlotRole(slot)
      if (local.has(role) || !link.mid || link.direction !== 'sendonly' || link.currentDirection !== 'sendonly' ||
          link.receiver.track.kind !== (slot.video ? 'video' : 'audio') || link.sender.track || !link.sender.transform)
        throw Error('Unbound RTP sender')
      if (role === 'mic') micPacketMs = microphoneDuration(peer.currentRemoteDescription, link.mid)
      local.set(role, { link, slot: Object.freeze({ ...slot }) })
    }
    if (!local.size || (local.has('screen-audio') && !local.has('screen'))) throw Error('Missing RTP publisher')
    // Browsers can briefly recheck the same relay after admission. Do
    // not enable capture, change peers or relax any sender binding while
    // waiting. Bound a hung stats callback as well as the resamples.
    const frozen = links.map(link => ({ link, mid: link.mid, direction: link.direction, transform: link.sender.transform }))
    const until = performance.now() + 1000
    function remaining() {
      check()
      const ms = until - performance.now()
      if (ms <= 0) throw Error('Relay capture check timed out')
      const current = peer.getTransceivers().filter(t => t.direction !== 'inactive')
      if (current.length !== frozen.length || frozen.some(({ link, mid, direction, transform }, i) =>
        link !== current[i] || link !== links[i] || mid !== link.mid || transform !== link.sender.transform ||
        link.sender.track || direction !== link.direction || direction !== link.currentDirection)) throw Error('Changed RTP capture binding')
      return ms
    }
    await confirmRtpRelayPair(peer, signal, remaining, 'capture')
    remaining()
    opened = true
    signal.addEventListener('abort', close, { once: true })
  } catch (error) { fail(); throw error }

  // Serialize native sender updates per role. Release the capture itself
  // synchronously, even if an earlier replaceTrack has not settled yet.
  function update(role: TrackRole, task: () => Promise<void>) {
    const request: Promise<void> = (pending.get(role) ?? Promise.resolve()).then(async () => {
      if (!closed) await task()
    }).catch(error => { fail(); throw error }).finally(() => {
      if (pending.get(role) === request) pending.delete(role)
    })
    pending.set(role, request)
    return request
  }

  function stop(role: TrackRole): Promise<void> {
    const sound = role === 'screen' ? stop('screen-audio') : Promise.resolve()
    if (!owned.has(role)) return sound
    release(role)
    const { sender } = local.get(role)!.link
    const stopped = update(role, async () => {
      await sender.replaceTrack(null)
      if (closed) return
      const params = sender.getParameters()
      for (const encoding of params.encodings) encoding.active = false
      await sender.setParameters(params)
    })
    return Promise.all([sound, stopped, announce()]).then(() => {})
  }

  function allowed(role: TrackRole, track: MediaStreamTrack): boolean {
    if (track.readyState !== 'live' || !authority.allows(role, track)) return false
    const screen = owned.get('screen')?.track
    return role !== 'screen-audio' || (!!screen && allowed('screen', screen))
  }

  function current(role: TrackRole, source: Owned) {
    if (closed || owned.get(role) !== source) return false
    check()
    const { link } = local.get(role)!
    if (!allowed(role, source.track) || !link.sender.transform || link.currentDirection !== 'sendonly')
      throw Error('RTP source withdrawn')
    return true
  }

  async function configure(role: TrackRole, source: Owned) {
    if (!current(role, source)) return
    const { link: { sender }, slot } = local.get(role)!
    const params = sender.getParameters()
    if (sender.track !== source.track || params.encodings.length !== 1) throw Error('Unexpected RTP sender')
    const encoding = publishingEncoding(slot, pressure)
    Object.assign(params.encodings[0], encoding)
    if (role === 'screen') params.degradationPreference = 'maintain-resolution'
    await sender.setParameters(params)
    if (!current(role, source)) return
    if (encoding.active) live.add(role)
    else live.delete(role)
  }

  speech.register(peer, (paused, limit) => {
    if (closed) return
    pressure = paused ? 'paused' : limit
    for (const role of ['camera', 'screen'] as const) {
      const source = owned.get(role)
      if (source) void update(role, () => configure(role, source)).then(announce).catch(fail)
    }
  })

  // One upload per source, independent of gallery size or page changes.
  // Never attribute an old report to a replacement microphone or camera.
  async function sample() {
    const mic = owned.get('mic'), camera = owned.get('camera')
    if (closed || reading || !mic || !live.has('mic')) return
    reading = true
    try {
      let report: RTCStatsReport
      try { report = await peer.getStats() } catch { return }
      if (!current('mic', mic)) return
      const video = camera && owned.get('camera') === camera && live.has('camera') ? camera.track.id : undefined
      speech.update('publisher', peer, [...report.values()], mic.track.id, video, micPacketMs)
    } catch { fail() }
    finally { reading = false }
  }

  async function start(role: TrackRole, track: MediaStreamTrack) {
    const entry = local.get(role)
    try {
      check(true)
      if (!entry || owned.has(role) || (role === 'screen-audio' && !live.has('screen')) ||
          [...owned.values()].some(s => s.track === track) ||
          track.kind !== (entry.slot.video ? 'video' : 'audio') || !allowed(role, track))
        throw Error('Unapproved RTP source')
    } catch (error) {
      if (!authority.loaned && ![...owned.values()].some(s => s.track === track)) track.stop()
      throw error
    }
    const source = { track, ended: () => { void stop(role).catch(fail) } }
    owned.set(role, source)
    track.addEventListener('ended', source.ended, { once: true })
    await update(role, async () => {
      if (!current(role, source)) return
      await entry.link.sender.replaceTrack(track)
      await configure(role, source)
      if (role === 'mic' && current(role, source)) polling = setInterval(sample, 2000)
    })
    await announce()
    if (closed || owned.get(role) !== source) throw Error('RTP source stopped')
  }

  /** Call on changes to capture consent or to the device holding the mic. */
  async function recheck() {
    if (closed) return
    try {
      if (!authority.current()) return fail()
      await Promise.all([...owned].map(([role, source]) => allowed(role, source.track) ? undefined : stop(role)))
    } catch (error) { fail(); throw error }
  }
  return { start, stop, recheck }
}
