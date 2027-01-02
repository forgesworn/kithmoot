import { afterEach, expect, it, vi } from 'vitest'
import type { RoomSession, ParticipantView } from '../../src/session.js'
import type { RoomDescriptor } from '../../src/types.js'
import { SpryRoom } from './spry-room.js'

afterEach(() => vi.useRealTimers())

it('uses a pairing loaded from the account after the room has already opened', async () => {
  const endpoint = 'https://relay.example:3744'
  const session = { roomId: 'generated-room', call: undefined, descriptor: {}, onDescriptor: () => () => {},
    onChange: () => () => {}, publishDescriptor: async () => {} } as unknown as RoomSession
  const paths: string[] = [], apply = vi.fn()
  const fetcher: typeof fetch = async url => {
    paths.push(String(url))
    const expiresAt = Math.floor(Date.now() / 1000) + 300
    if (String(url).endsWith('/v1/grants')) return Response.json({ v: 1, endpoint, token: 'a'.repeat(43), expiresAt: expiresAt + 86400 })
    return Response.json({ urls: ['turn:relay.example:3478?transport=udp'], username: `${expiresAt}:${'b'.repeat(24)}`,
      credential: 'a'.repeat(27) + '=', expiresAt, accessExpiresAt: expiresAt + 86400 })
  }
  const broker = new SpryRoom(session, undefined, apply, fetcher)
  try {
    broker.setPairing({ v: 1, endpoint, id: 'c'.repeat(43), secretKey: '01'.repeat(32) })
    await broker.prepare()
    expect(paths).toContain(endpoint + '/v1/grants')
    expect(paths).toContain(endpoint + '/v1/credentials')
    expect(apply).toHaveBeenCalled()
    broker.setPairing(undefined)
    expect(apply).toHaveBeenLastCalledWith([])
  } finally { broker.close() }
})

it('uses an offer received during joining and renews without the paired participant', async () => {
  vi.useFakeTimers()
  const endpoint = 'https://relay.example:3744'
  const offer = { v: 1 as const, endpoint, token: 'a'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  let change: (views: ParticipantView[]) => void = () => {}
  const publish = vi.fn(async () => {})
  const session = { roomId: 'generated-room', call: 'generated-call', descriptor: { spry: offer },
    onDescriptor: (cb: (d: RoomDescriptor) => void) => { cb({ spry: offer } as RoomDescriptor); return () => {} },
    onChange: (cb: typeof change) => { change = cb; return () => {} }, publishDescriptor: publish,
  } as unknown as RoomSession
  const apply = vi.fn(), retained = vi.fn()
  let requests = 0
  const fetcher: typeof fetch = async url => {
    expect(String(url)).toBe(endpoint + '/v1/credentials')
    requests++
    const expiresAt = Math.floor(Date.now() / 1000) + 300
    return Response.json({ urls: ['turn:relay.example:3478?transport=udp'], username: `${expiresAt}:${'b'.repeat(24)}`,
      credential: 'a'.repeat(27) + '=', expiresAt, accessExpiresAt: expiresAt + 86400 })
  }
  const broker = new SpryRoom(session, undefined, apply, fetcher, new Uint8Array(32).fill(1), undefined, retained)
  try {
    await broker.prepare()
    expect(requests).toBe(1)
    expect(apply).toHaveBeenCalledTimes(1)
    const roster = [{ devices: ['generated-a', 'generated-b'] }] as ParticipantView[]
    // The room keeps the offer while its host is away, as a marked copy.
    change(roster)
    await vi.advanceTimersByTimeAsync(1000)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ spry: expect.objectContaining({ endpoint, token: offer.token, relayed: true }) }))
    for (let i = 0; i < 4; i++) change(roster)
    await vi.advanceTimersByTimeAsync(1000)
    expect(publish).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(240000)
    expect(requests).toBe(2)
    expect(apply).toHaveBeenCalledTimes(2)
    expect(retained).toHaveBeenCalled()
    broker.close()
    await vi.advanceTimersByTimeAsync(300000)
    expect(requests).toBe(2)
  } finally { broker.close() }
})

