import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket as NodeWebSocket, WebSocketServer } from 'ws'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { signNodeRoom, readNodeRoom, signNodeClosure, readNodeClosure } from '@forgesworn/fold-kit/node-room'
import { createAdmissionChallenge, createAnonymousAdmissionGate } from 'nostr-veil/profiles'
import { buildGrant, buildReset, parseGroupEvent } from './group-grants.js'
import { localIdentity, type UnsignedEvent } from './identity.js'
import { verifyEventUncached } from './verify.js'
import { RECONNECT_JITTER_MS } from './relay-pool.js'
import { spryHash } from './spry.js'
import type { PeerContext } from './peer.js'
import { Peer } from './peer.js'
import { SlotPeer } from './slot-peer.js'
import { FakeRTCPeerConnection, fakeTrack } from '../test/fake-rtc.js'
import { RoomSession } from './session.js'
import { deriveRoom } from './room.js'
import { createDeviceCredential } from './credential.js'
import { encodeRosterEvent } from './roster.js'
import { SimRelay } from '../test/sim-relay.js'
import { enrolNodeRoom, nodeTurnCredentials, nodeForwarderCredentials, queryNodeAccess, postNodeGrant, parseKithmootNodePairingLink, claimKithmootNode, nodeRoomTransport,
  nodeQuietRoomTransport, nodeCallFactory, nodeKeeperInbox, queryKithmootNodeStatus, assertNodeRoomTransport, assertNodeCallFactory,
  requestNodeVeilChallenge, resumeNodeVeilAdmission, submitNodeVeilAdmission, openHostedKithmootNode, queryNodeHostGrant, KithmootNodeError,
  type NodeDeviceAccess } from './kithmoot-node.js'

const NOW = 1_900_000_000
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
function fixture(turnPorts?: { udpTcp: number; tls: number }) {
  const authority = generateSecretKey(), device = generateSecretKey(), room = '01'.repeat(32), identity = localIdentity(device)
  const event = signNodeRoom({ authoritySk: authority, room, serviceKey: getPublicKey(generateSecretKey()), origin: 'https://node.example', now: NOW, turnPorts })
  const node = readNodeRoom(event, NOW)!
  const grant = buildGrant({ authoritySk: authority, roomId: room, device: identity.pubkey, server: 'node.example', scopes: ['turn', 'relay-read', 'relay-write'],
    grantId: '01'.repeat(16), createdAt: NOW, expiration: NOW + 7200 })
  const parsed = parseGroupEvent(grant); if (!parsed.ok || parsed.parsed.type !== 'grant') throw Error('fixture')
  const access: Extract<NodeDeviceAccess, { state: 'active' }> = { state: 'active', grant: parsed.parsed, offer: { v: 1, endpoint: node.origin, token: 'A'.repeat(43), expiresAt: NOW + 86400 } }
  const login = (now = NOW, label = '01'.repeat(12)) => ({ urls: node.turnUrls, username: `${now + 300}:${label}`, credential: 'A'.repeat(27) + '=', expiresAt: now + 300, accessExpiresAt: NOW + 7200 })
  return { authority, device, room, node, grant, identity, access, login }
}
const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })

it('reserves forwarding only on an explicit signed timed enrolment with acknowledgement', async () => {
  const f = fixture()
  const node = readNodeRoom(signNodeRoom({ authoritySk: f.authority, room: f.room, origin: f.node.origin,
    serviceKey: f.node.serviceKey, now: NOW, endsAt: NOW + 3600 }), NOW)!
  const owner = localIdentity(generateSecretKey()), pair = { v: 1 as const, origin: node.origin, serviceKey: node.serviceKey, owner: owner.pubkey }
  const calls: unknown[] = []
  const options = { now: () => NOW, forwarderDevice: f.identity.pubkey, fetcher: (async (_, init) => {
    calls.push(JSON.parse(String(init?.body)))
    return response({ enrolled: true, forwarderReserved: calls.length > 1 })
  }) as typeof fetch }
  await expect(enrolNodeRoom(pair, f.node, owner, options)).rejects.toMatchObject({ reason: 'invalid' })
  await expect(enrolNodeRoom({ ...pair, hosted: true }, node, owner, options)).rejects.toMatchObject({ reason: 'invalid' })
  await expect(enrolNodeRoom(pair, node, owner, { ...options, forwarderDevice: owner.pubkey })).rejects.toMatchObject({ reason: 'invalid' })
  expect(calls).toHaveLength(0)
  await expect(enrolNodeRoom(pair, node, owner, options)).rejects.toMatchObject({ reason: 'invalid' })
  await enrolNodeRoom(pair, node, owner, options)
  expect(calls[0]).toEqual({ room: f.room, authority: node.authority, inviter: node.authority, ends: node.endsAt, forwarderDevice: f.identity.pubkey })
  expect(calls[1]).toEqual(calls[0])
})

it('requires the current transport grant, pinned route and room deadline for forwarder logins', async () => {
  const f = fixture(), endsAt = NOW + 3600
  const node = readNodeRoom(signNodeRoom({ authoritySk: f.authority, room: f.room, origin: f.node.origin,
    serviceKey: f.node.serviceKey, now: NOW, endsAt }), NOW)!
  const grant = buildGrant({ authoritySk: f.authority, roomId: f.room, device: f.identity.pubkey, server: 'node.example',
    scopes: ['turn'], grantId: '02'.repeat(16), createdAt: NOW, expiration: NOW + 7200 })
  const access = { state: 'active', event: grant, forwarderReserved: true, offer: f.access.offer }
  const login = { ...f.login(), accessExpiresAt: endsAt }
  let calls = 0
  const options = (reply: unknown, issued: unknown = login) => ({ now: () => NOW, fetcher: (async url => {
    calls++
    if (String(url).endsWith('/access')) return response(reply)
    return response(issued)
  }) as typeof fetch })
  await expect(nodeForwarderCredentials(f.node, grant, f.identity, options(access))).rejects.toMatchObject({ reason: 'invalid' })
  await expect(nodeForwarderCredentials(node, f.grant, f.identity, options(access))).rejects.toMatchObject({ reason: 'invalid' })
  await expect(nodeForwarderCredentials(node, grant, localIdentity(generateSecretKey()), options(access))).rejects.toMatchObject({ reason: 'invalid' })
  expect(calls).toBe(0)
  for (const change of [{ forwarderReserved: false }, { event: f.grant }, { state: 'removed' },
    { offer: { ...access.offer, endpoint: 'https://other.example' } }]) {
    await expect(nodeForwarderCredentials(node, grant, f.identity, options({ ...access, ...change }))).rejects.toMatchObject({ reason: 'invalid' })
  }
  expect(calls).toBe(4)
  for (const change of [{ accessExpiresAt: endsAt + 1 }, { urls: ['turn:other.example:3478'] }]) {
    await expect(nodeForwarderCredentials(node, grant, f.identity, options(access, { ...login, ...change }))).rejects.toMatchObject({ reason: 'invalid' })
  }
  await expect(nodeForwarderCredentials(node, grant, f.identity, options(access))).resolves.toEqual(login)
})

it('sends only the protocol fields when enrolling or submitting a Veil proof', async () => {
  const f = fixture(), endsAt = NOW + 3600
  const node = readNodeRoom(signNodeRoom({ authoritySk: f.authority, room: f.room, origin: f.node.origin,
    serviceKey: f.node.serviceKey, now: NOW, endsAt }), NOW)!
  const member = generateSecretKey(), members = [getPublicKey(member), getPublicKey(generateSecretKey())]
  const veil = { startsAt: NOW, members }
  const audience = `wok-room:${node.room}`
  const challenge = createAdmissionChallenge({ applicantPubkey: f.identity.pubkey, audience, issuedAt: NOW, expiresAt: NOW + 120, nonce: '15'.repeat(32) })
  const gate = createAnonymousAdmissionGate({ ...veil, audience, endsAt })
  const admission = gate.createRequest(challenge, Buffer.from(f.device).toString('hex'), Buffer.from(member).toString('hex'), NOW)
  const sent: unknown[] = []
  const fetcher: typeof fetch = async (url, init) => {
    sent.push(JSON.parse(String(init?.body)))
    if (String(url).endsWith('/enrol')) return response({ enrolled: true })
    if (String(url).endsWith('/challenge')) return response(challenge)
    return response({ sessionPubkey: f.identity.pubkey, expiresAt: endsAt })
  }
  const owner = localIdentity(generateSecretKey()), pair = { v: 1 as const, origin: node.origin, serviceKey: node.serviceKey, owner: owner.pubkey }
  const options = { now: () => NOW, fetcher }, localState = 'sensitive fixture metadata'
  const enrolment = { ...veil, localState }
  const proof = { ...admission, localState, challenge: { ...admission.challenge, localState },
    presentation: { ...admission.presentation, localState }, proof: { ...admission.proof, localState } }
  await enrolNodeRoom(pair, node, owner, { ...options, veil: enrolment })
  expect(await requestNodeVeilChallenge(node, f.identity, options)).toEqual(challenge)
  await submitNodeVeilAdmission(node, f.identity, proof, options)

  expect(sent).toEqual([
    { room: node.room, authority: node.authority, inviter: node.authority, ends: endsAt, veil },
    { room: node.room }, { room: node.room, request: admission },
  ])
})

it('resumes Veil admission only for the pinned room and requesting device', async () => {
  const f = fixture(), endsAt = NOW + 3600
  const node = readNodeRoom(signNodeRoom({ authoritySk: f.authority, room: f.room, origin: f.node.origin,
    serviceKey: f.node.serviceKey, now: NOW, endsAt }), NOW)!
  const admission = { sessionPubkey: f.identity.pubkey, expiresAt: endsAt }
  const fetcher = vi.fn<typeof fetch>(async () => response(admission))
  const options = { now: () => NOW, fetcher }
  expect(await resumeNodeVeilAdmission(node, f.identity, options)).toEqual({ admission })
  expect(fetcher).toHaveBeenCalledWith('https://node.example/node/v1/veil/challenge',
    expect.objectContaining({ body: JSON.stringify({ room: node.room, resume: true }) }))
  fetcher.mockResolvedValueOnce(response({ ...admission, sessionPubkey: node.authority }))
  await expect(resumeNodeVeilAdmission(node, f.identity, options)).rejects.toThrow()
  fetcher.mockResolvedValueOnce(response({ ...admission, expiresAt: endsAt + 1 }))
  await expect(resumeNodeVeilAdmission(node, f.identity, options)).rejects.toThrow()
})

