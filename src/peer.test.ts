import { describe, it, expect, vi } from 'vitest'
import { HIDE_HOST_CANDIDATES } from './local-address-filter.js'
import { ICE_RESTART_GRACE_MS, Peer, MAX_PENDING_CANDIDATES, tuneShareSender } from './peer.js'
import { SlotPeer } from './slot-peer.js'
import { createFakeFactory, FakeRTCPeerConnection, fakeTrack as fakeMediaTrack } from '../test/fake-rtc.js'
import type { SignalBody } from './signal.js'

/** A track the fixture writes a real `m=audio` line for. The bare `{}` below
 *  is enough for a test about the negotiation state machine; a test about
 *  directions needs the SDP to say which kind it is. */
const fakeAudioTrack = () => fakeMediaTrack('audio')

const LOW = 'a'.repeat(64)
const HIGH = 'b'.repeat(64)

describe.each([Peer, SlotPeer])('%s ICE recovery grace', (PeerType) => {
  it.each([1_500, undefined])('uses the per-connection grace %s when supplied', async (grace) => {
    vi.useFakeTimers()
    const factory = Object.assign(createFakeFactory({ structuredSdp: true }), {
      iceRestartGraceMs: vi.fn(() => grace),
    })
    const peer = new PeerType({
      factory,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: () => {},
      onTrack: () => {},
    })
    try {
      await peer.start([fakeAudioTrack()])
      const pc = factory.instances[0]!
      pc.setConnectionState('connected')
      pc.setConnectionState('disconnected')
      expect(factory.iceRestartGraceMs).toHaveBeenCalledExactlyOnceWith(pc)

      const graceMs = grace ?? ICE_RESTART_GRACE_MS
      await vi.advanceTimersByTimeAsync(graceMs - 1)
      expect(pc.calls.some(call => call.method === 'restartIce')).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(pc.calls.filter(call => call.method === 'restartIce')).toHaveLength(1)
    } finally {
      peer.close()
      vi.useRealTimers()
    }
  })
})

describe.each([Peer, SlotPeer])('%s credential-owner restart', (PeerType) => {
  it('gives a restart its owner proved, on a connection that stayed connected, the usual grace restart afterwards', async () => {
    vi.useFakeTimers()
    let restart: (() => void) | undefined, settled: (() => void) | undefined
    const factory = Object.assign(createFakeFactory({ structuredSdp: true }), {
      iceRestartGraceMs: () => 100,
      onIceRestartReady: (_pc: unknown, go: () => void, done?: () => void) => { restart = go; settled = done },
    })
    const peer = new PeerType({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    try {
      await peer.start([fakeAudioTrack()])
      const pc = factory.instances[0]!
      pc.setConnectionState('connected')
      const restarts = () => pc.calls.filter(call => call.method === 'restartIce').length
      restart!(); expect(restarts()).toBe(1)
      // Without the owner's word, the episode only ends on a fresh `connected`.
      pc.setConnectionState('disconnected'); await vi.advanceTimersByTimeAsync(200)
      expect(restarts()).toBe(1)
      pc.setConnectionState('connected')
      restart!(); settled!()
      pc.setConnectionState('disconnected'); await vi.advanceTimersByTimeAsync(100)
      expect(restarts()).toBe(3)
    } finally {
      peer.close()
      vi.useRealTimers()
    }
  })
})

describe('tuneShareSender', () => {
  const hinted = (width: number, height: number): MediaStreamTrack => Object.assign(fakeMediaTrack('video'), {
    contentHint: 'detail',
    getSettings: () => ({ width, height }),
  }) as MediaStreamTrack
  const recordingSender = () => {
    const parameters = { encodings: [{ maxBitrate: 1_000_000, maxFramerate: 60 }] }
    const calls: unknown[] = []
    return {
      sender: {
        getParameters: () => parameters,
        setParameters: (next: unknown) => { calls.push(next); return Promise.resolve() },
      },
      calls,
    }
  }

  it('budgets a detail-hinted video track by its own resolution and stops downscaling', async () => {
    const { sender, calls } = recordingSender()
    tuneShareSender(hinted(1920, 1080), sender)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls).toEqual([{ encodings: [{ maxBitrate: 4_500_000, maxFramerate: 30, scaleResolutionDownBy: 1 }] }])
  })

  it('gives a 4K share the top budget and a small window the smallest', async () => {
    for (const [width, height, budget] of [[3840, 2160, 8_000_000], [640, 480, 2_500_000]] as const) {
      const { sender, calls } = recordingSender()
      tuneShareSender(hinted(width, height), sender)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect((calls[0] as { encodings: [{ maxBitrate: number }] }).encodings[0]!.maxBitrate).toBe(budget)
    }
  })

  it('leaves a camera track on the encoder defaults', () => {
    const camera = Object.assign(fakeMediaTrack('video'), { getSettings: () => ({ width: 1920, height: 1080 }) }) as MediaStreamTrack
    const { sender, calls } = recordingSender()
    tuneShareSender(camera, sender)
    expect(calls).toEqual([])
  })

  it('skips senders with no setParameters, like a Node engine', () => {
    expect(() => tuneShareSender(hinted(1920, 1080), { track: null })).not.toThrow()
  })

  it('Peer.start applies the tuning where the sender is created', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const { sender, calls } = recordingSender()
    factory.instances[0]!.addTrack = () => sender as never
    await peer.start([hinted(1920, 1080)])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls).toHaveLength(1)
  })
})

function fakeTrack(): MediaStreamTrack {
  return {} as MediaStreamTrack
}

/** Lets the peer's operation queue drain. Every negotiation step is queued,
 *  so anything triggered by a callback lands a few turns later. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

// Runs only while calls hide host candidates (off since 1 November 2026).
describe.skipIf(!HIDE_HOST_CANDIDATES)('Peer: local network addresses', () => {
  const PRIVATE = /192\.168\.|fd7a:/

  it('re-sends localDescription without the addresses gathered since the first copy', async () => {
    const factory = createFakeFactory(), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      await peer.start([fakeAudioTrack()]); await settle()
      const pc = factory.instances[0]!
      const first = signals.find(body => body.type === 'offer')!
      // What a real connection hands back once gathering has begun.
      pc.localDescription = { type: 'offer', sdp: `${first.sdp}\r\nc=IN IP4 192.168.1.20\r\na=rtcp:9 IN IP6 fd7a:115c:a1e0::1\r\na=candidate:1 1 udp 2122260223 192.168.1.20 61144 typ host\r\na=candidate:2 1 udp 1686052607 198.51.100.4 61144 typ srflx raddr 192.168.1.20 rport 61144\r\n` }
      peer.retransmitNow(); await settle()
      const resent = signals.filter(body => body.type === 'offer').at(-1)!
      expect(resent.seq).toBe(first.seq)
      expect(resent.sdp).not.toMatch(PRIVATE)
      expect(resent.sdp).toContain('typ srflx raddr 0.0.0.0 rport 0')
    } finally { peer.close() }
  })

  it('never hands over a private host candidate, and passes loopback, mDNS and end-of-candidates', async () => {
    const factory = createFakeFactory(), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      await peer.start([fakeAudioTrack()]); await settle()
      const pc = factory.instances[0]!
      for (const candidate of [
        'candidate:1 1 udp 2122260223 192.168.1.20 61144 typ host',
        'candidate:2 1 udp 2122260223 fd7a:115c:a1e0::1 61145 typ host',
        'candidate:3 1 udp 2130706431 127.0.0.1 9000 typ host',
        'candidate:4 1 udp 2122260223 3f1c9e2a.local 61146 typ host',
        '',
      ]) pc.emitCandidate({ candidate, sdpMid: '0', sdpMLineIndex: 0 })
      const sent = signals.filter(body => body.type === 'ice').map(body => (JSON.parse(body.candidate!) as RTCIceCandidateInit).candidate)
      expect(sent).toEqual(['candidate:3 1 udp 2130706431 127.0.0.1 9000 typ host', 'candidate:4 1 udp 2122260223 3f1c9e2a.local 61146 typ host', ''])
    } finally { peer.close() }
  })

  it('sends host candidates as gathered only when an infrastructure endpoint asks to', async () => {
    const factory = createFakeFactory(), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, revealLocalAddresses: true, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      await peer.start([fakeAudioTrack()]); await settle()
      factory.instances[0]!.emitCandidate({ candidate: 'candidate:1 1 udp 2122260223 203.0.113.7 61144 typ host', sdpMid: '0', sdpMLineIndex: 0 })
      expect(signals.filter(body => body.type === 'ice')).toHaveLength(1)
    } finally { peer.close() }
  })
})

describe('Peer: candidates written into the first description', () => {
  /** A connection that gathers the way a real one does: `iceGatheringState`
   *  reads `gathering` once a description is set, two candidates arrive a
   *  turn later, and then the end-of-candidates marker unless told not to. */
  function gathering(factory: ReturnType<typeof createFakeFactory>, opts: { finish?: boolean } = {}): FakeRTCPeerConnection {
    const pc = factory.instances.at(-1)!
    Object.assign(pc, { iceGatheringState: 'new' })
    const apply = pc.setLocalDescription.bind(pc)
    let gathered = false
    pc.setLocalDescription = async (description) => {
      await apply(description)
      if (gathered) return
      gathered = true
      Object.assign(pc, { iceGatheringState: 'gathering' })
      setTimeout(() => {
        pc.emitCandidate(); pc.emitCandidate()
        if (opts.finish !== false) {
          Object.assign(pc, { iceGatheringState: 'complete' })
          pc.onicecandidate?.({ candidate: null })
        }
      }, 0)
    }
    return pc
  }
  const lines = (sdp: string | undefined) => (sdp ?? '').split(/\r?\n/).filter(line => line.startsWith('a=candidate:'))

  it('carries the candidates gathered before the offer goes, and trickles only the later ones', async () => {
    const factory = createFakeFactory({ rewriteGatheredSdp: true, structuredSdp: true }), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, candidateGatherMs: 60_000, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      const pc = gathering(factory)
      await peer.start([fakeAudioTrack()])
      // The end-of-candidates marker ends the wait, not the minute-long window.
      await vi.waitFor(() => expect(signals.some(body => body.type === 'offer')).toBe(true), { timeout: 2_000 })
      expect(signals.map(body => body.type)).toEqual(['offer'])
      expect(lines(signals[0]!.sdp)).toHaveLength(2)
      pc.emitCandidate()
      expect(signals.map(body => body.type)).toEqual(['offer', 'ice'])
    } finally { peer.close() }
  })

  it('trickles every held candidate after the offer when the description does not carry them', async () => {
    const factory = createFakeFactory(), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, candidateGatherMs: 60_000, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      gathering(factory)
      await peer.start([fakeAudioTrack()])
      await vi.waitFor(() => expect(signals).toHaveLength(3), { timeout: 2_000 })
      expect(signals.map(body => body.type)).toEqual(['offer', 'ice', 'ice'])
    } finally { peer.close() }
  })

  it('sends after the window when gathering never says it is done', async () => {
    const factory = createFakeFactory({ rewriteGatheredSdp: true, structuredSdp: true }), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, candidateGatherMs: 40, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      gathering(factory, { finish: false })
      await peer.start([fakeAudioTrack()])
      await vi.waitFor(() => expect(signals.some(body => body.type === 'offer')).toBe(true), { timeout: 2_000 })
      expect(signals.map(body => body.type)).toEqual(['offer'])
      expect(lines(signals[0]!.sdp)).toHaveLength(2)
    } finally { peer.close() }
  })

  it('answers with the gathered candidates, and replays that same answer', async () => {
    const factory = createFakeFactory({ rewriteGatheredSdp: true, structuredSdp: true }), signals: SignalBody[] = []
    const offerer = createFakeFactory({ structuredSdp: true })
    const remote = offerer()
    remote.addTrack(fakeAudioTrack())
    const offer = await remote.createOffer()
    const peer = new Peer({ factory, localDevice: HIGH, remoteDevice: LOW, candidateGatherMs: 60_000, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      gathering(factory)
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: offer.sdp, seq: 1 })
      const answers = () => signals.filter(body => body.type === 'answer')
      expect(answers()).toHaveLength(1)
      expect(lines(answers()[0]!.sdp)).toHaveLength(2)
      expect(signals.filter(body => body.type === 'ice')).toHaveLength(0)
      // The far end asks again with the same offer: the answer it gets is
      // the one already sent, candidates and all.
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: offer.sdp, seq: 1 })
      expect(answers()).toHaveLength(2)
      expect(answers()[1]!.sdp).toBe(answers()[0]!.sdp)
    } finally { peer.close() }
  })

  it('replays the confirmed answer with late candidates while a newer offer is pending', async () => {
    const factory = createFakeFactory({ rewriteGatheredSdp: true, structuredSdp: true })
    const signals: SignalBody[] = []
    const remote = createFakeFactory({ structuredSdp: true })()
    remote.addTrack(fakeAudioTrack())
    const offer = { type: 'offer', roomId: '', sdp: (await remote.createOffer()).sdp, seq: 1 } as const
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, candidateGatherMs: 0,
      onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      await peer.handleSignal(offer)
      const pc = factory.instances[0]!
      pc.emitCandidate({ candidate: 'candidate:1 1 udp 1686052607 198.51.100.4 61144 typ srflx raddr 192.168.1.20 rport 61144',
        sdpMid: '0', sdpMLineIndex: 0, usernameFragment: pc.ufrag })
      Object.defineProperty(pc, 'currentLocalDescription', { value: pc.localDescription })
      await peer.start([fakeMediaTrack('video')])
      await settle()
      const outstanding = signals.find(signal => signal.type === 'offer')
      expect(outstanding?.seq).toBeDefined()
      expect(pc.signalingState).toBe('have-local-offer')

      await peer.handleSignal(offer)
      const replayed = signals.filter(signal => signal.type === 'answer').at(-1)
      expect(replayed?.re).toBe(1)
      expect(replayed?.sdp).toContain('typ srflx raddr 0.0.0.0 rport 0')
      expect(replayed?.sdp).not.toContain('192.168.1.20')
      expect(pc.signalingState).toBe('have-local-offer')
      expect(pc.calls.filter(call => call.method === 'createAnswer')).toHaveLength(1)
    } finally {
      peer.close()
      remote.close()
    }
  })

  it('sends at once on a connection that is not gathering', async () => {
    const factory = createFakeFactory(), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, candidateGatherMs: 60_000, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      Object.assign(factory.instances[0]!, { iceGatheringState: 'complete' })
      await peer.start([fakeAudioTrack()]); await settle()
      expect(signals.map(body => body.type)).toEqual(['offer'])
    } finally { peer.close() }
  })

  it('closing during the wait ends it', async () => {
    const factory = createFakeFactory(), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, candidateGatherMs: 60_000, onSignal: body => signals.push(body), onTrack: () => {} })
    gathering(factory, { finish: false })
    await peer.start([fakeAudioTrack()])
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(signals).toHaveLength(0)
    peer.close()
    await vi.waitFor(() => expect(signals.some(body => body.type === 'offer')).toBe(true), { timeout: 2_000 })
  })
})

