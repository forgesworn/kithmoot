import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getPublicKey } from 'nostr-tools/pure'
import type { RoomSession, ParticipantView, SpryRosterEntry } from '../../src/session.js'
import type { RoomDescriptor } from '../../src/types.js'
import { spryDevicePublicKey } from '../../src/spry-key.js'
import { opaqueScope, spryUnpair, SpryRequestError, type SpryOffer, type SpryPairing } from '../../src/spry.js'
import { findSpryWithdrawal, isSpryPairingRevoked, loadSpryPairing, markSpryPairingRevoked, saveSpryPairing, readSpryWithdrawalStore, SpryWithdrawalsUnreadable, loadSpryShare, loadSpryWithdrawals, putSpryWithdrawal, saveSpryShare, SPRY_WITHDRAWAL_EXPIRED_LIMIT, SPRY_WITHDRAWAL_LIFETIME_MS,
  SPRY_WITHDRAWAL_LIMIT, SPRY_WITHDRAWALS_KEY, SpryWithdrawalsFull, type SpryWithdrawal } from './spry-pairing.js'
import { closedRoomWithdrawal, finishSpryUnpair, runSpryUnpair, unpairSpryHere, SPRY_TEXT, spryRemedy, SpryWithdrawals, type SpryWithdrawalNode, type SpryWithdrawalsOptions } from './spry-withdrawals.js'
import { SpryRoom, type SpryRoomOptions } from './spry-room.js'

// Sockets stay stubbed between tests too: a `spry:` request queued behind the
// relay's spacing can fire after its test ends, and must not open a real one.
beforeEach(() => quietSockets())
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); quietSockets() })

const ENDPOINT = 'https://relay.example'
const ROOM = 'ab'.repeat(32), ME = 'cd'.repeat(32)
const PAIR: SpryPairing = { v: 1, endpoint: ENDPOINT, id: 'c'.repeat(43), secretKey: '03'.repeat(32) }
const TOKEN = 't'.repeat(43), FRESH = 'n'.repeat(43), OTHER = 'o'.repeat(43)
const deviceSk = new Uint8Array(32).fill(200)
const OWN = spryDevicePublicKey(deviceSk)
const key = (n: number) => getPublicKey(new Uint8Array(32).fill(n))
const L1 = 'Approval required.', L2 = 'Spry is no longer paired. Pair it again.', L3 = 'Spry is already helping too many calls.'
const seconds = () => Math.floor(Date.now() / 1000)
const offerOf = (token: string, endpoint = ENDPOINT): SpryOffer => ({ v: 1, endpoint, token, expiresAt: seconds() + 86400 })
const id = { participant: ME, room: ROOM, pairing: PAIR.id }

function recordOf(patch: Partial<SpryWithdrawal> = {}): SpryWithdrawal {
  const now = Date.now()
  return { v: 1, participant: ME, room: ROOM, endpoint: ENDPOINT, pairing: PAIR.id, secret: PAIR.secretKey, offer: offerOf(TOKEN), reason: 'stop', share: false,
    state: 'pending', keys: [], revision: 0, createdAt: now, attempts: 0, nextAt: now, ...patch }
}

function memory() {
  const values = new Map<string, string>()
  const hooks: { set?: (key: string) => void } = {}
  const store = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => { values.set(k, v); hooks.set?.(k) },
    removeItem: (k: string) => { values.delete(k) },
  }
  return { values, store, hooks }
}

type Answer = () => Response | Promise<Response>
const json = (status: number, body: object): Answer => () => Response.json(body, { status })
const html = (status: number, body: string): Answer => () => new Response(body, { status, headers: { 'content-type': 'text/html' } })
const never = <T>(): Promise<T> => new Promise<T>(() => {})

/** One fake HTTPS node, reached by the room and by the worker through fetchers of their own. */
function httpNode() {
  const state = { token: TOKEN, posts: [] as { by: string; path: string; body: Record<string, unknown> }[], answers: {} as Record<string, Answer[]> }
  const fetcherFor = (by: string): typeof fetch => async (url, options) => {
    const path = new URL(String(url)).pathname
    const body = JSON.parse(String(options!.body))
    state.posts.push({ by, path, body })
    const forced = state.answers[path]?.shift()
    if (forced) return forced()
    const expiresAt = seconds() + 300
    if (path === '/v1/grants') return Response.json({ v: 1, endpoint: ENDPOINT, token: state.token, expiresAt: expiresAt + 86400 })
    if (path === '/v1/grants/devices') return Response.json({ v: 1, sealed: true, enforced: true, devices: 1 })
    if (path === '/v1/grants/vouch') return Response.json({ v: 1, added: (body.add as string[]).length })
    if (path === '/v1/grants/remove') { state.token = FRESH; return Response.json({ removed: true }) }
    return Response.json({ urls: ['turn:relay.example:3478?transport=udp'], username: `${expiresAt}:${'b'.repeat(24)}`,
      credential: 'a'.repeat(27) + '=', expiresAt, accessExpiresAt: expiresAt + 86400 })
  }
  const paths = (by: string) => state.posts.filter(post => post.by === by).map(post => post.path)
  return { state, fetcherFor, paths }
}

function room(rows: SpryRosterEntry[] = [], descriptor?: RoomDescriptor) {
  let change: (views: ParticipantView[]) => void = () => {}
  let listener: (d: RoomDescriptor) => void = () => {}
  const published: RoomDescriptor[] = []
  const session = {
    roomId: ROOM, participant: ME, device: getPublicKey(deviceSk), call: undefined, descriptor: descriptor ?? {}, removed: new Set<string>(),
    spryRoster: () => rows,
    onDescriptor: (cb: typeof listener) => { listener = cb; if (descriptor?.spry) cb(descriptor); return () => {} },
    onChange: (cb: typeof change) => { change = cb; return () => {} },
    publishDescriptor: async (d: RoomDescriptor) => { published.push(d) },
  }
  return { session: session as unknown as RoomSession, rows, published,
    change: () => change(rows.map(row => ({ participant: row.participant, devices: [row.device], tracks: [] })) as ParticipantView[]),
    descriptor: (d: RoomDescriptor) => listener(d) }
}
const me: SpryRosterEntry = { device: 'my-device', participant: ME, spryKey: OWN, agent: false }

function worker(store: ReturnType<typeof memory>['store'], options: Partial<SpryWithdrawalsOptions> = {}): SpryWithdrawals {
  return new SpryWithdrawals({ store, fetch: async () => { throw new TypeError('no network') }, nostr: () => true, current: () => true, ...options })
}
/** A node that fails every call at once: a record stays pending. */
const failing: SpryWithdrawalNode = {
  grant: async () => { throw new SpryRequestError(503) }, remove: async () => { throw new SpryRequestError(503) }, devices: async () => { throw new SpryRequestError(503) },
}
function broker(r: ReturnType<typeof room>, fetcher: typeof fetch, withdrawals: SpryWithdrawals, options: SpryRoomOptions = {}, saved?: SpryOffer, pair: SpryPairing | undefined = PAIR) {
  return new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk, saved, () => {}, { withdrawals, ...options })
}

