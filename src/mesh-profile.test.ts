/**
 * The capability gate and the per-pair controller: step S6 of the call
 * reliability design, covering §2.3's compatibility rules and §3.4's "this
 * controller replaces the route timers for the direct and turn rungs".
 *
 * The question every case here asks is a version of the same one: *which*
 * watchdog owns this pair. Getting it wrong is not a cosmetic problem - two
 * watchdogs on one pair race to decide what to do about a slow negotiation,
 * and the loser's decision is a teardown of the connection that was about to
 * work. That is half of what the route ladder did to real calls.
 */

import { describe, it, expect, vi } from 'vitest'
import { HIDE_HOST_CANDIDATES } from './local-address-filter.js'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Mesh } from './mesh.js'
import type { MeshSession } from './mesh.js'
import { unwrapSignalEvent, wrapSignal } from './signal.js'
import type { SignalBody } from './signal.js'
import { REMOTE_PUBLICATION_OFFER_DELAY_MS } from './slot-peer.js'
import { createFakeFactory, fakeTrack, trackState, FakeRTCPeerConnection } from '../test/fake-rtc.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import type { ParticipantView } from './session.js'
import type { ForwarderRef, TrackRole } from './types.js'

const ROOM_ID = 'room-1'

function device(): { sk: Uint8Array; pub: string } {
  const sk = generateSecretKey()
  return { sk, pub: getPublicKey(sk) }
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

const track = (id: string, kind: 'audio' | 'video' = 'audio') => ({ id, kind }) as MediaStreamTrack

interface Harness {
  mesh: Mesh
  session: FakeSession
  factory: ReturnType<typeof createFakeFactory>
  relay: SimRelay
  local: { sk: Uint8Array; pub: string }
  remote: { sk: Uint8Array; pub: string }
  /** Put a roster on the wire for the remote device, with or without a
   *  profile claim, and with whichever slots it claims are live. */
  roster: (callProfile?: number, advertised?: TrackRole[], muted?: true) => void
  /** Deliver one signal from the remote device to this mesh. */
  fromRemote: (body: Omit<SignalBody, 'roomId'>) => void
  /** Everything this mesh has addressed to the remote device, unwrapped as
   *  that device would. */
  toRemote: () => SignalBody[]
}

function harness(
  options: {
    callProfile?: 1 | 2
    initialTier?: 'direct' | 'turn'
    routeTimeoutMs?: number
    exhaustedRetryMs?: number
    forwarders?: ForwarderRef[]
    uplink?: () => { uplinkBps: number; perPeerBps: number } | null
    forwarderMedia?: () => boolean
    pairHealth?: Record<string, unknown>
    onSlotRecovery?: (device: string, role: TrackRole) => void
    onDiagnostic?: (event: unknown) => void
    impolite?: boolean
  } = {},
): Harness {
  const session = new FakeSession()
  const factory = createFakeFactory()
  const relay = new SimRelay()
  let local = device()
  let remote = device()
  if (options.impolite && local.pub < remote.pub) [local, remote] = [remote, local]
  const remoteParticipant = device().pub
  const mesh = new Mesh({
    session,
    factory,
    localDevice: local.pub,
    localParticipant: device().pub,
    deviceSk: local.sk,
    transport: new SimTransport(relay),
    roomId: ROOM_ID,
    callProfile: options.callProfile,
    initialTier: options.initialTier,
    routeTimeoutMs: options.routeTimeoutMs,
    exhaustedRetryMs: options.exhaustedRetryMs,
    forwarders: options.forwarders,
    uplink: options.uplink,
    forwarderMedia: options.forwarderMedia,
    pairHealth: options.pairHealth as never,
    onSlotRecovery: options.onSlotRecovery,
    forwarderMediaPipeline: options.forwarderMedia
      ? { rekey: () => true, protectSender: () => true, protectReceiver: () => true }
      : undefined,
    onDiagnostic: options.onDiagnostic as never,
  })
  return {
    mesh,
    session,
    factory,
    relay,
    local,
    remote,
    roster: (callProfile?: number, advertised: TrackRole[] = [], muted?: true) => {
      const view: ParticipantView = {
        participant: remoteParticipant,
        devices: [remote.pub],
        tracks: advertised.map((role) => ({ device: remote.pub, role, trackId: `${role}-remote`, muted })),
      }
      if (callProfile !== undefined) view.callProfiles = { [remote.pub]: callProfile }
      session.setViews([view])
    },
    fromRemote: (body) =>
      relay.publish(wrapSignal({ ...body, roomId: ROOM_ID } as SignalBody, { senderSk: remote.sk, recipientPubkey: local.pub })),
    toRemote: () =>
      relay.published
        .map((event) => unwrapSignalEvent(event, { recipientSk: remote.sk, roomId: ROOM_ID }))
        .filter((s): s is NonNullable<typeof s> => s !== null && s.from === local.pub)
        .map((s) => s.body),
  }
}

/** Four `addTransceiver` calls, and nothing else, is what a profile-2
 *  connection does first. A profile-1 one never opens an empty m-line. */
const slotted = (pc: { calls: { method: string }[] }) => pc.calls.filter((c) => c.method === 'addTransceiver').length === 4

describe('fresh node allocations', () => {
  it('keeps the connected legacy node transport until its replacement settles', async () => {
    const h = harness({ callProfile: 1, initialTier: 'turn' })
    const retired = vi.fn(); Object.assign(h.factory, { onRetiring: retired })
    try {
      h.roster(1); h.mesh.publish([track('mic-1')]); await settle()
      const first = h.factory.to(h.remote.pub)!; first.setConnectionState('connected')
      h.mesh.rebuildConnections(h.remote.pub); await settle()
      expect(first.closed).toBe(false)
      expect(retired).toHaveBeenCalledWith(first)
      const next = h.factory.to(h.remote.pub)!; expect(next).not.toBe(first)
      next.setConnectionState('connected')
      expect(first.closed).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 1100))
      expect(first.closed).toBe(true)
    } finally { h.mesh.close() }
  })


  it('keeps only the original retiring transport across repeated legacy repairs and buffers new receivers', async () => {
    const h = harness({ callProfile: 1, initialTier: 'turn' }); Object.assign(h.factory, { onRetiring: vi.fn() })
    const received = vi.fn(); h.mesh.onRemoteTrack(received)
    try {
      h.roster(1); h.mesh.publish([track('mic-1')]); await settle()
      const first = h.factory.to(h.remote.pub)!; first.setConnectionState('connected')
      h.mesh.rebuildConnections(); await settle()
      const second = h.factory.to(h.remote.pub)!
      second.ontrack?.({ track: track('stale-receiver'), streams: [] })
      expect(received).not.toHaveBeenCalled()
      h.mesh.rebuildConnections(); await settle()
      const third = h.factory.to(h.remote.pub)!
      expect(first.closed).toBe(false); expect(second.closed).toBe(true)
      third.ontrack?.({ track: track('current-receiver'), streams: [] })
      third.setConnectionState('connected'); await new Promise(resolve => setTimeout(resolve, 1100))
      expect(first.closed).toBe(true)
      expect(received).toHaveBeenCalledTimes(1)
      expect(received.mock.calls[0]![0].track.id).toBe('current-receiver')
    } finally { h.mesh.close() }
  })

  it('narrows retiring senders when the audience changes and closes them on removal', async () => {
    const h = harness({ callProfile: 1, initialTier: 'turn' }); Object.assign(h.factory, { onRetiring: vi.fn() })
    try {
      const mic = track('mic-1'); h.roster(1); h.mesh.publish([mic]); await settle()
      const first = h.factory.to(h.remote.pub)!; first.setConnectionState('connected')
      h.mesh.rebuildConnections(); await settle()
      expect(first.getSenders()[0]?.track).toBe(mic)
      h.mesh.publish([mic], () => false); await settle()
      expect(first.getSenders().every(sender => sender.track === null)).toBe(true)
      h.session.setViews([]); await settle()
      expect(first.closed).toBe(true)
      expect(h.factory.instances.every(peer => peer.closed)).toBe(true)
    } finally { h.mesh.close() }
  })

  it('bounds a stalled legacy handover without restarting its original deadline', async () => {
    const h = harness({ callProfile: 1, initialTier: 'turn' }); Object.assign(h.factory, { onRetiring: vi.fn() })
    try {
      h.roster(1); h.mesh.publish([track('mic-1')]); await settle()
      const first = h.factory.to(h.remote.pub)!; first.setConnectionState('connected')
      vi.useFakeTimers(); h.mesh.rebuildConnections(); await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(10_000)
      h.mesh.rebuildConnections(); await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(9_999); expect(first.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(1); expect(first.closed).toBe(true)
    } finally { h.mesh.close(); vi.useRealTimers() }
  })

  it.each(['close', 'standDown'] as const)('stops a retiring legacy transport immediately on %s', async action => {
    const h = harness({ callProfile: 1, initialTier: 'turn' }); Object.assign(h.factory, { onRetiring: vi.fn() })
    try {
      h.roster(1); h.mesh.publish([track('mic-1')]); await settle()
      const first = h.factory.to(h.remote.pub)!; first.setConnectionState('connected')
      h.mesh.rebuildConnections(); await settle(); expect(first.closed).toBe(false)
      h.mesh[action](); expect(first.closed).toBe(true)
      expect(h.factory.instances.every(peer => peer.closed)).toBe(true)
    } finally { h.mesh.close() }
  })
  it('replaces the stalled legacy transport on the same tier and ignores a late repair from it', async () => {
    const h = harness({ initialTier: 'turn' }), other = device()
    let rebuild: (() => void) | undefined
    Object.assign(h.factory, { onIceRestart: (_pc: unknown, restart: () => void, replace?: () => void) => {
      rebuild = replace
      restart()
    } })
    try {
      h.roster(1)
      h.session.setViews([...h.session.participants(), { participant: device().pub, devices: [other.pub], tracks: [] }])
      const mic = fakeTrack('audio')
      h.mesh.publish([mic]); await settle()
      const first = h.factory.to(h.remote.pub)!, healthy = h.factory.to(other.pub)!
      first.setConnectionState('connected')
      healthy.setConnectionState('connected')
      first.setConnectionState('failed')
      first.setConnectionState('connected')
      expect(rebuild).toBeDefined()
      mic.enabled = false
      rebuild!(); await settle()
      const next = h.factory.to(h.remote.pub)!
      expect(first.closed).toBe(true)
      expect(next).not.toBe(first)
      expect(next.getSenders().some(sender => sender.track === mic && !sender.track.enabled)).toBe(true)
      expect(h.mesh.routes.get(h.remote.pub)).toMatchObject({ tier: 'turn', connected: false })
      expect(h.factory.to(other.pub)).toBe(healthy)
      expect(healthy.closed).toBe(false)
      rebuild!(); await settle()
      expect(h.factory.to(h.remote.pub)).toBe(next)
      expect(next.closed).toBe(false)
    } finally { h.mesh.close() }
  })

  it.each([1, 2] as const)('rebuilds only the named participant on profile %s', async (profile) => {
    const h = harness({ callProfile: profile, initialTier: 'turn' }), other = device()
    try {
      h.roster(profile)
      h.session.setViews([...h.session.participants(), { participant: device().pub, devices: [other.pub],
        tracks: [], callProfiles: { [other.pub]: profile } }])
      h.mesh.publish([track('mic-1')]); await settle()
      const failed = h.factory.to(h.remote.pub)!, healthy = h.factory.to(other.pub)!
      expect(h.mesh.rebuildConnections(h.remote.pub)).toBe(true); await settle()
      expect(failed.closed).toBe(true)
      expect(h.factory.to(h.remote.pub)).not.toBe(failed)
      expect(healthy.closed).toBe(false)
      expect(h.factory.to(other.pub)).toBe(healthy)
      expect(h.mesh.routes.get(h.remote.pub)?.tier).toBe('turn')
      expect(slotted(h.factory.to(h.remote.pub)!)).toBe(profile === 2)
    } finally { h.mesh.close() }
  })

  it.each([1, 2] as const)('leaves profile %s participants rotating in place out of a full rebuild', async (profile) => {
    const h = harness({ callProfile: profile, initialTier: 'turn' }), other = device()
    try {
      h.roster(profile)
      h.session.setViews([...h.session.participants(), { participant: device().pub, devices: [other.pub],
        tracks: [], callProfiles: { [other.pub]: profile } }])
      h.mesh.publish([track('mic-1')]); await settle()
      const kept = h.factory.to(h.remote.pub)!, rebuilt = h.factory.to(other.pub)!
      expect(h.mesh.rebuildConnections(undefined, { rearmExhausted: true }, new Set([h.remote.pub]))).toBe(true); await settle()
      expect(kept.closed).toBe(false)
      expect(h.factory.to(h.remote.pub)).toBe(kept)
      expect(rebuilt.closed).toBe(true)
      expect(h.factory.to(other.pub)).not.toBe(rebuilt)
    } finally { h.mesh.close() }
  })

  it.each([1, 2] as const)('rebuilds profile %s on TURN without reusing a native peer or generation', async (profile) => {
    const h = harness({ callProfile: profile, initialTier: 'turn' })
    try {
      h.roster(profile); h.mesh.publish([track('mic-1')]); await settle()
      const first = h.factory.to(h.remote.pub)!
      const generation = h.mesh.pairDiagnostics()[0]?.generation
      expect(h.mesh.rebuildConnections()).toBe(true); await settle()
      const replacement = h.factory.to(h.remote.pub)!
      expect(first.closed).toBe(true)
      expect(replacement).not.toBe(first)
      expect(slotted(replacement)).toBe(profile === 2)
      expect(h.mesh.routes.get(h.remote.pub)?.tier).toBe('turn')
      if (profile === 2) expect(h.mesh.pairDiagnostics()[0]?.generation).toBeGreaterThan(generation!)
      h.mesh.close(); expect(h.mesh.rebuildConnections()).toBe(false)
    } finally { h.mesh.close() }
  })
})