it('uses shared room access when this device’s paired node cannot relay', async () => {
  vi.useFakeTimers()
  const endpoint = 'https://shared.example:3744'
  const offer = { v: 1 as const, endpoint, token: 'a'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const session = { roomId: 'generated-room', call: undefined, descriptor: { spry: offer },
    onDescriptor: (cb: (d: RoomDescriptor) => void) => { cb({ spry: offer } as RoomDescriptor); return () => {} },
    onChange: () => () => {}, publishDescriptor: async () => {},
  } as unknown as RoomSession
  const apply = vi.fn(), paths: string[] = []
  const fetcher: typeof fetch = async url => {
    paths.push(String(url))
    if (String(url).startsWith('https://offline.example')) return new Response('', { status: 503 })
    const expiresAt = Math.floor(Date.now() / 1000) + 300
    return Response.json({ urls: ['turn:shared.example:3478?transport=udp'], username: `${expiresAt}:${'b'.repeat(24)}`,
      credential: 'a'.repeat(27) + '=', expiresAt, accessExpiresAt: expiresAt + 86400 })
  }
  const broker = new SpryRoom(session, { v: 1, endpoint: 'https://offline.example:3744', id: 'b'.repeat(43), secretKey: '01'.repeat(32) }, apply, fetcher)
  try {
    await broker.prepare()
    expect(paths).toContain('https://offline.example:3744/v1/grants')
    expect(paths).toContain(endpoint + '/v1/credentials')
    expect(apply).toHaveBeenCalledWith([expect.objectContaining({ urls: ['turn:shared.example:3478?transport=udp'] })])
  } finally { broker.close() }
})

/** A room with no relay offer yet, and the hook that delivers one later. */
function roomWithoutOffer(): { session: RoomSession; deliver: (offer: SpryOfferLike) => void } {
  let deliver: (offer: SpryOfferLike) => void = () => {}
  const session = { roomId: 'generated-room', call: undefined, descriptor: {},
    onDescriptor: (cb: (d: RoomDescriptor) => void) => { deliver = offer => cb({ spry: offer } as RoomDescriptor); return () => {} },
    onChange: () => () => {}, publishDescriptor: async () => {},
  } as unknown as RoomSession
  return { session, deliver: offer => deliver(offer) }
}
type SpryOfferLike = { v: 1; endpoint: string; token: string; expiresAt: number }
const credentialFetcher = (paths: string[]): typeof fetch => async url => {
  paths.push(String(url))
  const expiresAt = Math.floor(Date.now() / 1000) + 300
  return Response.json({ urls: ['turn:relay.example:3478?transport=udp'], username: `${expiresAt}:${'b'.repeat(24)}`,
    credential: 'a'.repeat(27) + '=', expiresAt, accessExpiresAt: expiresAt + 86400 })
}

it('gives a late room offer priority while awaiting approval without redeeming it, until expiry', async () => {
  vi.useFakeTimers()
  const { session, deliver } = roomWithoutOffer()
  const endpoint = 'https://relay.example:3744'
  const paths: string[] = [], apply = vi.fn()
  const broker = new SpryRoom(session, undefined, apply, credentialFetcher(paths), undefined, undefined, undefined, { mayUse: () => false })
  try {
    expect(broker.hasRoomRelay).toBe(false)
    deliver({ v: 1, endpoint, token: 'a'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 300 })
    expect(broker.hasRoomRelay).toBe(true)
    expect(broker.blocked()?.endpoint).toBe(endpoint)
    await broker.prepare()
    expect(paths).toEqual([])
    expect(apply).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + 300_000)
    expect(broker.hasRoomRelay).toBe(false)
  } finally { broker.close() }
})

it('starts an ordinary call at once in a room with no relay offer, and still takes one that arrives', async () => {
  vi.useFakeTimers()
  const endpoint = 'https://relay.example:3744'
  const { session, deliver } = roomWithoutOffer()
  const apply = vi.fn(), paths: string[] = []
  const broker = new SpryRoom(session, undefined, apply, credentialFetcher(paths))
  try {
    let ready = false
    const opening = broker.prepare().then(() => { ready = true })
    await vi.advanceTimersByTimeAsync(10)
    // Measured: every ordinary call in a room without Spry sat here for 2.5 s
    // before its microphone opened, so the far end heard nothing for 2.5 s.
    expect(ready).toBe(true)
    await opening
    // The offer lands after the call has started, before the call is declared.
    deliver({ v: 1, endpoint, token: 'a'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 86400 })
    await vi.advanceTimersByTimeAsync(10)
    expect(paths).toContain(endpoint + '/v1/credentials')
    expect(apply).toHaveBeenCalledWith([expect.objectContaining({ urls: ['turn:relay.example:3478?transport=udp'] })])
  } finally { broker.close() }
})

it('holds a relay-only call for a relay offer still on its way', async () => {
  vi.useFakeTimers()
  const endpoint = 'https://relay.example:3744'
  const { session, deliver } = roomWithoutOffer()
  const apply = vi.fn(), paths: string[] = []
  const broker = new SpryRoom(session, undefined, apply, credentialFetcher(paths))
  try {
    let ready = false
    const opening = broker.prepare(true).then(() => { ready = true })
    await vi.advanceTimersByTimeAsync(2000)
    expect(ready).toBe(false)
    deliver({ v: 1, endpoint, token: 'a'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 86400 })
    await vi.advanceTimersByTimeAsync(10)
    await opening
    expect(ready).toBe(true)
    // Credentials before the call starts: Hide my IP address cannot go direct.
    expect(apply).toHaveBeenCalledTimes(1)

    // With nothing on offer the wait is still bounded.
    const quiet = roomWithoutOffer()
    const idle = new SpryRoom(quiet.session, undefined, vi.fn(), credentialFetcher([]))
    try {
      let idleReady = false
      const idleOpening = idle.prepare(true).then(() => { idleReady = true })
      await vi.advanceTimersByTimeAsync(2400)
      expect(idleReady).toBe(false)
      await vi.advanceTimersByTimeAsync(100)
      await idleOpening
      expect(idleReady).toBe(true)
    } finally { idle.close() }
  } finally { broker.close() }
})

// ---------------------------------------------------------------------------
// Room-grant sealing: registrar, vouching, retry and the share choice.
// ---------------------------------------------------------------------------
import { getPublicKey } from 'nostr-tools/pure'
import { spryDevicePublicKey } from '../../src/spry-key.js'
import { SHARED_RELAY_UNAVAILABLE } from '../../src/spry.js'
import type { SpryRosterEntry } from '../../src/session.js'
import { SPRY_GRANT_HEADROOM, SPRY_UNSUPPORTED_MS } from './spry-room.js'