it('record precedes choice', async () => {
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { node: failing })
  const log: string[] = []
  let sharingAtWrite: boolean | undefined
  const b = broker(room([me]), node.fetcherFor('room'), w, { saveShare: on => log.push(`choice ${on}, kept ${!!findSpryWithdrawal(mem.store, id)}`) })
  try {
    await b.prepare()
    mem.hooks.set = k => { if (k === SPRY_WITHDRAWALS_KEY && !log.length) { log.push('record'); sharingAtWrite = b.sharing } }
    expect(await b.setShare(false)).toBe('pending')
    expect(log.slice(0, 2)).toEqual(['record', 'choice false, kept true'])
    expect(sharingAtWrite, 'the write comes before the choice save and before the grant moves').toBe(true)
    expect(findSpryWithdrawal(mem.store, id)?.offer?.token).toBe(TOKEN)
  } finally { b.close() }
})

it('reopen seeds before collectors', async () => {
  vi.useFakeTimers()
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { node: failing })
  w.add(recordOf())
  const r = room([me, { device: 'veteran', participant: 'v'.repeat(64), spryKey: key(7), agent: false }], { spry: offerOf(TOKEN) } as RoomDescriptor)
  const b = broker(r, node.fetcherFor('room'), w, {}, offerOf(TOKEN), PAIR)
  try {
    await b.prepare()
    r.rows.push({ device: 'n1', participant: 'n'.repeat(64), spryKey: key(5), agent: false })
    r.change(); await vi.advanceTimersByTimeAsync(6000)
    await b.publish()
    expect(r.published.some(d => d.spry?.token === TOKEN), 'the old descriptor is not republished').toBe(false)
    expect(node.paths('room')).not.toContain('/v1/grants/vouch')
    expect(node.paths('room')).not.toContain('/v1/grants')
  } finally { b.close() }
})

it('pending keeps redeeming', async () => {
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { node: failing })
  w.add(recordOf())
  const apply = vi.fn()
  const b = new SpryRoom(room([me]).session, PAIR, apply, node.fetcherFor('room'), deviceSk, undefined, () => {}, { withdrawals: w })
  try {
    await b.prepare()
    await b.refresh()
    expect(node.state.posts.filter(post => post.by === 'room' && post.path === '/v1/credentials').map(post => post.body.grant)).toContain(TOKEN)
    expect(node.paths('room')).not.toContain('/v1/grants')
    expect(apply).toHaveBeenCalled()
    expect(findSpryWithdrawal(mem.store, id)!.offer!.expiresAt, 'the renewal is kept in the record, for a reopen').toBeGreaterThan(offerOf(TOKEN).expiresAt)
  } finally { b.close() }
})

it('prepare settles pending only', async () => {
  const mem = memory(), node = httpNode()
  const order: string[] = []
  const pending = worker(mem.store, { fetch: async (url, options) => { order.push('worker ' + new URL(String(url)).pathname); return node.fetcherFor('worker')(url, options) } })
  const roomFetch: typeof fetch = async (url, options) => { order.push('room ' + new URL(String(url)).pathname); return node.fetcherFor('room')(url, options) }
  const b = new SpryRoom(room([me]).session, PAIR, vi.fn(), roomFetch, deviceSk, undefined, () => {}, { withdrawals: pending })
  try {
    await b.refresh()
    // A request made elsewhere, long into its backoff.
    pending.add(recordOf({ nextAt: Date.now() + 3_600_000, attempts: 7 }))
    await b.refresh()
    order.length = 0
    await b.prepare()
    expect(order[0], 'removal first, whatever the backoff').toBe('worker /v1/grants/remove')
    expect(findSpryWithdrawal(mem.store, id)).toBeUndefined()
  } finally { b.close() }

  const held = memory(), removals: string[] = []
  const w = worker(held.store, { node: { ...failing, remove: () => { removals.push('remove'); return never() } } })
  w.add(recordOf({ state: 'withheld' }))
  const c = new SpryRoom(room([me]).session, PAIR, vi.fn(), httpNode().fetcherFor('room'), deviceSk, undefined, () => {}, { withdrawals: w })
  try {
    await c.prepare()
    expect(removals, 'withheld: no wait, no request').toEqual([])
  } finally { c.close() }
})

it('null offer gates own endpoint', async () => {
  const mem = memory(), node = httpNode()
  node.state.answers['/v1/grants/remove'] = Array.from({ length: 8 }, () => json(503, { error: 'busy' }))
  const w = worker(mem.store, { fetch: node.fetcherFor('worker') })
  w.add(recordOf({ offer: null }))
  const r = room([me], { spry: { ...offerOf(OTHER), relayed: true } } as RoomDescriptor)
  const b = broker(r, node.fetcherFor('room'), w)
  try {
    await b.prepare()
    await b.publish()
    expect(r.published.some(d => d.spry?.endpoint === ENDPOINT), 'nothing from the own endpoint').toBe(false)
    expect(node.paths('room')).not.toContain('/v1/grants')
    const asked = node.state.posts.find(post => post.by === 'worker' && post.path === '/v1/grants')!
    expect(asked.body.scope, 'the room\'s own scope').toBe(opaqueScope(PAIR, ROOM))
    expect(findSpryWithdrawal(mem.store, id)?.offer?.token, 'the answer is written before the removal').toBe(TOKEN)
  } finally { b.close() }

  // An own-endpoint offer saved without this pairing's id, in a room that shares.
  const s = room([me])
  const c = broker(s, node.fetcherFor('room'), w, { share: true }, offerOf(OTHER))
  try {
    await c.prepare()
    await c.publish()
    expect(s.published.some(d => d.spry?.endpoint === ENDPOINT)).toBe(false)
  } finally { c.close() }
})

it('foreign token never recorded', async () => {
  for (const [savedPairing, expected] of [['x'.repeat(43), null], [undefined, null], [PAIR.id, TOKEN]] as const) {
    const mem = memory(), node = httpNode()
    // The room's own node gives it no grant of its own here.
    node.state.answers['/v1/grants'] = Array.from({ length: 8 }, () => json(503, { error: 'busy' }))
    const w = worker(mem.store, { node: failing })
    const b = broker(room([me]), node.fetcherFor('room'), w, { savedPairing }, offerOf(TOKEN))
    try {
      await b.prepare().catch(() => {})
      await b.setShare(false)
      expect(findSpryWithdrawal(mem.store, id)?.offer?.token ?? null).toBe(expected)
    } finally { b.close() }
  }
})

async function settleWith(answers: Record<string, Answer[]>, record = recordOf()) {
  const mem = memory(), node = httpNode()
  node.state.answers = answers
  const w = worker(mem.store, { fetch: node.fetcherFor('worker') })
  w.add(record)
  const outcome = await w.settleNow(id)
  return { outcome, node, stored: findSpryWithdrawal(mem.store, id), mem }
}

it('grant removal 403 verified', async () => {
  const other = await settleWith({ '/v1/grants/remove': [json(403, { error: L1, code: 'grant-other-pairing' })], '/v1/grants': [() => Response.json({ v: 1, endpoint: ENDPOINT, token: OTHER, expiresAt: seconds() + 86400 })] })
  expect(other.outcome.state).toBe('settled')
  expect(other.node.state.posts.map(post => [post.path, post.body.grant])).toEqual([['/v1/grants/remove', TOKEN], ['/v1/grants', undefined], ['/v1/grants/remove', OTHER]])

  const same = await settleWith({ '/v1/grants/remove': [json(403, { error: L1 })] })
  expect(same.outcome.state, 'L1 with the same token still held: asked again later').toBe('pending')
  expect(same.node.paths('worker')).toEqual(['/v1/grants/remove', '/v1/grants'])
  expect(same.stored?.attempts).toBe(1)

  for (const refusal of [json(403, { error: L2 }), json(429, { error: L3 }), json(403, { error: 'x', code: 'pairing-unknown' })]) {
    const gone = await settleWith({ '/v1/grants/remove': [json(403, { error: L1 })], '/v1/grants': [refusal] })
    expect(gone.outcome.state).toBe('settled')
    expect(gone.stored).toBeUndefined()
  }
  expect((await settleWith({ '/v1/grants/remove': [json(403, { error: 'x', code: 'pairing-unknown' })] })).outcome.state).toBe('settled')
})