describe('node TURN route gathering', () => {
  async function setup(onCallRefused?: (code: 486 | 508) => void, rebuildPeers?: (context?: PeerContext) => boolean) {
    const f = fixture({ udpTcp: 34790, tls: 53499 }); let issued = 0
    const fetcher = vi.fn(async () => response(f.login(NOW, String(++issued).padStart(24, '0')))) as unknown as typeof fetch
    class Connection extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'; iceGatheringState = 'new'
      localDescription: RTCSessionDescriptionInit | null | undefined
      restartIce = vi.fn()
      setConfiguration = vi.fn((configuration: RTCConfiguration) => { this.configuration = configuration })
      constructor(public configuration: RTCConfiguration) { super() }
      getConfiguration() { return this.configuration }
      fire(type: string, fields: object = {}) { this.dispatchEvent(Object.assign(new globalThis.Event(type), fields)) }
      gather() { this.iceGatheringState = 'gathering'; this.fire('icegatheringstatechange') }
      exhausted() { this.iceGatheringState = 'complete'; this.fire('icegatheringstatechange') }
      close() { this.signalingState = 'closed' }
    }
    const contexts = [{ tier: 'turn' as const, remoteDevice: 'ab'.repeat(32) }, { tier: 'turn' as const, remoteDevice: 'cd'.repeat(32) }]
    const reopenSignalling = vi.fn()
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => NOW, PeerConnection: Connection as unknown as typeof RTCPeerConnection, onCallRefused, rebuildPeers, onRecovering: reopenSignalling })
    const create = (index = 0) => managed.factory(contexts[index]) as unknown as Connection
    const urls = (peer: Connection) => peer.configuration.iceServers![0]!.urls
    return { ...f, managed, create, urls, fetcher, reopenSignalling }
  }

  it('bounds retiring media by its original login even after all-peer credential renewal', async () => {
    vi.useFakeTimers(); const f = fixture(); let clock = NOW, ticks = 0, issued = 0
    class Connection extends EventTarget {
      signalingState = 'stable'; connectionState = 'connected'
      constructor(_: RTCConfiguration) { super() }
      close() { this.signalingState = 'closed' }
    }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access, {
      fetcher: (async () => response(f.login(clock, String(++issued).padStart(24, '0')))) as typeof fetch,
      now: () => clock, monotonic: () => ticks, rebuildPeers: () => true,
      PeerConnection: Connection as unknown as typeof RTCPeerConnection,
    })
    try {
      const old = managed.factory()
      clock += 295; ticks = 295_000; await managed.reconnect()
      const current = managed.factory(); managed.factory.onRetiring!(old)
      await vi.advanceTimersByTimeAsync(4_999); expect(old.signalingState).toBe('stable')
      clock += 5; ticks += 5_000; await vi.advanceTimersByTimeAsync(1)
      expect(old.signalingState).toBe('closed'); expect(current.signalingState).toBe('stable')
    } finally { managed.close() }
  })
  it.each(['new', 'connecting', 'disconnected', 'failed'])('releases retired %s transports before starting replacements', async state => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const old = f.create(); old.connectionState = state
      f.managed.factory.onRetiring!(old as unknown as ReturnType<typeof f.managed.factory>)
      expect(old.signalingState).toBe('closed')
      expect(f.fetcher).toHaveBeenCalledTimes(1)
    } finally { f.managed.close() }
  })
  it('releases a retiring allocation if that login already reached its quota, without asking for another', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const old = f.create(), sibling = f.create(1)
      for (const peer of [old, sibling]) {
        peer.gather(); peer.fire('icecandidate', { candidate: { type: 'relay' } })
        peer.connectionState = 'connected'; peer.fire('connectionstatechange')
      }
      // A VPN and several other interfaces can fill a login before
      // gathering finishes, even though one candidate carries the call.
      old.fire('icecandidateerror', { errorCode: 486 })
      await vi.advanceTimersByTimeAsync(5000)
      expect(old.signalingState).toBe('stable')
      const login = old.configuration.iceServers![0]!.username
      f.managed.factory.onRetiring!(old as unknown as ReturnType<typeof f.managed.factory>)
      expect(old.signalingState).toBe('closed')
      expect(sibling.signalingState).toBe('stable')
      const next = f.create()
      expect(next.configuration.iceServers![0]!.username).toBe(login)
      expect(f.fetcher).toHaveBeenCalledTimes(1)
      expect(f.reopenSignalling).not.toHaveBeenCalled()
    } finally { f.managed.close() }
  })
  it('keeps the handover when a replacement already has its own login budget', async () => {
    vi.useFakeTimers(); const f = await setup(undefined, () => true)
    try {
      const old = f.create()
      old.gather(); old.fire('icecandidate', { candidate: { type: 'relay' } })
      old.connectionState = 'connected'; old.fire('connectionstatechange')
      old.fire('icecandidateerror', { errorCode: 486 })
      await f.managed.reconnect()
      f.managed.factory.onRetiring!(old as unknown as ReturnType<typeof f.managed.factory>)
      expect(old.signalingState).toBe('stable')
      expect(f.create().configuration.iceServers![0]!.username).not.toBe(old.configuration.iceServers![0]!.username)
      expect(f.fetcher).toHaveBeenCalledTimes(2)
    } finally { f.managed.close() }
  })
  it('keeps a failed three-peer rebuild inside the replacement connection budget', async () => {
    vi.useFakeTimers(); const f = fixture(), active = new Set<Connection>()
    class Connection extends EventTarget {
      signalingState = 'stable'; connectionState = 'disconnected'
      constructor(readonly configuration: RTCConfiguration) {
        super()
        if (active.size >= 4) throw Error('TURN quota: three current transports and one replacement')
        active.add(this)
      }
      close() { this.signalingState = 'closed'; active.delete(this) }
    }
    const fetcher = vi.fn(async () => response(f.login())) as unknown as typeof fetch
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => NOW, PeerConnection: Connection as unknown as typeof RTCPeerConnection })
    try {
      const old = Array.from({ length: 3 }, () => managed.factory())
      expect(active.size).toBe(3)
      expect(() => {
        for (const peer of old) { managed.factory.onRetiring!(peer); managed.factory() }
      }).not.toThrow()
      expect(active.size).toBe(3)
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally { managed.close() }
    expect(active.size).toBe(0)
  })
  it('requires a named relay to appear in both the signed room and every fresh login', async () => {
    const f = fixture({ udpTcp: 34790, tls: 53499 })
    const tcp = f.node.turnUrls.find(url => /^turn:.*transport=tcp$/.test(url))!
    const udp = f.node.turnUrls.find(url => url.endsWith('transport=udp'))!
    class Connection extends EventTarget {
      signalingState = 'stable'
      constructor(readonly configuration: RTCConfiguration) { super() }
      close() { this.signalingState = 'closed' }
    }
    const access = vi.fn(async () => f.access)
    const fetcher = vi.fn(async () => response(f.login()))
    const options = { PeerConnection: Connection as unknown as typeof RTCPeerConnection,
      fetcher, now: () => NOW, requiredTurnUrl: tcp }
    const managed = await nodeCallFactory(f.node, f.identity, access, options)
    try {
      options.requiredTurnUrl = udp
      const peer = managed.factory() as unknown as Connection
      expect(peer.configuration.iceTransportPolicy).toBe('relay')
      expect(peer.configuration.iceServers![0].urls).toEqual([tcp])
      expect(managed.currentIceServers()[0].urls).toEqual([tcp])
      fetcher.mockResolvedValueOnce(response({ ...f.login(), urls: [udp] }))
      await managed.reconnect()
      expect(peer.signalingState).toBe('closed')
      expect(managed.currentIceServers()).toEqual([])
      expect(() => managed.factory()).toThrow()
    } finally { managed.close() }
    access.mockClear()
    await expect(nodeCallFactory(f.node, f.identity, access, { ...options, requiredTurnUrl: 'turn:unapproved.invalid:3478' }))
      .rejects.toMatchObject({ reason: 'invalid' })
    expect(access).not.toHaveBeenCalled()
    fetcher.mockResolvedValueOnce(response({ ...f.login(), urls: [udp] }))
    await expect(nodeCallFactory(f.node, f.identity, access, { ...options, requiredTurnUrl: tcp }))
      .rejects.toMatchObject({ reason: 'refused' })
    fetcher.mockResolvedValueOnce(response({ ...f.login(), urls: [tcp, 'turn:unapproved.invalid:3478'] }))
    await expect(nodeCallFactory(f.node, f.identity, access, { ...options, requiredTurnUrl: tcp }))
      .rejects.toMatchObject({ reason: 'invalid' })
  })
  it('gathers one UDP route per peer rather than allocating all four advertised routes', async () => {
    const f = await setup()
    try {
      expect(f.node.turnUrls).toHaveLength(4)
      for (let index = 0; index < 4; index++) expect(f.urls(f.create())).toEqual([f.node.turnUrls.find(url => url.endsWith('transport=udp'))])
    } finally { f.managed.close() }
  })
  it('falls back to TLS 443 when UDP gathering stalls, without restarting a healthy peer', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const blocked = f.create(), healthy = f.create(1), oldLogin = blocked.configuration.iceServers![0]!.username
      blocked.gather(); healthy.gather(); healthy.fire('icecandidate', { candidate: { type: 'relay' } })
      await vi.advanceTimersByTimeAsync(4000)
      expect(f.urls(blocked)).toEqual([f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))])
      expect(blocked.configuration.iceServers![0]!.username).not.toBe(oldLogin)
      expect(blocked.restartIce).toHaveBeenCalledTimes(1)
      expect(healthy.restartIce).not.toHaveBeenCalled(); expect(healthy.setConfiguration).not.toHaveBeenCalled()
      expect(f.fetcher).toHaveBeenCalledTimes(2)
    } finally { f.managed.close() }
  })
  it('tries remaining pinned routes once and stops after all transports are unreachable', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create()
      const expected = [f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url)), f.node.turnUrls.find(url => /^turns:.*:53499\?/.test(url)), f.node.turnUrls.find(url => /^turn:.*transport=tcp$/.test(url))]
      for (const url of expected) {
        peer.gather(); peer.fire('icecandidateerror', { errorCode: 701 }); peer.exhausted(); await vi.advanceTimersByTimeAsync(4000)
        expect(f.urls(peer)).toEqual([url])
      }
      peer.gather(); peer.fire('icecandidateerror', { errorCode: 701 }); peer.exhausted(); await vi.advanceTimersByTimeAsync(20000)
      expect(f.fetcher).toHaveBeenCalledTimes(4); expect(peer.restartIce).toHaveBeenCalledTimes(3)
      expect(f.reopenSignalling, 'probing each TURN route must retain the authenticated room and admission sockets').not.toHaveBeenCalled()
      expect(peer.configuration.iceTransportPolicy).toBe('relay')
    } finally { f.managed.close() }
  })
  it('keeps a route switch when the other device replaces the pair before the new login arrives', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const first = f.create(), tls443 = [f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))]
      // Both devices give up on a dead route on the same beat, so the other
      // device's fresh offer can replace this pair while its login is minting.
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      const respond = vi.mocked(f.fetcher).getMockImplementation()!
      vi.mocked(f.fetcher).mockImplementationOnce(async (...args) => { await held; return respond(...args) })
      first.gather(); first.fire('icecandidateerror', { errorCode: 701 }); first.exhausted()
      await vi.advanceTimersByTimeAsync(4000)
      expect(f.fetcher).toHaveBeenCalledTimes(2)
      first.close(); f.create()
      release(); await vi.advanceTimersByTimeAsync(0)
      expect(f.urls(f.create(1)), 'a pair made after the login arrives starts on the next route').toEqual(tls443)
    } finally { f.managed.close() }
  })
  it('falls back when a gathered route fails its checks and ignores errors from the old URL', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create(), udp = f.urls(peer) as string[]
      peer.gather(); peer.fire('icecandidate', { candidate: { type: 'relay' } })
      await vi.advanceTimersByTimeAsync(5000); expect(f.fetcher).toHaveBeenCalledTimes(1)
      peer.connectionState = 'failed'; peer.fire('connectionstatechange'); await vi.advanceTimersByTimeAsync(0)
      expect(f.urls(peer)).toEqual([f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))])
      peer.gather(); peer.fire('icecandidateerror', { errorCode: 701, url: udp[0] })
      peer.fire('icecandidate', { candidate: { type: 'relay' } })
      await vi.advanceTimersByTimeAsync(5000); expect(f.fetcher).toHaveBeenCalledTimes(2)
      expect(f.urls(f.create(1))).toEqual(f.urls(peer))
      await f.managed.reconnect()
      expect(f.urls(peer)).toEqual(udp)
    } finally { f.managed.close() }
  })
  it('reuses a connected TLS route on reconnect and probes every other pinned route if the new network blocks it', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const old = f.create(), udp = f.urls(old)
      old.gather(); old.exhausted(); await vi.advanceTimersByTimeAsync(4000)
      const tls443 = f.urls(old), login = old.configuration.iceServers![0]!.username
      expect(tls443).toEqual([f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))])
      old.gather(); old.fire('icecandidate', { candidate: { type: 'relay' } })
      old.connectionState = 'connected'; old.fire('connectionstatechange')
      await f.managed.reconnect()
      expect(f.urls(old)).toEqual(tls443)
      expect(old.configuration.iceServers![0]!.username).not.toBe(login)
      f.managed.factory.onRetiring!(old as unknown as ReturnType<typeof f.managed.factory>)
      const next = f.create()
      expect(f.urls(next)).toEqual(tls443)
      // An old transport can keep playing through handover without proving
      // the route is usable for a new allocation.
      for (const urls of [udp, [f.node.turnUrls.find(url => /^turns:.*:53499\?/.test(url))],
        [f.node.turnUrls.find(url => /^turn:.*transport=tcp$/.test(url))]]) {
        next.gather(); next.exhausted(); await vi.advanceTimersByTimeAsync(4000)
        expect(f.urls(next)).toEqual(urls)
        expect(next.configuration.iceTransportPolicy).toBe('relay')
      }
      next.gather(); next.exhausted(); await vi.advanceTimersByTimeAsync(5000)
      expect(next.restartIce).toHaveBeenCalledTimes(3)
    } finally { f.managed.close() }
  })
  it('keeps a connected route through an empty later gathering round', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create(), route = f.urls(peer)
      peer.gather(); peer.fire('icecandidate', { candidate: { type: 'relay' } })
      peer.connectionState = 'connected'; peer.fire('connectionstatechange')
      peer.gather(); peer.exhausted(); await vi.advanceTimersByTimeAsync(5000)
      expect(f.fetcher).toHaveBeenCalledTimes(1); expect(peer.restartIce).not.toHaveBeenCalled()
      expect(f.urls(f.create(1))).toEqual(route)
    } finally { f.managed.close() }
  })
  it('does not spend a route on an abandoned local offer', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create()
      peer.gather(); peer.localDescription = null; peer.exhausted()
      await vi.advanceTimersByTimeAsync(5000)
      expect(f.fetcher).toHaveBeenCalledTimes(1); expect(peer.restartIce).not.toHaveBeenCalled()
      peer.localDescription = { type: 'offer', sdp: 'v=0\r\n' }
      peer.gather(); peer.exhausted(); await vi.advanceTimersByTimeAsync(4000)
      expect(f.fetcher).toHaveBeenCalledTimes(2)
      expect(f.urls(peer)).toEqual([f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))])
    } finally { f.managed.close() }
  })
  it('repairs one failed pair on the relay route another pair is using', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const probe = f.create(); probe.gather(); await vi.advanceTimersByTimeAsync(4000)
      const tls = f.urls(probe); probe.close()
      const healthy = f.create(1), failed = f.create()
      for (const peer of [healthy, failed]) { peer.gather(); peer.fire('icecandidate', { candidate: { type: 'relay' } }) }
      healthy.connectionState = 'connected'; healthy.fire('connectionstatechange')
      failed.connectionState = 'failed'; failed.fire('connectionstatechange')
      await vi.advanceTimersByTimeAsync(0)
      expect(f.urls(failed)).toEqual(tls); expect(f.urls(f.create())).toEqual(tls)
      expect(f.fetcher).toHaveBeenCalledTimes(3); expect(failed.restartIce).toHaveBeenCalledTimes(1)
      expect(healthy.restartIce).not.toHaveBeenCalled(); expect(healthy.setConfiguration).not.toHaveBeenCalled()
    } finally { f.managed.close() }
  })
  it.each(['empty gathering', 'failed checks'])('retries an established route before changing transports, then permits %s fallback', async reason => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peers = [f.create(), f.create(1)], route = f.urls(peers[0]!)
      for (const peer of peers) {
        peer.gather(); peer.fire('icecandidate', { candidate: { type: 'relay' } })
        peer.connectionState = 'connected'; peer.fire('connectionstatechange')
      }
      for (const peer of peers) peer.connectionState = 'failed'
      for (const peer of peers) peer.fire('connectionstatechange')
      await vi.advanceTimersByTimeAsync(0)
      for (const peer of peers) { expect(f.urls(peer)).toEqual(route); expect(peer.restartIce).toHaveBeenCalledTimes(1) }
      expect(f.fetcher).toHaveBeenCalledTimes(2); expect(f.urls(f.create())).toEqual(route)
      // The fresh repair can still discover a genuinely blocked route.
      peers[0]!.gather()
      if (reason === 'empty gathering') { peers[0]!.exhausted(); await vi.advanceTimersByTimeAsync(4000) }
      else {
        peers[0]!.fire('icecandidate', { candidate: { type: 'relay' } })
        peers[0]!.fire('connectionstatechange'); await vi.advanceTimersByTimeAsync(0)
      }
      expect(f.urls(peers[0]!)).toEqual([f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))])
      expect(f.fetcher).toHaveBeenCalledTimes(3)
      expect(f.reopenSignalling, 'the established outage reopens signalling once across both peers and the subsequent TURN fallback').toHaveBeenCalledTimes(1)
    } finally { f.managed.close() }
  })
  it.each(['recovered', 'still failed', 'health restart', 'health restart after recovery', 'health restart before loss', 'full rotation'] as const)(
    'applies a deferred peer mint to the current recovery condition: %s', async scenario => {
      vi.useFakeTimers()
      const rebuild = vi.fn(() => false), f = await setup(undefined, rebuild)
      try {
        const peer = f.create(), sibling = f.create(1)
        for (const pc of [peer, sibling]) {
          pc.gather(); pc.fire('icecandidate', { candidate: { type: 'relay' } })
          pc.connectionState = 'connected'; pc.fire('connectionstatechange')
        }
        let release!: (value: Response) => void
        vi.mocked(f.fetcher).mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
        const restart = vi.fn()
        const protocolRestart = () => f.managed.factory.onIceRestart!(peer as unknown as ReturnType<typeof f.managed.factory>, restart)
        // A watchdog can independently request a restart on a connected transport.
        if (scenario === 'health restart before loss') protocolRestart()
        if (scenario !== 'health restart') {
          peer.connectionState = 'failed'; peer.fire('connectionstatechange')
        }
        protocolRestart()
        await vi.advanceTimersByTimeAsync(0)
        expect(f.fetcher).toHaveBeenCalledTimes(2)
        expect(f.reopenSignalling).toHaveBeenCalledExactlyOnceWith('probe')
        expect(rebuild).not.toHaveBeenCalled()
        if (scenario !== 'still failed' && scenario !== 'health restart') {
          peer.connectionState = 'connected'; peer.fire('connectionstatechange')
        }
        if (scenario === 'health restart after recovery') protocolRestart()
        if (scenario === 'full rotation') await vi.advanceTimersByTimeAsync(240_000)
        release(response(f.login(NOW, '12'.repeat(12)))); await vi.advanceTimersByTimeAsync(0)
        if (scenario === 'recovered') {
          expect(rebuild).not.toHaveBeenCalled()
          expect(restart).not.toHaveBeenCalled()
          expect(peer.setConfiguration).not.toHaveBeenCalled()
          // The obsolete continuation must not run on the next full rotation.
          await vi.advanceTimersByTimeAsync(240_000)
          expect(rebuild).toHaveBeenCalledTimes(1)
          expect(restart).not.toHaveBeenCalled()
          expect(peer.restartIce).toHaveBeenCalledTimes(1)
        } else {
          expect(rebuild).toHaveBeenCalledTimes(1)
          expect(restart).toHaveBeenCalledTimes(1)
          expect(sibling.restartIce).toHaveBeenCalledTimes(scenario === 'full rotation' ? 1 : 0)
        }
      } finally { f.managed.close() }
    })

  it('keeps the connecting replacement active when its old transport recovers and retires', async () => {
    vi.useFakeTimers(); const rebuild = vi.fn(() => false), f = await setup(undefined, rebuild)
    try {
      const old = f.create(), sibling = f.create(1)
      for (const peer of [old, sibling]) { peer.connectionState = 'connected'; peer.fire('connectionstatechange') }
      let release!: (value: Response) => void
      vi.mocked(f.fetcher).mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
      old.connectionState = 'disconnected'; old.fire('connectionstatechange')
      await vi.advanceTimersByTimeAsync(0)
      old.connectionState = 'connected'; old.fire('connectionstatechange')
      f.managed.factory.onRetiring!(old as unknown as ReturnType<typeof f.managed.factory>)
      const current = f.create()
      current.connectionState = 'connecting'; current.fire('connectionstatechange')
      const restart = vi.fn()
      f.managed.factory.onIceRestart!(current as unknown as ReturnType<typeof f.managed.factory>, restart)
      release(response(f.login(NOW, '13'.repeat(12)))); await vi.advanceTimersByTimeAsync(0)
      expect(rebuild).toHaveBeenCalledTimes(1); expect(restart).toHaveBeenCalledTimes(1)
      expect(current.setConfiguration).toHaveBeenCalledTimes(1)
      expect(old.setConfiguration).not.toHaveBeenCalled(); expect(sibling.setConfiguration).not.toHaveBeenCalled()
    } finally { f.managed.close() }
  })

  it('keeps the shared route until fresh node access authorises its replacement', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      let release!: (response: Response) => void
      vi.mocked(f.fetcher).mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
      const peer = f.create(), current = f.urls(peer)
      peer.gather(); await vi.advanceTimersByTimeAsync(4000)
      // A remote offer can create another peer while the access request waits.
      expect(f.urls(f.create(1))).toEqual(current)
      release(response(f.login(NOW, '31'.repeat(12)))); await vi.advanceTimersByTimeAsync(0)
      expect(f.urls(peer)).toEqual([f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))])
      expect(f.urls(f.create(1))).toEqual(f.urls(peer))
    } finally { f.managed.close() }
  })
  it('retries the current route after unavailable access before trusting offline gathering failure', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create(); peer.gather(); await vi.advanceTimersByTimeAsync(4000)
      const tls = f.urls(peer)
      peer.connectionState = 'connected'; peer.fire('connectionstatechange')
      vi.mocked(f.fetcher).mockRejectedValueOnce(new TypeError('Network is offline'))
      peer.connectionState = 'failed'; peer.fire('connectionstatechange'); await vi.advanceTimersByTimeAsync(0)
      let release!: (response: Response) => void
      vi.mocked(f.fetcher).mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
      const incoming = f.create(1); incoming.gather(); await vi.advanceTimersByTimeAsync(4000)
      release(response(f.login(NOW, '32'.repeat(12)))); await vi.advanceTimersByTimeAsync(0)
      expect(f.urls(peer)).toEqual(tls); expect(f.urls(incoming)).toEqual(tls)
      expect(f.urls(f.create())).toEqual(tls)
      // A fresh post-recovery gathering can still discover a blocked TLS route.
      incoming.gather(); await vi.advanceTimersByTimeAsync(4000)
      expect(f.urls(incoming)).toEqual([f.node.turnUrls.find(url => /^turns:.*:53499\?/.test(url))])
    } finally { f.managed.close() }
  })
  it.each(['requesting peer', 'another peer'])('keeps a route proven by %s while fresh access waits', async which => {
    vi.useFakeTimers(); const f = await setup()
    try {
      let release!: (response: Response) => void
      vi.mocked(f.fetcher).mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
      const blocked = f.create(), other = f.create(1), current = f.urls(blocked)
      blocked.gather(); await vi.advanceTimersByTimeAsync(4000)
      const connected = which === 'requesting peer' ? blocked : other
      connected.connectionState = 'connected'; connected.fire('connectionstatechange')
      release(response(f.login(NOW, '33'.repeat(12)))); await vi.advanceTimersByTimeAsync(0)
      expect(f.urls(blocked)).toEqual(current); expect(f.urls(f.create())).toEqual(current)
    } finally { f.managed.close() }
  })
  it('coalesces two blocked peers onto the same fallback instead of skipping TLS 443', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      let release!: (response: Response) => void
      vi.mocked(f.fetcher).mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
      const peers = [f.create(), f.create(1)]
      for (const peer of peers) { peer.gather(); peer.fire('icecandidateerror', { errorCode: 701 }); peer.exhausted() }
      await vi.advanceTimersByTimeAsync(4000)
      expect(f.fetcher).toHaveBeenCalledTimes(2)
      release(response(f.login(NOW, '02'.repeat(12)))); await vi.advanceTimersByTimeAsync(0)
      for (const peer of peers) expect(f.urls(peer)).toEqual([f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))])
    } finally { f.managed.close() }
  })
  it('keeps a URL whose IPv4 relay candidate follows an address-family error', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create(); peer.gather(); peer.fire('icecandidateerror', { errorCode: 701 })
      await vi.advanceTimersByTimeAsync(100)
      peer.fire('icecandidate', { candidate: { type: 'relay' } }); peer.exhausted()
      await vi.advanceTimersByTimeAsync(5000)
      expect(f.fetcher).toHaveBeenCalledTimes(1); expect(peer.restartIce).not.toHaveBeenCalled()
    } finally { f.managed.close() }
  })
  it('falls back when a browser with UDP disabled reports only gathering complete', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create(); peer.exhausted(); await vi.advanceTimersByTimeAsync(4000)
      expect(f.urls(peer)).toEqual([f.node.turnUrls.find(url => /^turns:.*:443\?/.test(url))])
      expect(peer.restartIce).toHaveBeenCalledTimes(1)
    } finally { f.managed.close() }
  })
  it('lets a replacement gathering round finish after an empty rollback round', async () => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create(); peer.gather(); peer.exhausted()
      await vi.advanceTimersByTimeAsync(100)
      peer.gather(); peer.fire('icecandidate', { candidate: { type: 'relay' } }); peer.exhausted()
      await vi.advanceTimersByTimeAsync(5000)
      expect(f.fetcher).toHaveBeenCalledTimes(1); expect(peer.restartIce).not.toHaveBeenCalled()
    } finally { f.managed.close() }
  })
  it.each([401, 403, 486, 508])('does not treat TURN refusal %s as a blocked route', async code => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create(); peer.gather(); peer.fire('icecandidateerror', { errorCode: code })
      await vi.advanceTimersByTimeAsync(10000)
      expect(f.fetcher).toHaveBeenCalledTimes(1); expect(peer.restartIce).not.toHaveBeenCalled()
    } finally { f.managed.close() }
  })
  it('reports capacity refusals to the embedding, and never an access refusal', async () => {
    const refused = vi.fn(), f = await setup(refused)
    try {
      const peer = f.create(); peer.gather()
      for (const errorCode of [401, 403, 701, 486, 508]) peer.fire('icecandidateerror', { errorCode })
      expect(refused.mock.calls).toEqual([[486], [508]])
      peer.fire('icecandidateerror', { errorCode: 486, url: 'turn:elsewhere.example:3478' })
      expect(refused).toHaveBeenCalledTimes(2)
    } finally { f.managed.close() }
  })
  it.each(['closed', 'retiring', 'stopped'])('cancels route fallback for a %s peer', async state => {
    vi.useFakeTimers(); const f = await setup()
    try {
      const peer = f.create(); peer.gather()
      if (state === 'closed') peer.close()
      else if (state === 'retiring') f.managed.factory.onRetiring!(peer as unknown as ReturnType<typeof f.managed.factory>)
      else f.managed.close()
      await vi.advanceTimersByTimeAsync(10000)
      expect(f.fetcher).toHaveBeenCalledTimes(1); expect(peer.restartIce).not.toHaveBeenCalled()
    } finally { f.managed.close() }
  })
})
describe('scheduled login rotation in place', () => {
  const sdp = (ufrag: string) => `v=0\r\na=ice-ufrag:${ufrag}\r\na=ice-pwd:${'p'.repeat(22)}\r\n`
  const ufragOf = (peer: { localDescription: { sdp: string } | null }) => /a=ice-ufrag:(\S+)/.exec(peer.localDescription!.sdp)![1]!
  async function setup(options: { usernameFragment?: boolean; replaces?: boolean; allowed?: () => boolean; throws?: boolean } = {}) {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(), start = Date.now(); let clock = NOW, issued = 0, generation = 0
    const fetcher = vi.fn(async () => response(f.login(clock, String(++issued).padStart(24, '0')))) as unknown as typeof fetch
    class Connection extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'; iceGatheringState = 'complete'
      localDescription: { type: string; sdp: string } | null = { type: 'offer', sdp: sdp(`u${++generation}`) }
      /** The selected pair's local candidate. */
      selected: { type: string; ufrag: string } = { type: 'relay', ufrag: ufragOf(this) }
      restartIce = vi.fn()
      setConfiguration = vi.fn((configuration: RTCConfiguration) => {
        if (options.throws) throw new DOMException('refused', 'InvalidModificationError')
        this.configuration = configuration
      })
      constructor(public configuration: RTCConfiguration) { super() }
      async getStats() {
        const local: Record<string, unknown> = { id: 'L', type: 'local-candidate', candidateType: this.selected.type }
        if (options.usernameFragment !== false) local.usernameFragment = this.selected.ufrag
        return new Map<string, unknown>([['T', { id: 'T', type: 'transport', selectedCandidatePairId: 'P' }],
          ['P', { id: 'P', type: 'candidate-pair', localCandidateId: 'L' }], ['L', local]])
      }
      state(value: string) { this.connectionState = value; this.dispatchEvent(new globalThis.Event('connectionstatechange')) }
      close() { this.signalingState = 'closed' }
    }
    const contexts = [{ tier: 'turn' as const, remoteDevice: 'ab'.repeat(32) }, { tier: 'turn' as const, remoteDevice: 'cd'.repeat(32) }]
    const live = new Map<string, { peer: Connection; restart: ReturnType<typeof vi.fn>; settled: ReturnType<typeof vi.fn> }>()
    const open = (context: PeerContext) => {
      const peer = managed.factory(context) as unknown as Connection
      // The protocol's restart offers from a new local ICE generation.
      const restart = vi.fn(() => { peer.localDescription = { type: 'offer', sdp: sdp(`u${++generation}`) } })
      const settled = vi.fn()
      managed.factory.onIceRestartReady!(peer as unknown as ReturnType<typeof managed.factory>, restart, settled)
      peer.state('connected')
      live.set(context.remoteDevice!, { peer, restart, settled })
      return live.get(context.remoteDevice!)!
    }
    const rebuildPeers = vi.fn((context?: PeerContext, _recovery?: { rearmExhausted: true }, keep?: ReadonlySet<string>) => {
      if (context && options.replaces === false) return true
      for (const target of contexts) if ((!context || context.remoteDevice === target.remoteDevice) && !keep?.has(target.remoteDevice)) {
        live.get(target.remoteDevice)?.peer.close(); open(target)
      }
      return true
    })
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access, { fetcher, now: () => clock, monotonic: () => Date.now() - start,
      allowed: options.allowed, rebuildPeers, PeerConnection: Connection as unknown as typeof RTCPeerConnection })
    for (const context of contexts) open(context)
    const advance = async (seconds: number) => { clock += seconds; await vi.advanceTimersByTimeAsync(seconds * 1000) }
    const move = (entry: { peer: Connection }) => { entry.peer.selected = { type: 'relay', ufrag: ufragOf(entry.peer) } }
    return { f, managed, contexts, live, rebuildPeers, fetcher, advance, move }
  }

  it('restarts healthy connections on the new login and keeps them once the move is proven', async () => {
    const t = await setup()
    try {
      const [a, b] = t.contexts.map(context => t.live.get(context.remoteDevice!)!)
      const before = a!.peer.configuration.iceServers![0]!.username
      await t.advance(240)
      expect(t.rebuildPeers).toHaveBeenCalledExactlyOnceWith(undefined, { rearmExhausted: true }, new Set(t.contexts.map(c => c.remoteDevice)))
      for (const entry of [a!, b!]) {
        expect(entry.peer.setConfiguration).toHaveBeenCalledOnce()
        expect(entry.peer.configuration.iceServers![0]!.username).not.toBe(before)
        expect(entry.peer.configuration.iceTransportPolicy).toBe('relay')
        expect(entry.restart).toHaveBeenCalledOnce(); expect(entry.peer.restartIce).not.toHaveBeenCalled()
        t.move(entry)
      }
      await t.advance(1)
      expect(a!.settled).toHaveBeenCalledOnce(); expect(b!.settled).toHaveBeenCalledOnce()
      expect(t.managed.diagnostics()).toMatchObject({ rotatedInPlace: 2, rotationFallbacks: 0 })
      // Past the re-check and the old login's deadline: still the same connections.
      await t.advance(60)
      expect(a!.peer.signalingState).toBe('stable'); expect(b!.peer.signalingState).toBe('stable')
      expect(t.live.get(t.contexts[0]!.remoteDevice!)).toBe(a)
      expect(t.rebuildPeers).toHaveBeenCalledOnce()
      expect(t.managed.diagnostics().rotationFallbacks).toBe(0)
    } finally { t.managed.close() }
  })

  it('replaces a connection whose restart is never proven within the window', async () => {
    const t = await setup()
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      await t.advance(240); t.move(t.live.get(t.contexts[1]!.remoteDevice!)!)
      await t.advance(13); expect(t.rebuildPeers).toHaveBeenCalledOnce()
      await t.advance(1)
      expect(t.rebuildPeers).toHaveBeenLastCalledWith(t.contexts[0])
      expect(a.peer.signalingState).toBe('closed')
      expect(t.managed.diagnostics()).toMatchObject({ rotatedInPlace: 1, rotationFallbacks: 1 })
    } finally { t.managed.close() }
  })

  it('does not accept a selected pair from before the new login was installed', async () => {
    const t = await setup()
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      // The protocol never offered from a new generation: the selected pair
      // still names the ufrag that was current when the new login went in.
      a.restart.mockImplementation(() => {})
      await t.advance(240); t.move(a); t.move(t.live.get(t.contexts[1]!.remoteDevice!)!)
      await t.advance(14)
      expect(t.rebuildPeers).toHaveBeenLastCalledWith(t.contexts[0])
      expect(a.settled).not.toHaveBeenCalled()
    } finally { t.managed.close() }
  })

  it('replaces at once on an engine that does not report the candidate ufrag', async () => {
    const t = await setup({ usernameFragment: false })
    try {
      await t.advance(240); for (const context of t.contexts) t.move(t.live.get(context.remoteDevice!)!)
      await t.advance(1)
      expect(t.rebuildPeers).toHaveBeenCalledTimes(3)
      expect(t.managed.diagnostics()).toMatchObject({ rotatedInPlace: 0, rotationFallbacks: 2 })
      // The next scheduled renewal replaces at once rather than trying again.
      const fresh = t.contexts.map(context => t.live.get(context.remoteDevice!)!)
      await t.advance(239)
      expect(t.rebuildPeers).toHaveBeenLastCalledWith(undefined, { rearmExhausted: true })
      for (const entry of fresh) { expect(entry.peer.setConfiguration).not.toHaveBeenCalled(); expect(entry.peer.signalingState).toBe('closed') }
      expect(t.managed.diagnostics().rotationFallbacks).toBe(2)
    } finally { t.managed.close() }
  })

  it('gives a proven connection its fast per-pair repair back', async () => {
    const t = await setup()
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      await t.advance(240); for (const context of t.contexts) t.move(t.live.get(context.remoteDevice!)!)
      await t.advance(1); expect(a.settled).toHaveBeenCalledOnce()
      const calls = (t.fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls.length
      a.peer.state('disconnected'); await vi.advanceTimersByTimeAsync(0)
      expect(t.fetcher).toHaveBeenCalledTimes(calls + 1)
      expect(t.rebuildPeers).toHaveBeenLastCalledWith(t.contexts[0])
    } finally { t.managed.close() }
  })

  it('keeps the same connections through consecutive scheduled renewals', async () => {
    const t = await setup()
    try {
      const entries = t.contexts.map(context => t.live.get(context.remoteDevice!)!)
      await t.advance(240)
      for (let cycle = 1; cycle <= 3; cycle++) {
        for (const entry of entries) { expect(entry.restart).toHaveBeenCalledTimes(cycle); t.move(entry) }
        await t.advance(1)
        for (const entry of entries) expect(entry.settled).toHaveBeenCalledTimes(cycle)
        await t.advance(239)
      }
      for (const [index, context] of t.contexts.entries()) expect(t.live.get(context.remoteDevice!)).toBe(entries[index])
      for (const entry of entries) expect(entry.peer.signalingState).toBe('stable')
      expect(t.rebuildPeers).toHaveBeenCalledTimes(4)
      expect(t.managed.diagnostics()).toMatchObject({ rotatedInPlace: 6, rotationFallbacks: 0 })
    } finally { t.managed.close() }
  })

  it('tolerates a far-end restart briefly selecting the previous generation at the re-check', async () => {
    const t = await setup()
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      await t.advance(240); for (const context of t.contexts) t.move(t.live.get(context.remoteDevice!)!)
      await t.advance(1)
      const proven = a.peer.selected
      await t.advance(33); a.peer.selected = { type: 'relay', ufrag: 'u0' }
      await t.advance(3); a.peer.selected = proven
      await t.advance(30)
      expect(t.rebuildPeers).toHaveBeenCalledOnce()
      expect(a.peer.signalingState).toBe('stable')
      expect(t.managed.diagnostics().rotationFallbacks).toBe(0)
    } finally { t.managed.close() }
  })

  it('keeps a proven connection when a far-end restart moves its local generation on again', async () => {
    const t = await setup()
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      await t.advance(240); for (const context of t.contexts) t.move(t.live.get(context.remoteDevice!)!)
      await t.advance(1); expect(a.settled).toHaveBeenCalledOnce()
      // Answering the far end's own restart: a newer local generation, while
      // the selected pair stays on the one proven on the new login.
      a.peer.localDescription = { type: 'answer', sdp: sdp('u99') }
      a.peer.dispatchEvent(new globalThis.Event('signalingstatechange'))
      await t.advance(60)
      expect(t.rebuildPeers).toHaveBeenCalledOnce()
      expect(a.peer.signalingState).toBe('stable')
      expect(t.managed.diagnostics()).toMatchObject({ rotatedInPlace: 2, rotationFallbacks: 0 })
    } finally { t.managed.close() }
  })

  it('replaces a connection whose old generation is selected again before the old login ends', async () => {
    const t = await setup()
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      const old = a.peer.selected
      await t.advance(240); for (const context of t.contexts) t.move(t.live.get(context.remoteDevice!)!)
      await t.advance(1); a.peer.selected = old
      await t.advance(38); expect(t.rebuildPeers).toHaveBeenCalledOnce()
      await t.advance(1)
      expect(t.rebuildPeers).toHaveBeenLastCalledWith(t.contexts[0])
      expect(t.managed.diagnostics()).toMatchObject({ rotatedInPlace: 2, rotationFallbacks: 1 })
    } finally { t.managed.close() }
  })

  it('rebuilds every connection when the network changes during the proof', async () => {
    const t = await setup()
    try {
      const kept = t.contexts.map(context => t.live.get(context.remoteDevice!)!)
      await t.advance(240); await t.managed.reconnect()
      expect(t.rebuildPeers).toHaveBeenLastCalledWith()
      for (const entry of kept) expect(entry.peer.signalingState).toBe('closed')
      await t.advance(20)
      expect(t.managed.diagnostics()).toMatchObject({ rotatedInPlace: 0, rotationFallbacks: 0 })
    } finally { t.managed.close() }
  })

  it('lets a per-pair repair during the proof replace the connection without a second fallback', async () => {
    const t = await setup()
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      await t.advance(240); t.move(t.live.get(t.contexts[1]!.remoteDevice!)!)
      // The protocol's own restart timer asks for a per-pair repair.
      t.managed.factory.onIceRestart!(a.peer as unknown as ReturnType<typeof t.managed.factory>, vi.fn())
      await vi.advanceTimersByTimeAsync(0)
      expect(t.rebuildPeers).toHaveBeenLastCalledWith(t.contexts[0])
      expect(a.peer.signalingState).toBe('closed')
      const replacement = t.live.get(t.contexts[0]!.remoteDevice!)!
      await t.advance(60)
      expect(replacement.peer.signalingState).toBe('stable')
      expect(t.managed.diagnostics()).toMatchObject({ rotatedInPlace: 1, rotationFallbacks: 0 })
    } finally { t.managed.close() }
  })

  it('keeps the old-login backstop when the network changes and the new login cannot be fetched', async () => {
    const t = await setup({ replaces: false })
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      await t.advance(240)
      ;(t.fetcher as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => {}))
      void t.managed.reconnect()
      await t.advance(59); expect(a.peer.signalingState).toBe('stable')
      await t.advance(1); expect(a.peer.signalingState).toBe('closed')
    } finally { t.managed.close() }
  })

  it('closes an unproven connection nothing replaced when its old login ends', async () => {
    const t = await setup({ replaces: false })
    try {
      const a = t.live.get(t.contexts[0]!.remoteDevice!)!
      await t.advance(240); t.move(t.live.get(t.contexts[1]!.remoteDevice!)!)
      await t.advance(14); expect(t.rebuildPeers).toHaveBeenLastCalledWith(t.contexts[0])
      expect(a.peer.signalingState).toBe('stable')
      await t.advance(45); expect(a.peer.signalingState).toBe('stable')
      await t.advance(1); expect(a.peer.signalingState).toBe('closed')
      expect(t.live.get(t.contexts[1]!.remoteDevice!)!.peer.signalingState).toBe('stable')
    } finally { t.managed.close() }
  })

  it('replaces rather than closes a connection that refuses the new login', async () => {
    const t = await setup({ throws: true })
    try {
      await t.advance(240)
      expect(t.rebuildPeers).toHaveBeenCalledWith(t.contexts[0]); expect(t.rebuildPeers).toHaveBeenCalledWith(t.contexts[1])
      expect(t.managed.diagnostics().rotationFallbacks).toBe(2)
      for (const context of t.contexts) expect(t.live.get(context.remoteDevice!)!.peer.signalingState).toBe('stable')
    } finally { t.managed.close() }
  })

  it('rotates only connected peers in place and rebuilds the rest', async () => {
    const t = await setup()
    try {
      // Still connecting when the login renews: nothing to keep.
      t.live.get(t.contexts[1]!.remoteDevice!)!.peer.connectionState = 'connecting'
      await t.advance(240)
      const keep = t.rebuildPeers.mock.calls.find(call => call[0] === undefined)?.[2]
      expect(keep).toEqual(new Set([t.contexts[0]!.remoteDevice]))
    } finally { t.managed.close() }
  })

  it('closes media when access is withdrawn during an in-place rotation', async () => {
    let allowed = true
    const t = await setup({ allowed: () => allowed })
    try {
      const entries = t.contexts.map(context => t.live.get(context.remoteDevice!)!)
      await t.advance(240); expect(entries[0]!.restart).toHaveBeenCalledOnce()
      allowed = false; await t.advance(1)
      for (const entry of entries) expect(entry.peer.signalingState).toBe('closed')
      expect(() => t.managed.factory(t.contexts[0])).toThrow()
    } finally { t.managed.close() }
  })
})