const ENDPOINT = 'https://relay.example'
const TOKEN = 't'.repeat(43)
// Hex, as the app's own: a request to end sharing is kept only for real ids.
const ROOM_ID = 'ab'.repeat(32), ME = 'cd'.repeat(32)
const key = (n: number) => getPublicKey(new Uint8Array(32).fill(n))
const deviceSk = new Uint8Array(32).fill(200)
const OWN = spryDevicePublicKey(deviceSk)

interface FakeNode { posts: { path: string; body: Record<string, unknown>; signer: string }[]; sealed: boolean; refuse: Set<string>; status: Partial<Record<string, number[]>>; token: string }
function node(): { state: FakeNode; fetcher: typeof fetch } {
  const state: FakeNode = { posts: [], sealed: false, refuse: new Set(), status: {}, token: TOKEN }
  const fetcher: typeof fetch = async (url, options) => {
    const path = new URL(String(url)).pathname
    const body = JSON.parse(String(options!.body))
    const signer = JSON.parse(atob((options!.headers as Record<string, string>).Authorization.slice(6))).pubkey
    state.posts.push({ path, body, signer })
    const forced = state.status[path]?.shift()
    if (forced) return Response.json({ error: 'forced' }, { status: forced })
    const expiresAt = Math.floor(Date.now() / 1000) + 300
    if (path === '/v1/grants') return Response.json({ v: 1, endpoint: ENDPOINT, token: state.token, expiresAt: expiresAt + 86400 })
    if (path === '/v1/grants/devices') { if (body.seal) state.sealed = true; return Response.json({ v: 1, sealed: state.sealed, enforced: state.sealed, devices: 1 }) }
    if (path === '/v1/grants/vouch') return Response.json({ v: 1, added: body.add.length })
    if (path === '/v1/grants/remove') { state.token = 'n'.repeat(43); state.sealed = false; return Response.json({ removed: true }) }
    if (state.refuse.has(signer)) return Response.json({ error: 'Call access has expired.' }, { status: 403 })
    return Response.json({ urls: ['turn:relay.example:3478?transport=udp'], username: `${expiresAt}:${'b'.repeat(24)}`,
      credential: 'a'.repeat(27) + '=', expiresAt, accessExpiresAt: expiresAt + 86400 })
  }
  return { state, fetcher }
}

function room(rows: SpryRosterEntry[], extra: Partial<{ call: { id: string }; descriptor: RoomDescriptor }> = {}) {
  let change: (views: ParticipantView[]) => void = () => {}
  let descriptorListener: (d: RoomDescriptor) => void = () => {}
  const removed = new Set<string>()
  const published: RoomDescriptor[] = []
  const session = {
    roomId: ROOM_ID, participant: ME, device: getPublicKey(deviceSk), call: extra.call, descriptor: extra.descriptor ?? {}, removed,
    spryRoster: () => rows.filter(row => !removed.has(row.participant)),
    onDescriptor: (cb: typeof descriptorListener) => { descriptorListener = cb; if (extra.descriptor?.spry) cb(extra.descriptor); return () => {} },
    onChange: (cb: typeof change) => { change = cb; return () => {} },
    publishDescriptor: async (d: RoomDescriptor) => { published.push(d) },
  }
  return { session: session as unknown as RoomSession, rows, removed, published, set: session,
    change: () => change(rows.map(row => ({ participant: row.participant, devices: [row.device], tracks: [] })) as ParticipantView[]),
    descriptor: (d: RoomDescriptor) => descriptorListener(d) }
}
const pair = { v: 1 as const, endpoint: ENDPOINT, id: 'c'.repeat(43), secretKey: '03'.repeat(32) }
const me: SpryRosterEntry = { device: 'my-device', participant: ME, spryKey: OWN, agent: false }
const devices = (state: FakeNode) => state.posts.filter(post => post.path === '/v1/grants/devices').map(post => post.body)

it('registers its own key before the first redemption, then present members, sealing only once no old client is present', async () => {
  vi.useFakeTimers()
  const old: SpryRosterEntry = { device: 'old-device', participant: 'old', agent: false }
  const bot: SpryRosterEntry = { device: 'bot-device', participant: 'bot', spryKey: key(9), agent: true }
  const r = room([me, { device: 'guest-device', participant: 'guest', spryKey: key(1), agent: false }, old, bot])
  const { state, fetcher } = node()
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk)
  try {
    await broker.prepare()
    const order = state.posts.map(post => post.path)
    expect(order.indexOf('/v1/grants/devices')).toBeLessThan(order.indexOf('/v1/credentials'))
    expect(devices(state)).toEqual([{ v: 1, pairing: pair.id, grant: TOKEN, add: [OWN, key(1)], remove: [], revision: expect.any(Number) }])
    // The agent's key is not registered: agents redeem no offers.
    expect(JSON.stringify(devices(state))).not.toContain(key(9))
    expect(state.posts.find(post => post.path === '/v1/grants/devices')!.signer).toBe(getPublicKey(Uint8Array.from(Buffer.from(pair.secretKey, 'hex'))))
    // The old client leaves: the next roster change seals, in a request of its own.
    r.rows.splice(r.rows.indexOf(old), 1)
    r.change()
    await vi.advanceTimersByTimeAsync(1100)
    expect(devices(state).at(-1)).toEqual({ v: 1, pairing: pair.id, grant: TOKEN, add: [], remove: [], seal: true, revision: expect.any(Number) })
    const sent = devices(state).length
    r.change(); await vi.advanceTimersByTimeAsync(31_000)
    expect(devices(state).length, 'nothing more to say once sealed').toBe(sent)
  } finally { broker.close() }
})

