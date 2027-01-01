import { describe, it, expect, vi } from 'vitest'
import { nip44 } from 'nostr-tools'
import * as signals from './signal.js'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Mesh } from './mesh.js'
import { Peer } from './peer.js'
import type { SignalBody } from './signal.js'
import type { ForwarderMediaPipeline, MeshSession, RemoteAnnotation } from './mesh.js'
import type { ForwarderRef } from './types.js'
import { wrapSignal, SIGNAL_MAX_AGE_SECONDS } from './signal.js'
import { CONTROL_SIGNAL_RESERVE, MAX_SIGNALS_PER_WINDOW } from './signal-guard.js'
import { createFakeFactory, fakeTrack, type FakeRTCPeerConnection } from '../test/fake-rtc.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import type { ParticipantView } from './session.js'
import type { RelayTransport } from './relay-pool.js'
import type { Event } from 'nostr-tools/pure'

function device(): { sk: Uint8Array; pub: string } {
  const sk = generateSecretKey()
  return { sk, pub: getPublicKey(sk) }
}

function view(participant: string, devices: string[]): ParticipantView {
  return { participant, devices, tracks: [] }
}

/**
 * A fully controllable double for the slice of `RoomSession` Mesh actually
 * touches. The real thing never shrinks its roster (stage 1 has no device
 * departure), so a device-loss test needs a double that can be told to.
 */
class FakeSession implements MeshSession {
  #views: ParticipantView[] = []
  #listeners = new Set<(views: ParticipantView[]) => void>()

  participants(): ParticipantView[] {
    return this.#views
  }

  onChange(cb: (views: ParticipantView[]) => void): () => void {
    this.#listeners.add(cb)
    return () => this.#listeners.delete(cb)
  }

  /** Test-only: set the roster and notify, exactly as a real ingest would. */
  setViews(views: ParticipantView[]): void {
    this.#views = views
    for (const listener of this.#listeners) listener(views)
  }
}

/** Deterministically drain the microtask queue - no real timers, so no
 *  flakiness, unlike a fixed setTimeout wait. */
async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve()
}

/**
 * Two devices whose pubkeys make the local one polite.
 *
 * Politeness is a pubkey comparison, so with random keys whether an inbound
 * offer is applied or deliberately ignored comes out differently run to run.
 * The polite side always gives way and applies the offer it was sent, which is
 * what makes an assertion about an inbound signal mean anything.
 */
function politePair(): { local: { sk: Uint8Array; pub: string }; remote: { sk: Uint8Array; pub: string } } {
  for (;;) {
    const local = device()
    const remote = device()
    if (local.pub < remote.pub) return { local, remote }
  }
}

const ROOM_ID = 'room-1'

