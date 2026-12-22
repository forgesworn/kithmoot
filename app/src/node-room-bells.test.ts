import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket as NodeWebSocket, WebSocketServer } from 'ws'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'
import { readNodeRoom, signNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { NODE_BELL_HOLDER_LOCK, NODE_BELL_WATCH_CAP, NODE_ROOM_OPEN_LOCK, NodeBellTabs, NodeBellWatch, pickNodeBellRooms, rememberNodeBellPolicy, secondNodeBellUntil } from './node-room-bells.js'
import { memoryDeviceStore } from './device-store.js'
import { nodeRoomTransport } from '../../src/kithmoot-node.js'
import { localIdentity } from '../../src/identity.js'
import { NostrRelayPool } from '../../src/relay-pool.js'
import { deriveRoom } from '../../src/room.js'
import { deriveEpoch, encodeRekeyEvent, generateEpochSecret } from '../../src/epoch.js'
import { callBellListenTags, encodeCallBellEvent, type CallBell } from '../../src/call-bell.js'
import { createDeviceCredential } from '../../src/credential.js'
import { encodeRosterEvent } from '../../src/roster.js'
import type { RosterEntry } from '../../src/types.js'
import { bellOutcome, type BellCaller } from './saved-room-ring.js'
import { KINDS } from '../../src/kinds.js'
import { verifyEventUncached } from '../../src/verify.js'
import { SimRelay, SimTransport } from '../../test/sim-relay.js'

const NOW = 1_900_000_000
const call = { id: '3'.repeat(32), since: NOW - 2 }

/** A recording transport that is not a node's: what a public relay looks like here. */
class RecordingTransport extends SimTransport {
  readonly reqs: Filter[][] = []
  override subscribe(filters: Filter[], onEvent: (event: Event) => void, onEose?: () => void): () => void {
    this.reqs.push(filters)
    return super.subscribe(filters, onEvent, onEose)
  }
}

function room(serviceKey = getPublicKey(generateSecretKey())) {
  const secret = generateSecretKey(), { roomId, roomKey } = deriveRoom(secret), authoritySk = generateSecretKey(), deviceSk = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: roomId, serviceKey, origin: 'https://node.example', now: NOW }), NOW)!
  return { secret, roomId, roomKey, authoritySk, deviceSk, device: getPublicKey(deviceSk), node }
}

const servers: WebSocketServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => { for (const c of server.clients) c.terminate(); server.close(() => resolve()) })
})

