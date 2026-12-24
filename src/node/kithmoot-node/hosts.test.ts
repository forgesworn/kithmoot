import { afterEach, expect, it } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { NodeLedger } from './ledger.js'
import { NodeSupervisor } from './supervisor.js'
import { nodeHttp } from './http.js'
import { buildGrant, buildReset } from '../../group-grants.js'
import { HOST_GRACE_SECONDS } from './hosts.js'

const cleanup: (() => Promise<unknown> | void)[] = []
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run() })

const DAY = 86400
async function fixture(options: { paired?: boolean; maxRooms?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'kithmoot-node-hosts-')); cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const nodeKey = generateSecretKey(), serviceKey = getPublicKey(nodeKey)
  // The operator is the node's paired owner.
  const owner = generateSecretKey(), operator = owner
  const clock = { now: Math.floor(Date.now() / 1000) }
  const purged: string[] = [], removed: string[] = [], lines: string[] = [], offered: string[] = []
  const knobs = { publishes: false, purges: true, removes: true }
  /** What the call service is asked to remove when a room loses call access. */
  const callToken = (room: string) => createHash('sha256').update(room).digest('base64url')
  let synced: { rooms: string[]; devices: string[] } = { rooms: [], devices: [] }
  const calls = { status: async () => ({ ready: true, leaseActive: true }),
    offer: async (room: string) => { offered.push(room); return { v: 1 as const, endpoint: 'https://node.example', token: createHash('sha256').update(room).digest('base64url'), expiresAt: clock.now + 30 * DAY } },
    register: async () => {}, remove: async (token: string) => { if (!knobs.removes) throw Error('unreachable'); removed.push(token) }, lease: async () => {} }
  const relay = { sync: async (rooms: { room: string }[], devices: { device: string }[]) => { synced = { rooms: rooms.map(r => r.room), devices: devices.map(d => d.device) } },
    publish: async () => { if (!knobs.publishes) throw Error('the node holds no authority and publishes nothing') }, purge: async (room: string) => { if (!knobs.purges) throw Error('unreachable'); purged.push(room); return 3 },
    status: async () => ({ rooms: 0, devices: 0, usedBytes: 0, leaseActive: true }) }
  const path = join(directory, 'ledger.sqlite')
  let closeServer = async (): Promise<void> => {}
  const open = async () => {
    const ledger = new NodeLedger(path, { host: 'node.example', serviceKey, salt: 'fixture', now: () => clock.now, ...(options.maxRooms === undefined ? {} : { maxRooms: options.maxRooms }) })
    const supervisor = new NodeSupervisor(ledger, calls, relay, 'node.example', nodeKey, () => clock.now)
    const server = nodeHttp(supervisor, { origin: 'https://node.example', origins: [], serviceKey, log: line => { lines.push(line) } })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address(); if (!address || typeof address === 'string') throw Error('listener')
    closeServer = async () => { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }); ledger.close(); closeServer = async () => {} }
    return { ledger, supervisor, base: `http://127.0.0.1:${address.port}` }
  }
  cleanup.push(() => closeServer())
  let live = await open()
  if (options.paired !== false) live.ledger.claimOwner(getPublicKey(owner))
  const post = async (route: string, value: unknown, key: Uint8Array) => {
    const body = JSON.stringify(value)
    const proof = finalizeEvent({ kind: 27235, created_at: clock.now, content: '', tags: [['u', 'https://node.example' + route], ['method', 'POST'],
      ['payload', createHash('sha256').update(body).digest('hex')], ['nonce', randomBytes(32).toString('base64url')]] }, key)
    const response = await fetch(live.base + route, { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: `Nostr ${Buffer.from(JSON.stringify(proof)).toString('base64')}` } })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  const send = (kind: number, tags: string[][], key = operator, keep = serviceKey) =>
    post('/node/v1/hosts/events', finalizeEvent({ kind, created_at: clock.now, content: '', tags: [['keep', keep], ...tags] }, key), key)
  const grant = (id: string, host: Uint8Array, rev: number, limits: { rooms?: number; guests?: number; expiration?: number } | 'revoked' = {}) =>
    send(27670, [['grant', id], ['p', getPublicKey(host)], ['rev', String(rev)], ...(limits === 'revoked' ? [['state', 'revoked']]
      : [['state', 'active'], ['rooms', String(limits.rooms ?? 2)], ['guests', String(limits.guests ?? 1)], ['storage', '0'], ['expiration', String(limits.expiration ?? clock.now + 30 * DAY)]])])
  const enrol = (host: Uint8Array, room: string, authority: Uint8Array, extra: Record<string, unknown> = {}) =>
    post('/node/v1/enrol', { room, authority: getPublicKey(authority), inviter: getPublicKey(authority), ...extra }, host)
  const admit = (room: string, authority: Uint8Array, device: Uint8Array, id: string, createdAt = clock.now) =>
    post('/groups/v1/events', buildGrant({ authoritySk: authority, roomId: room, device: getPublicKey(device), server: 'node.example',
      scopes: ['turn', 'relay-read', 'relay-write'], grantId: id, createdAt, expiration: createdAt + 3600 }), authority)
  /** What a room's keeper sends to close it. */
  const close = (roomId: string, authority: Uint8Array, operation: string, resetExpiration?: number) => post('/node/v1/close', { operation, room: roomId, deadline: clock.now + 5,
    reset: buildReset({ authoritySk: authority, roomId, server: 'node.example', createdAt: clock.now + 1, ...(resetExpiration === undefined ? {} : { expiration: resetExpiration }) }),
    closure: finalizeEvent({ kind: 27543, created_at: clock.now, content: '', tags: [['t', 'closed'], ['d', roomId], ['server', 'node.example'],
      ['operation', operation], ['expiration', String(clock.now + 30 * DAY)]] }, authority),
    events: [1461, 1462].map(kind => finalizeEvent({ kind, created_at: clock.now, content: 'sealed fixture', tags: [['expiration', String(clock.now + 3600)]] }, authority)) }, authority)
  return { clock, operator, owner, serviceKey, knobs, close, callToken, offered, purged, removed, lines, path, post, send, grant, enrol, admit, synced: () => synced,
    get ledger() { return live.ledger }, get supervisor() { return live.supervisor }, get base() { return live.base },
    restart: async () => { await closeServer(); live = await open() } }
}
const room = (n: number) => n.toString(16).padStart(2, '0').repeat(32)
const id = (n: number) => n.toString(16).padStart(2, '0').repeat(16)
const version = (path: string) => { const db = new DatabaseSync(path, { readOnly: true }); try { return Number(db.prepare('PRAGMA user_version').get()?.user_version) } finally { db.close() } }