/** Let every queued negotiation step run. `Peer` chains its operations, so
 *  what a synchronous `Mesh` call sets in motion lands a few turns later. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('Mesh', () => {
  it('opens media only for call devices while keeping the full room roster', async () => {
    const session = new FakeSession(), factory = createFakeFactory(), local = device()
    const listener = device(), manager = device(), otherCall = device()
    let eligible = new Set<string>()
    const roster = [view(device().pub, [listener.pub, manager.pub]), view(device().pub, [otherCall.pub])]
    session.setViews(roster)
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub,
      deviceSk: local.sk, transport: new SimTransport(new SimRelay()), roomId: ROOM_ID,
      callDevices: () => eligible })
    try {
      expect(factory.instances).toHaveLength(0)
      eligible = new Set([listener.pub]); session.setViews(roster)
      await flush()
      expect([...mesh.routes.keys()]).toEqual([listener.pub])
      expect(factory.instances).toHaveLength(1)
      expect(session.participants()).toEqual(roster)
      const previous = factory.instances[0]!
      eligible = new Set([otherCall.pub]); session.setViews(roster)
      await flush()
      expect(previous.closed).toBe(true)
      expect([...mesh.routes.keys()]).toEqual([otherCall.pub])
      eligible = new Set(); session.setViews(roster)
      expect([...mesh.routes.keys()]).toEqual([])
      expect(factory.instances.every(peer => peer.closed)).toBe(true)
    } finally { mesh.close() }
  })

  it('does not open media for an excluded device sending an offer', async () => {
    const session = new FakeSession(), factory = createFakeFactory(), local = device(), manager = device()
    const relay = new SimRelay()
    session.setViews([view(device().pub, [manager.pub])])
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub,
      deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID, callDevices: () => new Set() })
    try {
      relay.publish(wrapSignal({ type: 'offer', sdp: 'spectator-offer', roomId: ROOM_ID },
        { senderSk: manager.sk, recipientPubkey: local.pub }))
      await flush()
      expect(factory.instances).toHaveLength(0)
      expect([...mesh.routes.keys()]).toEqual([])
    } finally { mesh.close() }
  })

  it('does not apply an answer from the retired direct offer to its replacement TURN offer', async () => {
    vi.useFakeTimers()
    const session = new FakeSession(), factory = createFakeFactory({ structuredSdp: true }), local = device(), remote = device()
    const relay = new SimRelay(), answers: SignalBody[] = [], remotes: Peer[] = []
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk,
      transport: new SimTransport(relay), roomId: ROOM_ID })
    const offers = () => relay.published.flatMap(event => {
      const value = signals.unwrapSignalEvent(event, { recipientSk: remote.sk, roomId: ROOM_ID, now: Math.floor(Date.now() / 1000) })
      return value?.body.type === 'offer' ? [value.body] : []
    })
    const answer = async (offer: SignalBody) => {
      const peer = new Peer({ factory: createFakeFactory({ structuredSdp: true }), localDevice: remote.pub, remoteDevice: local.pub,
        onSignal: body => { if (body.type === 'answer') answers.push(body) }, onTrack: () => {} })
      remotes.push(peer); await peer.handleSignal(offer); await flush()
      return answers.at(-1)!
    }
    const deliver = async (body: SignalBody) => {
      relay.publish(wrapSignal({ ...body, roomId: ROOM_ID }, { senderSk: remote.sk, recipientPubkey: local.pub }))
      await vi.advanceTimersByTimeAsync(0)
    }
    try {
      session.setViews([view(device().pub, [remote.pub])]); mesh.publish([fakeTrack('audio')])
      await vi.advanceTimersByTimeAsync(0)
      const direct = offers().at(-1)!, delayed = await answer(direct)
      await vi.advanceTimersByTimeAsync(10_000)
      const replacement = factory.instances.at(-1)!, turn = offers().at(-1)!
      expect(replacement.context?.tier).toBe('turn')
      const before = replacement.calls.filter(call => call.method === 'setRemoteDescription').length
      await deliver(delayed)
      expect(replacement.calls.filter(call => call.method === 'setRemoteDescription')).toHaveLength(before)
      expect(replacement.signalingState).toBe('have-local-offer')
      expect(turn.seq).toBeGreaterThan(direct.seq!)
      await deliver(await answer(turn))
      expect(replacement.signalingState).toBe('stable')
    } finally { mesh.close(); for (const peer of remotes) peer.close(); vi.useRealTimers() }
  })

  it('gives a TURN-initial call its relay budget and retries on TURN without a duplicate direct attempt', async () => {
    vi.useFakeTimers()
    const session = new FakeSession(), factory = createFakeFactory(), local = device(), remote = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk,
      transport: new SimTransport(new SimRelay()), roomId: ROOM_ID, initialTier: 'turn', exhaustedRetryMs: 1000 })
    try {
      session.setViews([view(device().pub, [remote.pub])])
      mesh.publish([{ id: 'camera', kind: 'video' } as unknown as MediaStreamTrack])
      await vi.advanceTimersByTimeAsync(0)
      const first = factory.to(remote.pub)!
      expect(first.context?.tier).toBe('turn')
      await vi.advanceTimersByTimeAsync(10000)
      expect(first.closed).toBe(false); expect(factory.instances).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(10000)
      expect(mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      await vi.advanceTimersByTimeAsync(1000)
      expect(factory.instances).toHaveLength(2)
      expect(factory.to(remote.pub)?.context?.tier).toBe('turn')
    } finally { mesh.close(); vi.useRealTimers() }
  })

  it.each([true, false])('rearms eligible exhausted node call pairs after an authorised rebuild (all connected: %s)', async (allConnected) => {
    vi.useFakeTimers()
    const session = new FakeSession(), factory = createFakeFactory(), local = device()
    const devices = Array.from({ length: 4 }, () => device().pub)
    const roster = devices.map((peer, index) => ({ ...view(device().pub, [peer]),
      callProfiles: { [peer]: index % 2 === 0 ? 1 : 2 } }))
    const onCall = new Set(devices)
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub,
      deviceSk: local.sk, transport: new SimTransport(new SimRelay()), roomId: ROOM_ID, initialTier: 'turn', callProfile: 2,
      callDevices: () => onCall })
    try {
      session.setViews(roster)
      mesh.publish([fakeTrack('audio')]); await vi.advanceTimersByTimeAsync(0)
      expect(factory.instances).toHaveLength(4)
      for (const peer of devices.slice(0, allConnected ? 4 : 2)) factory.to(peer)!.setConnectionState('connected')

      // Replacement offers fail while the signalling path is interrupted.
      mesh.rebuildConnections(); await vi.advanceTimersByTimeAsync(8_000)
      for (const peer of devices) factory.to(peer)!.setConnectionState('failed')
      expect(devices.every(peer => mesh.routes.get(peer)?.exhausted && !factory.to(peer))).toBe(true)

      mesh.rebuildConnections(); await vi.advanceTimersByTimeAsync(0)
      expect(devices.every(peer => !factory.to(peer))).toBe(true)

      // One participant leaves the call before the new login arrives but stays in the room.
      onCall.delete(devices.at(-1)!); session.setViews(roster)
      mesh.rebuildConnections(undefined, { rearmExhausted: true }); await vi.advanceTimersByTimeAsync(0)
      const eligible = devices.slice(0, allConnected ? 3 : 2)
      const replacements = eligible.map(peer => factory.to(peer))
      expect(replacements.every(pc => pc?.context?.tier === 'turn')).toBe(true)
      expect(factory.to(devices.at(-1)!)).toBeUndefined()
      if (!allConnected) expect(factory.to(devices[2]!)).toBeUndefined()

      // A rest timer from the previous attempt must not replace the new PCs.
      await vi.advanceTimersByTimeAsync(7_000)
      expect(eligible.map(peer => factory.to(peer))).toEqual(replacements)
    } finally { mesh.close(); vi.useRealTimers() }
  })

  it('creates exactly one peer when the roster gains a remote device', () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    const remoteParticipant = device().pub
    const remote = device()
    session.setViews([view(remoteParticipant, [remote.pub])])

    expect(factory.instances).toHaveLength(1)
    mesh.close()
  })

  it('rebuilds a peer at once when the far end is a different page session under the same device key', async () => {
    // Two tabs of one browser sign as the same device, so the endpoint key
    // is unchanged while the endpoint itself is a physically different
    // connection that cannot take over a transport it was never party to.
    // Left to the route ladder, this pair waited out its timers while a
    // live person was audible to nobody - see `RosterEntry.sid`.
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const remoteParticipant = device().pub
    const remote = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    session.setViews([{ ...view(remoteParticipant, [remote.pub]), sids: { [remote.pub]: 'aaaaaaaa' } }])
    await settle()
    const first = factory.instances.at(-1)!
    expect(factory.instances).toHaveLength(1)

    // The same device restating the same page session changes nothing: a
    // working connection is not rebuilt on every heartbeat.
    session.setViews([{ ...view(remoteParticipant, [remote.pub]), sids: { [remote.pub]: 'aaaaaaaa' } }])
    await settle()
    expect(factory.instances).toHaveLength(1)
    expect(first.closed).toBe(false)

    // A different page session of the same device: closed and rebuilt now.
    session.setViews([{ ...view(remoteParticipant, [remote.pub]), sids: { [remote.pub]: 'bbbbbbbb' } }])
    await settle()
    expect(first.closed).toBe(true)
    expect(factory.instances).toHaveLength(2)
    expect(factory.instances.at(-1)!.closed).toBe(false)
    expect(mesh.directPeers).toBe(1)

    // A far end that never names a page session is no news at all, and one
    // that starts naming one mid-room is not a reason to churn a working
    // connection either.
    session.setViews([view(remoteParticipant, [remote.pub])])
    await settle()
    expect(factory.instances).toHaveLength(2)
    expect(factory.instances.at(-1)!.closed).toBe(false)
    mesh.close()
  })

  it('stands down for another page session of this device, and takes the mesh back when it stands up', async () => {
    // Both tabs unwrap every signal addressed to the shared device key, and
    // the far end has one connection per device key to give. A tab that is
    // not the one speaking for this device answers nothing.
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const remoteParticipant = device().pub
    const remote = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    session.setViews([view(remoteParticipant, [remote.pub])])
    await settle()
    const first = factory.instances.at(-1)!
    expect(mesh.directPeers).toBe(1)

    mesh.standDown()
    await settle()
    expect(first.closed).toBe(true)
    expect(mesh.directPeers).toBe(0)
    // And no new one while it stays quiet, however the roster moves.
    session.setViews([view(remoteParticipant, [remote.pub, device().pub])])
    await settle()
    expect(mesh.directPeers).toBe(0)

    mesh.standUp()
    await settle()
    expect(mesh.directPeers).toBe(2)
    mesh.close()
  })

  it.each(['presence', 'call'] as const)('waiting for a new call and yielding to another tab both hold the mesh closed (%s resumes first)', async first => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const local = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub,
      deviceSk: local.sk, transport: new SimTransport(new SimRelay()), roomId: ROOM_ID })
    try {
      session.setViews([view(device().pub, [device().pub])])
      await settle()
      const old = factory.instances.at(-1)!
      mesh.standDown('call')
      expect(old.closed).toBe(true)
      mesh.standDown()
      mesh.standUp(first)
      await settle()
      expect(mesh.directPeers).toBe(0)
      mesh.standUp(first === 'call' ? 'presence' : 'call')
      await settle()
      expect(mesh.directPeers).toBe(1)
      expect(factory.instances.at(-1)).not.toBe(old)
    } finally { mesh.close() }
  })

  it('connects our other device without connecting this device to itself', () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const ownParticipant = device().pub
    const otherOwnDevice = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: ownParticipant, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    session.setViews([view(ownParticipant, [local.pub, otherOwnDevice.pub])])

    expect(factory.instances).toHaveLength(1)
    mesh.close()
  })

  it('sends annotations between our devices alongside their media connection', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    try {
      const sessionA = new FakeSession()
      const sessionB = new FakeSession()
      const factoryA = createFakeFactory()
      const factoryB = createFakeFactory()
      const relay = new SimRelay()
      const participant = device().pub
      const a = device()
      const b = device()
      const meshA = new Mesh({ session: sessionA, factory: factoryA, localDevice: a.pub, localParticipant: participant, deviceSk: a.sk, transport: new SimTransport(relay), roomId: ROOM_ID, now: () => 1_800_000_000 })
      const meshB = new Mesh({ session: sessionB, factory: factoryB, localDevice: b.pub, localParticipant: participant, deviceSk: b.sk, transport: new SimTransport(relay), roomId: ROOM_ID, now: () => 1_800_000_000 })
      const received: RemoteAnnotation[] = []
      meshA.onAnnotation((annotation) => received.push(annotation))

      const roster = [view(participant, [a.pub, b.pub])]
      sessionA.setViews(roster)
      sessionB.setViews(roster)
      const annotation: signals.ScreenAnnotation = {
        op: 'stroke',
        shareId: 'desktop-screen',
        strokeId: 'phone-stroke',
        points: [{ x: .2, y: .3 }, { x: .7, y: .8 }],
      }
      meshB.publishAnnotation(annotation)

      expect(factoryA.instances).toHaveLength(1)
      expect(factoryB.instances).toHaveLength(1)
      expect(received).toEqual([{ participant, device: b.pub, annotation }])
      // A sustained 20 Hz gesture outlives the ordinary signalling allowance.
      for (let i = 0; i < 399; i++) meshB.publishAnnotation({ ...annotation, strokeId: `segment-${i}` })
      expect(received).toHaveLength(400)
      // Annotation flooding remains bounded independently of negotiation.
      for (let i = 0; i < 100; i++) meshB.publishAnnotation({ ...annotation, strokeId: `extra-${i}` })
      expect(received).toHaveLength(480)
      meshA.close()
      meshB.close()
    } finally { clock.mockRestore() }
  }, 20_000)

  it('connects our other device before our own roster entry arrives', () => {
    // The other camera remains reachable while our own presence is in flight.
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const ownParticipant = device().pub
    const otherOwnDevice = device()
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: ownParticipant,
      deviceSk: local.sk,
      transport: new SimTransport(relay),
      roomId: ROOM_ID,
    })

    session.setViews([view(ownParticipant, [otherOwnDevice.pub])])

    expect(factory.instances).toHaveLength(1)
    mesh.close()
  })

  it('closes and removes the peer when the roster loses a device', () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const remoteParticipant = device().pub
    const remote = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    session.setViews([view(remoteParticipant, [remote.pub])])
    expect(factory.instances).toHaveLength(1)
    const pc = factory.instances[0]!
    expect(pc.closed).toBe(false)

    session.setViews([])

    expect(pc.closed).toBe(true)

    // Rejoining creates a genuinely new peer, proving the old one was removed
    // from bookkeeping rather than merely closed-but-still-tracked.
    session.setViews([view(remoteParticipant, [remote.pub])])
    expect(factory.instances).toHaveLength(2)

    mesh.close()
  })

  it('attributes a remote track to the participant, not the device', () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const remoteParticipant = device().pub
    const remote = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    const received: { participant: string; device: string; track: MediaStreamTrack }[] = []
    mesh.onRemoteTrack((t) => received.push(t))

    session.setViews([view(remoteParticipant, [remote.pub])])

    const pc = factory.instances[0]!
    const track = {} as MediaStreamTrack
    pc.ontrack?.({ track })

    expect(received).toEqual([{ participant: remoteParticipant, device: remote.pub, track, via: 'direct' }])
    mesh.close()
  })

  it('gives two devices of one remote participant two peers but one participant in attribution', () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const remoteParticipant = device().pub
    const remoteA = device()
    const remoteB = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    const received: { participant: string; device: string }[] = []
    mesh.onRemoteTrack((t) => received.push({ participant: t.participant, device: t.device }))

    session.setViews([view(remoteParticipant, [remoteA.pub, remoteB.pub])])
    expect(factory.instances).toHaveLength(2)

    factory.instances[0]!.ontrack?.({ track: {} as MediaStreamTrack })
    factory.instances[1]!.ontrack?.({ track: {} as MediaStreamTrack })

    expect(received).toHaveLength(2)
    expect(received.every((r) => r.participant === remoteParticipant)).toBe(true)
    expect(new Set(received.map((r) => r.device))).toEqual(new Set([remoteA.pub, remoteB.pub]))
    mesh.close()
  })

  it('re-publishing the full track set never drops a track an already-connected peer has, and hands a late-arriving peer everything published so far', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const localParticipant = device().pub
    const remoteParticipant = device().pub
    const remote = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    // A peer already exists before either track is published.
    session.setViews([view(remoteParticipant, [remote.pub])])
    const existingPc = factory.instances[0]!

    const camera = {} as MediaStreamTrack
    const mic = {} as MediaStreamTrack
    mesh.publish([camera])
    // A caller publishes its whole current set on every toggle, never just
    // the delta - re-sending `camera` here must not stop `mic` getting
    // through to a peer that has had `camera` since the call before.
    mesh.publish([camera, mic])
    // `Peer` queues every negotiation step, so the tracks reach the
    // connection on a later turn rather than inside `publish` - see
    // `Peer`'s `#operations`.
    await settle()

    expect(existingPc.tracks).toEqual([camera, mic])

    // A device that arrives AFTER both toggles must still receive
    // everything published before it joined, not just the latest call.
    const lateParticipant = device().pub
    const lateRemote = device()
    session.setViews([view(remoteParticipant, [remote.pub]), view(lateParticipant, [lateRemote.pub])])
    const latePc = factory.instances[1]!
    await settle()

    expect(latePc.tracks).toEqual([camera, mic])

    mesh.close()
  })

  it('ignores a signal for a device it does not know about, without throwing', () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const stranger = device() // never appears in the roster, so unknown to the mesh
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    const wrap = wrapSignal(
      { type: 'ice', roomId: ROOM_ID, candidate: 'irrelevant' },
      { senderSk: stranger.sk, recipientPubkey: local.pub },
    )

    expect(() => relay.publish(wrap)).not.toThrow()
    expect(factory.instances).toHaveLength(0)
    mesh.close()
  })

  /**
   * BUG: two people watched a blank tile for ten seconds, and often never got
   * a picture at all.
   *
   * Both ends of a pair learn about each other from the same roster event,
   * and whichever one reconciles first opens its connection and offers
   * immediately - into a far end that is, for a few tens of milliseconds,
   * still building the peer that offer belongs to. Dropping it there is not a
   * near miss: the offerer has already set its local description and sits in
   * `have-local-offer` waiting for an answer nobody will send, and nothing
   * re-sends an offer. Measured in a browser, the pair sat dead until the
   * route timer gave up ten seconds later and rebuilt it a rung lower - and a
   * route timer firing on the other side inside that same window tore down
   * the connection that had finally worked.
   *
   * The roster still decides who this device peers with: an offer alone must
   * open nothing, which is the assertion in the middle.
   */
  it('BUG: answers an offer that arrived before the roster named its sender', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const { local, remote } = politePair()
    const remoteParticipant = device().pub
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    // The far end reconciled a few milliseconds sooner and has already
    // offered.
    relay.publish(
      wrapSignal(
        { type: 'offer', roomId: ROOM_ID, sdp: 'their-offer' },
        { senderSk: remote.sk, recipientPubkey: local.pub },
      ),
    )
    await settle()
    expect(factory.instances, 'an offer on its own must not open a connection').toHaveLength(0)

    // And now the roster catches up, which is the only thing that may open one.
    session.setViews([view(remoteParticipant, [remote.pub])])
    await settle()

    const pc = factory.instances[0]!
    const methods = pc.calls.map((c) => c.method)
    expect(methods, 'the early offer was dropped rather than held').toContain('setRemoteDescription')
    expect(methods, 'the offer was applied but never answered').toContain('createAnswer')
    mesh.close()
  })

  it('holds an early offer only until it goes stale', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const { local, remote } = politePair()
    let clock = 1_800_000_000
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID, now: () => clock })

    relay.publish(
      wrapSignal(
        { type: 'offer', roomId: ROOM_ID, sdp: 'their-offer' },
        { senderSk: remote.sk, recipientPubkey: local.pub },
      ),
    )
    await settle()

    // A device that turns up a full staleness window later is not answering
    // that offer - it is starting a fresh negotiation, and applying the old
    // one would force a renegotiation nobody asked for.
    clock += SIGNAL_MAX_AGE_SECONDS + 1
    session.setViews([view(device().pub, [remote.pub])])
    await settle()

    const pc = factory.instances[0]!
    expect(pc.calls.map((c) => c.method)).not.toContain('setRemoteDescription')
    mesh.close()
  })

  it('expires an early offer by its signed time rather than its queue arrival', async () => {
    const session = new FakeSession(), factory = createFakeFactory(), relay = new SimRelay()
    const { local, remote } = politePair()
    let clock = Math.floor(Date.now() / 1000)
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub,
      deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID, now: () => clock })
    try {
      const offer = wrapSignal({ type: 'offer', roomId: ROOM_ID, sdp: 'their-aged-offer' },
        { senderSk: remote.sk, recipientPubkey: local.pub })
      clock = offer.created_at + SIGNAL_MAX_AGE_SECONDS - 1
      relay.publish(offer)
      await settle()
      expect(factory.instances).toHaveLength(0)

      // Only 19 seconds in the queue, but the signed offer is 38 seconds
      // old. Admission now must not revive that obsolete negotiation.
      clock += SIGNAL_MAX_AGE_SECONDS - 1
      session.setViews([view(device().pub, [remote.pub])])
      await settle()
      expect(factory.instances).toHaveLength(1)
      expect(factory.instances[0]!.calls.map(call => call.method)).not.toContain('setRemoteDescription')
    } finally { mesh.close() }
  })

  it('BUG (I5): a replayed signal is acted on once, however many times a relay delivers it', async () => {
    // Publishing to every relay means hearing the same wrap from every relay,
    // and a relay that means harm can send it again an hour later. Re-applying
    // an old offer forces a renegotiation nobody asked for.
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const { local, remote } = politePair()
    const remoteParticipant = device().pub
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    session.setViews([view(remoteParticipant, [remote.pub])])
    await settle()
    const pc = factory.instances[0]!

    const wrap = wrapSignal(
      { type: 'offer', roomId: ROOM_ID, sdp: 'remote-offer-sdp' },
      { senderSk: remote.sk, recipientPubkey: local.pub },
    )
    relay.publish(wrap)
    await settle()
    relay.publish(wrap)
    await settle()
    // The recipient can rewrap a captured inner event with an unrelated
    // ephemeral key. Outer-id dedup alone used to renegotiate this twice.
    const inner = nip44.v2.decrypt(wrap.content, nip44.v2.utils.getConversationKey(local.sk, wrap.pubkey))
    const ephemeral = generateSecretKey()
    relay.publish(finalizeEvent({ kind: 21059, created_at: wrap.created_at, tags: [['p', local.pub]],
      content: nip44.v2.encrypt(inner, nip44.v2.utils.getConversationKey(ephemeral, local.pub)) }, ephemeral))
    await settle()

    expect(pc.calls.filter((c) => c.method === 'setRemoteDescription')).toHaveLength(1)
    mesh.close()
  })

  it('BUG (I5): a stale signal is refused', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const { local, remote } = politePair()
    const remoteParticipant = device().pub
    // A clock a minute ahead of the sender's is what a replayed wrap looks
    // like from the inside.
    const now = () => Math.floor(Date.now() / 1000) + 60
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID, now })

    session.setViews([view(remoteParticipant, [remote.pub])])
    await settle()
    const pc = factory.instances[0]!

    relay.publish(
      wrapSignal(
        { type: 'offer', roomId: ROOM_ID, sdp: 'remote-offer-sdp' },
        { senderSk: remote.sk, recipientPubkey: local.pub },
      ),
    )
    await settle()

    expect(pc.calls.filter((c) => c.method === 'setRemoteDescription')).toHaveLength(0)
    mesh.close()
  })

  // Flooding the guard means sealing and opening `MAX_SIGNALS_PER_WINDOW + 11`
  // real NIP-44 signals, which is a couple of seconds of genuine cryptography
  // rather than a wait for anything. That leaves it too close to vitest's
  // default budget to survive a machine that is also building, so the budget
  // is stated. It is a ceiling on real work, not cover for a race: nothing
  // here sleeps before asserting.
  it('BUG (I5): one device cannot flood the mesh with signals', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const { local, remote } = politePair()
    const remoteParticipant = device().pub
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    session.setViews([view(remoteParticipant, [remote.pub])])
    await settle()
    const pc = factory.instances[0]!

    // The offer first, so the candidates that follow are applied rather than
    // buffered - this measures the rate limit, not the buffer bound.
    relay.publish(
      wrapSignal(
        { type: 'offer', roomId: ROOM_ID, sdp: 'remote-offer-sdp' },
        { senderSk: remote.sk, recipientPubkey: local.pub },
      ),
    )
    for (let i = 0; i < MAX_SIGNALS_PER_WINDOW + 10; i++) {
      relay.publish(
        wrapSignal(
          { type: 'ice', roomId: ROOM_ID, candidate: JSON.stringify({ candidate: `candidate:${i}` }) },
          { senderSk: remote.sk, recipientPubkey: local.pub },
        ),
      )
    }
    await settle()

    // Leave the control reserve available after the offer and the candidates.
    expect(pc.calls.filter((c) => c.method === 'addIceCandidate')).toHaveLength(MAX_SIGNALS_PER_WINDOW - CONTROL_SIGNAL_RESERVE - 1)
    mesh.close()
  }, 15_000)

  it('two meshes wired through a shared relay actually exchange signals', async () => {
    const relay = new SimRelay()
    const factoryA = createFakeFactory()
    const factoryB = createFakeFactory()
    const a = device()
    const b = device()
    const participantA = device().pub
    const participantB = device().pub
    const sessionA = new FakeSession()
    const sessionB = new FakeSession()

    const meshA = new Mesh({ session: sessionA, factory: factoryA, localDevice: a.pub, localParticipant: participantA, deviceSk: a.sk, transport: new SimTransport(relay), roomId: ROOM_ID })
    const meshB = new Mesh({ session: sessionB, factory: factoryB, localDevice: b.pub, localParticipant: participantB, deviceSk: b.sk, transport: new SimTransport(relay), roomId: ROOM_ID })

    // Both sides have something to send. A device with nothing to send does
    // not offer at all - see peer.ts - so a pair of silent meshes would
    // exchange nothing and prove nothing about the relay.
    meshA.publish([{} as MediaStreamTrack])
    meshB.publish([{} as MediaStreamTrack])

    const roster = [view(participantA, [a.pub]), view(participantB, [b.pub])]
    sessionA.setViews(roster)
    sessionB.setViews(roster)

    await flush()

    const pcA = factoryA.instances[0]!
    const pcB = factoryB.instances[0]!

    // Both sides offered simultaneously (glare). Whichever pubkey sorts
    // lower is polite and ends up applying the other's offer as a remote
    // description after rollback; the impolite side applies the answer it
    // gets back. Either way, both connections end up with a remote
    // description set - that is the signal actually made the round trip.
    expect(pcA.calls.some((c) => c.method === 'setRemoteDescription')).toBe(true)
    expect(pcB.calls.some((c) => c.method === 'setRemoteDescription')).toBe(true)

    meshA.close()
    meshB.close()
  })
})

