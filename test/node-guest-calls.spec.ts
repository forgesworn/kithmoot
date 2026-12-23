import { test, expect, type Page } from '@playwright/test'
import { generateSecretKey } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { deviceKeyFor } from '../app/src/device-store.js'
import { buildGrant, buildRevocation } from '../src/group-grants.js'
import { localIdentity, type ParticipantIdentity } from '../src/identity.js'
import { claimKithmootNode, closeNodeRoom, enrolNodeRoom, nodeTurnCredentials, parseKithmootNodePairingLink,
  postNodeGrant, queryNodeAccess, queryNodeCloseOperation } from '../src/kithmoot-node.js'
import { probeNodeStream, probeNodeUdp } from '../src/node/kithmoot-node/doctor.js'
import { prepareNodeRoomClose } from '../src/node-room-close.js'
import { deriveRoom } from '../src/room.js'
import type { SpryCredential } from '../src/spry.js'
import { nodeBrowserFixture } from './node-browser-fixture.js'

const now = () => Math.floor(Date.now() / 1000)
function device() {
  const values = new Map<string, string>()
  const store = { get: (key: string) => values.get(key) ?? null, set: (key: string, value: string) => values.set(key, value),
    remove: (key: string) => values.delete(key), keys: () => [...values.keys()] }
  return (room: string) => localIdentity(deviceKeyFor(store, room, now(), generateSecretKey))
}

// Two genuine TURN allocations per room. Only the fixture address is substituted.
// Send a fresh marker for each check, so a buffered reply cannot count as live.
async function channel(page: Page, guest: SpryCredential, host: SpryCredential) {
  return page.evaluateHandle(async logins => {
    const [a, b] = logins.map(login => {
      const url = login.urls.find(u => /^turn:node\.example:\d+\?transport=udp$/.test(u))
      if (!url) throw Error('Missing room UDP relay')
      return new RTCPeerConnection({ iceTransportPolicy: 'relay', iceServers: [{
        urls: url.replace('node.example', '127.0.0.1'), username: login.username, credential: login.credential,
      }] })
    })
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
    let serial = 0
    return {
      marker: async () => {
        if (send.readyState !== 'open') return false
        const id = String(++serial)
        return new Promise<boolean>(resolve => {
          const timer = setTimeout(() => resolve(false), 350)
          receive.onmessage = e => { if (e.data === id) { clearTimeout(timer); resolve(true) } }
          send.send(id)
        })
      },
      close: () => { a.close(); b.close() },
    }
  }, [guest, host])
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
    const options = { fetcher: ((url: string, init: RequestInit) => {
      const { origin, pathname } = new URL(url)
      if (origin !== fixture.native.origin) throw Error('Unexpected network destination')
      return fetch((pathname === '/v1/credentials' ? fixture.calls : fixture.desk) + pathname, init)
    }) as typeof fetch }
    const key = generateSecretKey(), owner = localIdentity(key), host = device(), guest = device()
    const pair = await claimKithmootNode(parseKithmootNodePairingLink(fixture.pairing()), owner, options)
    const start = now()
    async function enrol(seconds: number) {
      const secret = generateSecretKey(), room = deriveRoom(secret).roomId
      const node = readNodeRoom(signNodeRoom({ authoritySk: key, room, serviceKey: pair.serviceKey, origin: pair.origin,
        turnPorts: pair.turnPorts, now: start, endsAt: start + seconds }), start)!
      await enrolNodeRoom(pair, node, owner, options)
      return { node, secret, guest: guest(room), host: host(room) }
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
    const a = await enrol(900), b = await enrol(18)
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
    await expect.poll(() => check(first)).toBe(true)
    await expect.poll(() => check(second)).toBe(true)
    await postNodeGrant(a.node, buildRevocation(guestA.access.grant, key, Math.max(now(), start + 1)), owner, options)
    expect((await queryNodeAccess(a.node, guestA.grantId, a.guest, options)).state).toBe('removed')
    await expect(guestA.renew()).rejects.toMatchObject({ reason: 'refused' })
    for (let i = 0; i < 3; i++) {
      expect(await check(first)).toBe(false)
      expect(await check(second)).toBe(true)
    }
    await first.evaluate(p => p.close())
    // Returning to A requires another grant. Closing A must retire this
    // replacement as well, while B keeps its original live connection.
    const returned = await admit(a.node, guest(a.node.room), 6, now())
    expect((await queryNodeAccess(a.node, guestA.grantId, a.guest, options)).state).toBe('removed')
    const replacement = await channel(page, returned.login, await hostA.renew())
    await expect.poll(() => check(replacement)).toBe(true)
    await guestB.renew()
    const close = prepareNodeRoomClose({ node: a.node, authoritySk: key, roomSecret: a.secret, current: { epoch: 0, secret: a.secret },
      now: now(), drainSeconds: 2 })
    await closeNodeRoom(a.node, close, owner, options)
    await expect.poll(async () => (await queryNodeCloseOperation(pair, close.operation, owner, options)).phase, { timeout: 10000 }).toBe('done')
    expect(await check(replacement)).toBe(false)
    await replacement.evaluate(p => p.close())
    await expect(returned.renew()).rejects.toMatchObject({ reason: 'refused' })
    await expect(hostA.renew()).rejects.toMatchObject({ reason: 'refused' })
    expect((await queryNodeAccess(b.node, guestB.grantId, guest(b.node.room), options)).state).toBe('active')
    await guestB.renew()
    expect(await check(second)).toBe(true)
    // No removal or close command for B. The login and existing path
    // must end on the room deadline, even with the page still open.
    await expect.poll(now, { timeout: 22000 }).toBeGreaterThanOrEqual(b.node.endsAt!)
    expect((await queryNodeAccess(b.node, guestB.grantId, b.guest, options)).state).toBe('ended')
    for (let i = 0; i < 3; i++) expect(await check(second)).toBe(false)
    await second.evaluate(p => p.close())
  } finally { await fixture.close() }
})