it('grants full settles', async () => {
  for (const full of [json(429, { error: L3 }), json(429, { error: 'x', code: 'grants-full' })]) {
    const result = await settleWith({ '/v1/grants': [full] }, recordOf({ offer: null }))
    expect(result.outcome.state).toBe('settled')
    expect(result.node.paths('worker')).toEqual(['/v1/grants'])
  }
  const busy = await settleWith({ '/v1/grants': [json(429, { error: 'Too many requests' })] }, recordOf({ offer: null }))
  expect(busy.outcome.state).toBe('pending')
  expect(busy.stored?.offer).toBeNull()
})

it('proxy 403 is not node', async () => {
  for (const refusal of [html(403, JSON.stringify({ error: L1 })), json(403, { error: 'Forbidden' })]) {
    const result = await settleWith({ '/v1/grants/remove': [refusal] })
    expect(result.outcome.state).toBe('pending')
    expect(result.node.paths('worker'), 'not even verified').toEqual(['/v1/grants/remove'])
  }
})

it('unpair 403 only for remove-self', async () => {
  expect(await spryUnpair(PAIR, async () => Response.json({ error: L1 }, { status: 403 }))).toBe('none-held')
  const result = await settleWith({ '/v1/grants/remove': [json(403, { error: L1 })] })
  expect(result.outcome.state, 'on grant removal L1 never settles alone').toBe('pending')
  expect(result.stored).toBeDefined()
})

const SPRY = `spry://${key(40)}?relay=${encodeURIComponent('wss://relay.example/')}`
/** A `spry:` endpoint without real sockets: they never open. */
function quietSockets() {
  vi.stubGlobal('WebSocket', class { onopen = null; onmessage = null; onerror = null; onclose = null; send() {} close() {} })
}

it('old node seal-out', async () => {
  const keys = Array.from({ length: 40 }, (_, i) => key(i + 50))
  for (const enforced of [true, false]) {
    const mem = memory(), calls: { change: { remove?: string[]; seal?: boolean }; revision: number }[] = []
    const node: SpryWithdrawalNode = {
      grant: async () => offerOf(TOKEN, SPRY),
      remove: async () => { throw new SpryRequestError(404) },
      devices: async (_pair, _offer, change, revision) => { calls.push({ change, revision }); return { enforced } },
    }
    const w = worker(mem.store, { node })
    w.add(recordOf({ endpoint: SPRY, offer: offerOf(TOKEN, SPRY), keys }))
    let counter = Date.now() + 10_000
    const outcome = await w.settleNow(id, () => ++counter)
    expect(outcome).toEqual({ state: 'withheld', enforced })
    expect(calls.map(call => call.change)).toEqual([{ remove: keys.slice(0, 32) }, { remove: keys.slice(32) }, { seal: true }])
    expect(calls.every((call, i) => i === 0 || call.revision > calls[i - 1]!.revision), 'rising revisions').toBe(true)
    const stored = findSpryWithdrawal(mem.store, id)!
    expect(stored.state).toBe('withheld')
    expect(stored.keys).toEqual([])
    expect(stored.revision).toBe(calls.at(-1)!.revision)
    // A withheld retry repeats the removal only.
    await w.run()
    calls.length = 0
    await worker(mem.store, { node, now: () => Date.now() + 86_400_000 }).run()
    expect(calls, 'no second seal-out').toEqual([])
  }

  // From the room: every key it knew of but its own, and S3 only when enforced.
  quietSockets()
  for (const enforced of [true, false]) {
    const mem = memory(), removed: string[][] = []
    const node: SpryWithdrawalNode = {
      grant: async () => offerOf(TOKEN, SPRY),
      remove: async () => { throw new SpryRequestError(404) },
      devices: async (_pair, _offer, change) => { if (change.remove) removed.push(change.remove); return { enforced } },
    }
    const w = worker(mem.store, { node })
    const r = room([me, { device: 'g1', participant: 'g'.repeat(64), spryKey: key(1), agent: false }, { device: 'g2', participant: 'h'.repeat(64), spryKey: key(2), agent: false }])
    const b = broker(r, httpNode().fetcherFor('room'), w, {}, undefined, { ...PAIR, endpoint: SPRY })
    try {
      expect(await b.setShare(false)).toBe(enforced ? 'named' : 'pending')
      expect(removed.flat().sort()).toEqual([key(1), key(2)].sort())
      expect(removed.flat()).not.toContain(OWN)
    } finally { b.close() }
  }
})

it('one unanswered removal over spry: is asked again before the seal-out', async () => {
  const mem = memory(), devices = vi.fn(async () => ({ enforced: true }))
  const w = worker(mem.store, { node: { grant: async () => offerOf(TOKEN, SPRY), remove: async () => { throw new SpryRequestError(0) }, devices } })
  w.add(recordOf({ endpoint: SPRY, offer: offerOf(TOKEN, SPRY), keys: [key(1)] }))
  expect(await w.settleNow(id)).toEqual({ state: 'pending' })
  expect(devices, 'a slow node with the removal path is not sealed out').not.toHaveBeenCalled()
  expect(findSpryWithdrawal(mem.store, id)?.attempts).toBe(1)
  expect(await w.settleNow(id)).toMatchObject({ state: 'withheld' })
  expect(devices, 'the second unanswered pass seals it').toHaveBeenCalledTimes(2)
})

it('new node removes over spry', async () => {
  const mem = memory(), devices = vi.fn()
  const w = worker(mem.store, { node: { grant: async () => offerOf(TOKEN, SPRY), remove: async () => 'removed', devices } })
  w.add(recordOf({ endpoint: SPRY, offer: offerOf(TOKEN, SPRY), keys: [key(1)] }))
  expect(await w.settleNow(id)).toEqual({ state: 'settled' })
  expect(devices).not.toHaveBeenCalled()
  expect(findSpryWithdrawal(mem.store, id)).toBeUndefined()
})

it('death at each step converges', async () => {
  const steps = ['grant', 'remove', 'devices remove', 'devices seal'] as const
  for (const spry of [false, true]) {
    for (const death of steps) {
      if (!spry && death.startsWith('devices')) continue
      const mem = memory()
      const endpoint = spry ? SPRY : ENDPOINT
      const healthy = (): SpryWithdrawalNode => ({
        grant: async () => offerOf(TOKEN, endpoint),
        remove: async () => { if (spry) throw new SpryRequestError(404); return 'removed' },
        devices: async () => ({ enforced: true }),
      })
      const dying: SpryWithdrawalNode = {
        grant: () => death === 'grant' ? never() : healthy().grant(PAIR, ROOM),
        remove: () => death === 'remove' ? never() : healthy().remove(PAIR, offerOf(TOKEN)),
        devices: (pair, offer, change, revision) => (death === 'devices seal' ? change.seal : death === 'devices remove' && change.remove) ? never() : healthy().devices(pair, offer, change, revision),
      }
      worker(mem.store, { node: dying }).add(recordOf({ endpoint, offer: null, keys: spry ? [key(1)] : [] }))
      void worker(mem.store, { node: dying }).settleNow(id)
      await new Promise(resolve => setTimeout(resolve, 0))
      // The page died there. Each later start replays over the one store.
      for (let replay = 0; replay < 3; replay++) await worker(mem.store, { node: healthy(), now: () => Date.now() + replay * 86_400_000 }).settleNow(id)
      await worker(mem.store, { node: healthy(), now: () => Date.now() + 2 * 86_400_000 }).run()
      const left = loadSpryWithdrawals(mem.store)
      if (spry) expect(left.map(record => [record.state, record.keys.length]), `${death}, spry`).toEqual([['withheld', 0]])
      else expect(left, death).toEqual([])
    }
  }
})

