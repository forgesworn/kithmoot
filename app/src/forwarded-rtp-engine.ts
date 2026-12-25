import type { Event } from 'nostr-tools/pure'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { ParticipantIdentity } from '../../src/identity.js'
import type { NodeDeviceAccess } from '../../src/kithmoot-node.js'
import { callEnded, mustRejoin, nodeCallMember } from '../../src/node-calls.js'
import { newPublication } from '../../src/realtime/wire.js'
import type { RelayPoolClient } from '../../src/relay-pool.js'
import type { RoomSession } from '../../src/session.js'
import type { SingularRole, TrackAdvert, TrackRole } from '../../src/types.js'
import type { RtpMediaRoles } from './forwarded-rtp-audio.js'
import { watchRtpArrival } from './forwarded-rtp-arrival.js'
import { followRtpGallery } from './forwarded-rtp-gallery.js'
import type { OpenRtpKeys, RtpFrameWorker } from './forwarded-rtp-keys.js'
import { takePartInRtpCall, type RtpAudience } from './forwarded-rtp-member.js'
import { openNodeRtpPeer } from './forwarded-rtp-node.js'
import { prepareRtpOffer } from './forwarded-rtp-offer.js'
import { findRtpRoute } from './forwarded-rtp-path.js'
import { openRtpSources } from './forwarded-rtp-sources.js'
import { RtpViewer } from './forwarded-rtp-viewer.js'

/** Somebody else's sound or picture, until `signal` aborts. A sound arrives
 * silenced and is enabled while the room lets this device play it. */
export interface RtpMedia { device: string; role: TrackRole; track: MediaStreamTrack; receiver: RTCRtpReceiver; signal: AbortSignal }
export interface RtpCallState {
  /** `waiting` for the keeper's approval, or `connecting` once it is here. */
  phase: 'finding-route' | 'waiting' | 'connecting' | 'connected' | 'ended'
  members: readonly string[]
  /** People in it whose media this device cannot open yet. */
  unheard: readonly string[]
  /** The step that last failed, if the call is not back since. */
  trouble?: 'route' | 'connection' | 'forwarder' | 'media-keys'
}
export type RtpGalleryPage = { index: number; size: number; /** A device to keep in view on every page. */ pin?: string }
  /** Or let the display lay out its own pages, and say who is not on this one. */
  | { hidden: ReadonlySet<string> }
export interface RtpCallOptions {
  operator: string
  identity: ParticipantIdentity
  access(): Promise<NodeDeviceAccess>
  signal: AbortSignal
  /** Start the worker that seals and opens media. Called again if it is lost. */
  openFrames(failed: () => void): RtpFrameWorker
  /** What this device is capturing for the call now. The call never stops,
   * unmutes or replaces a capture. */
  sources(): ReadonlyMap<TrackRole, MediaStreamTrack>
  /** This device's hold on its person's microphone and sound. */
  claims(): Partial<Record<SingularRole, number>>
  onMedia(media: RtpMedia): void
  onState?(state: RtpCallState): void
  /** At most this many camera pictures at once. */
  cameras?: number
  fetcher?: typeof fetch
  PeerConnection?: typeof RTCPeerConnection
}
type Timing = { offerMs: number; answerMs: number; connectMs: number; readyMs: number }

const ROLES = ['mic', 'camera', 'screen', 'screen-audio'] as const
/** How long a device may be out of the audience before it stops saying that it
 * holds its person's microphone, so that another of their devices can. */
const RELEASE_MS = 10_000
const quietly = (task: Promise<unknown>) => { task.catch(() => {}) }

/** One device's part in a call that the room's own node forwards, from asking
 * for a place until it leaves. Every approved audience gets a new connection
 * and new keys. Nothing is ever sent another way if this fails. */
