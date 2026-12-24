import { test, expect, type Page } from '@playwright/test'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { decodeNodeJoinAnswer, encodeNodeJoinRequest, readNodeRoom, signNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { createBrowserNodeRoom } from '../app/src/node-room-runtime.js'
import { nodeDeviceKeyFor, nodeKeeperStore } from '../app/src/node-rooms.js'
import { createDeviceCredential } from '../src/credential.js'
import { openNodeKeeperAdmissions } from '../src/node-admission.js'
import { buildGrant, buildRevocation, parseGroupEvent } from '../src/group-grants.js'
import { localIdentity, type ParticipantIdentity } from '../src/identity.js'
import { claimKithmootNode, closeNodeRoom, enrolNodeRoom, nodeForwarderCredentials, nodeTurnCredentials, parseKithmootNodePairingLink,
  postNodeGrant, queryNodeAccess, queryNodeCloseOperation } from '../src/kithmoot-node.js'
import { probeNodeStream, probeNodeUdp } from '../src/node/kithmoot-node/doctor.js'
import { prepareNodeRoomClose } from '../src/node-room-close.js'
import { deriveRoom } from '../src/room.js'
import type { SpryCredential } from '../src/spry.js'
import { nodeBrowserFixture } from './node-browser-fixture.js'

const now = () => Math.floor(Date.now() / 1000)
function memoryStore() {
  const values = new Map<string, string>()
  return { get: (key: string) => values.get(key) ?? null, set: (key: string, value: string) => values.set(key, value),
    remove: (key: string) => values.delete(key), keys: () => [...values.keys()] }
}
function device() {
  const store = memoryStore(), participant = getPublicKey(generateSecretKey())
  return (room: string) => localIdentity(nodeDeviceKeyFor(store, participant, room))
}

function fixtureRequests(fixture: Awaited<ReturnType<typeof nodeBrowserFixture>>) {
  return { fetcher: ((url: string, init: RequestInit) => {
    const { origin, pathname } = new URL(url)
    if (origin !== fixture.native.origin) throw Error('Unexpected network destination')
    return fetch((pathname === '/v1/credentials' ? fixture.calls : fixture.desk) + pathname, init)
  }) as typeof fetch }
}

// Two genuine TURN allocations per room. Only the fixture address is substituted.
// Exercise each direction independently. A stopped guest upload alone
// cannot prove that the host has stopped reaching the guest.
const connected = { toHost: true, toGuest: true }
const stopped = { toHost: false, toGuest: false }
async function channel(page: Page, guest: SpryCredential, host: SpryCredential, guestRoute: 'udp' | 'tcp' = 'udp', withMedia = false) {
  return page.evaluateHandle(async ({ logins, guestRoute, withMedia }) => {
    const protocols = [guestRoute, 'udp']
    const [a, b] = logins.map((login, i) => {
      const url = login.urls.find(u => /^turn:node\.example:\d+\?transport=(udp|tcp)$/.exec(u)?.[1] === protocols[i])
      if (!url) throw Error('Missing approved room relay')
      return new RTCPeerConnection({ iceTransportPolicy: 'relay', iceServers: [{
        urls: url.replace('node.example', '127.0.0.1'), username: login.username, credential: login.credential,
      }] })
    })
    // Keep the sources running on both sides during withdrawal. These
    // are synthetic tracks in the transport test, with no hardware input,
    // speaker output or access to an ordinary room's media.
    const stop: (() => void)[] = []
    if (withMedia) {
      const audio = new AudioContext()
      await audio.resume()
      for (const [i, peer] of [a, b].entries()) {
        const tone = audio.createOscillator(), sink = audio.createMediaStreamDestination()
        tone.frequency.value = 440 + 110 * i
        tone.connect(sink)
        tone.start()
        peer.addTrack(sink.stream.getAudioTracks()[0]!)
        const canvas = document.createElement('canvas')
        canvas.width = 320
        canvas.height = 180
        const ctx = canvas.getContext('2d')!
        let x = 0
        const timer = setInterval(() => {
          ctx.fillStyle = i ? 'navy' : 'teal'
          ctx.fillRect(0, 0, 320, 180)
          ctx.fillStyle = 'white'
          ctx.fillRect(x++ * 8 % 320, 60, 24, 60)
        }, 80)
        const track = canvas.captureStream(12).getVideoTracks()[0]!
        peer.addTrack(track)
        stop.push(() => { clearInterval(timer); track.stop(); tone.stop(); sink.stream.getAudioTracks()[0]!.stop() })
      }
      stop.push(() => { void audio.close() })
    }
    const remote = new Promise<RTCDataChannel>(resolve => { b.ondatachannel = e => resolve(e.channel) })
    const send = a.createDataChannel('guest check', { ordered: false, maxRetransmits: 0 })
    async function signal(from: RTCPeerConnection, to: RTCPeerConnection) {
      await from.setLocalDescription()
      if (from.iceGatheringState !== 'complete') await new Promise<void>(resolve => {
        from.onicegatheringstatechange = () => { if (from.iceGatheringState === 'complete') resolve() }
      })
      const candidates = from.localDescription!.sdp.split('\r\n').filter(line => line.startsWith('a=candidate:'))
      if (!candidates.length || candidates.some(c => !c.includes(' typ relay '))) throw Error('Expected only relay candidates')
      await to.setRemoteDescription(from.localDescription!)
    }
    await signal(a, b)
    await signal(b, a)
    const receive = await remote
    for (const [i, peer] of [a, b].entries()) {
      const stats = await peer.getStats()
      let pair: { localCandidateId: string } | undefined
      stats.forEach(row => { if (row.type === 'transport') pair = stats.get(row.selectedCandidatePairId) })
      const selected = pair && stats.get(pair.localCandidateId)
      if (!selected || selected.candidateType !== 'relay' || selected.relayProtocol !== protocols[i])
        throw Error('Unexpected selected relay protocol')
    }
    async function media() {
      if (!withMedia) throw Error('No synthetic tracks')
      return Promise.all([a, b].map(async peer => {
        const stats = await peer.getStats()
        const received: number[] = [], sent: number[] = []
        for (const kind of ['audio', 'video']) {
          const rows = [...stats.values()].filter(row => row.kind === kind)
          const incoming = rows.filter(row => row.type === 'inbound-rtp')
          const outgoing = rows.filter(row => row.type === 'outbound-rtp')
          if (incoming.length !== 1 || outgoing.length !== 1) throw Error('Missing or ambiguous media stream')
          received.push(incoming[0].packetsReceived)
          if (kind === 'video') received.push(incoming[0].framesDecoded)
          sent.push(outgoing[0].packetsSent)
        }
        if (![...received, ...sent].every(Number.isSafeInteger)) throw Error('Missing media counters')
        return { received, sent }
      }))
    }
    let serial = 0
    // Each observation uses a new marker. A delayed packet cannot count
    // as fresh traffic on the continuing connection in another room.
    async function direction(from: RTCDataChannel, to: RTCDataChannel) {
      if (from.readyState !== 'open') return false
      const id = String(++serial)
      return new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 350)
        to.onmessage = e => { if (e.data === id) { clearTimeout(timer); resolve(true) } }
        from.send(id)
      })
    }
    return {
      marker: async () => {
        const [toHost, toGuest] = await Promise.all([direction(send, receive), direction(receive, send)])
        return { toHost, toGuest }
      },
      media,
      close: () => { a.close(); b.close(); for (const end of stop) end() },
    }
  }, { logins: [guest, host], guestRoute, withMedia })
}