describe('Peer', () => {
  it('keeps a newer camera offer pending when an older correlated answer arrives', async () => {
    const factory = createFakeFactory(), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH,
      onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      const microphone = fakeAudioTrack()
      await peer.start([microphone]); await settle()
      const first = signals.find(body => body.type === 'offer')!
      expect(first.seq).toBe(1)
      await peer.handleSignal({ type: 'answer', roomId: '', sdp: 'initial-answer', re: first.seq })
      await peer.start([microphone, fakeMediaTrack('video')]); await settle()
      const next = signals.filter(body => body.type === 'offer').at(-1)!
      expect(next.seq).toBe(2)
      const pc = factory.instances[0]!
      const applied = pc.calls.filter(call => call.method === 'setRemoteDescription').length
      await peer.handleSignal({ type: 'answer', roomId: '', sdp: 'initial-answer', re: first.seq })
      expect(pc.signalingState).toBe('have-local-offer')
      expect(pc.calls.filter(call => call.method === 'setRemoteDescription')).toHaveLength(applied)
      peer.retransmitNow(); await settle()
      expect(signals.at(-1)).toMatchObject({ type: 'offer', seq: next.seq, sdp: next.sdp })
      await peer.handleSignal({ type: 'answer', roomId: '', sdp: 'camera-answer', re: next.seq })
      expect(pc.signalingState).toBe('stable')
    } finally { peer.close() }
  })

  it('echoes each incoming offer identifier and invalidates a rolled-back local offer', async () => {
    const factory = createFakeFactory(), signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH,
      onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      const microphone = fakeAudioTrack()
      await peer.start([microphone]); await settle()
      const abandoned = signals.find(body => body.type === 'offer')!
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: 'remote-offer', seq: 77 })
      expect(signals.at(-1)).toMatchObject({ type: 'answer', re: 77 })
      const pc = factory.instances[0]!
      await peer.start([microphone, fakeMediaTrack('video')]); await settle()
      const current = signals.filter(body => body.type === 'offer').at(-1)!
      expect(current.seq).not.toBe(abandoned.seq)
      const applied = pc.calls.filter(call => call.method === 'setRemoteDescription').length
      await peer.handleSignal({ type: 'answer', roomId: '', sdp: 'abandoned-answer', re: abandoned.seq })
      expect(pc.signalingState).toBe('have-local-offer')
      expect(pc.calls.filter(call => call.method === 'setRemoteDescription')).toHaveLength(applied)
      await peer.handleSignal({ type: 'answer', roomId: '', sdp: 'current-answer', re: current.seq })
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: 'remote-offer', seq: 78 })
      expect(signals.at(-1)).toMatchObject({ type: 'answer', re: 78 })
      peer.retransmitNow(); await settle()
      expect(signals.at(-1)).toMatchObject({ type: 'answer', re: 78 })
    } finally { peer.close() }
  })

  it('decides politeness by comparing device pubkeys, and the two sides disagree', () => {
    const factory = createFakeFactory()
    const low = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const high = new Peer({ factory, localDevice: HIGH, remoteDevice: LOW, onSignal: () => {}, onTrack: () => {} })

    expect(low.polite).toBe(true)
    expect(high.polite).toBe(false)
  })

  it('BUG: politeness must still be opposite when a device pubkey reaches Peer in a different case on each side', () => {
    // Two real devices, X and Y. X's own pubkey is always its own canonical
    // lower-case form. Y's pubkey, as it happens to have reached X's side of
    // the connection (say, decoded off a roster entry Y itself published),
    // is the same identifier but in upper case - nothing on the wire
    // enforces a single case. `hexEquals` would treat these as the same
    // device; the politeness tiebreak uses `<`, which does not.
    //
    // If both sides land on the same politeness because of a case
    // difference like this, both offer at once, neither backs off, and the
    // connection wedges permanently - the exact glare deadlock perfect
    // negotiation exists to prevent. So this must always come out opposite,
    // regardless of case.
    const deviceX = 'a'.repeat(64)
    const deviceYLower = 'b'.repeat(64)
    const deviceYAsSeenByX = 'B'.repeat(64) // the same device, differently cased

    const xSide = new Peer({
      factory: createFakeFactory(),
      localDevice: deviceX,
      remoteDevice: deviceYAsSeenByX,
      onSignal: () => {},
      onTrack: () => {},
    })
    const ySide = new Peer({
      factory: createFakeFactory(),
      localDevice: deviceYLower,
      remoteDevice: deviceX,
      onSignal: () => {},
      onTrack: () => {},
    })

    expect(xSide.polite).toBe(!ySide.polite)
  })

  it('start() attaches the track, and the offer that follows is emitted via onSignal', async () => {
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const track = fakeTrack()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })

    // Attaching the track is what makes the connection ask to negotiate, and
    // that request is what produces the offer - one trigger, not two. The
    // offer therefore lands a turn after `start()` resolves.
    await peer.start([track])
    await settle()

    const pc = factory.instances[0]!
    expect(pc.tracks).toEqual([track])
    expect(pc.calls.map((c) => c.method)).toEqual(['addTrack', 'createOffer', 'setLocalDescription'])
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({ type: 'offer', sdp: pc.localDescription?.sdp })
  })

  it('hands the created sender to a media pipeline before the offer can leave', async () => {
    const factory = createFakeFactory()
    const track = fakeTrack()
    const seen: Array<{ track: MediaStreamTrack; sender: unknown }> = []
    const order: string[] = []
    const peer = new Peer({
      factory,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: () => order.push('signal'),
      onTrack: () => {},
      onSender: (added, sender) => { seen.push({ track: added, sender }); order.push('sender') },
    })

    await peer.start([track])
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(seen).toEqual([{ track, sender: factory.instances[0]!.senders[0] }])
    expect(order).toEqual(['sender', 'signal'])
  })

  it('hands the browser receiver through with an incoming track', () => {
    const factory = createFakeFactory()
    const received: Array<{ track: MediaStreamTrack; receiver: unknown }> = []
    new Peer({
      factory,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: () => {},
      onTrack: (track, receiver) => received.push({ track, receiver }),
    })
    const track = fakeTrack()
    const receiver = { transform: undefined }

    factory.instances[0]!.ontrack?.({ track, receiver })

    expect(received).toEqual([{ track, receiver }])
  })

  it('does not offer a track a media-security hook refuses', async () => {
    const factory = createFakeFactory()
    const track = fakeTrack()
    const peer = new Peer({
      factory,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: () => { throw new Error('an unprotected offer escaped') },
      onTrack: () => {},
      onSender: () => false,
    })

    await expect(peer.start([track])).rejects.toThrow('media pipeline refused sender')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(factory.instances[0]!.tracks).toEqual([])
    expect(factory.instances[0]!.calls.map((call) => call.method)).toEqual(['addTrack', 'removeTrack'])
  })

  /**
   * Somebody who joins with their camera and microphone off - which is how
   * most people join most calls - must not send an offer with nothing in it.
   *
   * `createOffer()` on a connection with no transceivers produces an offer
   * with no m-lines: nothing to negotiate, no ICE, and a connection that
   * never comes up. Measured in a browser on 29 August 2026, that is exactly
   * what happened - both sides ended `closed`, the sender's transceivers
   * `stopped`, and the route ladder escalated a connection that was never
   * going to work through assist and forwarder to TURN. The room then stayed
   * broken after the person turned their camera back on, because the peers
   * had already been closed and were never rebuilt.
   *
   * Saying nothing is the right answer: the other side has media, so the
   * other side offers, and this one answers and receives.
   */
  it('does not offer when it has nothing to send', async () => {
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })

    await peer.start([])

    expect(factory.instances[0]!.calls.map((c) => c.method)).toEqual([])
    expect(signals, 'an offer with no m-lines negotiates nothing').toEqual([])
  })

  /**
   * The other half of perfect negotiation.
   *
   * The polite side resolves glare by rolling its own offer back and
   * answering the incoming one. Its tracks are still attached and still
   * unnegotiated, and the design assumes the connection will say so and be
   * re-offered. Nothing was listening, so those tracks were lost for the
   * life of the call - which in a browser looked like a person with a
   * microphone and no camera never seeing anybody else's video.
   */
  it('offers again when the connection says negotiation is needed', async () => {
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })

    await peer.start([fakeTrack()])
    await settle()
    expect(signals).toHaveLength(1)

    // The answer lands, so the connection is idle again - which is the only
    // state a fresh offer belongs in.
    const pc = factory.instances[0]!
    await peer.handleSignal({ type: 'answer', roomId: 'room', sdp: 'answer-sdp' })
    expect(pc.signalingState).toBe('stable')

    pc.onnegotiationneeded?.()
    await settle()

    expect(signals, 'a rolled-back offer is never made again').toHaveLength(2)
    expect(signals[1]).toMatchObject({ type: 'offer' })
  })

  it('does not offer into a negotiation that is already under way', async () => {
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })

    await peer.start([fakeTrack()])
    await settle()
    const pc = factory.instances[0]!
    // Mid-negotiation: the offer is out and its answer has not arrived, so
    // attaching the track has already left the connection busy.
    expect(pc.signalingState).toBe('have-local-offer')
    pc.onnegotiationneeded?.()
    await settle()

    // A real connection re-reports the change on the way back to `stable`,
    // so skipping this one loses nothing.
    expect(signals).toHaveLength(1)
  })

  /**
   * BUG: two people who both turn a camera and a microphone on could
   * neither see nor hear each other, for the whole call.
   *
   * `negotiationneeded` is delivered as a queued task, so it routinely
   * describes a moment that has already passed: the flag goes up while the
   * connection is `stable`, and by delivery our own `addTrack` offer has
   * already moved it to `have-local-offer`. The handler skipped that - but
   * it skipped it from INSIDE the operations queue, which is a different
   * question asked at a different time. By the time the queued check ran,
   * the glare that arrived in between had been resolved: rolled back,
   * answered, back at `stable`. So the check passed and the stale event
   * became a real, extra offer.
   *
   * That offer is not free. It opens a second negotiation on a connection
   * whose ICE and DTLS are already up, and `connectionState` does not report
   * `connected` while one is outstanding - so `Mesh`'s route timer times out
   * a rung that is carrying media, tears the peer down and escalates towards
   * TURN, over and over. The one-sided case hid it completely: with only one
   * side publishing there is no glare, nothing to roll back, and the room
   * worked perfectly.
   */
  it('BUG: a negotiationneeded raised mid-negotiation must not become an offer once the glare is resolved', async () => {
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    // The polite side: the one that rolls its own offer back and answers.
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })

    await peer.start([fakeTrack()])
    await settle()
    const pc = factory.instances[0]!
    expect(pc.signalingState).toBe('have-local-offer')
    expect(signals).toHaveLength(1)

    // The glare: the far end offered at the same instant, so this side is
    // about to roll back and answer instead. Deliberately not awaited yet -
    // it is queued, and what happens next has to land behind it, which is
    // the ordering a relay subscription and an event task produce between
    // them.
    const glare = peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'their-offer' })

    // The stale event: raised while the connection is busy with our own
    // offer, which is exactly when a browser delivers one it queued a moment
    // earlier. By the time anything queued here runs, the glare above will
    // have been resolved and the connection will be back at `stable`.
    pc.onnegotiationneeded?.()

    await glare
    await settle()

    expect(pc.signalingState).toBe('stable')
    expect(
      signals.map((s) => s.type),
      'the stale negotiationneeded re-opened a negotiation on a connection that had just settled',
    ).toEqual(['offer', 'answer'])
  })

  /**
   * Turning a camera off has to actually stop sending it.
   *
   * `start()` only ever added tracks, so a device that stopped its camera
   * left the sender in place and simply went quiet. The far end is not told
   * anything by silence: its track never ends and never mutes, so the last
   * frame it decoded stays on screen. Measured in a browser, somebody who
   * turned their camera off was still sitting on the other person's screen
   * frozen mid-gesture, and turning it back on arrived as a SECOND picture
   * beside the stale one.
   *
   * Removing the sender is what makes "off" mean off. The re-offer that has
   * to follow comes from `onnegotiationneeded`.
   */
  it('stops sending a track that is no longer published', async () => {
    const factory = createFakeFactory()
    const camera = fakeTrack()
    const mic = fakeTrack()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })

    await peer.start([camera, mic])
    const pc = factory.instances[0]!
    expect(pc.tracks).toEqual([camera, mic])

    // The camera goes off: the caller republishes what is left.
    await peer.start([mic])

    expect(pc.tracks, 'the camera is still being sent').toEqual([mic])
    expect(pc.calls.filter((c) => c.method === 'removeTrack')).toHaveLength(1)
  })

  it('re-adds a track that comes back after being turned off', async () => {
    const factory = createFakeFactory()
    const camera = fakeTrack()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })

    await peer.start([camera])
    await peer.start([])
    // A camera turned back on is a brand new track, but the same one coming
    // back must work too - `#addedTracks` has to forget what it removed.
    await peer.start([camera])

    expect(factory.instances[0]!.tracks).toEqual([camera])
  })

  it('re-adds a track that comes back when the browser nulls the sender it removed', async () => {
    // A real `removeTrack` nulls `sender.track` there and then, so reading
    // the track off the sender afterwards forgets `null` and leaves the
    // track itself remembered as still published: it is never added again,
    // and a camera switched off and on is invisible to everybody else for
    // the rest of the call. Measured in Chromium and Firefox, 17 Sept 2026.
    const factory = createFakeFactory({ nullTrackOnRemove: true })
    const camera = fakeTrack()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })

    await peer.start([camera])
    await peer.start([])
    await peer.start([camera])

    expect(factory.instances[0]!.tracks).toEqual([camera])
  })

  it('keeps externally managed forwarder tracks when updating its own published tracks', async () => {
    const factory = createFakeFactory()
    const camera = fakeTrack(), forwarded = fakeTrack()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    await peer.start([camera])
    const pc = factory.instances[0]!
    pc.addTrack(forwarded)
    await peer.start([])
    expect(pc.tracks).toEqual([forwarded])
    peer.close()
  })

  it('answers an incoming offer when there is no outgoing offer pending', async () => {
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })

    await peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-sdp' })

    const pc = factory.instances[0]!
    expect(pc.calls.map((c) => c.method)).toEqual(['setRemoteDescription', 'createAnswer', 'setLocalDescription'])
    expect(pc.calls[0]?.args[0]).toMatchObject({ type: 'offer', sdp: 'remote-offer-sdp' })
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({ type: 'answer', sdp: pc.localDescription?.sdp })
  })

  it('applies an incoming ICE candidate once the remote description is set', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const candidate = { candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 4400 typ host', sdpMid: '0', sdpMLineIndex: 0 }

    await peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-sdp' })
    await peer.handleSignal({ type: 'ice', roomId: 'room', candidate: JSON.stringify(candidate) })

    const pc = factory.instances[0]!
    const applied = pc.calls.find((c) => c.method === 'addIceCandidate')
    expect(applied?.args[0]).toEqual(candidate)
  })

  it('forwards a track the fake connection reports via ontrack', async () => {
    const factory = createFakeFactory()
    const tracks: MediaStreamTrack[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: (t) => tracks.push(t) })
    await peer.start([])

    const pc = factory.instances[0]!
    const remoteTrack = fakeTrack()
    pc.ontrack?.({ track: remoteTrack })

    expect(tracks).toEqual([remoteTrack])
  })

  it('buffers ICE candidates that arrive before the remote description, and applies them afterwards', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const candidate = { candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 4400 typ host', sdpMid: '0', sdpMLineIndex: 0 }

    // Trickle ICE routinely delivers candidates before the description they
    // belong to. They must not be dropped on the floor.
    await peer.handleSignal({ type: 'ice', roomId: 'room', candidate: JSON.stringify(candidate) })

    const pc = factory.instances[0]!
    expect(pc.calls.filter((c) => c.method === 'addIceCandidate')).toHaveLength(0)

    await peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-sdp' })

    const methods = pc.calls.map((c) => c.method)
    expect(methods.indexOf('addIceCandidate')).toBeGreaterThan(methods.indexOf('setRemoteDescription'))
    expect(pc.calls.find((c) => c.method === 'addIceCandidate')?.args[0]).toEqual(candidate)
  })

  it('glare: the polite peer rolls back and answers, the impolite peer ignores the incoming offer', async () => {
    const factoryLow = createFakeFactory()
    const factoryHigh = createFakeFactory()
    const signalsFromLow: SignalBody[] = []
    const signalsFromHigh: SignalBody[] = []

    // LOW < HIGH, so the LOW-local peer is polite and the HIGH-local peer is not.
    const polite = new Peer({
      factory: factoryLow,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: (b) => signalsFromLow.push(b),
      onTrack: () => {},
    })
    const impolite = new Peer({
      factory: factoryHigh,
      localDevice: HIGH,
      remoteDevice: LOW,
      onSignal: (b) => signalsFromHigh.push(b),
      onTrack: () => {},
    })
    expect(polite.polite).toBe(true)
    expect(impolite.polite).toBe(false)

    // Both sides offer simultaneously - the mesh scenario that makes glare
    // possible. Attaching a track is what asks for the offer, so both have
    // to settle before either offer exists to deliver.
    await polite.start([fakeTrack()])
    await impolite.start([fakeTrack()])
    await settle()

    const offerFromImpolite = signalsFromHigh[0]!
    const offerFromPolite = signalsFromLow[0]!

    // Deliver each side's offer to the other, as if they crossed on the wire.
    await polite.handleSignal(offerFromImpolite)
    await impolite.handleSignal(offerFromPolite)

    const politePc = factoryLow.instances[0]!
    const impolitePc = factoryHigh.instances[0]!

    // The polite side gives up its own offer and answers the one it received.
    const rollback = politePc.calls.find((c) => c.method === 'setLocalDescription' && (c.args[0] as { type?: string } | undefined)?.type === 'rollback')
    expect(rollback).toBeDefined()
    expect(politePc.calls.map((c) => c.method)).toContain('createAnswer')
    expect(signalsFromLow.filter((s) => s.type === 'answer')).toHaveLength(1)

    // The impolite side ignores the incoming offer entirely: no rollback, no answer.
    expect(impolitePc.calls.some((c) => c.method === 'setRemoteDescription')).toBe(false)
    expect(impolitePc.calls.some((c) => c.method === 'createAnswer')).toBe(false)
    expect(signalsFromHigh.filter((s) => s.type === 'answer')).toHaveLength(0)
  })

  it('answers a re-sent copy of an answered offer from store while its own offer is out, instead of rolling back', async () => {
    // The far end offers, we answer; then we offer something of our own, and
    // a copy of the far end's first offer (re-sent before our answer reached
    // it) arrives while ours is outstanding. That copy is not glare.
    const factory = createFakeFactory({ structuredSdp: true }), signals: SignalBody[] = []
    const remote = createFakeFactory({ structuredSdp: true })()
    remote.addTrack(fakeAudioTrack())
    const offer = await remote.createOffer()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, candidateGatherMs: 0, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      expect(peer.polite).toBe(true)
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: offer.sdp, seq: 1 })
      const answers = () => signals.filter(body => body.type === 'answer')
      expect(answers()).toHaveLength(1)
      await peer.start([fakeMediaTrack('video')]); await settle()
      const pc = factory.instances[0]!
      expect(pc.signalingState).toBe('have-local-offer')
      const ours = signals.filter(body => body.type === 'offer')
      expect(ours).toHaveLength(1)

      await peer.handleSignal({ type: 'offer', roomId: '', sdp: offer.sdp, seq: 1 })
      expect(pc.calls.some(c => c.method === 'setLocalDescription' && (c.args[0] as { type?: string } | undefined)?.type === 'rollback')).toBe(false)
      expect(answers()).toHaveLength(2)
      expect(answers()[1]!.sdp).toBe(answers()[0]!.sdp)
      expect(pc.signalingState).toBe('have-local-offer')
      // Our own offer is still the one outstanding, so its retry carries it.
      peer.retransmitNow(); await settle()
      expect(signals.filter(body => body.type === 'offer').at(-1)!.seq).toBe(ours[0]!.seq)
    } finally { peer.close() }
  })

  it('still rolls back for a different offer crossing its own', async () => {
    const factory = createFakeFactory({ structuredSdp: true }), signals: SignalBody[] = []
    const remote = createFakeFactory({ structuredSdp: true })()
    remote.addTrack(fakeAudioTrack())
    const first = await remote.createOffer()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, candidateGatherMs: 0, onSignal: body => signals.push(body), onTrack: () => {} })
    try {
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: first.sdp, seq: 1 })
      await remote.setLocalDescription(first)
      remote.addTrack(fakeMediaTrack('video'))
      const second = await remote.createOffer()
      await peer.start([fakeMediaTrack('video')]); await settle()
      const pc = factory.instances[0]!
      expect(pc.signalingState).toBe('have-local-offer')
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: second.sdp, seq: 2 })
      expect(pc.calls.some(c => c.method === 'setLocalDescription' && (c.args[0] as { type?: string } | undefined)?.type === 'rollback')).toBe(true)
    } finally { peer.close() }
  })

  it.each([
    ['direct', HIGH, '', true], ['turn', HIGH, '', true],
    ['direct', LOW, '', false], ['direct', HIGH, 'detail', false],
    ['assist', HIGH, '', false], ['forwarder', HIGH, '', false],
  ] as const)('camera-first opening offer on %s from %s with hint "%s" reserves audio only for a possible crossing', async (tier, localDevice, hint, reserve) => {
    const factory = createFakeFactory({ structuredSdp: true })
    const remoteDevice = localDevice === HIGH ? LOW : HIGH
    const peer = new Peer({ factory, localDevice, remoteDevice, context: { tier, remoteDevice },
      onSignal() {}, onTrack() {} })
    const camera = Object.assign(fakeMediaTrack('video'), { contentHint: hint })
    try {
      await peer.start([camera])
      await settle()
      const pc = factory.instances[0]!
      const audio = pc.getTransceivers().filter(t => t.kind === 'audio')
      expect(audio).toHaveLength(reserve ? 1 : 0)
      if (reserve) {
        expect(audio[0].direction).toBe('recvonly')
        expect(audio[0].sender.track).toBeNull()
      }
      expect(pc.getSenders().map(s => s.track)).toEqual([camera])
    } finally { peer.close() }
  })

  describe('an offer that goes unanswered', () => {
    // The signalling channel is an ephemeral event on a public relay: it
    // reaches whoever is subscribed when it arrives and nobody later. An
    // offer sent a moment before the far end is listening is gone, and only
    // the offerer can tell - by the silence.
    const offers = (signals: SignalBody[]) => signals.filter((s) => s.type === 'offer')
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

    /**
     * BUG: the two-retry budget was the whole of the permanent wedge.
     *
     * Reproduced on a fault-injecting relay, 3 runs out of 3: lose one pair's
     * signalling for twelve seconds while somebody toggles their camera and
     * the offer and both of its re-sends are gone inside the first six. The
     * offerer then sits in `have-local-offer` for the rest of the call - it
     * will not offer again, because `negotiationneeded` needs `stable`, and
     * it ignores every offer the far end makes, because while its own is
     * outstanding each one is a collision. Nobody could see that person
     * again.
     *
     * So it asks for as long as the pair is open. What stops it is the peer
     * being closed, which is the roster's decision and nothing else's.
     */
    it('is re-sent for as long as the pair is open, backing off to a cap and never giving up', async () => {
      vi.useFakeTimers()
      try {
        const factory = createFakeFactory()
        const signals: SignalBody[] = []
        // LOW < HIGH, so this side is polite and the wedge breaker - which is
        // the impolite side's - stays out of a test about the schedule.
        const peer = new Peer({
          factory,
          localDevice: LOW,
          remoteDevice: HIGH,
          onSignal: (b) => signals.push(b),
          onTrack: () => {},
          offerRetry: { intervalMs: 1_000, maxIntervalMs: 8_000, jitter: 0 },
          random: () => 0.5,
        })
        void peer.start([fakeTrack()])
        await vi.advanceTimersByTimeAsync(0)
        expect(offers(signals)).toHaveLength(1)

        // 1s, 2s, 4s, 8s, then 8s for ever. Each step is checked a
        // millisecond early as well, so "at the cap" is not satisfied by a
        // timer that simply fires faster than expected.
        let sent = 1
        for (const step of [1_000, 2_000, 4_000, 8_000, 8_000, 8_000, 8_000]) {
          await vi.advanceTimersByTimeAsync(step - 1)
          expect(offers(signals), `re-sent before ${step}ms had elapsed`).toHaveLength(sent)
          await vi.advanceTimersByTimeAsync(1)
          sent += 1
          expect(offers(signals)).toHaveLength(sent)
        }
        // Well past the old budget of two, and past a minute of silence.
        expect(sent).toBe(8)

        const sdps = new Set(offers(signals).map((s) => s.sdp))
        expect(sdps.size, 'a re-sent offer must be the same offer, not a new negotiation').toBe(1)
        // The same offer, which is to say the one the connection is still
        // holding - not a fresh createOffer.
        expect(factory.instances[0]!.calls.filter((c) => c.method === 'createOffer')).toHaveLength(1)

        // Closed - which is what a device leaving the roster does to its peer
        // - and the asking stops.
        peer.close()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(offers(signals)).toHaveLength(sent)
      } finally {
        vi.useRealTimers()
      }
    })

    it('spreads each backoff step by a fifth either way, so two wedged sides do not retransmit in lockstep', async () => {
      const at = async (random: () => number, expected: number): Promise<void> => {
        vi.useFakeTimers()
        try {
          const signals: SignalBody[] = []
          const peer = new Peer({
            factory: createFakeFactory(),
            localDevice: LOW,
            remoteDevice: HIGH,
            onSignal: (b) => signals.push(b),
            onTrack: () => {},
            offerRetry: { intervalMs: 1_000, maxIntervalMs: 8_000, jitter: 0.2 },
            random,
          })
          void peer.start([fakeTrack()])
          await vi.advanceTimersByTimeAsync(0)
          expect(offers(signals)).toHaveLength(1)

          await vi.advanceTimersByTimeAsync(expected - 1)
          expect(offers(signals), `re-sent before ${expected}ms`).toHaveLength(1)
          await vi.advanceTimersByTimeAsync(1)
          expect(offers(signals), `did not re-send at ${expected}ms`).toHaveLength(2)
          peer.close()
        } finally {
          vi.useRealTimers()
        }
      }

      await at(() => 0, 800) // the bottom of the window
      await at(() => 1, 1_200) // the top of it
      await at(() => 0.5, 1_000) // dead centre is the nominal step
    })

    /**
     * BUG: `signalling: exactly one answer lost after a camera toggle`, and
     * the three-in-a-row case behind it.
     *
     * An answer crosses the same lossy relay an offer does, and nothing on
     * the answering side is waiting for anything afterwards - so that side
     * never notices. The offerer notices, and the only thing it can do about
     * it is ask again. Asking again used to reach a connection that was
     * already `stable`, which tried to renegotiate with an offer it had
     * already applied and threw into the mesh's empty `catch`.
     */
    it('BUG: an answer lost three times over is recovered by the far end asking again', async () => {
      const answererFactory = createFakeFactory()
      const fromOfferer: SignalBody[] = []
      const fromAnswerer: SignalBody[] = []
      // HIGH > LOW, so the offerer is the impolite side - the one that can
      // never be repaired by the far end offering instead.
      const offerer = new Peer({
        factory: createFakeFactory(),
        localDevice: HIGH,
        remoteDevice: LOW,
        onSignal: (b) => fromOfferer.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 5 },
      })
      const answerer = new Peer({
        factory: answererFactory,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: (b) => fromAnswerer.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 5 },
      })

      await offerer.start([fakeTrack()])
      await settle()
      const offer = offers(fromOfferer)[0]!

      // The first offer is answered, and the answer is lost. Then the
      // offerer's retransmission arrives, twice more, and each one is lost
      // on the way back too.
      const answersAfter = (n: number) => fromAnswerer.filter((s) => s.type === 'answer').slice(n)
      for (let attempt = 0; attempt < 4; attempt++) {
        await answerer.handleSignal(offer)
        await settle()
        expect(answersAfter(attempt), `the ${attempt + 1}th ask went unanswered`).toHaveLength(1)
      }

      // Every ask after the first was answered from what was sent last time.
      // Re-applying an offer the connection is already negotiated with is a
      // second negotiation nobody asked for.
      expect(answererFactory.instances[0]!.calls.filter((c) => c.method === 'createAnswer')).toHaveLength(1)
      const answers = fromAnswerer.filter((s) => s.type === 'answer')
      expect(new Set(answers.map((s) => s.sdp)).size, 'a re-sent answer must be the same answer').toBe(1)

      // The fourth one gets through, and the pair is whole.
      await offerer.handleSignal(answers[3]!)
      await settle()
      expect(answererFactory.instances[0]!.signalingState).toBe('stable')

      const sentSoFar = offers(fromOfferer).length
      await wait(40)
      expect(offers(fromOfferer), 'an answered offer was still being asked about').toHaveLength(sentSoFar)
      offerer.close()
      answerer.close()
    })

    /**
     * BUG: the impolite side's permanent wedge.
     *
     * Its own offer is gone, so nothing will answer it; and while it is
     * outstanding every offer the far end makes is a collision it ignores.
     * The far end cannot repair this and neither can the route ladder, which
     * stops watching a pair once it has connected. Only this side can, by
     * giving its own proposal up.
     */
    it('BUG: an impolite side alone in have-local-offer rolls its offer back so the far end can be heard', async () => {
      vi.useFakeTimers()
      try {
        const factory = createFakeFactory()
        const signals: SignalBody[] = []
        const peer = new Peer({
          factory,
          localDevice: HIGH,
          remoteDevice: LOW,
          onSignal: (b) => signals.push(b),
          onTrack: () => {},
          offerRetry: { intervalMs: 1_000, maxIntervalMs: 8_000, jitter: 0, wedgeMs: 10_000 },
          random: () => 0.5,
        })
        void peer.start([fakeTrack()])
        await vi.advanceTimersByTimeAsync(0)
        const pc = factory.instances[0]!
        expect(pc.signalingState).toBe('have-local-offer')

        // Nine seconds of silence is still a slow relay, not a wedge.
        await vi.advanceTimersByTimeAsync(9_000)
        expect(pc.signalingState).toBe('have-local-offer')

        await vi.advanceTimersByTimeAsync(1_000)
        const rolledBack = pc.calls.some(
          (c) => c.method === 'setLocalDescription' && (c.args[0] as { type?: string })?.type === 'rollback',
        )
        expect(rolledBack, 'the impolite side never gave its offer up').toBe(true)
        expect(pc.signalingState).toBe('stable')
        // Rolled back, not torn down: an old far end handed a fresh
        // connection's m-lines for a session it already has rejects them.
        expect(pc.closed).toBe(false)

        // And now the far end's offer lands instead of being ignored.
        await peer.handleSignal({ type: 'offer', roomId: '', sdp: 'their-offer' })
        await vi.advanceTimersByTimeAsync(0)
        expect(signals.filter((s) => s.type === 'answer'), 'the offer was still treated as a collision').toHaveLength(1)
        peer.close()
      } finally {
        vi.useRealTimers()
      }
    })

    it('offers again from stable when the far end stays silent after the rollback', async () => {
      vi.useFakeTimers()
      try {
        const factory = createFakeFactory()
        const signals: SignalBody[] = []
        const peer = new Peer({
          factory,
          localDevice: HIGH,
          remoteDevice: LOW,
          onSignal: (b) => signals.push(b),
          onTrack: () => {},
          offerRetry: { intervalMs: 1_000, maxIntervalMs: 8_000, jitter: 0, wedgeMs: 10_000 },
          random: () => 0.5,
        })
        void peer.start([fakeTrack()])
        await vi.advanceTimersByTimeAsync(0)
        const sentBeforeRollback = offers(signals).length

        await vi.advanceTimersByTimeAsync(10_000)
        expect(factory.instances[0]!.signalingState).toBe('stable')

        // One backoff step for the far end to speak first, and then this side
        // proposes again - from `stable`, where a fresh offer is a proposal
        // rather than a duplicate of one already outstanding.
        await vi.advanceTimersByTimeAsync(1_000)
        expect(offers(signals).length).toBeGreaterThan(sentBeforeRollback)
        expect(factory.instances[0]!.signalingState).toBe('have-local-offer')
        expect(factory.instances[0]!.calls.filter((c) => c.method === 'createOffer').length).toBe(2)
        peer.close()
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([LOW, HIGH])('accepts a delayed answer without republishing a withdrawn camera (%s)', async localDevice => {
      const factory = createFakeFactory({ structuredSdp: true })
      const sent: SignalBody[] = [], replies: SignalBody[] = []
      const remoteDevice = localDevice === HIGH ? LOW : HIGH
      const peer = new Peer({ factory, localDevice, remoteDevice, onSignal: b => sent.push(b), onTrack() {} })
      const other = new Peer({ factory: createFakeFactory({ structuredSdp: true }), localDevice: remoteDevice,
        remoteDevice: localDevice, onSignal: b => replies.push(b), onTrack() {} })
      try {
        const mic = fakeAudioTrack(), camera = fakeMediaTrack('video')
        const pc = factory.instances[0]!
        await peer.start([mic])
        await settle()
        await other.handleSignal(offers(sent)[0]!)
        await peer.handleSignal(replies.at(-1)!)
        pc.setConnectionState('connected')

        await peer.start([mic, camera])
        await settle()
        const pending = offers(sent).at(-1)!
        await other.handleSignal(pending)
        const delayed = replies.at(-1)!
        expect(delayed.re).toBe(pending.seq)
        await peer.start([mic])
        const before = offers(sent).length
        peer.healStalledNegotiation()
        await settle()
        expect(offers(sent)).toHaveLength(before + 1)
        expect(offers(sent).at(-1)).toEqual(pending)
        expect(pc.calls.some(c => c.method === 'restartIce')).toBe(false)
        expect(pc.getSenders().some(sender => sender.track === camera)).toBe(false)
        await peer.handleSignal(delayed)
        expect(pc.getSenders().some(sender => sender.track === camera)).toBe(false)
        expect(pc.getSenders().some(sender => sender.track === mic)).toBe(true)
        expect(pc.closed).toBe(false)
      } finally {
        peer.close()
        other.close()
      }
    })

    it('restarts ICE on the connection it has, and never a new one, when the caller says a renegotiation is stuck', async () => {
      const factory = createFakeFactory()
      const peer = new Peer({
        factory,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: () => {},
        onTrack: () => {},
        iceRestart: { graceMs: 5, timeoutMs: 10_000 },
      })
      await peer.start([fakeTrack()])
      await settle()
      const pc = factory.instances[0]!
      pc.connectionState = 'connected'
      pc.onconnectionstatechange?.()

      peer.healStalledNegotiation()
      await settle()

      expect(pc.calls.some((c) => c.method === 'restartIce')).toBe(true)
      expect(pc.closed, 'the connection was replaced instead of restarted').toBe(false)
      expect(factory.instances, 'a second connection was built for a legacy far end').toHaveLength(1)
      peer.close()
    })

    it('re-sends what it is owed an answer for the moment a publish is rejected, without advancing the backoff', async () => {
      vi.useFakeTimers()
      try {
        const factory = createFakeFactory()
        const signals: SignalBody[] = []
        const peer = new Peer({
          factory,
          localDevice: LOW,
          remoteDevice: HIGH,
          onSignal: (b) => signals.push(b),
          onTrack: () => {},
          offerRetry: { intervalMs: 1_000, maxIntervalMs: 8_000, jitter: 0 },
          random: () => 0.5,
        })
        void peer.start([fakeTrack()])
        await vi.advanceTimersByTimeAsync(0)
        expect(offers(signals)).toHaveLength(1)

        peer.retransmitNow()
        await vi.advanceTimersByTimeAsync(0)
        expect(offers(signals), 'the rejected offer was left to wait out a backoff step').toHaveLength(2)

        // The attempt that never left the device does not count against the
        // schedule: the next timed re-send is still a first step away.
        await vi.advanceTimersByTimeAsync(1_000)
        expect(offers(signals)).toHaveLength(3)
        peer.close()
      } finally {
        vi.useRealTimers()
      }
    })

    it('re-sends the last answer when a publish is rejected and there is no offer outstanding', async () => {
      const factory = createFakeFactory()
      const signals: SignalBody[] = []
      const peer = new Peer({
        factory,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: (b) => signals.push(b),
        onTrack: () => {},
      })
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: 'their-offer' })
      await settle()
      const answers = () => signals.filter((s) => s.type === 'answer')
      expect(answers()).toHaveLength(1)

      peer.retransmitNow()
      await settle()
      expect(answers()).toHaveLength(2)
      expect(answers()[1]!.sdp).toBe(answers()[0]!.sdp)
      peer.close()
    })

    it('stops being re-sent once it is answered', async () => {
      const factory = createFakeFactory()
      const signals: SignalBody[] = []
      const peer = new Peer({
        factory,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: (b) => signals.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 10 },
      })
      await peer.start([fakeTrack()])
      await settle()
      await peer.handleSignal({ type: 'answer', roomId: '', sdp: 'their-answer' })

      await wait(40)
      expect(offers(signals)).toHaveLength(1)
      peer.close()
    })

    it('is not re-sent after the polite side has rolled it back', async () => {
      const factory = createFakeFactory()
      const signals: SignalBody[] = []
      // LOW < HIGH: this side is polite.
      const peer = new Peer({
        factory,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: (b) => signals.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 10 },
      })
      await peer.start([fakeTrack()])
      await settle()
      // Glare: the far end's offer wins, ours is rolled back and answered.
      await peer.handleSignal({ type: 'offer', roomId: '', sdp: 'their-offer' })
      expect(signals.filter((s) => s.type === 'answer')).toHaveLength(1)

      await wait(40)
      expect(offers(signals), 'an offer we gave up on came back from a timer').toHaveLength(1)
      peer.close()
    })

    it('is not re-sent after close()', async () => {
      const factory = createFakeFactory()
      const signals: SignalBody[] = []
      const peer = new Peer({
        factory,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: (b) => signals.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 5 },
      })
      await peer.start([fakeTrack()])
      await settle()
      peer.close()

      await wait(30)
      expect(offers(signals)).toHaveLength(1)
    })

    /**
     * BUG: two people in a room, one of whom could see and hear the other,
     * and the other of whom could not.
     *
     * The impolite side's offer was lost on the way - sent a moment before
     * the far end was subscribed. The polite side, with media of its own,
     * offered in turn; the impolite side ignored that, as perfect negotiation
     * says it must while its own offer is outstanding, and then waited for an
     * answer to an offer nobody had. Neither side could move. Re-sending is
     * what breaks it: the polite side hears the offer it should have had,
     * rolls its own back and answers, and the answer carries its media too.
     */
    it('BUG: a lost offer from the impolite side no longer deadlocks the pair', async () => {
      const factoryPolite = createFakeFactory()
      const factoryImpolite = createFakeFactory()
      const fromPolite: SignalBody[] = []
      const fromImpolite: SignalBody[] = []
      const polite = new Peer({
        factory: factoryPolite,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: (b) => fromPolite.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 10 },
      })
      const impolite = new Peer({
        factory: factoryImpolite,
        localDevice: HIGH,
        remoteDevice: LOW,
        onSignal: (b) => fromImpolite.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 10 },
      })

      // The impolite side offers first, and the offer goes nowhere.
      await impolite.start([fakeTrack()])
      await settle()
      expect(offers(fromImpolite)).toHaveLength(1)

      // The polite side, none the wiser, offers - and that one arrives.
      await polite.start([fakeTrack()])
      await settle()
      await impolite.handleSignal(offers(fromPolite)[0]!)
      // Ignored, as it should be: the impolite side's own offer stands.
      expect(factoryImpolite.instances[0]!.calls.some((c) => c.method === 'setRemoteDescription')).toBe(false)

      // Now the wire works again, and the re-sent offer gets through.
      await vi.waitFor(() => expect(offers(fromImpolite).length).toBeGreaterThan(1))
      await polite.handleSignal(offers(fromImpolite)[1]!)

      const politePc = factoryPolite.instances[0]!
      expect(politePc.calls.some((c) => c.method === 'setLocalDescription' && (c.args[0] as { type?: string })?.type === 'rollback')).toBe(true)
      const answer = fromPolite.find((s) => s.type === 'answer')
      expect(answer, 'the polite side never answered the re-sent offer').toBeDefined()

      await impolite.handleSignal(answer!)
      expect(factoryImpolite.instances[0]!.signalingState).toBe('stable')
      expect(politePc.signalingState).toBe('stable')

      // Answered, so the timer has nothing left to do.
      const sentSoFar = offers(fromImpolite).length
      await wait(40)
      expect(offers(fromImpolite)).toHaveLength(sentSoFar)
      polite.close()
      impolite.close()
    })
  })

  it('closes itself when the underlying connection reports it has failed', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    await peer.start([])

    const pc = factory.instances[0]!
    pc.connectionState = 'failed'
    pc.onconnectionstatechange?.()

    expect(pc.closed).toBe(true)
  })

  it('reports every connection state change to its caller, and still closes on a failure', async () => {
    // The mesh has to know when a connection actually came up, not merely
    // that it was asked to. Promotion to a forwarder turns on it: the direct
    // peers a room falls back to must stay open until the forwarder is
    // genuinely connected, and `connected` is the only honest signal for
    // that. `Peer` owns `onconnectionstatechange` on the connection, so a
    // caller cannot simply read it off the connection itself.
    const factory = createFakeFactory()
    const states: RTCPeerConnectionState[] = []
    const peer = new Peer({
      factory,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: () => {},
      onTrack: () => {},
      onConnectionState: (state) => states.push(state),
    })
    await peer.start([])

    const pc = factory.instances[0]!
    pc.connectionState = 'connected'
    pc.onconnectionstatechange?.()
    pc.connectionState = 'failed'
    pc.onconnectionstatechange?.()
    // One restart is tried first - see below - so the failure that closes
    // the peer is the one after it.
    pc.connectionState = 'failed'
    pc.onconnectionstatechange?.()

    expect(states).toEqual(['connected', 'failed'])
    expect(pc.closed).toBe(true)
  })

  describe('riding out a network blip', () => {
    // A phone crossing from Wi-Fi to mobile, a laptop lid, a router hiccup:
    // ICE reports `disconnected`, and a few seconds later `failed`. Jitsi
    // and Signal survive it by restarting ICE on the connection they have.
    // Tearing the peer down and walking the route ladder instead costs the
    // pair a volunteer, then a forwarder, then TURN - for a path that would
    // have come back on its own.
    function connected(opts: { graceMs?: number; timeoutMs?: number } = {}) {
      const factory = createFakeFactory()
      const states: RTCPeerConnectionState[] = []
      const peer = new Peer({
        factory,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: () => {},
        onTrack: () => {},
        onConnectionState: (state) => states.push(state),
        iceRestart: opts,
      })
      const pc = factory.instances[0]!
      pc.connectionState = 'connected'
      pc.onconnectionstatechange?.()
      return { peer, pc, states }
    }
    const restarts = (pc: { calls: { method: string }[] }) => pc.calls.filter((c) => c.method === 'restartIce').length

    it('restarts ICE after a grace period when a connected peer reports disconnected', async () => {
      const { pc, states } = connected({ graceMs: 5, timeoutMs: 1000 })
      pc.connectionState = 'disconnected'
      pc.onconnectionstatechange?.()
      // Not yet: most disconnections heal themselves inside the grace.
      expect(restarts(pc)).toBe(0)
      await vi.waitFor(() => expect(restarts(pc)).toBe(1))
      expect(pc.closed).toBe(false)
      expect(states).toEqual(['connected', 'disconnected'])
    })

    it('does not restart when the disconnection heals inside the grace', async () => {
      const { pc } = connected({ graceMs: 20, timeoutMs: 1000 })
      pc.connectionState = 'disconnected'
      pc.onconnectionstatechange?.()
      pc.connectionState = 'connected'
      pc.onconnectionstatechange?.()
      // Twice the grace, deliberately: the claim is that no restart happens,
      // and only an elapsed window can show that. Waiting for a condition
      // would return at once and prove nothing.
      await new Promise((r) => setTimeout(r, 40))

      expect(restarts(pc)).toBe(0)
    })

    it('gives a connected peer that fails one restart before reporting the failure', () => {
      const { pc, states } = connected({ timeoutMs: 1000 })
      pc.connectionState = 'failed'
      pc.onconnectionstatechange?.()

      expect(restarts(pc)).toBe(1)
      expect(pc.closed).toBe(false)
      // The caller has not been told it failed, because it has not - yet.
      expect(states).toEqual(['connected'])
    })

    it('reports the failure and closes when the restart does not bring it back', async () => {
      const { pc, states } = connected({ timeoutMs: 5 })
      pc.connectionState = 'failed'
      pc.onconnectionstatechange?.()
      await vi.waitFor(() => expect(states).toEqual(['connected', 'failed']))
      expect(pc.closed).toBe(true)
      expect(restarts(pc)).toBe(1)
    })

    it('restarts once per episode: a second failure after a restart is final', () => {
      const { pc, states } = connected({ timeoutMs: 1000 })
      pc.connectionState = 'failed'
      pc.onconnectionstatechange?.()
      pc.connectionState = 'failed'
      pc.onconnectionstatechange?.()

      expect(restarts(pc)).toBe(1)
      expect(states).toEqual(['connected', 'failed'])
      expect(pc.closed).toBe(true)
    })

    it('is allowed another restart once the connection has come back', () => {
      const { pc } = connected({ timeoutMs: 1000 })
      pc.connectionState = 'failed'
      pc.onconnectionstatechange?.()
      pc.connectionState = 'connected'
      pc.onconnectionstatechange?.()
      pc.connectionState = 'failed'
      pc.onconnectionstatechange?.()

      expect(restarts(pc)).toBe(2)
      expect(pc.closed).toBe(false)
    })

    it('never restarts a connection that has not come up: the route ladder owns that', () => {
      const factory = createFakeFactory()
      const states: RTCPeerConnectionState[] = []
      new Peer({
        factory,
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: () => {},
        onTrack: () => {},
        onConnectionState: (state) => states.push(state),
        iceRestart: { timeoutMs: 1000 },
      })
      const pc = factory.instances[0]!
      pc.connectionState = 'failed'
      pc.onconnectionstatechange?.()

      expect(restarts(pc)).toBe(0)
      expect(states).toEqual(['failed'])
      expect(pc.closed).toBe(true)
    })

    it('fails as it always did on a connection that cannot restart', () => {
      const { pc, states } = connected({ timeoutMs: 1000 })
      // Shadow the prototype's method: a double without one.
      ;(pc as { restartIce?: () => void }).restartIce = undefined
      pc.connectionState = 'failed'
      pc.onconnectionstatechange?.()

      expect(states).toEqual(['connected', 'failed'])
      expect(pc.closed).toBe(true)
    })
  })

  it('BUG (I3): a buffered candidate that the connection rejects must not prevent the answer', async () => {
    // The routine trickle-ICE case the buffer exists for: a candidate turns up
    // before the description it belongs to, is held, and is stale or malformed
    // by the time it is drained. Rethrowing there abandons the offer handler
    // after setRemoteDescription - no answer is ever created, the mesh swallows
    // the rejection at its subscription boundary, and the connection wedges
    // silently. One bad candidate must cost one candidate, not the call.
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })
    const candidate = { candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 4400 typ host', sdpMid: '0', sdpMLineIndex: 0 }

    await peer.handleSignal({ type: 'ice', roomId: 'room', candidate: JSON.stringify(candidate) })
    factory.instances[0]!.rejectIceCandidates = true

    await peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-sdp' })

    const pc = factory.instances[0]!
    expect(pc.calls.map((c) => c.method)).toContain('addIceCandidate')
    expect(pc.calls.map((c) => c.method)).toContain('createAnswer')
    expect(signals.filter((s) => s.type === 'answer')).toHaveLength(1)
  })

  it('BUG (I6): two offers arriving in one tick must be handled one at a time, not interleaved', async () => {
    // Without an operations queue each inbound signal starts its own async
    // chain, and every one of them reads #makingOffer, #ignoreOffer and
    // #hasRemoteDescription across await points. Two offers landing together
    // therefore both see a stable connection, both apply a remote description,
    // and the answer emitted for the first one is generated against the
    // second one's description.
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })

    const pc = factory.instances[0]!
    const release = pc.block()
    const first = peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'offer-A' })
    const second = peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'offer-B' })
    release()
    await Promise.all([first, second])

    // Each offer is applied and answered before the next one is touched.
    const methods = pc.calls.map((c) => c.method)
    for (let i = 0; i < methods.length - 1; i++) {
      if (methods[i] === 'setRemoteDescription') {
        expect(methods[i + 1]).not.toBe('setRemoteDescription')
      }
    }
    expect(methods.filter((m) => m === 'setRemoteDescription')).toHaveLength(2)
  })

  it('BUG (I6): an offer arriving while start() is mid-flight must not be judged against a half-built state', async () => {
    // start() sets #makingOffer before its first await and clears it in a
    // finally; an offer that arrives inside that window decides collision,
    // politeness and rollback from a state the other chain is still writing.
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })

    const offering = peer.start([fakeTrack()])
    const incoming = peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-sdp' })
    await Promise.all([offering, incoming])
    await settle()

    const pc = factory.instances[0]!
    // Attaching a track is not a negotiation step - what is under test here
    // is the order of the negotiation itself.
    const methods = pc.calls.map((c) => c.method).filter((m) => m !== 'addTrack')

    // Each negotiation runs to completion before the next one starts: an
    // answer is never generated against a description that arrived after the
    // offer it answers. Which one goes first is not the point and is not
    // asserted - attaching a track asks the connection to negotiate rather
    // than offering on the spot, so the arrival is simply dealt with first
    // and this side's own change is offered after it.
    for (let i = 0; i < methods.length - 1; i++) {
      if (methods[i] === 'setRemoteDescription') {
        expect(methods[i + 1], 'two descriptions applied back to back').not.toBe('setRemoteDescription')
      }
    }
    expect(methods, 'the arrival was never answered').toContain('createAnswer')
    expect(methods, "this side's own change was never offered").toContain('createOffer')
    expect(signals.map((sig) => sig.type)).toEqual(['answer', 'offer'])
  })

  it('BUG (I7): a rollback clears the remote description, so later candidates are buffered again', async () => {
    // #hasRemoteDescription is a one-way latch. Once the polite side rolls
    // its own offer back it is renegotiating, and candidates arriving for the
    // description that has not landed yet belong to that new description -
    // they must be held, not applied against the previous one.
    const factory = createFakeFactory()
    const signals: SignalBody[] = []
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: (b) => signals.push(b), onTrack: () => {} })
    const candidate = { candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 4400 typ host', sdpMid: '0', sdpMLineIndex: 0 }

    // A first negotiation completes, so a remote description is in place.
    await peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-1' })

    // Now both sides re-offer at once. The polite side rolls back - and the
    // incoming description then fails to apply, which leaves the connection
    // renegotiating with no current remote description at all.
    await peer.start([fakeTrack()])
    factory.instances[0]!.failNextSetRemoteDescription = true
    await peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-2' }).catch(() => {})

    const pc = factory.instances[0]!
    const before = pc.calls.filter((c) => c.method === 'addIceCandidate').length
    await peer.handleSignal({ type: 'ice', roomId: 'room', candidate: JSON.stringify(candidate) })
    expect(pc.calls.filter((c) => c.method === 'addIceCandidate')).toHaveLength(before)

    // Held, not dropped: the next description that does apply drains it.
    await peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-3' })
    expect(pc.calls.filter((c) => c.method === 'addIceCandidate').length).toBe(before + 1)
  })

  it('BUG (I5): the pending-candidate buffer is bounded', async () => {
    // A peer that never sends a description can otherwise trickle candidates
    // into an unbounded array for as long as the room is open.
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const candidate = (n: number) => JSON.stringify({ candidate: `candidate:${n}`, sdpMid: '0', sdpMLineIndex: 0 })

    for (let i = 0; i < MAX_PENDING_CANDIDATES + 20; i++) {
      await peer.handleSignal({ type: 'ice', roomId: 'room', candidate: candidate(i) })
    }
    await peer.handleSignal({ type: 'offer', roomId: 'room', sdp: 'remote-offer-sdp' })

    const pc = factory.instances[0]!
    const applied = pc.calls.filter((c) => c.method === 'addIceCandidate')
    expect(applied).toHaveLength(MAX_PENDING_CANDIDATES)
    // The oldest are the ones dropped: the newest candidates are the ones
    // most likely still to work.
    expect((applied[0]!.args[0] as { candidate: string }).candidate).toBe('candidate:20')
  })

  /**
   * BUG: one-way audio with nothing injected - the four-person baseline of
   * `test/call-stability.spec.ts`, which failed four times out of eleven
   * joins on 18 September 2026 and once in CI (run 35320249730).
   *
   * The whole failure, in one connection: the answerer's microphone is a
   * pipeline that takes a moment to start, so an offer that arrives first is
   * answered `a=recvonly` for audio - honestly, there is nothing to send yet.
   * The offerer settles at `sendonly` and stops asking. The microphone then
   * arrives, the answerer raises its own offer, and the offerer's ordinary
   * retry lands in the middle of it: a collision, rolled back by the polite
   * answerer, which answers the SAME offer a second time and now says
   * `a=sendrecv`. That answer reached a connection that was already
   * `stable`, where it was dropped as a duplicate - and from then on one end
   * sent audio and the other's transceiver said it was not receiving any, for
   * the rest of the call, with nothing left to renegotiate it.
   */
  it('a re-sent offer crossing the answerer\'s own offer is answered from store, and the answerer\'s offer carries its microphone across', async () => {
    const structured = { structuredSdp: true }
    const fromOfferer: SignalBody[] = []
    const fromAnswerer: SignalBody[] = []
    // HIGH offers, LOW answers: the answerer is the polite side. It used to
    // roll its own offer back and answer the copy again, differently, which
    // left the pair repairing; between a browser and the Android client that
    // ended with no video either way.
    const offererFactory = createFakeFactory(structured)
    const answererFactory = createFakeFactory(structured)
    const offerer = new Peer({
      factory: offererFactory,
      localDevice: HIGH,
      remoteDevice: LOW,
      onSignal: (b) => fromOfferer.push(b),
      onTrack: () => {},
      // Long enough that the retry never fires by itself: this test re-sends
      // the offer where the reproduction's timer did.
      offerRetry: { intervalMs: 60_000 },
    })
    const answerer = new Peer({
      factory: answererFactory,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: (b) => fromAnswerer.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000 },
    })

    await offerer.start([fakeAudioTrack()])
    await settle()
    const offer = fromOfferer.filter((s) => s.type === 'offer')[0]!

    // Answered before the answerer's own microphone exists.
    await answerer.handleSignal(offer)
    await settle()
    await offerer.handleSignal(fromAnswerer.filter((s) => s.type === 'answer')[0]!)
    await settle()

    const offererPc = offererFactory.instances[0]!
    const audio = offererPc.getTransceivers().find((t) => t.kind === 'audio')!
    expect(audio.currentDirection, 'the answer said recvonly, so this side only sends').toBe('sendonly')

    // The microphone arrives. The answerer offers, and the offerer's retry
    // of its first offer crosses it.
    await answerer.start([fakeAudioTrack()])
    await settle()
    const answererPc = answererFactory.instances[0]!
    expect(answererPc.signalingState).toBe('have-local-offer')
    await answerer.handleSignal(offer)
    await settle()
    const answers = fromAnswerer.filter((s) => s.type === 'answer')
    expect(answers, 'the copy is answered').toHaveLength(2)
    expect(answers[1]!.sdp, 'with the answer already sent').toBe(answers[0]!.sdp)
    expect(answererPc.calls.some((c) => c.method === 'setLocalDescription' && (c.args[0] as { type?: string } | undefined)?.type === 'rollback'),
      'the answerer keeps its own offer').toBe(false)
    expect(answererPc.signalingState).toBe('have-local-offer')

    // The repeat reaches a connection that already holds that answer.
    await offerer.handleSignal(answers[1]!)
    await settle()

    // The answerer's own offer carries the microphone across.
    for (const body of fromAnswerer.filter((s) => s.type === 'offer')) {
      await offerer.handleSignal(body)
      await settle()
    }
    for (const body of fromOfferer.filter((s) => s.type === 'answer')) {
      await answerer.handleSignal(body)
      await settle()
    }

    expect(audio.currentDirection, 'the two ends never agreed that audio flows both ways').toBe('sendrecv')
    expect(offererPc.signalingState).toBe('stable')
    expect(answererFactory.instances[0]!.signalingState).toBe('stable')
    offerer.close()
    answerer.close()
  })

  it('does not offer again for a repeat of the answer it is already negotiated with', async () => {
    const structured = { structuredSdp: true }
    const fromOfferer: SignalBody[] = []
    const fromAnswerer: SignalBody[] = []
    const offererFactory = createFakeFactory(structured)
    const offerer = new Peer({
      factory: offererFactory,
      localDevice: HIGH,
      remoteDevice: LOW,
      onSignal: (b) => fromOfferer.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000 },
    })
    const answerer = new Peer({
      factory: createFakeFactory(structured),
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: (b) => fromAnswerer.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000 },
    })

    await offerer.start([fakeAudioTrack()])
    await settle()
    await answerer.handleSignal(fromOfferer.filter((s) => s.type === 'offer')[0]!)
    await settle()
    const answer = fromAnswerer.filter((s) => s.type === 'answer')[0]!
    await offerer.handleSignal(answer)
    await settle()

    const offersSoFar = fromOfferer.filter((s) => s.type === 'offer').length
    // The same answer again, twice - what the far end's own retransmission
    // of an answer looks like, and what used to be the only case here.
    await offerer.handleSignal(answer)
    await offerer.handleSignal(answer)
    await settle()

    expect(fromOfferer.filter((s) => s.type === 'offer'), 'a duplicate answer renegotiated the pair').toHaveLength(offersSoFar)
  })

  /**
   * BUG: a repair is for a description that disagrees, not for one that was
   * written twice.
   *
   * Three replays that propose exactly what this side is already negotiated
   * with, and each of them used to start a renegotiation because the bytes
   * were compared rather than the proposal.
   *
   *   - a far end that answers a repeated offer from scratch rather than
   *     replaying what it sent. `createAnswer()` bumps the `o=` version on
   *     every call, so its second answer differs in one number and nothing
   *     else. The Android client has no replay shortcut and does exactly
   *     this.
   *   - an offer or answer re-sent from `localDescription`, which by then
   *     carries every candidate gathered since the first copy went out.
   *   - a replay that arrives after the far end has offered something in
   *     between, which used to clear the one slot this side compared
   *     against, so every later answer read as a disagreement.
   *
   * On a room of any size that is a renegotiation per pair per stray copy,
   * for ever.
   */
  describe('a replay that proposes the same session is not a disagreement', () => {
    async function negotiated() {
      const structured = { structuredSdp: true }
      const fromOfferer: SignalBody[] = []
      const fromAnswerer: SignalBody[] = []
      const offererFactory = createFakeFactory(structured)
      const offerer = new Peer({
        factory: offererFactory,
        localDevice: HIGH,
        remoteDevice: LOW,
        onSignal: (b) => fromOfferer.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 60_000 },
      })
      const answerer = new Peer({
        factory: createFakeFactory(structured),
        localDevice: LOW,
        remoteDevice: HIGH,
        onSignal: (b) => fromAnswerer.push(b),
        onTrack: () => {},
        offerRetry: { intervalMs: 60_000 },
      })
      await offerer.start([fakeAudioTrack()])
      await settle()
      await answerer.handleSignal(fromOfferer.filter((s) => s.type === 'offer')[0]!)
      await settle()
      const answer = fromAnswerer.filter((s) => s.type === 'answer')[0]!
      await offerer.handleSignal(answer)
      await settle()
      const offers = () => fromOfferer.filter((s) => s.type === 'offer').length
      return { offerer, answerer, offererFactory, fromOfferer, fromAnswerer, answer, offers, before: offers() }
    }

    it('when it differs only in the o= version a fresh createAnswer would bump', async () => {
      const { offerer, answer, offers, before } = await negotiated()
      const rewritten = answer.sdp!.replace(/^(o=\S+ \S+) (\d+)/m, (_m, head: string, version: string) => `${head} ${Number(version) + 1}`)
      expect(rewritten, 'the fixture wrote no o= line to bump').not.toBe(answer.sdp)

      await offerer.handleSignal({ ...answer, sdp: rewritten })
      await settle()

      expect(offers(), 'the same answer, written again, renegotiated the pair').toBe(before)
      offerer.close()
    })

    it('when it carries the candidates gathered since the first copy', async () => {
      const { offerer, answer, offers, before } = await negotiated()
      const withCandidates = `${answer.sdp!}\na=candidate:1 1 udp 2113937151 192.0.2.1 50000 typ host\na=end-of-candidates\n`

      await offerer.handleSignal({ ...answer, sdp: withCandidates })
      await settle()

      expect(offers(), 'a re-sent description renegotiated the pair over its candidates').toBe(before)
      offerer.close()
    })

    it('when the far end has offered something in between', async () => {
      const { offerer, answerer, fromAnswerer, answer, offers } = await negotiated()
      // The far end adds a track of its own, offers, and is answered.
      await answerer.start([fakeAudioTrack()])
      await settle()
      const theirs = fromAnswerer.filter((s) => s.type === 'offer')[0]!
      await offerer.handleSignal(theirs)
      await settle()
      const before = offers()

      // And only now does a copy of the first answer turn up.
      await offerer.handleSignal(answer)
      await settle()

      expect(offers(), 'an answer we are still negotiated with renegotiated the pair').toBe(before)
      offerer.close()
      answerer.close()
    })

    it('and a far end alternating two stale answers earns one repair each, not one per alternation', async () => {
      const { offerer, answerer, offererFactory, fromOfferer, fromAnswerer, answer, offers, before } = await negotiated()
      const state = () => offererFactory.instances[0]!.signalingState
      const stale = (direction: string) => ({ ...answer, sdp: answer.sdp!.replace(/a=(sendrecv|recvonly|sendonly|inactive)/, `a=${direction}`) })
      // Two descriptions that really do disagree with ours, and with each
      // other. Each earns one repair; the copies after that earn none.
      const copies = [stale('inactive'), stale('sendonly')]
      // A repair leaves this side waiting for an answer, so the far end is
      // given each repair offer and its answer handed back - otherwise the
      // next copy would arrive at a connection that is not `stable` and the
      // rule under test would never be reached again.
      for (let round = 0; round < 5; round++) {
        for (const copy of copies) {
          const offersBefore = offers()
          expect(state(), 'a copy arrived at a connection that was not stable').toBe('stable')
          await offerer.handleSignal(copy)
          await settle()
          if (offers() === offersBefore) continue
          // A repair leaves this side waiting for an answer. The far end is
          // given the offer and its answer handed back, or the next copy
          // would arrive at a connection that is not `stable` and the rule
          // under test would never be reached again.
          const answersBefore = fromAnswerer.filter((s) => s.type === 'answer').length
          await answerer.handleSignal(fromOfferer.filter((s) => s.type === 'offer').slice(-1)[0]!)
          await settle()
          const reply = fromAnswerer.filter((s) => s.type === 'answer')[answersBefore]
          expect(reply, 'the repair offer went unanswered').toBeDefined()
          await offerer.handleSignal(reply!)
          await settle()
        }
      }

      expect(offers() - before, 'a stale copy earned a repair every time it came round again').toBe(copies.length)
      offerer.close()
      answerer.close()
    })
  })

  /**
   * BUG: the same one-way audio, reached the other way round - measured in a
   * four-person join on 18 September 2026, with both ends' descriptions read
   * off the pages.
   *
   * The last joiner offers before its microphone has reached that
   * connection, so the audio m-line is `a=recvonly` and the answerer settles
   * at `sendonly`. The microphone arrives, the answerer offers - and its own
   * offer goes unanswered long enough for the wedge breaker to roll it back.
   * The answer to it turns up afterwards, at a connection that is `stable`
   * again, where it was dropped. The far end applied that answer when it
   * made it, so from then on it sent audio on an m-line this side had
   * settled as one it does not receive on, and nothing renegotiated.
   *
   * The important difference from the case above is that there is no answer
   * of our own to compare the late one against: the last exchange this
   * connection completed is the one where WE answered.
   */
  it('BUG: an answer that arrives after our own offer was rolled back is a disagreement too', async () => {
    const structured = { structuredSdp: true }
    const fromWedged: SignalBody[] = []
    const fromFarEnd: SignalBody[] = []
    // HIGH is the impolite side - the one with a wedge breaker.
    const wedgedFactory = createFakeFactory(structured)
    const wedged = new Peer({
      factory: wedgedFactory,
      localDevice: HIGH,
      remoteDevice: LOW,
      onSignal: (b) => fromWedged.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000 },
    })
    const farEnd = new Peer({
      factory: createFakeFactory(structured),
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: (b) => fromFarEnd.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000 },
    })
    expect(wedged.polite, 'the wedged side must be the impolite one').toBe(false)

    // The far end offers with nothing to send on the audio m-line yet, which
    // is what a microphone pipeline that has not started looks like.
    await farEnd.start([fakeAudioTrack()])
    await settle()
    const first = fromFarEnd.filter((s) => s.type === 'offer')[0]!
    await wedged.handleSignal(first)
    await settle()
    await farEnd.handleSignal(fromWedged.filter((s) => s.type === 'answer')[0]!)
    await settle()

    // This side's microphone arrives, so it offers - and the answer to that
    // offer is held back while the wedge breaker rolls the offer away.
    await wedged.start([fakeAudioTrack()])
    await settle()
    const mine = fromWedged.filter((s) => s.type === 'offer')[0]!
    await farEnd.handleSignal(mine)
    await settle()
    const held = fromFarEnd.filter((s) => s.type === 'answer')[0]!
    wedged.healStalledNegotiation()
    await settle()
    expect(wedgedFactory.instances[0]!.signalingState, 'the wedge breaker never rolled the offer back').toBe('stable')

    // And then it turns up.
    await wedged.handleSignal(held)
    await settle()
    for (const body of fromWedged.filter((s) => s.type === 'offer').slice(1)) {
      await farEnd.handleSignal(body)
      await settle()
    }
    for (const body of fromFarEnd.filter((s) => s.type === 'answer').slice(1)) {
      await wedged.handleSignal(body)
      await settle()
    }

    const audio = wedgedFactory.instances[0]!.getTransceivers().find((t) => t.kind === 'audio')!
    expect(audio.currentDirection, 'the two ends never agreed that audio flows both ways').toBe('sendrecv')
    wedged.close()
    farEnd.close()
  })


  /**
   * BUG: the answering side's half of the repair, on its own.
   *
   * The case above proves the pair converges, but the offering side can
   * carry it alone - replacing the answerer's repair with nothing left every
   * test passing. This one takes the offering side out of the picture: the
   * second answer never reaches it, exactly as a lost signal would, so the
   * only thing that can settle the pair is the answerer noticing it has
   * answered the same offer twice with two different descriptions.
   *
   * That is also the real mixed-version case: a far end built before any of
   * this has no repair of its own, and must still end up with sound.
   */
  it('BUG: the answering side settles the pair when its second answer never gets back', async () => {
    const structured = { structuredSdp: true }
    const fromOfferer: SignalBody[] = []
    const fromAnswerer: SignalBody[] = []
    const offererFactory = createFakeFactory(structured)
    const answererFactory = createFakeFactory(structured)
    // LOW is polite, so it is the side that rolls back and answers again.
    const offerer = new Peer({
      factory: offererFactory,
      localDevice: HIGH,
      remoteDevice: LOW,
      onSignal: (b) => fromOfferer.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000 },
    })
    const answerer = new Peer({
      factory: answererFactory,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: (b) => fromAnswerer.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000 },
    })

    await offerer.start([fakeAudioTrack()])
    await settle()
    const offer = fromOfferer.filter((s) => s.type === 'offer')[0]!

    // Answered before the answerer's microphone exists, so `a=recvonly`.
    await answerer.handleSignal(offer)
    await settle()
    await offerer.handleSignal(fromAnswerer.filter((s) => s.type === 'answer')[0]!)
    await settle()
    const audio = offererFactory.instances[0]!.getTransceivers().find((t) => t.kind === 'audio')!
    expect(audio.currentDirection).toBe('sendonly')

    // The microphone arrives, the answerer offers, and the offerer's retry
    // crosses it - so the same offer is answered a second time, now with
    // something to send.
    await answerer.start([fakeAudioTrack()])
    await settle()
    await answerer.handleSignal(offer)
    await settle()
    const answers = fromAnswerer.filter((s) => s.type === 'answer')
    expect(answers).toHaveLength(2)

    // And that answer is lost on the way. Nothing the offering side does can
    // help: it has heard nothing it did not expect.
    const offersFromAnswerer = fromAnswerer.filter((s) => s.type === 'offer')
    expect(offersFromAnswerer.length, 'the answering side said nothing about answering twice').toBeGreaterThan(0)

    // Its repair offer is delivered, and answered.
    const repair = offersFromAnswerer[offersFromAnswerer.length - 1]!
    const beforeReply = fromOfferer.filter((s) => s.type === 'answer').length
    await offerer.handleSignal(repair)
    await settle()
    const reply = fromOfferer.filter((s) => s.type === 'answer')[beforeReply]
    expect(reply, 'the repair offer went unanswered').toBeDefined()
    await answerer.handleSignal(reply!)
    await settle()

    expect(audio.currentDirection, 'the answering side never settled the pair').toBe('sendrecv')
    expect(answererFactory.instances[0]!.getTransceivers().find((t) => t.kind === 'audio')!.currentDirection).toBe('sendrecv')
    expect(offererFactory.instances[0]!.signalingState).toBe('stable')
    expect(answererFactory.instances[0]!.signalingState).toBe('stable')
    offerer.close()
    answerer.close()
  })


  /**
   * BUG: the offer that comes back after gathering is the same offer.
   *
   * `#sendLocalOfferAgain` re-sends `localDescription`, and by then the
   * connection has rewritten it: the m-line port, the `c=` line and
   * `a=rtcp:` all now name the default candidate, and every candidate
   * gathered since is written in. Compared as text that is not the offer the
   * far end answered - so the answerer stops recognising it exactly during
   * the race the recognition exists for, and answers it afresh instead of
   * replaying what it sent.
   */
  it('BUG: an offer re-sent after gathering is still the offer that was answered', async () => {
    const structured = { structuredSdp: true, rewriteGatheredSdp: true }
    const fromOfferer: SignalBody[] = []
    const fromAnswerer: SignalBody[] = []
    const offererFactory = createFakeFactory(structured)
    const answererFactory = createFakeFactory(structured)
    const offerer = new Peer({
      factory: offererFactory,
      localDevice: HIGH,
      remoteDevice: LOW,
      onSignal: (b) => fromOfferer.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 5 },
    })
    const answerer = new Peer({
      factory: answererFactory,
      localDevice: LOW,
      remoteDevice: HIGH,
      onSignal: (b) => fromAnswerer.push(b),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000 },
    })

    await offerer.start([fakeAudioTrack()])
    await settle()
    const first = fromOfferer.filter((s) => s.type === 'offer')[0]!
    await answerer.handleSignal(first)
    await settle()
    expect(answererFactory.instances[0]!.calls.filter((c) => c.method === 'createAnswer')).toHaveLength(1)

    // Candidates are gathered, so the connection rewrites what it holds, and
    // the retry sends that.
    offererFactory.instances[0]!.emitCandidate()
    offererFactory.instances[0]!.emitCandidate()
    await new Promise((resolve) => setTimeout(resolve, 40))
    const retry = fromOfferer.filter((s) => s.type === 'offer').slice(-1)[0]!
    expect(retry.sdp, 'the fixture did not rewrite the description it hands back').not.toBe(first.sdp)

    await answerer.handleSignal(retry)
    await settle()

    // Answered from what was sent last time: no second negotiation, and the
    // answer the far end already has is the answer it is sent again.
    expect(
      answererFactory.instances[0]!.calls.filter((c) => c.method === 'createAnswer'),
      'the retried offer was treated as a new one',
    ).toHaveLength(1)
    const answers = fromAnswerer.filter((s) => s.type === 'answer')
    expect(answers).toHaveLength(2)
    expect(answers[1]!.sdp).toBe(answers[0]!.sdp)
    offerer.close()
    answerer.close()
  })

  it('close() is idempotent', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    await peer.start([])

    peer.close()
    peer.close()

    const pc = factory.instances[0]!
    expect(pc.calls.filter((c) => c.method === 'close')).toHaveLength(1)
  })
})