it('store full refuses', async () => {
  const mem = memory(), node = httpNode()
  for (let i = 0; i < SPRY_WITHDRAWAL_LIMIT; i++) putSpryWithdrawal(mem.store, recordOf({ room: i.toString(16).padStart(64, '0') }))
  // Expired records are counted on their own.
  putSpryWithdrawal(mem.store, (({ secret: _s, ...rest }) => ({ ...rest, room: 'ee'.repeat(32), state: 'expired' as const }))(recordOf()))
  expect(() => putSpryWithdrawal(mem.store, recordOf({ room: 'ff'.repeat(32) }))).toThrow(SpryWithdrawalsFull)
  const w = worker(mem.store, { node: failing })
  const r = room([me])
  const b = broker(r, node.fetcherFor('room'), w)
  try {
    await b.prepare()
    expect(await b.setShare(false)).toBe('full')
    expect(b.sharing, 'sharing continues').toBe(true)
    await b.publish()
    expect(r.published.at(-1)?.spry?.token).toBe(TOKEN)
    expect(SPRY_TEXT.stopFull(spryRemedy('hand'))).toMatch(/64 requests to stop sharing.*Unpairing Spry ends access in every room/)
  } finally { b.close() }
  // The expired ones are capped apart, the oldest dropped first.
  const old = memory()
  for (let i = 0; i <= SPRY_WITHDRAWAL_EXPIRED_LIMIT; i++) {
    const { secret: _s, ...rest } = recordOf({ room: i.toString(16).padStart(64, '0'), createdAt: 1000 + i })
    putSpryWithdrawal(old.store, { ...rest, state: 'expired' })
  }
  const kept = loadSpryWithdrawals(old.store)
  expect(kept).toHaveLength(SPRY_WITHDRAWAL_EXPIRED_LIMIT)
  expect(kept.some(record => record.createdAt === 1000)).toBe(false)
})

it('expiry deletes', async () => {
  const mem = memory()
  const created = Date.now() - 1000
  putSpryWithdrawal(mem.store, recordOf({ createdAt: created }))
  // The pairing is no longer the one in use.
  const w = worker(mem.store, { node: failing, current: () => false, now: () => created + SPRY_WITHDRAWAL_LIFETIME_MS + 1000 })
  await w.run()
  expect(loadSpryWithdrawals(mem.store)).toEqual([])
  expect([...mem.values.values()].join('')).not.toContain(PAIR.secretKey)
})

it('expiry does not renew old token', async () => {
  const mem = memory(), node = httpNode()
  // Made 30 days and a second ago; its grant kept renewed by redemption since.
  putSpryWithdrawal(mem.store, recordOf({ createdAt: Date.now() - SPRY_WITHDRAWAL_LIFETIME_MS - 1000, keys: [key(1)] }))
  const w = worker(mem.store, { node: failing, current: () => true })
  await w.run()
  const stored = findSpryWithdrawal(mem.store, id)!
  expect(stored.state).toBe('expired')
  expect(stored.secret).toBeUndefined()
  expect(stored.keys).toEqual([])
  expect([...mem.values.values()].join(''), 'its secret is gone').not.toContain(PAIR.secretKey)
  const apply = vi.fn()
  const r = room([me])
  const b = new SpryRoom(r.session, PAIR, apply, node.fetcherFor('room'), deviceSk, undefined, () => {}, { withdrawals: w, share: false })
  try {
    await b.prepare()
    await b.refresh()
    await b.prepare()
    expect(node.paths('room'), 'never asked for the old grant again').not.toContain('/v1/grants')
    expect(node.state.posts.filter(post => post.path === '/v1/credentials').map(post => post.body.grant)).toContain(TOKEN)
    expect(apply).toHaveBeenCalled()
    await b.publish()
    expect(r.published).toEqual([])
    expect(await w.settleNow(id), 'and never asked to end it again').toEqual({ state: 'expired' })
  } finally { b.close() }
  // Share turned on deletes it, and shares the grant it held.
  const s = room([me])
  const c = new SpryRoom(s.session, PAIR, vi.fn(), node.fetcherFor('room'), deviceSk, undefined, () => {}, { withdrawals: w, share: false })
  try {
    await c.setShare(true)
    expect(findSpryWithdrawal(mem.store, id)).toBeUndefined()
    await c.refresh(); await c.publish()
    expect(s.published.at(-1)?.spry?.token).toBe(TOKEN)
  } finally { c.close() }
})

it('reopen made room re-shares', async () => {
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { node: failing })
  w.add(recordOf({ reason: 'leave', state: 'withheld' }))
  const r = room([me])
  const b = broker(r, node.fetcherFor('room'), w, { share: true })
  try {
    expect(findSpryWithdrawal(mem.store, id), 'the withheld request goes').toBeUndefined()
    await b.prepare()
    await b.publish()
    expect(r.published.at(-1)?.spry?.token, 'and the grant it held is shared').toBe(TOKEN)
    expect(node.paths('room')).not.toContain('/v1/grants')
  } finally { b.close() }

  // Pending: it settles first, then shares a fresh grant.
  const pending = memory(), fresh = httpNode()
  const v = worker(pending.store, { fetch: fresh.fetcherFor('worker') })
  v.add(recordOf({ reason: 'leave' }))
  const s = room([me])
  const c = broker(s, fresh.fetcherFor('room'), v, { share: true, shareChoice: () => true })
  try {
    await c.prepare()
    await c.refresh(); await c.publish()
    expect(s.published.some(d => d.spry?.token === TOKEN)).toBe(false)
    expect(s.published.at(-1)?.spry?.token).toBe(FRESH)
    expect(fresh.paths('worker')[0]).toBe('/v1/grants/remove')
  } finally { c.close() }
})

it('leave queues', async () => {
  const mem = memory(), node = httpNode(), choices: boolean[] = []
  const w = worker(mem.store, { node: { ...failing, remove: () => never() } })
  const b = broker(room([me]), node.fetcherFor('room'), w, { saveShare: on => choices.push(on) })
  try {
    await b.prepare()
    expect(b.leave()).toBe('queued')
    // Synchronously: nothing awaited.
    expect(findSpryWithdrawal(mem.store, id)).toMatchObject({ reason: 'leave', state: 'pending', offer: { token: TOKEN } })
    expect(choices).toEqual([false])
    expect(b.leave(), 'once').toBe('none')
    expect(loadSpryWithdrawals(mem.store)).toHaveLength(1)
  } finally { b.close() }
})