test('one private node serves the same guest independently in two rooms', async ({ page, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium' || !process.env.E2E_NODE_SPRY_BINARY || !process.env.E2E_NODE_SHELTER_BINARY,
    'Requires local Spry and Shelter binaries')
  test.setTimeout(60000)
  const turnPorts = { udpTcp: 34892, tls: 53598 }
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { pairedFront: true, turnPorts,
    relayPortFirst: 49848, relayPortCount: 16 })
  try {
    expect(await probeNodeUdp('127.0.0.1', turnPorts.udpTcp, 2000, 'declined')).toBe(true)
    expect(await probeNodeStream('127.0.0.1', turnPorts.udpTcp, undefined, 2000, 'declined')).toBe(true)
    const ca = fixture.native.certificate
    expect(await probeNodeStream('127.0.0.1', turnPorts.tls, 'node.example', 2000, 'declined', ca)).toBe(true)
    expect(await probeNodeStream('127.0.0.1', fixture.frontPort!, 'turn.node.example', 2000, 'declined', ca)).toBe(true)
    const options = fixtureRequests(fixture)
    const key = generateSecretKey(), owner = localIdentity(key), host = device(), guest = device()
    const pair = await claimKithmootNode(parseKithmootNodePairingLink(fixture.pairing()), owner, options)
    const start = now()
    const forwarding = device()
    async function enrol(seconds: number) {
      const secret = generateSecretKey(), room = deriveRoom(secret).roomId
      const node = readNodeRoom(signNodeRoom({ authoritySk: key, room, serviceKey: pair.serviceKey, origin: pair.origin,
        turnPorts: pair.turnPorts, now: start, endsAt: start + seconds }), start)!
      const transport = forwarding(room)
      await enrolNodeRoom(pair, node, owner, { ...options, forwarderDevice: transport.pubkey })
      return { node, secret, guest: guest(room), host: host(room), transport }
    }
    async function admit(node: NodeRoomRecord, identity: ParticipantIdentity, id: number, createdAt = start) {
      const grantId = id.toString(16).padStart(32, '0')
      const event = buildGrant({ authoritySk: key, roomId: node.room, device: identity.pubkey, server: 'node.example',
        scopes: ['turn', 'relay-read', 'relay-write'], grantId, createdAt, expiration: node.endsAt! })
      await postNodeGrant(node, event, owner, options)
      const access = await queryNodeAccess(node, grantId, identity, options)
      if (access.state !== 'active') throw Error('Missing guest access')
      const renew = () => nodeTurnCredentials(node, access, identity, options)
      const login = await renew()
      expect(login.accessExpiresAt).toBe(node.endsAt)
      expect(login.expiresAt).toBeLessThanOrEqual(Math.min(node.endsAt!, now() + 300))
      return { grantId, access, login, renew }
    }
    async function operator(room: Awaited<ReturnType<typeof enrol>>, id: number) {
      const grantId = id.toString(16).padStart(32, '0')
      const event = buildGrant({ authoritySk: key, roomId: room.node.room, device: room.transport.pubkey, server: 'node.example',
        scopes: ['turn'], grantId, createdAt: start, expiration: start + 1800 })
      await postNodeGrant(room.node, event, owner, options)
      const renew = () => nodeForwarderCredentials(room.node, event, room.transport, options)
      const login = await renew()
      expect(login.accessExpiresAt).toBe(room.node.endsAt)
      await expect(queryNodeAccess(room.node, grantId, room.transport, options)).rejects.toMatchObject({ reason: 'invalid' })
      return { login, renew }
    }
    const a = await enrol(900), b = await enrol(24)
    expect(a.guest.pubkey === b.guest.pubkey).toBe(false)
    const hostA = await admit(a.node, a.host, 1), hostB = await admit(b.node, b.host, 2)
    const guestA = await admit(a.node, a.guest, 3)
    await expect(queryNodeAccess(b.node, guestA.grantId, a.guest, options)).rejects.toMatchObject({ status: 403 })
    await expect(admit(b.node, a.guest, 4)).rejects.toMatchObject({ status: 403, code: 'device-belongs-to-another-room' })
    const guestB = await admit(b.node, b.guest, 5)
    expect(guestA.access.offer.token === guestB.access.offer.token).toBe(false)
    const first = await channel(page, guestA.login, hostA.login)
    const second = await channel(page, guestB.login, hostB.login)
    const check = (path: typeof first) => path.evaluate(p => p.marker())
    await expect.poll(() => check(first)).toEqual(connected)
    await expect.poll(() => check(second)).toEqual(connected)
    const opA = await operator(a, 7), opB = await operator(b, 8)
    const forwardingA = await channel(page, opA.login, await hostA.renew())
    const forwardingB = await channel(page, opB.login, await hostB.renew())
    await expect.poll(() => check(forwardingA)).toEqual(connected)
    await expect.poll(() => check(forwardingB)).toEqual(connected)
    await postNodeGrant(a.node, buildRevocation(guestA.access.grant, key, Math.max(now(), start + 1)), owner, options)
    expect((await queryNodeAccess(a.node, guestA.grantId, a.guest, options)).state).toBe('removed')
    await expect(guestA.renew()).rejects.toMatchObject({ reason: 'refused' })
    for (let i = 0; i < 3; i++) {
      expect(await check(first)).toEqual(stopped)
      expect(await check(second)).toEqual(connected)
    }
    expect(await check(forwardingA)).toEqual(connected)
    await first.evaluate(p => p.close())
    // Returning to A requires another grant. Closing A must retire this
    // replacement as well, while B keeps its original live connection.
    const returned = await admit(a.node, guest(a.node.room), 6, now())
    expect((await queryNodeAccess(a.node, guestA.grantId, a.guest, options)).state).toBe('removed')
    const replacement = await channel(page, returned.login, await hostA.renew())
    await expect.poll(() => check(replacement)).toEqual(connected)
    await guestB.renew()
    const close = prepareNodeRoomClose({ node: a.node, authoritySk: key, roomSecret: a.secret, current: { epoch: 0, secret: a.secret },
      now: now(), drainSeconds: 2 })
    await closeNodeRoom(a.node, close, owner, options)
    await expect.poll(async () => (await queryNodeCloseOperation(pair, close.operation, owner, options)).phase, { timeout: 10000 }).toBe('done')
    expect(await check(replacement)).toEqual(stopped)
    expect(await check(forwardingA)).toEqual(stopped)
    await expect(opA.renew()).rejects.toMatchObject({ reason: 'invalid' })
    await forwardingA.evaluate(p => p.close())
    await opB.renew()
    expect(await check(forwardingB)).toEqual(connected)
    await replacement.evaluate(p => p.close())
    await expect(returned.renew()).rejects.toMatchObject({ reason: 'refused' })
    await expect(hostA.renew()).rejects.toMatchObject({ reason: 'refused' })
    expect((await queryNodeAccess(b.node, guestB.grantId, guest(b.node.room), options)).state).toBe('active')
    await guestB.renew()
    expect(await check(second)).toEqual(connected)
    // No removal or close command for B. The login and existing path
    // must end on the room deadline, even with the page still open.
    await expect.poll(now, { timeout: 26000 }).toBeGreaterThanOrEqual(b.node.endsAt!)
    expect((await queryNodeAccess(b.node, guestB.grantId, b.guest, options)).state).toBe('ended')
    await expect(opB.renew()).rejects.toMatchObject({ reason: 'invalid' })
    for (let i = 0; i < 3; i++) {
      expect(await check(second)).toEqual(stopped)
      expect(await check(forwardingB)).toEqual(stopped)
    }
    await forwardingB.evaluate(p => p.close())
    await second.evaluate(p => p.close())
  } finally { await fixture.close() }
})

