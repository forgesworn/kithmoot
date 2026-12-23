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

interface RtpSourceAuthority {
  /** The current verified generation. Abort before detaching its peer. */
  signal: AbortSignal
  current(): boolean
  /** Live capture consent, including mic ownership and separate sound consent. */
  allows(role: TrackRole, track: MediaStreamTrack): boolean
  /** Reflect attached sources in room presence, scoped to this generation. */
  presence(live: readonly TrackRole[]): Promise<void>
  retire(): void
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
    source.track.enabled = false
    source.track.stop()
  }
  function close() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    for (const role of owned.keys()) release(role)
  }
  function fail() {
    if (!closed) {
      close()
      authority.retire()
    }
  }
  function check() {
    if (closed || signal.aborted || !authority.current() || peer.connectionState !== 'connected' ||
        peer.signalingState !== 'stable' || peer.getConfiguration().iceTransportPolicy !== 'relay' ||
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
      local.set(role, { link, slot: Object.freeze({ ...slot }) })
    }
    if (!local.size || (local.has('screen-audio') && !local.has('screen'))) throw Error('Missing RTP publisher')
    const stats = await peer.getStats()
    check()
    const transports = [...stats.values()].filter(v => v.type === 'transport')
    // Log only the failing check. Stats can contain addresses, identifiers
    // and relay URLs. Neither an extra transport nor a missing pair may
    // be ignored, even if a previous sample showed a connected peer.
    if (transports.length !== 1) throw Error('Unverified selected RTP route (transport count)')
    const pair = stats.get(transports[0].selectedCandidatePairId)
    if (!pair || pair.type !== 'candidate-pair') throw Error('Unverified selected RTP route (missing pair)')
    if (pair.state !== 'succeeded') throw Error('Unverified selected RTP route (pair state)')
    const origin = stats.get(pair.localCandidateId), destination = stats.get(pair.remoteCandidateId)
    if (origin?.type !== 'local-candidate' || destination?.type !== 'remote-candidate')
      throw Error('Unverified selected RTP route (missing candidates)')
    if (origin.candidateType !== 'relay' || destination.candidateType !== 'relay')
      throw Error('Unverified selected RTP route (candidate type)')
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

  async function start(role: TrackRole, track: MediaStreamTrack) {
    const entry = local.get(role)
    try {
      check()
      if (!entry || owned.has(role) || (role === 'screen-audio' && pending.has('screen')) ||
          [...owned.values()].some(s => s.track === track) ||
          track.kind !== (entry.slot.video ? 'video' : 'audio') || !allowed(role, track))
        throw Error('Unapproved RTP source')
    } catch (error) {
      if (![...owned.values()].some(s => s.track === track)) track.stop()
      throw error
    }
    const source = { track, ended: () => { void stop(role).catch(fail) } }
    owned.set(role, source)
    track.addEventListener('ended', source.ended, { once: true })
    const { link, slot } = entry
    await update(role, async () => {
      const current = () => {
        if (closed || owned.get(role) !== source) return false
        check()
        if (!allowed(role, track) || !link.sender.transform || link.currentDirection !== 'sendonly')
          throw Error('RTP source withdrawn')
        return true
      }
      if (!current()) return
      const sender = link.sender
      await sender.replaceTrack(track)
      if (!current()) return
      const params = sender.getParameters()
      if (sender.track !== track || params.encodings.length !== 1) throw Error('Unexpected RTP sender')
      Object.assign(params.encodings[0], rtpSenderEncoding(slot), { active: true })
      if (role === 'screen') params.degradationPreference = 'maintain-resolution'
      await sender.setParameters(params)
      if (current()) live.add(role)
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