it('leave latches share off, even in a room made here', async () => {
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { fetch: node.fetcherFor('worker') })
  const r = room([me])
  const b = broker(r, node.fetcherFor('room'), w, { share: true, shareChoice: () => true })
  try {
    await b.prepare()
    expect(b.leave()).toBe('queued')
    expect(await w.settleNow(id), 'the removal leave() started').toEqual({ state: 'settled' })
    await vi.waitFor(() => expect(findSpryWithdrawal(mem.store, id)).toBeUndefined())
    await b.refresh(); await b.publish()
    expect(b.sharing).toBe(false)
    expect(r.published.some(d => d.spry?.token === FRESH), 'the fresh grant stays to itself').toBe(false)
  } finally { b.close() }
})

it('forget room queues', () => {
  const now = Date.now()
  const own = { offer: offerOf(TOKEN), pairing: PAIR.id, shared: true }
  expect(closedRoomWithdrawal({ participant: ME, room: ROOM, pair: PAIR, saved: own, chosen: false, now })).toMatchObject({ reason: 'leave', offer: { token: TOKEN }, secret: PAIR.secretKey })
  expect(closedRoomWithdrawal({ participant: ME, room: ROOM, pair: PAIR, saved: { ...own, shared: false }, chosen: false, now }), 'never shared there').toBeUndefined()
  expect(closedRoomWithdrawal({ participant: ME, room: ROOM, pair: PAIR, saved: { ...own, pairing: 'x'.repeat(43) }, chosen: true, now })?.offer, 'another pairing\'s grant is not used').toBeNull()
  expect(closedRoomWithdrawal({ participant: ME, room: ROOM, pair: PAIR, chosen: true, now })?.offer).toBeNull()
})

it('confirmed unpair clears', () => {
  const mem = memory()
  const w = worker(mem.store)
  w.add(recordOf())
  w.add(recordOf({ room: 'ee'.repeat(32) }))
  w.add(recordOf({ pairing: 'q'.repeat(43) }))
  w.removePairing(PAIR.id)
  expect(loadSpryWithdrawals(mem.store).map(record => record.pairing)).toEqual(['q'.repeat(43)])
})

it('sync clear deletes', async () => {
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { node: failing })
  w.add(recordOf())
  const b = broker(room([me]), node.fetcherFor('room'), w)
  try {
    expect(b.withdrawal).toBe('pending')
    // Another device cleared the synced pairing (the app moves its rooms off
    // the pairing first; one that has not, still on it, stays gated).
    w.removePairing(PAIR.id)
    expect(loadSpryWithdrawals(mem.store)).toEqual([])
    await b.refresh(); await b.prepare(); await b.publish()
    expect(node.paths('room'), 'a vanished request is not the node\'s confirmation').not.toContain('/v1/grants')
    expect(b.withdrawal, 'its gate stays').toBe('pending')
    // A new pairing lifts it.
    b.setPairing({ ...PAIR, id: 'z'.repeat(43) })
    await b.refresh()
    expect(node.paths('room')).toContain('/v1/grants')
  } finally { b.close() }
})

it('the expired cap dropping a record keeps the room gated', async () => {
  const mem = memory(), node = httpNode()
  const strip = (record: SpryWithdrawal): SpryWithdrawal => { const { secret: _s, ...rest } = record; return { ...rest, keys: [], state: 'expired' } }
  putSpryWithdrawal(mem.store, strip(recordOf({ createdAt: 1 })))
  const w = worker(mem.store, { node: failing })
  const b = broker(room([me]), node.fetcherFor('room'), w, { share: false })
  try {
    await b.prepare()
    for (let i = 0; i < SPRY_WITHDRAWAL_EXPIRED_LIMIT; i++) w.put(strip(recordOf({ room: (i + 1).toString(16).padStart(64, '0'), createdAt: 1000 + i })))
    expect(findSpryWithdrawal(mem.store, id), 'the oldest went').toBeUndefined()
    await b.refresh(); await b.prepare()
    expect(node.paths('room')).not.toContain('/v1/grants')
    expect(node.state.posts.filter(post => post.path === '/v1/credentials').map(post => post.body.grant)).toContain(TOKEN)
  } finally { b.close() }
})

it('a stop is not undone by a choice that was never saved', async () => {
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { fetch: node.fetcherFor('worker') })
  const r = room([me])
  // The stored choice stays on: its save failed, or the page died before it.
  const b = broker(r, node.fetcherFor('room'), w, { share: true, shareChoice: () => true, saveShare: () => {} })
  try {
    await b.prepare()
    expect(await b.setShare(false)).toBe('confirmed')
    await vi.waitFor(() => expect(node.paths('room')).toContain('/v1/grants'))
    await b.refresh(); await b.publish()
    expect(b.sharing).toBe(false)
    expect(r.published.some(d => d.spry?.token === FRESH)).toBe(false)
  } finally { b.close() }
})

it('an old pairing\'s request blocks its token, not the current pairing\'s grants', async () => {
  const mem = memory(), node = httpNode()
  node.state.token = FRESH
  const w = worker(mem.store, { node: failing })
  w.add(recordOf({ pairing: 'q'.repeat(43) }))
  const r = room([me], { spry: offerOf(TOKEN) } as RoomDescriptor)
  const b = broker(r, node.fetcherFor('room'), w)
  try {
    await b.prepare(); await b.publish()
    expect(node.paths('room')).toContain('/v1/grants')
    expect(r.published.at(-1)?.spry?.token).toBe(FRESH)
    expect(r.published.some(d => d.spry?.token === TOKEN)).toBe(false)
  } finally { b.close() }
})

it('waits no more than three seconds before a call, and leaves the seal-out to the worker', async () => {
  vi.useFakeTimers()
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { node: { ...failing, remove: () => never() } })
  w.add(recordOf())
  const b = broker(room([me]), node.fetcherFor('room'), w)
  try {
    let ready = false
    const opening = b.prepare().then(() => { ready = true })
    await vi.advanceTimersByTimeAsync(2900)
    expect(ready).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    await opening
    expect(ready).toBe(true)
  } finally { b.close() }
  vi.useRealTimers()

  const spry = memory(), devices = vi.fn(async () => ({ enforced: true }))
  const v = worker(spry.store, { node: { grant: async () => offerOf(TOKEN, SPRY), remove: async () => { throw new SpryRequestError(404) }, devices } })
  v.add(recordOf({ endpoint: SPRY, offer: offerOf(TOKEN, SPRY), keys: [key(1)], nextAt: Date.now() + 3_600_000 }))
  expect(await v.settleNow(id, undefined, { removalOnly: true })).toEqual({ state: 'pending' })
  expect(devices, 'no seal-out before the call').not.toHaveBeenCalled()
  await v.run()
  expect(devices, 'the worker does it after').toHaveBeenCalledTimes(2)
  expect(findSpryWithdrawal(spry.store, id)?.state).toBe('withheld')
})

it('does not poll while spry: control is off, or while another tab asks', async () => {
  const mem = memory(), remove = vi.fn()
  const w = worker(mem.store, { nostr: () => false, node: { ...failing, remove } })
  w.add(recordOf({ endpoint: SPRY, offer: offerOf(TOKEN, SPRY) }))
  await w.run()
  const stored = findSpryWithdrawal(mem.store, id)!
  expect(remove).not.toHaveBeenCalled()
  expect(stored.attempts, 'not a try').toBe(0)
  expect(stored.nextAt - Date.now()).toBeGreaterThan(25_000)

  const other = memory()
  const locks = { request: async (_name: string, _options: unknown, callback: (lock: null) => unknown) => callback(null) } as unknown as Pick<LockManager, 'request'>
  const v = worker(other.store, { node: { ...failing, remove }, locks })
  v.add(recordOf())
  await v.run()
  expect(remove).not.toHaveBeenCalled()
  expect(findSpryWithdrawal(other.store, id)!.nextAt - Date.now()).toBeGreaterThan(25_000)
})