it('removes a removed participant\'s keys in a request of its own, never a device that merely left', async () => {
  vi.useFakeTimers()
  const r = room([me, { device: 'g1', participant: 'guest', spryKey: key(1), agent: false }, { device: 'l1', participant: 'leaver', spryKey: key(2), agent: false }])
  const { state, fetcher } = node()
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk)
  try {
    await broker.prepare()
    r.rows.splice(2, 1) // the leaver's device lapses
    r.removed.add('guest')
    r.change()
    await vi.advanceTimersByTimeAsync(1100)
    const removals = devices(state).filter(body => (body.remove as string[]).length)
    expect(removals).toEqual([{ v: 1, pairing: pair.id, grant: TOKEN, add: [], remove: [key(1)], revision: expect.any(Number) }])
    expect(JSON.stringify(devices(state))).not.toMatch(new RegExp(`"remove":\\[[^\\]]*${key(2)}`))
  } finally { broker.close() }
})

it.each([200, 409])('does not retry or seal a grant after disconnecting during registration (%s)', async status => {
  const r = room([me, { device: 'g', participant: 'guest', spryKey: key(1), agent: false }])
  const { state, fetcher } = node()
  if (status !== 200) state.status['/v1/grants/devices'] = [status]
  const broker = new SpryRoom(r.session, pair, vi.fn(), async (url, options) => {
    const result = await fetcher(url, options)
    if (String(url).endsWith('/v1/grants/devices')) broker.setPairing(undefined)
    return result
  }, deviceSk)
  try {
    await broker.refresh()
    expect(devices(state)).toHaveLength(1)
    expect(state.sealed).toBe(false)
  } finally { broker.close() }
})

it.each(['/v1/grants', '/v1/credentials'])('ignores a denial from a disconnected pairing at %s', async path => {
  const r = room([me])
  const { state, fetcher } = node()
  state.status[path] = [403]
  const ownFailure = vi.fn()
  const broker = new SpryRoom(r.session, pair, vi.fn(), async (url, options) => {
    const result = await fetcher(url, options)
    if (String(url).endsWith(path)) broker.setPairing(undefined)
    return result
  }, deviceSk, undefined, () => {}, { ownFailure })
  try {
    await broker.refresh()
    expect(state.posts.some(post => post.path === path)).toBe(true)
    expect(ownFailure).not.toHaveBeenCalled()
  } finally { broker.close() }
})

it('registers a returning device when its next announcement gains a Spry key, then removes it even if offline', async () => {
  vi.useFakeTimers()
  const guest: SpryRosterEntry = { device: 'guest-device', participant: 'guest', agent: false }
  const r = room([me, guest])
  const { state, fetcher } = node()
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk)
  try {
    await broker.prepare()
    r.change()
    await vi.advanceTimersByTimeAsync(1100)
    expect(state.sealed).toBe(false)
    r.rows[1] = { ...guest, spryKey: key(3) }
    r.change()
    await vi.advanceTimersByTimeAsync(1100)
    expect(devices(state).flatMap(body => body.add)).toContain(key(3))
    expect(state.sealed).toBe(true)
    r.rows.pop()
    r.change()
    await vi.advanceTimersByTimeAsync(1100)
    expect(devices(state).flatMap(body => body.remove)).not.toContain(key(3))
    r.removed.add('guest')
    r.change()
    await vi.advanceTimersByTimeAsync(1100)
    expect(devices(state).flatMap(body => body.remove)).toContain(key(3))
  } finally { broker.close() }
})

it('keeps a removed member’s keys until the node acknowledges their removal', async () => {
  const r = room([me, { device: 'g', participant: 'guest', spryKey: key(1), agent: false }])
  const { state, fetcher } = node()
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk)
  try {
    await broker.prepare()
    state.status['/v1/grants/devices'] = [503]
    r.removed.add('guest')
    for (let i = 0; i < 3; i++) await broker.refresh()
    const removals = devices(state).map(body => body.remove as string[]).filter(keys => keys.length)
    expect(removals).toEqual([[key(1)], [key(1)]])
  } finally { broker.close() }
})

it('registers at most two keys per participant and stops adding others near the grant\'s limit', async () => {
  const churn = Array.from({ length: 5 }, (_, i) => ({ device: `c${i}`, participant: 'churner', spryKey: key(10 + i), agent: false }))
  const r = room([me, ...churn])
  const { state, fetcher } = node()
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk)
  try {
    await broker.prepare()
    expect(devices(state)[0]!.add).toEqual([OWN, key(10), key(11)])
  } finally { broker.close() }
  const crowd = Array.from({ length: 40 }, (_, i) => ({ device: `p${i}`, participant: `p${i}`, spryKey: key(30 + i), agent: false }))
  const full = node()
  full.fetcher = (async (url, options) => {
    const answer = await node().fetcher(url, options)
    if (String(url).endsWith('/v1/grants/devices')) { full.state.posts.push({ path: '/v1/grants/devices', body: JSON.parse(String(options!.body)), signer: '' }); return Response.json({ v: 1, sealed: false, enforced: false, devices: SPRY_GRANT_HEADROOM }) }
    return answer
  }) as typeof fetch
  const second = new SpryRoom(room([me, ...crowd]).session, pair, vi.fn(), full.fetcher, deviceSk)
  try {
    await second.prepare()
    // First request: own key plus 31 others; the node then reports it is near full.
    expect(devices(full.state).map(body => (body.add as string[]).length).filter(Boolean)).toEqual([32])
  } finally { second.close() }
})