describe('pinned KithMoot node client', () => {
  it('reconciles node media by device call before the local presence echo', async () => {
    const secret = generateSecretKey(), room = deriveRoom(secret), authority = generateSecretKey()
    const localSk = generateSecretKey(), local = localIdentity(localSk), participant = localIdentity(generateSecretKey())
    const node = readNodeRoom(signNodeRoom({ authoritySk: authority, room: room.roomId,
      serviceKey: getPublicKey(generateSecretKey()), origin: 'https://node.example', now: NOW }), NOW)!
    const relay = new SimRelay(), connections: Connection[] = []
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    server.on('connection', socket => {
      const subscriptions = new Map<string, () => void>()
      socket.send(JSON.stringify(['AUTH', 'call-membership']))
      socket.on('message', bytes => {
        const frame = JSON.parse(bytes.toString())
        if (frame[0] === 'AUTH') socket.send(JSON.stringify(['OK', frame[1].id, verifyEventUncached(frame[1]), '']))
        if (frame[0] === 'REQ') {
          subscriptions.get(frame[1])?.()
          subscriptions.set(frame[1], relay.subscribe(frame.slice(2), event => {
            // The local UI must not wait for its presence to round-trip.
            if (event.pubkey !== local.pubkey) socket.send(JSON.stringify(['EVENT', frame[1], event]))
          }))
          socket.send(JSON.stringify(['EOSE', frame[1]]))
        }
        if (frame[0] === 'EVENT') { relay.publish(frame[1]); socket.send(JSON.stringify(['OK', frame[1].id, true, ''])) }
        if (frame[0] === 'CLOSE') { subscriptions.get(frame[1])?.(); subscriptions.delete(frame[1]) }
      })
      socket.on('close', () => { for (const unsubscribe of subscriptions.values()) unsubscribe() })
    })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const port = (server.address() as { port: number }).port
    class Socket extends NodeWebSocket { constructor(_: string) { super(`ws://127.0.0.1:${port}`) } }
    class Connection extends FakeRTCPeerConnection {
      readonly events = new EventTarget()
      constructor(public configuration: RTCConfiguration) { super(); connections.push(this) }
      addEventListener(type: string, listener: EventListener) { this.events.addEventListener(type, listener) }
      override close() { this.signalingState = 'closed'; super.close() }
    }
    const transport = nodeRoomTransport(node, local, 'room', { now: () => NOW,
      websocketImplementation: Socket as unknown as typeof WebSocket })
    const grant = buildGrant({ authoritySk: authority, roomId: room.roomId, device: local.pubkey, server: 'node.example',
      scopes: ['turn', 'relay-read', 'relay-write'], grantId: '01'.repeat(16), createdAt: NOW, expiration: NOW + 3600 })
    const parsed = parseGroupEvent(grant)
    if (!parsed.ok || parsed.parsed.type !== 'grant') throw Error('fixture grant')
    const access: Extract<NodeDeviceAccess, { state: 'active' }> = { state: 'active', grant: parsed.parsed,
      offer: { v: 1, endpoint: node.origin, token: 'A'.repeat(43), expiresAt: NOW + 3600 } }
    const managed = await nodeCallFactory(node, local, async () => access, {
      now: () => NOW, PeerConnection: Connection as unknown as typeof RTCPeerConnection,
      fetcher: (async () => response({ urls: node.turnUrls, username: `${NOW + 300}:${'01'.repeat(12)}`,
        credential: 'A'.repeat(27) + '=', expiresAt: NOW + 300, accessExpiresAt: NOW + 3600 })) as typeof fetch,
    })
    const live = new RoomSession({ secret, identity: participant, deviceSk: localSk, transport, factory: managed.factory,
      node, authority: node.authority, now: () => NOW, epochSettleMs: 0, callBell: false })
    const first = { id: '11'.repeat(16), since: NOW }, second = { id: '22'.repeat(16), since: NOW }
    const remoteParticipant = generateSecretKey(), listener = generateSecretKey(), manager = generateSecretKey()
    let stamp = NOW
    const presence = async (sk: Uint8Array, call: typeof first | undefined, sid: string) => relay.publish(encodeRosterEvent({
      participant: getPublicKey(remoteParticipant), device: getPublicKey(sk),
      credential: await createDeviceCredential({ identity: localIdentity(remoteParticipant), devicePubkey: getPublicKey(sk), roomId: room.roomId, now: () => NOW, expiresAt: NOW + 3600 }),
      tracks: [], claims: {}, updatedAt: ++stamp, sid, ...(call ? { call } : {}),
    }, { roomId: room.roomId, roomKey: room.roomKey, deviceSk: sk, expiresAt: NOW + 3600 }))
    try {
      await live.join([], {})
      await presence(listener, first, 'aa'.repeat(16)); await presence(manager, second, 'bb'.repeat(16))
      await vi.waitFor(() => expect(live.participants().flatMap(view => view.devices)).toHaveLength(2))
      expect(connections).toHaveLength(0)
      let update = live.setCall(first)
      expect([...live.routes.keys()]).toEqual([getPublicKey(listener)])
      await update
      await presence(listener, second, 'aa'.repeat(16))
      await vi.waitFor(() => expect(live.routes.size).toBe(0))
      update = live.setCall(second)
      expect(new Set(live.routes.keys())).toEqual(new Set([getPublicKey(listener), getPublicKey(manager)]))
      await update
      // A second tab of this device in another call wins by its newer presence.
      await presence(listener, first, 'cc'.repeat(16))
      await vi.waitFor(() => expect([...live.routes.keys()]).toEqual([getPublicKey(manager)]))
      await presence(listener, second, 'cc'.repeat(16))
      await vi.waitFor(() => expect(live.routes.size).toBe(2))
      update = live.setCall(null)
      expect(live.routes.size).toBe(0)
      expect(connections.every(peer => peer.closed)).toBe(true)
      await update
      await live.setCall(second)
      update = live.farewellCall()
      expect(live.routes.size).toBe(0)
      await update
      expect(live.participants().flatMap(view => view.devices)).toHaveLength(2)
    } finally {
      await live.leave(); managed.close(); transport.close(); relay.close()
      for (const socket of server.clients) socket.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('probes and replaces an idle silent authenticated socket without waiting for a publish', async () => {
    const f = fixture(), server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    let connections = 0, eoses = 0, silenceFirst = false
    const proofs: Event[] = []
    server.on('connection', socket => {
      const first = ++connections === 1
      let authenticated = false
      socket.send(JSON.stringify(['AUTH', 'node-probe-fixture']))
      socket.on('message', bytes => {
        if (first && silenceFirst) return
        const frame = JSON.parse(bytes.toString())
        if (frame[0] === 'AUTH') {
          const event = frame[1] as Event; proofs.push(event)
          authenticated = verifyEventUncached(event) && event.pubkey === f.identity.pubkey && JSON.stringify(event.tags) === JSON.stringify([
            ['relay', f.node.relay], ['challenge', 'node-probe-fixture'], ['room', f.room], ['mode', 'room'],
          ])
          socket.send(JSON.stringify(['OK', event.id, authenticated, '']))
        } else if (frame[0] === 'REQ' && authenticated) {
          eoses++; socket.send(JSON.stringify(['EOSE', frame[1]]))
        }
      })
    })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const port = (server.address() as { port: number }).port
    class Socket extends NodeWebSocket { constructor(_: string) { super(`ws://127.0.0.1:${port}`) } }
    const transport = nodeRoomTransport(f.node, f.identity, 'room', { now: () => NOW, websocketImplementation: Socket as unknown as typeof globalThis.WebSocket })
    let initialEose!: () => void
    const initiallyReady = new Promise<void>(resolve => { initialEose = resolve })
    const unsubscribe = transport.subscribe([{ kinds: [20462] }], () => {}, initialEose)
    try {
      await initiallyReady
      silenceFirst = true
      const realNow = Date.now.bind(Date)
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 6000)
      await transport.probe()
      // A failed socket deliberately spreads redials across the full jitter
      // window. Observe that bound, including time for the local handshake.
      await vi.waitFor(() => expect(connections).toBeGreaterThan(1), { timeout: RECONNECT_JITTER_MS + 2000 })
      await vi.waitFor(() => expect(eoses).toBeGreaterThan(1))
      expect(proofs.length).toBeGreaterThan(1)
      expect(proofs.every(event => event.pubkey === f.identity.pubkey && event.tags.some(tag => tag[0] === 'room' && tag[1] === f.room))).toBe(true)
    } finally {
      unsubscribe(); transport.close()
      for (const socket of server.clients) socket.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 15000)
  it('checks the paired service key on owner status and projects only counts and availability', async () => {
    const f = fixture(), owner = localIdentity(f.authority), pair = { v: 1 as const, owner: owner.pubkey, origin: f.node.origin, serviceKey: f.node.serviceKey }
    const status = { v: 1, serviceKey: pair.serviceKey, version: '0.1.0-rc.1', ready: true, paired: true, rooms: 1, devices: 2, pending: 0,
      turnReady: true, relayReady: true, storeBytes: 2048 }
    const fetcher = vi.fn(async () => response({ ...status, roomsPrivate: ['not exposed'] })) as unknown as typeof fetch
    expect(await queryKithmootNodeStatus(pair, owner, { fetcher, now: () => NOW })).toEqual({ v: 1, version: '0.1.0-rc.1', ready: true, paired: true,
      rooms: 1, devices: 2, pending: 0, turnReady: true, relayReady: true, storeBytes: 2048 })
    const capacity = { v: 1, allocations: 8, capacity: 8, full: true, refused: false }
    expect(await queryKithmootNodeStatus(pair, owner, { now: () => NOW, fetcher: async () => response({ ...status, callCapacity: { ...capacity, rooms: ['x'] } }) }))
      .toMatchObject({ callCapacity: capacity })
    // Additive: an unreadable capacity is left out, never a refusal of the status.
    for (const callCapacity of [{ ...capacity, v: 2 }, { ...capacity, allocations: -1 }, { ...capacity, full: 'yes' }, 'full']) {
      expect(await queryKithmootNodeStatus(pair, owner, { now: () => NOW, fetcher: async () => response({ ...status, callCapacity }) })).not.toHaveProperty('callCapacity')
    }
    for (const change of [{ serviceKey: getPublicKey(generateSecretKey()) }, { rooms: -1 }, { storeBytes: 'unknown' }]) {
      await expect(queryKithmootNodeStatus(pair, owner, { now: () => NOW, fetcher: async () => response({ ...status, ...change }) })).rejects.toMatchObject({ reason: 'invalid' })
    }
  })
  it('keeps the inviter ask inbox separate from a granted device room transport', async () => {
    const f = fixture(), opened = vi.fn()
    class Socket { constructor() { opened() } }
    const options = { now: () => NOW, websocketImplementation: Socket as unknown as typeof WebSocket }
    expect(() => nodeKeeperInbox(f.node, f.identity, options)).toThrow()
    const inbox = nodeKeeperInbox(f.node, localIdentity(f.authority), options)
    try {
      expect(inbox.describe?.()).toEqual([{ url: f.node.relay, read: true, write: true }])
      expect(() => assertNodeRoomTransport(inbox, f.node, getPublicKey(f.authority))).toThrow('pinned')
      await expect(inbox.publish(finalizeEvent({ kind: 1, created_at: NOW, content: 'fixture', tags: [['expiration', String(NOW + 60)]] }, f.authority))).rejects.toMatchObject({ reason: 'invalid' })
      expect(opened).not.toHaveBeenCalled()
    } finally { inbox.close() }
  })
  it('accepts four own-node TURN URLs, including TLS443, with body-bound device proof and no fallback', async () => {
    const f = fixture()
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(url).toBe('https://node.example/v1/credentials')
      expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' })
      const proof = JSON.parse(atob((init!.headers as Record<string, string>).Authorization!.slice(6))) as Event
      expect(verifyEventUncached(proof)).toBe(true); expect(proof.pubkey).toBe(f.identity.pubkey)
      expect(proof.tags.find(t => t[0] === 'u')?.[1]).toBe(String(url))
      expect(proof.tags.find(t => t[0] === 'payload')?.[1]).toBe(spryHash(String(init!.body)))
      return response(f.login())
    }) as unknown as typeof fetch
    expect((await nodeTurnCredentials(f.node, f.access, f.identity, { fetcher, now: () => NOW })).urls).toEqual(f.node.turnUrls)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('refuses foreign hosts, excess lifetime and a login beyond the signed device deadline', async () => {
    const f = fixture()
    for (const change of [{ urls: ['turns:other.example:443?transport=tcp'] }, { expiresAt: NOW + 301, username: `${NOW + 301}:${'01'.repeat(12)}` },
      { accessExpiresAt: NOW + 7201 }, { urls: [...f.node.turnUrls, f.node.turnUrls[0]] }]) {
      const fetcher = vi.fn(async () => response({ ...f.login(), ...change })) as unknown as typeof fetch
      await expect(nodeTurnCredentials(f.node, f.access, f.identity, { fetcher, now: () => NOW })).rejects.toMatchObject({ reason: 'invalid' })
      expect(fetcher).toHaveBeenCalledTimes(1)
    }
  })
  it('checks issuance lifetime with bounded clock skew and rechecks time after a slow request', async () => {
    const f = fixture()
    const options = (value: unknown) => ({ now: () => NOW, fetcher: vi.fn(async () => response(value)) as unknown as typeof fetch })
    const shifted = (shift: number, lifetime = 300) => ({ ...f.login(NOW + shift), issuedAt: NOW + shift,
      expiresAt: NOW + shift + lifetime, username: `${NOW + shift + lifetime}:${'01'.repeat(12)}` })
    expect((await nodeTurnCredentials(f.node, f.access, f.identity, options(shifted(1)))).expiresAt).toBe(NOW + 301)
    for (const value of [shifted(31), shifted(0, 301), { ...shifted(0), issuedAt: null }])
      await expect(nodeTurnCredentials(f.node, f.access, f.identity, options(value))).rejects.toMatchObject({ reason: 'invalid' })
    let clock = NOW
    const fetcher = vi.fn(async () => { clock += 40; return response(f.login(clock)) }) as unknown as typeof fetch
    expect((await nodeTurnCredentials(f.node, f.access, f.identity, { now: () => clock, fetcher })).expiresAt).toBe(NOW + 340)
  })
  it('does not treat a server refusal or grant reset as a signed room closure', async () => {
    const f = fixture(), reset = buildReset({ authoritySk: f.authority, roomId: f.room, server: 'node.example', createdAt: NOW })
    const options = (value: unknown) => ({ now: () => NOW, fetcher: vi.fn(async () => response(value)) as unknown as typeof fetch })
    await expect(queryNodeAccess(f.node, '01'.repeat(16), f.identity, options({ state: 'closed', proof: null }))).rejects.toMatchObject({ reason: 'invalid' })
    await expect(queryNodeAccess(f.node, '01'.repeat(16), f.identity, options({ state: 'closed', proof: { id: reset.id, sig: reset.sig, createdAt: NOW, operation: 'ab'.repeat(16), expiration: String(NOW + 30 * 86400) } }))).rejects.toMatchObject({ reason: 'invalid' })
    expect((await queryNodeAccess(f.node, '01'.repeat(16), f.identity, options({ state: 'reset', event: reset }))).state).toBe('reset')
    const closure = signNodeClosure({ node: f.node, authoritySk: f.authority, operation: 'ab'.repeat(16), now: NOW })
    expect((await queryNodeAccess(f.node, '01'.repeat(16), f.identity, options({ state: 'closed', proof: readNodeClosure(closure, f.node, NOW) }))).state).toBe('closed')
  })
  it('separates a failed local signature from an actual node refusal', async () => {
    const f = fixture()
    const fetcher = vi.fn(async () => new Response('Forbidden', { status: 403 }))
    const identity = { pubkey: getPublicKey(f.authority), signEvent: async () => { throw Error('private signer detail') } }
    await expect(postNodeGrant(f.node, f.grant, identity, { fetcher, now: () => NOW }))
      .rejects.toMatchObject({ status: 0, reason: 'signer', message: expect.stringMatching(/signer.*not sent/i) })
    expect(fetcher).not.toHaveBeenCalled()
    await expect(postNodeGrant(f.node, f.grant, { ...identity, signEvent: async value => finalizeEvent(value, f.authority) }, { fetcher, now: () => NOW }))
      .rejects.toMatchObject({ status: 403, reason: 'refused' })
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it('cancels a late signer before sending and accepts only a fresh restamp on the same signed terms', async () => {
    const f = fixture(), fetcher = vi.fn(async () => response({ accepted: true })) as unknown as typeof fetch
    let allowed = true, release!: (event: Event) => void, template!: UnsignedEvent
    const identity = { pubkey: getPublicKey(f.authority), signEvent: vi.fn((value: UnsignedEvent) => { template = value; return new Promise<Event>(resolve => { release = resolve }) }) }
    const pending = postNodeGrant(f.node, f.grant, identity, { fetcher, now: () => NOW, allowed: () => allowed })
    await vi.waitFor(() => expect(identity.signEvent).toHaveBeenCalled())
    allowed = false; release(finalizeEvent(template, f.authority))
    await expect(pending).rejects.toMatchObject({ reason: 'refused' }); expect(fetcher).not.toHaveBeenCalled()
    await postNodeGrant(f.node, f.grant, { pubkey: identity.pubkey, signEvent: async value => finalizeEvent({ ...value, created_at: NOW - 1 }, f.authority) }, { fetcher, now: () => NOW })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('keeps pairing codes bounded and makes no initial request after consent is withdrawn', async () => {
    const f = fixture(), code = 'A'.repeat(43)
    const fragment = '#kithmoot-node=' + Buffer.from(JSON.stringify({ v: 1, node: f.node.origin, code, expiresAt: NOW + 360 })).toString('base64url')
    const link = parseKithmootNodePairingLink(fragment, NOW)
    expect(link).toEqual({ origin: f.node.origin, code, expiresAt: NOW + 360 })
    const fetcher = vi.fn() as unknown as typeof fetch
    await expect(claimKithmootNode(link, f.identity, { fetcher, now: () => NOW, allowed: () => false })).rejects.toMatchObject({ reason: 'refused' })
    expect(fetcher).not.toHaveBeenCalled()
    expect(() => parseKithmootNodePairingLink(fragment, NOW + 360)).toThrow('expired')
  })
  it('pins the relay, rejects missing expiry and does not permit a public relay override', async () => {
    const f = fixture(), opened = vi.fn()
    class Socket { constructor() { opened() } }
    const transport = nodeRoomTransport(f.node, f.identity, 'room', { now: () => NOW, websocketImplementation: Socket as unknown as typeof WebSocket })
    try {
      expect(transport.describe?.()).toEqual([{ url: f.node.relay, read: true, write: true }])
      expect(() => transport.setRelays?.(['wss://public.example'])).toThrow('node relay')
      expect(() => transport.setAuthentication([])).toThrow('pinned device')
      await expect(transport.query('wss://public.example', [{ kinds: [1] }])).rejects.toMatchObject({ reason: 'refused' })
      await expect(transport.publishQuietly('wss://public.example', f.grant)).rejects.toMatchObject({ reason: 'refused' })
      await expect(transport.publishQuietly(f.node.relay, f.grant)).rejects.toMatchObject({ reason: 'refused' })
      await expect(transport.publishQuietly(f.node.relay, finalizeEvent({ kind: 1, created_at: NOW, content: 'fixture', tags: [] }, f.device))).rejects.toMatchObject({ reason: 'invalid' })
      await expect(transport.publish(finalizeEvent({ kind: 1, created_at: NOW, content: 'fixture', tags: [] }, f.device))).rejects.toMatchObject({ reason: 'invalid' })
      expect(opened).not.toHaveBeenCalled()
    } finally { transport.close() }
  })
  it('rotates credentials on retained connections while preserving relay-only policy, and closes them on withdrawal', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, issued = 0
    const fetcher = vi.fn(async () => response(f.login(clock, String(++issued).padStart(24, '0')))) as unknown as typeof fetch
    class Peer {
      signalingState = 'stable'
      restartIce = vi.fn()
      setConfiguration = vi.fn((configuration: RTCConfiguration) => { this.configuration = configuration })
      constructor(public configuration: RTCConfiguration) {}
      close() { this.signalingState = 'closed' }
    }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access, { fetcher, now: () => clock, PeerConnection: Peer as unknown as typeof RTCPeerConnection })
    try {
      const peer = managed.factory() as unknown as Peer
      expect(peer.configuration.iceTransportPolicy).toBe('relay')
      clock += 240; await vi.advanceTimersByTimeAsync(240000)
      expect(peer.restartIce).toHaveBeenCalledTimes(1); expect(peer.setConfiguration).toHaveBeenCalledTimes(1)
      expect(peer.configuration.iceTransportPolicy).toBe('relay')
      expect(peer.configuration.iceServers?.[0]?.urls).toEqual([f.node.turnUrls[0]])
      managed.close(); expect(peer.signalingState).toBe('closed')
      expect(() => managed.factory()).toThrow()
    } finally { managed.close() }
  })
  it('opens and renews a pinned node call on WebKit with the same authenticated relay', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, issued = 0
    const fetcher = vi.fn(async () => response(f.login(clock, String(++issued).padStart(24, '0')))) as unknown as typeof fetch
    const configurations: RTCConfiguration[] = []
    class Peer {
      signalingState = 'stable'
      restartIce = vi.fn()
      constructor(configuration: RTCConfiguration) { this.setConfiguration(configuration) }
      setConfiguration(configuration: RTCConfiguration) {
        const urls = configuration.iceServers?.flatMap(server => [server.urls].flat()) ?? []
        if (urls.some(url => url.includes('?'))) throw new DOMException('Invalid TURN URL query string', 'SyntaxError')
        configurations.push(configuration)
      }
      close() { this.signalingState = 'closed' }
    }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => clock, PeerConnection: Peer as unknown as typeof RTCPeerConnection })
    try {
      const peer = managed.factory() as unknown as Peer
      clock += 240; await vi.advanceTimersByTimeAsync(240000)
      expect(configurations).toHaveLength(2)
      for (const config of configurations) {
        expect(config.iceTransportPolicy).toBe('relay')
        expect(config.iceServers?.[0].urls).toEqual([f.node.turnUrls[0].split('?')[0]])
      }
      expect(configurations[1].iceServers?.[0].username).not.toBe(configurations[0].iceServers?.[0].username)
      expect(peer.restartIce).toHaveBeenCalledOnce()
    } finally { managed.close() }
  })
  it('replaces allocations through the protocol owner after installing a new login', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW
    const fetcher = vi.fn(async () => response(f.login(clock))) as unknown as typeof fetch
    class Peer {
      signalingState = 'stable'; restartIce = vi.fn(); setConfiguration = vi.fn()
      readonly allocationUsername: string
      constructor(configuration: RTCConfiguration) { this.allocationUsername = configuration.iceServers![0]!.username! }
      close() { this.signalingState = 'closed' }
    }
    let peer: Peer
    const rebuildPeers = vi.fn(() => { peer.close(); peer = managed.factory() as unknown as Peer; return true })
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => clock, PeerConnection: Peer as unknown as typeof RTCPeerConnection, rebuildPeers })
    try {
      peer = managed.factory() as unknown as Peer
      const first = peer
      clock += 240; await vi.advanceTimersByTimeAsync(240000)
      expect(rebuildPeers).toHaveBeenCalledExactlyOnceWith(undefined, { rearmExhausted: true })
      expect(first.signalingState).toBe('closed')
      expect(peer!.allocationUsername).not.toBe(first.allocationUsername)
      expect(first.restartIce).not.toHaveBeenCalled(); expect(first.setConfiguration).not.toHaveBeenCalled()
      const second = peer!
      await managed.reconnect()
      expect(rebuildPeers).toHaveBeenCalledTimes(2)
      expect(rebuildPeers).toHaveBeenLastCalledWith()
      expect(second.signalingState).toBe('closed'); expect(peer!).not.toBe(second)
      managed.close(); await managed.reconnect(); expect(rebuildPeers).toHaveBeenCalledTimes(2)
    } finally { managed.close() }
  })
  it('closes existing peers when permission is withdrawn while a credential renewal is in flight', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, allowed = true, calls = 0, release!: (value: Response) => void
    const fetcher = vi.fn(async () => ++calls === 1 ? response(f.login()) : new Promise<Response>(resolve => { release = resolve })) as unknown as typeof fetch
    class Peer {
      signalingState = 'stable'
      restartIce = vi.fn(); setConfiguration = vi.fn()
      close() { this.signalingState = 'closed' }
    }
    const rebuildPeers = vi.fn(() => true)
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access, { fetcher, now: () => clock, allowed: () => allowed, rebuildPeers,
      PeerConnection: Peer as unknown as typeof RTCPeerConnection })
    try {
      const peer = managed.factory() as unknown as Peer
      clock += 240; await vi.advanceTimersByTimeAsync(240000); expect(calls).toBe(2)
      allowed = false; release(response(f.login(clock))); await vi.advanceTimersByTimeAsync(0)
      await vi.waitFor(() => expect(peer.signalingState).toBe('closed')); expect(peer.restartIce).not.toHaveBeenCalled()
      expect(rebuildPeers).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(300000); expect(calls).toBe(2)
    } finally { managed.close() }
  })
  it('keeps an admitted call through a temporary server failure and retries credential renewal', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, issued = 0
    const fetcher = vi.fn(async () => ++issued === 2
      ? new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }) : response(f.login(clock))) as unknown as typeof fetch
    class Peer { signalingState = 'stable'; restartIce = vi.fn(); setConfiguration = vi.fn(); close() { this.signalingState = 'closed' } }
    const unavailable = vi.fn()
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access, { fetcher, now: () => clock,
      PeerConnection: Peer as unknown as typeof RTCPeerConnection, onUnavailable: unavailable })
    try {
      const peer = managed.factory() as unknown as Peer
      clock += 240; await vi.advanceTimersByTimeAsync(240000)
      expect(unavailable).toHaveBeenCalledWith(expect.objectContaining({ reason: 'unavailable', status: 503 }))
      expect(peer.signalingState).toBe('stable')
      clock += 5; await vi.advanceTimersByTimeAsync(5000)
      expect(issued).toBe(3); expect(peer.restartIce).toHaveBeenCalledTimes(1)
    } finally { managed.close() }
  })
  it('reports its login state for diagnostics, a failed renewal and then expiry, without the login itself', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, ticks = 0, calls = 0
    const fetcher = vi.fn(async () => ++calls === 1 ? response(f.login(clock))
      : new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    class Peer { signalingState = 'stable'; restartIce = vi.fn(); setConfiguration = vi.fn(); close() { this.signalingState = 'closed' } }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => clock, monotonic: () => ticks, PeerConnection: Peer as unknown as typeof RTCPeerConnection })
    try {
      managed.factory()
      const fresh = managed.diagnostics()
      expect(fresh).toMatchObject({ expired: false, lastRenewedAt: NOW, loginExpiresAt: NOW + 300, peers: 1, renewing: false, retryPending: false })
      expect(fresh.route).toMatch(/^turns?:/)
      expect(JSON.stringify(fresh)).not.toContain(f.login(NOW).credential)
      expect(JSON.stringify(fresh)).not.toContain(f.login(NOW).username)
      clock += 240; ticks = 240000; await vi.advanceTimersByTimeAsync(240000)
      expect(managed.diagnostics()).toMatchObject({ expired: false, retryPending: true, lastFailure: { reason: 'unavailable', status: 503, at: NOW + 240 } })
      clock = NOW + 300; ticks = 300000; await vi.advanceTimersByTimeAsync(10000)
      expect(managed.diagnostics()).toMatchObject({ expired: true, expiredAt: NOW + 300, retryPending: false, peers: 0 })
      expect(() => managed.factory()).toThrow('expired')
      // The room runtime tries again on each access poll; each failure shows.
      clock = NOW + 330; await managed.recoverExpired()
      expect(managed.diagnostics()).toMatchObject({ expired: true, lastFailure: { reason: 'unavailable', status: 503, at: NOW + 330 } })
    } finally { managed.close() }
  })

  it('restarts retained relay peers after a network change even when the node returns the same login', async () => {
    const f = fixture(), fetcher = vi.fn(async () => response(f.login())) as unknown as typeof fetch
    class Peer { signalingState = 'stable'; restartIce = vi.fn(); setConfiguration = vi.fn(); close() { this.signalingState = 'closed' } }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => NOW, PeerConnection: Peer as unknown as typeof RTCPeerConnection })
    try {
      const peer = managed.factory() as unknown as Peer
      await Promise.all([managed.reconnect(), managed.reconnect()])
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(peer.restartIce).toHaveBeenCalledTimes(1)
      expect(peer.setConfiguration).toHaveBeenCalledWith(expect.objectContaining({ iceTransportPolicy: 'relay' }))
      managed.close(); await managed.reconnect()
      expect(fetcher).toHaveBeenCalledTimes(2); expect(peer.signalingState).toBe('closed')
    } finally { managed.close() }
  })
  it('registers each native peer with its remote context while keeping the node factory pinned', async () => {
    const f = fixture(), onPeer = vi.fn(), fetcher = vi.fn(async () => response(f.login())) as unknown as typeof fetch
    class Peer { signalingState = 'stable'; constructor(public configuration: RTCConfiguration) {} close() { this.signalingState = 'closed' } }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => NOW, PeerConnection: Peer as unknown as typeof RTCPeerConnection, onPeer })
    try {
      const context = { tier: 'turn' as const, remoteDevice: 'ab'.repeat(32) }
      const peer = managed.factory(context)
      expect(onPeer).toHaveBeenCalledExactlyOnceWith(peer, context)
      expect(() => assertNodeCallFactory(managed.factory, f.node, f.identity.pubkey)).not.toThrow()
      expect((peer as unknown as Peer).configuration.iceTransportPolicy).toBe('relay')
    } finally { managed.close() }
  })
  it.each(['legacy', 'slots'] as const)('defers the %s native restart until fresh node credentials arrive', async profile => {
    for (const rebuild of [false, true]) {
      const f = fixture(), connections: Connection[] = [], restartLogins: string[] = []
      let calls = 0, release!: (value: Response) => void
      const fetcher = vi.fn(async () => ++calls === 1 ? response(f.login()) : new Promise<Response>(resolve => { release = resolve })) as unknown as typeof fetch
      class Connection extends FakeRTCPeerConnection {
        readonly events = new EventTarget()
        constructor(public configuration: RTCConfiguration) { super(); connections.push(this) }
        addEventListener(type: string, listener: EventListener) { this.events.addEventListener(type, listener) }
        setConfiguration(value: RTCConfiguration) { this.configuration = value }
        override restartIce() { restartLogins.push(this.configuration.iceServers![0]!.username!); super.restartIce() }
        override setConnectionState(state: RTCPeerConnectionState) {
          this.connectionState = state
          this.events.dispatchEvent(new globalThis.Event('connectionstatechange'))
          this.onconnectionstatechange?.()
        }
        override close() { this.signalingState = 'closed'; super.close() }
      }
      let subject: Peer | SlotPeer
      const owner = vi.fn(() => { if (rebuild) subject.close(); return rebuild })
      const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
        { fetcher, now: () => NOW, PeerConnection: Connection as unknown as typeof RTCPeerConnection, rebuildPeers: owner })
      const options = { factory: managed.factory, localDevice: f.identity.pubkey, remoteDevice: 'ab'.repeat(32),
        context: { tier: 'turn' as const, remoteDevice: 'ab'.repeat(32) }, onSignal: () => {}, onTrack: () => {} }
      subject = profile === 'slots' ? new SlotPeer(options) : new Peer(options)
      try {
        await subject.start([fakeTrack('audio')])
        const connection = connections[0]!
        connection.setConnectionState('connected')
        // Both listeners run as in a browser: the node starts an asynchronous
        // refresh, then the generic peer sees failure on that same connection.
        connection.setConnectionState('failed')
        await vi.waitFor(() => expect(calls).toBe(2))
        expect(restartLogins, 'the generic restart used the old login while its replacement was pending').toEqual([])
        release(response(f.login(NOW, '02'.repeat(12))))
        await vi.waitFor(() => expect(owner).toHaveBeenCalledTimes(1))
        if (rebuild) expect(restartLogins).toEqual([])
        else await vi.waitFor(() => expect(restartLogins).toEqual([f.login(NOW, '02'.repeat(12)).username]))
        expect(calls).toBe(2)
      } finally { subject.close(); managed.close() }
    }
  })

  it('sends a fixed-slot restart offer when TURN gathering falls back before a connection failure', async () => {
    vi.useFakeTimers()
    const f = fixture(); let connection!: Connection, calls = 0
    const fetcher = vi.fn(async () => response(f.login(NOW, String(++calls).padStart(24, '0')))) as unknown as typeof fetch
    class Connection extends FakeRTCPeerConnection {
      readonly events = new EventTarget()
      iceGatheringState: RTCIceGatheringState = 'new'
      constructor(public configuration: RTCConfiguration) { super(); connection = this }
      addEventListener(type: string, listener: EventListener) { this.events.addEventListener(type, listener) }
      setConfiguration(value: RTCConfiguration) { this.configuration = value }
      override close() { this.signalingState = 'closed'; super.close() }
    }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => NOW, PeerConnection: Connection as unknown as typeof RTCPeerConnection })
    const subject = new SlotPeer({ factory: managed.factory, localDevice: f.identity.pubkey, remoteDevice: 'ab'.repeat(32),
      context: { tier: 'turn', remoteDevice: 'ab'.repeat(32) }, onSignal: () => {}, onTrack: () => {} })
    try {
      await subject.start([fakeTrack('audio')])
      const offer = vi.spyOn(connection, 'createOffer')
      connection.iceGatheringState = 'complete'
      connection.events.dispatchEvent(new globalThis.Event('icegatheringstatechange'))
      await vi.advanceTimersByTimeAsync(4000)
      await vi.waitFor(() => expect(calls).toBe(2))
      await vi.waitFor(() => expect(offer).toHaveBeenCalled())
      expect(connection.configuration.iceServers![0]!.urls).toEqual([f.node.turnUrls[3]])
    } finally { subject.close(); managed.close() }
  })

  it('gives only the failed participant a fresh login and keeps the original rotation deadline', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, issued = NOW
    const fetcher = vi.fn(async () => response(f.login(issued))) as unknown as typeof fetch
    class Peer extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'; restartIce = vi.fn(); setConfiguration = vi.fn()
      constructor(readonly configuration: RTCConfiguration) { super() }
      state(value: string) { this.connectionState = value; this.dispatchEvent(new globalThis.Event('connectionstatechange')) }
      close() { this.signalingState = 'closed' }
    }
    const contexts = [{ tier: 'turn' as const, remoteDevice: 'ab'.repeat(32) }, { tier: 'turn' as const, remoteDevice: 'cd'.repeat(32) }]
    const live = new Map<string, Peer>()
    const rebuild = vi.fn((context?: PeerContext) => {
      for (const target of contexts) if (!context || context.remoteDevice === target.remoteDevice) {
        live.get(target.remoteDevice)?.close()
        live.set(target.remoteDevice, managed.factory(target) as unknown as Peer)
      }
      return true
    })
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => clock, PeerConnection: Peer as unknown as typeof RTCPeerConnection, rebuildPeers: rebuild })
    try {
      for (const context of contexts) { const peer = managed.factory(context) as unknown as Peer; live.set(context.remoteDevice, peer); peer.state('connected') }
      const failed = live.get(contexts[0]!.remoteDevice)!, healthy = live.get(contexts[1]!.remoteDevice)!
      clock += 100; await vi.advanceTimersByTimeAsync(100000)
      issued = clock
      failed.state('disconnected'); await vi.advanceTimersByTimeAsync(0)
      expect(rebuild).toHaveBeenCalledExactlyOnceWith(contexts[0])
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(failed.signalingState).toBe('closed'); expect(healthy.signalingState).toBe('stable')
      expect(live.get(contexts[1]!.remoteDevice)).toBe(healthy)
      expect(live.get(contexts[0]!.remoteDevice)?.configuration.iceServers?.[0]?.username).not.toBe(failed.configuration.iceServers?.[0]?.username)
      // This login was used for one peer, but still extends the last full login.
      clock += 140; await vi.advanceTimersByTimeAsync(140000)
      expect(fetcher).toHaveBeenCalledTimes(3)
      expect(rebuild).toHaveBeenLastCalledWith(undefined, { rearmExhausted: true })
      expect(healthy.signalingState).toBe('closed')
      // A login close to expiry needs a global rotation, even when only one
      // participant reported failure. No allocation may outlive its login.
      const nearExpiry = live.get(contexts[0]!.remoteDevice)!
      nearExpiry.state('connected'); clock += 101; issued = clock
      nearExpiry.state('disconnected'); await vi.advanceTimersByTimeAsync(0)
      expect(fetcher).toHaveBeenCalledTimes(4)
      expect(rebuild).toHaveBeenLastCalledWith(undefined, { rearmExhausted: true })
    } finally { managed.close() }
  })
  it('retries a single-pair refresh without restarting healthy peers or extending their original expiry', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, ticks = 0, calls = 0
    const fetcher = vi.fn(async () => {
      calls++
      if (calls === 2) return new Response('{}', { status: 503 })
      if (calls >= 4) return new Promise<Response>(() => {})
      return response(f.login(clock))
    }) as unknown as typeof fetch
    class Peer extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'; restartIce = vi.fn(); setConfiguration = vi.fn()
      constructor(_: RTCConfiguration) { super() }
      state(value: string) { this.connectionState = value; this.dispatchEvent(new globalThis.Event('connectionstatechange')) }
      close() { this.signalingState = 'closed' }
    }
    const context = { tier: 'turn' as const, remoteDevice: 'ab'.repeat(32) }, rebuild = vi.fn(() => true)
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => clock, monotonic: () => ticks, PeerConnection: Peer as unknown as typeof RTCPeerConnection, rebuildPeers: rebuild })
    try {
      const failed = managed.factory(context) as unknown as Peer, healthy = managed.factory({ tier: 'turn', remoteDevice: 'cd'.repeat(32) }) as unknown as Peer
      failed.state('connected'); healthy.state('connected')
      clock += 100; ticks = 100000; await vi.advanceTimersByTimeAsync(100000)
      failed.state('disconnected'); await vi.advanceTimersByTimeAsync(0); expect(rebuild).not.toHaveBeenCalled()
      clock += 5; ticks = 105000; await vi.advanceTimersByTimeAsync(5000)
      expect(rebuild).toHaveBeenCalledExactlyOnceWith(context); expect(healthy.signalingState).toBe('stable')
      clock += 135; ticks = 240000; await vi.advanceTimersByTimeAsync(135000); expect(calls).toBe(4)
      clock += 60; ticks = 300000; await vi.advanceTimersByTimeAsync(60000)
      expect(healthy.signalingState).toBe('closed'); expect(failed.signalingState).toBe('closed')
      expect(rebuild).toHaveBeenCalledTimes(1)
    } finally { managed.close() }
  })
  it('ignores recovery from retired media while still closing it immediately on withdrawal', async () => {
    const f = fixture(); let allowed = true
    const fetcher = vi.fn(async () => response(f.login())) as unknown as typeof fetch, rebuild = vi.fn(() => true)
    class Peer extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'
      constructor(_: RTCConfiguration) { super() }
      state(value: string) { this.connectionState = value; this.dispatchEvent(new globalThis.Event('connectionstatechange')) }
      close() { this.signalingState = 'closed' }
    }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access, { fetcher, now: () => NOW, allowed: () => allowed,
      PeerConnection: Peer as unknown as typeof RTCPeerConnection, rebuildPeers: rebuild })
    try {
      const retired = managed.factory(), current = managed.factory()
      const old = retired as unknown as Peer, next = current as unknown as Peer
      old.state('connected'); next.state('connected')
      managed.factory.onRetiring!(retired)
      old.state('disconnected'); old.state('failed')
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(fetcher).toHaveBeenCalledTimes(1); expect(rebuild).not.toHaveBeenCalled()
      expect(old.signalingState).toBe('stable')
      allowed = false; await managed.reconnect()
      expect(old.signalingState).toBe('closed'); expect(next.signalingState).toBe('closed')
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally { managed.close() }
  })

  it('shares one refresh between two failed participants while a third stays connected', async () => {
    const f = fixture(); let calls = 0, release!: (value: Response) => void
    const fetcher = vi.fn(async () => ++calls === 1 ? response(f.login()) : new Promise<Response>(resolve => { release = resolve })) as unknown as typeof fetch
    class Peer extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'; restartIce = vi.fn(); setConfiguration = vi.fn()
      constructor(_: RTCConfiguration) { super() }
      state(value: string) { this.connectionState = value; this.dispatchEvent(new globalThis.Event('connectionstatechange')) }
      close() { this.signalingState = 'closed' }
    }
    const contexts = ['ab', 'cd', 'ef'].map(value => ({ tier: 'turn' as const, remoteDevice: value.repeat(32) })), rebuild = vi.fn(() => true)
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => NOW, PeerConnection: Peer as unknown as typeof RTCPeerConnection, rebuildPeers: rebuild })
    try {
      const peers = contexts.map(context => managed.factory(context) as unknown as Peer)
      for (const peer of peers) peer.state('connected')
      peers[0]!.state('disconnected'); peers[1]!.state('disconnected')
      await vi.waitFor(() => expect(calls).toBe(2)); release(response(f.login()))
      await vi.waitFor(() => expect(rebuild).toHaveBeenCalledTimes(2))
      expect(rebuild).toHaveBeenNthCalledWith(1, contexts[0]); expect(rebuild).toHaveBeenNthCalledWith(2, contexts[1])
      expect(peers[2]!.signalingState).toBe('stable'); expect(peers[2]!.restartIce).not.toHaveBeenCalled(); expect(calls).toBe(2)
    } finally { managed.close() }
  })
  it('carries a peer failure into an in-flight scheduled renewal even when the login is unchanged', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, calls = 0, release!: (value: Response) => void
    const fetcher = vi.fn(async () => ++calls === 1 ? response(f.login()) : new Promise<Response>(resolve => { release = resolve })) as unknown as typeof fetch
    class Peer extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'; restartIce = vi.fn(); setConfiguration = vi.fn()
      constructor(_: RTCConfiguration) { super() }
      state(value: string) { this.connectionState = value; this.dispatchEvent(new globalThis.Event('connectionstatechange')) }
      close() { this.signalingState = 'closed' }
    }
    const rebuild = vi.fn(() => true), recovering = vi.fn()
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => clock, PeerConnection: Peer as unknown as typeof RTCPeerConnection, rebuildPeers: rebuild, onRecovering: recovering })
    try {
      const peer = managed.factory({ tier: 'turn', remoteDevice: 'ab'.repeat(32) }) as unknown as Peer
      peer.state('connected'); clock += 240; await vi.advanceTimersByTimeAsync(240000)
      peer.state('disconnected'); release(response(f.login())); await vi.advanceTimersByTimeAsync(0)
      expect(recovering).toHaveBeenCalledTimes(1)
      expect(rebuild).toHaveBeenCalledExactlyOnceWith()
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally { managed.close() }
  })
  it('cannot rebuild a failed pair after its recovery observer withdraws access', async () => {
    const f = fixture(); let allowed = true
    const fetcher = vi.fn(async () => response(f.login())) as unknown as typeof fetch, rebuild = vi.fn(() => true)
    class Peer extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'; restartIce = vi.fn(); setConfiguration = vi.fn()
      constructor(_: RTCConfiguration) { super() }
      state(value: string) { this.connectionState = value; this.dispatchEvent(new globalThis.Event('connectionstatechange')) }
      close() { this.signalingState = 'closed' }
    }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access, { fetcher, now: () => NOW, allowed: () => allowed,
      PeerConnection: Peer as unknown as typeof RTCPeerConnection, rebuildPeers: rebuild, onRecovering: () => { allowed = false } })
    try {
      const peer = managed.factory({ tier: 'turn', remoteDevice: 'ab'.repeat(32) }) as unknown as Peer
      peer.state('connected'); peer.state('disconnected')
      expect(peer.signalingState).toBe('closed'); expect(rebuild).not.toHaveBeenCalled(); expect(peer.restartIce).not.toHaveBeenCalled()
      expect(fetcher).toHaveBeenCalledTimes(1); expect(() => managed.factory()).toThrow()
    } finally { managed.close() }
  })
  it('does not restart another peer for a peer which never connected and recovers each established failure only once', async () => {
    const f = fixture(), fetcher = vi.fn(async () => response(f.login())) as unknown as typeof fetch
    const order: string[] = [], recovering = vi.fn(() => { order.push('signalling') })
    class Peer extends EventTarget {
      signalingState = 'stable'; connectionState = 'new'; restartIce = vi.fn(() => { order.push('ice') }); setConfiguration = vi.fn()
      constructor(_: RTCConfiguration) { super() }
      state(value: string) { this.connectionState = value; this.dispatchEvent(new globalThis.Event('connectionstatechange')) }
      close() { this.signalingState = 'closed' }
    }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => NOW, PeerConnection: Peer as unknown as typeof RTCPeerConnection, onRecovering: recovering })
    try {
      const healthy = managed.factory() as unknown as Peer, other = managed.factory() as unknown as Peer
      healthy.state('connected'); other.state('failed'); await new Promise(resolve => setTimeout(resolve, 0))
      expect(fetcher).toHaveBeenCalledTimes(1); expect(healthy.restartIce).not.toHaveBeenCalled()
      expect(recovering).not.toHaveBeenCalled()
      healthy.state('disconnected'); await vi.waitFor(() => expect(healthy.restartIce).toHaveBeenCalledTimes(1))
      expect(order[0]).toBe('signalling'); expect(order.slice(1)).toEqual(['ice'])
      expect(other.restartIce).not.toHaveBeenCalled()
      healthy.state('failed'); await new Promise(resolve => setTimeout(resolve, 0)); expect(fetcher).toHaveBeenCalledTimes(2)
      expect(recovering).toHaveBeenCalledTimes(1)
      healthy.state('connected'); healthy.state('disconnected'); await vi.waitFor(() => expect(healthy.restartIce).toHaveBeenCalledTimes(2))
      expect(fetcher).toHaveBeenCalledTimes(3)
      expect(recovering).toHaveBeenCalledTimes(2)
    } finally { managed.close() }
  })
  it.each(['active', 'removed', 'left'] as const)('checks %s admission again before replacing transports that expired offline', async state => {
    vi.useFakeTimers()
    const f = fixture()
    let ticks = 0, online = true, removed = false
    const clock = () => NOW + Math.floor(ticks / 1000)
    const access = vi.fn(async (): Promise<NodeDeviceAccess> => removed ? { state: 'removed', grant: f.access.grant } : f.access)
    const fetcher = vi.fn(async () => online ? response(f.login(clock())) : new Response(null, { status: 503 }))
    class Connection extends EventTarget {
      signalingState = 'stable'
      constructor(readonly configuration: RTCConfiguration) { super() }
      close() { this.signalingState = 'closed' }
    }
    const rebuild = vi.fn(() => true)
    const managed = await nodeCallFactory(f.node, f.identity, access, {
      fetcher, now: clock, monotonic: () => ticks, rebuildPeers: rebuild,
      PeerConnection: Connection as unknown as typeof RTCPeerConnection,
    })
    try {
      const old = managed.factory() as unknown as Connection
      online = false
      ticks = 240_000; await vi.advanceTimersByTimeAsync(240_000)
      ticks = 300_000; await vi.advanceTimersByTimeAsync(60_000)
      expect(old.signalingState).toBe('closed')
      expect(() => managed.factory()).toThrow('expired')
      const attempts = access.mock.calls.length
      online = true
      if (state === 'left') managed.close()
      removed = state === 'removed'
      await managed.reconnect()
      if (state !== 'active') {
        expect(access).toHaveBeenCalledTimes(attempts + Number(removed))
        const deniedAt = fetcher.mock.calls.length
        removed = false
        await managed.reconnect()
        expect(fetcher).toHaveBeenCalledTimes(deniedAt)
        expect(() => managed.factory()).toThrow()
        expect(rebuild).not.toHaveBeenCalled()
        return
      }
      expect(access.mock.calls.length).toBeGreaterThan(attempts)
      const replacement = managed.factory() as unknown as Connection
      expect(replacement.configuration.iceServers?.[0]?.username).toBe(f.login(clock()).username)
      expect(replacement.configuration.iceServers?.[0]?.username).not.toBe(old.configuration.iceServers?.[0]?.username)
      expect(replacement.configuration.iceTransportPolicy).toBe('relay')
      expect(old.signalingState).toBe('closed')
      expect(rebuild).toHaveBeenCalledExactlyOnceWith(undefined, { rearmExhausted: true })
    } finally { managed.close() }
  })
  it('ends a cached call within five monotonic minutes despite clock rollback and a stalled renewal', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const f = fixture(); let clock = NOW, ticks = 0, calls = 0, release!: (value: Response) => void
    const fetcher = vi.fn(async () => ++calls === 1 ? response({ ...f.login(NOW + 1), issuedAt: NOW + 1 })
      : new Promise<Response>(resolve => { release = resolve })) as unknown as typeof fetch
    class Peer { signalingState = 'stable'; restartIce = vi.fn(); setConfiguration = vi.fn(); close() { this.signalingState = 'closed' } }
    const managed = await nodeCallFactory(f.node, f.identity, async () => f.access,
      { fetcher, now: () => clock, monotonic: () => ticks, PeerConnection: Peer as unknown as typeof RTCPeerConnection })
    try {
      const peer = managed.factory() as unknown as Peer
      clock += 240; ticks = 240000; await vi.advanceTimersByTimeAsync(240000); expect(calls).toBe(2)
      clock = NOW - 600; ticks = 299000; await vi.advanceTimersByTimeAsync(59000); expect(peer.signalingState).toBe('stable')
      ticks = 300000; await vi.advanceTimersByTimeAsync(1000); expect(peer.signalingState).toBe('closed')
      expect(() => managed.factory()).toThrow()
      release(response(f.login(NOW + 240))); await vi.advanceTimersByTimeAsync(0)
      expect(peer.restartIce).not.toHaveBeenCalled(); expect(peer.signalingState).toBe('closed')
      // The original login appears valid by the rolled-back wall clock.
      // Its elapsed monotonic lifetime still prevents reusing it.
      clock = NOW + 290
      const reconnect = managed.reconnect()
      await vi.advanceTimersByTimeAsync(0)
      release(response({ ...f.login(NOW + 1), issuedAt: NOW + 1 }))
      await reconnect
      expect(() => managed.factory()).toThrow('expired')
    } finally { managed.close() }
  })

})