it('shows S3 only when every known key was named', async () => {
  quietSockets()
  const mem = memory()
  const node: SpryWithdrawalNode = { grant: async () => offerOf(TOKEN, SPRY), remove: async () => { throw new SpryRequestError(404) }, devices: async () => ({ enforced: true }) }
  const w = worker(mem.store, { node })
  const rows = [me, ...Array.from({ length: 300 }, (_, i): SpryRosterEntry => ({ device: `d${i}`, participant: (i + 1).toString(16).padStart(64, '0'), spryKey: (i + 1).toString(16).padStart(64, 'a'), agent: false }))]
  const b = broker(room(rows), httpNode().fetcherFor('room'), w, {}, undefined, { ...PAIR, endpoint: SPRY })
  try {
    expect(await b.setShare(false), 'S2 or S4, not S3').toBe('pending')
  } finally { b.close() }
})

it('refused Origin is unreachable', async () => {
  const result = await settleWith({ '/v1/grants/remove': [() => { throw new TypeError('Failed to fetch') }] })
  expect(result.outcome.state).toBe('pending')
  expect(result.stored?.attempts).toBe(1)
  expect(result.stored!.nextAt - Date.now()).toBeGreaterThan(25_000)
  expect(result.stored!.nextAt - Date.now()).toBeLessThanOrEqual(30_000)
})

it('second tab adopts', async () => {
  const mem = memory(), node = httpNode()
  saveSpryShare(mem.store, ME, ROOM, true)
  const choice = () => loadSpryShare(mem.store, ME, ROOM)
  const events = new EventTarget() as unknown as Window
  const a = worker(mem.store, { node: failing })
  const bw = worker(mem.store, { node: failing, events })
  bw.start()
  const ra = room([me]), rb = room([me])
  const tabA = broker(ra, node.fetcherFor('a'), a, { share: true, shareChoice: choice, saveShare: on => saveSpryShare(mem.store, ME, ROOM, on) })
  const tabB = broker(rb, node.fetcherFor('b'), bw, { share: true, shareChoice: choice, saveShare: on => saveSpryShare(mem.store, ME, ROOM, on) })
  try {
    await tabA.prepare(); await tabB.prepare()
    expect(tabB.sharing).toBe(true)
    expect(await tabA.setShare(false)).toBe('pending')
    // Tab B hears of it through the storage event alone.
    ;(events as unknown as EventTarget).dispatchEvent(Object.assign(new Event('storage'), { key: SPRY_WITHDRAWALS_KEY }))
    expect(tabB.sharing, 'B read the choice again').toBe(false)
    expect(tabB.withdrawal).toBe('pending')
    const before = node.paths('b').filter(path => path === '/v1/grants').length
    await tabB.refresh(); await tabB.prepare(); await tabB.publish()
    expect(node.paths('b').filter(path => path === '/v1/grants').length, 'B asks for no grant').toBe(before)
    const published = rb.published.length
    await tabB.publish()
    expect(rb.published.length).toBe(published)
    expect(loadSpryWithdrawals(mem.store)).toHaveLength(1)
  } finally { tabA.close(); tabB.close(); bw.stop() }
})

const OTHER_ROOM = 'ee'.repeat(32)
/** A damaged entry whose participant, room and pairing can be read. */
const READABLE = JSON.stringify({ v: 9, participant: ME, room: ROOM, pairing: PAIR.id, note: 'a, "b" ] }' })
/** One whose room cannot be read. */
const UNREADABLE = '{"v":1,"participant":"nope","odd":[1,{"x":"]"}]}'
const store = (mem: ReturnType<typeof memory>, ...items: string[]) => mem.values.set(SPRY_WITHDRAWALS_KEY, '[' + items.join(',') + ']')
function inRoom(roomId: string) {
  const r = room([me])
  return { ...r, session: { ...r.session, roomId } as RoomSession }
}
/** Whether a room asks for a grant of its own and publishes from its own endpoint. */
async function shares(r: ReturnType<typeof room>, node: ReturnType<typeof httpNode>, w: SpryWithdrawals, by: string) {
  const b = broker(r, node.fetcherFor(by), w)
  try {
    await b.prepare(); await b.refresh(); await b.publish()
    return { asked: node.paths(by).includes('/v1/grants'), published: r.published.some(d => d.spry?.endpoint === ENDPOINT), withdrawal: b.withdrawal }
  } finally { b.close() }
}

it('damaged items kept byte for byte', () => {
  const mem = memory()
  store(mem, JSON.stringify(recordOf()), READABLE, JSON.stringify(recordOf({ createdAt: 5 })), UNREADABLE, '42', '"text"', 'null')
  const w = worker(mem.store, { node: failing })
  expect(w.all().map(record => record.room)).toEqual([ROOM])
  // Every write keeps them, as they were.
  w.add(recordOf({ room: OTHER_ROOM }))
  w.remove(id)
  w.removePairing('q'.repeat(43))
  const value = mem.values.get(SPRY_WITHDRAWALS_KEY)!
  for (const raw of [READABLE, UNREADABLE, '42', '"text"', 'null']) expect(value).toContain(raw)
  expect(readSpryWithdrawalStore(mem.store).damaged.map(entry => entry.raw)).toEqual([READABLE, UNREADABLE, '42', '"text"', 'null'])
  expect(readSpryWithdrawalStore(mem.store).damaged[0]).toMatchObject({ participant: ME, room: ROOM, pairing: PAIR.id })
  expect(w.all().map(record => record.room), 'a readable duplicate is not kept').toEqual([OTHER_ROOM])
})

it('a readable damaged item gates its room\'s own endpoint until share is turned on there', async () => {
  const mem = memory(), node = httpNode()
  store(mem, READABLE)
  const w = worker(mem.store, { node: failing })
  expect(await shares(room([me]), node, w, 'gated'), 'like an expired record with no token').toEqual({ asked: false, published: false, withdrawal: 'expired' })
  expect((await shares(inRoom(OTHER_ROOM), node, w, 'other')).asked, 'another room is not gated').toBe(true)
  // Another pairing in the same room is not gated by it.
  const p = broker(room([me]), node.fetcherFor('pairing'), w, {}, undefined, { ...PAIR, id: 'z'.repeat(43) })
  try { await p.refresh(); expect(node.paths('pairing')).toContain('/v1/grants') } finally { p.close() }
  // A stored choice to share does not lift it: the switch shows off.
  const r = room([me])
  const b = broker(r, node.fetcherFor('room'), w, { share: true })
  try {
    expect(b.sharing).toBe(false)
    await b.setShare(true)
    expect(readSpryWithdrawalStore(mem.store).damaged).toEqual([])
    // The refresh already running finishes first; the next one asks.
    await vi.waitFor(() => expect(r.published.at(-1)?.spry?.endpoint).toBe(ENDPOINT))
    expect(node.paths('room')).toContain('/v1/grants')
  } finally { b.close() }
})