/**
 * A far end that rebuilt its connection and offers from the new one.
 *
 * Seen on a real call on 27 September 2026: after connections failed and
 * were rebuilt, a phone offered from a fresh connection, and a browser
 * applied that offer to its OLD connection, whose senders believed their
 * tracks were already negotiated. Its answer marked every section not
 * sending and nothing offered them again, so that person was never heard
 * while they still heard everybody. Where the new session's m-lines do not
 * line up with the old, libwebrtc refuses the offer outright instead, and
 * every retransmission the same way. The roster says nothing either way: a
 * phone publishes no page session.
 */
describe('Peer and a far end that starts a new session', () => {
  interface Restart {
    offer: SignalBody
    candidates: SignalBody[]
    retired?: string
  }

  /** The far end's connection, offering whatever tracks it is given in the
   *  order it is given them. */
  async function farOffer(pc: FakeRTCPeerConnection, kinds: ('audio' | 'video')[]): Promise<string> {
    for (const kind of kinds) pc.addTrack(fakeMediaTrack(kind))
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    return offer.sdp!
  }

  function build(opts: { polite?: boolean; handOn?: boolean; retired?: Set<string> } = {}) {
    const factory = createFakeFactory({ structuredSdp: true })
    const sent: SignalBody[] = []
    const restarts: Restart[] = []
    const polite = opts.polite ?? true
    const peer = new Peer({
      factory,
      localDevice: polite ? LOW : HIGH,
      remoteDevice: polite ? HIGH : LOW,
      onSignal: (body) => sent.push(body),
      onTrack: () => {},
      offerRetry: { intervalMs: 60_000, wedgeMs: 60_000 },
      onRemoteRestart:
        opts.handOn === false ? undefined : (offer, candidates, retired) => restarts.push({ offer, candidates, retired }),
      retiredRemoteSessions: opts.retired,
    })
    return { factory, peer, sent, restarts, pc: () => factory.instances[0]! }
  }

  it.each([true, false])('answers crossed first audio offers on a fresh relay only when requested (%s)', async freshRelayAnswer => {
    const factory = Object.assign(createFakeFactory({ structuredSdp: true }), { freshRelayAnswer })
    const onRemoteRestart = vi.fn(), onRebuild = vi.fn(), onIceRestartReady = vi.fn()
    const peer = new Peer({
      factory: Object.assign(factory, { onIceRestartReady }), localDevice: LOW, remoteDevice: HIGH,
      onSignal: () => {}, onTrack: () => {}, onRemoteRestart, onRebuild,
    })
    try {
      await peer.start([fakeAudioTrack()])
      await settle()
      const pc = factory.instances[0]!
      expect(pc.signalingState).toBe('have-local-offer')
      expect(onIceRestartReady).toHaveBeenCalledWith(pc, expect.any(Function), expect.any(Function), onRebuild)
      const sdp = await farOffer(new FakeRTCPeerConnection({ structuredSdp: true }), ['audio'])
      const offer = { type: 'offer' as const, roomId: '', sdp, seq: 1 }
      await peer.handleSignal(offer)
      if (freshRelayAnswer) {
        expect(onRemoteRestart).toHaveBeenCalledWith(offer, [], undefined, true)
        expect(pc.calls.some(c => c.method === 'createAnswer')).toBe(false)
      } else {
        expect(onRemoteRestart).not.toHaveBeenCalled()
        expect(pc.calls.some(c => c.method === 'createAnswer')).toBe(true)
      }
    } finally { peer.close() }
  })

  /** Negotiate the peer with a first far-end connection carrying audio. */
  async function negotiated(built: ReturnType<typeof build>): Promise<FakeRTCPeerConnection> {
    const far = new FakeRTCPeerConnection({ structuredSdp: true })
    await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: await farOffer(far, ['audio']) })
    await settle()
    const answer = built.sent.filter((s) => s.type === 'answer').at(-1)!
    await far.setRemoteDescription({ type: 'answer', sdp: answer.sdp })
    return far
  }

  it("BUG: without anybody to hand it to, every copy of the new session's offer is refused", async () => {
    const built = build({ handOn: false })
    await negotiated(built)
    const rebuilt = await farOffer(new FakeRTCPeerConnection({ structuredSdp: true }), ['video', 'audio'])

    const failures: unknown[] = []
    for (let copy = 0; copy < 3; copy++) {
      await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: rebuilt }).catch((error) => failures.push(error))
    }

    // One answer, to the first session, and then only refusals.
    expect(built.sent.filter((s) => s.type === 'answer')).toHaveLength(1)
    expect(failures).toHaveLength(3)
    built.peer.close()
  })

  it('hands an offer from a new far-end session on, before touching this connection', async () => {
    const built = build()
    await negotiated(built)
    const pc = built.pc()
    const remoteDescriptionsBefore = pc.calls.filter((c) => c.method === 'setRemoteDescription').length
    const firstSession = /^o=- (\d+)/m.exec(pc.remoteDescription!.sdp!)![1]

    // Same kinds in the same order: the case the old connection would have
    // taken, and answered with every section not sending.
    const rebuilt = await farOffer(new FakeRTCPeerConnection({ structuredSdp: true }), ['audio'])
    await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: rebuilt })
    await settle()

    expect(built.restarts).toHaveLength(1)
    expect(built.restarts[0]!.offer).toMatchObject({ type: 'offer', sdp: rebuilt })
    expect(built.restarts[0]!.retired).toBe(firstSession)
    expect(pc.calls.filter((c) => c.method === 'setRemoteDescription'), 'nothing was tried on the old connection').toHaveLength(
      remoteDescriptionsBefore,
    )
    expect(built.sent.filter((s) => s.type === 'answer'), 'the old connection answered nothing').toHaveLength(1)

    // Once only: every later copy is the replacement's to answer.
    await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: rebuilt })
    await settle()
    expect(built.restarts).toHaveLength(1)
    built.peer.close()
  })

  it("does not ignore a new session's offer as glare on the impolite side", async () => {
    const built = build({ polite: false })
    await negotiated(built)
    const pc = built.pc()
    // An offer of this side's own is out, to a connection the far end has
    // since thrown away.
    await built.peer.start([fakeMediaTrack('video')])
    await settle()
    expect(pc.signalingState).toBe('have-local-offer')

    const rebuilt = await farOffer(new FakeRTCPeerConnection({ structuredSdp: true }), ['audio'])
    await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: rebuilt })
    await settle()

    expect(built.restarts).toHaveLength(1)
    built.peer.close()
  })

  it("falls back on the connection's own refusal when the comparison misses it", async () => {
    const built = build()
    const far = await negotiated(built)
    // A new session id with the same credentials is not enough to be called
    // a new session in advance, so the connection is left to refuse it.
    const other = new FakeRTCPeerConnection({ structuredSdp: true })
    other.ufrag = far.ufrag
    const rebuilt = await farOffer(other, ['video', 'audio'])
    await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: rebuilt })
    await settle()

    expect(built.restarts).toHaveLength(1)
    expect(built.sent.filter((s) => s.type === 'answer')).toHaveLength(1)
    built.peer.close()
  })

  it("takes an ICE restart on the far end's existing connection in its stride", async () => {
    const built = build()
    const far = await negotiated(built)
    far.restartIce()
    const restart = await far.createOffer()
    await far.setLocalDescription(restart)
    await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: restart.sdp })
    await settle()

    expect(built.restarts, 'an ICE restart is not a new session').toHaveLength(0)
    expect(built.sent.filter((s) => s.type === 'answer')).toHaveLength(2)
    built.peer.close()
  })

  it.each([false, true])('handles a renumbered startup offer after a lost answer (connected=%s)', async connected => {
    const built = build()
    try {
      const far = new FakeRTCPeerConnection({ structuredSdp: true })
      await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: await farOffer(far, ['audio']), seq: 10 })
      if (connected) built.pc().setConnectionState('connected')

      // The offerer never received the answer. A rollback discards the
      // pending m-line on its side, so the next ICE offer can renumber it.
      await far.setLocalDescription({ type: 'rollback' })
      far.restartIce()
      const retry = await far.createOffer()
      const sdp = retry.sdp!.replace(/^a=mid:0\r?$/m, 'a=mid:1')
      const offer: SignalBody = { type: 'offer', roomId: '', sdp, seq: 11 }
      if (connected) {
        await expect(built.peer.handleSignal(offer)).rejects.toThrow('m-lines')
        expect(built.restarts).toHaveLength(0)
      } else {
        await built.peer.handleSignal(offer)
        expect(built.restarts).toEqual([{ offer, candidates: [], retired: undefined }])
      }
    } finally {
      built.peer.close()
    }
  })

  it("holds candidates that overtook the new session's offer, and sends them with it", async () => {
    const built = build()
    await negotiated(built)
    const pc = built.pc()
    const next = new FakeRTCPeerConnection({ structuredSdp: true })
    const rebuilt = await farOffer(next, ['audio'])
    const early = { candidate: 'candidate:1 1 udp 2122 192.0.2.4 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: next.ufrag }
    await built.peer.handleSignal({ type: 'ice', roomId: '', candidate: JSON.stringify(early) })
    expect(pc.calls.filter((c) => c.method === 'addIceCandidate'), 'refused against the old session').toHaveLength(0)

    await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: rebuilt })
    await settle()

    expect(built.restarts[0]!.candidates.map((c) => JSON.parse(c.candidate!))).toEqual([early])
    built.peer.close()
  })

  it('drops a late copy of an offer from a session already given up on', async () => {
    const retired = new Set<string>()
    const built = build({ retired })
    const old = new FakeRTCPeerConnection({ structuredSdp: true })
    const stale = await farOffer(old, ['audio'])
    retired.add(old.sessionId)
    await negotiated(built)

    await built.peer.handleSignal({ type: 'offer', roomId: '', sdp: stale })
    await settle()

    expect(built.restarts).toHaveLength(0)
    expect(built.sent.filter((s) => s.type === 'answer')).toHaveLength(1)
    built.peer.close()
  })
})