it('pins selected ports during owner pairing and accepts credentials only for the keeper-signed port profile', async () => {
  const turnPorts = { udpTcp: 34790, tls: 53499 }, f = fixture(turnPorts)
  const info = { v: 1, profile: 'kithmoot-node/1', origin: f.node.origin, serviceKey: f.node.serviceKey, relay: f.node.relay, calls: 'relay-only', files: 'off', turnPorts }
  const fetcher = vi.fn(async (url: string | URL | Request) => response(String(url).endsWith('/info') ? info : { paired: true })) as unknown as typeof fetch
  const pair = await claimKithmootNode({ origin: f.node.origin, code: 'A'.repeat(43), expiresAt: NOW + 60 }, f.identity, { fetcher, now: () => NOW })
  expect(pair.turnPorts).toEqual(turnPorts)
  expect((await nodeTurnCredentials(f.node, f.access, f.identity, { fetcher: async () => response(f.login()), now: () => NOW })).urls).toEqual(f.node.turnUrls)
  await expect(nodeTurnCredentials(f.node, f.access, f.identity, { fetcher: async () => response({ ...f.login(), urls: fixture().node.turnUrls }), now: () => NOW })).rejects.toMatchObject({ reason: 'invalid' })
  const malformed = vi.fn(async () => response({ ...info, turnPorts: { udpTcp: 443, tls: 53499 } })) as unknown as typeof fetch
  await expect(claimKithmootNode({ origin: f.node.origin, code: 'A'.repeat(43), expiresAt: NOW + 60 }, f.identity, { fetcher: malformed, now: () => NOW })).rejects.toMatchObject({ reason: 'invalid' })
  expect(malformed).toHaveBeenCalledTimes(1)
})

