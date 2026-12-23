import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cameraPool } from './gallery.js'
import { planRealtimeSubscriptions } from './subscriptions.js'
import { AUDIO_BATCH_VERSION, packAudioBatch, unpackAudioBatch } from './audio-batch.js'
import { connectRealtimeService, discoverRealtimeServices, RealtimeServiceHost } from './service.js'
import type { SignalEvent, SwarmSession, TransportRuntime } from './runtime.js'
import { datagramPublication, FrameSealer, fragmentPacket } from './wire.js'

const OPERATOR = 'aa'.repeat(32), CLIENT = 'bb'.repeat(32), OTHER = 'cc'.repeat(32), THIRD = 'dd'.repeat(32)
const PUBLICATION = 'a1'.repeat(16), SECOND = 'b2'.repeat(16)
const TRANSPORT = 'webrtc-live'
const BOUND_POLICY = { offerer: 'operator', maxPacketLifeTimeMs: 250 }
const identifier = (n: number) => n.toString(16).padStart(32, '0')
type Presence = Parameters<Parameters<SwarmSession['onPresence']>[0]>[0]
class Session implements SwarmSession {
  pubkey = OPERATOR
  signals = new Set<(event: SignalEvent) => void>()
  presences = new Set<(event: Presence) => void>()
  start = vi.fn()
  close = vi.fn()
  sendSignal = vi.fn<SwarmSession['sendSignal']>()
  announcePresence = vi.fn<SwarmSession['announcePresence']>()
  onSignal(handler: (event: SignalEvent) => void) { this.signals.add(handler); return () => { this.signals.delete(handler) } }
  onPresence(handler: (event: Presence) => void) { this.presences.add(handler); return () => { this.presences.delete(handler) } }
  receive(from: string, type: string, requestId: string, payload: Record<string, unknown>, transport = TRANSPORT) {
    // This is the actual RelaySwarmSession callback shape: the encrypted
    // envelope is nested in payload, with application data nested once more.
    const event: SignalEvent = { from, event: { created_at: Math.floor(Date.now() / 1000) }, payload: { type, transport, requestId, payload } }
    for (const handler of [...this.signals]) handler(event)
  }
  presence(from: string, created_at: number, open: boolean, advertisedKey = from) {
    const event: Presence = { from, event: { created_at }, payload: { role: 'call-forwarder', open,
      transports: [{ type: TRANSPORT, publicKey: advertisedKey }] } }
    for (const handler of [...this.presences]) handler(event)
  }
}
type PeerOptions = ConstructorParameters<TransportRuntime['RealtimePeer']>[0]
class Peer {
  static instances: Peer[] = []
  static nextReady: Promise<unknown> | undefined
  ready: Promise<unknown>
  pc = {} as RTCPeerConnection
  closed = false
  start = vi.fn(() => this.ready)
  send = vi.fn((_bytes: Uint8Array) => true)
  constructor(readonly options: PeerOptions) { this.ready = Peer.nextReady ?? Promise.resolve(); Peer.nextReady = undefined; Peer.instances.push(this) }
  snapshot() { return { closed: this.closed } }
  close() { if (this.closed) return; this.closed = true; this.options.onClose?.() }
}
const runtime = { RealtimePeer: Peer } as unknown as TransportRuntime
const ice = { iceServers: [], iceTransportPolicy: 'relay' as const }
const hosts: RealtimeServiceHost[] = []
beforeEach(() => { Peer.instances.length = 0; Peer.nextReady = undefined })
afterEach(() => { for (const host of hosts.splice(0)) host.close(); vi.restoreAllMocks(); vi.useRealTimers() })
function host(session = new Session(), maxPeers = 16) {
  const service = new RealtimeServiceHost(runtime, session, new Set([CLIENT, OTHER, THIRD]), ice, maxPeers)
  hosts.push(service); return { service, session }
}
function bind(session: Session, from: string, id: number, publications = [PUBLICATION], subscriptions: string[] = []) {
  session.receive(from, 'live-bind', identifier(id), { publications, subscriptions })
}