it('decides the seal again whenever an answer says the grant is not sealed', async () => {
  vi.useFakeTimers()
  const r = room([me])
  const { state, fetcher } = node()
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk)
  try {
    await broker.prepare()
    expect(devices(state).filter(body => body.seal)).toHaveLength(1)
    // The node lost the seal (rolled back, or the grant was re-created).
    state.sealed = false
    r.rows.push({ device: 'g', participant: 'guest', spryKey: key(1), agent: false })
    r.change(); await vi.advanceTimersByTimeAsync(1100)
    r.change(); await vi.advanceTimersByTimeAsync(31_000)
    expect(devices(state).filter(body => body.seal)).toHaveLength(2)
  } finally { broker.close() }
})

it('retries a stale revision once and stops asking a node without the paths for an hour', async () => {
  vi.useFakeTimers()
  const r = room([me])
  const { state, fetcher } = node()
  state.status['/v1/grants/devices'] = [409]
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk)
  try {
    await broker.prepare()
    const [first, second] = devices(state)
    expect(second!.revision as number).toBeGreaterThan(first!.revision as number)
    expect(second!.add).toEqual([OWN])
  } finally { broker.close() }
  const missing = node()
  missing.state.status['/v1/grants/devices'] = [404]
  const quiet = new SpryRoom(room([me]).session, pair, vi.fn(), missing.fetcher, deviceSk)
  try {
    await quiet.prepare()
    expect(missing.state.posts.some(post => post.path === '/v1/credentials'), 'a node without the paths still relays').toBe(true)
    await vi.advanceTimersByTimeAsync(SPRY_UNSUPPORTED_MS - 60_000)
    expect(devices(missing.state)).toHaveLength(1)
  } finally { quiet.close() }
})