/**
 * Promotion to a forwarder.
 *
 * The arithmetic these tests are about: mesh upload is `(N-1) x bitrate`, and
 * against a domestic uplink that runs out somewhere around eight people on
 * video - sooner if anybody shares a screen. Past that the room routes through
 * a forwarder instead: one copy up, and the forwarder sends everybody theirs.
 *
 * The behaviour worth being strict about is not the promotion. It is what
 * happens when the forwarder is not there.
 */
describe('Mesh promotion to a forwarder', () => {
  const FORWARDER = device().pub
  const SPARE_FORWARDER = device().pub
  const FORWARDERS = [{ url: 'wss://forward.example', pubkey: FORWARDER }]
  const MEDIA_PIPELINE = { rekey: () => true, protectSender: () => true, protectReceiver: () => true }

  /**
   * The connection opened for the forwarder.
   *
   * Promotion is decided before any direct peer is opened, because the answer
   * governs both - so on the reconcile that promotes, the forwarder's
   * connection is the first one made.
   */
  function forwarderPcIndex(): number {
    return 0
  }

  /** An uplink that a mesh of this size cannot carry. */
  const TIGHT = () => ({ uplinkBps: 1_000_000, perPeerBps: 600_000 })
  /** An uplink that carries anything these tests build. */
  const ROOMY = () => ({ uplinkBps: 100_000_000, perPeerBps: 32_000 })

  function build(opts: {
    uplink?: () => { uplinkBps: number; perPeerBps: number } | null
    forwarders?: ForwarderRef[]
    forwarderTimeoutMs?: number
    forwarderMediaPipeline?: ForwarderMediaPipeline
  }) {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: new SimTransport(relay),
      roomId: ROOM_ID,
      uplink: opts.uplink,
      forwarders: opts.forwarders,
      // These route tests model a client whose media integration has already
      // been verified. Production must opt in explicitly.
      forwarderMedia: () => true,
      forwarderMediaPipeline: opts.forwarderMediaPipeline ?? MEDIA_PIPELINE,
      forwarderTimeoutMs: opts.forwarderTimeoutMs,
    })
    return { session, factory, mesh, local, relay }
  }

  /** Put `count` remote people in the room. */
  function fill(session: FakeSession, count: number): string[] {
    const devices = Array.from({ length: count }, () => device().pub)
    session.setViews(devices.map((d) => view(device().pub, [d])))
    return devices
  }

  it('stays a mesh when the uplink can carry it, however many people are here', () => {
    const { session, factory, mesh } = build({ uplink: ROOMY, forwarders: FORWARDERS })
    fill(session, 20)
    // Twenty people on Opus voice cost 0.64 Mbps. Headcount is not the
    // question; capacity is.
    expect(mesh.forwarding).toBe('off')
    expect(factory.instances).toHaveLength(20)
    mesh.close()
  })

  it('stays a mesh when nothing has measured the uplink', () => {
    // A room that has not measured anything must not guess. Promotion is on
    // measured capacity or it does not happen.
    const { session, mesh } = build({ forwarders: FORWARDERS })
    fill(session, 20)
    expect(mesh.forwarding).toBe('off')
    mesh.close()
  })

  it('stays a mesh when the room names no forwarder, however tight the uplink', () => {
    const { session, factory, mesh } = build({ uplink: TIGHT })
    fill(session, 12)
    expect(mesh.forwarding).toBe('off')
    expect(factory.instances).toHaveLength(12)
    mesh.close()
  })

  it('does not promote onto a named forwarder without a verified media pipeline', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const local = device()
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: new SimTransport(new SimRelay()),
      roomId: ROOM_ID,
      uplink: TIGHT,
      forwarders: FORWARDERS,
    })
    fill(session, 12)
    await settle()
    expect(mesh.forwarding).toBe('off')
    expect(factory.instances).toHaveLength(12)
    mesh.close()
  })

  it('does not promote when a claimed capability has no concrete pipeline', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const local = device()
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: new SimTransport(new SimRelay()),
      roomId: ROOM_ID,
      uplink: TIGHT,
      forwarders: FORWARDERS,
      forwarderMedia: () => true,
    })
    fill(session, 12)
    await settle()
    expect(mesh.forwarding).toBe('off')
    expect(factory.instances).toHaveLength(12)
    mesh.close()
  })

  it('opens a connection to the forwarder when capacity runs out', async () => {
    const { session, factory, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    fill(session, 12)
    await settle()
    expect(mesh.forwarding).toBe('trying')
    expect(mesh.forwarderDevice).toBe(FORWARDER)
    // Thirteen: the twelve direct peers are still up. Nothing is dismantled
    // on the strength of a connection that has not happened yet.
    expect(factory.instances).toHaveLength(13)
    mesh.close()
  })

  it('returns to the mesh immediately when a forwarder sender cannot be protected', async () => {
    const { session, factory, mesh } = build({
      uplink: TIGHT,
      forwarders: FORWARDERS,
      forwarderMediaPipeline: { rekey: () => true, protectSender: () => false, protectReceiver: () => true },
    })
    fill(session, 12)
    await settle()
    expect(mesh.forwarding).toBe('trying')

    mesh.publish([{ id: 'camera', kind: 'video' } as unknown as MediaStreamTrack])
    await settle()

    expect(mesh.forwarding).toBe('failed')
    const forwarder = factory.instances[forwarderPcIndex()]!
    expect(forwarder.calls.map(call => call.method)).toEqual(['createOffer', 'setLocalDescription', 'addTrack', 'removeTrack', 'close'])
    mesh.close()
  })

  it('BUG: never hands its media to a forwarder while it is keeping media from somebody', async () => {
    // A forwarder fans out one copy to everybody it carries for, and is
    // given the room id and never the room key, so it cannot be told to
    // skip anyone. A device whose person said agents may not hear them
    // would otherwise send its media to the very member the switch exists
    // to exclude, on the strength of a bandwidth sum nobody was shown.
    const { session, factory, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    const people = fill(session, 12)
    const views = session.participants()
    // One of them is an agent this device refuses.
    views[0]!.agent = true
    session.setViews(views)
    mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack], (v) => v.agent !== true)
    await settle()
    expect(mesh.forwarding).toBe('off')
    // Still a mesh, and the refused member is sent nothing on their own
    // connection either.
    expect(factory.to(people[0]!)?.tracks).toEqual([])
    expect(factory.to(people[1]!)?.tracks).toHaveLength(1)

    // The switch goes off: the room may promote again.
    mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
    await settle()
    expect(mesh.forwarding).toBe('trying')
    mesh.close()
  })

  it('comes back down off a forwarder when somebody starts keeping media from a member', async () => {
    const { session, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    fill(session, 12)
    mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
    await settle()
    expect(mesh.forwarding).toBe('trying')

    const views = session.participants()
    views[0]!.agent = true
    session.setViews(views)
    mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack], (v) => v.agent !== true)
    await settle()
    expect(mesh.forwarding).toBe('off')
    mesh.close()
  })

  it('promotes normally for a device that publishes nothing, whatever its rule says', async () => {
    // A rule cannot narrow what is not being sent, and somebody with their
    // camera off still has to receive the room.
    const { session, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    fill(session, 12)
    mesh.publish([], (v) => v.agent !== true)
    await settle()
    expect(mesh.forwarding).toBe('trying')
    mesh.close()
  })

  it('closes the direct peers only once the forwarder is genuinely connected', async () => {
    const { session, factory, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    fill(session, 12)
    await settle()

    const forwarderPc = factory.instances[forwarderPcIndex()]!
    expect(factory.instances.slice(1, 13).every((pc) => !pc.closed)).toBe(true)

    forwarderPc.connectionState = 'connected'
    forwarderPc.onconnectionstatechange?.()
    await settle()

    expect(mesh.forwarding).toBe('up')
    expect(factory.instances.slice(1, 13).every((pc) => pc.closed)).toBe(true)
    expect(forwarderPc.closed).toBe(false)
    mesh.close()
  })

  it('opens no direct peer for a device that arrives while the forwarder is up', async () => {
    const { session, factory, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    const devices = fill(session, 12)
    await settle()
    factory.instances[forwarderPcIndex()]!.connectionState = 'connected'
    factory.instances[forwarderPcIndex()]!.onconnectionstatechange?.()
    await settle()

    const before = factory.instances.length
    session.setViews([...devices, device().pub].map((d) => view(device().pub, [d])))
    await settle()
    expect(factory.instances).toHaveLength(before)
    mesh.close()
  })

  // The non-negotiable one. A dead forwarder must cost a room its headroom,
  // never its call: the difference between "sometimes slower" and "down".
  it('falls back to direct mesh when the forwarder never answers', async () => {
    const { session, factory, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS, forwarderTimeoutMs: 20 })
    const devices = fill(session, 4)
    await settle()
    expect(mesh.forwarding).toBe('trying')

    await vi.waitFor(() => expect(mesh.forwarding).toBe('failed'))

    // The forwarder's own connection is gone...
    expect(factory.instances[forwarderPcIndex()]!.closed).toBe(true)
    // ...and all four people are still reachable directly. Degraded - every
    // device is paying `(N-1) x bitrate` again - but not broken.
    expect(factory.instances.slice(1, 5).every((pc) => !pc.closed)).toBe(true)
    expect(mesh.directPeers).toBe(4)
    expect(devices).toHaveLength(4)
    mesh.close()
  })

  it('reopens the direct mesh when a forwarder that was up drops', async () => {
    const { session, factory, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    fill(session, 6)
    await settle()
    const forwarderPc = factory.instances[forwarderPcIndex()]!
    forwarderPc.connectionState = 'connected'
    forwarderPc.onconnectionstatechange?.()
    await settle()
    expect(mesh.forwarding).toBe('up')
    expect(mesh.directPeers).toBe(0)

    forwarderPc.connectionState = 'failed'
    forwarderPc.onconnectionstatechange?.()
    await settle()
    // A first failure on a connection that was up is a blip until proven
    // otherwise: the peer restarts ICE and the room stays on the forwarder,
    // rather than six people tearing down and re-meshing for a hiccup.
    expect(mesh.forwarding).toBe('up')
    expect(mesh.directPeers).toBe(0)

    forwarderPc.connectionState = 'failed'
    forwarderPc.onconnectionstatechange?.()
    await settle()

    expect(mesh.forwarding).toBe('failed')
    expect(mesh.directPeers).toBe(6)
    mesh.close()
  })

  it('does not thrash back to a forwarder that has already failed', async () => {
    const { session, factory, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS, forwarderTimeoutMs: 20 })
    fill(session, 6)
    await vi.waitFor(() => expect(mesh.forwarding).toBe('failed'))

    // Another roster change, still well over capacity. A room that retried on
    // every roster change would spend the call cycling through a forwarder
    // that is not there, tearing the mesh down and putting it back.
    fill(session, 7)
    await settle()
    expect(mesh.forwarding).toBe('failed')
    expect(mesh.forwarderDevice).toBeUndefined()
    expect(mesh.directPeers).toBe(7)
    mesh.close()
  })

  it('tries again when the room names a forwarder it has not already failed', async () => {
    const { session, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS, forwarderTimeoutMs: 20 })
    fill(session, 6)
    await vi.waitFor(() => expect(mesh.forwarding).toBe('failed'))

    mesh.setForwarders([{ url: 'wss://other.example', pubkey: SPARE_FORWARDER }])
    await settle()
    expect(mesh.forwarding).toBe('trying')
    expect(mesh.forwarderDevice).toBe(SPARE_FORWARDER)
    mesh.close()
  })

  it('demotes back to a mesh when the room shrinks under the uplink again', async () => {
    let peers = 12
    const uplink = () => ({ uplinkBps: 1_000_000, perPeerBps: 600_000 })
    const { session, factory, mesh } = build({ uplink, forwarders: FORWARDERS })
    fill(session, peers)
    await settle()
    const forwarderPc = factory.instances[forwarderPcIndex()]!
    forwarderPc.connectionState = 'connected'
    forwarderPc.onconnectionstatechange?.()
    await settle()
    expect(mesh.forwarding).toBe('up')

    peers = 1
    fill(session, 1)
    await settle()
    expect(mesh.forwarding).toBe('off')
    expect(forwarderPc.closed).toBe(true)
    expect(mesh.directPeers).toBe(1)
    mesh.close()
  })

  it('signals to the forwarder over the room channel, addressed to its pubkey', async () => {
    const { session, mesh, relay } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    fill(session, 12)
    await settle()
    const toForwarder = relay.published.filter((e) => e.tags.some((t) => t[0] === 'p' && t[1] === FORWARDER))
    expect(toForwarder.length).toBeGreaterThan(0)
    mesh.close()
  })

  it('refuses a forwarder entry with no pubkey - there would be nobody to address', async () => {
    const { session, mesh } = build({ uplink: TIGHT, forwarders: [{ url: 'wss://forward.example' }] })
    fill(session, 12)
    await settle()
    expect(mesh.forwarding).toBe('off')
    mesh.close()
  })

  it('never treats the forwarder as a participant', async () => {
    const { session, mesh } = build({ uplink: TIGHT, forwarders: FORWARDERS })
    fill(session, 12)
    await settle()
    const tracks: string[] = []
    mesh.onRemoteTrack((t) => tracks.push(t.participant))
    // A forwarder is not in the roster and has no participant. A track that
    // arrives over it and matches no roster advert is dropped, never
    // attributed to the forwarder itself.
    expect(tracks).not.toContain(FORWARDER)
    mesh.close()
  })

  /**
   * BUG: the forwarder could never finish negotiating.
   *
   * The forwarder is deliberately kept out of `#peers` - it is not a member
   * of the room and nothing that walks that map should treat it as one - but
   * the signal dispatcher looked only in `#peers`. So the forwarder's answer
   * to our offer was dropped, and since a forwarder never offers ("only an
   * offer is an arrival"), that answer was the entire negotiation.
   */
  it('BUG: routes the forwarder\'s answer to the forwarder connection', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const forwarder = device()
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: new SimTransport(relay),
      roomId: ROOM_ID,
      uplink: TIGHT,
      forwarders: [{ url: 'wss://forward.example', pubkey: forwarder.pub }],
      forwarderMedia: () => true,
      forwarderMediaPipeline: MEDIA_PIPELINE,
    })
    fill(session, 12)
    await settle()
    expect(mesh.forwarding).toBe('trying')
    const pc = factory.instances[forwarderPcIndex()]!

    relay.publish(
      wrapSignal(
        { type: 'answer', roomId: ROOM_ID, sdp: 'forwarder-answer' },
        { senderSk: forwarder.sk, recipientPubkey: local.pub },
      ),
    )
    await settle()

    expect(
      pc.calls.filter((c) => c.method === 'setRemoteDescription'),
      'the forwarder answered and nothing applied it',
    ).toHaveLength(1)
    mesh.close()
  })
})

