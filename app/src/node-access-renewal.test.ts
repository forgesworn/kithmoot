import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'
import { localIdentity } from '../../src/identity.js'
import { deriveRoom } from '../../src/room.js'
import { createDeviceCredential } from '../../src/credential.js'
import { openNodeDeviceAccess } from '../../src/node-device-access.js'
import { openNodeKeeperAdmissions } from '../../src/node-admission.js'
import { prepareNodeRoomClose, pendingNodeRoomClose } from '../../src/node-room-close.js'
import { buildGrant, buildReset, buildRevocation, parseGroupEvent } from '../../src/group-grants.js'
import { NodeLedger } from '../../src/node/kithmoot-node/ledger.js'
import { NodeSupervisor } from '../../src/node/kithmoot-node/supervisor.js'
import { nodeHttp } from '../../src/node/kithmoot-node/http.js'
import { memoryDeviceStore } from './device-store.js'
import { acceptExistingBrowserNodeRoom, prepareExistingBrowserNodeRoom } from './existing-node-room.js'
import { loadNodeRoom, nodeAccessStore, nodeCloseStore, nodeGrantHeld, nodeKeeperStore } from './node-rooms.js'
import { keepSharedOwner } from './room-owner-share.js'
import { openBrowserNodeRoom } from './node-room-runtime.js'
import { keepClosedNodeRooms } from './node-room-keepers.js'

vi.mock('../../src/kithmoot-node.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/kithmoot-node.js')>(),
  nodeRoomTransport: () => ({ close() {}, probe: async () => {} }),
  nodeKeeperInbox: () => ({ subscribe() {}, close() {}, probe: async () => {} }),
}))

const day = 86400, start = 1_900_000_000
const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run()
  vi.unstubAllGlobals()
})

function grant(event: Event) {
  const result = parseGroupEvent(event)
  if (!result.ok || result.parsed.type !== 'grant') throw Error('fixture grant')
  return result.parsed
}