it('lets a host enrol rooms and admit guests only within the operator\'s limits', async () => {
  const f = await fixture(), host = generateSecretKey(), stranger = generateSecretKey(), authority = generateSecretKey()
  // Before the owner's first host message a stranger is refused as on any node.
  expect((await f.enrol(stranger, room(1), authority)).body).toEqual({ error: 'owner-required' })
  expect((await f.post('/node/v1/hosts/mine', {}, host)).status).toBe(404)
  expect((await f.grant(id(1), host, 1)).body).toEqual({ v: 1, status: 'applied', grant: id(1), rev: 1 })
  expect((await f.post('/node/v1/hosts/mine', {}, host)).body).toMatchObject({ v: 1, state: 'active', rooms: 2, guests: 1, open: 0 })

  expect((await f.enrol(host, room(1), authority, { existing: true })).status).toBe(400)
  expect((await f.enrol(host, room(1), authority, { ends: f.clock.now + DAY, forwarderDevice: getPublicKey(generateSecretKey()) })).status).toBe(403)
  expect((await f.enrol(host, room(1), authority)).body).toEqual({ enrolled: true })
  expect((await f.enrol(host, room(1), authority)).body).toEqual({ enrolled: true })
  expect((await f.enrol(host, room(2), generateSecretKey())).status).toBe(200)
  expect(await f.enrol(host, room(3), generateSecretKey())).toEqual({ status: 429, body: { error: 'host-room-limit' } })
  // A guest holds no grant of their own, so cannot host; nor can another host take this room.
  expect(await f.enrol(stranger, room(4), generateSecretKey())).toEqual({ status: 403, body: { error: 'host-grant-required' } })
  const other = generateSecretKey()
  expect((await f.grant(id(2), other, 1)).body.status).toBe('applied')
  expect(await f.enrol(other, room(1), authority)).toEqual({ status: 409, body: { error: 'room-already-enrolled' } })

  const own = generateSecretKey(), guest = generateSecretKey(), extra = generateSecretKey()
  expect((await f.admit(room(1), authority, own, id(11))).status).toBe(200)
  expect((await f.admit(room(1), authority, guest, id(12))).status).toBe(200)
  expect(await f.admit(room(1), authority, extra, id(13))).toEqual({ status: 429, body: { error: 'host-guest-limit' } })
  f.clock.now += 300
  expect((await f.admit(room(1), authority, guest, id(12), f.clock.now)).status).toBe(200)

  const report = await f.post('/node/v1/hosts/report', {}, f.operator)
  expect(report.body.grants).toHaveLength(2)
  const mine = report.body.grants.find((g: any) => g.grant === id(1))
  expect(mine).toMatchObject({ host: getPublicKey(host), rev: 1, state: 'active', rooms: 2, guests: 1, storage: 0 })
  expect(mine.open.map((r: any) => r.guests).sort()).toEqual([0, 1])
  for (const entry of mine.open) expect(Object.keys(entry).sort()).toEqual(['guests', 'id'])
  const text = JSON.stringify(report.body)
  for (const secret of [room(1), room(2), getPublicKey(guest), getPublicKey(own), getPublicKey(authority)]) expect(text).not.toContain(secret)
  expect((await f.post('/node/v1/hosts/report', {}, host)).status).toBe(403)
  expect((await f.post('/node/v1/hosts/report', {}, generateSecretKey())).status).toBe(403)
  expect((await f.post('/node/v1/hosts/report', {}, f.owner)).status).toBe(200)
})

it('applies revisions, revocation and the one-grant rule as the format says', async () => {
  const f = await fixture(), host = generateSecretKey(), now = f.clock.now
  expect(version(f.path)).toBe(2)
  expect((await f.grant(id(1), host, 2)).body).toMatchObject({ status: 'applied', rev: 2 })
  expect(version(f.path)).toBe(4)
  expect((await f.grant(id(1), host, 2)).body).toMatchObject({ status: 'applied', rev: 2 })
  expect((await f.grant(id(1), host, 2, { rooms: 3 })).body).toEqual({ v: 1, status: 'refused', grant: id(1), rev: 2, reason: 'stale' })
  expect((await f.grant(id(1), host, 1)).body).toMatchObject({ status: 'refused', rev: 2, reason: 'stale' })
  expect((await f.grant(id(2), host, 1)).body).toMatchObject({ status: 'refused', reason: 'conflict' })
  expect((await f.grant(id(1), generateSecretKey(), 3)).body).toMatchObject({ status: 'refused', reason: 'conflict' })
  expect((await f.grant(id(3), generateSecretKey(), 1, { expiration: now - 1 })).body.reason).toBe('expired')
  expect((await f.grant(id(3), generateSecretKey(), 1, { expiration: now + 400 * DAY })).body.reason).toBe('expiry_too_long')
  expect((await f.grant(id(3), generateSecretKey(), 1, { rooms: 21 })).body.reason).toBe('malformed')
  expect((await f.grant(id(3), f.owner, 1)).body.reason).toBe('not_allowed')
  expect((await f.send(27670, [['grant', id(3)], ['p', getPublicKey(host)], ['rev', '1'], ['state', 'active'], ['rooms', '02'], ['guests', '1'], ['storage', '0'], ['expiration', String(now + DAY)]])).body.reason).toBe('malformed')
  expect((await f.send(27670, [['grant', id(3)], ['p', getPublicKey(generateSecretKey())], ['rev', '1'], ['state', 'revoked'], ['rooms', '2']])).body.reason).toBe('malformed')
  expect((await f.send(27670, [['grant', id(3)], ['p', getPublicKey(generateSecretKey())], ['rev', '1'], ['state', 'revoked']], f.operator, getPublicKey(generateSecretKey()))).body.reason).toBe('not_allowed')
  // Only a key listed on the box may send these, whoever else signs correctly.
  expect((await f.send(27670, [['grant', id(3)], ['p', getPublicKey(host)], ['rev', '9'], ['state', 'revoked']], generateSecretKey())).status).toBe(403)
  expect((await f.send(27670, [['grant', id(3)], ['p', getPublicKey(host)], ['rev', '9'], ['state', 'revoked']], host)).status).toBe(403)

  // A revocation is final, even for a grant this node never saw.
  const unseen = generateSecretKey()
  expect((await f.grant(id(4), unseen, 5, 'revoked')).body).toMatchObject({ status: 'applied', rev: 5 })
  expect((await f.grant(id(4), unseen, 6)).body).toMatchObject({ status: 'refused', rev: 5, reason: 'revoked' })
  expect((await f.grant(id(4), unseen, 6, 'revoked')).body).toMatchObject({ status: 'applied', rev: 5 })
  expect((await f.grant(id(5), unseen, 1)).body.status).toBe('applied')

  for (let n = 0; n < 14; n++) expect((await f.grant(id(20 + n), generateSecretKey(), 1)).body.status).toBe('applied')
  expect((await f.grant(id(40), generateSecretKey(), 1)).body.reason).toBe('too_many')
})