describe('who the tracks are for', () => {
  function person(pub: string, agent = false): ParticipantView {
    const v: ParticipantView = { participant: `p-${pub.slice(0, 8)}`, devices: [pub], tracks: [] }
    if (agent) v.agent = true
    return v
  }

  it('sends nothing to a participant the audience rule refuses, now and for anybody who arrives later', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const human = device()
    const agent = device()
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: new SimTransport(relay),
      roomId: ROOM_ID,
    })
    const track = { id: 'cam', kind: 'video' } as unknown as MediaStreamTrack

    session.setViews([person(human.pub), person(agent.pub, true)])
    mesh.publish([track], (view) => !view.agent)
    await flush()
    expect(factory.to(human.pub)?.tracks).toEqual([track])
    expect(factory.to(agent.pub)?.tracks).toEqual([])

    // A second agent arrives after the rule was set: judged by the same rule.
    const later = device()
    session.setViews([person(human.pub), person(agent.pub, true), person(later.pub, true)])
    await flush()
    expect(factory.to(later.pub)?.tracks).toEqual([])

    // The rule is lifted: everybody gets everything.
    mesh.publish([track])
    await flush()
    expect(factory.to(agent.pub)?.tracks).toEqual([track])
    expect(factory.to(later.pub)?.tracks).toEqual([track])

    // And put back: the sender is removed, not muted.
    mesh.publish([track], (view) => !view.agent)
    await flush()
    expect(factory.to(agent.pub)?.tracks).toEqual([])
    expect(factory.to(agent.pub)?.calls.some((c) => c.method === 'removeTrack')).toBe(true)
    expect(factory.to(human.pub)?.tracks).toEqual([track])
    mesh.close()
  })

  it('treats a rule that throws as a refusal', async () => {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const local = device()
    const remote = device()
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: new SimTransport(new SimRelay()),
      roomId: ROOM_ID,
    })
    const track = { id: 'cam', kind: 'video' } as unknown as MediaStreamTrack
    session.setViews([person(remote.pub)])
    mesh.publish([track], () => {
      throw new Error('undecided')
    })
    await flush()
    expect(factory.to(remote.pub)?.tracks).toEqual([])
    mesh.close()
  })
})