// Two devices of one account. Keep the actual HTTP authentication, node
// ledger, expiry collection and signed responses. No public service or relay.
async function movedRoom(activated = true) {
  let time = start
  const now = () => time, origin = 'https://node.example', host = 'node.example'
  const path = mkdtempSync(join(tmpdir(), 'kithmoot-renewal-'))
  cleanup.push(() => rmSync(path, { recursive: true, force: true }))
  const serviceSk = generateSecretKey(), serviceKey = getPublicKey(serviceSk)
  const owner = localIdentity(generateSecretKey()), secret = generateSecretKey(), authoritySk = generateSecretKey()
  const room = deriveRoom(secret).roomId, deviceSk = generateSecretKey(), device = localIdentity(deviceSk)
  const ledger = new NodeLedger(join(path, 'ledger.sqlite'), { host, serviceKey, salt: 'fixture', now })
  cleanup.push(() => ledger.close())
  ledger.setMeta('owner', owner.pubkey)
  const calls = { status: async () => ({ ready: true, leaseActive: true }), register: async () => {}, remove: async () => {}, lease: async () => {},
    offer: async () => ({ v: 1 as const, endpoint: origin, token: 'A'.repeat(43), expiresAt: now() + 3600 }) }
  const relay = { sync: async () => {}, publish: async () => {}, purge: async () => 0,
    status: async () => ({ rooms: 0, devices: 0, usedBytes: 0, leaseActive: true }) }
  const supervisor = new NodeSupervisor(ledger, calls, relay, host, serviceSk, now)
  await supervisor.tick()
  const server = nodeHttp(supervisor, { origin, origins: [], serviceKey })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('fixture server')
  const posts: Event[] = [], paths: string[] = []
  const fetcher: typeof fetch = async (url, init) => {
    const dest = new URL(String(url))
    expect(dest.origin).toBe(origin)
    paths.push(dest.pathname)
    if (dest.pathname === '/groups/v1/events') posts.push(JSON.parse(String(init?.body)))
    if (dest.pathname === '/v1/credentials') return Response.json({ urls: node.turnUrls, username: (time + 300) + ':' + '01'.repeat(12),
      credential: 'A'.repeat(27) + '=', expiresAt: time + 300, accessExpiresAt: time + 3600 })
    return fetch('http://127.0.0.1:' + address.port + dest.pathname, init)
  }
  const client = { fetcher, now }
  const issuer = memoryDeviceStore(), store = memoryDeviceStore()
  const devices = await Promise.all([generateSecretKey(), deviceSk].map(async key => ({
    device: getPublicKey(key), participant: owner.pubkey, key,
    credential: await createDeviceCredential({ identity: owner, devicePubkey: getPublicKey(key), roomId: room, now, expiresAt: time + 3600 }),
  })))
  const source = { authority: getPublicKey(authoritySk), authoritySk, secret, deviceSk: devices[0]!.key, credential: devices[0]!.credential,
    participant: owner.pubkey, devices, epoch: 1, destruct: false, startsAt: start, removed: [], link: 'https://app.example/#original' }
  const prepared = await prepareExistingBrowserNodeRoom(issuer, { v: 1, origin, serviceKey, owner: owner.pubkey }, owner, source, client)
  const node = prepared.state.node, original = prepared.grants.find(e => grant(e).device === device.pubkey)!
  acceptExistingBrowserNodeRoom(store, node, { ...source, deviceSk, credential: devices[1]!.credential }, original, now(), activated)
  const accessStore = nodeAccessStore(store, owner.pubkey, room), journal = nodeKeeperStore(store, owner.pubkey, room)
  const read = async () => {
    const access = await openNodeDeviceAccess(node, device, original, accessStore, client)
    try { expect((await access.refresh()).state).toBe('active') } finally { access.close() }
  }
  await read()
  const advance = async (days: number) => { time = start + days * day; ledger.collect(); await supervisor.tick() }
  await advance(20)
  const first = await openNodeKeeperAdmissions({ ...client, node, authoritySk, roomSecret: secret, keeperParticipant: owner.pubkey,
    epochHint: () => 1, store: nodeKeeperStore(issuer, owner.pubkey, room) })
  try { await first.renew() } finally { first.close() }
  await read()
  const prior = ledger.active().find(g => g.device === device.pubkey)!
  expect(prior.expiration).toBe(start + 50 * day)
  paths.length = 0; posts.length = 0
  vi.stubGlobal('RTCPeerConnection', class {})
  const state = () => loadNodeRoom(store, owner.pubkey, room, now())!
  const options = { ...client, owner, ask: async () => false, settled: vi.fn(), blocked: () => false,
    withdrawn: vi.fn(), unavailable: vi.fn() }
  return { store, owner, node, device, authoritySk, journal, accessStore, state, advance, prior, ledger, options, paths, posts,
    original, pass: devices[1]!.credential,
    open: () => openBrowserNodeRoom(store, state(), options) }
}

it.each([true, false])('recovers only the opening owner device, including on a direct link (move activated %s)', async activated => {
  const f = await movedRoom(activated)
  await f.advance(51)
  expect(f.ledger.active()).toHaveLength(0)
  expect(nodeGrantHeld(f.store, f.state(), f.options.now())).toBe(false)
  const runtime = await f.open()
  try {
    expect(runtime.allowed()).toBe(true)
    expect(f.paths.slice(0, 3)).toEqual(['/node/v1/access', '/groups/v1/events', '/node/v1/access'])
    expect(f.posts.map(grant)).toMatchObject([{ grantId: f.prior.grantId, device: f.device.pubkey, expiration: start + 81 * day }])
    expect(f.ledger.active()).toHaveLength(1)
    expect(f.state().source?.activated).toBe(activated)
    expect(nodeGrantHeld(f.store, f.state(), f.options.now())).toBe(true)
  } finally { runtime.close() }
  const again = await f.open()
  try { expect(again.allowed()).toBe(true); expect(f.posts).toHaveLength(1) } finally { again.close() }
})