export function joinRtpCall(room: RoomSession, node: NodeRoomRecord, relay: RelayPoolClient, secret: Uint8Array, options: RtpCallOptions) {
  const { operator, identity, signal, sources } = options
  const limit = options.cameras ?? 9, net = { ...(options.fetcher && { fetcher: options.fetcher }) }
  const lifetime = new AbortController()
  let phase: RtpCallState['phase'] = 'finding-route', trouble: RtpCallState['trouble'], stated = ''
  let frames: RtpFrameWorker | undefined, member: ReturnType<typeof takePartInRtpCall> | undefined, route: string | undefined
  let current: { audience: RtpAudience; sync(): void; show(): void; peer?: RTCPeerConnection; pages: number } | undefined
  let page: RtpGalleryPage = { index: 0, size: limit }, last: Timing | undefined, audiences = 0

  function state(next = phase): void {
    phase = next
    const members = current?.audience.members.map(m => m.device) ?? [], heard = new Set(current?.audience.heard())
    const value: RtpCallState = { phase, members, unheard: members.filter(device => !heard.has(device)), ...(trouble && { trouble }) }
    const key = JSON.stringify(value)
    if (key === stated) return
    stated = key
    try { options.onState?.(value) } catch { /* An observer cannot stop the call. */ }
  }

  // What the room shows about this device. The references are nobody's track
  // or publication IDs, and change when the room's key does, because others
  // then disregard the ones from before.
  let references = new Map<TrackRole, string>(), referenceEpoch = room.epoch
  let sending: readonly TrackRole[] = [], held = false, releasing: ReturnType<typeof setTimeout> | undefined, shown = ''
  function advertise(): void {
    if (lifetime.signal.aborted) return
    if (referenceEpoch !== room.epoch) { references = new Map(); referenceEpoch = room.epoch }
    const own = sources(), adverts: TrackAdvert[] = []
    for (const role of ROLES) {
      const track = own.get(role)
      if (track?.readyState !== 'live' || role === 'screen-audio' && !adverts.some(t => t.role === 'screen')) { references.delete(role); continue }
      const trackId = references.get(role) ?? newPublication(room.device).id
      references.set(role, trackId)
      adverts.push({ role, trackId, ...(!(sending.includes(role) && track.enabled) && { muted: true }) })
    }
    // Until it is in the audience, this device must not take the microphone or
    // the sound from another of the same person's devices that is.
    const claims = held ? options.claims() : {}, key = JSON.stringify([adverts, claims])
    if (key === shown) return
    shown = key
    // The room repeats it if this one is lost.
    quietly(room.advertise(adverts, claims))
  }

  const openKeys: OpenRtpKeys = audience => {
    if (!frames) {
      const own: RtpFrameWorker = options.openFrames(() => { if (frames === own) frames = undefined })
      frames = own
    }
    return frames.open(audience)
  }

  let failures = 0, recovering: ReturnType<typeof setTimeout> | undefined
  /** The audience ended. If that was not this device's connection, the keeper
   * is probably approving another already, so give it a moment. Then ask, less
   * and less often. */
  function recover(firstMs = 1200): void {
    clearTimeout(recovering)
    recovering = setTimeout(async () => {
      if (lifetime.signal.aborted || member?.audience()) return
      failures++
      if (!route) await search()
      if (lifetime.signal.aborted || member?.audience()) return
      if (route) member?.again()
      recover()
    }, Math.min(30_000, firstMs * 2 ** Math.min(failures, 6)) * (.8 + Math.random() * .4))
  }
  async function search(): Promise<void> {
    try {
      route = await findRtpRoute(node, identity, options.access, { ...net, signal: lifetime.signal, ...(options.PeerConnection && { PeerConnection: options.PeerConnection }) })
      if (trouble === 'route') trouble = undefined
    } catch { trouble = 'route' }
  }

  function enter(audience: RtpAudience): void {
    const { signal } = audience, own: NonNullable<typeof current> = { audience, pages: 1, sync() {}, show() {} }
    clearTimeout(recovering)
    clearTimeout(releasing)
    current = own
    audiences++
    signal.addEventListener('abort', () => {
      own.peer?.close()
      if (current !== own) return
      current = undefined
      if (lifetime.signal.aborted) return
      releasing = setTimeout(() => { held = false; sending = []; advertise() }, RELEASE_MS)
      state('waiting')
      recover(trouble ? 200 : undefined)
    }, { once: true })
    state('connecting')
    const watch = setInterval(() => state(), 1000)
    signal.addEventListener('abort', () => clearInterval(watch), { once: true })
    connect(audience, own).then(() => {
      trouble = undefined
      state('connected')
      const steady = setTimeout(() => { failures = 0 }, 15_000)
      signal.addEventListener('abort', () => clearTimeout(steady), { once: true })
    }).catch(error => {
      if (signal.aborted) return
      trouble = callEnded(error) || mustRejoin(error) ? 'forwarder' : 'connection'
      audience.close()
    })
  }

  async function connect(audience: RtpAudience, own: NonNullable<typeof current>): Promise<void> {
    const { signal, digest, label, slots } = audience, worker = frames, from = performance.now()
    const active = () => current === own && audience.verify()
    /** The connection failed. Its address may be the reason. */
    const lost = () => {
      if (signal.aborted) return
      trouble = 'connection'
      route = undefined
      audience.close()
    }
    if (!worker || !route) { trouble = worker ? 'route' : 'media-keys'; throw Error('Not ready for a call') }
    const place = nodeCallMember(node, identity, { digest, label }, { ...net, signal })
    const approved = { operator, digest, label }
    const peer = own.peer = await openNodeRtpPeer(node, identity, options.access, { signal, retire: lost }, {
      ...net, requiredTurnUrl: route, ...(options.PeerConnection && { PeerConnection: options.PeerConnection }),
      rotation: { ...approved, current: () => current === own && !signal.aborted ? approved : undefined,
        exchange: (offer, signal) => place.offer(offer, { signal }) },
    })
    if (signal.aborted) { peer.close(); throw Error('Audience ended') }
    const setup = await prepareRtpOffer(peer, slots, {
      worker: worker.worker, signal, current: active, retire: lost,
      binding: { nodeId: audience.nodeId, call: room.call!.id, epoch: room.epoch, device: room.device, join: room.callJoin!, serial: audience.serial, ...approved },
      grantedDigest: () => audience.sendable(),
      installed: async () => worker.installed(digest),
      authenticate: async ({ offer, answer, proof, retired }) => audience.authenticate(offer, answer, proof, retired),
    })
    const offered = performance.now(), { answer, proof } = await place.offer(setup.offer.sdp), answered = performance.now()
    await setup.apply({ type: 'answer', sdp: answer }, proof)
    const connected = performance.now()
    // Say so while it is being mended.
    peer.addEventListener('connectionstatechange', () => {
      if (current !== own || signal.aborted) return
      const up = peer.connectionState === 'connected'
      state(up ? 'connected' : 'connecting')
      // What was turned on meanwhile.
      if (up) own.sync()
    })

    const media = (index: number, track: MediaStreamTrack, until: AbortSignal) => {
      const { sender, role } = slots[index]
      try { options.onMedia({ device: sender, role, track, receiver: setup.links[index].receiver, signal: until }) } catch { /* Its display is not the call. */ }
    }
    const viewer = new RtpViewer(slots, setup.links, limit, signal, media)
    const sounds = new Map(slots.filter(s => !s.local && !s.video && !s.sibling).map(s => [s.id, 1]))
    for (const [index, slot] of slots.entries()) if (sounds.has(slot.id)) media(index, setup.links[index].receiver.track, signal)
    let asked: { sequence: number; ids: readonly string[] } | undefined
    const gallery = followRtpGallery(viewer, {
      signal, stats: () => peer.getStats(), retire: () => audience.close(),
      async select({ sequence, ids }, until) {
        // A slow network must not cost anybody their sound. The next choice
        // replaces this one.
        try { await place.select(sequence, ids, { within: 8000, signal: AbortSignal.any([signal, until]) }); asked = { sequence, ids } } catch (error) {
          if (signal.aborted || until.aborted) return
          if (callEnded(error) || mustRejoin(error)) { trouble = 'forwarder'; throw error }
          setTimeout(() => { chosen = undefined; if (active()) own.show() }, 2000)
        }
      },
    })
    let chosen: string | undefined
    own.show = () => {
      if (signal.aborted) return
      const wanted = page
      if ('hidden' in wanted) {
        const { hidden } = wanted, on = new Set(room.participants().flatMap(v => v.tracks.filter(t => t.role === 'camera' && !t.muted).map(t => t.device)))
        const cameras = slots.filter(s => s.role === 'camera' && !s.local && !hidden.has(s.sender))
        // Somebody whose camera is off must not take a picture's place.
        const ids = [...cameras.filter(s => on.has(s.sender)), ...cameras.filter(s => !on.has(s.sender))].slice(0, limit).map(s => s.id)
        const next = [...ids].sort().join()
        if (next !== chosen) { chosen = next; gallery.page(ids) }
        return
      }
      const pin = wanted.pin && slots.find(s => s.sender === wanted.pin && s.role === 'camera' && !s.local)?.id
      const size = Math.min(limit, wanted.size)
      own.pages = viewer.cameraPage(0, size, pin).count
      gallery.page(viewer.cameraPage(Math.min(wanted.index, own.pages - 1), size, pin).ids)
    }
    own.show()
    // A camera that comes on may take the place of one that is off.
    const unwatch = room.onChange(() => { if ('hidden' in page && active()) own.show() })
    signal.addEventListener('abort', unwatch, { once: true })

    let roles: RtpMediaRoles | undefined, outgoing: Awaited<ReturnType<typeof openRtpSources>> | undefined
    audience.watchMediaRoles(next => {
      roles = next
      viewer.presentations(next.screens, media)
      viewer.monitorRoom(next, sounds)
      if (outgoing) quietly(outgoing.recheck())
      own.sync()
    })
    const running = new Map<TrackRole, MediaStreamTrack>()
    let busy = false, more = false, attached: readonly TrackRole[] = []
    const settle = () => { sending = attached; advertise() }
    outgoing = await openRtpSources(peer, slots, setup.links, {
      signal, loaned: true, current: active, retire: lost,
      allows: (role, track) => sources().get(role) === track && (role !== 'mic' || roles?.microphoneOwner === true),
      async presence(live) { attached = live; if (!busy) settle() },
    })
    // In the audience now, so this device may hold the microphone. What it was
    // sending in the last audience is on its way again, and nobody needs to be
    // told that it paused.
    held = true
    advertise()

    async function sync(): Promise<void> {
      more = true
      if (busy) return
      busy = true
      try {
        while (more && !signal.aborted) {
          more = false
          for (const role of ROLES) {
            if (!slots.some(s => s.local && s.role === role)) continue
            const track = sources().get(role), before = running.get(role)
            const wanted = track?.readyState === 'live' && (role !== 'mic' || roles?.microphoneOwner === true) &&
              (role !== 'screen-audio' || running.has('screen')) ? track : undefined
            if (before && before !== wanted) {
              running.delete(role)
              if (role === 'screen') running.delete('screen-audio')
              await outgoing!.stop(role)
            }
            if (!wanted || before === wanted || signal.aborted) continue
            // It can end, or move to another device, while it starts.
            try { await outgoing!.start(role, wanted); running.set(role, wanted) } catch { quietly(outgoing!.stop(role)) }
          }
        }
      } catch { lost() } finally { busy = false; if (!signal.aborted) settle() }
    }
    own.sync = () => { void sync() }
    await sync()
    if (signal.aborted) throw Error('Audience ended')
    watchRtpArrival({
      signal, lost,
      async received() {
        let packets = 0
        for (const value of (await peer.getStats()).values()) if (value.type === 'inbound-rtp') packets += value.packetsReceived ?? 0
        return packets
      },
      expected() {
        // It is being mended, or its end is near. Both are for the connection to say.
        if (peer.connectionState !== 'connected') return
        const on = new Set(room.participants().flatMap(v => v.tracks.filter(t => !t.muted).map(t => `${t.device}:${t.role}`)))
        const sent = (role: TrackRole) => slots.filter(s => !s.local && s.role === role && on.has(`${s.sender}:${role}`))
        return sent('mic').length ? 'sound' : sent('camera').some(s => asked?.ids.includes(s.id)) ? 'picture' : undefined
      },
      // The same page again changes nothing, and has the node look.
      async ask() {
        if (!asked) return
        try { await place.select(asked.sequence, asked.ids, { within: 3000 }) } catch (error) {
          if (signal.aborted || !callEnded(error) && !mustRejoin(error)) return
          trouble = 'forwarder'
          audience.close()
        }
      },
    })
    last = { offerMs: Math.round(offered - from), answerMs: Math.round(answered - offered), connectMs: Math.round(connected - answered), readyMs: Math.round(performance.now() - connected) }
  }

  function close(): void {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    signal.removeEventListener('abort', close)
    clearTimeout(recovering)
    clearTimeout(releasing)
    member?.close()
    current?.peer?.close()
    current = undefined
    frames?.close()
    state('ended')
  }
  async function begin(): Promise<void> {
    advertise()
    member = takePartInRtpCall(room, node, relay, secret, {
      operator, signal: lifetime.signal, openKeys, onAudience: enter,
      // Every audience has the others start again, so do not join one without
      // a way to reach it.
      wants: () => !route ? [] : sources().has('screen') ? ROLES : ['mic', 'camera'],
    })
    member.signal.addEventListener('abort', close, { once: true })
    await search()
    if (lifetime.signal.aborted) return
    state('waiting')
    if (!route || !member.again()) recover()
  }
  if (signal.aborted) throw Error('Call already over')
  signal.addEventListener('abort', close, { once: true })
  state()
  void begin().catch(close)
  return {
    signal: lifetime.signal, close,
    /** From a keeper on this same device, instead of through the relay. */
    deliver(event: Event): void { member?.deliver(event) },
    /** A capture started, stopped, was muted or unmuted, or moved device. */
    update(): void { advertise(); current?.sync() },
    /** Which cameras to show. It carries over to the next audience. */
    show(next: RtpGalleryPage): void { page = { ...next }; queueMicrotask(() => { try { current?.show() } catch { /* The audience is ending. */ } }) },
    pages: () => current?.pages ?? 1,
    /** For the call's own diagnostics. No addresses, keys or identifiers. */
    status: () => ({ phase, trouble, epoch: room.epoch, asking: member?.status().asked !== undefined, audiences, failures, sending: [...sending], heard: current?.audience.heard().length ?? 0, keys: member?.status().keys, last,
      frames: current && frames ? frames.counts(current.audience.digest) : [] }),
    peer: () => current?.peer,
    /** The latest round that this device has a place in. */
    serial: () => member?.status().serial ?? 0,
    /** Milliseconds until the approval ends, unless the keeper renews it. */
    remaining: () => current?.audience.remaining(),
  }
}