it('an unreadable damaged item gates every room until unpair, Forget or a new pairing', async () => {
  const mem = memory(), node = httpNode()
  store(mem, UNREADABLE, JSON.stringify(recordOf({ room: OTHER_ROOM, state: 'withheld' })))
  const w = worker(mem.store, { node: failing })
  expect((await shares(room([me]), node, w, 'a')).asked).toBe(false)
  expect((await shares(inRoom('11'.repeat(32)), node, w, 'b')).asked).toBe(false)
  // Turning share on in a room does not lift it.
  const r = room([me])
  const b = broker(r, node.fetcherFor('room'), w, { share: false })
  try {
    await b.setShare(true)
    await b.refresh(); await b.publish()
    expect(node.paths('room')).not.toContain('/v1/grants')
    expect(r.published).toEqual([])
    expect(readSpryWithdrawalStore(mem.store).damaged.map(entry => entry.raw)).toEqual([UNREADABLE])
    // A confirmed unpair, Forget or a new pairing lifts it: the app calls this.
    w.clearDamaged()
    await vi.waitFor(() => expect(r.published.at(-1)?.spry?.endpoint).toBe(ENDPOINT))
    expect(node.paths('room')).toContain('/v1/grants')
  } finally { b.close() }
  expect(mem.values.get(SPRY_WITHDRAWALS_KEY), 'the readable record stays').toContain(OTHER_ROOM)
  expect(readSpryWithdrawalStore(mem.store).damaged).toEqual([])
})

it('a readable damaged item of a pairing no longer in use goes', async () => {
  const mem = memory()
  store(mem, READABLE, UNREADABLE)
  await worker(mem.store, { node: failing, current: () => undefined }).run()
  expect(readSpryWithdrawalStore(mem.store).damaged).toHaveLength(2)
  await worker(mem.store, { node: failing, current: () => false }).run()
  expect(readSpryWithdrawalStore(mem.store).damaged.map(entry => entry.raw), 'one that names no pairing stays').toEqual([UNREADABLE])
})

it('an unreadable value refuses writes and gates every room until reset', async () => {
  for (const value of ['[{"v":1,', '{"v":1}', 'x'.repeat(2_097_153)]) {
    const mem = memory(), node = httpNode()
    mem.values.set(SPRY_WITHDRAWALS_KEY, value)
    const w = worker(mem.store, { node: failing })
    expect(() => w.add(recordOf())).toThrow(SpryWithdrawalsUnreadable)
    expect(() => putSpryWithdrawal(mem.store, recordOf())).toThrow(SpryWithdrawalsUnreadable)
    w.remove(id); w.removePairing(PAIR.id); w.clearDamaged({ participant: ME, room: ROOM })
    expect(mem.values.get(SPRY_WITHDRAWALS_KEY), 'never replaced').toBe(value)
    expect((await shares(room([me]), node, w, 'a')).asked).toBe(false)
    expect((await shares(inRoom(OTHER_ROOM), node, w, 'b')).asked).toBe(false)
    w.clearDamaged()
    expect(mem.values.has(SPRY_WITHDRAWALS_KEY)).toBe(false)
    expect((await shares(room([me]), node, w, 'c')).asked).toBe(true)
  }
})

it('damaged items sit under the expired cap, not the live one', () => {
  const mem = memory()
  const damaged = Array.from({ length: SPRY_WITHDRAWAL_EXPIRED_LIMIT - 1 }, (_, i) => JSON.stringify({ v: 9, n: i }))
  store(mem, ...damaged)
  const w = worker(mem.store, { node: failing })
  for (let i = 0; i < SPRY_WITHDRAWAL_LIMIT; i++) w.add(recordOf({ room: (i + 1).toString(16).padStart(64, '0') }))
  expect(() => w.add(recordOf({ room: OTHER_ROOM }))).toThrow(SpryWithdrawalsFull)
  const strip = (record: SpryWithdrawal): SpryWithdrawal => { const { secret: _s, ...rest } = record; return { ...rest, keys: [], state: 'expired' } }
  w.put(strip(recordOf({ room: 'a1'.repeat(32), createdAt: 1 })))
  expect(readSpryWithdrawalStore(mem.store).damaged).toHaveLength(SPRY_WITHDRAWAL_EXPIRED_LIMIT - 1)
  // Past the cap the oldest expired record goes; a damaged item, which may
  // gate every room, is kept.
  w.put(strip(recordOf({ room: 'a2'.repeat(32), createdAt: 2 })))
  expect(w.all().filter(record => record.state === 'expired').map(record => record.room)).toEqual(['a2'.repeat(32)])
  expect(readSpryWithdrawalStore(mem.store).damaged.map(entry => entry.raw)).toEqual(damaged)
  expect(w.all().filter(record => record.state === 'pending')).toHaveLength(SPRY_WITHDRAWAL_LIMIT)
  // Only past the cap with no expired record left does the oldest damaged item go.
  const full = memory()
  const many = Array.from({ length: SPRY_WITHDRAWAL_EXPIRED_LIMIT + 1 }, (_, i) => JSON.stringify({ v: 9, n: i }))
  store(full, ...many)
  putSpryWithdrawal(full.store, recordOf())
  expect(readSpryWithdrawalStore(full.store).damaged.map(entry => entry.raw)).toEqual(many.slice(1))
})

it('unpair shows S11 only when the node did not confirm', async () => {
  const finish = vi.fn()
  expect(await runSpryUnpair({ unpair: async () => { throw new SpryRequestError(503) }, finish, tell: async () => true })).toBe(SPRY_TEXT.unpairFailed)
  expect(finish).not.toHaveBeenCalled()
  // Confirmed: the local steps always finish, whatever telling the account does.
  expect(await runSpryUnpair({ unpair: async () => 'removed', finish, tell: async () => true })).toBe(SPRY_TEXT.unpaired)
  expect(await runSpryUnpair({ unpair: async () => 'none-held', finish, tell: async () => undefined })).toBe(SPRY_TEXT.unpairedNoneHeld)
  expect(await runSpryUnpair({ unpair: async () => 'removed', finish, tell: async () => false })).toBe(SPRY_TEXT.unpairedUntold)
  expect(await runSpryUnpair({ unpair: async () => 'none-held', finish, tell: async () => { throw new Error('signer gone') } })).toBe(SPRY_TEXT.unpairedUntold)
  expect(finish).toHaveBeenCalledTimes(4)
  expect(SPRY_TEXT.unpairedUntold).toBe('Spry unpaired, but your other devices could not be told yet. They will stop when they next try it. ' +
    'KithMoot tells them when your account next connects, unless you pair another Spry here first.')
})

it('the revoked marker is kept and capped', () => {
  const mem = memory()
  expect(isSpryPairingRevoked(mem.store, PAIR.id)).toBe(false)
  markSpryPairingRevoked(mem.store, PAIR.id)
  expect(isSpryPairingRevoked(mem.store, PAIR.id)).toBe(true)
  expect(isSpryPairingRevoked(mem.store, 'z'.repeat(43))).toBe(false)
  for (let i = 0; i < 40; i++) markSpryPairingRevoked(mem.store, i.toString().padStart(43, 'r'))
  expect(isSpryPairingRevoked(mem.store, '39'.padStart(43, 'r'))).toBe(true)
  expect(JSON.parse(mem.values.get('kithmoot.spry-revoked.v1')!)).toHaveLength(32)
  mem.values.set('kithmoot.spry-revoked.v1', '{bad')
  expect(isSpryPairingRevoked(mem.store, PAIR.id)).toBe(false)
  markSpryPairingRevoked(mem.store, PAIR.id)
  expect(isSpryPairingRevoked(mem.store, PAIR.id)).toBe(true)
})