it('closes a host\'s rooms at once on revocation, and one room on request, and keeps both across a restart', async () => {
  const f = await fixture(), host = generateSecretKey(), a = generateSecretKey(), b = generateSecretKey(), device = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), a); await f.enrol(host, room(2), b)
  expect((await f.admit(room(1), a, device, id(11))).status).toBe(200)
  await f.restart()
  const before = (await f.post('/node/v1/hosts/report', {}, f.operator)).body
  expect(before.grants[0]).toMatchObject({ grant: id(1), state: 'active' }); expect(before.grants[0].open).toHaveLength(2)
  expect(f.ledger.rooms()).toHaveLength(2); expect(f.ledger.devices()).toHaveLength(1)

  expect((await f.send(27675, [['grant', id(1)], ['room', id(99)]])).body).toEqual({ v: 1, status: 'refused', grant: id(1), room: id(99), reason: 'unknown_room' })
  const labels = before.grants[0].open.map((r: any) => r.id)
  const closed = await f.send(27675, [['grant', id(1)], ['room', labels[0]]])
  expect(closed.body).toEqual({ v: 1, status: 'applied', grant: id(1), room: labels[0] })
  expect(f.purged).toHaveLength(1); expect(f.ledger.rooms()).toHaveLength(1)
  expect((await f.send(27675, [['grant', id(1)], ['room', labels[0]]])).body.status).toBe('applied')
  expect(f.purged).toHaveLength(1)
  expect((await f.send(27675, [['grant', id(2)], ['room', labels[0]]])).body.reason).toBe('unknown_room')
  // The freed place can be used again; the closed room itself can never return.
  const gone = f.purged[0]!
  expect((await f.enrol(host, gone, gone === room(1) ? a : b)).body).toEqual({ error: 'room-closed' })
  expect((await f.enrol(host, room(3), generateSecretKey())).status).toBe(200)

  expect((await f.grant(id(1), host, 2, 'revoked')).body).toEqual({ v: 1, status: 'applied', grant: id(1), rev: 2 })
  expect(f.ledger.rooms()).toHaveLength(0); expect(f.ledger.devices()).toHaveLength(0)
  for (const closed of [room(1), room(2), room(3)]) expect(f.removed).toContain(f.callToken(closed))
  expect(f.purged.sort()).toEqual([room(1), room(2), room(3)])
  expect(f.synced()).toEqual({ rooms: [], devices: [] })
  // Members are told by the node, without a closure statement that would authorise deletion.
  const told = await f.post('/node/v1/access', { room: room(1), grant: id(11) }, device)
  expect(told.body).toMatchObject({ state: 'closed', proof: null, by: 'keep' })
  expect(await f.enrol(host, room(5), generateSecretKey())).toEqual({ status: 403, body: { error: 'host-grant-revoked' } })
  expect((await f.grant(id(1), host, 3)).body.reason).toBe('revoked')
  const after = (await f.post('/node/v1/hosts/report', {}, f.operator)).body.grants[0]
  expect(after).toEqual({ grant: id(1), host: getPublicKey(host), rev: 2, state: 'revoked', open: [] })
  expect((await f.grant(id(2), host, 1)).body.status).toBe('applied')
  expect((await f.enrol(host, room(5), generateSecretKey())).status).toBe(200)
  await f.restart()
  expect(f.ledger.rooms().map(r => r.room)).toEqual([room(5)])
  expect((await f.grant(id(1), host, 9)).body.reason).toBe('revoked')
})

it('allows nothing new after expiry and closes the rooms seven days later', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), start = f.clock.now
  await f.grant(id(1), host, 1, { expiration: start + DAY, guests: 5 })
  await f.enrol(host, room(1), authority)
  expect((await f.admit(room(1), authority, generateSecretKey(), id(11))).status).toBe(200)
  f.clock.now = start + DAY + 10
  expect(await f.enrol(host, room(2), generateSecretKey())).toEqual({ status: 403, body: { error: 'host-grant-expired' } })
  expect(await f.admit(room(1), authority, generateSecretKey(), id(12))).toEqual({ status: 403, body: { error: 'host-grant-expired' } })
  expect((await f.post('/node/v1/hosts/mine', {}, host)).body.state).toBe('grace')
  await f.supervisor.tick()
  expect(f.ledger.rooms()).toHaveLength(1)
  // A later expiry before the seven days are up carries on.
  expect((await f.grant(id(1), host, 2, { expiration: start + 3 * DAY, guests: 5 })).body.status).toBe('applied')
  expect((await f.enrol(host, room(2), generateSecretKey())).status).toBe(200)
  f.clock.now = start + 3 * DAY + HOST_GRACE_SECONDS - 5
  await f.supervisor.tick()
  expect(f.ledger.rooms()).toHaveLength(2)
  f.clock.now += 10
  await f.supervisor.tick()
  expect(f.ledger.rooms()).toHaveLength(0); expect(f.purged.sort()).toEqual([room(1), room(2)])
  expect((await f.post('/node/v1/hosts/report', {}, f.operator)).body.grants[0]).toMatchObject({ state: 'ended', open: [] })
  expect((await f.post('/node/v1/hosts/mine', {}, host)).status).toBe(404)
})

it('refuses a blocked key everywhere, and lets it back when cleared', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), device = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority)
  await f.admit(room(1), authority, device, id(11))
  const block = (key: Uint8Array, rev: number, state: string) => f.send(27671, [['p', getPublicKey(key)], ['rev', String(rev)], ['state', state]])
  expect((await block(f.operator, 1, 'blocked')).body.reason).toBe('not_allowed')
  expect((await block(device, 1, 'blocked')).body).toEqual({ v: 1, status: 'applied', p: getPublicKey(device), rev: 1 })
  expect(f.ledger.devices()).toHaveLength(0); expect(f.synced().devices).toEqual([])
  expect(await f.post('/node/v1/access', { room: room(1), grant: id(11) }, device)).toEqual({ status: 403, body: { error: 'key-blocked' } })
  expect((await f.post('/node/v1/hosts/report', {}, f.operator)).body.blocks).toEqual([{ p: getPublicKey(device), rev: 1 }])
  expect((await block(device, 1, 'clear')).body).toMatchObject({ status: 'refused', rev: 1, reason: 'stale' })
  expect((await block(host, 1, 'blocked')).body.status).toBe('applied')
  expect(await f.enrol(host, room(2), generateSecretKey())).toEqual({ status: 403, body: { error: 'key-blocked' } })
  expect((await block(device, 2, 'clear')).body.status).toBe('applied')
  expect(f.ledger.devices()).toHaveLength(1)
  expect((await f.post('/node/v1/access', { room: room(1), grant: id(11) }, device)).body.state).toBe('active')
})

it('stays off, and changes nothing for an older build, until the owner sends a host message', async () => {
  const f = await fixture(), host = generateSecretKey()
  expect((await f.post('/node/v1/hosts/report', {}, host)).status).toBe(404)
  expect((await f.send(27670, [['grant', id(1)], ['p', getPublicKey(host)], ['rev', '1'], ['state', 'revoked']], host)).status).toBe(404)
  expect(await f.enrol(host, room(1), generateSecretKey())).toEqual({ status: 403, body: { error: 'owner-required' } })
  expect((await f.enrol(f.owner, room(1), generateSecretKey())).status).toBe(200)
  await f.restart()
  expect(version(f.path)).toBe(2)
})

