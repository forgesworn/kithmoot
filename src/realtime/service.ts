import { MAX_CAMERAS, MAX_SUBSCRIPTIONS } from './capacity.js'
import { cameraPool, GallerySelection, GALLERY_VERSION } from './gallery.js'
import type { RealtimeCallAdapter } from './adapter.js'
import { datagramPublication } from './wire.js'
import { eligibleCameras, monitorAudio, VIDEO_PAUSE_LEASE_MS, VIDEO_PAUSE_VERSION, type AudioPriority } from './audio-priority.js'
import { AUDIO_BATCH_VERSION, isAudioBatch, unpackAudioBatch } from './audio-batch.js'
import { RealtimeForwarder, type StageAudioBatchMs } from './forwarder.js'
import type { RealtimePeer, SignalEvent, SwarmSession, TransportRuntime } from './runtime.js'

const TRANSPORT = 'webrtc-live'
const KEYFRAME_BATCH_VERSION = 1
const MAX_KEYFRAME_REQUESTS = 8
const KEYFRAME_WAIT_MS = 25
// The public relay route measured 170-200 ms RTT. Keep a finite media
// lifetime which permits acknowledgement/fast loss recovery on that path.
export const REALTIME_PACKET_LIFETIME_MS = 250
const HEX64 = /^[0-9a-f]{64}$/
const ID = /^[0-9a-f]{32}$/
function requestId(): string { return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('') }
function routes(value: unknown, max: number): string[] | null {
  return Array.isArray(value) && value.length <= max && value.every(v => typeof v === 'string' && ID.test(v))
    && new Set(value).size === value.length ? value : null
}
export interface ServiceIce { iceServers: RTCIceServer[]; iceTransportPolicy: RTCIceTransportPolicy; RTCPeerConnectionImpl?: typeof RTCPeerConnection }

/** An operator chooses transport clients, not room membership. Pinned client
 * identities are transport access policy; the host never receives room keys. */