it('budgets unique anonymous wraps before invoking the codec, then recovers', () => {
  const relay = new SimRelay()
  const local = device()
  let now = 1800000000
  const decode = vi.spyOn(signals, 'unwrapSignalEvent').mockReturnValue(null)
  const mesh = new Mesh({ session: new FakeSession(), factory: createFakeFactory(), localDevice: local.pub,
    localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(relay), roomId: ROOM_ID, now: () => now })
  try {
    const event = { kind: 21059, pubkey: local.pub, created_at: now, tags: [['p', local.pub]], content: 'hostile', sig: '00'.repeat(64) }
    for (let i = 0; i < 5000; i++) relay.publish({ ...event, id: i.toString(16).padStart(64, '0') })
    expect(decode).toHaveBeenCalledTimes(4096)
    now += 20
    relay.publish({ ...event, id: 'f'.repeat(64) })
    expect(decode).toHaveBeenCalledTimes(4097)
  } finally { mesh.close(); decode.mockRestore() }
})

/**
 * The route ladder stops watching a pair the moment it connects, and a
 * connected pair renegotiates constantly: every camera toggle, every share,
 * every mic pipeline swap is an offer. A renegotiation whose answer is lost
 * therefore had no watchdog at all - measured on a fault-injecting relay,
 * three runs out of three, the others could not see that person again for the
 * rest of the call.
 */