it('takes host messages from the node\'s paired owner alone, and is on from the first one', async () => {
  const f = await fixture(), host = generateSecretKey(), stranger = generateSecretKey(), authority = generateSecretKey()
  // Unused, the node still hides hosting from everyone but its owner.
  expect((await f.post('/node/v1/hosts/mine', {}, host)).status).toBe(404)
  expect((await f.post('/node/v1/hosts/report', {}, stranger)).status).toBe(404)
  expect((await f.post('/node/v1/hosts/report', {}, f.owner)).body).toEqual({ v: 1, keep: f.serviceKey, grants: [], blocks: [] })
  expect(version(f.path)).toBe(2)
  expect((await f.send(27670, [['grant', id(1)], ['p', getPublicKey(host)], ['rev', '1'], ['state', 'active'], ['rooms', '1'], ['guests', '1'], ['storage', '0'],
    ['expiration', String(f.clock.now + 30 * DAY)]], f.owner)).body).toEqual({ v: 1, status: 'applied', grant: id(1), rev: 1 })
  expect(f.ledger.hosts.enabled).toBe(true)
  expect((await f.post('/node/v1/hosts/mine', {}, host)).body).toMatchObject({ state: 'active', rooms: 1, open: 0 })
  expect((await f.enrol(host, room(1), authority)).status).toBe(200)
  expect((await f.post('/node/v1/hosts/report', {}, f.owner)).body.grants[0].open).toHaveLength(1)
  // The owner is the operator: nobody else is, and the owner can be neither granted nor blocked.
  expect((await f.post('/node/v1/hosts/report', {}, stranger)).body).toEqual({ error: 'operator-required' })
  expect((await f.send(27670, [['grant', id(2)], ['p', getPublicKey(f.owner)], ['rev', '1'], ['state', 'active'], ['rooms', '1'], ['guests', '1'], ['storage', '0'],
    ['expiration', String(f.clock.now + DAY)]], f.owner)).body.reason).toBe('not_allowed')
  expect((await f.send(27671, [['p', getPublicKey(f.owner)], ['rev', '1'], ['state', 'blocked']], f.owner)).body.reason).toBe('not_allowed')
  await f.restart()
  expect(version(f.path)).toBe(4); expect(f.ledger.hosts.enabled).toBe(true)
})

it('settles who may enrol before parsing what they sent, and records each refusal without a key', async () => {
  const f = await fixture(), host = generateSecretKey(), stranger = generateSecretKey()
  await f.grant(id(1), host, 1, { rooms: 1 })
  expect(await f.post('/node/v1/enrol', {}, stranger)).toEqual({ status: 403, body: { error: 'host-grant-required' } })
  expect(await f.post('/node/v1/enrol', {}, host)).toEqual({ status: 400, body: { error: 'invalid-room' } })
  expect((await f.enrol(host, room(1), generateSecretKey())).status).toBe(200)
  // The room limit is weighed with the room, so that a repeat of a room already held is not refused.
  expect(await f.post('/node/v1/enrol', {}, host)).toEqual({ status: 400, body: { error: 'invalid-room' } })
  expect(await f.enrol(host, room(2), generateSecretKey())).toEqual({ status: 429, body: { error: 'host-room-limit' } })
  expect((await f.post('/node/v1/hosts/report', {}, stranger)).status).toBe(403)
  expect((await f.grant(id(1), host, 1, { rooms: 2 })).body.reason).toBe('stale')
  expect(f.lines).toEqual(['host request refused path=/node/v1/enrol reason=host-grant-required', 'host request refused path=/node/v1/enrol reason=host-room-limit',
    'host request refused path=/node/v1/hosts/report reason=operator-required', 'host message refused reason=stale'])
  expect(f.lines.join(' ')).not.toMatch(/[0-9a-f]{16}/)
})

const operationIds = (path: string) => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare('SELECT id FROM operations ORDER BY id').all().map(row => String(row.id)) } finally { db.close() } }

it('answers an operation to the owner alone, and keeps no record of a close it began on a hosted room', async () => {
  const f = await fixture(), host = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), generateSecretKey())
  const label = (await f.post('/node/v1/hosts/report', {}, f.owner)).body.grants[0].open[0].id
  expect((await f.send(27675, [['grant', id(1)], ['room', label]])).body.status).toBe('applied')
  expect(f.ledger.rooms()).toHaveLength(0)
  // Nobody was given the id, so there is nothing to keep or to ask about.
  expect(operationIds(f.path)).toEqual([])
  expect(await f.post('/node/v1/operation', { operation: id(77) }, host)).toEqual({ status: 403, body: { error: 'owner-required' } })
  expect(await f.post('/node/v1/operation', {}, host)).toEqual({ status: 403, body: { error: 'owner-required' } })
  expect(await f.post('/node/v1/operation', { operation: id(77) }, f.owner)).toEqual({ status: 404, body: { error: 'operation-not-found' } })
})

it('writes no line for a request nobody signed or a blocked key sent, and one a minute for the rest', async () => {
  const f = await fixture(), host = generateSecretKey()
  const unsigned = (route: string) => fetch(f.base + route, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
  expect((await unsigned('/node/v1/hosts/report')).status).toBe(401)
  expect((await unsigned('/node/v1/hosts/mine')).status).toBe(401)
  expect((await unsigned('/node/v1/enrol')).status).toBe(401)
  expect(f.lines).toEqual([])
  await f.grant(id(1), host, 1)
  expect((await unsigned('/node/v1/hosts/events')).status).toBe(401)
  expect(f.lines).toEqual([])
  expect((await f.post('/node/v1/hosts/report', {}, host)).status).toBe(403)
  expect(f.lines).toEqual(['host request refused path=/node/v1/hosts/report reason=operator-required'])
  // A proof whose signature does not hold is nobody's.
  const body = '{}', proof = finalizeEvent({ kind: 27235, created_at: f.clock.now, content: '', tags: [['u', 'https://node.example/node/v1/hosts/report'], ['method', 'POST'],
    ['payload', createHash('sha256').update(body).digest('hex')], ['nonce', randomBytes(32).toString('base64url')]] }, host)
  const forged = { ...proof, sig: proof.sig.replace(/^../, proof.sig.startsWith('00') ? '11' : '00') }
  expect((await fetch(f.base + '/node/v1/hosts/report', { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: `Nostr ${Buffer.from(JSON.stringify(forged)).toString('base64')}` } })).status).toBe(401)
  // The same refusal again, from any key, adds nothing until the minute turns.
  expect((await f.post('/node/v1/hosts/report', {}, generateSecretKey())).status).toBe(403)
  expect(f.lines).toHaveLength(1)
  f.clock.now += 60
  expect((await f.post('/node/v1/hosts/report', {}, generateSecretKey())).status).toBe(403)
  expect(f.lines).toHaveLength(2)
  // A blocked key is refused before anything else, and writes nothing.
  await f.send(27671, [['p', getPublicKey(host)], ['rev', '1'], ['state', 'blocked']])
  f.clock.now += 60
  expect(await f.post('/node/v1/hosts/mine', {}, host)).toEqual({ status: 403, body: { error: 'key-blocked' } })
  expect(f.lines).toHaveLength(2)
})

it('lets a host at their room limit repeat an enrolment whose answer was lost', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey()
  await f.grant(id(1), host, 1, { rooms: 1 })
  expect((await f.enrol(host, room(1), authority)).status).toBe(200)
  expect(await f.enrol(host, room(1), authority)).toEqual({ status: 200, body: { enrolled: true } })
  expect(await f.enrol(host, room(2), generateSecretKey())).toEqual({ status: 429, body: { error: 'host-room-limit' } })
  expect(f.ledger.rooms()).toHaveLength(1)
})

