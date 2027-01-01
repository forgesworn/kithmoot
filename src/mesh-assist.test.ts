import { describe, it, expect, vi } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Mesh } from './mesh.js'
import type { MeshOptions, MeshSession, RouteView } from './mesh.js'
import { PeerRelay } from './peer-relay.js'
import { MAX_ASSISTED_PAIRS } from './peer-assist.js'
import { unwrapSignal, wrapSignal } from './signal.js'
import { createFakeFactory, fakeTrack } from '../test/fake-rtc.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import type { ParticipantView } from './session.js'
import type { AssistOffer } from './types.js'

function device(): { sk: Uint8Array; pub: string } {
  const sk = generateSecretKey()
  return { sk, pub: getPublicKey(sk) }
}

const ROOM_ID = 'room-6'

/** A volunteer's offer: publicly reachable, plenty of room. */
function offer(over: Partial<AssistOffer> = {}): AssistOffer {
  return {
    reachability: 'public',
    capacity: { uplinkBps: 100_000_000, peers: 2, perPeerBps: 600_000 },
    relaying: 0,
    maxRelayed: MAX_ASSISTED_PAIRS,
    ...over,
  }
}

class FakeSession implements MeshSession {
  call?: { id: string }
  #views: ParticipantView[] = []
  #listeners = new Set<(views: ParticipantView[]) => void>()

  participants(): ParticipantView[] {
    return this.#views
  }

  onChange(cb: (views: ParticipantView[]) => void): () => void {
    this.#listeners.add(cb)
    return () => this.#listeners.delete(cb)
  }

  setViews(views: ParticipantView[]): void {
    this.#views = views
    for (const listener of this.#listeners) listener(views)
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** One person, one device, optionally volunteering. */
function person(pub: string, assist?: AssistOffer): ParticipantView {
  const view: ParticipantView = { participant: `p-${pub.slice(0, 8)}`, devices: [pub], tracks: [] }
  if (assist) view.assist = [{ ...assist, device: pub }]
  return view
}

interface Harness {
  mesh: Mesh
  session: FakeSession
  relay: SimRelay
  factory: ReturnType<typeof createFakeFactory>
  local: { sk: Uint8Array; pub: string }
  routes: Array<{ device: string; route: RouteView }>
  /** Report a connection state for the connection currently open to `device`. */
  state(device: string, state: RTCPeerConnectionState): void
  /** Everything this mesh has published, decoded far enough to assert on. */
  close(): void
}

function harness(over: Partial<MeshOptions> = {}): Harness {
  const session = new FakeSession()
  const factory = createFakeFactory()
  const relay = new SimRelay()
  const local = device()
  const routes: Array<{ device: string; route: RouteView }> = []

  const mesh = new Mesh({
    session,
    factory,
    localDevice: local.pub,
    localParticipant: device().pub,
    deviceSk: local.sk,
    transport: new SimTransport(relay),
    roomId: ROOM_ID,
    // Long enough that no test is racing a timer it did not ask for.
    routeTimeoutMs: 60_000,
    // This harness exercises an already verified media integration. The
    // production default deliberately does not opt in to server forwarding.
    forwarderMedia: () => true,
    forwarderMediaPipeline: { rekey: () => true, protectSender: () => true, protectReceiver: () => true },
    onRoute: (d, route) => routes.push({ device: d, route }),
    ...over,
  })

  return {
    mesh,
    session,
    relay,
    factory,
    local,
    routes,
    state(target, state) {
      const pc = factory.to(target)
      if (!pc) throw new Error(`no open connection to ${target.slice(0, 8)}`)
      pc.connectionState = state
      pc.onconnectionstatechange?.()
    },
    close: () => mesh.close(),
  }
}

/** The assist signals this mesh has published, newest last. */
function assistSignals(relay: SimRelay, recipientSk: Uint8Array): Array<{ assist?: string; accept?: boolean }> {
  const out: Array<{ assist?: string; accept?: boolean }> = []
  for (const event of relay.published) {
    // Decoded through the real unwrap, so a test cannot pass on a signal a
    // real recipient would reject.
    const unwrapped = unwrap(event, recipientSk)
    if (unwrapped?.body.type === 'assist') out.push({ assist: unwrapped.body.assist, accept: unwrapped.body.accept })
  }
  return out
}

function unwrap(event: Parameters<typeof unwrapSignal>[0], sk: Uint8Array) {
  return unwrapSignal(event, { recipientSk: sk, roomId: ROOM_ID })
}


describe('the route ladder', () => {
  it('starts direct, and stays there while direct works', async () => {
    const h = harness()
    const remote = device()
    h.session.setViews([person(remote.pub)])
    await settle()

    expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', endpoint: remote.pub })
    // The connection was asked for on the direct rung, which is what lets an
    // app keep TURN out of the ICE list until it is actually needed.
    expect(h.factory.to(remote.pub)?.context?.tier).toBe('direct')
    h.close()
  })

  it('tries a volunteer before a forwarder, and a forwarder before TURN', async () => {
    const volunteer = device()
    const remote = device()
    const forwarder = device()
    const h = harness({ forwarders: [{ url: 'wss://relay.example', pubkey: forwarder.pub }] })

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')

    // The direct connection to `remote` gives up.
    h.state(remote.pub, 'failed')
    await settle()

    expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'assist', endpoint: volunteer.pub })
    // ...and no forwarder was promoted on the way past it.
    expect(h.mesh.forwarding).toBe('off')
    h.close()
  })

  it('asks the volunteer, by name, over the ordinary signalling path', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()

    expect(assistSignals(h.relay, volunteer.sk)).toEqual([{ assist: remote.pub, accept: undefined }])
    h.close()
  })

  it('opens no second connection to the volunteer, because it already has one', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')
    const before = h.factory.instances.length

    h.state(remote.pub, 'failed')
    await settle()

    // Assist reuses the connection to a publicly reachable member. A second
    // one would glare with the first, since politeness is decided per device
    // pair and both would be the same pair.
    expect(h.factory.instances.length).toBe(before)
    expect(h.mesh.directPeers).toBe(1)
    h.close()
  })