it('refuses room enrolment when its signed port profile differs from the paired node', async () => {
  const f = fixture({ udpTcp: 34790, tls: 53499 }), fetcher = vi.fn(async () => response({ enrolled: true })) as unknown as typeof fetch
  const pair = { v: 1 as const, owner: f.identity.pubkey, origin: f.node.origin, serviceKey: f.node.serviceKey }
  await expect(enrolNodeRoom(pair, f.node, f.identity, { fetcher, now: () => NOW })).rejects.toMatchObject({ reason: 'invalid' })
  expect(fetcher).not.toHaveBeenCalled()
  await enrolNodeRoom({ ...pair, turnPorts: f.node.turnPorts }, f.node, f.identity, { fetcher, now: () => NOW })
  expect(fetcher).toHaveBeenCalledTimes(1)
})


it('keeps quiet existing-room carriers bound to their authenticated node and refuses a public wrapper', () => {
  const f = fixture(), participant = getPublicKey(generateSecretKey())
  const policy = { tier: 'open' as const, members: [participant], quiet: true as const }
  const node = readNodeRoom(signNodeRoom({ authoritySk: f.authority, room: f.room, origin: f.node.origin,
    serviceKey: f.node.serviceKey, existing: { destruct: false, policy }, now: NOW }), NOW)!
  const base = nodeRoomTransport(node, f.identity, 'room', { now: () => NOW })
  const options = { policy, participant, slot: 0, now: () => NOW, schedule: () => () => {} }
  const quiet = nodeQuietRoomTransport(node, f.identity, base, options)
  try {
    expect(() => assertNodeRoomTransport(quiet, node, f.identity.pubkey)).not.toThrow()
    expect(() => nodeQuietRoomTransport(node, f.identity, { publish: async () => {}, subscribe: () => () => {}, close: () => {} }, options)).toThrow('pinned, authenticated')
    expect(() => nodeQuietRoomTransport(node, f.identity, base, { ...options, policy: { ...policy, members: [] } })).toThrow()
    expect(() => assertNodeRoomTransport(quiet, node, participant)).toThrow()
  } finally { quiet.close() }
})