describe('explicit independent transport service admission', () => {
  it('uses the nested authenticated envelope and rejects strangers, downgrade and invalid routes before allocation', () => {
    const { session, service } = host()
    bind(session, 'ee'.repeat(32), 1)
    session.receive(CLIENT, 'live-bind', identifier(1), { publications: [PUBLICATION], subscriptions: [] }, 'webrtc')
    bind(session, CLIENT, 1, [PUBLICATION, PUBLICATION])
    bind(session, CLIENT, 1, ['invalid'])
    bind(session, CLIENT, 1, [PUBLICATION], Array.from({ length: 65 }, (_, i) => identifier(i)))
    expect(Peer.instances).toHaveLength(0)
    bind(session, CLIENT, 1)
    expect(Peer.instances).toHaveLength(1)
    expect(Peer.instances[0].options).toMatchObject({ peerPubkey: CLIENT, initiator: true, requestId: identifier(1), maxPacketLifeTimeMs: 250, ...ice })
    expect(Peer.instances[0].start).not.toHaveBeenCalled()
    expect(service.router.snapshot()).toMatchObject({ peers: 1, routes: 1 })
    expect(session.sendSignal).toHaveBeenCalledWith(CLIENT, { type: 'live-bound', transport: TRANSPORT, requestId: identifier(1), payload: BOUND_POLICY })
  })

  it('ignores late packet and close callbacks from a replaced publisher even after bind ID expiry', () => {
    vi.useFakeTimers()
    const { service, session } = host()
    const route = vi.spyOn(service.router, 'receive')
    bind(session, CLIENT, 1)
    const old = Peer.instances[0]
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 181_000)
    bind(session, CLIENT, 2)
    bind(session, CLIENT, 1)
    const latest = Peer.instances.at(-1)!
    expect(latest).not.toBe(old)
    const bytes = new Uint8Array(80)
    old.options.onDatagram(bytes)
    old.options.onClose?.()
    expect(route).not.toHaveBeenCalled()
    latest.options.onDatagram(bytes)
    expect(route).toHaveBeenCalledExactlyOnceWith(CLIENT, bytes)
  })

  it('creates no SDP before the matching client readiness signal and ignores readiness replays', () => {
    const { session } = host()
    bind(session, CLIENT, 1)
    const peer = Peer.instances[0]
    peer.start.mockImplementation(() => {
      session.sendSignal(CLIENT, { type: 'live-offer', transport: TRANSPORT, requestId: identifier(1), payload: { sdp: 'synthetic fixture' } })
      return peer.ready
    })
    session.sendSignal.mockClear()
    session.receive(OTHER, 'live-ready', identifier(1), {})
    session.receive(CLIENT, 'live-ready', identifier(99), {})
    session.receive(CLIENT, 'live-ready', identifier(1), {}, 'webrtc')
    expect(peer.start).not.toHaveBeenCalled()
    expect(session.sendSignal).not.toHaveBeenCalled()
    session.receive(CLIENT, 'live-ready', identifier(1), {})
    session.receive(CLIENT, 'live-ready', identifier(1), {})
    expect(peer.start).toHaveBeenCalledOnce()
    expect(session.sendSignal).toHaveBeenCalledExactlyOnceWith(CLIENT, {
      type: 'live-offer', transport: TRANSPORT, requestId: identifier(1), payload: { sdp: 'synthetic fixture' },
    })
  })

  it('acknowledges the supported audio batch version only for the recipient that offered it', () => {
    const { session } = host()
    session.receive(CLIENT, 'live-bind', identifier(1), { publications: [], subscriptions: [], audioBatch: AUDIO_BATCH_VERSION })
    session.receive(OTHER, 'live-bind', identifier(2), { publications: [], subscriptions: [], audioBatch: 99 })
    expect(session.sendSignal.mock.calls.map(([, signal]) => signal.payload)).toEqual([
      { ...BOUND_POLICY, audioBatch: AUDIO_BATCH_VERSION }, BOUND_POLICY,
    ])
  })

  it('expires a client that never becomes ready without starting negotiation or retaining route state', async () => {
    vi.useFakeTimers()
    const { session, service } = host()
    bind(session, CLIENT, 1)
    const peer = Peer.instances[0]
    await vi.advanceTimersByTimeAsync(14_999)
    expect(peer.closed).toBe(false)
    expect(peer.start).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(peer.closed).toBe(true)
    expect(peer.start).not.toHaveBeenCalled()
    expect(service.router.snapshot()).toMatchObject({ peers: 0, routes: 0 })
    expect(vi.getTimerCount()).toBe(0)
    session.receive(CLIENT, 'live-ready', identifier(1), {})
    bind(session, CLIENT, 1)
    expect(Peer.instances).toHaveLength(1)
    expect(peer.start).not.toHaveBeenCalled()
  })

  it('cancels the readiness timer when the client becomes ready or its native peer closes', async () => {
    vi.useFakeTimers()
    const { session, service } = host()
    bind(session, CLIENT, 1)
    session.receive(CLIENT, 'live-ready', identifier(1), {})
    expect(Peer.instances[0].start).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(Peer.instances[0].closed).toBe(false)
    bind(session, OTHER, 2, [SECOND])
    expect(vi.getTimerCount()).toBe(1)
    Peer.instances[1].close()
    expect(vi.getTimerCount()).toBe(0)
    expect(service.router.snapshot()).toMatchObject({ peers: 1, routes: 1 })
  })

  it('ignores duplicate and already-retired negotiation IDs while replacing only the same client', () => {
    const { session, service } = host()
    bind(session, CLIENT, 1); bind(session, OTHER, 2, [SECOND])
    bind(session, CLIENT, 1)
    expect(Peer.instances).toHaveLength(2)
    bind(session, CLIENT, 3)
    expect(Peer.instances).toHaveLength(3)
    expect(Peer.instances.map(p => p.closed)).toEqual([true, false, false])
    bind(session, CLIENT, 1)
    expect(Peer.instances).toHaveLength(3)
    expect(service.router.snapshot()).toMatchObject({ peers: 2, routes: 2 })
  })

  it('closes the newly allocated native peer when another client owns its claimed publication', () => {
    const { session, service } = host()
    bind(session, CLIENT, 1); bind(session, OTHER, 2)
    expect(Peer.instances).toHaveLength(2)
    expect(Peer.instances.map(p => p.closed)).toEqual([false, true])
    expect(service.router.snapshot()).toMatchObject({ peers: 1, routes: 1 })
    expect(session.sendSignal).toHaveBeenCalledTimes(1)
  })

  it('closes refused peers at capacity and does not disturb existing native connections', () => {
    const { session, service } = host(new Session(), 2)
    bind(session, CLIENT, 1); bind(session, OTHER, 2, [SECOND]); bind(session, THIRD, 3, ['c3'.repeat(16)])
    expect(Peer.instances.map(p => p.closed)).toEqual([false, false, true])
    expect(service.router.snapshot()).toMatchObject({ peers: 2, routes: 2 })
  })

  it('forwards and rate-limits recovery only for a bound subscriber and clears old publication throttle on replacement', () => {
    const { session } = host()
    vi.spyOn(performance, 'now').mockReturnValue(100)
    bind(session, CLIENT, 1); bind(session, OTHER, 2, [], [PUBLICATION])
    session.sendSignal.mockClear()
    session.receive(OTHER, 'live-keyframe', identifier(9), { publication: PUBLICATION })
    session.receive(OTHER, 'live-keyframe', identifier(2), { publication: SECOND })
    session.receive(THIRD, 'live-keyframe', identifier(2), { publication: PUBLICATION })
    expect(session.sendSignal).not.toHaveBeenCalled()
    session.receive(OTHER, 'live-keyframe', identifier(2), { publication: PUBLICATION })
    session.receive(OTHER, 'live-keyframe', identifier(2), { publication: PUBLICATION })
    expect(session.sendSignal).toHaveBeenCalledExactlyOnceWith(CLIENT, { type: 'live-keyframe', transport: TRANSPORT, requestId: identifier(1), payload: { publication: PUBLICATION } })
    bind(session, CLIENT, 3)
    session.sendSignal.mockClear()
    session.receive(OTHER, 'live-keyframe', identifier(2), { publication: PUBLICATION })
    expect(session.sendSignal).toHaveBeenCalledExactlyOnceWith(CLIENT, { type: 'live-keyframe', transport: TRANSPORT, requestId: identifier(3), payload: { publication: PUBLICATION } })
  })

  it('bounds remembered binding IDs, expires them and frees every peer/listener on shutdown', () => {
    const { session, service } = host()
    let at = 0; vi.spyOn(performance, 'now').mockImplementation(() => at)
    for (let i = 1; i <= 130; i++) bind(session, CLIENT, i)
    expect(Peer.instances).toHaveLength(128)
    expect(Peer.instances.filter(p => !p.closed)).toHaveLength(1)
    at = 180_001; bind(session, CLIENT, 131)
    expect(Peer.instances).toHaveLength(129)
    service.close(); service.close()
    expect(Peer.instances.every(p => p.closed)).toBe(true)
    expect(session.signals.size).toBe(0)
    expect(service.router.snapshot()).toMatchObject({ peers: 0, routes: 0 })
    expect(session.close).not.toHaveBeenCalled()
  })
})