  it('will not route through a volunteer it cannot reach itself', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    // Never connected to the volunteer, so it cannot carry anything for us.
    h.state(remote.pub, 'failed')
    await settle()

    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
    h.close()
  })

  it('will not route through a volunteer behind a NAT', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(volunteer.pub, offer({ reachability: 'nat' })), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()

    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
    h.close()
  })

  it('falls to a forwarder when nobody is volunteering', async () => {
    const remote = device()
    const forwarder = device()
    const h = harness({ forwarders: [{ url: 'wss://relay.example', pubkey: forwarder.pub }] })

    h.session.setViews([person(remote.pub)])
    await settle()
    h.state(remote.pub, 'failed')
    await settle()

    expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'forwarder', endpoint: forwarder.pub })
    expect(h.mesh.forwarding).toBe('trying')
    h.close()
  })

  it('falls to TURN only when nothing else is left, and asks for it by name', async () => {
    const remote = device()
    const h = harness()

    h.session.setViews([person(remote.pub)])
    await settle()
    h.state(remote.pub, 'failed')
    await settle()

    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
    // The rung is passed to the factory, which is the only way an app can
    // hand ICE the TURN credentials at the last rung and not before.
    expect(h.factory.to(remote.pub)?.context?.tier).toBe('turn')
    h.close()
  })

  it('gives up honestly when TURN fails too, and does not take the room with it', async () => {
    const remote = device()
    const other = device()
    const h = harness()

    h.session.setViews([person(remote.pub), person(other.pub)])
    await settle()
    h.state(other.pub, 'connected')

    h.state(remote.pub, 'failed')
    await settle()
    h.state(remote.pub, 'failed')
    await settle()

    expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
    expect(h.routes.at(-1)).toMatchObject({ device: remote.pub, route: { exhausted: true } })
    // The other person is still perfectly well connected.
    expect(h.mesh.routes.get(other.pub)).toMatchObject({ tier: 'direct', connected: true })
    h.close()
  })

  it('marks a route connected only when the connection says so', async () => {
    const remote = device()
    const h = harness()
    h.session.setViews([person(remote.pub)])
    await settle()

    expect(h.mesh.routes.get(remote.pub)?.connected).toBe(false)
    h.state(remote.pub, 'connected')
    expect(h.mesh.routes.get(remote.pub)?.connected).toBe(true)
    h.close()
  })

  it('drops the route when the device leaves the room', async () => {
    const remote = device()
    const h = harness()
    h.session.setViews([person(remote.pub)])
    await settle()
    h.session.setViews([])
    await settle()

    expect(h.mesh.routes.size).toBe(0)
    h.close()
  })
})

describe('a volunteer vanishing mid-call', () => {
  it('falls to another volunteer, and the room does not notice', async () => {
    const first = device()
    const second = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(first.pub, offer()), person(second.pub, offer()), person(remote.pub)])
    await settle()
    h.state(first.pub, 'connected')
    h.state(second.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()

    const chosen = h.mesh.routes.get(remote.pub)!.endpoint
    expect([first.pub, second.pub]).toContain(chosen)

    // They close their laptop. The roster is what says so.
    const left = chosen === first.pub ? second : first
    h.session.setViews([person(left.pub, offer()), person(remote.pub)])
    await settle()

    const route = h.mesh.routes.get(remote.pub)!
    expect(route.tier).toBe('assist')
    expect(route.endpoint).toBe(left.pub)
    h.close()
  })

  it('falls all the way to TURN when the last volunteer goes', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()
    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('assist')

    h.session.setViews([person(remote.pub)])
    await settle()

    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
    // Never a dropped room: there is still a connection being attempted.
    expect(h.factory.to(remote.pub)).toBeDefined()
    h.close()
  })

  it('falls onwards when the volunteer merely withdraws its offer', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()
    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('assist')

    // Same person, same device, still in the room - they have simply stopped
    // giving their bandwidth away, which they are entitled to do mid-call.
    h.session.setViews([person(volunteer.pub), person(remote.pub)])
    await settle()

    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
    h.close()
  })

  it('falls onwards when the connection to the volunteer itself dies', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()
    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('assist')

    h.state(volunteer.pub, 'failed')
    await settle()
    // A first failure on a connection that was up is a blip until proven
    // otherwise: the peer restarts ICE and the pair stays on the volunteer.
    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('assist')

    h.state(volunteer.pub, 'failed')
    await settle()

    // Both the volunteer and the person they were carrying move on.
    expect(h.mesh.routes.get(remote.pub)?.tier).not.toBe('assist')
    h.close()
  })

  it('never tries the same volunteer twice for one pair', async () => {
    const first = device()
    const second = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(first.pub, offer()), person(second.pub, offer()), person(remote.pub)])
    await settle()
    h.state(first.pub, 'connected')
    h.state(second.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()

    const tried: string[] = [h.mesh.routes.get(remote.pub)!.endpoint]
    // The chosen volunteer refuses. Both ends of the pair hear the same
    // refusal, so both fall to the same next volunteer.
    const refuse = (from: { sk: Uint8Array; pub: string }): void => {
      h.relay.publish(
        wrapSignal(
          { type: 'assist', roomId: ROOM_ID, assist: remote.pub, accept: false },
          { senderSk: from.sk, recipientPubkey: h.local.pub },
        ),
      )
    }
    refuse(tried[0] === first.pub ? first : second)
    await settle()

    const next = h.mesh.routes.get(remote.pub)!
    expect(next.tier).toBe('assist')
    expect(tried).not.toContain(next.endpoint)
    h.close()
  })

  it('runs out of volunteers rather than cycling through them for ever', async () => {
    const first = device()
    const second = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(first.pub, offer()), person(second.pub, offer()), person(remote.pub)])
    await settle()
    h.state(first.pub, 'connected')
    h.state(second.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()

    for (const who of [first, second]) {
      const current = h.mesh.routes.get(remote.pub)!.endpoint
      const refuser = current === first.pub ? first : second
      void who
      h.relay.publish(
        wrapSignal(
          { type: 'assist', roomId: ROOM_ID, assist: remote.pub, accept: false },
          { senderSk: refuser.sk, recipientPubkey: h.local.pub },
        ),
      )
      await settle()
    }

    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
    h.close()
  })

  it('takes yes for an answer', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()

    h.relay.publish(
      wrapSignal(
        { type: 'assist', roomId: ROOM_ID, assist: remote.pub, accept: true },
        { senderSk: volunteer.sk, recipientPubkey: h.local.pub },
      ),
    )
    await settle()

    expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'assist', connected: true })
    h.close()
  })
})