it('retrieves only this existing-room device’s signed grant with its authenticated room lookup', async () => {
  const f = fixture()
  const node = readNodeRoom(signNodeRoom({ authoritySk: f.authority, room: f.room, origin: f.node.origin, serviceKey: f.node.serviceKey,
    existing: { destruct: false }, now: NOW }), NOW)!
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    expect(JSON.parse(String(init?.body))).toEqual({ room: f.room })
    return response({ state: 'active', event: f.grant, offer: f.access.offer })
  }) as unknown as typeof fetch
  expect(await queryNodeAccess(node, undefined, f.identity, { fetcher, now: () => NOW })).toMatchObject({ state: 'active', grant: { event: f.grant } })
  await expect(queryNodeAccess(f.node, undefined, f.identity, { fetcher, now: () => NOW })).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('reads only the node\'s full-or-not word on calls from device access, and nothing else', async () => {
  const f = fixture()
  const query = (callCapacity?: unknown) => queryNodeAccess(f.node, '01'.repeat(16), f.identity, { now: () => NOW,
    fetcher: (async () => response({ state: 'active', event: f.grant, offer: f.access.offer, ...(callCapacity === undefined ? {} : { callCapacity }) })) as unknown as typeof fetch })
  expect(await query({ v: 1, full: true })).toMatchObject({ state: 'active', callsFull: true })
  expect(await query({ v: 1, full: false })).toMatchObject({ state: 'active', callsFull: false })
  for (const ignored of [undefined, { v: 2, full: true }, { v: 1, full: 'yes' }, true]) expect(await query(ignored)).not.toHaveProperty('callsFull')
})