describe('the capability gate (§2.3)', () => {
  it('keeps a muted pair idle through roster updates and a credential rebuild', async () => {
    const h = harness({ callProfile: 2, initialTier: 'turn' })
    try {
      h.roster(2)
      await settle()
      h.roster(2)
      h.mesh.rebuildConnections()
      await settle()

      expect(h.factory.instances).toHaveLength(0)
      expect(h.toRemote()).toEqual([])

      const mic = fakeTrack('audio', 'mic-1')
      h.mesh.publish([mic])
      await settle()

      const [connection] = h.factory.instances
      expect(h.factory.instances).toHaveLength(1)
      expect(connection?.getTransceivers().some(slot => slot.sender.track === mic)).toBe(true)
      expect(h.toRemote().map(body => body.type)).toEqual(['offer'])

      h.mesh.publish([])
      await settle()
      expect(h.factory.instances).toEqual([connection])
      expect(connection?.getTransceivers().every(slot => slot.sender.track === null)).toBe(true)
      expect(h.toRemote().map(body => body.type)).toEqual(['offer'])
    } finally {
      h.mesh.close()
    }
  })

  it('opens for a waiting Android publisher when its unmuted advert stays live', async () => {
    vi.useFakeTimers()
    const h = harness({ callProfile: 2, impolite: true })
    try {
      h.roster(2, ['mic'], true)
      await vi.advanceTimersByTimeAsync(REMOTE_PUBLICATION_OFFER_DELAY_MS)
      expect(h.factory.instances).toHaveLength(0)

      h.roster(2, ['mic'])
      await vi.advanceTimersByTimeAsync(REMOTE_PUBLICATION_OFFER_DELAY_MS - 1)
      expect(h.factory.instances).toHaveLength(0)
      h.roster(2, ['mic'], true)
      await vi.advanceTimersByTimeAsync(1)
      expect(h.toRemote()).toEqual([])

      h.roster(2, ['mic'])
      await vi.advanceTimersByTimeAsync(REMOTE_PUBLICATION_OFFER_DELAY_MS)
      expect(h.factory.instances).toHaveLength(1)
      const [offer] = h.toRemote()
      expect(offer).toMatchObject({ type: 'offer', gen: 1, slots: { 0: 'mic' } })
      expect(h.factory.instances[0]?.getTransceivers().every(slot => slot.sender.track === null)).toBe(true)
    } finally {
      h.mesh.close()
      vi.useRealTimers()
    }
  })

  it('reads the far end\'s profile off the roster, and needs both sides to say 2', async () => {
    for (const [mine, theirs, want] of [
      [1, 2, false],
      [2, undefined, false],
      [2, 1, false],
      [2, 2, true],
    ] as const) {
      const h = harness({ callProfile: mine })
      h.roster(theirs)
      h.mesh.publish([track('mic-1')])
      await settle()
      expect(slotted(h.factory.instances[0]!), `local ${mine} -> far ${theirs}`).toBe(want)
      h.mesh.close()
    }
  })

  it('admits a pair on a signal carrying a generation, before the roster catches up', async () => {
    // A far end that has just reloaded into a profile-2 build speaks it a
    // heartbeat before its roster entry says so. Answering that offer with a
    // profile-1 peer would throw away the slot map it carries.
    const h = harness({ callProfile: 2 })
    h.roster(1)
    h.mesh.publish([track('mic-1')])
    await settle()
    expect(slotted(h.factory.instances[0]!), 'the roster said profile 1, so the first peer is profile 1').toBe(false)

    h.fromRemote({ type: 'offer', sdp: 'their-offer', gen: 1, conn: 'aaaaaaaaaaaaaaaa', seq: 1, slots: { 0: 'mic', 1: 'camera', 2: 'screen', 3: 'screen-audio' } })
    await settle()

    // A controller exists for a profile-2 pair and for no other kind, so its
    // presence is the gate's answer. The connection itself is deliberately
    // not asserted on here: the polite side of a generation-opening glare
    // correctly creates no transceivers of its own, which is amendment A1.
    expect(h.mesh.pairDiagnostics().map((p) => p.device), 'the pair was not upgraded on the evidence of a generation').toEqual([h.remote.pub])
    h.mesh.close()
  })

  it('keeps the negotiated profile through a relay repair when a third caller changes the roster', async () => {
    vi.useFakeTimers()
    const h = harness({ callProfile: 2, routeTimeoutMs: 500 })
    try {
      h.roster(1)
      h.mesh.publish([track('mic-1')])
      await vi.advanceTimersByTimeAsync(0)
      const direct = h.factory.to(h.remote.pub)!
      h.roster(2)
      // Both ends can learn fixed slots while preparing for a signed host.
      // Their outstanding ordinary offers and answers still need a peer
      // that understands them when they move to a relay.
      await vi.advanceTimersByTimeAsync(501)
      expect(direct.closed).toBe(true)
      expect(h.mesh.routes.get(h.remote.pub)?.tier).toBe('turn')
      expect(h.mesh.pairDiagnostics()).toEqual([])
      expect(slotted(h.factory.to(h.remote.pub)!)).toBe(false)
    } finally { h.mesh.close(); vi.useRealTimers() }
  })

  it.each(['direct', 'turn'] as const)('upgrades an open legacy peer when the roster caught up before the first slotted %s offer', async tier => {
    const h = harness({ callProfile: 2 })
    try {
      h.roster(1)
      h.mesh.publish([track('mic-1')])
      await settle()
      const direct = h.factory.to(h.remote.pub)!
      h.roster(2)
      expect(direct.closed).toBe(false)
      h.fromRemote({ type: 'offer', sdp: 'their-offer', gen: 1, tier, conn: 'aaaaaaaaaaaaaaaa', seq: 1,
        slots: { 0: 'mic', 1: 'camera', 2: 'screen', 3: 'screen-audio' } })
      await settle()
      expect(direct.closed).toBe(true)
      expect(h.mesh.pairDiagnostics().map(p => p.device)).toEqual([h.remote.pub])
      expect(h.mesh.routes.get(h.remote.pub)?.tier).toBe(tier)
      expect(h.factory.to(h.remote.pub)?.context?.tier).toBe(tier)
    } finally { h.mesh.close() }
  })

  it('downgrades a pair whose far end answers in profile-1 shape, and never upgrades it again', async () => {
    const h = harness({ callProfile: 2 })
    h.roster(2)
    h.mesh.publish([track('mic-1')])
    await settle()
    const first = h.factory.to(h.remote.pub)!
    expect(slotted(first)).toBe(true)

    // What a far end reloading into an old build looks like: an offer with
    // no generation on it at all.
    h.fromRemote({ type: 'offer', sdp: 'old-offer' })
    await settle()
    const second = h.factory.to(h.remote.pub)!
    expect(second, 'the connection was not replaced').not.toBe(first)
    expect(slotted(second), 'a downgraded pair must go back to negotiating track by track').toBe(false)

    // And the roster keeps arriving saying profile 2 - a heartbeat must not
    // flip the pair back.
    h.roster(2)
    await settle()
    expect(slotted(h.factory.to(h.remote.pub)!)).toBe(false)
    h.mesh.close()
  })

  it('a downgraded pair is not talked back up by a stray generation either', async () => {
    const h = harness({ callProfile: 2 })
    h.roster(2)
    h.mesh.publish([track('mic-1')])
    await settle()
    h.fromRemote({ type: 'offer', sdp: 'old-offer' })
    await settle()
    expect(slotted(h.factory.to(h.remote.pub)!)).toBe(false)

    h.fromRemote({ type: 'offer', sdp: 'their-offer', gen: 7, conn: 'bbbbbbbbbbbbbbbb', seq: 1, slots: { 0: 'mic', 1: 'camera', 2: 'screen', 3: 'screen-audio' } })
    await settle()
    expect(slotted(h.factory.to(h.remote.pub)!), 'a downgraded pair flipped back on one signal').toBe(false)
    h.mesh.close()
  })
})