describe('being the volunteer', () => {
  function ask(h: Harness, from: { sk: Uint8Array; pub: string }, far: string): void {
    h.relay.publish(
      wrapSignal({ type: 'assist', roomId: ROOM_ID, assist: far }, { senderSk: from.sk, recipientPubkey: h.local.pub }),
    )
  }

  it('refuses when this device never volunteered', async () => {
    const a = device()
    const b = device()
    const h = harness()
    h.session.setViews([person(a.pub), person(b.pub)])
    await settle()
    h.state(a.pub, 'connected')
    h.state(b.pub, 'connected')

    ask(h, a, b.pub)
    await settle()

    // Refused, and said so - the asker's alternative is waiting out a timeout.
    expect(assistSignals(h.relay, a.sk).at(-1)).toEqual({ assist: b.pub, accept: false })
    h.close()
  })

  it('refuses when this device is not currently advertising an offer', async () => {
    const a = device()
    const b = device()
    const relay = new PeerRelay()
    const h = harness({ relay, offering: () => false })
    h.session.setViews([person(a.pub), person(b.pub)])
    await settle()
    h.state(a.pub, 'connected')
    h.state(b.pub, 'connected')

    ask(h, a, b.pub)
    await settle()

    // Being asked is not consent. A device that has withdrawn its offer - or
    // never made one - must not be talked into spending its bandwidth.
    expect(assistSignals(h.relay, a.sk).at(-1)).toEqual({ assist: b.pub, accept: false })
    expect(relay.relaying).toBe(0)
    h.close()
  })

  it('carries a pair it is connected to both ends of', async () => {
    const a = device()
    const b = device()
    const relay = new PeerRelay()
    const started: string[] = []
    const h = harness({ relay, onRelayStart: (pair) => started.push(pair.key) })

    h.session.setViews([person(a.pub), person(b.pub)])
    await settle()
    h.state(a.pub, 'connected')
    h.state(b.pub, 'connected')

    ask(h, a, b.pub)
    await settle()

    expect(assistSignals(h.relay, a.sk).at(-1)).toEqual({ assist: b.pub, accept: true })
    expect(relay.relaying).toBe(1)
    expect(started).toHaveLength(1)
    expect(h.mesh.relaying).toBe(1)
    h.close()
  })

  it('refuses a pair it cannot reach both ends of', async () => {
    const a = device()
    const b = device()
    const h = harness({ relay: new PeerRelay() })

    h.session.setViews([person(a.pub), person(b.pub)])
    await settle()
    h.state(a.pub, 'connected')
    // b never connected.

    ask(h, a, b.pub)
    await settle()
    expect(assistSignals(h.relay, a.sk).at(-1)).toEqual({ assist: b.pub, accept: false })
    h.close()
  })

  it('refuses a pair naming somebody who is not in the room', async () => {
    const a = device()
    const stranger = device()
    const h = harness({ relay: new PeerRelay() })

    h.session.setViews([person(a.pub)])
    await settle()
    h.state(a.pub, 'connected')

    ask(h, a, stranger.pub)
    await settle()
    expect(assistSignals(h.relay, a.sk).at(-1)).toEqual({ assist: stranger.pub, accept: false })
    h.close()
  })

  it('refuses past the cap, so volunteering never ruins its own call', async () => {
    const people = Array.from({ length: MAX_ASSISTED_PAIRS * 2 + 2 }, () => device())
    const relay = new PeerRelay()
    const h = harness({ relay })

    h.session.setViews(people.map((p) => person(p.pub)))
    await settle()
    for (const p of people) h.state(p.pub, 'connected')

    for (let i = 0; i < MAX_ASSISTED_PAIRS; i += 1) ask(h, people[i * 2]!, people[i * 2 + 1]!.pub)
    await settle()
    expect(relay.relaying).toBe(MAX_ASSISTED_PAIRS)

    const overflowA = people.at(-2)!
    ask(h, overflowA, people.at(-1)!.pub)
    await settle()

    expect(assistSignals(h.relay, overflowA.sk).at(-1)).toMatchObject({ accept: false })
    expect(relay.relaying).toBe(MAX_ASSISTED_PAIRS)
    h.close()
  })

  it('stops carrying a pair when one of its ends leaves', async () => {
    const a = device()
    const b = device()
    const relay = new PeerRelay()
    const stopped: string[] = []
    const h = harness({ relay, onRelayStop: (pair) => stopped.push(pair.key) })

    h.session.setViews([person(a.pub), person(b.pub)])
    await settle()
    h.state(a.pub, 'connected')
    h.state(b.pub, 'connected')
    ask(h, a, b.pub)
    await settle()
    expect(relay.relaying).toBe(1)

    h.session.setViews([person(a.pub)])
    await settle()

    expect(relay.relaying).toBe(0)
    expect(stopped).toHaveLength(1)
    h.close()
  })

  it('stops carrying everything when the mesh closes', async () => {
    const a = device()
    const b = device()
    const relay = new PeerRelay()
    const h = harness({ relay })

    h.session.setViews([person(a.pub), person(b.pub)])
    await settle()
    h.state(a.pub, 'connected')
    h.state(b.pub, 'connected')
    ask(h, a, b.pub)
    await settle()

    h.close()
    expect(relay.relaying).toBe(0)
  })
})

describe('attribution through a volunteer', () => {
  it('credits relayed media to whoever the roster says published it', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    const views: ParticipantView[] = [
      person(volunteer.pub, offer()),
      { ...person(remote.pub), tracks: [{ trackId: 'cam-remote', role: 'camera', device: remote.pub }] },
    ]
    h.session.setViews(views)
    await settle()
    h.state(volunteer.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()
    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('assist')

    const seen: Array<{ participant: string; device: string; via: string }> = []
    h.mesh.onRemoteTrack(({ participant, device: d, via }) => seen.push({ participant, device: d, via }))

    // The volunteer's connection delivers a track the roster says belongs to
    // the person it is carrying.
    const pc = h.factory.to(volunteer.pub)!
    pc.ontrack?.({ track: { id: 'cam-remote' } as MediaStreamTrack })

    expect(seen).toEqual([{ participant: `p-${remote.pub.slice(0, 8)}`, device: remote.pub, via: 'assist' }])
    h.close()
  })

  it('still credits the volunteer with its own media on the same connection', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness()

    h.session.setViews([
      { ...person(volunteer.pub, offer()), tracks: [{ trackId: 'cam-vol', role: 'camera', device: volunteer.pub }] },
      person(remote.pub),
    ])
    await settle()
    h.state(volunteer.pub, 'connected')

    const seen: string[] = []
    h.mesh.onRemoteTrack(({ device: d, via }) => seen.push(`${d.slice(0, 8)}:${via}`))
    h.factory.to(volunteer.pub)!.ontrack?.({ track: { id: 'cam-vol' } as MediaStreamTrack })

    expect(seen).toEqual([`${volunteer.pub.slice(0, 8)}:direct`])
    h.close()
  })
})

describe('peer assist can be turned off entirely', () => {
  it('skips straight past a willing volunteer when the room says not to', async () => {
    const volunteer = device()
    const remote = device()
    const h = harness({ assist: () => false })

    h.session.setViews([person(volunteer.pub, offer()), person(remote.pub)])
    await settle()
    h.state(volunteer.pub, 'connected')
    h.state(remote.pub, 'failed')
    await settle()

    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
    h.close()
  })
})