it('refuses a closed hosted room for as long as it remembers it, and goes on saying who closed it', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), device = generateSecretKey()
  await f.grant(id(1), host, 1, { expiration: f.clock.now + 300 * DAY })
  await f.enrol(host, room(1), authority)
  expect((await f.admit(room(1), authority, device, id(11))).status).toBe(200)
  const label = (await f.post('/node/v1/hosts/report', {}, f.owner)).body.grants[0].open[0].id
  await f.send(27675, [['grant', id(1)], ['room', label]])
  const told = { state: 'closed', proof: null, by: 'keep' }
  expect((await f.post('/node/v1/access', { room: room(1), grant: id(11) }, device)).body).toMatchObject(told)
  f.clock.now += 45 * DAY; f.ledger.collect()
  expect((await f.post('/node/v1/access', { room: room(1), grant: id(11) }, device)).body).toMatchObject(told)
  f.clock.now += 60 * DAY; f.ledger.collect()
  // The node's general marker for a closed room has gone by now; the host's record of it has not.
  expect(await f.enrol(host, room(1), authority)).toEqual({ status: 409, body: { error: 'room-closed' } })
  expect((await f.enrol(host, room(2), generateSecretKey())).status).toBe(200)
})

it('takes a host message only when the owner signed both it and the request, whole and in time', async () => {
  const f = await fixture(), host = generateSecretKey(), other = generateSecretKey()
  const tags = (rev: number) => [['keep', f.serviceKey], ['grant', id(1)], ['p', getPublicKey(host)], ['rev', String(rev)], ['state', 'active'], ['rooms', '1'], ['guests', '1'], ['storage', '0'],
    ['expiration', String(f.clock.now + DAY)]]
  // The owner's request carrying a message somebody else signed.
  const foreign = finalizeEvent({ kind: 27670, created_at: f.clock.now, content: '', tags: tags(1) }, other)
  expect((await f.post('/node/v1/hosts/events', foreign, f.owner)).status).not.toBe(200)
  // A message changed after signing.
  const signed = finalizeEvent({ kind: 27670, created_at: f.clock.now, content: '', tags: tags(1) }, f.owner)
  const tampered = { ...signed, tags: signed.tags.map(tag => tag[0] === 'rooms' ? ['rooms', '20'] : tag) }
  expect((await f.post('/node/v1/hosts/events', tampered, f.owner)).status).not.toBe(200)
  // A message dated further ahead than the node allows.
  const early = finalizeEvent({ kind: 27670, created_at: f.clock.now + 301, content: '', tags: tags(1) }, f.owner)
  expect((await f.post('/node/v1/hosts/events', early, f.owner)).status).not.toBe(200)
  expect(f.ledger.hosts.enabled).toBe(false)
  expect((await f.post('/node/v1/hosts/events', signed, f.owner)).body.status).toBe('applied')
})

it('keeps the order of revisions, and takes no message meant for another node', async () => {
  const f = await fixture(), host = generateSecretKey(), key = getPublicKey(generateSecretKey()), elsewhere = getPublicKey(generateSecretKey())
  await f.grant(id(1), host, 3)
  expect((await f.grant(id(1), host, 3, 'revoked')).body).toMatchObject({ status: 'refused', reason: 'stale', rev: 3 })
  expect((await f.grant(id(1), host, 2, 'revoked')).body).toMatchObject({ status: 'refused', reason: 'stale', rev: 3 })
  expect((await f.post('/node/v1/hosts/mine', {}, host)).body.state).toBe('active')
  const blocked = [['p', key], ['rev', '1'], ['state', 'blocked']]
  expect((await f.send(27671, blocked)).body.status).toBe('applied')
  expect((await f.send(27671, [['p', key], ['rev', '2'], ['state', 'clear']])).body.status).toBe('applied')
  expect((await f.send(27671, blocked)).body).toMatchObject({ status: 'refused', reason: 'stale' })
  expect(f.ledger.hosts.blocked(key)).toBe(false)
  expect((await f.send(27671, [['p', key], ['rev', '3'], ['state', 'blocked']], f.owner, elsewhere)).body).toMatchObject({ status: 'refused', reason: 'not_allowed' })
  expect(f.ledger.hosts.blocked(key)).toBe(false)
  await f.enrol(host, room(1), generateSecretKey())
  const label = (await f.post('/node/v1/hosts/report', {}, f.owner)).body.grants[0].open[0].id
  expect((await f.send(27675, [['grant', id(1)], ['room', label]], f.owner, elsewhere)).body).toMatchObject({ status: 'refused', reason: 'not_allowed' })
  expect(f.ledger.rooms()).toHaveLength(1)
})

it('has no operator and no host until it is paired', async () => {
  const f = await fixture({ paired: false }), anyone = generateSecretKey(), host = generateSecretKey()
  const message = finalizeEvent({ kind: 27670, created_at: f.clock.now, content: '', tags: [['keep', f.serviceKey], ['grant', id(1)], ['p', getPublicKey(host)], ['rev', '1'], ['state', 'active'],
    ['rooms', '1'], ['guests', '1'], ['storage', '0'], ['expiration', String(f.clock.now + DAY)]] }, anyone)
  expect((await f.post('/node/v1/hosts/events', message, anyone)).status).toBe(404)
  expect((await f.post('/node/v1/hosts/report', {}, anyone)).status).toBe(404)
  expect((await f.post('/node/v1/hosts/mine', {}, host)).status).toBe(404)
  expect(await f.enrol(host, room(1), generateSecretKey())).toEqual({ status: 403, body: { error: 'owner-required' } })
  expect(f.ledger.hosts.enabled).toBe(false); expect(version(f.path)).toBe(2); expect(f.lines).toEqual([])
})

it('always leaves the owner a quarter of the node\'s rooms', async () => {
  const f = await fixture(), a = generateSecretKey(), b = generateSecretKey()
  await f.grant(id(1), a, 1, { rooms: 20 }); await f.grant(id(2), b, 1, { rooms: 20 })
  for (let n = 1; n <= 24; n++) expect((await f.enrol(n <= 20 ? a : b, room(n), generateSecretKey())).status).toBe(200)
  expect(await f.enrol(b, room(25), generateSecretKey())).toEqual({ status: 429, body: { error: 'host-node-full' } })
  for (let n = 31; n <= 38; n++) expect((await f.enrol(f.owner, room(n), generateSecretKey())).status).toBe(200)
  expect(await f.enrol(f.owner, room(39), generateSecretKey())).toEqual({ status: 429, body: { error: 'too-many-rooms' } })
}, 60000)