it('renews early from the second device while its original keeper is offline', async () => {
  const f = await movedRoom()
  await f.advance(41)
  const runtime = await openBrowserNodeRoom(f.store, f.state(), { ...f.options, ownerPass: () => f.pass })
  try {
    expect(runtime.allowed()).toBe(true)
    expect(f.posts.map(grant)).toMatchObject([{ grantId: f.prior.grantId, device: f.device.pubkey, expiration: start + 71 * day }])
  } finally { runtime.close() }
  await f.advance(51)
  expect(nodeGrantHeld(f.store, f.state(), f.options.now())).toBe(true)
  expect(f.ledger.active().map(g => g.device)).toEqual([f.device.pubkey])
})

it('does not prompt for a second signature when an early renewal can wait for the room session', async () => {
  const f = await movedRoom()
  await f.advance(41)
  const owner = { pubkey: f.owner.pubkey, signEvent: vi.fn(f.owner.signEvent) }
  const runtime = await openBrowserNodeRoom(f.store, f.state(), { ...f.options, owner })
  try {
    expect(runtime.allowed()).toBe(true)
    expect(owner.signEvent).not.toHaveBeenCalled()
    expect(f.posts).toEqual([])
  } finally { runtime.close() }
})

it('keeps the closed room on its own device grant without asking a signer or waiting for the moving device', async () => {
  const f = await movedRoom()
  await f.advance(41)
  vi.stubGlobal('navigator', { locks: { request: (_: string, __: unknown, run: (lock: object) => Promise<void>) => run({}) } })
  const background = keepClosedNodeRooms({ store: f.store, now: f.options.now, fetcher: f.options.fetcher,
    participant: () => f.owner.pubkey, blocked: () => false, ownerPass: () => f.pass })
  try {
    await vi.waitFor(async () => {
      const saved = await f.accessStore.load()
      expect(saved!.grants.events.map(grant)).toMatchObject([{ grantId: f.prior.grantId, expiration: start + 71 * day }])
    }, { timeout: 5000 })
    expect(f.paths).toEqual(['/node/v1/access', '/groups/v1/events', '/node/v1/access'])
    expect(f.posts.map(grant)).toMatchObject([{ device: f.device.pubkey }])
  } finally { background.close() }
  await f.advance(51)
  expect(nodeGrantHeld(f.store, f.state(), f.options.now())).toBe(true)
})

it('remembers the confirmed grant without posting early, then renews after restart without the short-lived pass', async () => {
  const f = await movedRoom()
  const runtime = await openBrowserNodeRoom(f.store, f.state(), { ...f.options, ownerPass: () => f.pass })
  try {
    expect(f.posts).toEqual([])
    expect((await f.journal.load())!.grants).toMatchObject([{ event: { id: f.prior.event.id }, posted: true }])
  } finally { runtime.close() }
  await f.advance(51)
  const restored = await openBrowserNodeRoom(f.store, f.state(), { ...f.options, owner: undefined })
  try {
    expect(restored.allowed()).toBe(true)
    expect(f.posts.map(grant)).toMatchObject([{ grantId: f.prior.grantId, device: f.device.pubkey }])
  } finally { restored.close() }
})

it('accepts a concurrent same-id renewal only after reading it back and retires its pending post', async () => {
  const f = await movedRoom()
  await f.advance(41)
  const at = f.options.now() + 1
  const winner = buildGrant({ authoritySk: f.authoritySk, roomId: f.node.room, device: f.device.pubkey, server: 'node.example',
    scopes: f.prior.scopes, grantId: f.prior.grantId, createdAt: at, expiration: at + 30 * day })
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/groups/v1/events')) {
      f.ledger.apply(winner)
      await f.advance(41 + 1 / day)
    }
    return f.options.fetcher(url, init)
  }
  const runtime = await openBrowserNodeRoom(f.store, f.state(), { ...f.options, fetcher, ownerPass: () => f.pass })
  try {
    expect(runtime.allowed()).toBe(true)
    expect(f.posts).toHaveLength(1)
    expect((await f.accessStore.load())!.grants.events).toMatchObject([{ id: winner.id }])
    expect((await f.journal.load())!.grants).toMatchObject([{ event: { id: winner.id }, posted: true }])
  } finally { runtime.close() }
})