describe('selected service client handshake', () => {
  it.each([
    { offer: true, ack: true }, { offer: true, ack: false }, { offer: false, ack: true },
  ])('receives raw audio and only unwraps mutually negotiated, complete audio batches (%j)', async ({ offer, ack }) => {
    const session = new Session(), onDatagram = vi.fn()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [], subscriptions: [],
      ice, onDatagram, receiveAudioBatches: offer })
    const request = session.sendSignal.mock.calls[0][1]
    expect(request.payload.audioBatch).toBe(offer ? AUDIO_BATCH_VERSION : undefined)
    session.receive(OTHER, 'live-bound', request.requestId, ack ? { ...BOUND_POLICY, audioBatch: AUDIO_BATCH_VERSION } : BOUND_POLICY)
    const connection = await pending
    const sealer = new FrameSealer({ id: PUBLICATION, sender: CLIENT }, new Uint8Array(32).fill(17))
    const first = fragmentPacket(sealer.seal({ kind: 'audio', type: 'key', timestampUs: 1, durationUs: 20_000, data: Uint8Array.of(1) }).packet)[0]
    const second = fragmentPacket(sealer.seal({ kind: 'audio', type: 'key', timestampUs: 2, durationUs: 20_000, data: Uint8Array.of(2) }).packet)[0]
    sealer.close()
    try {
      const receive = Peer.instances[0].options.onDatagram
      const batch = packAudioBatch([first, second])
      receive(batch.subarray(0, batch.length - 1))
      receive(packAudioBatch([first]))
      expect(onDatagram).not.toHaveBeenCalled()
      receive(first)
      expect(onDatagram).toHaveBeenCalledExactlyOnceWith(first)
      receive(batch)
      expect(onDatagram.mock.calls.map(([bytes]) => bytes)).toEqual(offer && ack ? [first, first, second] : [first])
    } finally { connection.close() }
  })
  it('starts the browser answerer before notifying the selected operator that it can send SDP', async () => {
    const session = new Session()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [PUBLICATION], subscriptions: [SECOND], ice, onDatagram() {} })
    const id = session.sendSignal.mock.calls[0][1].requestId
    expect(Peer.instances).toHaveLength(0)
    session.receive(OTHER, 'live-bound', id, BOUND_POLICY)
    const connection = await pending
    try {
      const peer = Peer.instances[0]
      expect(peer.options).toMatchObject({ initiator: false, peerPubkey: OTHER, requestId: id, maxPacketLifeTimeMs: 250 })
      expect(peer.start).toHaveBeenCalledOnce()
      expect(session.sendSignal.mock.calls[1]).toEqual([OTHER, { type: 'live-ready', transport: TRANSPORT, requestId: id, payload: {} }])
      expect(peer.start.mock.invocationCallOrder[0]).toBeLessThan(session.sendSignal.mock.invocationCallOrder[1])
      // A duplicate bound acknowledgement cannot create a second native peer
      // or announce readiness again after the handshake listener is removed.
      session.receive(OTHER, 'live-bound', id, BOUND_POLICY)
      expect(Peer.instances).toHaveLength(1)
      expect(session.sendSignal.mock.calls.filter(([, signal]) => signal.type === 'live-ready')).toHaveLength(1)
    } finally { connection.close() }
  })

  it.each([
    {},
    { offerer: 'client', maxPacketLifeTimeMs: 250 },
    { offerer: 'operator', maxPacketLifeTimeMs: 50 },
    { offerer: 'operator', maxPacketLifeTimeMs: 0 },
    { offerer: 'operator', maxPacketLifeTimeMs: '250' },
    { offerer: 'operator', maxRetransmits: 0 },
  ])('refuses an authenticated bound acknowledgement with unsupported role or lifetime: %j', async policy => {
    vi.useFakeTimers()
    const session = new Session()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [], subscriptions: [], ice, onDatagram() {} })
    const rejection = expect(pending).rejects.toThrow('unsupported channel policy')
    const id = session.sendSignal.mock.calls[0][1].requestId
    session.receive(OTHER, 'live-bound', id, policy)
    await rejection
    expect(Peer.instances).toHaveLength(0)
    expect(session.signals.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(session.sendSignal.mock.calls.filter(([, signal]) => signal.type === 'live-ready')).toHaveLength(0)
    session.receive(OTHER, 'live-bound', id, BOUND_POLICY)
    expect(Peer.instances).toHaveLength(0)
  })

  it('cleans readiness listeners and the answerer when native setup rejects after acknowledgement', async () => {
    let rejectReady!: (error: Error) => void
    Peer.nextReady = new Promise((_resolve, reject) => { rejectReady = reject })
    const session = new Session()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [PUBLICATION], subscriptions: [], ice, onDatagram() {} })
    const rejection = expect(pending).rejects.toThrow('synthetic negotiation failure')
    const id = session.sendSignal.mock.calls[0][1].requestId
    session.receive(OTHER, 'live-bound', id, BOUND_POLICY)
    await vi.waitFor(() => expect(Peer.instances).toHaveLength(1))
    expect(session.sendSignal.mock.calls.filter(([, signal]) => signal.type === 'live-ready')).toHaveLength(1)
    rejectReady(new Error('synthetic negotiation failure'))
    await rejection
    expect(Peer.instances[0].closed).toBe(true)
    expect(session.signals.size).toBe(0)
  })

  it('bounds incoming operator keyframe callback floods independently for each owned publication', async () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const session = new Session(), recovery = vi.fn()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [PUBLICATION, SECOND],
      subscriptions: [], ice, onDatagram() {}, onKeyFrameRequired: recovery })
    const id = session.sendSignal.mock.calls[0][1].requestId
    session.receive(OTHER, 'live-bound', id, BOUND_POLICY)
    const connection = await pending
    try {
      session.receive(CLIENT, 'live-keyframe', id, { publication: PUBLICATION })
      session.receive(OTHER, 'live-keyframe', identifier(99), { publication: PUBLICATION })
      session.receive(OTHER, 'live-keyframe', id, { publication: identifier(88) })
      expect(recovery).not.toHaveBeenCalled()
      for (let n = 0; n < 30; n++) session.receive(OTHER, 'live-keyframe', id, { publication: PUBLICATION })
      expect(recovery).toHaveBeenCalledExactlyOnceWith(PUBLICATION)
      now = 1099; session.receive(OTHER, 'live-keyframe', id, { publication: PUBLICATION })
      expect(recovery).toHaveBeenCalledOnce()
      session.receive(OTHER, 'live-keyframe', id, { publication: SECOND })
      expect(recovery).toHaveBeenCalledTimes(2)
      now = 1100
      session.receive(OTHER, 'live-keyframe', id, { publication: PUBLICATION })
      session.receive(OTHER, 'live-keyframe', id, { publication: PUBLICATION })
      expect(recovery).toHaveBeenCalledTimes(3)
      expect(recovery.mock.calls.map(([publication]) => publication)).toEqual([PUBLICATION, SECOND, PUBLICATION])
    } finally { connection.close() }
  })

  it('fences outgoing and incoming recovery after a native peer closure', async () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const session = new Session(), recovery = vi.fn()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [PUBLICATION],
      subscriptions: [SECOND], ice, onDatagram() {}, onKeyFrameRequired: recovery })
    const id = session.sendSignal.mock.calls[0][1].requestId
    session.receive(OTHER, 'live-bound', id, BOUND_POLICY)
    const connection = await pending
    try {
      connection.requestKeyFrame(SECOND)
      // Exercise the transport's native onClose path, rather than relying on
      // a caller's orderly shutdown or a monkey-patched connection.close.
      Peer.instances[0].options.onClose?.()
      expect(session.signals.size).toBe(0)
      session.sendSignal.mockClear()
      now = 2100
      connection.requestKeyFrame(SECOND)
      session.receive(OTHER, 'live-keyframe', id, { publication: PUBLICATION })
      expect(session.sendSignal).not.toHaveBeenCalled()
      expect(recovery).not.toHaveBeenCalled()
    } finally { connection.close() }
  })

  it('scopes outbound keyframe requests to subscriptions and rate-limits each publication to one per second', async () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const session = new Session(), thirdPublication = identifier(33)
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [PUBLICATION],
      subscriptions: [SECOND, thirdPublication], ice, onDatagram() {} })
    const id = session.sendSignal.mock.calls[0][1].requestId
    session.receive(OTHER, 'live-bound', id, BOUND_POLICY)
    const connection = await pending
    try {
      session.sendSignal.mockClear()
      connection.requestKeyFrame(PUBLICATION)
      connection.requestKeyFrame(identifier(99))
      connection.requestKeyFrame('invalid')
      expect(session.sendSignal).not.toHaveBeenCalled()
      for (let n = 0; n < 20; n++) connection.requestKeyFrame(SECOND)
      expect(session.sendSignal).toHaveBeenCalledExactlyOnceWith(OTHER, {
        type: 'live-keyframe', transport: TRANSPORT, requestId: id, payload: { publication: SECOND },
      })
      now = 1099; connection.requestKeyFrame(SECOND)
      expect(session.sendSignal).toHaveBeenCalledOnce()
      // Distinct subscribed publications have independent bounded feedback.
      connection.requestKeyFrame(thirdPublication)
      expect(session.sendSignal).toHaveBeenCalledTimes(2)
      now = 1100
      connection.requestKeyFrame(SECOND); connection.requestKeyFrame(SECOND)
      expect(session.sendSignal).toHaveBeenCalledTimes(3)
      expect(session.sendSignal.mock.calls[2][1].payload).toEqual({ publication: SECOND })
    } finally { connection.close() }
  })

  it('requires the exact operator, transport and ID before opening a peer and pins recovery directions', async () => {
    const session = new Session(), keyframe = vi.fn()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [PUBLICATION], subscriptions: [SECOND], ice,
      onDatagram() {}, onKeyFrameRequired: keyframe })
    const id = session.sendSignal.mock.calls[0][1].requestId
    session.receive(CLIENT, 'live-bound', id, {})
    session.receive(OTHER, 'live-bound', identifier(99), {})
    session.receive(OTHER, 'live-bound', id, {}, 'webrtc')
    await Promise.resolve(); expect(Peer.instances).toHaveLength(0)
    session.receive(OTHER, 'live-bound', id, BOUND_POLICY)
    const connection = await pending
    expect(Peer.instances[0].options).toMatchObject({ peerPubkey: OTHER, initiator: false, requestId: id, maxPacketLifeTimeMs: 250 })
    session.receive(OTHER, 'live-keyframe', id, { publication: SECOND })
    session.receive(CLIENT, 'live-keyframe', id, { publication: PUBLICATION })
    expect(keyframe).not.toHaveBeenCalled()
    session.receive(OTHER, 'live-keyframe', id, { publication: PUBLICATION })
    expect(keyframe).toHaveBeenCalledExactlyOnceWith(PUBLICATION)
    session.sendSignal.mockClear()
    connection.requestKeyFrame(PUBLICATION); expect(session.sendSignal).not.toHaveBeenCalled()
    connection.requestKeyFrame(SECOND)
    expect(session.sendSignal).toHaveBeenCalledExactlyOnceWith(OTHER, { type: 'live-keyframe', transport: TRANSPORT, requestId: id, payload: { publication: SECOND } })
    connection.close(); expect(session.signals.size).toBe(0)
  })

  it('times out without leaving a handshake listener or allocating a native peer', async () => {
    vi.useFakeTimers()
    const session = new Session()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [], subscriptions: [], ice, onDatagram() {}, timeoutMs: 25 })
    const rejection = expect(pending).rejects.toThrow('Selected call service did not respond')
    await vi.advanceTimersByTimeAsync(25); await rejection
    expect(Peer.instances).toHaveLength(0); expect(session.signals.size).toBe(0)
  })
})