it('takes a second-watch opt-in only from a valid room access response', async () => {
  const f = fixture()
  const query = (secondBellWatch?: unknown, event = f.grant) => queryNodeAccess(f.node, '01'.repeat(16), f.identity, {
    now: () => NOW, fetcher: async () => response({ state: 'active', event, offer: f.access.offer, secondBellWatch }),
  })
  expect(await query(true)).toMatchObject({ state: 'active', secondBellWatch: true })
  for (const ignored of [undefined, false, 'true', 2]) expect(await query(ignored)).not.toHaveProperty('secondBellWatch')
  await expect(query(true, { ...f.grant, sig: '0'.repeat(128) })).rejects.toMatchObject({ reason: 'invalid' })
})

it('adds a node somebody else owns from its address, only when it says this key may host', async () => {
  const host = localIdentity(generateSecretKey()), serviceKey = getPublicKey(generateSecretKey()), calls: string[] = []
  let info: Record<string, unknown> = { v: 1, profile: 'kithmoot-node/1', origin: 'https://1.keep.example', serviceKey, relay: 'wss://1.keep.example/events',
    calls: 'relay-only', files: 'off', hosts: true }
  let mine: (() => Response) | undefined
  const fetcher: typeof fetch = async (url, init) => {
    calls.push(String(url))
    if (String(url).endsWith('/node/v1/info')) return response(info)
    const proof = JSON.parse(atob(String(new Headers(init?.headers).get('authorization')).slice(6))) as Event
    expect(proof.pubkey).toBe(host.pubkey); expect(proof.tags.find(t => t[0] === 'u')?.[1]).toBe('https://1.keep.example/node/v1/hosts/mine'); expect(init?.body).toBe('{}')
    return mine?.() ?? response({ v: 1, state: 'active', rooms: 2, guests: 3, expiration: NOW + 86400, open: 1 })
  }
  const options = { now: () => Math.floor(Date.now() / 1000), fetcher }
  const pair = await openHostedKithmootNode(' 1.keep.example ', host, options)
  expect(pair).toEqual({ v: 1, origin: 'https://1.keep.example', serviceKey, owner: host.pubkey, hosted: true })
  expect(calls).toEqual(['https://1.keep.example/node/v1/info', 'https://1.keep.example/node/v1/hosts/mine'])
  await expect(queryNodeHostGrant(pair, host, options)).resolves.toEqual({ state: 'active', rooms: 2, guests: 3, expiration: NOW + 86400, open: 1 })
  // A host never sends an owner's status request, and an owner's pairing is never a host's.
  calls.length = 0
  await expect(queryKithmootNodeStatus(pair, host, options)).rejects.toMatchObject({ reason: 'invalid' })
  await expect(queryNodeHostGrant({ ...pair, hosted: undefined }, host, options)).rejects.toMatchObject({ reason: 'invalid' })
  expect(calls).toEqual([])
  mine = () => new Response(JSON.stringify({ error: 'host-grant-required' }), { status: 404, headers: { 'content-type': 'application/json' } })
  await expect(openHostedKithmootNode('https://1.keep.example', host, options)).rejects.toMatchObject({ reason: 'refused', code: 'host-grant-required' })
  mine = undefined; info = { ...info, hosts: undefined }
  await expect(openHostedKithmootNode('1.keep.example', host, options)).rejects.toMatchObject({ status: 404, reason: 'refused' })
  info = { ...info, hosts: true, origin: 'https://other.example' }
  await expect(openHostedKithmootNode('1.keep.example', host, options)).rejects.toMatchObject({ reason: 'invalid' })
  for (const bad of ['http://1.keep.example', '192.168.1.4', 'keep.local', '']) await expect(openHostedKithmootNode(bad, host, options)).rejects.toBeInstanceOf(KithmootNodeError)
})

it('reads a room the node closed itself as withdrawn, never as the keeper\'s closure', async () => {
  const f = fixture(), at = Math.floor(Date.now() / 1000)
  const options = (value: unknown) => ({ now: () => at, fetcher: (async () => response(value)) as typeof fetch })
  const live = readNodeRoom(signNodeRoom({ authoritySk: f.authority, room: f.room, serviceKey: f.node.serviceKey, origin: 'https://node.example', now: at }), at)!
  await expect(queryNodeAccess(live, '01'.repeat(16), f.identity, options({ state: 'closed', closedAt: 5, proof: null, by: 'keep' }))).resolves.toEqual({ state: 'withdrawn' })
  await expect(queryNodeAccess(live, '01'.repeat(16), f.identity, options({ state: 'closed', closedAt: 5, proof: null }))).rejects.toMatchObject({ reason: 'invalid' })
  await expect(queryNodeAccess(live, '01'.repeat(16), f.identity, options({ state: 'closed', closedAt: 5, proof: { keep: true }, by: 'keep' }))).rejects.toMatchObject({ reason: 'invalid' })
})
