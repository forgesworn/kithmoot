import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { buildGrant, buildReset, buildRevocation, parseGroupEvent } from '../../group-grants.js'
import { createRecapProposal, recapBinding, sealRecapOffer, verifyRecapProof } from '../../veil-recap.js'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { afterEach, expect, it } from 'vitest'
import type { CallBackend, RelayBackend } from './backends.js'
import { nodeHttp } from './http.js'
import { NodeLedger } from './ledger.js'
import { NodeSupervisor } from './supervisor.js'

const origin = 'https://node.example', host = 'node.example', room = '13'.repeat(32), start = 1_900_000_000
const keeper = generateSecretKey(), authority = getPublicKey(keeper), nodeKey = generateSecretKey(), serviceKey = getPublicKey(nodeKey)
const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
const ticket = randomBytes(32).toString('hex')
let cleanup: (() => Promise<void>) | undefined
afterEach(async () => { await cleanup?.(); cleanup = undefined })

async function fixture(roster: string[] | null = members, pilot: boolean | null = true) {
  const directory = mkdtempSync(join(process.cwd(), '.recap-test-')), path = join(directory, 'ledger.sqlite')
  let now = start, ledger: NodeLedger, server: ReturnType<typeof nodeHttp>, base: string
  const launch = async (recapPilot = pilot) => {
    ledger = new NodeLedger(path, { host, serviceKey, salt: 'synthetic', ...(recapPilot === null ? {} : { recapPilot }), now: () => now })
    // These routes use no downstream call or relay services.
    const supervisor = new NodeSupervisor(ledger, {} as CallBackend, {} as RelayBackend, host, nodeKey, () => now)
    server = nodeHttp(supervisor, { origin, origins: [], serviceKey })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  }
  const stop = async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    ledger.close()
  }
  await launch()
  cleanup = async () => { await stop(); rmSync(directory, { recursive: true, force: true }) }
  ledger!.enrol({ room, authority, inviter: authority, ends: start + 600 }, roster && { startsAt: start, members: roster } || undefined)
  const post = (action: string, data: unknown, signer?: Uint8Array, cookie?: string) => {
    const route = '/node/v1/recap/' + action, body = JSON.stringify(data)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (cookie) headers.cookie = cookie
    if (signer) {
      const event = finalizeEvent({ kind: 27235, created_at: now, content: '', tags: [
        ['u', origin + route], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')],
        ['nonce', randomBytes(32).toString('base64url')],
      ] }, signer)
      headers.authorization = 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64')
    }
    return fetch(base + route, { method: 'POST', body, headers, signal: AbortSignal.timeout(10000) })
  }
  const context = { room, authority, serviceKey, members, binding: recapBinding(ticket) }
  const proposal = structuredClone(createRecapProposal(context, keeper, start)), id = proposal.id
  const open = (actor = keeper, value = proposal) => post('manage', { room, action: 'open', proposal: value }, actor)
  const manage = (action: string) => post('manage', { room, action, id }, keeper)
  const view = () => post('view', { ticket })
  const seal = (i: number) => sealRecapOffer(proposal, context, keys[i], now)
  const offer = (envelope: string) => post('offer', { ticket, id, envelope })
  return { path, post, context, proposal, id, open, manage, view, seal, offer, get ledger() { return ledger }, at: (time: number) => { now = start + time },
    info: async () => (await fetch(base + '/node/v1/info')).json(),
    options: (action: string) => fetch(base + '/node/v1/recap/' + action, { method: 'OPTIONS' }),
    restart: async (enabled = pilot) => { await stop(); await launch(enabled) } }
}

it('refuses identity on anonymous routes and requires a signed management request', async () => {
  const { post } = await fixture()
  expect((await post('manage', { room })).status).toBe(401)
  for (const route of ['view', 'offer']) {
    expect((await post(route, { ticket }, keeper)).status).toBe(400)
    expect((await post(route, { ticket }, undefined, 'session=test')).status).toBe(400)
  }
  expect((await post('view', { ticket })).status).toBe(404)
})