it('a confirmed unpair finishes here even if the identity changed meanwhile', () => {
  const NEXT = getPublicKey(new Uint8Array(32).fill(9))
  for (const signedIn of [ME, NEXT]) {
    const mem = memory()
    saveSpryPairing(mem.store, PAIR, ME)
    store(mem, JSON.stringify(recordOf()), JSON.stringify(recordOf({ pairing: 'q'.repeat(43) })), UNREADABLE)
    const w = worker(mem.store, { node: failing })
    const dropRooms = vi.fn()
    finishSpryUnpair({ store: mem.store, participant: ME, pair: PAIR, signedIn: () => signedIn, dropRooms, withdrawals: w })
    expect(loadSpryPairing(mem.store, ME)).toBeUndefined()
    expect(isSpryPairingRevoked(mem.store, PAIR.id)).toBe(true)
    expect(dropRooms).toHaveBeenCalledOnce()
    expect(w.all().map(record => record.pairing), 'its requests go').toEqual(['q'.repeat(43)])
    expect(readSpryWithdrawalStore(mem.store).damaged).toEqual([])
  }
  // Another identity's pairing, saved meanwhile, stays.
  const mem = memory()
  const theirs = { ...PAIR, id: 'y'.repeat(43) }
  saveSpryPairing(mem.store, theirs, NEXT)
  finishSpryUnpair({ store: mem.store, participant: ME, pair: PAIR, signedIn: () => NEXT, dropRooms: () => { throw new Error('render') }, withdrawals: worker(mem.store) })
  expect(loadSpryPairing(mem.store, NEXT)).toEqual(theirs)
  expect(isSpryPairingRevoked(mem.store, PAIR.id)).toBe(true)
})

it('stop words', () => {
  expect(SPRY_TEXT.stopConfirmed).toBe('Your call relay is no longer shared in this room from this device. Anyone using it loses it within five minutes, ' +
    'unless another of your devices still shares it here.')
  expect(SPRY_TEXT.stopPending(spryRemedy('hand'))).toContain('KithMoot asks again while the app is open, for up to 30 days, then stops. ')
  expect(SPRY_TEXT.unsaved).toBe('KithMoot could not keep a request to stop sharing, so your call relay is still shared here. Try again.')
  expect(SPRY_TEXT.stopUnreadable(spryRemedy('built-in'))).toBe('Your call relay is no longer offered here, but KithMoot could not read its requests to stop sharing, ' +
    'so it could not ask Spry to end access here. People in this room who have it can keep using it. ' +
    'Removing your built-in relay ends access in every room, your own calls included.')
  expect(SPRY_TEXT.forgetUnsynced).toBe('Your Nostr account could not be updated, so nothing has been forgotten yet. ' +
    'If the update goes through later, your other devices and this browser may forget the pairing then. Check your signer and relays, then try again.')
  expect([SPRY_TEXT.forgetTitleEverywhere, SPRY_TEXT.forgetTitleHere]).toEqual(['Forget Spry on all your devices?', 'Forget Spry in this browser?'])
})

it('a stop whose request cannot be written for another reason says so, and sharing continues', async () => {
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { node: failing })
  const r = room([me])
  const b = broker(r, node.fetcherFor('room'), w)
  try {
    await b.prepare()
    const setItem = mem.store.setItem
    mem.store.setItem = (k: string, v: string) => { if (k === SPRY_WITHDRAWALS_KEY) throw new DOMException('quota', 'QuotaExceededError'); setItem(k, v) }
    expect(await b.setShare(false)).toBe('unsaved')
    expect(b.sharing, 'sharing continues').toBe(true)
    await b.publish()
    expect(r.published.at(-1)?.spry?.token).toBe(TOKEN)
    // A leave says S8, and does not latch.
    expect(b.leave()).toBe('unsaved')
    expect(b.sharing).toBe(true)
  } finally { b.close() }
})

it('a stop over an unreadable store stops offering the relay here and says nothing could be asked', async () => {
  const mem = memory(), node = httpNode()
  const w = worker(mem.store, { node: failing })
  const r = room([me])
  const b = broker(r, node.fetcherFor('room'), w)
  try {
    await b.prepare()
    await b.publish()
    expect(r.published.at(-1)?.spry?.token).toBe(TOKEN)
    // Damaged meanwhile, by something this tab was not told of.
    mem.values.set(SPRY_WITHDRAWALS_KEY, '[{"v":1,')
    expect(await b.setShare(false)).toBe('unreadable')
    expect(b.sharing).toBe(false)
    expect(mem.values.get(SPRY_WITHDRAWALS_KEY), 'never replaced').toBe('[{"v":1,')
    const before = node.paths('room').filter(path => path === '/v1/grants').length
    r.published.length = 0
    await b.refresh(); await b.publish()
    expect(r.published.some(d => d.spry?.endpoint === ENDPOINT), 'not offered here').toBe(false)
    expect(node.paths('room').filter(path => path === '/v1/grants').length).toBe(before)
  } finally { b.close() }
})

it('a stop in a room gated by a damaged entry still writes a request', async () => {
  const mem = memory(), node = httpNode()
  store(mem, UNREADABLE)
  const w = worker(mem.store, { node: failing })
  const b = broker(room([me]), node.fetcherFor('room'), w)
  try {
    await b.setShare(true)
    expect(await b.setShare(false)).toBe('pending')
    expect(findSpryWithdrawal(mem.store, id)).toMatchObject({ state: 'pending', offer: null, reason: 'stop' })
    expect(readSpryWithdrawalStore(mem.store).damaged.map(entry => entry.raw)).toEqual([UNREADABLE])
  } finally { b.close() }
})

it('unpair claims nothing it did not do', async () => {
  const calls: string[] = []
  const io = (read: () => SpryPairing | undefined, confirmed = true) => ({
    read,
    dropUnreadable: () => { calls.push('drop') },
    confirm: async () => { calls.push('confirm'); return confirmed },
    unpair: async () => { calls.push('unpair'); return 'removed' as const },
    finish: () => { calls.push('finish') },
    tell: async () => undefined,
  })
  expect(await unpairSpryHere(io(() => { throw new Error('unreadable') }))).toBe(SPRY_TEXT.unreadableRemoved)
  expect(calls, 'removed here, Spry never asked').toEqual(['drop'])
  expect(SPRY_TEXT.unreadableRemoved).toBe('The Spry pairing in this browser could not be read, so it is removed here, but Spry was not told. ' +
    'Until you remove this browser\'s pairing in Spry, people in rooms where you shared it may keep using it.')
  calls.length = 0
  expect(await unpairSpryHere(io(() => undefined))).toBe(SPRY_TEXT.notPairedHere)
  expect(calls).toEqual([])
  expect(SPRY_TEXT.notPairedHere).toBe('No Spry pairing is kept in this browser for this account, so there was nothing to unpair.')
  expect(await unpairSpryHere(io(() => PAIR, false))).toBeUndefined()
  expect(calls).toEqual(['confirm'])
  calls.length = 0
  expect(await unpairSpryHere(io(() => PAIR))).toBe(SPRY_TEXT.unpaired)
  expect(calls).toEqual(['confirm', 'unpair', 'finish'])
})