describe('the route timeout', () => {
  it('moves on when a rung neither connects nor fails', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ routeTimeoutMs: 1_000 })
      h.session.setViews([person(remote.pub)])
      h.mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
      // A candidate pair that sits in `checking` for ever reports nothing at
      // all, which is exactly the case ICE will not tell us about.
      vi.advanceTimersByTime(1_500)

      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  /** A direct rung with a negotiation under way: a camera to send, one open
   *  connection, and the long budget far away. */
  async function checking(over: Partial<MeshOptions> = {}, remote = device()) {
    const h = harness({ routeTimeoutMs: 10_000, directCheckTimeoutMs: 1_000, ...over })
    h.session.setViews([person(remote.pub)])
    h.mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
    await vi.advanceTimersByTimeAsync(0)
    return { h, remote, direct: h.factory.to(remote.pub)! }
  }

  it.each([true, false])('skips the empty direct offer only with a usable relay (ready %s)', async ready => {
    vi.useFakeTimers()
    try {
      const { h, remote, direct } = await checking()
      Object.assign(h.factory, { relayAvailable: () => ready })
      Object.assign(direct, { iceGatheringState: 'complete' })
      direct.onicecandidate?.({ candidate: null })
      await vi.advanceTimersByTimeAsync(10)
      expect(direct.closed).toBe(ready)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe(ready ? 'turn' : 'direct')
      h.close()
    } finally { vi.useRealTimers() }
  })

  it('keeps checking a direct offer that did gather candidates', async () => {
    vi.useFakeTimers()
    try {
      const { h, direct } = await checking()
      Object.assign(h.factory, { relayAvailable: () => true })
      direct.emitCandidate()
      Object.assign(direct, { iceGatheringState: 'complete' })
      direct.onicecandidate?.({ candidate: null })
      await vi.advanceTimersByTimeAsync(10)
      expect(direct.closed).toBe(false)
      h.close()
    } finally { vi.useRealTimers() }
  })

  it.each([true, false])('budgets a negotiated pair stuck in new only when a relay is ready (%s)', async ready => {
    vi.useFakeTimers()
    try {
      const { h, remote, direct } = await checking()
      Object.assign(h.factory, { relayAvailable: () => ready })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(direct.closed, 'no answer yet').toBe(false)
      h.relay.publish(wrapSignal({ type: 'answer', roomId: ROOM_ID, sdp: 'v=0 answer' },
        { senderSk: remote.sk, recipientPubkey: h.local.pub }))
      await vi.advanceTimersByTimeAsync(1_500)
      expect(direct.closed).toBe(ready)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe(ready ? 'turn' : 'direct')
      h.mesh.close()
    } finally { vi.useRealTimers() }
  })

  it('BUG: moves to TURN soon after direct checks start and find nothing, not ten seconds after the offer', async () => {
    // Measured in an emulated NAT matrix: a pair behind a symmetric NAT sat
    // in `checking` on the direct rung until the route timeout, so every
    // call that needed the relay took nearly twelve seconds to join, while
    // every direct pair had connected 0.6 s after its checks began.
    vi.useFakeTimers()
    try {
      const { h, remote, direct } = await checking()
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(1_500)

      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: false })
      expect(direct.closed).toBe(true)
      expect(h.factory.to(remote.pub)?.context?.tier).toBe('turn')
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays direct when the checks connect inside their budget', async () => {
    vi.useFakeTimers()
    try {
      const { h, remote, direct } = await checking()
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(600)
      h.state(remote.pub, 'connected')
      await vi.advanceTimersByTimeAsync(15_000)

      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', connected: true })
      expect(h.factory.to(remote.pub)).toBe(direct)
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives a negotiation that never reaches the checks the whole route timeout', async () => {
    // A lost description is not evidence about the path: nothing has been
    // tried yet, so only the long budget applies.
    vi.useFakeTimers()
    try {
      const { h, remote } = await checking()
      await vi.advanceTimersByTimeAsync(9_000)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('direct')
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the checking clock again when a late candidate arrives', async () => {
    vi.useFakeTimers()
    try {
      const { h, remote } = await checking()
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(800)
      const candidate = JSON.stringify({ candidate: 'candidate:2 1 udp 1686052607 198.51.100.7 40000 typ srflx', sdpMid: '0', sdpMLineIndex: 0 })
      h.relay.publish(wrapSignal({ type: 'ice', roomId: ROOM_ID, candidate }, { senderSk: remote.sk, recipientPubkey: h.local.pub }))
      await vi.advanceTimersByTimeAsync(800)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('direct')
      await vi.advanceTimersByTimeAsync(500)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not shorten the TURN rung', async () => {
    vi.useFakeTimers()
    try {
      const { h, remote } = await checking({ turnRouteTimeoutMs: 20_000 })
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: a new relay login just before the TURN deadline keeps the connection it landed on', async () => {
    // Measured between a browser and the Android client: the login arrived
    // a third of a second before the deadline, the connection closed anyway,
    // and the offer the far end then made on it was never answered.
    vi.useFakeTimers()
    try {
      // The side with the lower key gives way when offers cross. This side
      // has one out already, so only then does it owe the far end an answer.
      const a = device(), b = device()
      const local = a.pub < b.pub ? a : b
      const remote = local === a ? b : a
      const { h } = await checking({ turnRouteTimeoutMs: 20_000, localDevice: local.pub, deviceSk: local.sk }, remote)
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(1_000)
      const relayed = h.factory.to(remote.pub)!
      expect(relayed.context?.tier).toBe('turn')
      const opened = h.factory.instances.length

      await vi.advanceTimersByTimeAsync(19_900)
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(true)
      await vi.advanceTimersByTimeAsync(200)
      expect(relayed.closed).toBe(false)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: false, connected: false })

      h.relay.publish(wrapSignal({ type: 'offer', roomId: ROOM_ID, sdp: 'v=0 offer', tier: 'turn', seq: 1 },
        { senderSk: remote.sk, recipientPubkey: local.pub }))
      await vi.advanceTimersByTimeAsync(500)
      const answers = h.relay.published.map(event => unwrap(event, remote.sk)?.body).filter(body => body?.type === 'answer')
      expect(answers).toContainEqual(expect.objectContaining({ re: 1 }))
      expect(h.factory.to(remote.pub)).toBe(relayed)
      expect(h.factory.instances.length).toBe(opened)

      // One fresh timeout from the login, and no more: 19.9 s, then 20.1 s.
      await vi.advanceTimersByTimeAsync(19_200)
      expect(relayed.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      expect(relayed.closed).toBe(true)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not extend the TURN rung for a relay that is only announced', async () => {
    vi.useFakeTimers()
    try {
      const { h, remote } = await checking({ turnRouteTimeoutMs: 20_000 })
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(1_000)
      const relayed = h.factory.to(remote.pub)!
      expect(relayed.context?.tier).toBe('turn')

      await vi.advanceTimersByTimeAsync(19_900)
      expect(h.mesh.retryExhausted()).toBe(false)
      expect(relayed.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      expect(relayed.closed).toBe(true)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves a connected TURN pair alone when a new relay login arrives', async () => {
    vi.useFakeTimers()
    try {
      const { h, remote } = await checking({ turnRouteTimeoutMs: 5_000 })
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(1_000)
      const relayed = h.factory.to(remote.pub)!
      expect(relayed.context?.tier).toBe('turn')
      h.state(remote.pub, 'connected')
      await vi.advanceTimersByTimeAsync(0)
      const opened = h.factory.instances.length
      const calls = relayed.calls.length

      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(relayed.calls.length).toBe(calls)
      // Nor was a clock started that would close it a TURN timeout later.
      await vi.advanceTimersByTimeAsync(5_500)
      expect(h.factory.to(remote.pub)).toBe(relayed)
      expect(h.factory.instances.length).toBe(opened)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', connected: true })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not move the direct deadline when a new relay login arrives', async () => {
    vi.useFakeTimers()
    try {
      const { h, remote } = await checking()
      await vi.advanceTimersByTimeAsync(9_900)
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(false)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('direct')
      await vi.advanceTimersByTimeAsync(200)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start a clock on an idle TURN pair when a new relay login arrives', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ initialTier: 'turn', turnRouteTimeoutMs: 1_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      const idle = h.factory.to(remote.pub)!
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(false)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.factory.to(remote.pub)).toBe(idle)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('extends a TURN attempt once, however often a relay arrives, and the next attempt once again', async () => {
    vi.useFakeTimers()
    try {
      const { h, remote } = await checking({ turnRouteTimeoutMs: 20_000, exhaustedRetryMs: 1_000 })
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(1_000)
      const relayed = h.factory.to(remote.pub)!
      expect(relayed.context?.tier).toBe('turn')

      await vi.advanceTimersByTimeAsync(15_000)
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(true)
      // A relay that went and came back is new again. The deadline is not.
      await vi.advanceTimersByTimeAsync(15_000)
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(false)
      await vi.advanceTimersByTimeAsync(4_900)
      expect(relayed.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      expect(relayed.closed).toBe(true)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      // A resting pair is neither extended nor woken by this.
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(false)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })

      await vi.advanceTimersByTimeAsync(1_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.state(remote.pub, 'connecting')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: false })
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(true)
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(false)
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('extends only the device whose connection took the relay', async () => {
    vi.useFakeTimers()
    try {
      const took = device(), without = device(), resting = device()
      const h = harness({ turnRouteTimeoutMs: 20_000, exhaustedRetryMs: 300_000 })
      h.session.setViews([person(took.pub), person(without.pub), person(resting.pub)])
      h.mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
      await vi.advanceTimersByTimeAsync(0)
      for (const pub of [took.pub, without.pub, resting.pub, resting.pub]) {
        h.state(pub, 'failed')
        await vi.advanceTimersByTimeAsync(0)
      }
      const extended = h.factory.to(took.pub)!, other = h.factory.to(without.pub)!
      expect(extended.context?.tier).toBe('turn')
      expect(other.context?.tier).toBe('turn')
      expect(h.mesh.routes.get(resting.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      const opened = h.factory.instances.length

      await vi.advanceTimersByTimeAsync(15_000)
      expect(h.mesh.extendTurnAttempt(took.pub)).toBe(true)
      await vi.advanceTimersByTimeAsync(4_900)
      expect(other.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      // The other pair keeps the deadline it had.
      expect(other.closed).toBe(true)
      expect(h.mesh.routes.get(without.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      expect(extended.closed).toBe(false)
      expect(h.mesh.routes.get(took.pub)).toMatchObject({ tier: 'turn', exhausted: false })
      expect(h.mesh.routes.get(resting.pub)).toMatchObject({ tier: 'turn', exhausted: true })

      await vi.advanceTimersByTimeAsync(14_800)
      expect(extended.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      expect(extended.closed).toBe(true)
      // Nobody was given a new connection along the way.
      expect(h.factory.instances.length).toBe(opened)
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('after the ladder runs out', () => {
  it('BUG: tries again from the top after a rest, rather than staying dark for the rest of the call', async () => {
    // Exhaustion used to be final. A pair that lost every rung in one bad
    // minute - a phone through a dead spot, a router rebooting - was lost
    // for the rest of the call, however long, until one side rejoined. In a
    // room that stays open for days, that is a tile gone blank for good.
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 1_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      const before = h.factory.instances.length

      await vi.advanceTimersByTimeAsync(1_500)

      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false, connected: false })
      expect(h.routes.at(-1)).toMatchObject({ device: remote.pub, route: { tier: 'direct', exhausted: false } })
      // A fresh connection, on the first rung, not a revival of the dead one.
      expect(h.factory.instances.length).toBe(before + 1)
      expect(h.factory.to(remote.pub)?.context?.tier).toBe('direct')
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: starts a resting pair again when a relay login arrives, without lengthening its next rest', async () => {
    // Measured on a loaded machine: a call with no relay ran out of rungs,
    // then its owner paired a relay in the open room. The login was installed
    // on connections the ladder had already closed, so nothing moved until
    // the rest ended half a minute later.
    vi.useFakeTimers()
    try {
      const remote = device(), other = device()
      const h = harness({ exhaustedRetryMs: 30_000 })
      h.session.setViews([person(remote.pub), person(other.pub)])
      await vi.advanceTimersByTimeAsync(0)
      const climbing = h.factory.to(other.pub)!
      const exhaust = async () => {
        for (let rung = 0; rung < 2; rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      }
      await exhaust()
      const before = h.factory.instances.length

      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false, connected: false })
      expect(h.factory.instances.length).toBe(before + 1)
      expect(h.factory.to(remote.pub)?.context?.tier).toBe('direct')
      // A pair that is still climbing keeps the connection it has.
      expect(climbing.closed).toBe(false)
      expect(h.factory.to(other.pub)).toBe(climbing)
      // The rest that was cut short does not start the pair a second time.
      await vi.advanceTimersByTimeAsync(31_000)
      expect(h.factory.instances.length).toBe(before + 1)
      expect(h.mesh.retryExhausted()).toBe(false)

      // The early attempt outlived the rest it cut short, so failing now
      // goes again at once, as that rest's own timer would have.
      const announced = h.routes.length
      for (let rung = 0; rung < 2; rung++) {
        h.state(remote.pub, 'failed')
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(h.routes.slice(announced).some(r => r.route.exhausted)).toBe(true)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: an early start does not move the wake the far end is resting towards', async () => {
    // Found in review. Two ordinary ends only meet when they wake together:
    // a resting pair takes the far end's offer late in its first rest and
    // never in a later one. A login that reached this device alone started
    // its pair early, the attempt failed against a far end still resting,
    // and this device then rested in full from that moment: a fixed step
    // behind the far end, with no overlap, for as long as both stayed.
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 30_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      // Judged by what was announced: a rest of nothing is over in the same tick.
      const exhaust = async () => {
        const from = h.routes.length
        const ranOut = () => h.routes.slice(from).some(r => r.route.exhausted)
        for (let rung = 0; rung < 3 && !ranOut(); rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(ranOut()).toBe(true)
      }
      await exhaust()
      await vi.advanceTimersByTimeAsync(30_000)
      // The second rest: a minute, which the far end is sitting out too.
      await exhaust()

      await vi.advanceTimersByTimeAsync(20_000)
      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      await exhaust()
      // Forty seconds of that minute are left, and that is what it rests.
      await vi.advanceTimersByTimeAsync(39_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })

      // That wake was the counted one, so the next rest is two minutes.
      await exhaust()
      await vi.advanceTimersByTimeAsync(119_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: an early start still running at the wake goes again at once and keeps the step', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 30_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      // Judged by what was announced: a rest of nothing is over in the same tick.
      const exhaust = async () => {
        const from = h.routes.length
        const ranOut = () => h.routes.slice(from).some(r => r.route.exhausted)
        for (let rung = 0; rung < 3 && !ranOut(); rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(ranOut()).toBe(true)
      }
      await exhaust()
      await vi.advanceTimersByTimeAsync(30_000)
      await exhaust()

      // Ten seconds before the minute is up, and still trying five after.
      await vi.advanceTimersByTimeAsync(50_000)
      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: false })
      // The far end woke five seconds ago and is trying now. Join it.
      await exhaust()
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })

      // Five seconds late into the attempt, so five off the two minutes:
      // both ends wake together again.
      await exhaust()
      await vi.advanceTimersByTimeAsync(114_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })

      // The lateness is spent once. The rest after that is the full four minutes.
      await exhaust()
      await vi.advanceTimersByTimeAsync(238_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('an early start given a fresh TURN timeout by a new relay login keeps the step', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 30_000, routeTimeoutMs: 10_000, turnRouteTimeoutMs: 20_000 })
      h.session.setViews([person(remote.pub)])
      h.mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
      await vi.advanceTimersByTimeAsync(0)
      // Judged by what was announced: a rest of nothing is over in the same tick.
      const exhaust = async () => {
        const from = h.routes.length
        const ranOut = () => h.routes.slice(from).some(r => r.route.exhausted)
        for (let rung = 0; rung < 3 && !ranOut(); rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(ranOut()).toBe(true)
      }
      await exhaust()
      await vi.advanceTimersByTimeAsync(30_000)
      await exhaust()

      // Five seconds before the minute is up it starts early and reaches
      // TURN, whose deadline is then fifteen seconds after the shared wake.
      await vi.advanceTimersByTimeAsync(55_000)
      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: false })
      await vi.advanceTimersByTimeAsync(19_900)
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(true)
      await vi.advanceTimersByTimeAsync(200)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: false })
      // A second arrival would carry it past the far end's next step.
      expect(h.mesh.extendTurnAttempt(remote.pub)).toBe(false)

      // It gives up 34.9 s after the wake, and goes again at once.
      const announced = h.routes.length
      await vi.advanceTimersByTimeAsync(19_900)
      expect(h.routes.slice(announced).some(r => r.route.exhausted)).toBe(true)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })

      // All 34.9 s come off the two minutes, so both ends wake together.
      await exhaust()
      await vi.advanceTimersByTimeAsync(84_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: an early start the far end would take up is the retry both ends count', async () => {
    // Found in review. Late in its first rest a pair takes the far end's
    // offer and counts that as the retry. An early start then is such an
    // offer to the far end, so this end counts it too. Uncounted, it went
    // back to the old wake while the far end rested in full: a rest apart.
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 30_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      // Judged by what was announced: a rest of nothing is over in the same tick.
      const exhaust = async () => {
        const from = h.routes.length
        const ranOut = () => h.routes.slice(from).some(r => r.route.exhausted)
        for (let rung = 0; rung < 3 && !ranOut(); rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(ranOut()).toBe(true)
      }
      await exhaust()
      await vi.advanceTimersByTimeAsync(25_000)
      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)

      await exhaust()
      // Not the five seconds left of the first rest: a minute from here.
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(48_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: standing down during an early start forgets the rest it cut short', async () => {
    // Found in review. The old wake said nothing by the time this page spoke
    // for the device again, yet it made two rests in a row nothing at all.
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 30_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      // Judged by what was announced: a rest of nothing is over in the same tick.
      const exhaust = async () => {
        const from = h.routes.length
        const ranOut = () => h.routes.slice(from).some(r => r.route.exhausted)
        for (let rung = 0; rung < 3 && !ranOut(); rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(ranOut()).toBe(true)
      }
      await exhaust()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      h.mesh.standDown()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      h.mesh.standUp()
      await vi.advanceTimersByTimeAsync(0)

      await exhaust()
      await vi.advanceTimersByTimeAsync(28_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: another page taking over the far end during an early start forgets the rest it cut short', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 30_000 })
      const as = (sid: string) => [{ ...person(remote.pub), sids: { [remote.pub]: sid } }]
      h.session.setViews(as('aaaaaaaa'))
      await vi.advanceTimersByTimeAsync(0)
      // Judged by what was announced: a rest of nothing is over in the same tick.
      const exhaust = async () => {
        const from = h.routes.length
        const ranOut = () => h.routes.slice(from).some(r => r.route.exhausted)
        for (let rung = 0; rung < 3 && !ranOut(); rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(ranOut()).toBe(true)
      }
      await exhaust()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      // That page starts from nothing: it has no rest this end could share.
      h.session.setViews(as('bbbbbbbb'))
      await vi.advanceTimersByTimeAsync(40_000)

      await exhaust()
      await vi.advanceTimersByTimeAsync(28_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('BUG: an early start that ran for minutes does not count as running late', async () => {
    // Found in review. Nothing to send means no stopwatch, so an attempt can
    // sit open long past the wake. That is not a pair a few seconds late for
    // a shared step, and it must not turn the next rest into nothing too.
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 30_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      // Judged by what was announced: a rest of nothing is over in the same tick.
      const exhaust = async () => {
        const from = h.routes.length
        const ranOut = () => h.routes.slice(from).some(r => r.route.exhausted)
        for (let rung = 0; rung < 3 && !ranOut(); rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(ranOut()).toBe(true)
      }
      await exhaust()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(5 * 60_000)

      // Past the wake, so it goes again at once, as the timer would have.
      await exhaust()
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      // And then rests the whole minute.
      await exhaust()
      await vi.advanceTimersByTimeAsync(58_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a connection after an early start forgets the rest it cut short', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 30_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      // Judged by what was announced: a rest of nothing is over in the same tick.
      const exhaust = async () => {
        const from = h.routes.length
        const ranOut = () => h.routes.slice(from).some(r => r.route.exhausted)
        for (let rung = 0; rung < 3 && !ranOut(); rung++) {
          h.state(remote.pub, 'failed')
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(ranOut()).toBe(true)
      }
      await exhaust()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'connected')
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ connected: true })

      // Much later it fails afresh: a first rest of its own, in full.
      await vi.advanceTimersByTimeAsync(120_000)
      await exhaust()
      await vi.advanceTimersByTimeAsync(28_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ exhausted: true })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry a device that left while it was resting', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ exhaustedRetryMs: 1_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      h.session.setViews([])
      const before = h.factory.instances.length
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.factory.instances.length).toBe(before)
      expect(h.mesh.routes.has(remote.pub)).toBe(false)
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a pair with nothing to carry', () => {
  it('defers legacy connections until local media or an admitted offer', async () => {
    const listener = device()
    const speaker = device()
    const newcomer = device()
    const h = harness({ deferIdleLegacyPeers: true })
    const audience = person(listener.pub)
    const stage = person(speaker.pub)
    stage.tracks = [{ trackId: 'cam', role: 'camera', device: speaker.pub }]
    const signal = (remote: ReturnType<typeof device>, body: Parameters<typeof wrapSignal>[0]) =>
      h.relay.publish(wrapSignal(body, { senderSk: remote.sk, recipientPubkey: h.local.pub }))

    try {
      h.session.setViews([audience, stage])
      const candidate = JSON.stringify({ candidate: 'candidate:1 1 UDP 1 127.0.0.1 12345 typ host', sdpMid: '0' })
      signal(listener, { type: 'ice', roomId: ROOM_ID, candidate })
      signal(newcomer, { type: 'offer', roomId: ROOM_ID, sdp: 'v=0 early offer' })
      await settle()
      expect(h.factory.instances).toHaveLength(0)

      signal(speaker, { type: 'offer', roomId: ROOM_ID, sdp: 'v=0 turn offer', tier: 'turn' })
      await settle()
      const speakerPeer = h.factory.to(speaker.pub)
      expect(speakerPeer?.context?.tier).toBe('turn')
      expect(speakerPeer?.calls.filter(call => call.method === 'setRemoteDescription')).toHaveLength(1)
      expect(h.factory.instances).toHaveLength(1)

      h.session.setViews([audience, stage, person(newcomer.pub)])
      await settle()
      expect(h.factory.to(newcomer.pub)?.calls.filter(call => call.method === 'setRemoteDescription')).toHaveLength(1)
      expect(h.factory.instances).toHaveLength(2)

      const mic = fakeTrack('audio')
      h.mesh.publish([mic])
      await settle()
      const listenerPeer = h.factory.to(listener.pub)
      expect(listenerPeer?.tracks).toContain(mic)
      expect(h.factory.instances).toHaveLength(3)
      h.mesh.publish([])
      await settle()
      expect(h.factory.to(listener.pub)).toBe(listenerPeer)
      expect(listenerPeer?.tracks).not.toContain(mic)
    } finally {
      h.close()
    }
  })

  it('BUG: keeps an idle connection open without walking the ladder, and starts the clock when a negotiation does', async () => {
    // Two people with their cameras off, or a person and an agent here to
    // read the chat: neither side offers, so nothing connects, and the
    // mesh used to declare the rung failed, walk to TURN, and give up -
    // and, once exhaustion was retried, do it again every rest.
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ routeTimeoutMs: 1_000, exhaustedRetryMs: 1_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      expect(h.factory.instances.length).toBe(1)

      // They advertise a camera: still no clock, because advertising is not
      // sending - they may have chosen not to send it to us.
      const view = person(remote.pub)
      view.tracks = [{ trackId: 'cam', role: 'camera', device: remote.pub }]
      h.session.setViews([view])
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })

      // They offer: now a negotiation is under way, the rung has a budget,
      // and a pair that then never connects is a pair that failed.
      h.relay.publish(wrapSignal({ type: 'offer', roomId: ROOM_ID, sdp: 'v=0 offer', tier: 'direct' }, { senderSk: remote.sk, recipientPubkey: h.local.pub }))
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the clock when this side publishes something for the pair', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ routeTimeoutMs: 1_000 })
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('direct')
      h.mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('meeting the far end on its rung', () => {
  /** An offer from `remote`, stamped with the rung it was made on. */
  function offerFrom(remote: { sk: Uint8Array; pub: string }, local: string, tier?: 'direct' | 'turn') {
    return wrapSignal(
      { type: 'offer', roomId: ROOM_ID, sdp: 'v=0 offer', ...(tier ? { tier } : {}) },
      { senderSk: remote.sk, recipientPubkey: local },
    )
  }

  it('accepts a late direct offer in a later rest only when recovering the same call', async () => {
    vi.useFakeTimers()
    const remote = device()
    const h = harness({ iceRestart: { graceMs: 10, timeoutMs: 20 } })
    try {
      h.session.call = { id: 'ours' }
      h.session.setViews([{ ...person(remote.pub), call: { id: 'ours', since: 1, devices: [remote.pub] } }])
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'connected')
      for (let i = 0; i < 2; i++) {
        h.state(remote.pub, 'failed')
        await vi.advanceTimersByTimeAsync(50)
        h.state(remote.pub, 'failed')
        await vi.advanceTimersByTimeAsync(0)
        expect(h.mesh.routes.get(remote.pub)?.exhausted).toBe(true)
        if (!i) await vi.advanceTimersByTimeAsync(24_000)
      }
      await vi.advanceTimersByTimeAsync(15_900)
      h.relay.publish(offerFrom(remote, h.local.pub, 'direct'))
      await vi.advanceTimersByTimeAsync(0)
      expect(h.factory.to(remote.pub)).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1_000)
      h.relay.publish(offerFrom(remote, h.local.pub, 'direct'))
      await vi.advanceTimersByTimeAsync(0)
      expect(h.factory.to(remote.pub)?.calls.some(call => call.method === 'setRemoteDescription')).toBe(true)
    } finally {
      h.close()
      vi.useRealTimers()
    }
  })

  it('answers a direct offer near the end of the first rest and keeps the next retry on its timer', async () => {
    vi.useFakeTimers()
    const remote = device()
    const h = harness()
    const camera = { id: 'cam', kind: 'video' } as unknown as MediaStreamTrack
    try {
      h.session.setViews([person(remote.pub)])
      h.mesh.publish([camera])
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)?.exhausted).toBe(true)

      h.relay.publish(offerFrom(remote, h.local.pub, 'direct'))
      await vi.advanceTimersByTimeAsync(0)
      expect(h.factory.to(remote.pub)).toBeUndefined()

      await vi.advanceTimersByTimeAsync(23_700)
      h.relay.publish(offerFrom(remote, h.local.pub, 'direct'))
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      const direct = h.factory.to(remote.pub)
      expect(direct?.tracks).toContain(camera)
      expect(direct?.calls.filter((call) => call.method === 'setRemoteDescription')).toHaveLength(1)
      expect(h.relay.published.some((event) => unwrap(event, remote.sk)?.body.type === 'answer')).toBe(true)

      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(53_700)
      h.relay.publish(offerFrom(remote, h.local.pub, 'direct'))
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)?.exhausted).toBe(true)
      await vi.advanceTimersByTimeAsync(6_300)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
    } finally {
      h.close()
      vi.useRealTimers()
    }
  })

  it.each([
    { initialTier: 'turn', offerTier: 'direct' },
    { initialTier: 'direct', offerTier: 'turn' },
    { initialTier: 'direct', offerTier: undefined },
  ] as const)('keeps the timer for a $initialTier route after a $offerTier offer', async ({ initialTier, offerTier }) => {
    vi.useFakeTimers()
    const remote = device()
    const h = harness({ initialTier })
    try {
      h.session.setViews([person(remote.pub)])
      await vi.advanceTimersByTimeAsync(0)
      if (initialTier === 'direct') {
        h.state(remote.pub, 'failed')
        await vi.advanceTimersByTimeAsync(0)
      }
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(23_700)

      h.relay.publish(offerFrom(remote, h.local.pub, offerTier))
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      await vi.advanceTimersByTimeAsync(6_300)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: initialTier, exhausted: false })
    } finally {
      h.close()
      vi.useRealTimers()
    }
  })

  it('BUG: hops to TURN when the far end offers from TURN, and answers there', async () => {
    // Each end walks the ladder on its own clock. Left alone, one reaches
    // TURN and offers from a connection with relay candidates, the other
    // answers from one with none, then tears it down on its own timer, and
    // the two chase each other round the ladder for the rest of the call.
    const remote = device()
    const h = harness()
    h.session.setViews([person(remote.pub)])
    await settle()
    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('direct')
    const direct = h.factory.to(remote.pub)!

    h.relay.publish(offerFrom(remote, h.local.pub, 'turn'))
    await settle()
    await settle()

    expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', endpoint: remote.pub, connected: false })
    expect(direct.closed).toBe(true)
    const turn = h.factory.to(remote.pub)!
    expect(turn).not.toBe(direct)
    expect(turn.context?.tier).toBe('turn')
    // And the offer was applied to the connection opened on that rung.
    expect(turn.calls.some((c) => c.method === 'setRemoteDescription')).toBe(true)
    expect(h.routes.at(-1)).toMatchObject({ device: remote.pub, route: { tier: 'turn' } })
    h.close()
  })

  it('stays put when the direct rung is already connected', async () => {
    const remote = device()
    const h = harness()
    h.session.setViews([person(remote.pub)])
    await settle()
    h.state(remote.pub, 'connected')
    const direct = h.factory.to(remote.pub)!
    h.relay.publish(offerFrom(remote, h.local.pub, 'turn'))
    await settle()
    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('direct')
    expect(h.factory.to(remote.pub)).toBe(direct)
    h.close()
  })

  it('treats an offer with no rung on it as it always did', async () => {
    const remote = device()
    const h = harness()
    h.session.setViews([person(remote.pub)])
    await settle()
    const direct = h.factory.to(remote.pub)!
    h.relay.publish(offerFrom(remote, h.local.pub))
    await settle()
    expect(h.mesh.routes.get(remote.pub)?.tier).toBe('direct')
    expect(h.factory.to(remote.pub)).toBe(direct)
    h.close()
  })

  it('stamps its own offers with the rung they were made on', async () => {
    const remote = device()
    const h = harness()
    h.session.setViews([person(remote.pub)])
    h.mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
    await settle()
    const offers = h.relay.published
      .map((e) => unwrap(e, remote.sk))
      .filter((u): u is NonNullable<typeof u> => u?.body.type === 'offer')
    expect(offers.length).toBeGreaterThan(0)
    expect(offers.at(-1)?.body.tier).toBe('direct')

    h.state(remote.pub, 'failed')
    await settle()
    h.mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
    await settle()
    const later = h.relay.published
      .map((e) => unwrap(e, remote.sk))
      .filter((u): u is NonNullable<typeof u> => u?.body.type === 'offer')
    expect(later.at(-1)?.body.tier).toBe('turn')
    h.close()
  })
})

describe('the TURN rung gets longer', () => {
  it('BUG: gives the last rung more time than the others, because it is the slow one', async () => {
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ routeTimeoutMs: 1_000, turnRouteTimeoutMs: 3_000 })
      h.session.setViews([person(remote.pub)])
      h.mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)?.tier).toBe('turn')
      // Past the direct budget, well inside the TURN one: still trying.
      await vi.advanceTimersByTimeAsync(1_500)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: false })
      // Past the TURN budget: now it has genuinely failed.
      await vi.advanceTimersByTimeAsync(2_000)
      expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'turn', exhausted: true })
      h.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('resting longer each time', () => {
  it('keeps trying a lost call promptly while both devices remain on it', async () => {
    vi.useFakeTimers()
    const remote = device()
    const h = harness({ iceRestart: { graceMs: 10, timeoutMs: 20 } })
    try {
      h.session.call = { id: 'ours' }
      const view = { ...person(remote.pub), call: { id: 'ours', since: 1, devices: [remote.pub] } }
      h.session.setViews([view])
      await vi.advanceTimersByTimeAsync(0)
      h.state(remote.pub, 'connected')
      expect(h.mesh.routes.get(remote.pub)?.connected).toBe(true)
      const exhaust = async () => {
        h.state(remote.pub, 'failed')
        await vi.advanceTimersByTimeAsync(50)
        h.state(remote.pub, 'failed')
        await vi.advanceTimersByTimeAsync(0)
        expect(h.mesh.routes.get(remote.pub)?.exhausted).toBe(true)
      }
      for (let n = 0; n < 6; n++) {
        await exhaust()
        await vi.advanceTimersByTimeAsync(23_999)
        expect(h.mesh.routes.get(remote.pub)?.exhausted).toBe(true)
        await vi.advanceTimersByTimeAsync(1)
        expect(h.mesh.routes.get(remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      }
      // Another device of the same person is still here. The device that
      // left must no longer get the short rest, even if it stays in chat.
      h.session.setViews([{ ...view, call: { ...view.call, devices: [device().pub] } }])
      await exhaust()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(h.mesh.routes.get(remote.pub)?.exhausted).toBe(true)
    } finally {
      h.close()
      vi.useRealTimers()
    }
  })

  it('BUG: doubles the rest after each failed retry, up to a cap, and forgets it on a connection', async () => {
    // A member with no WebRTC stack at all - an agent that only reads the
    // chat - never answers an offer. Retried every thirty seconds, that is
    // a fresh connection built and torn down every half minute for as long
    // as the two share a standing room.
    vi.useFakeTimers()
    try {
      const remote = device()
      const h = harness({ routeTimeoutMs: 100, turnRouteTimeoutMs: 100, exhaustedRetryMs: 1_000, maxExhaustedRetryMs: 4_000 })
      // Every retry from the top, stamped by the (fake) clock, and the
      // exhaustion before it.
      const events: Array<{ at: number; what: 'retry' | 'exhausted' }> = []
      let connectOnRetry = false
      let seenExhausted = false
      h.mesh.close()
      const mesh = new Mesh({
        session: h.session,
        factory: h.factory,
        localDevice: h.local.pub,
        localParticipant: device().pub,
        deviceSk: h.local.sk,
        transport: new SimTransport(h.relay),
        roomId: ROOM_ID,
        routeTimeoutMs: 100,
        turnRouteTimeoutMs: 100,
        exhaustedRetryMs: 1_000,
        maxExhaustedRetryMs: 4_000,
        // A connection that was up gets an ICE restart before it is believed
        // failed; shortened so the failure below is believed quickly.
        iceRestart: { graceMs: 50, timeoutMs: 100 },
        onRoute: (_d, route) => {
          if (route.exhausted) {
            seenExhausted = true
            events.push({ at: Date.now(), what: 'exhausted' })
          } else if (route.tier === 'direct' && seenExhausted) {
            events.push({ at: Date.now(), what: 'retry' })
            // The peer is opened just after this announcement; connect it a
            // moment later, before its rung times out.
            if (connectOnRetry) setTimeout(() => h.state(remote.pub, 'connected'), 10)
          }
        },
      })
      h.session.setViews([person(remote.pub)])
      mesh.publish([{ id: 'cam', kind: 'video' } as unknown as MediaStreamTrack])

      await vi.advanceTimersByTimeAsync(20_000)
      const rests: number[] = []
      for (let i = 0; i + 1 < events.length; i++) {
        if (events[i]!.what === 'exhausted' && events[i + 1]!.what === 'retry') rests.push(events[i + 1]!.at - events[i]!.at)
      }
      // 1s, 2s, 4s, then the cap.
      expect(rests.slice(0, 4)).toEqual([1_000, 2_000, 4_000, 4_000])

      // A connection forgets the count: the next rest is 1s again.
      connectOnRetry = true
      events.length = 0
      await vi.advanceTimersByTimeAsync(4_100)
      expect(mesh.routes.get(remote.pub)?.connected).toBe(true)
      events.length = 0
      h.state(remote.pub, 'failed')
      await vi.advanceTimersByTimeAsync(1_500)
      const after = events.findIndex((e) => e.what === 'exhausted')
      expect(after).toBeGreaterThanOrEqual(0)
      expect(events[after + 1]).toMatchObject({ what: 'retry' })
      expect(events[after + 1]!.at - events[after]!.at).toBe(1_000)
      mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })
})