it('always leaves the owner a quarter of the node\'s devices', async () => {
  const f = await fixture(), host = generateSecretKey(), one = generateSecretKey(), two = generateSecretKey(), own = generateSecretKey()
  await f.grant(id(1), host, 1, { rooms: 2, guests: 200 })
  await f.enrol(host, room(1), one); await f.enrol(host, room(2), two); await f.enrol(f.owner, room(3), own)
  const grantId = (n: number) => n.toString(16).padStart(32, '0')
  // Straight to the ledger: the rule is its own, and four hundred signed requests are slow.
  const admit = (roomId: string, authority: Uint8Array, n: number) => f.ledger.apply(buildGrant({ authoritySk: authority, roomId, device: getPublicKey(generateSecretKey()), server: 'node.example',
    scopes: ['turn', 'relay-read', 'relay-write'], grantId: grantId(n), createdAt: f.clock.now, expiration: f.clock.now + 3600 }))
  for (let n = 1; n <= 384; n++) admit(n % 2 ? room(1) : room(2), n % 2 ? one : two, n)
  expect(() => admit(room(1), one, 999)).toThrow('host-node-full')
  for (let n = 1; n <= 128; n++) admit(room(3), own, 1000 + n)
  expect(() => admit(room(3), own, 2000)).toThrow('device-limit')
}, 120000)

it('bounds a hosted room\'s admit-and-revoke churn, and never counts a renewal', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey()
  const start = f.clock.now
  await f.grant(id(1), host, 1, { rooms: 1, guests: 1, expiration: start + DAY })
  await f.enrol(host, room(1), authority)
  const grantId = (n: number) => n.toString(16).padStart(32, '0')
  const event = (device: Uint8Array, n: number, createdAt: number, expiration: number, status?: 'revoked') => f.post('/groups/v1/events', buildGrant({ authoritySk: authority, roomId: room(1),
    device: getPublicKey(device), server: 'node.example', scopes: ['turn', 'relay-read', 'relay-write'], grantId: grantId(n), createdAt, expiration, ...(status ? { status } : {}) }), authority)
  // A full room: the host's device and one guest. Renewing both, more than once, adds no record.
  const mine = generateSecretKey()
  let guest = { key: generateSecretKey(), n: 2, expiration: start + 3600 }
  expect((await event(mine, 1, start, start + 3 * DAY)).status).toBe(200); expect((await event(guest.key, 2, start, start + 3600)).status).toBe(200)
  for (let round = 1; round <= 3; round++) {
    f.clock.now = start + round * 300
    expect((await event(mine, 1, f.clock.now, start + 3 * DAY + round)).status).toBe(200)
    expect((await event(guest.key, 2, f.clock.now, start + 3600 + round)).status).toBe(200)
  }
  // Sooner than five minutes after the last, a renewal is refused: each one costs the shared call budget a write.
  f.clock.now += 299
  expect(await event(mine, 1, f.clock.now, start + 3 * DAY + 9)).toEqual({ status: 429, body: { error: 'host-renewal-limit' } })
  guest.expiration = start + 3603
  // Even a room this small may hold sixteen records: the guest is revoked and replaced until they are used up.
  let at = f.clock.now
  for (let n = 3; n <= 16; n++) {
    f.clock.now = at
    expect((await event(guest.key, guest.n, ++at, guest.expiration, 'revoked')).status).toBe(200)
    guest = { key: generateSecretKey(), n, expiration: start + 3600 }
    expect((await event(guest.key, n, ++at, guest.expiration)).status).toBe(200)
  }
  expect((await event(guest.key, guest.n, ++at, guest.expiration, 'revoked')).status).toBe(200)
  expect(await event(generateSecretKey(), 17, ++at, start + 3600)).toEqual({ status: 429, body: { error: 'host-guest-limit' } })
  // Past the grant's expiry nobody new is admitted, and a device already in still renews.
  f.clock.now = start + DAY + 10
  expect(await event(generateSecretKey(), 17, f.clock.now, f.clock.now + 3600)).toEqual({ status: 403, body: { error: 'host-grant-expired' } })
  expect((await event(mine, 1, f.clock.now, start + 4 * DAY)).status).toBe(200)
  // The limit clears as the revoked records run out.
  expect((await f.grant(id(1), host, 2, { rooms: 1, guests: 1, expiration: f.clock.now + DAY })).body.status).toBe('applied')
  f.ledger.collect()
  expect((await event(generateSecretKey(), 17, f.clock.now + 1, f.clock.now + 3600)).status).toBe(200)
}, 60000)

const write = (path: string, run: (db: DatabaseSync) => void) => { const db = new DatabaseSync(path); try { run(db) } finally { db.close() } }

it('closes a host\'s rooms on revocation even when the node\'s table of operations is full', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), own = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority)
  await f.enrol(f.owner, room(2), own, { ends: f.clock.now + 100 })
  write(f.path, db => { const add = db.prepare("INSERT INTO operations(id,room,binding,phase,payload,result) VALUES(?,'','x','done','{}',?)")
    db.exec('BEGIN'); for (let n = 0; n < 4096; n++) add.run('a' + n.toString(16).padStart(31, '0'), JSON.stringify({ completedAt: f.clock.now })); db.exec('COMMIT') })
  // A keeper's own close is refused as it always was.
  expect(() => f.ledger.beginOperation(id(50), room(1), { type: 'test' })).toThrow('operation-limit')
  expect((await f.grant(id(1), host, 2, 'revoked')).body.status).toBe('applied')
  expect(f.ledger.rooms().map(r => r.room)).toEqual([room(2)]); expect(f.purged).toEqual([room(1)]); expect(f.removed).toEqual([f.callToken(room(1))])
  // The tick still closes a room that has reached its end, and still collects.
  f.clock.now += 200
  await f.supervisor.tick()
  expect(f.ledger.rooms()).toHaveLength(0)
  f.clock.now += 31 * DAY
  await f.supervisor.tick()
  expect(operationIds(f.path)).toHaveLength(0)
}, 60000)

it('leaves the owner a quarter of the operations a keeper may ask for', async () => {
  const f = await fixture(), host = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), generateSecretKey()); await f.enrol(f.owner, room(2), generateSecretKey())
  write(f.path, db => { const add = db.prepare("INSERT INTO operations(id,room,binding,phase,payload,result) VALUES(?,'','x','done','{}',?)"), mark = db.prepare('INSERT INTO host_operations(id,own) VALUES(?,0)')
    db.exec('BEGIN'); for (let n = 0; n < 3072; n++) { const op = 'a' + n.toString(16).padStart(31, '0'); add.run(op, JSON.stringify({ completedAt: f.clock.now })); mark.run(op) } db.exec('COMMIT') })
  expect(() => f.ledger.beginOperation(id(50), room(1), { type: 'test' })).toThrow('host-node-full')
  expect(f.ledger.beginOperation(id(51), room(2), { type: 'test' }).phase).toBe('publishing')
  expect(f.ledger.beginOperation(id(52), room(1), { type: 'host-closed' }, true).phase).toBe('publishing')
})