test('the keeper admits the same guest separately and ending one room leaves the other room’s media running', async ({ page, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium' || !process.env.E2E_NODE_SPRY_BINARY || !process.env.E2E_NODE_SHELTER_BINARY,
    'Requires local Spry and Shelter binaries')
  test.setTimeout(60000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, {
    turnPorts: { udpTcp: 34894, tls: 53596 }, relayPortFirst: 49872, relayPortCount: 16,
  })
  const keepers: Awaited<ReturnType<typeof openNodeKeeperAdmissions>>[] = []
  try {
    // Exercise the real paired service alongside authenticated allocations.
    // The optional public Spry profile must remain disabled throughout.
    async function privateOnly() {
      const response = await fetch(fixture.calls + '/v1/public/credentials', {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1 }),
      })
      await response.body?.cancel()
      expect(response.status).toBe(404)
    }
    await privateOnly()
    const options = fixtureRequests(fixture)
    const owner = localIdentity(generateSecretKey()), guest = localIdentity(generateSecretKey())
    const ownerStore = memoryStore(), guestStore = memoryStore()
    const pair = await claimKithmootNode(parseKithmootNodePairingLink(fixture.pairing()), owner, options)
    async function meeting(endsAt?: number) {
      const state = await createBrowserNodeRoom(ownerStore, pair, owner, { ...options, endsAt })
      const { node } = state
      const keeper = await openNodeKeeperAdmissions({ ...options, node, authoritySk: state.authoritySk!, roomSecret: state.secret,
        keeperParticipant: owner.pubkey, epochHint: () => state.epochHint, store: nodeKeeperStore(ownerStore, owner.pubkey, node.room) })
      keepers.push(keeper)
      const deviceSk = nodeDeviceKeyFor(guestStore, guest.pubkey, node.room)
      const credential = await createDeviceCredential({ identity: guest, roomId: node.room, devicePubkey: getPublicKey(deviceSk),
        expiresAt: Math.min(now() + 3600, node.endsAt ?? Infinity) })
      const ask = encodeNodeJoinRequest({ node, deviceSk, credential, now: now() })
      async function login(key: Uint8Array, event: Event) {
        const id = parseGroupEvent(event)
        if (!id.ok || id.parsed.type !== 'grant') throw Error('Missing signed device grant')
        const device = localIdentity(key), { grantId } = id.parsed
        const access = () => queryNodeAccess(node, grantId, device, options)
        const live = await access()
        if (live.state !== 'active') throw Error('Missing signed admission')
        const renew = () => nodeTurnCredentials(node, live, device, options)
        return { access, renew, login: await renew() }
      }
      async function enter(route: 'tcp' | 'udp') {
        expect(keeper.inspect(ask.event)?.known).toBe(false)
        await expect(keeper.admit(ask.event)).rejects.toMatchObject({ reason: 'refused' })
        const event = await keeper.admit(ask.event, true)
        const answer = decodeNodeJoinAnswer({ node, deviceSk, event, requestId: ask.requestId,
          requestExpiresAt: ask.expiresAt, now: now() })
        if (!answer || answer === 'denied') throw Error('Missing keeper answer')
        expect(deriveRoom(answer.secret).roomId === node.room).toBe(true)
        answer.secret.fill(0)
        const visitor = await login(deviceSk, answer.grant), host = await login(state.deviceSk, state.grant!)
        const path = await channel(page, visitor.login, host.login, route, true)
        const check = () => path.evaluate(p => p.marker())
        await expect.poll(check).toEqual(connected)
        const media = () => path.evaluate(p => p.media())
        return { ...visitor, check, media, close: () => path.evaluate(p => p.close()) }
      }
      async function closeEarly() {
        const request = prepareNodeRoomClose({ node, authoritySk: state.authoritySk!, roomSecret: state.secret,
          current: { epoch: 0, secret: state.secret }, now: now(), drainSeconds: 2 })
        // Owning the shared service does not confer a room's authority.
        await expect(closeNodeRoom(node, request, owner, options)).rejects.toMatchObject({ reason: 'invalid' })
        await closeNodeRoom(node, request, localIdentity(state.authoritySk!), options)
        await expect.poll(async () => (await queryNodeCloseOperation(pair, request.operation, owner, options)).phase,
          { timeout: 10000 }).toBe('done')
      }
      return { node, ask, keeper, enter, closeEarly }
    }
    const a = await meeting(now() + 600), b = await meeting()
    // Sample the two meetings concurrently. Confirm both endpoints
    // are still sending. Missing stats or a stopped source must never
    // be interpreted as successful removal at the relay.
    type Live = Awaited<ReturnType<typeof a.enter>>
    async function compare(ongoing: Live, timed: Live, ended: boolean) {
      const sample = () => Promise.all([ongoing.media(), timed.media()])
      const before = await sample()
      await new Promise(resolve => setTimeout(resolve, 800))
      const after = await sample()
      for (const [i, room] of after.entries()) {
        for (const [j, peer] of room.entries()) {
          const prior = before[i]![j]!
          for (const [n, packets] of peer.sent.entries()) expect(packets).toBeGreaterThan(prior.sent[n]!)
          for (const [n, count] of peer.received.entries()) {
            if (i === 1 && ended) expect(count).toBe(prior.received[n])
            else expect(count).toBeGreaterThan(prior.received[n]!)
          }
        }
      }
    }
    expect(a.node.authority === b.node.authority).toBe(false)
    const one = await a.enter('tcp')
    expect(b.keeper.inspect(a.ask.event)).toBeNull()
    const two = await b.enter('udp')
    await privateOnly()
    expect(one.login.accessExpiresAt).toBe(a.node.endsAt)
    await expect(async () => compare(two, one, false)).toPass({ timeout: 5000 })
    await a.keeper.remove(guest.pubkey)
    expect((await one.access()).state).toBe('removed')
    await expect(one.renew()).rejects.toMatchObject({ reason: 'refused' })
    expect(await one.check()).toEqual(stopped)
    expect((await two.access()).state).toBe('active')
    await two.renew()
    expect(await two.check()).toEqual(connected)
    await compare(two, one, true)
    await one.close()

    // An owner can also finish a meeting early. Keep both sets of
    // tracks live through the signed close and the purge receipt.
    const short = await meeting(now() + 600)
    const closing = await short.enter('tcp')
    await expect(async () => compare(two, closing, false)).toPass({ timeout: 5000 })
    await short.closeEarly()
    await expect(closing.renew()).rejects.toMatchObject({ reason: 'refused' })
    expect(await closing.check()).toEqual(stopped)
    await two.renew()
    expect(await two.check()).toEqual(connected)
    await compare(two, closing, true)
    await closing.close()

    // A separately approved, time-limited meeting can end on its own
    // while the same guest stays in the ongoing room on the same node.
    const c = await meeting(now() + 18)
    expect(c.keeper.inspect(b.ask.event)).toBeNull()
    const three = await c.enter('tcp')
    expect(three.login.accessExpiresAt).toBe(c.node.endsAt)
    expect(three.login.expiresAt).toBeLessThanOrEqual(c.node.endsAt!)
    expect(await two.check()).toEqual(connected)
    expect(await three.check()).toEqual(connected)
    await expect(async () => compare(two, three, false)).toPass({ timeout: 5000 })
    await expect.poll(now, { timeout: 22000 }).toBeGreaterThanOrEqual(c.node.endsAt!)
    expect((await three.access()).state).toBe('ended')
    await privateOnly()
    await expect(three.renew()).rejects.toMatchObject({ reason: 'invalid' })
    for (let i = 0; i < 3; i++) {
      expect(await three.check()).toEqual(stopped)
      expect(await two.check()).toEqual(connected)
    }
    expect((await two.access()).state).toBe('active')
    await two.renew()
    await compare(two, three, true)
    await Promise.all([three.close(), two.close()])
  } finally {
    for (const keeper of keepers) keeper.close()
    await fixture.close()
  }
})