it('accepts just the authority and the fixed roster, and gives no public progress', async () => {
  const f = await fixture()
  expect((await f.open(keys[0])).status).toBe(403)
  const changed = createRecapProposal({ ...f.context, members: [...members.slice(1), getPublicKey(generateSecretKey())].sort() }, keeper, start)
  expect((await f.open(keeper, changed)).status).toBe(400)
  expect(await (await f.open()).json()).toEqual({ id: f.id })
  expect(await (await f.open()).json()).toEqual({ id: f.id })
  const next = createRecapProposal({ ...f.context, binding: recapBinding('23'.repeat(32)) }, keeper, start)
  expect((await f.open(keeper, next)).status).toBe(409)
  expect((await f.post('view', { ticket: '23'.repeat(32) })).status).toBe(404)
  expect((await f.offer('invalid')).status).toBe(400)
  expect((await f.offer('a'.repeat(12289))).status).toBe(413)
  expect((await f.post('offer', { ticket, id: next.id, envelope: f.seal(0).envelope })).status).toBe(404)
  expect(await (await f.view()).json()).toEqual({ proposal: f.proposal })
})

it.each([null, members.slice(1)].map(roster => ({ roster })))('requires an eight-key Veil room', async ({ roster }) => {
  const f = await fixture(roster)
  expect((await f.open()).status).toBe(403)
})

function files(path: string) {
  return Buffer.concat([readFileSync(path), readFileSync(path + '-wal')])
}

it('shows ticket holders the same proposal at zero, one and two requests, including after restart', async () => {
  const f = await fixture()
  expect((await f.open()).status).toBe(200)
  const initial = await (await f.view()).text()
  expect(JSON.parse(initial)).toEqual({ proposal: f.proposal })
  for (const index of [0, 0, 1]) {
    expect((await f.offer(f.seal(index).envelope)).status).toBe(200)
    expect(await (await f.view()).text()).toBe(initial)
  }
  await f.restart()
  expect(await (await f.view()).text()).toBe(initial)
  expect((await f.offer(f.seal(2).envelope)).status).toBe(200)
  const result = await (await f.view()).json()
  expect(result.proposal).toEqual(f.proposal)
  expect(verifyRecapProof(result.proof, result.proposal, f.context, start)).toBe(true)
})

it('freezes the first three across a race and restarts, repeats receipts and purges on stop', async () => {
  const f = await fixture()
  expect((await f.open()).status).toBe(200)
  const [first, second, third, fourth] = [0, 1, 2, 3].map(f.seal)
  const receipt = { accepted: true, keyImage: first.keyImage }
  expect(await (await f.offer(first.envelope)).json()).toEqual(receipt)
  expect(await (await f.offer(f.seal(0).envelope)).json()).toEqual(receipt)
  expect((await f.offer(second.envelope)).status).toBe(200)
  expect(await (await f.view()).json()).toEqual({ proposal: f.proposal })
  expect(files(f.path).includes(ticket)).toBe(false)
  expect(files(f.path).includes(first.keyImage)).toBe(false)
  await f.restart()
  expect(await (await f.offer(first.envelope)).json()).toEqual(receipt)
  const responses = await Promise.all([third, fourth].map(item => f.offer(item.envelope)))
  expect(responses.map(response => response.status).sort()).toEqual([200, 409])
  const view = await (await f.view()).json()
  expect(verifyRecapProof(view.proof, f.proposal, f.context, start)).toBe(true)
  await f.restart()
  expect(await (await f.view()).json()).toEqual(view)
  expect(await (await f.offer(first.envelope)).json()).toEqual(receipt)
  expect((await f.offer(f.seal(5).envelope)).status).toBe(409)
  expect(files(f.path).includes(view.proof.sig)).toBe(true)
  expect(await (await f.manage('close')).json()).toEqual({ id: f.id })
  expect(await (await f.manage('close')).json()).toEqual({ id: f.id })
  expect((await f.view()).status).toBe(404)
  expect((await f.open()).status).toBe(409)
  const bytes = files(f.path)
  for (const item of [f.id, first.envelope, view.proof.sig, f.context.binding]) expect(bytes.includes(item)).toBe(false)
})