it('takes no new record for a room whose grant is revoked, while the room waits to be closed', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), device = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority)
  expect((await f.admit(room(1), authority, device, id(11))).status).toBe(200)
  // Straight to the store, so that the room is still there with its grant revoked.
  f.ledger.hosts.apply(getPublicKey(f.owner), finalizeEvent({ kind: 27670, created_at: f.clock.now, content: '',
    tags: [['keep', f.serviceKey], ['grant', id(1)], ['p', getPublicKey(host)], ['rev', '2'], ['state', 'revoked']] }, f.owner))
  expect(f.ledger.rooms()).toHaveLength(1)
  const record = (n: number, status?: 'revoked') => buildGrant({ authoritySk: authority, roomId: room(1), device: getPublicKey(generateSecretKey()), server: 'node.example',
    scopes: ['turn', 'relay-read', 'relay-write'], grantId: id(n), createdAt: f.clock.now, expiration: f.clock.now + 3600, ...(status ? { status } : {}) })
  expect(() => f.ledger.apply(record(12, 'revoked'))).toThrow('host-grant-revoked')
  expect(() => f.ledger.apply(record(13))).toThrow('host-grant-revoked')
  // The device already in can still be removed.
  f.ledger.apply(buildGrant({ authoritySk: authority, roomId: room(1), device: getPublicKey(device), server: 'node.example',
    scopes: ['turn', 'relay-read', 'relay-write'], grantId: id(11), createdAt: f.clock.now + 1, expiration: f.clock.now + 3600, status: 'revoked' }))
})

it('always leaves the owner a quarter of the node\'s grant records', async () => {
  const f = await fixture(), host = generateSecretKey(), authorities = [1, 2, 3, 4].map(() => generateSecretKey()), own = generateSecretKey()
  await f.grant(id(1), host, 1, { rooms: 4, guests: 200 })
  for (let n = 0; n < 4; n++) await f.enrol(host, room(n + 1), authorities[n]!)
  await f.enrol(f.owner, room(9), own)
  const record = (roomId: string, authority: Uint8Array, n: number) => f.ledger.apply(buildGrant({ authoritySk: authority, roomId, device: getPublicKey(generateSecretKey()), server: 'node.example',
    scopes: ['turn', 'relay-read', 'relay-write'], grantId: n.toString(16).padStart(32, '0'), createdAt: f.clock.now, expiration: f.clock.now + 3600, status: 'revoked' }))
  for (let n = 0; n < 3072; n++) record(room(n % 4 + 1), authorities[n % 4]!, n + 1)
  expect(() => record(room(1), authorities[0]!, 5000)).toThrow('host-node-full')
  expect(record(room(9), own, 5001).changed).toBe(true)
}, 120000)

it('gives hosts three quarters of a smaller room limit, rounded down', async () => {
  const f = await fixture({ maxRooms: 1 }), host = generateSecretKey()
  expect((await f.grant(id(1), host, 1)).body.status).toBe('applied')
  expect(await f.enrol(host, room(1), generateSecretKey())).toEqual({ status: 429, body: { error: 'host-node-full' } })
  expect((await f.enrol(f.owner, room(2), generateSecretKey())).status).toBe(200)
})

// A revoke always wins: after it a host's rooms lose access, whatever state they are in.
it('closes a hosted room on revocation while its keeper\'s own close is still waiting', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority)
  expect((await f.close(room(1), authority, id(60))).body.phase).toBe('publishing')
  expect(f.ledger.rooms()).toHaveLength(1); expect(f.purged).toEqual([])
  expect((await f.grant(id(1), host, 2, 'revoked')).body.status).toBe('applied')
  expect(f.ledger.rooms()).toHaveLength(0); expect(f.purged).toEqual([room(1)]); expect(f.removed).toEqual([f.callToken(room(1))])
  // The keeper's operation is finished, not lost.
  expect(f.supervisor.operation(id(60)).phase).toBe('done')
  // The same with the keeper's close further on, waiting out its drain.
  await f.grant(id(2), host, 1); f.knobs.publishes = true
  await f.enrol(host, room(2), authority)
  expect((await f.close(room(2), authority, id(61))).body.phase).toBe('draining')
  expect((await f.grant(id(2), host, 2, 'revoked')).body.status).toBe('applied')
  expect(f.ledger.rooms()).toHaveLength(0); expect(f.purged).toEqual([room(1), room(2)]); expect(f.removed).toContain(f.callToken(room(2)))
})

it('takes a revoked host\'s room out of use at once when the call service cannot be reached, and finishes when it can', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), own = generateSecretKey(), device = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority); await f.enrol(f.owner, room(2), own)
  expect((await f.admit(room(1), authority, device, id(11))).status).toBe(200)
  expect(f.synced().rooms).toEqual([room(1), room(2)])
  f.knobs.removes = false
  expect((await f.grant(id(1), host, 2, 'revoked')).body.status).toBe('applied')
  // The relay has dropped the room and its device; only the call service's answer is outstanding.
  expect(f.purged).toEqual([room(1)]); expect(f.synced()).toEqual({ rooms: [room(2)], devices: [] })
  expect(f.removed).toEqual([]); expect(f.ledger.rooms()).toHaveLength(2)
  expect((await f.post('/node/v1/access', { room: room(1), grant: id(11) }, device)).body.offer).toBeUndefined()
  f.knobs.removes = true
  await f.supervisor.tick()
  expect(f.removed).toEqual([f.callToken(room(1))]); expect(f.ledger.rooms().map(r => r.room)).toEqual([room(2)])
})

it('keeps a revoked host\'s room out of use across a restart that came before its close began', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), own = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority); await f.enrol(f.owner, room(2), own)
  expect((await f.admit(room(1), authority, generateSecretKey(), id(11))).status).toBe(200)
  // The revoke is stored and the node stops before it has begun any close.
  f.ledger.hosts.apply(getPublicKey(f.owner), finalizeEvent({ kind: 27670, created_at: f.clock.now, content: '',
    tags: [['keep', f.serviceKey], ['grant', id(1)], ['p', getPublicKey(host)], ['rev', '2'], ['state', 'revoked']] }, f.owner))
  await f.restart()
  // Whatever makes the node register its rooms again before its next tick leaves the revoked room out.
  expect((await f.admit(room(2), own, generateSecretKey(), id(21))).status).toBe(200)
  expect(f.synced().rooms).toEqual([room(2)]); expect(f.synced().devices).toHaveLength(1)
  await f.supervisor.tick()
  expect(f.ledger.rooms().map(r => r.room)).toEqual([room(2)]); expect(f.purged).toEqual([room(1)]); expect(f.removed).toEqual([f.callToken(room(1))])
})

it('refuses at the door a keeper\'s close that could never finish, and still closes the room', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), own = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority); await f.enrol(f.owner, room(2), own)
  expect(await f.close(room(1), authority, id(60), f.clock.now + 1001)).toEqual({ status: 400, body: { error: 'invalid-close-reset' } })
  // One accepted in good order, whose reset no longer applies when its wait is over, does not hold the close either.
  f.knobs.publishes = true
  await f.enrol(host, room(3), authority, { ends: f.clock.now + 700 })
  f.clock.now += 696
  expect((await f.close(room(3), authority, id(61))).body.phase).toBe('draining')
  f.clock.now += 10
  await f.supervisor.tick()
  expect(f.ledger.rooms().map(r => r.room).sort()).toEqual([room(1), room(2)])
})