it('does not vouch without a fresh redemption of its own', async () => {
  vi.useFakeTimers()
  const offer = { v: 1 as const, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const call = { id: 'c'.repeat(32) }
  const r = room([{ ...me, call: call.id }, { device: 'newcomer', participant: 'n', spryKey: key(5), agent: false, call: call.id }], { call, descriptor: { spry: offer } as RoomDescriptor })
  const { state, fetcher } = node()
  state.refuse.add(OWN)
  const broker = new SpryRoom(r.session, undefined, vi.fn(), fetcher, deviceSk, undefined, () => {}, { jitter: () => 10 })
  try {
    await broker.prepare().catch(() => {})
    r.change(); await vi.advanceTimersByTimeAsync(100)
    expect(state.posts.filter(post => post.path === '/v1/grants/vouch')).toHaveLength(0)
  } finally { broker.close() }
})

it('retries a refused redemption at 3, 10 and 30 seconds, and a patient call waits for the first two', async () => {
  vi.useFakeTimers()
  const offer = { v: 1 as const, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const r = room([me], { descriptor: { spry: offer } as RoomDescriptor })
  const { state, fetcher } = node()
  state.refuse.add(OWN)
  const broker = new SpryRoom(r.session, undefined, vi.fn(), fetcher, deviceSk)
  const at = () => state.posts.filter(post => post.path === '/v1/credentials').length
  try {
    const error = await broker.prepare().catch(e => e)
    expect(error.message).toBe(SHARED_RELAY_UNAVAILABLE)
    expect(at()).toBe(1)
    await vi.advanceTimersByTimeAsync(3000); expect(at()).toBe(2)
    await vi.advanceTimersByTimeAsync(10000); expect(at()).toBe(3)
    await vi.advanceTimersByTimeAsync(30000); expect(at()).toBeGreaterThanOrEqual(4)
  } finally { broker.close() }

  const patient = node()
  patient.state.refuse.add(OWN)
  const apply = vi.fn()
  const second = new SpryRoom(room([me], { descriptor: { spry: offer } as RoomDescriptor }).session, undefined, apply, patient.fetcher, deviceSk)
  try {
    const ready = second.prepare(true)
    await vi.advanceTimersByTimeAsync(2000)
    patient.state.refuse.clear() // the owner's app has registered this device
    await vi.advanceTimersByTimeAsync(2000)
    await ready
    expect(apply).toHaveBeenCalled()
  } finally { second.close() }
})

it('holds its own grant where it does not share, registering only itself and publishing nothing of its own', async () => {
  const offer = { v: 1 as const, endpoint: 'https://shared.example', token: 's'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const r = room([me, { device: 'g', participant: 'guest', spryKey: key(1), agent: false }], { descriptor: { spry: offer } as RoomDescriptor })
  const own = node()
  const posts: string[] = []
  const fetcher: typeof fetch = async (url, options) => {
    posts.push(String(url))
    if (String(url).startsWith(ENDPOINT)) return own.fetcher(url, options)
    const res = await node().fetcher(String(url).replace('shared.example', 'relay.example'), options)
    return Response.json({ ...await res.json(), urls: ['turn:shared.example:3478?transport=udp'] })
  }
  const apply = vi.fn()
  const broker = new SpryRoom(r.session, pair, apply, fetcher, deviceSk, undefined, () => {}, { share: false })
  try {
    await broker.prepare(true)
    expect(broker.sharing).toBe(false)
    expect(own.state.posts.map(post => post.path)).toEqual(expect.arrayContaining(['/v1/grants', '/v1/grants/devices', '/v1/credentials']))
    expect(devices(own.state)[0]!.add, 'only its own key: nobody else holds the token').toEqual([OWN])
    expect(posts).toContain('https://shared.example/v1/credentials')
    expect(apply.mock.lastCall![0].map((server: RTCIceServer) => server.urls).flat()).toEqual(expect.arrayContaining(['turn:relay.example:3478?transport=udp']))
    await broker.publish()
    expect(r.published.every(d => d.spry?.token !== TOKEN), 'its own grant never reaches the room').toBe(true)
  } finally { broker.close() }
})

it('turns sharing on with one tap, and off again withdraws the shared grant while keeping a fresh one for itself', async () => {
  const r = room([me, { device: 'g', participant: 'guest', spryKey: key(1), agent: false }])
  const { state, fetcher } = node()
  const apply = vi.fn()
  const broker = new SpryRoom(r.session, pair, apply, fetcher, deviceSk, undefined, () => {}, { share: false })
  try {
    await broker.prepare()
    expect(r.published).toEqual([])
    await broker.setShare(true)
    await broker.refresh(); await broker.publish()
    expect(r.published.at(-1)?.spry?.token).toBe(TOKEN)
    expect(devices(state).some(body => (body.add as string[]).includes(key(1))), 'members registered once shared').toBe(true)
    const count = r.published.length
    expect(await broker.setShare(false), 'the node confirmed at once').toBe('confirmed')
    await broker.refresh()
    const paths = state.posts.map(post => post.path)
    expect(paths.lastIndexOf('/v1/grants')).toBeGreaterThan(paths.indexOf('/v1/grants/remove'))
    expect(state.posts.find(post => post.path === '/v1/grants/remove')!.body).toMatchObject({ pairing: pair.id, grant: TOKEN })
    expect(devices(state).at(-1)?.grant, 'its own key on the fresh grant').toBe('n'.repeat(43))
    expect(apply.mock.lastCall?.[0], 'the withdrawn login was dropped').toHaveLength(1)
    await broker.publish()
    expect(r.published.length, 'neither grant is published once it stops sharing').toBe(count)
    r.descriptor({ spry: { v: 1, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 3600 } } as RoomDescriptor)
    await broker.publish()
    expect(r.published.length, 'nor the withdrawn one taken back from an old descriptor').toBe(count)
  } finally { broker.close() }
})

it.each([403, 503])('handles a renewal response of %s while an earlier login is still live', async status => {
  vi.useFakeTimers()
  const offer = { v: 1 as const, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const r = room([me], { descriptor: { spry: offer } as RoomDescriptor })
  const { state, fetcher } = node()
  const apply = vi.fn()
  const broker = new SpryRoom(r.session, undefined, apply, fetcher, deviceSk)
  try {
    await broker.prepare()
    expect(apply.mock.lastCall?.[0]).toHaveLength(1)
    vi.setSystemTime(Date.now() + 215_000)
    state.status['/v1/credentials'] = [status]
    if (status === 403) {
      await expect(broker.refresh()).rejects.toThrow()
      expect(apply).toHaveBeenLastCalledWith([])
      await broker.refresh()
      expect(apply.mock.lastCall?.[0]).toHaveLength(1)
    } else {
      await broker.refresh()
      expect(apply).toHaveBeenCalledTimes(1)
    }
  } finally { broker.close() }
})

it('vouches once, after a delay, for devices admitted after it, up to two per participant, on a call or not', async () => {
  vi.useFakeTimers()
  const offer = { v: 1 as const, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const r = room([me, { device: 'veteran', participant: 'v', spryKey: key(7), agent: false }], { descriptor: { spry: offer } as RoomDescriptor })
  const { state, fetcher } = node()
  const broker = new SpryRoom(r.session, undefined, vi.fn(), fetcher, deviceSk, undefined, () => {}, { jitter: () => 2000 })
  const vouches = () => state.posts.filter(post => post.path === '/v1/grants/vouch')
  try {
    await broker.prepare()
    r.change(); await vi.advanceTimersByTimeAsync(3000)
    expect(vouches(), 'the veteran was here first').toHaveLength(0)
    r.rows.push({ device: 'n1', participant: 'n', spryKey: key(5), agent: false }, { device: 'n2', participant: 'n', spryKey: key(6), agent: false },
      { device: 'n3', participant: 'n', spryKey: key(8), agent: false }, { device: 'bot', participant: 'b', spryKey: key(9), agent: true })
    r.change()
    await vi.advanceTimersByTimeAsync(1500)
    expect(vouches()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(600)
    r.change(); await vi.advanceTimersByTimeAsync(3000)
    expect(vouches().map(post => post.body.add)).toEqual([[key(5)], [key(6)]])
    expect(vouches().every(post => post.signer === OWN)).toBe(true)
  } finally { broker.close() }
})

it.each(['removed', 'left', 'changed key', 'now an agent', 'consent withdrawn', 'expired'])('rechecks a delayed vouch before sending when %s', async reason => {
  vi.useFakeTimers()
  const offer = { v: 1 as const, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const r = room([me], { descriptor: { spry: offer } as RoomDescriptor })
  const { state, fetcher } = node()
  let allowed = true
  const broker = new SpryRoom(r.session, undefined, vi.fn(), fetcher, deviceSk, undefined, () => {}, { jitter: () => 2000, mayUse: () => allowed })
  try {
    await broker.prepare()
    if (reason === 'expired') vi.setSystemTime(Date.now() + 599_000)
    const guest = { device: 'g', participant: 'guest', spryKey: key(5), agent: false }
    r.rows.push(guest)
    r.change()
    if (reason === 'removed') r.removed.add(guest.participant)
    if (reason === 'left') r.rows.pop()
    if (reason === 'changed key') guest.spryKey = key(6)
    if (reason === 'now an agent') guest.agent = true
    if (reason === 'consent withdrawn') allowed = false
    await vi.advanceTimersByTimeAsync(2100)
    expect(state.posts.some(post => post.path === '/v1/grants/vouch')).toBe(false)
  } finally { broker.close() }
})

it('vouch gated', async () => {
  vi.useFakeTimers()
  const { SpryWithdrawals } = await import('./spry-withdrawals.js')
  const offer = { v: 1 as const, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const r = room([me, { device: 'veteran', participant: 'v', spryKey: key(7), agent: false }], { descriptor: { spry: offer } as RoomDescriptor })
  const { state, fetcher } = node()
  const values = new Map<string, string>()
  const withdrawals = new SpryWithdrawals({ store: { getItem: k => values.get(k) ?? null, setItem: (k, v) => { values.set(k, v) }, removeItem: k => { values.delete(k) } },
    fetch: fetcher, nostr: () => true, current: () => true, node: { grant: () => new Promise(() => {}), remove: () => new Promise(() => {}), devices: () => new Promise(() => {}) } })
  // A request to end sharing this token, kept by this device under some pairing.
  withdrawals.add({ v: 1, participant: ME, room: ROOM_ID, endpoint: ENDPOINT, pairing: 'p'.repeat(43), secret: '05'.repeat(32), offer, reason: 'stop', share: false,
    state: 'withheld', keys: [], revision: 0, createdAt: Date.now(), attempts: 0, nextAt: Date.now() + 3_600_000 })
  const broker = new SpryRoom(r.session, undefined, vi.fn(), fetcher, deviceSk, undefined, () => {}, { jitter: () => 2000, withdrawals })
  const vouches = () => state.posts.filter(post => post.path === '/v1/grants/vouch')
  try {
    await broker.prepare()
    r.change(); await vi.advanceTimersByTimeAsync(3000)
    r.rows.push({ device: 'n1', participant: 'n', spryKey: key(5), agent: false })
    r.change(); await vi.advanceTimersByTimeAsync(3000)
    r.change(); await vi.advanceTimersByTimeAsync(3000)
    expect(vouches(), 'nobody is vouched for on a token under a request').toHaveLength(0)
    await broker.publish()
    expect(r.published.some(d => d.spry?.token === TOKEN), 'nor is it republished').toBe(false)
  } finally { broker.close(); withdrawals.stop() }
})

it('registers waiting guests on a sealed grant before publishing the room offer', async () => {
  vi.useFakeTimers()
  const events: string[] = []
  const r = room([me, { device: 'guest-device', participant: 'guest', spryKey: key(1), agent: false }])
  const origPublish = r.set.publishDescriptor
  r.set.publishDescriptor = async d => {
    events.push(`publish:${d.spry?.token}`)
    return origPublish(d)
  }
  const { fetcher } = node()
  const tracked: typeof fetch = async (url, options) => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/grants/devices') {
      const body = JSON.parse(String(options!.body))
      events.push(`devices:${(body.add as string[]).join(',')}:${body.seal ? 'seal' : ''}`)
    }
    return fetcher(url, options)
  }
  const broker = new SpryRoom(r.session, pair, vi.fn(), tracked, deviceSk)
  try {
    await broker.prepare()
    const regIdx = events.findIndex(e => e.startsWith('devices:') && e.includes(key(1)))
    const pubIdx = events.findIndex(e => e.startsWith('publish:'))
    expect(regIdx).toBeGreaterThanOrEqual(0)
    expect(pubIdx).toBeGreaterThan(regIdx)
  } finally { broker.close() }
})

it('registers a newcomer key before republishing the offer on roster change', async () => {
  vi.useFakeTimers()
  const events: string[] = []
  const r = room([me])
  const origPublish = r.set.publishDescriptor
  r.set.publishDescriptor = async d => {
    events.push(`publish:${d.spry?.token}`)
    return origPublish(d)
  }
  const { fetcher } = node()
  const tracked: typeof fetch = async (url, options) => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/grants/devices') {
      const body = JSON.parse(String(options!.body))
      events.push(`devices:${(body.add as string[]).join(',')}`)
    }
    return fetcher(url, options)
  }
  const broker = new SpryRoom(r.session, pair, vi.fn(), tracked, deviceSk)
  try {
    await broker.prepare()
    events.length = 0
    vi.advanceTimersByTime(1500)
    r.rows.push({ device: 'newcomer-device', participant: 'newcomer', spryKey: key(4), agent: false })
    r.change()
    await vi.advanceTimersByTimeAsync(1100)
    const regIdx = events.findIndex(e => e === `devices:${key(4)}`)
    const pubIdx = events.findIndex(e => e.startsWith('publish:'))
    expect(regIdx).toBeGreaterThanOrEqual(0)
    expect(pubIdx).toBeGreaterThan(regIdx)
  } finally { broker.close() }
})

it('reopens the retry window when a descriptor for the same token arrives after the 60 s window elapsed without a live login', async () => {
  vi.useFakeTimers()
  const offer = { v: 1 as const, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 86400 }
  const call = { id: 'c'.repeat(32) }
  const r = room([me], { call, descriptor: { spry: offer } as RoomDescriptor })
  const { state, fetcher } = node()
  state.refuse.add(OWN)
  const apply = vi.fn()
  const broker = new SpryRoom(r.session, undefined, apply, fetcher, deviceSk)
  const creds = () => state.posts.filter(p => p.path === '/v1/credentials').length
  try {
    await vi.advanceTimersByTimeAsync(10)
    expect(creds()).toBe(1)
    // Exhaust the 3s, 10s, 30s retry window while the host is absent.
    await vi.advanceTimersByTimeAsync(65_000)
    const beforeHost = creds()
    // Host arrives after >60s and republishes the same token; registration lands 1s later.
    r.descriptor({ spry: offer } as RoomDescriptor)
    await vi.advanceTimersByTimeAsync(10)
    expect(creds()).toBe(beforeHost + 1)
    state.refuse.clear()
    await vi.advanceTimersByTimeAsync(3100)
    expect(creds()).toBe(beforeHost + 2)
    expect(apply).toHaveBeenLastCalledWith([expect.objectContaining({ urls: ['turn:relay.example:3478?transport=udp'] })])
  } finally { broker.close() }
})

it('promotes an ordinary room to sharing via adoptOwnership without overriding withdrawals or explicit stops', async () => {
  const r = room([me, { device: 'g', participant: 'guest', spryKey: key(1), agent: false }])
  const { state, fetcher } = node()
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk, undefined, () => {}, { share: false })
  try {
    await broker.prepare()
    expect(broker.sharing).toBe(false)
    expect(r.published).toEqual([])
    expect(broker.adoptOwnership()).toBe(true)
    expect(broker.sharing).toBe(true)
    await broker.refresh()
    expect(devices(state).some(body => (body.add as string[]).includes(key(1)))).toBe(true)
    expect(r.published.at(-1)?.spry?.token).toBe(TOKEN)

    // Stopping explicitly latches off; adoptOwnership must not turn sharing back on.
    expect(await broker.setShare(false)).toBe('confirmed')
    expect(broker.adoptOwnership()).toBe(false)
    expect(broker.sharing).toBe(false)
  } finally { broker.close() }

  // A pending or withheld withdrawal record also prevents adoptOwnership from sharing.
  const { SpryWithdrawals } = await import('./spry-withdrawals.js')
  const values = new Map<string, string>()
  const { fetcher: pendingFetcher } = node()
  const withdrawals = new SpryWithdrawals({
    store: { getItem: k => values.get(k) ?? null, setItem: (k, v) => { values.set(k, v) }, removeItem: k => { values.delete(k) } },
    fetch: pendingFetcher, nostr: () => true, current: () => true,
    node: { grant: () => new Promise(() => {}), remove: () => new Promise(() => {}), devices: () => new Promise(() => {}) },
  })
  const gatedRoom = room([me, { device: 'g', participant: 'guest', spryKey: key(1), agent: false }])
  withdrawals.add({ v: 1, participant: ME, room: ROOM_ID, endpoint: ENDPOINT, pairing: pair.id, secret: pair.secretKey,
    offer: { v: 1, endpoint: ENDPOINT, token: TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 3600 },
    reason: 'stop', share: false, state: 'withheld', keys: [], revision: 0, createdAt: Date.now(), attempts: 0, nextAt: Date.now() + 3_600_000 })
  const gated = new SpryRoom(gatedRoom.session, pair, vi.fn(), pendingFetcher, deviceSk, undefined, () => {}, { share: false, withdrawals })
  try {
    expect(gated.adoptOwnership()).toBe(false)
    expect(gated.sharing).toBe(false)
  } finally { gated.close(); withdrawals.stop() }
})

it('publishes after the 1s throttle when an already-registered guest arrives shortly after the last publication', async () => {
  vi.useFakeTimers()
  const { state, fetcher } = node()
  const r = room([me, { device: 'g', participant: 'guest', spryKey: key(1), agent: false }])
  const broker = new SpryRoom(r.session, pair, vi.fn(), fetcher, deviceSk, undefined, () => {}, { share: true })
  try {
    await broker.refresh()
    expect(devices(state).some(body => (body.add as string[]).includes(key(1)))).toBe(true)
    const before = r.published.length

    // Returning guest (already registered, so registeredNew = false) arrives 200ms after the last publication.
    vi.advanceTimersByTime(200)
    r.rows.push({ device: 'g2', participant: 'guest', spryKey: key(1), agent: false })
    r.change()
    await vi.advanceTimersByTimeAsync(150)
    // Refresh finishes at t=350ms; deferred publication fires once the 1000ms window elapses.
    expect(r.published.length).toBe(before)
    await vi.advanceTimersByTimeAsync(750)
    expect(r.published.length).toBe(before + 1)
  } finally { broker.close(); vi.useRealTimers() }
})
