import { afterEach, expect, it, vi } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { buildGrant } from '../../group-grants.js'
import { CALL_OFFER_BYTES, CALL_ROUTES } from '../../call-routes.js'
import { verifyRtpAnswer } from '../../realtime/rtp-admission.js'
import { NodeCalls, type ForwarderCall } from './calls.js'
import { nodeHttp, preparePairing } from './http.js'
import { NodeLedger } from './ledger.js'
import { NodeSupervisor } from './supervisor.js'

const cleanup: (() => Promise<unknown> | void)[] = []
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run() })

/** A paired node with two enrolled rooms, three members in each and real
 * signed requests. Only the relay, room store and forwarder are stand-ins. */
async function node(enabled = true) {
  const path = mkdtempSync(join(tmpdir(), 'kithmoot-node-calls-')); cleanup.push(() => rmSync(path, { recursive: true, force: true }))
  const nodeKey = generateSecretKey(), serviceKey = getPublicKey(nodeKey), now = Math.floor(Date.now() / 1000), origin = 'https://node.example'
  const ledger = new NodeLedger(join(path, 'ledger.sqlite'), { host: 'node.example', serviceKey, salt: 'fixture' }); cleanup.push(() => ledger.close())
  let stall: Promise<void> | undefined
  // Do not wait out the relay's real request pacing while enrolling members.
  let paced = Date.now()
  const relay = { status: async () => ({ ready: true, leaseActive: true }), offer: async () => ({ v: 1 as const, endpoint: origin, token: randomBytes(32).toString('base64url'), expiresAt: now + 3600 }),
    register: async () => { await stall }, remove: async () => {}, lease: async () => {},
    login: vi.fn(async (_token: string, _key: Uint8Array) => ({ username: '', credential: '', expiresAt: 0 })) }
  const store = { sync: async () => {}, publish: async () => {}, purge: async () => 0, status: async () => ({ rooms: 0, devices: 0, usedBytes: 0, leaseActive: true }) }
  const forwarders: { room: string; stop: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[] = []
  const calls = new NodeCalls(ledger, nodeKey, async room => {
    const call = { start: async () => {}, stop: vi.fn(), answer: async (_: number, offer: string) => `answer to ${offer.length}`, select: async () => true, renew: async () => true, close: vi.fn() }
    forwarders.push({ room, stop: call.stop, close: call.close })
    return call as ForwarderCall
  })
  cleanup.push(() => calls.close())
  const supervisor = new NodeSupervisor(ledger, relay, store, 'node.example', nodeKey, undefined, { clock: () => paced, sleep: async ms => { paced += ms }, ...(enabled && { forwarding: calls }) })
  const server = nodeHttp(supervisor, { origin, origins: [], serviceKey, ...(enabled && { forwarding: calls }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const post = async (key: Uint8Array, route: string, value: unknown) => {
    const body = JSON.stringify(value)
    paced += 60_000
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', origin + route], ['method', 'POST'],
      ['payload', createHash('sha256').update(body).digest('hex')], ['nonce', randomBytes(32).toString('base64url')]] }, key)
    const response = await fetch(base + route, { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64') } })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  const owner = generateSecretKey()
  expect((await post(owner, '/node/v1/claim', { code: preparePairing(supervisor).code })).status).toBe(200)
  await supervisor.tick()
  let serial = 0
  const grant = (room: { id: string; authority: Uint8Array }, device: string, id: string, status: 'active' | 'revoked' = 'active') => post(room.authority, '/groups/v1/events',
    buildGrant({ authoritySk: room.authority, roomId: room.id, device, server: 'node.example', scopes: ['turn'], grantId: id, createdAt: now + ++serial, expiration: now + 3000, status }))
  // A device key belongs to one room. The same person has another key in each.
  const rooms = [1, 2].map(n => ({ id: String(n).repeat(64), authority: generateSecretKey(), members: [0, 1, 2].map(() => generateSecretKey()),
    ids: [0, 1, 2].map(() => randomBytes(16).toString('hex')) }))
  for (const room of rooms) {
    const keys = calls.identity(room.id), authority = getPublicKey(room.authority)
    expect((await post(owner, '/node/v1/enrol', { room: room.id, authority, inviter: authority, ends: now + 3600, forwarderDevice: keys.relayDevice })).status).toBe(200)
    expect((await grant(room, keys.relayDevice, randomBytes(16).toString('hex'))).status).toBe(200)
    for (const [i, member] of room.members.entries()) expect((await grant(room, getPublicKey(member), room.ids[i])).status).toBe(200)
  }
  const digest = 'd'.repeat(64), labels = ['a', 'b', 'c'].map(c => c.repeat(64))
  const opening = (room: typeof rooms[number]) => ({ room: room.id, digest, sequence: 1, expires: Math.floor(Date.now() / 1000) + 240, devices: room.members.map(getPublicKey),
    sources: labels.map((sender, i) => [{ sender, role: 'camera', audio: { sender, id: String(i + 1).repeat(32) } }]) })
  return { base, calls, serviceKey, supervisor, owner, rooms, digest, labels, forwarders, post, grant, opening, login: relay.login, stall: (until?: Promise<void>) => { stall = until } }
}

it('carries a call from the keeper to each member through signed requests only', async () => {
  const { base, calls, serviceKey, owner, rooms: [room], digest, labels, post, opening } = await node(), { members } = room
  expect(await (await fetch(base + '/node/v1/info')).json()).toHaveProperty('callForwarding', 1)
  const identity = await post(owner, CALL_ROUTES.identity, { room: room.id })
  const { operator, relayDevice } = calls.identity(room.id)
  expect(identity.body).toMatchObject({ v: 1, operator, relayDevice })
  expect(schnorr.verify(Buffer.from(identity.body.sig as string, 'hex'),
    createHash('sha256').update(JSON.stringify(['kithmoot-node-call-v1', 'https://node.example', room.id, operator, relayDevice])).digest(), Buffer.from(serviceKey, 'hex'))).toBe(true)
  expect((await post(room.authority, CALL_ROUTES.identity, { room: room.id })).status).toBe(200)
  expect((await post(members[0], CALL_ROUTES.identity, { room: room.id })).status).toBe(403)
  const early = { room: room.id, digest, label: labels[1], offer: 'v=0' }
  expect(await post(members[1], CALL_ROUTES.offer, early)).toEqual({ status: 409, body: { error: 'call-not-open' } })
  expect((await post(owner, CALL_ROUTES.open, opening(room))).status).toBe(403)
  expect((await post(members[0], CALL_ROUTES.open, opening(room))).status).toBe(403)
  expect((await post(room.authority, CALL_ROUTES.open, { ...opening(room), extra: 1 })).status).toBe(400)
  expect(await post(room.authority, CALL_ROUTES.open, opening(room))).toEqual({ status: 200, body: { opened: true } })
  const { status, body } = await post(members[1], CALL_ROUTES.offer, early)
  expect(status).toBe(200)
  expect(verifyRtpAnswer(operator, digest, labels[1], 'v=0', body.answer as string, body.proof as string)).toBe(true)
  expect((await post(members[0], CALL_ROUTES.offer, early)).status).toBe(403)
  expect((await post(owner, CALL_ROUTES.offer, early)).status).toBe(403)
  expect((await post(members[1], CALL_ROUTES.offer, { ...early, offer: 'a'.repeat(CALL_OFFER_BYTES - 400) })).status).toBe(200)
  expect((await post(members[1], CALL_ROUTES.select, { room: room.id, digest, label: labels[1], sequence: 1, ids: [] })).body).toEqual({ selected: true })
  const renewal = { room: room.id, digest, sequence: 2, expires: Math.floor(Date.now() / 1000) + 290 }
  expect((await post(members[0], CALL_ROUTES.renew, renewal)).status).toBe(403)
  expect((await post(room.authority, CALL_ROUTES.renew, renewal)).body).toEqual({ renewed: true })
  expect((await post(room.authority, CALL_ROUTES.withdraw, { room: room.id, digest, sequence: 3 })).body).toEqual({ withdrawn: true })
  expect((await post(members[1], CALL_ROUTES.offer, early)).status).toBe(409)
})

it('ends a call on a signed revocation before the relay has been updated, and leaves other rooms running', async () => {
  const { rooms, digest, labels, forwarders, post, grant, opening, stall } = await node()
  for (const room of rooms) expect((await post(room.authority, CALL_ROUTES.open, opening(room))).status).toBe(200)
  let release!: () => void
  stall(new Promise(resolve => { release = resolve }))
  let answered = false
  const revoking = grant(rooms[0], getPublicKey(rooms[0].members[2]), rooms[0].ids[2], 'revoked').finally(() => { answered = true })
  await expect.poll(() => forwarders[0].stop.mock.calls).toEqual([[[2]]])
  expect(answered).toBe(false)
  for (const [i, member] of rooms[0].members.entries()) expect((await post(member, CALL_ROUTES.offer, { room: rooms[0].id, digest, label: labels[i], offer: 'v=0' })).status).toBe(i === 2 ? 403 : 409)
  // The person is still welcome in the room that did not remove them.
  expect((await post(rooms[1].members[2], CALL_ROUTES.offer, { room: rooms[1].id, digest, label: labels[2], offer: 'v=0' })).status).toBe(200)
  expect(forwarders[1].stop).not.toHaveBeenCalled()
  expect(forwarders[1].close).not.toHaveBeenCalled()
  release(); stall()
  expect((await revoking).status).toBe(200)
})

it('has no call routes and says nothing about them unless the node forwards calls', async () => {
  const { base, owner, rooms: [room], post, opening } = await node(false)
  expect(await (await fetch(base + '/node/v1/info')).json()).not.toHaveProperty('callForwarding')
  for (const route of Object.values(CALL_ROUTES)) expect((await post(owner, route, { room: room.id })).status).toBe(404)
  expect((await post(room.authority, CALL_ROUTES.open, opening(room))).status).toBe(404)
})

it('issues relay logins only to the forwarder device this room reserved', async () => {
  const { calls, supervisor, rooms: [room], login } = await node()
  const value = { username: '1:' + 'a'.repeat(24), credential: 'b'.repeat(27) + '=', expiresAt: 1 }
  login.mockResolvedValue(value)
  await supervisor.tick()
  expect(await calls.relayLogin(room.id, key => supervisor.forwarderLogin(room.id, key))).toEqual(value)
  const [token, key] = login.mock.calls[0]
  expect(token).toMatch(/^[\w-]{43}$/)
  // The borrowed key does not outlive the request.
  expect(key.every(byte => byte === 0)).toBe(true)
  await expect(supervisor.forwarderLogin(room.id, room.members[0])).rejects.toMatchObject({ code: 'access-required' })
  await expect(calls.relayLogin('9'.repeat(64), other => supervisor.forwarderLogin(room.id, other))).rejects.toMatchObject({ code: 'access-required' })
  expect(login).toHaveBeenCalledOnce()
})