// A hosted room that cannot be torn down does not stop the node for the others.
it('stays ready for the owner\'s rooms while a hosted room cannot be torn down', async () => {
  const f = await fixture(), host = generateSecretKey(), own = generateSecretKey(), device = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), generateSecretKey()); await f.enrol(f.owner, room(2), own)
  expect((await f.admit(room(2), own, device, id(21))).status).toBe(200)
  f.knobs.purges = false
  expect((await f.grant(id(1), host, 2, 'revoked')).body.status).toBe('applied')
  await f.supervisor.tick()
  expect((await f.post('/node/v1/access', { room: room(2), grant: id(21) }, device)).body.state).toBe('active')
  // The hosted room is already out of use, and is erased once its relay answers.
  expect(f.synced().rooms).toEqual([room(2)])
  f.knobs.purges = true
  await f.supervisor.tick()
  expect(f.ledger.rooms().map(r => r.room)).toEqual([room(2)]); expect(f.purged).toEqual([room(1)]); expect(f.removed).toEqual([f.callToken(room(1))])
})

it('bounds how many rooms a grant opens in a day, however soon they end', async () => {
  const f = await fixture(), host = generateSecretKey()
  await f.grant(id(1), host, 1, { rooms: 1 })
  // One place, opened and ended eight times in a day; the ninth must wait.
  for (let n = 1; n <= 8; n++) {
    expect((await f.enrol(host, room(n), generateSecretKey(), { ends: f.clock.now + 2 })).status).toBe(200)
    f.clock.now += 3
    await f.supervisor.tick()
    expect(f.ledger.rooms()).toHaveLength(0)
  }
  expect(operationIds(f.path)).toEqual([]) // nothing is kept of a close the node began
  expect(await f.enrol(host, room(9), generateSecretKey())).toEqual({ status: 429, body: { error: 'host-room-limit' } })
  f.clock.now += DAY
  expect((await f.enrol(host, room(9), generateSecretKey())).status).toBe(200)
}, 60000)

it('never tells the owner a host\'s room is theirs, and never bars the owner from a room the node closed', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey()
  await f.grant(id(1), host, 1)
  // A host enrols a room whose id and authority they happen to know.
  expect((await f.enrol(host, room(1), authority)).status).toBe(200)
  expect(await f.enrol(f.owner, room(1), authority)).toEqual({ status: 409, body: { error: 'room-hosted' } })
  expect((await f.grant(id(1), host, 2, 'revoked')).body.status).toBe('applied')
  expect((await f.enrol(f.owner, room(1), authority)).status).toBe(200)
  expect(f.ledger.hosts.hostOf(room(1))).toBeUndefined()
  // Nor does a closure the host signs themselves: they name their own key as the authority of a room id they mean to take.
  await f.grant(id(2), host, 1); f.knobs.publishes = true
  const pretended = generateSecretKey(), real = generateSecretKey()
  await f.enrol(host, room(2), pretended)
  await f.close(room(2), pretended, id(62)); f.clock.now += 10; await f.supervisor.tick()
  expect(f.ledger.rooms().map(r => r.room)).toEqual([room(1)])
  expect(await f.enrol(host, room(2), pretended)).toEqual({ status: 409, body: { error: 'room-closed' } })
  expect((await f.enrol(f.owner, room(2), real)).status).toBe(200)
  // The owner's own closed rooms stay closed, as ever.
  f.knobs.publishes = true
  await f.close(room(2), real, id(63)); f.clock.now += 10; await f.supervisor.tick()
  expect(await f.enrol(f.owner, room(2), real)).toEqual({ status: 409, body: { error: 'room-closed' } })
})

it('answers a stranger on a node that has never hosted exactly as before', async () => {
  const f = await fixture(), stranger = generateSecretKey()
  const raw = async (body: string) => {
    const proof = finalizeEvent({ kind: 27235, created_at: f.clock.now, content: '', tags: [['u', 'https://node.example/node/v1/enrol'], ['method', 'POST'],
      ['payload', createHash('sha256').update(body).digest('hex')], ['nonce', randomBytes(32).toString('base64url')]] }, stranger)
    return (await fetch(f.base + '/node/v1/enrol', { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: `Nostr ${Buffer.from(JSON.stringify(proof)).toString('base64')}` } })).status
  }
  expect(await raw('{not json')).toBe(400)
  expect(await raw('{}')).toBe(403)
  expect(f.lines).toEqual([])
})

it('counts a hosted room\'s renewals by the node\'s own clock, whatever date they carry', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), own = generateSecretKey(), device = generateSecretKey(), mine = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority); await f.enrol(f.owner, room(2), own)
  const start = f.clock.now, back = start - 80 * DAY
  const event = (roomId: string, key: Uint8Array, who: Uint8Array, n: number, createdAt: number, expiration: number) => buildGrant({ authoritySk: key, roomId, device: getPublicKey(who),
    server: 'node.example', scopes: ['turn', 'relay-read', 'relay-write'], grantId: id(n), createdAt, expiration })
  const send = (value: unknown, key: Uint8Array) => f.post('/groups/v1/events', value, key)
  // A grant may honestly carry an old date. Later dates on its renewals buy nothing: the node counts from when it took the last one.
  const first = event(room(1), authority, device, 11, back, start + 3600)
  expect((await send(first, authority)).status).toBe(200)
  const second = event(room(1), authority, device, 11, back + 300, start + 3601)
  expect(await send(second, authority)).toEqual({ status: 429, body: { error: 'host-renewal-limit' } })
  expect(await send(event(room(1), authority, device, 11, back + 600, start + 3602), authority)).toEqual({ status: 429, body: { error: 'host-renewal-limit' } })
  // What the node already holds is answered again without cost.
  expect((await send(first, authority)).status).toBe(200)
  // The refused renewal passes unchanged once the five minutes are up.
  f.clock.now += 300
  expect((await send(second, authority)).status).toBe(200)
  // The owner's own rooms are not limited.
  expect((await send(event(room(2), own, mine, 21, f.clock.now, f.clock.now + 3600), own)).status).toBe(200)
  expect((await send(event(room(2), own, mine, 21, f.clock.now + 1, f.clock.now + 3601), own)).status).toBe(200)
})

it('keeps the owner\'s own closed room closed, long after a host once held its id', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey()
  await f.grant(id(1), host, 1)
  await f.enrol(host, room(1), authority)
  await f.grant(id(1), host, 2, 'revoked')
  // The node's general marker for the closed room runs out; the host's record of the id is kept longer.
  f.clock.now += 91 * DAY; f.ledger.collect()
  expect((await f.enrol(f.owner, room(1), authority)).status).toBe(200)
  f.knobs.publishes = true
  await f.close(room(1), authority, id(60)); f.clock.now += 10; await f.supervisor.tick()
  expect(f.ledger.rooms()).toHaveLength(0)
  expect(await f.enrol(f.owner, room(1), authority)).toEqual({ status: 409, body: { error: 'room-closed' } })
})

it('registers the owner\'s rooms with the call service before any hosted room', async () => {
  const f = await fixture(), host = generateSecretKey(), authority = generateSecretKey(), own = generateSecretKey()
  await f.grant(id(1), host, 1)
  // Straight to the ledger, so that one pass meets both rooms unregistered. The hosted one sorts first by id.
  f.ledger.enrol({ room: room(1), authority: getPublicKey(authority), inviter: getPublicKey(authority) }, undefined, getPublicKey(host))
  f.ledger.enrol({ room: room(3), authority: getPublicKey(own), inviter: getPublicKey(own) })
  await f.supervisor.tick()
  expect(f.offered).toEqual([room(3), room(1)])
})