/** A node relay in miniature: NIP-42 first, then REQs answered from a SimRelay. */
async function nodeRelay(opts: { refuse?: boolean; closeReq?: string } = {}) {
  const relay = new SimRelay()
  const urls: string[] = [], auths: Event[] = [], reqs: Filter[][] = [], published: unknown[] = []
  let connections = 0
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  servers.push(server)
  server.on('connection', socket => {
    connections++
    const subscriptions = new Map<string, () => void>()
    socket.send(JSON.stringify(['AUTH', 'bells-' + connections]))
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString())
      if (frame[0] === 'AUTH') {
        auths.push(frame[1])
        socket.send(JSON.stringify(['OK', frame[1].id, !opts.refuse && verifyEventUncached(frame[1]), opts.refuse ? 'restricted: no grant' : '']))
      }
      if (frame[0] === 'REQ') {
        reqs.push(frame.slice(2))
        if (opts.closeReq) { socket.send(JSON.stringify(['CLOSED', frame[1], opts.closeReq])); return }
        subscriptions.get(frame[1])?.()
        subscriptions.set(frame[1], relay.subscribe(frame.slice(2), event => socket.send(JSON.stringify(['EVENT', frame[1], event]))))
        socket.send(JSON.stringify(['EOSE', frame[1]]))
      }
      if (frame[0] === 'EVENT') published.push(frame[1])
      if (frame[0] === 'CLOSE') { subscriptions.get(frame[1])?.(); subscriptions.delete(frame[1]) }
    })
    socket.on('close', () => { for (const unsubscribe of subscriptions.values()) unsubscribe() })
  })
  await new Promise<void>(resolve => server.once('listening', resolve))
  const port = (server.address() as { port: number }).port
  class Socket extends NodeWebSocket { constructor(url: string) { urls.push(url); super(`ws://127.0.0.1:${port}`) } }
  return { relay, urls, auths, reqs, published, connections: () => connections, Socket: Socket as unknown as typeof WebSocket }
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('which node rooms get a bell watch', () => {
  /** A room on the node at `origin`, as its signed record names it. */
  const onNode = (origin: string) => readNodeRoom(signNodeRoom({ authoritySk: generateSecretKey(), room: deriveRoom(generateSecretKey()).roomId,
    serviceKey: getPublicKey(generateSecretKey()), origin, now: NOW }), NOW)!

  it('two rooms on one node name the same relay, and rooms on two nodes do not', () => {
    const [a, b, c] = [onNode('https://node.example'), onNode('https://node.example'), onNode('https://other.example')]
    expect(a.room).not.toBe(b.room)
    expect(a.relay).toBe(b.relay)
    expect(a.relay).not.toBe(c.relay)
  })

  it('keeps one room per node: the first in the order given (most recently opened) that may ring', () => {
    const newer = onNode('https://node.example'), older = onNode('https://node.example')
    const asked: string[] = []
    const pick = (rooms: NodeRoomRecord[], eligible: (r: NodeRoomRecord) => boolean = () => true) =>
      pickNodeBellRooms(rooms, r => { asked.push(r.room); return eligible(r) }, r => r.relay)
    expect(pick([newer, older])).toEqual([newer])
    // The older room on that node is not even looked at.
    expect(asked).toEqual([newer.room])
    // The newer one may not ring: the next on the same node takes its place.
    expect(pick([newer, older], r => r !== newer)).toEqual([older])
    // The same on every refresh.
    expect(pick([newer, older])).toEqual(pick([newer, older]))
  })

  it('keeps a room on each of two nodes', () => {
    const here = onNode('https://node.example'), there = onNode('https://other.example'), alsoHere = onNode('https://node.example')
    expect(pickNodeBellRooms([here, alsoHere, there], () => true, r => r.relay)).toEqual([here, there])
  })

  it('still takes no more than eight nodes, and skips a room with no node', () => {
    expect(NODE_BELL_WATCH_CAP).toBe(8)
    const rooms = Array.from({ length: 12 }, (_, i) => i)
    const asked: number[] = []
    const picked = pickNodeBellRooms(rooms, i => { asked.push(i); return i !== 2 }, i => i === 5 ? undefined : `node-${i}`)
    expect(picked).toEqual([0, 1, 3, 4, 6, 7, 8, 9])
    // Rooms past the cap are not even looked at.
    expect(asked).toEqual([0, 1, 2, 3, 4, 6, 7, 8, 9])
    expect(pickNodeBellRooms(rooms, () => false, i => `node-${i}`)).toEqual([])
  })

  it('fills the first slot on each node before using spare slots for second rooms', () => {
    const rooms = ['a1', 'a-muted', 'a-unrecognised', 'a2', 'a3', 'b1', 'b2', 'c1', 'c2']
    const nodeOf = (room: string) => room[0]
    const allowsSecond = (room: string) => nodeOf(room) !== 'b' && room !== 'a-unrecognised'
    const eligible = (room: string) => room !== 'a-muted'
    expect(pickNodeBellRooms(rooms, eligible, nodeOf, { allowsSecond })).toEqual(['a1', 'b1', 'c1', 'a2', 'c2'])
    expect(pickNodeBellRooms(rooms, eligible, nodeOf, { cap: 4, allowsSecond })).toEqual(['a1', 'b1', 'c1', 'a2'])
    expect(pickNodeBellRooms(rooms, eligible, nodeOf, { allowsSecond: room => room !== 'a1' })).not.toContain('a2')
  })
})

it('expires the second-watch policy and isolates it by account and pinned node', () => {
  const store = memoryDeviceStore(), participant = 'a'.repeat(64)
  const node = { origin: 'https://node.example', serviceKey: 'b'.repeat(64) }
  expect(secondNodeBellUntil(store, participant, node, NOW)).toBeUndefined()
  expect(rememberNodeBellPolicy(store, participant, node, true, NOW)).toBe(true)
  expect(rememberNodeBellPolicy(store, participant, node, true, NOW + 1)).toBe(false)
  expect(secondNodeBellUntil(store, participant, node, NOW)).toBe(NOW + 86400)
  expect(secondNodeBellUntil(store, participant, node, NOW + 86400)).toBeUndefined()
  expect(secondNodeBellUntil(store, participant, { ...node, origin: 'https://other.example' }, NOW)).toBeUndefined()
  expect(secondNodeBellUntil(store, participant, { ...node, serviceKey: 'c'.repeat(64) }, NOW)).toBeUndefined()
  expect(secondNodeBellUntil(store, 'd'.repeat(64), node, NOW)).toBeUndefined()
  expect(rememberNodeBellPolicy(store, participant, node, false, NOW)).toBe(true)
  expect(secondNodeBellUntil(store, participant, node, NOW)).toBeUndefined()
})