export class RealtimeServiceHost {
  readonly router: RealtimeForwarder
  #links = new Map<string, { peer: RealtimePeer; id: string; publications: string[]; subscriptions: string[];
    gallery?: { cameras: string[]; visible: string[]; sequence: number }
    pause?: { sequence: number; timer?: ReturnType<typeof setTimeout> }
    keyframeBatch: boolean; started: boolean; readyTimer: ReturnType<typeof setTimeout> }>()
  #unlisten: () => void
  #keyframeAt = new Map<string, number>()
  #bindings = new Map<string, number>()
  #closed = false
  constructor(readonly runtime: TransportRuntime, readonly session: SwarmSession, readonly allowedClients: ReadonlySet<string>, readonly ice: ServiceIce, maxPeers = 16, stageAudioBatchMs?: StageAudioBatchMs) {
    if (allowedClients.size < 1 || allowedClients.size > 64 || [...allowedClients].some(v => !HEX64.test(v))) throw new Error('Explicit transport client identities required')
    this.router = new RealtimeForwarder(maxPeers, undefined, stageAudioBatchMs)
    this.#unlisten = session.onSignal(event => this.#signal(event))
  }
  announce(): void {
    this.session.announcePresence({ role: 'call-forwarder', transports: [{ type: TRANSPORT, publicKey: this.session.pubkey }],
      open: !this.#closed && this.router.snapshot().peers < this.router.maxPeers })
  }
  #signal(event: SignalEvent): void {
    if (this.#closed || !this.allowedClients.has(event.from) || event.payload.transport !== TRANSPORT) return
    const { type, requestId: id, payload } = event.payload
    if (!ID.test(id)) return
    if (type === 'live-ready') {
      const link = this.#links.get(event.from)
      if (!link || link.id !== id || link.started) return
      link.started = true; clearTimeout(link.readyTimer)
      void link.peer.start().catch(() => {})
      return
    }
    if (type === 'live-keyframe' || type === 'live-keyframes') {
      const link = this.#links.get(event.from)
      if (!link || link.id !== id) return
      const requested = type === 'live-keyframe' ? routes([payload.publication], 1)
        : link.keyframeBatch && link.started && routes(payload.publications, MAX_KEYFRAME_REQUESTS)
      if (!requested) return
      const at = performance.now()
      for (const publication of requested) {
        if (!link.subscriptions.includes(publication)) continue
        if (link.gallery?.cameras.includes(publication) && !link.gallery.visible.includes(publication)) continue
        if (at - (this.#keyframeAt.get(publication) ?? -Infinity) < 500) continue
        for (const [owner, connection] of this.#links) if (connection.publications.includes(publication)) {
          this.#keyframeAt.set(publication, at)
          this.session.sendSignal(owner, { type: 'live-keyframe', transport: TRANSPORT, requestId: connection.id, payload: { publication } })
          break
        }
      }
      return
    }
    if (type === 'live-gallery') {
      const link = this.#links.get(event.from), gallery = link?.gallery
      const sequence = payload.sequence, visible = routes(payload.visible, MAX_CAMERAS)
      if (!link?.started || link.id !== id || !gallery || typeof sequence !== 'number' || !Number.isSafeInteger(sequence)
        || sequence < 1 || sequence < gallery.sequence || !visible || visible.some(key => !gallery.cameras.includes(key))) return
      if (sequence === gallery.sequence) {
        // The acknowledgement may have been lost. A retry cannot change the page.
        if (visible.length !== gallery.visible.length || visible.some((key, i) => key !== gallery.visible[i])) return
      } else {
        if (!this.router.hideVideos(event.from, gallery.cameras.filter(key => !visible.includes(key)))) return
        gallery.sequence = sequence
        gallery.visible = visible.slice()
      }
      this.session.sendSignal(event.from, { type: 'live-gallery-applied', transport: TRANSPORT, requestId: id, payload: { sequence } })
      return
    }
    if (type === 'live-video-pause') {
      const link = this.#links.get(event.from), pause = link?.pause
      const sequence = payload.sequence, ids = routes(payload.paused, MAX_SUBSCRIPTIONS)
      if (!link?.started || link.id !== id || !pause || typeof sequence !== 'number' || !Number.isSafeInteger(sequence)
        || sequence <= pause.sequence || !ids || !this.router.pauseVideo(event.from, ids)) return
      clearTimeout(pause.timer)
      pause.sequence = sequence
      if (ids.length) pause.timer = setTimeout(() => {
        if (this.#links.get(event.from) !== link || pause.sequence !== sequence) return
        this.router.pauseVideo(event.from, [])
      }, VIDEO_PAUSE_LEASE_MS)
      return
    }
    if (type !== 'live-bind') return
    const publications = routes(payload.publications, 4), initial = routes(payload.subscriptions, MAX_SUBSCRIPTIONS)
    if (!publications || !initial) return
    const pool = payload.gallery === GALLERY_VERSION ? routes(payload.cameraPool, MAX_CAMERAS) : []
    if (!pool || (payload.gallery === GALLERY_VERSION && !pool.length)) return
    const subscriptions = [...new Set([...initial, ...pool])]
    if (subscriptions.length > Math.min(MAX_SUBSCRIPTIONS, this.router.maxPeers * 4)) return
    const gallery = pool.length ? { cameras: pool.slice(), visible: initial.filter(key => pool.includes(key)), sequence: 0 } : undefined
    const keyframeBatch = payload.keyframeBatch === KEYFRAME_BATCH_VERSION
    const batchAudio = payload.audioBatch === AUDIO_BATCH_VERSION
    const existing = this.#links.get(event.from)
    if (existing?.id === id) return
    const now = performance.now()
    for (const [key, expires] of this.#bindings) if (now >= expires) this.#bindings.delete(key)
    if (this.#bindings.has(id) || this.#bindings.size >= 128) return
    this.#bindings.set(id, now + 180_000)
    // A later authenticated request from the same client replaces its own
    // connection only. No other client's publication can be claimed.
    if (existing) {
      clearTimeout(existing.readyTimer)
      clearTimeout(existing.pause?.timer)
      this.#links.delete(event.from)
      this.router.detach(event.from)
      for (const p of existing.publications) this.#keyframeAt.delete(p)
    }
    let peer: RealtimePeer | undefined
    try {
      peer = new this.runtime.RealtimePeer({ session: this.session, peerPubkey: event.from, initiator: true, requestId: id,
        ...this.ice, maxPacketLifeTimeMs: REALTIME_PACKET_LIFETIME_MS, onDatagram: bytes => {
          if (peer && this.#links.get(event.from)?.peer === peer) this.router.receive(event.from, bytes)
        }, onClose: () => {
          if (peer && this.#links.get(event.from)?.peer === peer) {
            clearTimeout(this.#links.get(event.from)!.readyTimer)
            clearTimeout(this.#links.get(event.from)!.pause?.timer)
            this.#links.delete(event.from); this.router.detach(event.from)
            for (const p of publications) this.#keyframeAt.delete(p)
          }
        } })
      this.router.attach(event.from, peer, publications, subscriptions, batchAudio)
      if (gallery) this.router.hideVideos(event.from, pool.filter(key => !initial.includes(key)))
    } catch { peer?.close(); return }
    const readyTimer = setTimeout(() => {
      if (this.#links.get(event.from)?.id === id) {
        this.#links.delete(event.from); this.router.detach(event.from)
        for (const p of publications) this.#keyframeAt.delete(p)
      }
    }, 15_000)
    const pause = payload.videoPause === VIDEO_PAUSE_VERSION ? { sequence: 0 } : undefined
    this.#links.set(event.from, { peer, id, publications, subscriptions, pause, gallery, keyframeBatch, started: false, readyTimer })
    this.session.sendSignal(event.from, { type: 'live-bound', transport: TRANSPORT, requestId: id,
      payload: { offerer: 'operator', maxPacketLifeTimeMs: REALTIME_PACKET_LIFETIME_MS,
        ...(gallery ? { gallery: GALLERY_VERSION } : {}),
        ...(pause ? { videoPause: VIDEO_PAUSE_VERSION } : {}),
        ...(keyframeBatch ? { keyframeBatch: KEYFRAME_BATCH_VERSION } : {}),
        ...(batchAudio ? { audioBatch: AUDIO_BATCH_VERSION } : {}) } })
  }
  close(): void {
    if (this.#closed) return
    this.#closed = true; this.#unlisten()
    for (const link of this.#links.values()) { clearTimeout(link.readyTimer); clearTimeout(link.pause?.timer) }
    this.router.close(); this.#links.clear(); this.#keyframeAt.clear(); this.#bindings.clear()
  }
}

export interface ForwarderConnection extends RealtimePeer {
  requestKeyFrame(publication: string): void
  /** Complete page in priority order. True only after matching operator confirmation. */
  selectCameras(visible: readonly string[]): Promise<boolean>
}

/** The caller selects a pinned independent service. The room's trusted
 * control path supplies opaque publications, never a provider directory. */
export async function connectRealtimeService(options: {
  runtime: TransportRuntime; session: SwarmSession; operator: string; publications: string[]; subscriptions: string[];
  ice: ServiceIce; onDatagram: (bytes: Uint8Array) => void; onKeyFrameRequired?: (publication: string) => void; timeoutMs?: number;
  receiveAudioBatches?: boolean
  audioPriority?: AudioPriority
  /** All approved remote bindings supplied to the adapter. Subscriptions set the initial page. */
  gallery?: RealtimeCallAdapter['gallery']
}): Promise<ForwarderConnection> {
  if (!HEX64.test(options.operator) || !routes(options.publications, 4) || !routes(options.subscriptions, MAX_SUBSCRIPTIONS)) throw new Error('Invalid selected call service')
  const id = requestId(), timeoutMs = options.timeoutMs ?? 15_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new Error('Invalid call service timeout')
  const offeredBatching = options.receiveAudioBatches !== false
  const priority = options.audioPriority
  const initial = options.subscriptions.slice()
  const playback = options.gallery
  const pool = playback ? cameraPool(playback.remote, initial) : []
  const cameras = pool.length ? initial.filter(key => pool.includes(key)) : priority ? eligibleCameras(priority.remote, initial) : []
  const offerPause = !!priority && !!(pool.length || cameras.length)
  const subscriptions = new Set([...initial, ...pool])
  const offerKeyframeBatch = subscriptions.size > 1
  let gallery: GallerySelection | undefined
  let receiveAudioBatches: boolean, videoPause: boolean, keyframeBatch: boolean
  let stopMonitor: ReturnType<typeof monitorAudio> | undefined
  let unlisten = () => {}, timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<{ receiveAudioBatches: boolean; videoPause: boolean; gallery: boolean; keyframeBatch: boolean }>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Selected call service did not respond')), timeoutMs)
    unlisten = options.session.onSignal(event => {
      if (event.from === options.operator && event.payload.transport === TRANSPORT && event.payload.requestId === id && event.payload.type === 'live-bound') {
        const value = event.payload.payload
        if (value.offerer !== 'operator' || value.maxPacketLifeTimeMs !== REALTIME_PACKET_LIFETIME_MS) reject(new Error('Selected call service uses an unsupported channel policy'))
        else resolve({ receiveAudioBatches: offeredBatching && value.audioBatch === AUDIO_BATCH_VERSION,
          keyframeBatch: offerKeyframeBatch && value.keyframeBatch === KEYFRAME_BATCH_VERSION,
          gallery: pool.length > 0 && value.gallery === GALLERY_VERSION,
          videoPause: offerPause && value.videoPause === VIDEO_PAUSE_VERSION })
      }
    })
  })
  try {
    options.session.sendSignal(options.operator, { type: 'live-bind', transport: TRANSPORT, requestId: id,
      payload: { publications: options.publications, subscriptions: initial,
        ...(pool.length ? { gallery: GALLERY_VERSION, cameraPool: pool.slice() } : {}),
        ...(offerPause ? { videoPause: VIDEO_PAUSE_VERSION } : {}),
        ...(offerKeyframeBatch ? { keyframeBatch: KEYFRAME_BATCH_VERSION } : {}),
        ...(offeredBatching ? { audioBatch: AUDIO_BATCH_VERSION } : {}) } })
    const policy = await bound
    receiveAudioBatches = policy.receiveAudioBatches
    videoPause = policy.videoPause
    keyframeBatch = policy.keyframeBatch
    if (policy.gallery) gallery = new GallerySelection(pool, cameras, (sequence, visible) => {
      options.session.sendSignal(options.operator, { type: 'live-gallery', transport: TRANSPORT, requestId: id, payload: { sequence, visible } })
    }, visible => {
      playback?.hide(pool.filter(key => !visible.includes(key)))
      stopMonitor?.select(visible)
    })
  } finally { clearTimeout(timer); unlisten() }
  const requestedKeys = new Map<string, number>(), incomingKeys = new Map<string, number>()
  const pendingKeys = new Set<string>()
  let keyTimer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  const selected = (key: string) => subscriptions.has(key) && (gallery ? gallery.accepts(key) : initial.includes(key))
  const deliver = (bytes: Uint8Array) => {
    if (pool.length) {
      const key = datagramPublication(bytes)
      if (!key || !selected(key)) return
    }
    options.onDatagram(bytes)
  }
  const peer = new options.runtime.RealtimePeer({ session: options.session, peerPubkey: options.operator, initiator: false,
    requestId: id, ...options.ice, timeoutMs, maxPacketLifeTimeMs: REALTIME_PACKET_LIFETIME_MS, onDatagram: bytes => {
      if (closed) return
      if (!isAudioBatch(bytes)) { deliver(bytes); return }
      if (!receiveAudioBatches) return
      const datagrams = unpackAudioBatch(bytes)
      if (datagrams) for (const datagram of datagrams) {
        if (closed) break
        deliver(datagram)
      }
    }, onClose: () => {
      closed = true; gallery?.close(); stopMonitor?.(); unlisten(); requestedKeys.clear(); incomingKeys.clear()
      clearTimeout(keyTimer); pendingKeys.clear()
    } })
  unlisten = options.session.onSignal(event => {
    if (closed || event.from !== options.operator || event.payload.transport !== TRANSPORT || event.payload.requestId !== id) return
    if (event.payload.type === 'live-gallery-applied') gallery?.acknowledge(event.payload.payload.sequence)
    const publication = event.payload.payload.publication
    if (event.payload.type === 'live-keyframe' && typeof publication === 'string' && options.publications.includes(publication)) {
      const now = performance.now(), previous = incomingKeys.get(publication) ?? -Infinity
      if (now - previous < 1_000) return
      incomingKeys.set(publication, now); options.onKeyFrameRequired?.(publication)
    }
  })
  try {
    const ready = peer.start()
    options.session.sendSignal(options.operator, { type: 'live-ready', transport: TRANSPORT, requestId: id, payload: {} })
    await ready
  } catch (error) { unlisten(); peer.close(); throw error }
  if (!closed && videoPause && priority) stopMonitor = monitorAudio(priority, cameras, (sequence, paused) => {
    options.session.sendSignal(options.operator, { type: 'live-video-pause', transport: TRANSPORT, requestId: id, payload: { sequence, paused } })
  })
  // A single lost burst can stall every visible picture at once. Combine
  // those requests before signing, without delaying any subsequent audio.
  const flushKeys = () => {
    keyTimer = undefined
    const wanted = [...pendingKeys].filter(selected)
    pendingKeys.clear()
    for (let i = 0; !closed && i < wanted.length; i += MAX_KEYFRAME_REQUESTS) {
      const publications = wanted.slice(i, i + MAX_KEYFRAME_REQUESTS)
      try {
        options.session.sendSignal(options.operator, { type: 'live-keyframes', transport: TRANSPORT, requestId: id, payload: { publications } })
        const now = performance.now()
        for (const key of publications) requestedKeys.set(key, now)
      } catch { /* Regular encoder keyframes still arrive if feedback fails. */ }
    }
  }
  const requestKeyFrame = (publication: string) => {
    if (closed || !selected(publication)) return
    const now = performance.now(), previous = requestedKeys.get(publication) ?? -Infinity
    if (now - previous < 1_000) return
    if (keyframeBatch) {
      pendingKeys.add(publication)
      keyTimer ??= setTimeout(flushKeys, KEYFRAME_WAIT_MS)
    } else {
      requestedKeys.set(publication, now)
      options.session.sendSignal(options.operator, { type: 'live-keyframe', transport: TRANSPORT, requestId: id, payload: { publication } })
    }
  }
  return Object.assign(peer, { requestKeyFrame, async selectCameras(ids: readonly string[]) {
    if (closed || !gallery) return false
    if (ids.length > pool.length) return false
    const page = [...ids]
    const added = page.filter(key => !selected(key))
    if (!await gallery.select(page) || closed) return false
    for (const key of added) {
      try { requestKeyFrame(key) } catch { /* regular encoder keyframes still arrive */ }
    }
    return true
  } })
}

/** Signed RelaySwarm presence is an expiring hint. An explicit local
 * allowlist pins operators; announcements never change room membership. */
export function discoverRealtimeServices(session: SwarmSession, operators: ReadonlySet<string>, now = () => Date.now()) {
  if (operators.size < 1 || operators.size > 64 || [...operators].some(v => !HEX64.test(v))) throw new Error('Explicit call service identities required')
  const hints = new Map<string, { expires: number; created: number; open: boolean }>()
  const unsubscribe = session.onPresence(event => {
    const age = Math.floor(now() / 1000) - event.event.created_at
    if (operators.has(event.from) && age >= -30 && age <= 120 && event.payload.role === 'call-forwarder'
      && event.payload.transports.some(t => t.type === TRANSPORT && t.publicKey === event.from)) {
      const previous = hints.get(event.from), created = event.event.created_at
      if (previous && (created < previous.created || created === previous.created && !previous.open)) return
      hints.set(event.from, { created, expires: Math.min(now() + 120_000, (created + 120) * 1000), open: event.payload.open === true })
    }
  })
  return { current(): string[] {
    for (const [key, hint] of hints) if (now() >= hint.expires) hints.delete(key)
    return [...hints].filter(([, hint]) => hint.open).map(([key]) => key)
  }, close(): void { unsubscribe(); hints.clear() } }
}