describe('a renegotiation that goes unanswered on a pair that is already up', () => {
  function connectedPair(opts: { renegotiationTimeoutMs?: number; wrap?: (t: RelayTransport) => RelayTransport; onDiagnostic?: (e: unknown) => void } = {}) {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const relay = new SimRelay()
    const local = device()
    const remote = device()
    const remoteParticipant = device().pub
    const base = new SimTransport(relay)
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: opts.wrap ? opts.wrap(base) : base,
      roomId: ROOM_ID,
      renegotiationTimeoutMs: opts.renegotiationTimeoutMs,
      // A minute, so anything re-sent inside these tests was re-sent because
      // something asked for it rather than because a backoff step elapsed.
      offerRetry: { intervalMs: 60_000, wedgeMs: 60_000 },
      onDiagnostic: opts.onDiagnostic as never,
    })
    const first = { id: 'cam', kind: 'video' } as unknown as MediaStreamTrack
    session.setViews([view(remoteParticipant, [remote.pub])])
    mesh.publish([first])
    /** The far end answers the opening offer, so the pair is negotiated and
     *  what follows is a renegotiation rather than the first one. */
    const answerOpeningOffer = (sdp = 'their-answer'): void => {
      relay.publish(wrapSignal({ type: 'answer', roomId: ROOM_ID, sdp }, { senderSk: remote.sk, recipientPubkey: local.pub }))
    }
    return { mesh, session, factory, relay, local, remote, remoteParticipant, first, answerOpeningOffer }
  }

  /** Report the connection up, exactly as a browser does. */
  function bringUp(pc: { connectionState: RTCPeerConnectionState; onconnectionstatechange: (() => void) | null }): void {
    pc.connectionState = 'connected'
    pc.onconnectionstatechange?.()
  }

  const toggle = (mesh: Mesh) => mesh.publish([{ id: 'screen', kind: 'video' } as unknown as MediaStreamTrack])

  it('BUG: is noticed at all, and healed by restarting ICE on the connection that exists', async () => {
    vi.useFakeTimers()
    try {
      const seen: unknown[] = []
      const { mesh, factory, remote, answerOpeningOffer } = connectedPair({ renegotiationTimeoutMs: 5_000, onDiagnostic: (e) => seen.push(e) })
      await vi.advanceTimersByTimeAsync(0)
      const pc = factory.to(remote.pub)!
      answerOpeningOffer()
      await vi.advanceTimersByTimeAsync(0)
      bringUp(pc)
      expect(pc.signalingState).toBe('stable')

      // A camera toggle on a pair that is carrying media: an offer goes out
      // and nothing ever answers it.
      toggle(mesh)
      await vi.advanceTimersByTimeAsync(0)
      expect(pc.signalingState).toBe('have-local-offer')

      await vi.advanceTimersByTimeAsync(4_999)
      expect(pc.calls.some((c) => c.method === 'restartIce'), 'gave up on the renegotiation early').toBe(false)
      await vi.advanceTimersByTimeAsync(1)

      expect(pc.calls.some((c) => c.method === 'restartIce')).toBe(true)
      // Never a replacement connection: an old far end handed a fresh
      // connection's m-line order for a session it already has rejects it.
      expect(pc.closed).toBe(false)
      expect(factory.instances.filter((i) => i.context?.remoteDevice === remote.pub)).toHaveLength(1)
      expect(seen).toContainEqual(expect.objectContaining({ kind: 'renegotiation-stalled', device: remote.pub }))
      mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves an answered renegotiation alone', async () => {
    vi.useFakeTimers()
    try {
      const { mesh, factory, remote, answerOpeningOffer } = connectedPair({ renegotiationTimeoutMs: 5_000 })
      await vi.advanceTimersByTimeAsync(0)
      const pc = factory.to(remote.pub)!
      answerOpeningOffer()
      await vi.advanceTimersByTimeAsync(0)
      bringUp(pc)

      toggle(mesh)
      await vi.advanceTimersByTimeAsync(0)
      answerOpeningOffer('their-answer-2')
      await vi.advanceTimersByTimeAsync(0)

      await vi.advanceTimersByTimeAsync(20_000)
      expect(pc.calls.some((c) => c.method === 'restartIce'), 'a healthy renegotiation was disturbed').toBe(false)
      mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops watching a pair whose device has left the roster, and the peer stops asking', async () => {
    vi.useFakeTimers()
    try {
      const { mesh, session, factory, remote, answerOpeningOffer } = connectedPair({ renegotiationTimeoutMs: 5_000 })
      await vi.advanceTimersByTimeAsync(0)
      const pc = factory.to(remote.pub)!
      answerOpeningOffer()
      await vi.advanceTimersByTimeAsync(0)
      bringUp(pc)
      toggle(mesh)
      await vi.advanceTimersByTimeAsync(0)

      // Gone. Whether a peer is worth asking again is the roster's call and
      // nothing else's - which is what makes unbounded retransmission safe.
      session.setViews([])
      await vi.advanceTimersByTimeAsync(0)
      expect(pc.closed).toBe(true)

      const callsWhenClosed = pc.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(pc.calls).toHaveLength(callsWhenClosed)
      mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: a rejected publish is reported and the signal is sent again, rather than vanishing', async () => {
    const published: Event[] = []
    let rejecting = false
    const seen: unknown[] = []
    const { mesh, factory, remote, answerOpeningOffer } = connectedPair({
      wrap: (inner) => ({
        publish: async (event) => {
          published.push(event)
          if (rejecting) throw new Error('relay said no')
          await inner.publish(event)
        },
        subscribe: (filters, onEvent, onEose) => inner.subscribe(filters, onEvent, onEose),
        close: () => inner.close(),
      }),
      onDiagnostic: (e) => seen.push(e),
    })
    await flush()
    const pc = factory.to(remote.pub)!
    answerOpeningOffer()
    await flush()
    bringUp(pc)

    rejecting = true
    const before = published.length
    toggle(mesh)
    await flush()

    // The offer that was rejected, and the one that went straight back out
    // after it - not a backoff step later, which for this peer is a minute.
    expect(published.length - before, 'a rejected signal was left to the backoff').toBeGreaterThanOrEqual(2)
    expect(seen).toContainEqual(expect.objectContaining({ kind: 'signal-publish-failed', device: remote.pub }))
    mesh.close()
  })

  it('BUG: a signal the connection would not take is reported rather than dropped', async () => {
    const seen: unknown[] = []
    const { mesh, factory, relay, local, remote, answerOpeningOffer } = connectedPair({ onDiagnostic: (e) => seen.push(e) })
    await flush()
    const pc = factory.to(remote.pub)!
    answerOpeningOffer()
    await flush()
    bringUp(pc)
    toggle(mesh)
    await flush()
    pc.failNextSetRemoteDescription = true

    relay.publish(
      wrapSignal({ type: 'answer', roomId: ROOM_ID, sdp: 'a description this session cannot have' }, { senderSk: remote.sk, recipientPubkey: local.pub }),
    )
    await flush()

    expect(seen).toContainEqual(expect.objectContaining({ kind: 'signal-handling-failed', device: remote.pub }))
    mesh.close()
  })
})

/**
 * The minimum capability gate S4 and S5 needed to reach a real connection.
 *
 * The roster reading here is deliberately the whole of it. §2.3's other half -
 * admitting a pair on the strength of a signature-valid signal carrying `gen`,
 * which covers the window where the roster is behind a far end's reload -
 * belongs to S6, along with the route-timer bypass.
 */
describe('call profile gate', () => {
  function profileView(participant: string, deviceKey: string, callProfile?: number): ParticipantView {
    const v: ParticipantView = { participant, devices: [deviceKey], tracks: [] }
    if (callProfile !== undefined) v.callProfiles = { [deviceKey]: callProfile }
    return v
  }

  it('stays on profile 1 unless this build and the far end both say profile 2', async () => {
    for (const [mine, theirs, wantSlots] of [
      [1, 2, false],
      [2, undefined, false],
      [2, 1, false],
      [2, 2, true],
    ] as const) {
      const session = new FakeSession()
      const factory = createFakeFactory()
      const local = device()
      const remote = device()
      const mesh = new Mesh({
        session,
        factory,
        localDevice: local.pub,
        localParticipant: device().pub,
        deviceSk: local.sk,
        transport: new SimTransport(new SimRelay()),
        roomId: ROOM_ID,
        callProfile: mine,
      })
      session.setViews([profileView(device().pub, remote.pub, theirs)])
      mesh.publish([{ kind: 'audio', id: 'mic-1' } as MediaStreamTrack])
      await settle()

      // Four fixed slots, or none at all: the whole of the difference between
      // the two profiles is visible in the first thing a connection does.
      const opened = factory.instances[0]!
      expect(opened.calls.some((c) => c.method === 'addTransceiver'), `${mine} -> ${theirs}`).toBe(wantSlots)
      mesh.close()
    }
  })

  it('retries a failed offer only while its call generation is current', async () => {
    vi.useFakeTimers()
    const session = new FakeSession()
    const local = device()
    const remote = device()
    const base = new SimTransport(new SimRelay())
    const offers: number[] = []
    const failures: Array<(error: Error) => void> = []
    const mesh = new Mesh({
      session,
      factory: createFakeFactory(),
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: {
        publish: (event) => {
          const signal = signals.unwrapSignal(event, { recipientSk: remote.sk, roomId: ROOM_ID })?.body
          if (signal?.type !== 'offer') return base.publish(event)
          offers.push(signal.gen!)
          return new Promise<void>((_, reject) => failures.push(reject))
        },
        subscribe: (filters, onEvent, onEose) => base.subscribe(filters, onEvent, onEose),
        close: () => base.close(),
      },
      roomId: ROOM_ID,
      callProfile: 2,
    })
    try {
      session.setViews([profileView(device().pub, remote.pub, 2)])
      mesh.publish([fakeTrack('audio', 'mic')])
      await vi.advanceTimersByTimeAsync(0)
      expect(offers).toEqual([1])

      mesh.rebuildConnections(remote.pub)
      await vi.advanceTimersByTimeAsync(0)
      expect(offers).toEqual([1, 2])

      failures[0]!(new Error('old offer publish timed out'))
      await flush()
      expect(offers).toEqual([1, 2])

      failures[1]!(new Error('current offer publish timed out'))
      await flush()
      expect(offers).toEqual([1, 2, 2])
    } finally {
      mesh.close()
      vi.useRealTimers()
    }
  })

  it('says nothing about a slot for a profile-1 peer', async () => {
    const seen: { role?: string }[] = []
    const session = new FakeSession()
    const factory = createFakeFactory()
    const local = device()
    const remote = device()
    const mesh = new Mesh({
      session,
      factory,
      localDevice: local.pub,
      localParticipant: device().pub,
      deviceSk: local.sk,
      transport: new SimTransport(new SimRelay()),
      roomId: ROOM_ID,
    })
    mesh.onRemoteTrack((t) => seen.push({ role: t.role }))
    session.setViews([view(device().pub, [remote.pub])])
    await settle()

    factory.instances[0]!.ontrack?.({ track: { id: 'x' } as MediaStreamTrack })
    expect(seen).toEqual([{ role: undefined }])
    mesh.close()
  })
})

/**
 * A far end that rebuilt its connection to this device and offers from the
 * new one, with nothing on the roster to say so.
 *
 * The 27 September 2026 call: a phone rejoined and offered from a fresh
 * connection. Android publishes no page session, so `#sessionChanged` saw no
 * change, the browser kept its old peer, and the offer landed on a
 * connection it did not belong to. Some people could no longer be heard at
 * all while they still heard everybody else.
 */
describe('Mesh and a far end that starts a new session', () => {
  function pairOfMeshes() {
    const relay = new SimRelay()
    const a = device()
    const b = device()
    const participantA = device().pub
    const participantB = device().pub
    const roster = [view(participantA, [a.pub]), view(participantB, [b.pub])]
    const factoryA = createFakeFactory({ structuredSdp: true })
    const sessionA = new FakeSession()
    const diagnostics: { kind: string; device: string; detail: string }[] = []
    const heardByA: MediaStreamTrack[] = []
    const meshA = new Mesh({
      session: sessionA,
      factory: factoryA,
      localDevice: a.pub,
      localParticipant: participantA,
      deviceSk: a.sk,
      transport: new SimTransport(relay),
      roomId: ROOM_ID,
      offerRetry: { intervalMs: 60_000, wedgeMs: 60_000 },
      onDiagnostic: (event) => diagnostics.push(event as never),
    })
    meshA.onRemoteTrack(({ track }) => heardByA.push(track))
    const micA = fakeTrack('audio')
    meshA.publish([micA])

    /** Device B, as a whole new client: the same key, a new connection, and
     *  no page session on the roster - which is what a phone looks like. */
    function joinB(kinds: ('audio' | 'video')[]) {
      const factory = createFakeFactory({ structuredSdp: true })
      const session = new FakeSession()
      const heard: MediaStreamTrack[] = []
      const mesh = new Mesh({
        session,
        factory,
        localDevice: b.pub,
        localParticipant: participantB,
        deviceSk: b.sk,
        transport: new SimTransport(relay),
        roomId: ROOM_ID,
        offerRetry: { intervalMs: 60_000, wedgeMs: 60_000 },
      })
      mesh.onRemoteTrack(({ track }) => heard.push(track))
      mesh.publish(kinds.map((kind) => fakeTrack(kind)))
      session.setViews(roster)
      return { mesh, factory, heard }
    }

    return { relay, a, b, roster, meshA, sessionA, factoryA, micA, diagnostics, heardByA, joinB }
  }

  /** What `pc` is negotiated to send and receive on its audio m-line. */
  function audioDirection(pc: FakeRTCPeerConnection): RTCRtpTransceiverDirection | null | undefined {
    return pc.getTransceivers().find((t) => t.kind === 'audio' && t.mid !== null)?.currentDirection
  }

  it('BUG: answers the new session from a new connection, carrying this side\'s microphone', async () => {
    const pair = pairOfMeshes()
    pair.sessionA.setViews(pair.roster)
    const first = pair.joinB(['audio'])
    await settle()
    await settle()
    const stale = pair.factoryA.instances[0]!
    expect(audioDirection(stale), 'the first session never negotiated').toBe('sendrecv')

    // B's connection is gone and B comes back on a new one - offering its
    // camera first this time, so the m-lines do not line up with the old.
    first.mesh.close()
    const second = pair.joinB(['video', 'audio'])
    await settle()
    await settle()
    await settle()

    expect(stale.closed, 'the stale connection was kept').toBe(true)
    expect(pair.factoryA.instances).toHaveLength(2)
    const fresh = pair.factoryA.instances[1]!
    expect(fresh.closed).toBe(false)
    expect(pair.diagnostics.filter((d) => d.kind === 'signal-handling-failed')).toEqual([])
    // Both directions: A sends its microphone to the new session, and B's
    // new connection is receiving it.
    expect(audioDirection(fresh)).toBe('sendrecv')
    const farPc = second.factory.instances[0]!
    expect(audioDirection(farPc)).toBe('sendrecv')
    expect(second.heard.some((t) => t.kind === 'audio')).toBe(true)
    // And A hears B's new microphone, reported against the same device so
    // everything the app keeps per person follows it.
    expect(pair.heardByA.filter((t) => t.kind === 'audio').length).toBeGreaterThanOrEqual(2)
    expect(pair.meshA.directPeers).toBe(1)
    second.mesh.close()
    pair.meshA.close()
  })

  it('meets a browser that walked its own route ladder while this side still thought the pair was up', async () => {
    const pair = pairOfMeshes()
    pair.sessionA.setViews(pair.roster)
    const b = pair.joinB(['audio'])
    await settle()
    await settle()
    const stale = pair.factoryA.instances[0]!
    stale.setConnectionState('connected')

    // B's side of the same pair never came up, as far as B could tell, so B
    // tears it down and offers again from a new connection on the next rung.
    // A's connection says nothing has happened, and A has no page session
    // change to go on either.
    b.factory.instances[0]!.setConnectionState('failed')
    await settle()
    await settle()
    await settle()

    expect(b.factory.instances.length).toBe(2)
    expect(stale.closed).toBe(true)
    expect(pair.factoryA.instances).toHaveLength(2)
    expect(audioDirection(pair.factoryA.instances[1]!)).toBe('sendrecv')
    expect(audioDirection(b.factory.instances[1]!)).toBe('sendrecv')
    expect(pair.diagnostics.filter((d) => d.kind === 'signal-handling-failed')).toEqual([])
    b.mesh.close()
    pair.meshA.close()
  })

  it('rebuilds once however many copies of the new session\'s offer arrive', async () => {
    const pair = pairOfMeshes()
    pair.sessionA.setViews(pair.roster)
    const first = pair.joinB(['audio'])
    await settle()
    await settle()
    first.mesh.close()
    const second = pair.joinB(['audio'])
    await settle()
    await settle()
    expect(pair.factoryA.instances).toHaveLength(2)

    // The far end's retries, re-read off its connection, and a late copy of
    // the offer from the session it has already closed.
    const farPc = second.factory.instances[0]!
    const farOffer = farPc.calls.filter((c) => c.method === 'setLocalDescription').map((c) => c.args[0] as RTCSessionDescriptionInit).find((d) => d.type === 'offer')!
    const oldOffer = first.factory.instances[0]!.calls.map((c) => c.args[0] as RTCSessionDescriptionInit | undefined).find((d) => d?.type === 'offer')!
    for (let copy = 0; copy < 5; copy++) {
      pair.relay.publish(wrapSignal({ type: 'offer', roomId: ROOM_ID, sdp: farOffer.sdp }, { senderSk: pair.b.sk, recipientPubkey: pair.a.pub }))
      await settle()
    }
    pair.relay.publish(wrapSignal({ type: 'offer', roomId: ROOM_ID, sdp: oldOffer.sdp }, { senderSk: pair.b.sk, recipientPubkey: pair.a.pub }))
    await settle()

    expect(pair.factoryA.instances, 'a copy cost another rebuild').toHaveLength(2)
    expect(pair.factoryA.instances[1]!.closed).toBe(false)
    expect(pair.diagnostics.filter((d) => d.kind === 'signal-handling-failed')).toEqual([])
    second.mesh.close()
    pair.meshA.close()
  })
})