/**
 * Web Locks as a browser keeps them, for one origin: exclusive and shared
 * modes, a queue in order, abort of a request still waiting, and `query`.
 */
class FakeLocks {
  #held: Array<{ name: string; mode: LockMode }> = []
  #queue: Array<{ name: string; mode: LockMode; grant: () => void }> = []
  request(name: string, ...args: unknown[]): Promise<unknown> {
    const callback = args.at(-1) as (lock: Lock | null) => Promise<unknown>
    const options = (args.length > 1 ? args[0] : {}) as LockOptions
    const mode = options.mode ?? 'exclusive'
    return new Promise((resolve, reject) => {
      const entry = {
        name, mode,
        grant: () => {
          const lock = { name, mode }
          this.#held.push(lock)
          void Promise.resolve().then(() => callback(lock as Lock)).then(resolve, reject).finally(() => {
            this.#held.splice(this.#held.indexOf(lock), 1)
            this.#pump()
          })
        },
      }
      options.signal?.addEventListener('abort', () => {
        const at = this.#queue.indexOf(entry)
        if (at >= 0) { this.#queue.splice(at, 1); reject(new DOMException('aborted', 'AbortError')) }
      }, { once: true })
      this.#queue.push(entry)
      this.#pump()
    })
  }
  async query(): Promise<LockManagerSnapshot> {
    return { held: this.#held.map(l => ({ name: l.name, mode: l.mode })), pending: this.#queue.map(l => ({ name: l.name, mode: l.mode })) }
  }
  #pump(): void {
    for (let i = 0; i < this.#queue.length; i++) {
      const entry = this.#queue[i]!
      const ahead = this.#queue.slice(0, i).filter(e => e.name === entry.name)
      const held = this.#held.filter(l => l.name === entry.name)
      const free = entry.mode === 'shared'
        ? !held.some(l => l.mode === 'exclusive') && !ahead.some(e => e.mode === 'exclusive')
        : held.length === 0 && ahead.length === 0
      if (!free) continue
      this.#queue.splice(i--, 1)
      entry.grant()
    }
  }
}

describe('one tab holds the bells', () => {
  const settle = () => new Promise(resolve => setTimeout(resolve, 30))
  let channelName = 0
  const tabsOn = (locks: FakeLocks, name: string, rereadMs?: number) => {
    let changes = 0
    const tabs = new NodeBellTabs({ locks: locks as unknown as LockManager, channel: () => new BroadcastChannel(name), onChange: () => changes++, ...(rereadMs ? { rereadMs } : {}) })
    return { tabs, changes: () => changes }
  }

  it('the first tab holds; the next holds only when it goes, and is told', async () => {
    const locks = new FakeLocks(), name = `bells-${channelName++}`
    const first = tabsOn(locks, name), second = tabsOn(locks, name)
    try {
      await settle()
      expect(first.tabs.holder).toBe(true)
      expect(first.changes()).toBe(1)
      expect(second.tabs.holder).toBe(false)
      expect(second.changes()).toBe(0)
      expect((await locks.query()).held!.filter(l => l.name === NODE_BELL_HOLDER_LOCK)).toHaveLength(1)
      first.tabs.close()
      await settle()
      expect(first.tabs.holder).toBe(false)
      expect(second.tabs.holder).toBe(true)
      expect(second.changes()).toBe(1)
    } finally { first.tabs.close(); second.tabs.close() }
  })

  it('a browser that refuses the lock leaves the tab holding, as without Web Locks', async () => {
    let changes = 0
    const refusing = { request: () => Promise.reject(new DOMException('refused', 'SecurityError')), query: async () => ({ held: [], pending: [] }) }
    const tabs = new NodeBellTabs({ locks: refusing as unknown as LockManager, onChange: () => changes++ })
    await settle()
    expect(tabs.holder).toBe(true)
    expect(changes).toBe(1)
    tabs.close()
  })

  it('without Web Locks the tab holds, as if alone', () => {
    const tabs = new NodeBellTabs({ onChange: () => {} })
    expect(tabs.holder).toBe(true)
    tabs.setOpen(['a'.repeat(64)])
    expect(tabs.openElsewhere('a'.repeat(64))).toBe(false)
    tabs.close()
  })

  it('the holder learns which node rooms another tab has open, and when it lets them go', async () => {
    const locks = new FakeLocks(), name = `bells-${channelName++}`
    const holder = tabsOn(locks, name, 50), other = tabsOn(locks, name)
    const room = 'a'.repeat(64), mine = 'b'.repeat(64)
    try {
      await settle()
      expect(holder.tabs.holder).toBe(true)
      other.tabs.setOpen([room])
      await settle()
      expect(holder.tabs.openElsewhere(room)).toBe(true)
      expect(holder.changes()).toBeGreaterThan(1)
      expect((await locks.query()).held!.map(l => l.name)).toContain(NODE_ROOM_OPEN_LOCK + room)
      // The holder's own open room is its own business, not another tab's.
      holder.tabs.setOpen([mine])
      await settle()
      expect(holder.tabs.openElsewhere(mine)).toBe(false)
      other.tabs.setOpen([])
      await settle()
      expect(holder.tabs.openElsewhere(room)).toBe(false)
      // A tab that goes without a word takes its open rooms with it: the
      // holder sees so at its next read.
      other.tabs.setOpen([room])
      await settle()
      expect(holder.tabs.openElsewhere(room)).toBe(true)
      const before = holder.changes()
      other.tabs.close()
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(holder.tabs.openElsewhere(room)).toBe(false)
      expect(holder.changes()).toBeGreaterThan(before)
    } finally { holder.tabs.close(); other.tabs.close() }
  })
})

describe('a node room\'s bells go to its own node only', () => {
  it('receives both selected rooms\' bells over separate authenticated sockets on one opted-in node', async () => {
    const a = room(), b = room(a.node.serviceKey), relay = await nodeRelay()
    const store = memoryDeviceStore(), participant = getPublicKey(generateSecretKey())
    rememberNodeBellPolicy(store, participant, a.node, true, NOW)
    const picked = pickNodeBellRooms([a, b], () => true, r => r.node.relay, {
      allowsSecond: r => secondNodeBellUntil(store, participant, r.node, NOW) !== undefined,
    })
    const heard = new Map<string, string[]>()
    const watches = picked.map(r => new NodeBellWatch({
      node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW,
      onBell: bell => heard.set(r.roomId, [...heard.get(r.roomId) ?? [], bell.device]),
      websocketImplementation: relay.Socket,
    }))
    try {
      await until(() => relay.reqs.length === 2)
      expect(relay.connections()).toBe(2)
      expect(relay.auths.map(event => event.pubkey).sort()).toEqual([a.device, b.device].sort())
      const callers = [generateSecretKey(), generateSecretKey()]
      for (const [i, r] of [a, b].entries()) {
        relay.relay.publish(encodeCallBellEvent({ roomId: r.roomId, key: r.roomKey, deviceSk: callers[i]!, state: 'start', call, createdAt: NOW }))
      }
      await until(() => heard.size === 2)
      expect(heard.get(a.roomId)).toEqual([getPublicKey(callers[0]!)])
      expect(heard.get(b.roomId)).toEqual([getPublicKey(callers[1]!)])
      expect(relay.urls).toEqual([a.node.relay, a.node.relay])
      expect(relay.published).toEqual([])
    } finally { for (const watch of watches) watch.close() }
  })

  it('refuses a public relay transport before a single REQ: no bell tag reaches it', () => {
    const r = room()
    const publicRelay = new RecordingTransport(new SimRelay())
    expect(() => new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW, onBell: () => {},
      openTransport: () => publicRelay })).toThrow('pinned, authenticated relay transport')
    expect(publicRelay.reqs).toEqual([])
    // A real public relay pool, never dialled, is refused the same way.
    const pool = new NostrRelayPool(['wss://relay.example'], undefined, { websocketImplementation: class { constructor() { throw Error('dialled') } } as unknown as typeof WebSocket })
    expect(() => new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW, onBell: () => {},
      openTransport: () => pool })).toThrow('pinned, authenticated relay transport')
    pool.close()
  })

  it('refuses the node\'s transport signed in as another device, or for another node record', () => {
    const r = room(), other = room()
    const opened: Array<{ close(): void }> = []
    const as = (node: NodeRoomRecord, sk: Uint8Array) => () => { const t = nodeRoomTransport(node, localIdentity(sk), 'room', { now: () => NOW }); opened.push(t); return t }
    expect(() => new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW, onBell: () => {},
      openTransport: as(r.node, generateSecretKey()) })).toThrow('pinned, authenticated relay transport')
    expect(() => new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW, onBell: () => {},
      openTransport: as(other.node, r.deviceSk) })).toThrow('pinned, authenticated relay transport')
    for (const t of opened) t.close()
  })

  it('opens nothing when it may not: the node is never dialled', async () => {
    const r = room(), node = await nodeRelay()
    expect(() => new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => false, now: () => NOW, onBell: () => {},
      websocketImplementation: node.Socket })).toThrow()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(node.urls).toEqual([])
  })

  it('dials only the room\'s node, signs in as this device for the room, asks for presence, bells and rekeys, and publishes nothing', async () => {
    const r = room(), node = await nodeRelay()
    const heard: CallBell[] = []
    const deviceSk = r.deviceSk.slice()
    const watch = new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk, allowed: () => true, now: () => NOW,
      onBell: bell => heard.push(bell), websocketImplementation: node.Socket })
    try {
      await until(() => node.reqs.length > 0)
      expect(new Set(node.urls)).toEqual(new Set([r.node.relay]))
      expect(node.auths).toHaveLength(1)
      expect(node.auths[0]!.pubkey).toBe(r.device)
      expect(node.auths[0]!.tags).toEqual(expect.arrayContaining([['room', r.roomId], ['mode', 'room']]))
      expect(watch.device).toBe(r.device)
      // The list watch's REQ for a public room, and no chat.
      for (const req of node.reqs) for (const filter of req) expect([[KINDS.ROSTER], [KINDS.ROOM_REKEY, KINDS.ROOM_REKEY_SHARD], [KINDS.CALL_BELL]]).toContainEqual(filter.kinds)
      expect(node.reqs[0]).toEqual([
        { kinds: [KINDS.ROSTER], '#d': [r.roomId] },
        { kinds: [KINDS.ROOM_REKEY, KINDS.ROOM_REKEY_SHARD], '#d': [r.roomId], authors: [r.node.authority] },
        { kinds: [KINDS.CALL_BELL], '#d': callBellListenTags(r.roomKey, NOW) },
      ])

      const bob = generateSecretKey()
      node.relay.publish(encodeCallBellEvent({ roomId: r.roomId, key: r.roomKey, deviceSk: bob, state: 'start', call, createdAt: NOW }))
      await until(() => heard.length > 0)
      expect(heard[0]).toMatchObject({ state: 'start', device: getPublicKey(bob), call })
      expect(node.published).toEqual([])
    } finally { watch.close() }
    // The caller's key is its own; the watch wiped only its copy.
    expect(deviceSk).toEqual(r.deviceSk)
    expect(watch.closed).toBe(true)
    expect(watch.bellTags()).toEqual([])
  })

  it('puts a bell without a credential to whoever presence says owns the device that rang', async () => {
    const r = room(), node = await nodeRelay()
    // This person's own phone, an app that attaches no credential to its bells, and Bob.
    const selfSk = generateSecretKey(), self = getPublicKey(selfSk), bobSk = generateSecretKey()
    const device = async (participantSk: Uint8Array, name: string) => {
      const deviceSk = generateSecretKey()
      const credential = await createDeviceCredential({ identity: localIdentity(participantSk), devicePubkey: getPublicKey(deviceSk), roomId: r.roomId, expiresAt: NOW + 3600 })
      const entry: RosterEntry = { participant: getPublicKey(participantSk), device: getPublicKey(deviceSk), credential, name, tracks: [], claims: {}, updatedAt: NOW }
      return { deviceSk, presence: () => encodeRosterEvent(entry, { roomId: r.roomId, roomKey: r.roomKey, deviceSk }) }
    }
    const phone = await device(selfSk, 'Me'), bob = await device(bobSk, 'Bob')
    const heard: Array<{ bell: CallBell; owner?: BellCaller }> = []
    const watch = new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW,
      onBell: (bell, owner) => heard.push({ bell, ...(owner ? { owner } : {}) }), websocketImplementation: node.Socket })
    const ring = (from: { deviceSk: Uint8Array }, state: 'start' | 'answer') =>
      node.relay.publish(encodeCallBellEvent({ roomId: r.roomId, key: r.roomKey, deviceSk: from.deviceSk, state, call, createdAt: NOW }))
    const outcome = (i: number) => bellOutcome(heard[i]!.bell, { device: watch.device, participant: self }, heard[i]!.owner)
    try {
      await until(() => node.reqs.length > 0)
      node.relay.publish(phone.presence())
      node.relay.publish(bob.presence())
      // Started on this person's own phone: not a ring here.
      ring(phone, 'start')
      await until(() => heard.length === 1)
      expect(heard[0]!.owner).toEqual({ participant: self, name: 'Me' })
      expect(outcome(0)).toEqual({ type: 'ignore', reason: 'own-person' })
      // Answered on the phone: the ring here stops, as answered elsewhere.
      ring(phone, 'answer')
      await until(() => heard.length === 2)
      expect(outcome(1)).toEqual({ type: 'answered-elsewhere', callId: call.id })
      // Bob's call rings, with his name.
      ring(bob, 'start')
      await until(() => heard.length === 3)
      expect(heard[2]!.owner).toEqual({ participant: getPublicKey(bobSk), name: 'Bob' })
      expect(outcome(2)).toEqual({ type: 'ring', callId: call.id, since: call.since, caller: { participant: getPublicKey(bobSk), name: 'Bob' } })
      expect(node.published).toEqual([])
    } finally { watch.close() }
  })

  it('follows a rekey with this device\'s copy, and asks for the new epoch\'s tags', async () => {
    const r = room(), node = await nodeRelay()
    const moved: number[] = []
    const watch = new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW, onBell: () => {},
      onEpoch: m => moved.push(m.epoch.epoch), websocketImplementation: node.Socket })
    try {
      await until(() => node.reqs.length > 0)
      const next = { epoch: 1, secret: generateEpochSecret() }
      node.relay.publish(encodeRekeyEvent({ roomId: r.roomId, authoritySk: r.authoritySk, current: { epoch: 0, id: r.roomId, key: r.roomKey }, next,
        recipients: [r.device], removed: [], commit: true, now: NOW - 10 }))
      await until(() => moved.length > 0)
      expect(moved).toEqual([1])
      expect(watch.epoch).toBe(1)
      const tags = callBellListenTags(deriveEpoch(next).key, NOW)
      expect(watch.bellTags()).toEqual(tags)
      await until(() => node.reqs.some(req => req.some(f => JSON.stringify(f['#d']) === JSON.stringify(tags))))
    } finally { watch.close() }
  })

  it('stops asking for bells when a rekey leaves this device out', async () => {
    const r = room(), node = await nodeRelay()
    let unreachable = 0
    const watch = new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW, onBell: () => {},
      onUnreachable: () => unreachable++, websocketImplementation: node.Socket })
    try {
      await until(() => node.reqs.length > 0)
      node.relay.publish(encodeRekeyEvent({ roomId: r.roomId, authoritySk: r.authoritySk, current: { epoch: 0, id: r.roomId, key: r.roomKey },
        next: { epoch: 1, secret: generateEpochSecret() }, recipients: [getPublicKey(generateSecretKey())], removed: [], commit: true, now: NOW - 10 }))
      await until(() => unreachable > 0)
      expect(watch.bellTags()).toEqual([])
      expect(watch.epoch).toBe(0)
    } finally { watch.close() }
  })

  it('closes for good when the node refuses the sign-in, and does not dial again', async () => {
    const r = room(), node = await nodeRelay({ refuse: true })
    let refused = 0
    const watch = new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW, onBell: () => {},
      onRefused: () => refused++, refusalCheckMs: 20, websocketImplementation: node.Socket })
    await until(() => refused > 0)
    expect(watch.refused).toBe(true)
    expect(watch.closed).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(node.connections()).toBe(1)
    expect(node.reqs).toEqual([])
    expect(refused).toBe(1)
  })

  it('closes for good when the node signs it in and then refuses the REQ', async () => {
    const r = room(), node = await nodeRelay({ closeReq: 'restricted: no grant for this room' })
    let refused = 0
    const watch = new NodeBellWatch({ node: r.node, roomKey: r.roomKey, deviceSk: r.deviceSk, allowed: () => true, now: () => NOW, onBell: () => {},
      onRefused: () => refused++, refusalCheckMs: 20, websocketImplementation: node.Socket })
    await until(() => refused > 0)
    expect(watch.refused).toBe(true)
    expect(watch.closed).toBe(true)
    const asked = node.reqs.length
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(node.reqs).toHaveLength(asked)
    expect(node.connections()).toBe(1)
  })
})