it.each(['reset', 'revoked'] as const)('keeps a remembered %s terminal even after the node collects the old grant', async kind => {
  const f = await movedRoom()
  const access = await openNodeDeviceAccess(f.node, f.device, f.original, f.accessStore, f.options)
  try {
    await access.observe(kind === 'reset'
      ? buildReset({ authoritySk: f.authoritySk, roomId: f.node.room, server: 'node.example', createdAt: start + 21 * day })
      : buildRevocation(f.prior, f.authoritySk, start + 21 * day))
  } finally { access.close() }
  await f.advance(65)
  await expect(f.open()).rejects.toMatchObject({ reason: 'refused' })
  expect(f.posts).toEqual([])
  expect(nodeGrantHeld(f.store, f.state(), f.options.now())).toBe(false)
})

it('does not import an expired grant for a member, another account, or a device with only an old pass', async () => {
  const f = await movedRoom()
  await f.advance(51)
  const { store, options } = f
  await expect(openBrowserNodeRoom(store, { ...f.state(), authoritySk: undefined }, options)).rejects.toMatchObject({ reason: 'expired' })
  await expect(openBrowserNodeRoom(store, f.state(), { ...options, owner: localIdentity(generateSecretKey()) })).rejects.toMatchObject({ reason: 'expired' })
  await expect(openBrowserNodeRoom(store, f.state(), { ...options, owner: undefined, ownerPass: () => f.pass })).rejects.toMatchObject({ reason: 'expired' })
  expect(f.posts).toEqual([])
  expect((await f.journal.load())!.grants).toEqual([])
})

it('requires an active answer after posting, even if the renewal was accepted', async () => {
  const f = await movedRoom()
  await f.advance(51)
  const fetcher: typeof fetch = (url, init) => f.posts.length && String(url).endsWith('/node/v1/access')
    ? Promise.resolve(Response.json({ error: 'access-required' }, { status: 403 })) : f.options.fetcher(url, init)
  await expect(openBrowserNodeRoom(f.store, f.state(), { ...f.options, fetcher })).rejects.toMatchObject({ reason: 'expired' })
  expect(f.posts).toHaveLength(1)
  expect(nodeGrantHeld(f.store, f.state(), f.options.now())).toBe(false)
  const runtime = await f.open()
  try { expect(runtime.allowed()).toBe(true); expect(f.posts).toHaveLength(1) } finally { runtime.close() }
})

it('cannot complete renewal after leaving the room while the signer was answering', async () => {
  const f = await movedRoom()
  await f.advance(51)
  const controller = new AbortController()
  const owner = { pubkey: f.owner.pubkey, signEvent: vi.fn<typeof f.owner.signEvent>(async event => {
    controller.abort()
    return f.owner.signEvent(event)
  }) }
  await expect(openBrowserNodeRoom(f.store, f.state(), { ...f.options, owner, signal: controller.signal })).rejects.toMatchObject({ reason: 'refused' })
  expect(owner.signEvent).toHaveBeenCalledOnce()
  expect(f.posts).toEqual([])
  expect((await f.journal.load())!.grants).toEqual([])
})

it.each(['removed', 'closing'] as const)('does not let an expired owner renew when the local room is %s', async reason => {
  const f = await movedRoom()
  await f.advance(51)
  const { node, authoritySk, owner } = f, { secret } = f.state(), now = f.options.now()
  if (reason === 'removed') {
    keepSharedOwner(f.store, owner.pubkey, node.room, { key: bytesToHex(authoritySk), members: [], removed: [owner.pubkey] })
  } else {
    const pair = { v: 1 as const, origin: node.origin, serviceKey: node.serviceKey, owner: owner.pubkey }
    const close = prepareNodeRoomClose({ node, authoritySk, roomSecret: secret, current: { epoch: 0, secret }, now })
    await nodeCloseStore(f.store).stage(pendingNodeRoomClose(pair, node, close, now))
  }
  await expect(f.open()).rejects.toMatchObject({ reason: 'expired' })
  expect(f.posts).toEqual([])
})