it('honours a stop delivered before a delayed open and isolates a replacement proposal', async () => {
  const f = await fixture()
  expect((await f.manage('close')).status).toBe(200)
  await f.restart()
  expect((await f.open()).status).toBe(409)
  const replacement = createRecapProposal(f.context, keeper, start)
  expect((await f.open(keeper, replacement)).status).toBe(200)
  expect((await f.manage('close')).status).toBe(200)
  expect((await (await f.view()).json()).proposal.id).toBe(replacement.id)
})

it('bounds renewal at the signed expiry, and never revives a missed lease', async () => {
  const f = await fixture()
  expect((await f.open()).status).toBe(200)
  for (const time of [50, 100, 150, 200, 250, 299]) {
    f.at(time)
    expect((await f.manage('renew')).status).toBe(200)
  }
  f.at(300)
  expect((await f.view()).status).toBe(404)
  expect((await f.manage('renew')).status).toBe(409)
  expect(files(f.path).includes(f.id)).toBe(false)
})

it('purges expired partial offers at startup before any read and rejects replay', async () => {
  const f = await fixture()
  expect((await f.open()).status).toBe(200)
  const { envelope } = f.seal(0)
  expect((await f.offer(envelope)).status).toBe(200)
  expect(files(f.path).includes(envelope)).toBe(true)
  f.at(60)
  await f.restart()
  expect(files(f.path).includes(envelope)).toBe(false)
  expect((await f.manage('renew')).status).toBe(409)
  expect((await f.open()).status).toBe(409)
  expect((await f.offer(envelope)).status).toBe(404)
})

it('keeps erasure pending on a busy checkpoint and retries after the reader leaves', async () => {
  const f = await fixture()
  expect((await f.open()).status).toBe(200)
  const reader = new DatabaseSync(f.path, { readOnly: true })
  try {
    reader.exec('BEGIN; SELECT * FROM rooms')
    expect((await f.manage('close')).status).toBe(503)
    expect(files(f.path).includes(f.id)).toBe(true)
    expect((await f.view()).status).toBe(404)
  } finally { reader.close() }
  f.ledger.collect()
  expect(files(f.path).includes(f.id)).toBe(false)
  expect((await f.manage('close')).status).toBe(200)
})

it.each(['closing', 'reset', 'revoked'])('cancels and purges on %s', async reason => {
  const f = await fixture()
  expect((await f.open()).status).toBe(200)
  expect((await f.offer(f.seal(0).envelope)).status).toBe(200)
  f.at(1)
  if (reason === 'closing') f.ledger.beginOperation('11'.repeat(16), room, {})
  if (reason === 'reset') f.ledger.apply(buildReset({ authoritySk: keeper, roomId: room, server: host, createdAt: start + 1 }))
  if (reason === 'revoked') {
    const parsed = parseGroupEvent(buildGrant({ authoritySk: keeper, roomId: room, device: getPublicKey(generateSecretKey()),
      server: host, scopes: ['relay-read'], grantId: '21'.repeat(16), createdAt: start, expiration: start + 600 }))
    if (!parsed.ok || parsed.parsed.type !== 'grant') throw Error('fixture')
    f.ledger.apply(buildRevocation(parsed.parsed, keeper, start + 1))
  }
  expect(files(f.path).includes(f.id)).toBe(false)
  expect((await f.view()).status).toBe(404)
})

