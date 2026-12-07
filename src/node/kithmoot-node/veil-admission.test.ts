import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { createAnonymousAdmissionGate, type AdmissionChallenge } from 'nostr-veil/profiles'
import { expect, it } from 'vitest'
import { buildGrant, buildRevocation, parseGroupEvent } from '../../group-grants.js'
import { type CallBackend, type RelayBackend } from './backends.js'
import { nodeHttp } from './http.js'
import { NodeLedger, type DeviceAccess } from './ledger.js'
import { NodeSupervisor } from './supervisor.js'

it('requires a Veil proof and a keeper grant for the same room device, then persists withdrawal', async () => {
  const path = mkdtempSync(join(process.cwd(), '.veil-admission-'))
  const origin = 'https://node.example', host = new URL(origin).hostname
  const nodeKey = generateSecretKey(), owner = generateSecretKey(), authority = generateSecretKey()
  const device = generateSecretKey(), outsider = generateSecretKey(), member = generateSecretKey()
  const room = '17'.repeat(32), otherRoom = '18'.repeat(32)
  const ordinaryRoom = '19'.repeat(32)
  const startsAt = Math.floor(Date.now() / 1000), endsAt = startsAt + 300
  let now = startsAt
  const members = [member, generateSecretKey()].map(getPublicKey)
  const gate = createAnonymousAdmissionGate({ audience: `wok-room:${room}`, members, startsAt, endsAt })
  const options = { host, salt: 'synthetic', serviceKey: getPublicKey(nodeKey), now: () => now }
  const openLedger = () => new NodeLedger(join(path, 'ledger.sqlite'), options)
  let ledger = openLedger(), projected: DeviceAccess[] = []
  const calls: CallBackend = {
    status: async () => ({ ready: true, leaseActive: true }),
    offer: async () => ({ v: 1, endpoint: origin, token: 'A'.repeat(43), expiresAt: endsAt + 86400 }),
    register: async () => {}, lease: async () => {}, remove: async () => {},
  }
  const relay: RelayBackend = {
    sync: async (_rooms, devices) => { projected = devices },
    publish: async () => {}, purge: async () => 0,
    status: async () => ({ rooms: 2, devices: projected.length, usedBytes: 0, leaseActive: true }),
  }
  let server: ReturnType<typeof nodeHttp> | undefined
  let supervisor: NodeSupervisor | undefined
  let base: string
  const start = async () => {
    supervisor = new NodeSupervisor(ledger, calls, relay, host, nodeKey, options.now)
    server = nodeHttp(supervisor, { origin, origins: [], serviceKey: options.serviceKey })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing test listener')
    base = `http://127.0.0.1:${address.port}`
    await supervisor.tick()
  }
  const stop = async () => {
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()))
    server = undefined
    await supervisor?.stop()
  }
  const post = (route: string, data: unknown, key: Uint8Array) => {
    const body = JSON.stringify(data)
    const proof = finalizeEvent({ kind: 27235, created_at: now, content: '', tags: [
      ['u', origin + route], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')],
      ['nonce', randomBytes(32).toString('base64url')],
    ] }, key)
    return fetch(base + route, { method: 'POST', body, headers: {
      'content-type': 'application/json', authorization: `Nostr ${Buffer.from(JSON.stringify(proof)).toString('base64')}`,
    } })
  }
  const enrol = (roomId: string) => ({ room: roomId, authority: getPublicKey(authority), inviter: getPublicKey(authority),
    ends: endsAt, veil: { startsAt, members } })
  const grantId = '27'.repeat(16)
  const grant = (holder = device, expiration = endsAt, id = grantId) => buildGrant({ authoritySk: authority,
    roomId: room, device: getPublicKey(holder), server: host, scopes: ['relay-read', 'relay-write'],
    grantId: id, createdAt: now, expiration })
  const publish = (event = grant()) => post('/groups/v1/events', event, authority)
  const access = (key = device) => post('/node/v1/access', { room, grant: grantId }, key)
  const prove = async (key: Uint8Array) => {
    const issued = await post('/node/v1/veil/challenge', { room }, key)
    expect(issued.status).toBe(200)
    return gate.createRequest(await issued.json() as AdmissionChallenge, Buffer.from(key).toString('hex'), Buffer.from(member).toString('hex'), now)
  }
  try {
    ledger.claimOwner(getPublicKey(owner))
    await start()
    expect((await post('/node/v1/enrol', enrol(room), outsider)).status).toBe(403)
    expect((await post('/node/v1/enrol', enrol(room), owner)).status).toBe(200)
    const { veil, ...withoutGate } = enrol(room)
    expect((await post('/node/v1/enrol', { ...withoutGate, veil: { ...veil, members: members.slice().reverse() } }, owner)).status).toBe(200)
    expect((await post('/node/v1/enrol', withoutGate, owner)).status).toBe(409)
    expect((await post('/node/v1/enrol', enrol(otherRoom), owner)).status).toBe(200)
    expect((await post('/node/v1/enrol', { ...withoutGate, room: ordinaryRoom }, owner)).status).toBe(200)
    const ungated = await post('/node/v1/veil/challenge', { room: ordinaryRoom, resume: true }, device)
    expect(ungated.status).toBe(404)
    expect(await ungated.json()).toEqual({ error: 'veil-not-enabled' })
    expect((await post('/node/v1/veil/challenge', { room, resume: 'true' }, device)).status).toBe(400)
    expect((await publish()).status).toBe(403)

    const request = await prove(device)
    const admit = (roomId = room, actor = device) => post('/node/v1/veil/admit', { room: roomId, request }, actor)
    expect((await admit(room, outsider)).status).toBe(403)
    expect((await admit(otherRoom)).status).toBe(403)
    for (const result of [await admit(), await admit()]) {
      expect(result.status).toBe(200)
      expect(await result.json()).toEqual({ sessionPubkey: getPublicKey(device), expiresAt: endsAt })
    }
    const resume = (signer = device) => post('/node/v1/veil/challenge', { room, resume: true }, signer)
    expect(await (await resume()).json()).toEqual({ sessionPubkey: getPublicKey(device), expiresAt: endsAt })
    expect(await (await resume(outsider)).json()).toMatchObject({ applicantPubkey: getPublicKey(outsider), audience: `wok-room:${room}` })
    expect(projected).toEqual([])
    expect((await access()).status).toBe(403)
    expect((await post('/node/v1/veil/admit', { room, request: await prove(outsider) }, outsider)).status).toBe(409)
    now = request.challenge.expiresAt
    expect((await admit()).status).toBe(403)
    expect(await (await resume()).json()).toEqual({ sessionPubkey: getPublicKey(device), expiresAt: endsAt })
    const freshRequest = await prove(device)
    const readmission = await post('/node/v1/veil/admit', { room, request: freshRequest }, device)
    expect(readmission.status).toBe(200)
    expect(await readmission.json()).toEqual({ sessionPubkey: getPublicKey(device), expiresAt: endsAt })
    expect((await publish(grant(outsider))).status).toBe(403)
    expect((await publish(grant(device, endsAt + 1))).status).toBe(403)

    const event = grant()
    expect((await publish(event)).status).toBe(200)
    expect(await (await access()).json()).toMatchObject({ state: 'active', event })
    expect((await access(outsider)).status).toBe(403)
    expect(projected).toEqual([{ room, device: getPublicKey(device), expires: endsAt, read: true, write: true, turn: false }])

    const parsed = parseGroupEvent(event)
    if (!parsed.ok || parsed.parsed.type !== 'grant') throw Error('Invalid fixture grant')
    now++
    const revoked = buildRevocation(parsed.parsed, authority, now)
    expect((await publish(revoked)).status).toBe(200)
    expect(projected).toEqual([])
    expect(await (await access()).json()).toMatchObject({ state: 'removed', event: revoked })

    await stop()
    ledger.close()
    ledger = openLedger()
    await start()
    expect(projected).toEqual([])
    expect(await (await access()).json()).toMatchObject({ state: 'removed', event: revoked })
    expect((await publish(grant(device, endsAt, '28'.repeat(16)))).status).toBe(403)
    expect((await resume()).status).toBe(409)
    expect((await post('/node/v1/veil/admit', { room, request: freshRequest }, device)).status).toBe(409)
    expect((await post('/node/v1/veil/admit', { room, request: await prove(outsider) }, outsider)).status).toBe(409)
    now = endsAt
    expect((await post('/node/v1/veil/challenge', { room }, device)).status).toBe(403)
  } finally {
    await stop()
    ledger.close()
    rmSync(path, { recursive: true, force: true })
  }
})