describe('the per-pair controller owns the direct and turn rungs (§3.4)', () => {
  it('changes to an available relay above the negotiated generation, ignoring stale offers', async () => {
    vi.useFakeTimers()
    const h = harness({ callProfile: 2 })
    try {
      Object.assign(h.factory, { relayAvailable: () => true })
      h.roster(2, ['mic'])
      const offer = { type: 'offer' as const, sdp: 'their-offer', gen: 7, conn: 'bbbbbbbbbbbbbbbb', seq: 1,
        slots: { 0: 'mic', 1: 'camera', 2: 'screen', 3: 'screen-audio' } as const }
      h.fromRemote(offer)
      await vi.advanceTimersByTimeAsync(0)
      const direct = h.factory.to(h.remote.pub)!
      expect(direct.localDescription?.type).toBe('answer')
      h.fromRemote({ ...offer, gen: 2, tier: 'turn' })
      await vi.advanceTimersByTimeAsync(0)
      expect(direct.closed, 'an old relay offer cannot replace a newer direct attempt').toBe(false)
      expect(h.mesh.routes.get(h.remote.pub)?.tier).toBe('direct')
      await vi.advanceTimersByTimeAsync(8900)
      expect(direct.closed).toBe(true)
      expect(h.mesh.routes.get(h.remote.pub)?.tier).toBe('turn')
      expect(h.toRemote().find(body => body.type === 'offer' && body.tier === 'turn')?.gen).toBe(8)
    } finally { h.mesh.close(); vi.useRealTimers() }
  })

  it('arms no route timer for a profile-2 pair, and still arms one for a profile-1 pair', async () => {
    vi.useFakeTimers()
    try {
      for (const [profile, wantEscalation] of [
        [2, false],
        [1, true],
      ] as const) {
        const h = harness({ callProfile: 2, routeTimeoutMs: 5_000 })
        h.roster(profile)
        h.mesh.publish([track('mic-1')])
        await vi.advanceTimersByTimeAsync(0)
        const first = h.factory.to(h.remote.pub)!

        // Long past the rung's whole budget, with nothing ever answering.
        await vi.advanceTimersByTimeAsync(20_000)

        // A route timer that fired would have closed this connection and
        // opened the next rung's.
        expect(first.closed, `profile ${profile}`).toBe(wantEscalation)
        h.mesh.close()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([true, false])('bounds later signed rests only for a previously connected pair still in the call (connected %s)', async connected => {
    vi.useFakeTimers()
    const seen: { kind?: string; detail?: string }[] = []
    const h = harness({ callProfile: 2, onDiagnostic: e => seen.push(e as never) })
    try {
      h.session.call = { id: 'ours' }
      h.roster(2)
      h.session.setViews(h.session.participants().map(view => ({
        ...view, call: { id: 'ours', since: 1, devices: [h.remote.pub] },
      })))
      h.mesh.publish([track('mic-1')])
      await vi.advanceTimersByTimeAsync(0)
      if (connected) {
        const pc = h.factory.to(h.remote.pub)!
        pc.connectionState = 'connected'
        pc.onconnectionstatechange?.()
        await vi.advanceTimersByTimeAsync(0)
      }
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt === 5) h.session.call = undefined
        for (let rung = 0; rung < 4; rung++) {
          const pc = h.factory.to(h.remote.pub)
          if (!pc) break
          pc.connectionState = 'failed'
          pc.onconnectionstatechange?.()
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(h.mesh.routes.get(h.remote.pub)?.exhausted).toBe(true)
        const rest = seen.filter(e => e.kind === 'pair-ladder' && e.detail?.startsWith('resting ')).at(-1)
        const seconds = Number(rest?.detail?.match(/resting (\d+)s/)?.[1])
        if (attempt === 4 && connected) expect(seconds).toBeLessThanOrEqual(30)
        else if (attempt >= 4) expect(seconds).toBeGreaterThanOrEqual(45)
        if (attempt < 5) await vi.advanceTimersByTimeAsync(seconds * 1000 + 501)
      }
    } finally {
      h.mesh.close()
      vi.useRealTimers()
    }
  })

  it('rests and then tries the pair again from the top, instead of the exhausted retry timer', async () => {
    vi.useFakeTimers()
    try {
      const seen: { kind?: string; detail?: string }[] = []
      const h = harness({ callProfile: 2, exhaustedRetryMs: 5_000, onDiagnostic: (e) => seen.push(e as never) })
      h.roster(2)
      h.mesh.publish([track('mic-1')])
      await vi.advanceTimersByTimeAsync(0)
      const first = h.factory.to(h.remote.pub)!

      // Walk the pair off the end of the ladder the only way a profile-2
      // pair can get there: the connection itself reporting failed, one rung
      // at a time. Nothing here is a timer expiring, which is the point.
      for (let rung = 0; rung < 4; rung++) {
        const pc = h.factory.to(h.remote.pub)
        if (!pc) break
        pc.connectionState = 'failed'
        pc.onconnectionstatechange?.()
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(first.closed).toBe(true)
      expect(h.mesh.routes.get(h.remote.pub)?.exhausted, 'the pair never ran out of rungs').toBe(true)
      expect(seen.some((e) => e.kind === 'pair-ladder' && /resting/.test(e.detail ?? '')), 'no rest was announced').toBe(true)

      // The rest is 5s +/- 25%, so by 7s it has certainly come round, and the
      // pair is back on the top rung with a fresh connection.
      await vi.advanceTimersByTimeAsync(7_000)
      expect(h.mesh.routes.get(h.remote.pub)?.exhausted, 'the pair was left exhausted for good').toBe(false)
      expect(h.mesh.routes.get(h.remote.pub)?.tier).toBe('direct')
      expect(seen.some((e) => e.kind === 'pair-ladder' && /top rung/.test(e.detail ?? ''))).toBe(true)
      h.mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends a signed pair\'s rest when a relay login arrives', async () => {
    vi.useFakeTimers()
    try {
      const seen: { kind?: string; detail?: string }[] = []
      const h = harness({ callProfile: 2, exhaustedRetryMs: 60_000, onDiagnostic: (e) => seen.push(e as never) })
      h.roster(2)
      h.mesh.publish([track('mic-1')])
      await vi.advanceTimersByTimeAsync(0)
      for (let rung = 0; rung < 4; rung++) {
        const pc = h.factory.to(h.remote.pub)
        if (!pc) break
        pc.connectionState = 'failed'
        pc.onconnectionstatechange?.()
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(h.mesh.routes.get(h.remote.pub)?.exhausted).toBe(true)
      expect(h.factory.to(h.remote.pub)).toBeUndefined()

      expect(h.mesh.retryExhausted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.routes.get(h.remote.pub)).toMatchObject({ tier: 'direct', exhausted: false })
      expect(h.factory.to(h.remote.pub)?.closed).toBe(false)
      expect(seen.some((e) => e.kind === 'pair-ladder' && /rest cut short/.test(e.detail ?? ''))).toBe(true)
      // Nothing is resting now, so a second login has nothing to start.
      expect(h.mesh.retryExhausted()).toBe(false)
      h.mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the pair\'s generation and unacked depth for a bug report', async () => {
    const h = harness({ callProfile: 2 })
    h.roster(2)
    h.mesh.publish([track('mic-1')])
    await settle()

    const [pair] = h.mesh.pairDiagnostics()
    expect(pair?.device).toBe(h.remote.pub)
    expect(pair?.generation, 'the opening offer did not open a generation').toBe(1)
    expect(pair?.ladder).toBe('healthy')
    // One offer out, nothing acknowledged yet.
    expect(pair?.unacked).toBe(1)
    expect(pair?.unexpectedNegotiations).toBe(0)
    h.mesh.close()
  })

  it('makes no controller at all for a profile-1 pair', async () => {
    const h = harness({ callProfile: 2 })
    h.roster(1)
    h.mesh.publish([track('mic-1')])
    await settle()
    expect(h.mesh.pairDiagnostics()).toEqual([])
    h.mesh.close()
  })
})

describe('a forwarder carrying the room suspends the controller', () => {
  const forwarder = (): ForwarderRef => ({ pubkey: getPublicKey(generateSecretKey()), url: 'wss://forwarder.example' })

  it('suspends while forwarding is up and hands the rungs back when it fails', async () => {
    vi.useFakeTimers()
    try {
      const ref = forwarder()
      const h = harness({
        callProfile: 2,
        forwarders: [ref],
        forwarderMedia: () => true,
        // A room this device plainly cannot serve directly, so promotion is
        // the honest answer rather than a preference.
        uplink: () => ({ uplinkBps: 100_000, perPeerBps: 400_000 }),
      })
      h.roster(2)
      h.mesh.publish([track('mic-1')])
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.pairDiagnostics()[0]?.ladder).toBe('healthy')

      const forwarderPc = h.factory.instances.find((pc) => pc.context?.tier === 'forwarder')
      expect(forwarderPc, 'the room never tried to promote').toBeDefined()
      forwarderPc!.connectionState = 'connected'
      forwarderPc!.onconnectionstatechange?.()
      await vi.advanceTimersByTimeAsync(0)

      expect(h.mesh.forwarding).toBe('up')
      expect(h.mesh.pairDiagnostics()[0]?.ladder, 'the controller kept judging a pair with no connection').toBe('suspended')

      // The forwarder drops. A connection that was up gets an ICE restart
      // first - that is `Peer`'s own doing - so it takes a second failure
      // for the mesh to hear about it. The room is then a direct mesh again,
      // and the pair is its own watchdog again.
      forwarderPc!.connectionState = 'failed'
      forwarderPc!.onconnectionstatechange?.()
      await vi.advanceTimersByTimeAsync(0)
      forwarderPc!.onconnectionstatechange?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.forwarding).toBe('failed')
      expect(h.mesh.pairDiagnostics()[0]?.ladder).toBe('healthy')
      h.mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the controller acts on what it measures (§3.4)', () => {
  /** Short enough to drive in milliseconds, in the same proportions as the
   *  real thresholds. */
  const FAST = {
    sampleMs: 500,
    graceMs: 1_000,
    deadMs: 1_000,
    rtcpDeadMs: 2_000,
    restartMs: { direct: 2_000, turn: 3_000 },
    rebuildMs: { direct: 3_000, turn: 5_000 },
  }

  /**
   * What a browser looks like once the answer has been applied: every slot
   * negotiated `sendrecv`, with a receiver on each. The mesh tests do not
   * exchange real SDP, so this is what stands in for it - and without it a
   * connection reports no `inbound-rtp` at all, which would make every case
   * here pass for the wrong reason.
   */
  function negotiated(pc: ReturnType<typeof createFakeFactory>['instances'][number]): void {
    for (const transceiver of pc.getTransceivers()) {
      transceiver.currentDirection = 'sendrecv'
      transceiver.receiver.track = { id: `remote-${transceiver.mid}`, kind: transceiver.kind } as MediaStreamTrack
    }
  }

  it('restarts ICE, then rebuilds, on a connected pair that delivers nothing', async () => {
    vi.useFakeTimers()
    try {
      const seen: { kind?: string; detail?: string }[] = []
      const h = harness({ callProfile: 2, pairHealth: FAST, onDiagnostic: (e) => seen.push(e as never) })
      // The far end says its microphone is live. Nothing ever arrives.
      h.roster(2, ['mic'])
      h.mesh.publish([track('mic-1')])
      await vi.advanceTimersByTimeAsync(0)

      const pc = h.factory.to(h.remote.pub)!
      negotiated(pc)
      pc.connectionState = 'connected'
      pc.onconnectionstatechange?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mesh.pairDiagnostics()[0]?.ladder).toBe('healthy')

      // Inside the grace nothing is judged: a connection that has just come
      // up has not had time to key, let alone deliver.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(pc.calls.some((c) => c.method === 'restartIce'), 'judged inside its grace').toBe(false)

      await vi.advanceTimersByTimeAsync(2_000)
      expect(pc.calls.some((c) => c.method === 'restartIce')).toBe(true)
      expect(h.mesh.pairDiagnostics()[0]?.ladder).toBe('restarting')
      expect(h.mesh.pairDiagnostics()[0]?.inbound?.mic).toBe('dead')

      // The restart did not help either, so the pair is rebuilt at the next
      // generation - a new connection, and a generation above the last.
      const generationBefore = h.mesh.pairDiagnostics()[0]!.generation
      await vi.advanceTimersByTimeAsync(3_000)
      expect(h.mesh.pairDiagnostics()[0]?.generation).toBeGreaterThan(generationBefore)
      expect(h.factory.to(h.remote.pub), 'the connection was not replaced').not.toBe(pc)
      h.mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends a health signal for one dead slot and leaves the connection alone', async () => {
    vi.useFakeTimers()
    try {
      const h = harness({ callProfile: 2, pairHealth: FAST })
      h.roster(2, ['mic', 'camera'])
      h.mesh.publish([track('mic-1')])
      await vi.advanceTimersByTimeAsync(0)

      const pc = h.factory.to(h.remote.pub)!
      negotiated(pc)
      pc.connectionState = 'connected'
      pc.onconnectionstatechange?.()
      await vi.advanceTimersByTimeAsync(0)

      // The microphone slot delivers; the camera slot does not. That is one
      // slot on a transport that is plainly fine.
      const feed = async (ms: number) => {
        for (let elapsed = 0; elapsed < ms; elapsed += FAST.sampleMs) {
          // Packets in, and RTCP coming back for what we send: this
          // transport is working, which is what makes the camera's silence a
          // slot problem rather than a pair problem.
          pc.scriptStats('0', { packetsReceived: 50, roundTripTimeMeasurements: 1 })
          pc.advanceStatsClock(FAST.sampleMs)
          await vi.advanceTimersByTimeAsync(FAST.sampleMs)
        }
      }
      await feed(6_000)

      expect(pc.calls.some((c) => c.method === 'restartIce'), 'one dead slot cost the whole pair').toBe(false)
      const health = h.toRemote().filter((body) => body.type === 'health')
      expect(health, 'the far end was never told its camera is arriving as nothing').not.toEqual([])
      expect(health[0]?.rx).toEqual({ camera: 'dead' })
      expect(health[0]?.gen, 'a health report belongs to a generation like every other signal').toBe(1)
      // Once per window, not once per sample: §9 budgets one signal per ten
      // seconds for this, against 120 per twenty.
      expect(health.length).toBeLessThanOrEqual(2)

      const diagnostics = h.mesh.pairDiagnostics()[0]!
      expect(diagnostics.inbound?.mic).toBe('ok')
      expect(diagnostics.inbound?.camera).toBe('dead')
      expect(diagnostics.ladder).toBe('healthy')
      h.mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the mesh hands a profile-2 peer its two health callbacks', () => {
  /**
   * The far end reports one of our slots dead, on the connection this mesh
   * actually opened.
   *
   * Addressed to the mesh's own generation-opening offer rather than by
   * offering one back, because answering a new generation would tear the
   * connection down and take the pair's measurements with it - and those
   * measurements are half of what is under test.
   */
  function reportDead(h: Harness, role: TrackRole): void {
    const offer = h.toRemote().find((body) => body.type === 'offer')
    expect(offer?.conn, 'the mesh never opened a generation').toBeDefined()
    h.fromRemote({ type: 'health', gen: offer!.gen, conn: 'cccccccccccccccc', peerConn: offer!.conn, rx: { [role]: 'dead' } })
  }

  it('BUG: asks the application to recover a slot whose local track has ended', async () => {
    // `onSlotRecovery` existed on the peer and was never passed by the mesh,
    // so an ended microphone stayed an empty slot for the rest of the call
    // while the far end kept saying so into nothing.
    const recovered: { device: string; role: TrackRole }[] = []
    const h = harness({ callProfile: 2, onSlotRecovery: (device, role) => recovered.push({ device, role }) })
    h.roster(2)
    const mic = fakeTrack('audio', 'mic-1')
    h.mesh.publish([mic])
    await settle()

    // Unplugged, or taken by another application. Nothing this library owns
    // can replace it.
    trackState(mic).readyState = 'ended'
    reportDead(h, 'mic')
    await settle()

    expect(recovered).toEqual([{ device: h.remote.pub, role: 'mic' }])
    h.mesh.close()
  })

  it('BUG: refuses a report the pair\'s own RTCP contradicts', async () => {
    // The corroboration reaches the peer from the pair's own sampler, which
    // the controller owns. Unwired, any member of a room could re-key any
    // other member's encoder every ten seconds by claiming not to hear them.
    vi.useFakeTimers()
    try {
      const FAST = { sampleMs: 500, graceMs: 1_000, deadMs: 1_000, rtcpDeadMs: 2_000 }
      const h = harness({ callProfile: 2, pairHealth: FAST })
      h.roster(2, ['mic'])
      h.mesh.publish([fakeTrack('audio', 'mic-1')])
      await vi.advanceTimersByTimeAsync(0)

      const pc = h.factory.to(h.remote.pub)!
      for (const transceiver of pc.getTransceivers()) {
        transceiver.currentDirection = 'sendrecv'
        transceiver.receiver.track = { id: `remote-${transceiver.mid}`, kind: transceiver.kind } as MediaStreamTrack
      }
      pc.connectionState = 'connected'
      pc.onconnectionstatechange?.()
      await vi.advanceTimersByTimeAsync(0)

      // Everything is arriving, and RTCP is coming back for what we send.
      for (let elapsed = 0; elapsed < 4_000; elapsed += FAST.sampleMs) {
        pc.scriptStats('0', { packetsReceived: 50, roundTripTimeMeasurements: 1 })
        pc.advanceStatsClock(FAST.sampleMs)
        await vi.advanceTimersByTimeAsync(FAST.sampleMs)
      }
      expect(h.mesh.pairDiagnostics()[0]?.rtcp?.mic, 'the sampler never saw our outbound acknowledged').toBe('ok')

      const before = pc.calls.filter((c) => c.method === 'replaceTrack').length
      reportDead(h, 'mic')
      await vi.advanceTimersByTimeAsync(0)

      expect(
        pc.calls.filter((c) => c.method === 'replaceTrack').length,
        'a claim this side can see is false re-keyed the encoder anyway',
      ).toBe(before)
      h.mesh.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

// Runs only while calls hide host candidates (off since 1 November 2026).
describe.skipIf(!HIDE_HOST_CANDIDATES)('no local network address reaches the wire', () => {
  // What a desktop on a VPN, Tailscale and a mesh gathers. Documentation
  // and private ranges only.
  const PRIVATE = /192\.168\.|100\.101\.|fd7a:|fe80:|10\.2\.0\./
  const lines = [
    'c=IN IP4 192.168.1.20',
    'a=rtcp:9 IN IP6 fd7a:115c:a1e0::1',
    'a=candidate:1 1 udp 2122260223 192.168.1.20 61144 typ host generation 0',
    'a=candidate:2 1 udp 2122194687 100.101.102.103 53111 typ host generation 0',
    'a=candidate:3 1 tcp 1518280447 fe80::1%en0 9 typ host tcptype active generation 0',
    'a=candidate:4 1 udp 1686052607 198.51.100.4 61144 typ srflx raddr 10.2.0.2 rport 61144 generation 0',
  ]
  const withAddresses = (sdp: string | undefined) => `${sdp ?? ''}\r\n${lines.join('\r\n')}\r\n`

  for (const profile of [1, 2] as const) {
    it(`profile ${profile}: strips them from offers and drops or redacts trickled candidates`, async () => {
      const proto = FakeRTCPeerConnection.prototype
      const createOffer = proto.createOffer, createAnswer = proto.createAnswer
      const offer = vi.spyOn(proto, 'createOffer').mockImplementation(async function (this: FakeRTCPeerConnection) {
        const made = await createOffer.call(this)
        return { ...made, sdp: withAddresses(made.sdp) }
      })
      const answer = vi.spyOn(proto, 'createAnswer').mockImplementation(async function (this: FakeRTCPeerConnection) {
        const made = await createAnswer.call(this)
        return { ...made, sdp: withAddresses(made.sdp) }
      })
      const h = harness({ callProfile: profile })
      try {
        h.roster(profile)
        h.mesh.publish([track('mic-1')])
        await settle()
        const pc = h.factory.to(h.remote.pub)!
        expect(pc.localDescription?.sdp, 'the fixture did not gather private addresses').toMatch(PRIVATE)
        const mid = '0'
        for (const candidate of [
          'candidate:5 1 udp 2122260223 192.168.1.20 61145 typ host generation 0',
          'candidate:6 1 udp 2122129151 fd7a:115c:a1e0::1 53112 typ host generation 0',
          'candidate:7 1 udp 1686052607 198.51.100.4 61145 typ srflx raddr 192.168.1.20 rport 61145 generation 0',
          'candidate:8 1 udp 2122260223 3f1c9e2a-7b4d.local 61146 typ host generation 0',
        ]) pc.emitCandidate({ candidate, sdpMid: mid, sdpMLineIndex: 0 })
        await settle()

        const sent = h.toRemote()
        const offers = sent.filter((body) => body.type === 'offer')
        expect(offers.length).toBeGreaterThan(0)
        expect(JSON.stringify(sent)).not.toMatch(PRIVATE)
        for (const body of offers) {
          expect(body.sdp).toContain('typ srflx raddr 0.0.0.0 rport 0')
          expect(body.sdp).toContain('c=IN IP4 0.0.0.0')
        }
        const trickled = sent
          .filter((body) => body.type === 'ice')
          .flatMap((body) => [body.candidate, ...(body.candidates ?? [])])
          .filter((json): json is string => typeof json === 'string')
          .map((json) => (JSON.parse(json) as RTCIceCandidateInit).candidate)
        expect(trickled).toEqual([
          'candidate:7 1 udp 1686052607 198.51.100.4 61145 typ srflx raddr 0.0.0.0 rport 0 generation 0',
          'candidate:8 1 udp 2122260223 3f1c9e2a-7b4d.local 61146 typ host generation 0',
        ])
        if (profile === 2) {
          // Gapless sequence numbers: nothing was numbered and then dropped.
          const seqs = sent.filter((body) => body.type === 'offer' || body.type === 'ice').map((body) => body.seq)
          expect(seqs).toEqual(seqs.map((_seq, index) => index + 1))
        }
      } finally {
        h.mesh.close()
        offer.mockRestore()
        answer.mockRestore()
      }
    })
  }
})