it.each([null, false])('leaves the desk and fresh database free of recap routes and records (pilot %s)', async pilot => {
  const f = await fixture(members, pilot)
  expect(await f.info()).not.toHaveProperty('recapPilot')
  for (const action of ['view', 'offer', 'manage']) {
    const denied = await f.post(action, {})
    expect(denied.status).toBe(404)
    expect(await denied.json()).toEqual({ error: 'not-found' })
    expect((await f.options(action)).status).toBe(404)
  }
  expect((await f.open()).status).toBe(404)
  const db = new DatabaseSync(f.path, { readOnly: true })
  try {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'recap_*'").all()).toEqual([])
  } finally { db.close() }
})

it('retires a partial request on opt-out and prevents its return after re-enabling', async () => {
  const f = await fixture()
  expect(await f.info()).toHaveProperty('recapPilot', true)
  expect((await f.open()).status).toBe(200)
  const { envelope } = f.seal(0)
  expect((await f.offer(envelope)).status).toBe(200)
  expect(files(f.path).includes(envelope)).toBe(true)
  await f.restart(false)
  expect((await f.manage('renew')).status).toBe(404)
  expect((await f.offer(envelope)).status).toBe(404)
  expect((await f.view()).status).toBe(404)
  for (const item of [f.id, f.context.binding, envelope]) expect(files(f.path).includes(item)).toBe(false)
  await f.restart(true)
  expect((await f.open()).status).toBe(409)
  expect((await f.view()).status).toBe(404)
  expect((await f.open(keeper, createRecapProposal(f.context, keeper, start))).status).toBe(200)
})

it('retries an interrupted journal cleanup even when the pilot stays disabled', async () => {
  const f = await fixture()
  expect((await f.open()).status).toBe(200)
  const { envelope } = f.seal(0)
  expect((await f.offer(envelope)).status).toBe(200)
  const reader = new DatabaseSync(f.path, { readOnly: true })
  try {
    reader.exec('BEGIN; SELECT * FROM recap_offers')
    await f.restart(false)
    expect(f.ledger.meta('recap-checkpoint')).toBe('pending')
    expect((await f.view()).status).toBe(404)
    expect(files(f.path).includes(envelope)).toBe(true)
  } finally { reader.close() }
  f.ledger.collectRecaps()
  expect(f.ledger.meta('recap-checkpoint')).toBeUndefined()
  expect(files(f.path).includes(envelope)).toBe(false)
  expect((await f.open()).status).toBe(404)
})

it.each(['normal', 'delayed'])('purges an expired stop digest from the database and WAL after a %s open', async mode => {
  const f = await fixture()
  const digest = createHash('sha256').update(room + f.id).digest('hex')
  if (mode === 'normal') expect((await f.open()).status).toBe(200)
  expect((await f.manage('close')).status).toBe(200)
  f.at(299)
  f.ledger.collectRecaps()
  expect(files(f.path).includes(digest)).toBe(true)
  expect((await f.open()).status).toBe(409)
  f.at(300)
  f.ledger.collectRecaps()
  expect(files(f.path).includes(digest)).toBe(false)
  expect((await f.open()).status).toBe(400)
})

it('retries an expired stop digest checkpoint across a disabled restart with a busy reader', async () => {
  const f = await fixture()
  const digest = createHash('sha256').update(room + f.id).digest('hex')
  expect((await f.open()).status).toBe(200)
  expect((await f.manage('close')).status).toBe(200)
  await f.restart(false)
  const reader = new DatabaseSync(f.path, { readOnly: true })
  try {
    reader.exec('BEGIN')
    expect(reader.prepare('SELECT count(*) AS n FROM recap_stopped').get()?.n).toBe(1)
    f.at(300)
    f.ledger.collectRecaps()
    expect(f.ledger.meta('recap-checkpoint')).toBe('pending')
    await f.restart(false)
    expect(f.ledger.meta('recap-checkpoint')).toBe('pending')
    expect(reader.prepare('SELECT count(*) AS n FROM recap_stopped').get()?.n).toBe(1)
  } finally { reader.close() }
  f.ledger.collectRecaps()
  expect(f.ledger.meta('recap-checkpoint')).toBeUndefined()
  expect(files(f.path).includes(digest)).toBe(false)
})