describe('pinned expiring service discovery', () => {
  it('requires allowed operator identity, matching advertised key and a fresh signed time', () => {
    let now = 1_000_000
    const session = new Session(), discovery = discoverRealtimeServices(session, new Set([OTHER]), () => now)
    session.presence(CLIENT, 1000, true)
    session.presence(OTHER, 1000, true, CLIENT)
    session.presence(OTHER, 879, true)
    session.presence(OTHER, 1031, true)
    expect(discovery.current()).toEqual([])
    session.presence(OTHER, 1000, true)
    expect(discovery.current()).toEqual([OTHER])
    now = 1_120_000; expect(discovery.current()).toEqual([])
    discovery.close(); expect(session.presences.size).toBe(0)
  })

  it('ignores delayed older announcements after a newer open or closed state', () => {
    const session = new Session(), discovery = discoverRealtimeServices(session, new Set([OTHER]), () => 1_010_000)
    session.presence(OTHER, 1005, true)
    session.presence(OTHER, 1000, false)
    expect(discovery.current()).toEqual([OTHER])
    session.presence(OTHER, 1008, false)
    session.presence(OTHER, 1006, true)
    expect(discovery.current()).toEqual([])
    discovery.close()
  })
})

describe('temporary video pauses', () => {
  it('requires negotiation, readiness, the current binding and an increasing sequence, then expires even after lost resume', () => {
    vi.useFakeTimers()
    const { session, service } = host()
    const apply = vi.spyOn(service.router, 'pauseVideo')
    const start = (id: number, videoPause = 1) => session.receive(CLIENT, 'live-bind', identifier(id),
      { videoPause, subscriptions: [PUBLICATION], publications: [] })
    const update = (sequence: number, paused = [PUBLICATION], id = 1, from = CLIENT) =>
      session.receive(from, 'live-video-pause', identifier(id), { sequence, paused })
    start(1)
    expect(session.sendSignal.mock.calls[0][1].payload).toEqual({ ...BOUND_POLICY, videoPause: 1 })
    update(1)
    session.receive(CLIENT, 'live-ready', identifier(1), {})
    update(1, [PUBLICATION], 2)
    update(1, [PUBLICATION], 1, OTHER)
    update(1, [PUBLICATION, PUBLICATION])
    update(0)
    update(1.5)
    expect(apply).not.toHaveBeenCalled()
    update(99, [SECOND])
    expect(apply).toHaveReturnedWith(false)
    update(2)
    update(2, [])
    update(1, [])
    expect(apply).toHaveBeenCalledTimes(2)
    expect(apply).toHaveBeenLastCalledWith(CLIENT, [PUBLICATION])
    vi.advanceTimersByTime(8000)
    update(3)
    vi.advanceTimersByTime(11999)
    expect(apply).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(1)
    expect(apply).toHaveBeenLastCalledWith(CLIENT, [])
    update(3)
    expect(apply).toHaveBeenCalledTimes(4)
    update(4)
    update(5, [])
    expect(vi.getTimerCount()).toBe(0)
    update(6)
    start(2, 99)
    session.receive(CLIENT, 'live-ready', identifier(2), {})
    update(7)
    update(1, [PUBLICATION], 2)
    expect(apply).toHaveBeenCalledTimes(7)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([true, false])('limits pauses to visible cameras and stops on close (negotiated %s)', async accepted => {
    vi.useFakeTimers()
    const session = new Session()
    const source = (id: string, role: 'camera' | 'screen' = 'camera') => ({
      sender: CLIENT, role, video: { sender: CLIENT, id },
    })
    let late = 0
    const sample = vi.fn(() => ({ decoders: [{ audioFrames: 0, videoFrames: 0, droppedVideo: 0, droppedAudio: late,
      audioDecodeDrops: { order: 0, decoderQueue: 0, late, decoderError: 0, outputFormat: 0, playoutQueue: 0 } }] }))
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, ice, publications: [],
      subscriptions: [PUBLICATION, SECOND], onDatagram() {},
      audioPriority: { remote: [source(PUBLICATION), source(SECOND, 'screen'), source(identifier(88))], sample } })
    const bind = session.sendSignal.mock.calls[0][1]
    expect(bind.payload.videoPause).toBe(1)
    session.receive(OTHER, 'live-bound', bind.requestId, { ...BOUND_POLICY, ...(accepted && { videoPause: 1 }) })
    const link = await pending
    for (let i = 0; i < 2; i++) { late += 10; vi.advanceTimersByTime(1000) }
    const updates = session.sendSignal.mock.calls.filter(([, s]) => s.type === 'live-video-pause')
    if (accepted) expect(updates).toEqual([[OTHER, { type: 'live-video-pause', requestId: bind.requestId,
      transport: TRANSPORT, payload: { sequence: 1, paused: [PUBLICATION] } }]])
    else { expect(updates).toHaveLength(0); expect(sample).not.toHaveBeenCalled() }
    link.close()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('live gallery subscriptions', () => {
  it('bounds the union of initial subscriptions and later pages before creating or replacing a link', async () => {
    const { session, service } = host(new Session(), 32)
    const ids = Array.from({ length: 67 }, (_, i) => identifier(i))
    const options = { runtime, session, operator: OTHER, ice, publications: [], onDatagram() {} }
    await expect(connectRealtimeService({ ...options, subscriptions: ids })).rejects.toThrow(/Invalid selected/)
    const subscriptions = ids.slice(0, 66)
    const pending = connectRealtimeService({ ...options, subscriptions })
    const request = session.sendSignal.mock.calls[0][1]
    session.receive(OTHER, 'live-bound', request.requestId, BOUND_POLICY)
    const link = await pending
    link.close()
    bind(session, CLIENT, 1, [], subscriptions)
    const peer = Peer.instances.at(-1)!
    expect(service.router.snapshot().peers).toBe(1)
    bind(session, CLIENT, 2, [], ids)
    session.receive(CLIENT, 'live-bind', identifier(3), { publications: [], subscriptions, gallery: 1, cameraPool: [ids[66]] })
    expect(peer.closed).toBe(false)
    expect(Peer.instances.at(-1)).toBe(peer)
  })

  it('routes 32 microphones, paged cameras and two presentations with audio on the same links', () => {
    vi.useFakeTimers()
    const session = new Session()
    const clients = Array.from({ length: 32 }, (_, i) => (i + 1).toString(16).padStart(64, '0'))
    const service = new RealtimeServiceHost(runtime, session, new Set(clients), ice, clients.length)
    hosts.push(service)
    const sources = clients.flatMap((sender, i) => {
      const source = (role: 'camera' | 'screen', n: number) => ({ sender, role,
        video: { sender, id: identifier(n) }, audio: { sender, id: identifier(n + 1) } })
      return i < 2 ? [source('camera', 4 * i), source('screen', 4 * i + 2)] : [source('camera', 4 * i)]
    })
    const viewers = clients.map((id, i) => {
      const local = sources.filter(s => s.sender === id), remote = sources.filter(s => s.sender !== id)
      const cameras = remote.filter(s => s.role === 'camera').map(s => s.video.id)
      const fixed = remote.flatMap(s => s.role === 'camera' ? [s.audio.id] : [s.audio.id, s.video.id])
      const page = (n: number) => cameras.slice(n * 9, n * 9 + 9)
      const { subscriptions } = planRealtimeSubscriptions(remote, new Set(page(0)))
      const request = identifier(i + 1)
      session.receive(id, 'live-bind', request, { publications: local.flatMap(s => [s.video.id, s.audio.id]),
        subscriptions, gallery: 1, cameraPool: cameraPool(remote, subscriptions), audioBatch: 1 })
      session.receive(id, 'live-ready', request, {})
      return { id, request, local, fixed, page }
    })
    expect(service.router.snapshot()).toMatchObject({ peers: 32, routes: 68 })
    const tracks = viewers.flatMap(({ local }, i) => local.flatMap(s => (['audio', 'video'] as const).map(kind =>
      ({ kind, owner: Peer.instances[i], sealer: new FrameSealer(s[kind], new Uint8Array(32).fill(17)) }))))
    try {
      for (let n = 0; n < 4; n++) {
        if (n) for (const v of viewers) session.receive(v.id, 'live-gallery', v.request, { sequence: n, visible: v.page(n) })
        for (const { owner, sealer, kind } of tracks) {
          const frame = sealer.seal({ kind, type: 'key', timestampUs: 20_000 * n, durationUs: 20_000, data: Uint8Array.of(n) })
          owner.options.onDatagram(fragmentPacket(frame.packet)[0])
        }
        vi.advanceTimersByTime(20)
        viewers.forEach((v, i) => {
          const send = Peer.instances[i].send
          const received = send.mock.calls.flatMap(([bytes]) => unpackAudioBatch(bytes) ?? [bytes])
          expect(received.map(datagramPublication).sort()).toEqual([...v.fixed, ...v.page(n)].sort())
          send.mockClear()
        })
      }
      expect(service.router.snapshot()).toMatchObject({ receivedDatagrams: 4 * 68, rejected: 0, dropped: 0,
        forwardedDatagrams: 4 * (32 * 31 + 4 * 31) + 32 * 31 })
    } finally { for (const { sealer } of tracks) sealer.close() }
  })

  const third = identifier(30), microphone = identifier(31), screen = identifier(32)
  const video = (id: string) => ({ sender: CLIENT, id })
  const gallery = [PUBLICATION, SECOND, third].map(id => ({ sender: CLIENT, role: 'camera' as const, video: video(id) }))
  const remote = [...gallery, { sender: CLIENT, role: 'screen' as const, video: video(screen), audio: video(microphone) }]
  const initial = [PUBLICATION, SECOND, screen, microphone]
  const packet = (id: string, kind: 'video' | 'audio' = 'video') => fragmentPacket(new FrameSealer(video(id),
    new Uint8Array(32).fill(17)).seal({ kind, type: 'key', timestampUs: 1, durationUs: 20_000, data: Uint8Array.of(1) }).packet)[0]

  it('routes an approved replacement on just one link, even after temporary pauses expire', () => {
    vi.useFakeTimers()
    const { session } = host()
    bind(session, OTHER, 2, [PUBLICATION, third, screen, microphone])
    bind(session, THIRD, 3, [], [PUBLICATION])
    session.receive(CLIENT, 'live-bind', identifier(1), { subscriptions: initial, publications: [], gallery: 1,
      cameraPool: [PUBLICATION, SECOND, third], videoPause: 1 })
    const [owner, other, viewer] = Peer.instances
    const send = (id: string) => owner.options.onDatagram(packet(id, id === microphone ? 'audio' : 'video'))
    const show = (sequence: number, visible: string[], id = 1) =>
      session.receive(CLIENT, 'live-gallery', identifier(id), { sequence, visible })
    const acks = () => session.sendSignal.mock.calls.filter(([, s]) => s.type === 'live-gallery-applied')
    show(1, [third])
    session.receive(CLIENT, 'live-ready', identifier(1), {})
    send(third)
    expect(viewer.send).not.toHaveBeenCalled()
    send(PUBLICATION)
    expect(viewer.send).toHaveBeenCalledTimes(1)
    show(1, [third], 4)
    show(0, [third])
    show(2, [third, third])
    show(2, [third, screen])
    show(2, [microphone])
    show(2, [identifier(404)])
    expect(acks()).toHaveLength(0)
    show(1, [third])
    show(1, [third])
    show(1, [PUBLICATION])
    expect(acks()).toHaveLength(2)
    session.receive(CLIENT, 'live-video-pause', identifier(1), { sequence: 1, paused: [third] })
    send(third)
    expect(viewer.send).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(12_001)
    send(PUBLICATION)
    expect(other.send).toHaveBeenCalledTimes(2)
    expect(viewer.send).toHaveBeenCalledTimes(1)
    send(third)
    expect(viewer.send).toHaveBeenCalledTimes(2)
    show(2, [])
    show(1, [third])
    send(third)
    send(screen)
    send(microphone)
    expect(viewer.send).toHaveBeenCalledTimes(4)
    bind(session, CLIENT, 4, [], [PUBLICATION])
    show(3, [third])
    expect(acks()).toHaveLength(3)
  })

  async function connect(accepted = true, feedback = false) {
    const session = new Session(), onDatagram = vi.fn()
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, ice, publications: [],
      subscriptions: initial, gallery: { remote, hide: vi.fn() }, onDatagram })
    const bind = session.sendSignal.mock.calls[0][1]
    expect(bind.payload).toMatchObject({ subscriptions: initial, gallery: 1, cameraPool: [PUBLICATION, SECOND, third] })
    session.receive(OTHER, 'live-bound', bind.requestId, { ...BOUND_POLICY, ...(accepted && { gallery: 1 }), ...(feedback && { keyframeBatch: 1 }) })
    const link = await pending
    return { link, session, onDatagram, receive: Peer.instances.at(-1)!.options.onDatagram,
      ack: (sequence: number, from = OTHER, requestId = bind.requestId) =>
        session.receive(from, 'live-gallery-applied', requestId, { sequence }) }
  }

  it('drops recovery requests queued just before a page change and preserves screen requests', async () => {
    vi.useFakeTimers()
    const { link, session, ack } = await connect(true, true)
    try {
      session.sendSignal.mockClear()
      link.requestKeyFrame(PUBLICATION)
      link.requestKeyFrame(screen)
      const changed = link.selectCameras([third])
      ack(1)
      expect(await changed).toBe(true)
      await vi.advanceTimersByTimeAsync(25)
      expect(session.sendSignal.mock.calls.map(([, msg]) => msg.type)).toEqual(['live-gallery', 'live-keyframes'])
      expect(session.sendSignal.mock.calls[1][1].payload).toEqual({ publications: [screen, third] })
      link.requestKeyFrame(screen)
      await vi.advanceTimersByTimeAsync(25)
      expect(session.sendSignal).toHaveBeenCalledTimes(2)
    } finally { link.close() }
  })

  it('requires the right confirmation, retries the latest page and ignores late pictures', async () => {
    vi.useFakeTimers()
    const { link, session, ack, receive, onDatagram } = await connect()
    for (const ids of [[screen], [microphone], [identifier(78)], [third, third]]) expect(await link.selectCameras(ids)).toBe(false)
    const obsolete = link.selectCameras([])
    const page = [third]
    const selected = link.selectCameras(page)
    page[0] = PUBLICATION
    expect(await obsolete).toBe(false)
    ack(1)
    ack(2, CLIENT)
    ack(2, OTHER, identifier(77))
    vi.advanceTimersByTime(1000)
    const updates = session.sendSignal.mock.calls.filter(([, s]) => s.type === 'live-gallery')
    expect(updates.map(([, s]) => s.payload)).toEqual([{ sequence: 1, visible: [] },
      { sequence: 2, visible: [third] }, { sequence: 2, visible: [third] }])
    ack(2)
    expect(await selected).toBe(true)
    expect(session.sendSignal.mock.calls.at(-1)![1]).toMatchObject({ type: 'live-keyframe', payload: { publication: third } })
    receive(packet(PUBLICATION))
    receive(packet(third))
    receive(packet(screen))
    receive(packet(microphone, 'audio'))
    expect(onDatagram).toHaveBeenCalledTimes(3)
    const lost = link.selectCameras([])
    vi.advanceTimersByTime(3000)
    expect(await lost).toBe(false)
    const pending = link.selectCameras([PUBLICATION])
    link.close()
    expect(await pending).toBe(false)
    expect(await link.selectCameras([])).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the fixed page on older operators', async () => {
    const { link, onDatagram, receive } = await connect(false)
    expect(await link.selectCameras([third])).toBe(false)
    receive(packet(third))
    receive(packet(PUBLICATION))
    expect(onDatagram).toHaveBeenCalledTimes(1)
    link.close()
  })

  it('rejects inconsistent original subscriptions before contacting an operator', async () => {
    const session = new Session()
    for (const subscriptions of [[PUBLICATION], [...initial, identifier(78)]]) {
      await expect(connectRealtimeService({ runtime, session, operator: OTHER, ice, publications: [], subscriptions,
        gallery: { remote, hide: vi.fn() }, onDatagram() {} })).rejects.toThrow(/Gallery/)
    }
    expect(session.sendSignal).not.toHaveBeenCalled()
  })
})

describe('signed recovery requests during group picture loss', () => {
  it('coalesces bursts only when confirmed, bounds each request and cancels pending work on close', async () => {
    vi.useFakeTimers()
    const session = new Session(), ids = Array.from({ length: 32 }, (_, n) => identifier(n + 1))
    const pending = connectRealtimeService({ runtime, session, operator: OTHER, publications: [],
      subscriptions: ids, ice, onDatagram() {} })
    const bind = session.sendSignal.mock.calls[0][1]
    expect(bind.payload.keyframeBatch).toBe(1)
    session.receive(OTHER, 'live-bound', bind.requestId, { ...BOUND_POLICY, keyframeBatch: 1 })
    const peer = await pending
    session.sendSignal.mockClear()
    for (const id of ids) {
      peer.requestKeyFrame(id)
      peer.requestKeyFrame(id)
    }
    peer.requestKeyFrame(PUBLICATION)
    await vi.advanceTimersByTimeAsync(25)
    const requests = session.sendSignal.mock.calls.map(([, message]) => message)
    expect(requests).toHaveLength(4)
    for (const message of requests) {
      expect(message).toMatchObject({ requestId: bind.requestId, transport: TRANSPORT, type: 'live-keyframes' })
      expect(message.payload.publications).toHaveLength(8)
    }
    expect(requests.flatMap(msg => msg.payload.publications)).toEqual(ids)
    await vi.advanceTimersByTimeAsync(1000)
    peer.requestKeyFrame(ids[0])
    peer.close()
    await vi.advanceTimersByTimeAsync(25)
    expect(session.sendSignal).toHaveBeenCalledTimes(4)
  })

  it('checks the whole signed list and retains subscription, page and generation limits', () => {
    const { session } = host()
    const hidden = identifier(56)
    bind(session, CLIENT, 1, [PUBLICATION, SECOND, hidden])
    const listen = (n: number, keyframeBatch?: number) => {
      session.receive(OTHER, 'live-bind', identifier(n), { publications: [], subscriptions: [PUBLICATION, SECOND],
        gallery: 1, cameraPool: [PUBLICATION, SECOND, hidden], keyframeBatch })
      expect(session.sendSignal.mock.calls.at(-1)![1].payload.keyframeBatch).toBe(keyframeBatch === 1 ? 1 : undefined)
      session.receive(OTHER, 'live-ready', identifier(n), {})
      session.sendSignal.mockClear()
    }
    const ask = (n: number, publications: unknown) => session.receive(OTHER, 'live-keyframes', identifier(n), { publications })
    listen(2, 2)
    ask(2, [PUBLICATION, SECOND])
    expect(session.sendSignal).not.toHaveBeenCalled()
    listen(3, 1)
    ask(2, [PUBLICATION, SECOND])
    for (const list of [null, [PUBLICATION, 'bad'], [PUBLICATION, PUBLICATION],
      [PUBLICATION, ...Array.from({ length: 8 }, (_, n) => identifier(n))]]) ask(3, list)
    expect(session.sendSignal).not.toHaveBeenCalled()
    ask(3, [PUBLICATION, SECOND, hidden, identifier(40)])
    ask(3, [PUBLICATION, SECOND])
    session.receive(OTHER, 'live-keyframe', identifier(3), { publication: SECOND })
    expect(session.sendSignal.mock.calls).toEqual([PUBLICATION, SECOND].map(publication => [CLIENT, {
      type: 'live-keyframe', requestId: identifier(1), transport: TRANSPORT, payload: { publication },
    }]))
  })
})
