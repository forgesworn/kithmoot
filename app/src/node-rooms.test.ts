import { describe, expect, it } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'
import { signNodeRoom, readNodeRoom } from '@forgesworn/fold-kit/node-room'
import { buildGrant, buildReset, buildRevocation, parseGroupEvent } from '../../src/group-grants.js'
import { pendingNodeRoomClose, prepareNodeRoomClose } from '../../src/node-room-close.js'
import { memoryDeviceStore } from './device-store.js'
import { deriveRoom } from '../../src/room.js'
import { localIdentity } from '../../src/identity.js'
import { createBrowserNodeRoom } from './node-room-runtime.js'
import { NODE_PAIR_PREFIX, NODE_DEVICE_PREFIX, NODE_ROOM_PREFIX, NODE_ACCESS_PREFIX, NODE_KEEPER_PREFIX, NODE_PENDING_CLOSE_PREFIX,
  loadPairedNode, storePairedNode, unpairNode, nodeDeviceKeyFor, loadNodeRoom, storeNodeRoom, nodeCloseStore,
  nodeCloseReferences, forgetNodeCloseReference, forgetNodeRoom, adoptSharedNodeAuthority, readNodeKeeperLists, holdsNodeRoom, nodeGrantHeld, type BrowserNodeRoom } from './node-rooms.js'
import { keepSharedOwner, loadSharedOwner } from './room-owner-share.js'

const NOW = 1_900_000_000
function fixture() {
  const store = memoryDeviceStore(), authoritySk = generateSecretKey(), participant = getPublicKey(generateSecretKey()), secret = generateSecretKey(), room = deriveRoom(secret).roomId
  const node = readNodeRoom(signNodeRoom({ authoritySk, room, serviceKey: getPublicKey(generateSecretKey()), origin: 'https://node.example', now: NOW }), NOW)!
  const deviceSk = nodeDeviceKeyFor(store, participant, room)
  const grant = buildGrant({ authoritySk, roomId: room, device: getPublicKey(deviceSk), server: 'node.example', scopes: ['turn', 'relay-read', 'relay-write'],
    grantId: '01'.repeat(16), createdAt: NOW, expiration: NOW + 30 * 86400 })
  const state: BrowserNodeRoom = { node, participant, secret, deviceSk, authoritySk, grant, phase: 'active', epochHint: 0, startsAt: NOW, name: 'Room' }
  const pair = { v: 1 as const, origin: node.origin, serviceKey: node.serviceKey, owner: participant }
  return { store, participant, secret, authoritySk, room, node, deviceSk, grant, state, pair }
}
describe('browser node custody', () => {
  it('leaves the live admission circle out of saved guest rooms', () => {
    const f = fixture(), admittedCircle = { id: 'ab'.repeat(32), size: 8 }
    storeNodeRoom(f.store, { ...f.state, authoritySk: undefined, admittedCircle }, NOW)
    expect(f.store.keys().map(key => f.store.get(key)).join('')).not.toContain(admittedCircle.id)
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)).not.toHaveProperty('admittedCircle')
  })
  it('gives an owner key shared by another of the account\'s devices to the moved room it opens, with its members and removals', () => {
    const f = fixture(), member = getPublicKey(generateSecretKey()), removed = getPublicKey(generateSecretKey())
    storeNodeRoom(f.store, { ...f.state, authoritySk: undefined }, NOW)
    expect(adoptSharedNodeAuthority(f.store, f.participant, NOW)).toEqual([])
    keepSharedOwner(f.store, f.participant, f.room, { key: bytesToHex(f.authoritySk), members: [member, removed], removed: [removed] })
    expect(adoptSharedNodeAuthority(f.store, f.participant, NOW)).toEqual([f.room])
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)?.authoritySk).toEqual(f.authoritySk)
    expect(readNodeKeeperLists(f.store, f.participant, f.room)).toEqual({ members: [f.participant, member], removed: [removed] })
    // Kept once: a second pass changes nothing.
    expect(adoptSharedNodeAuthority(f.store, f.participant, NOW)).toEqual([])
    forgetNodeRoom(f.store, f.room)
    expect(loadSharedOwner(f.store, f.participant, f.room)).toBeUndefined()
  })
  it('never gives a moved room a shared key that is not its owner', () => {
    const f = fixture()
    storeNodeRoom(f.store, { ...f.state, authoritySk: undefined }, NOW)
    keepSharedOwner(f.store, f.participant, f.room, { key: bytesToHex(generateSecretKey()), members: [], removed: [] })
    expect(adoptSharedNodeAuthority(f.store, f.participant, NOW)).toEqual([])
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)?.authoritySk).toBeUndefined()
    expect(readNodeKeeperLists(f.store, f.participant, f.room)).toBeUndefined()
  })
  it('retains custom node TURN ports through account restore and signs them into a recoverable new room', async () => {
    const f = fixture(), owner = localIdentity(generateSecretKey()), pair = { ...f.pair, owner: owner.pubkey, turnPorts: { udpTcp: 34790, tls: 53499 } }
    storePairedNode(f.store, owner.pubkey, pair)
    const restored = loadPairedNode(f.store, owner.pubkey)!
    expect(restored).toEqual(pair)
    let prepared: BrowserNodeRoom | undefined
    await expect(createBrowserNodeRoom(f.store, restored, owner, { now: () => NOW, allowed: () => false,
      prepared: state => { prepared = state } })).rejects.toThrow()
    expect(prepared?.node.turnPorts).toEqual(pair.turnPorts)
    expect(loadNodeRoom(f.store, owner.pubkey, prepared!.node.room, NOW)?.node.turnPorts).toEqual(pair.turnPorts)
    expect(prepared?.phase).toBe('creating')
  })
  it('refuses damaged saved TURN port profiles instead of restoring them as default ports', () => {
    const f = fixture(), key = NODE_PAIR_PREFIX + f.participant
    for (const turnPorts of [null, { udpTcp: 443, tls: 53499 }, { udpTcp: 34790, tls: 34790 }, { udpTcp: 34790, tls: 53499, extra: 1 }]) {
      const raw = JSON.stringify({ ...f.pair, turnPorts }); f.store.set(key, raw)
      expect(loadPairedNode(f.store, f.participant)).toBeUndefined()
      expect(f.store.get(key)).toBe(raw)
    }
  })
  it('stores only public pairing fields for the matching account and unpairs without changing hosted rooms', () => {
    const f = fixture(), other = getPublicKey(generateSecretKey())
    const withCode = { ...f.pair, code: 'pairing code must never be saved' }
    storePairedNode(f.store, f.participant, withCode); storeNodeRoom(f.store, f.state, NOW)
    expect(loadPairedNode(f.store, f.participant)).toEqual(f.pair)
    expect(loadPairedNode(f.store, other)).toBeUndefined()
    expect(f.store.keys().map(key => f.store.get(key)).join('')).not.toContain(withCode.code)
    expect(() => storePairedNode(f.store, other, f.pair)).toThrow('another account')
    unpairNode(f.store, f.participant)
    expect(loadPairedNode(f.store, f.participant)).toBeUndefined(); expect(loadNodeRoom(f.store, f.participant, f.room, NOW)?.secret).toEqual(f.secret)
  })
  it('keeps different room device keys for different accounts and refuses a damaged key without replacing it', () => {
    const f = fixture(), other = getPublicKey(generateSecretKey())
    expect(nodeDeviceKeyFor(f.store, f.participant, f.room)).toEqual(f.deviceSk)
    expect(nodeDeviceKeyFor(f.store, other, f.room)).not.toEqual(f.deviceSk)
    const key = NODE_DEVICE_PREFIX + f.participant + '.' + f.room
    f.store.set(key, '00'.repeat(32))
    expect(() => nodeDeviceKeyFor(f.store, f.participant, f.room)).toThrow('cannot be read')
    expect(f.store.get(key)).toBe('00'.repeat(32))
  })
  it('persists keeper creation before a grant exists, but never treats it as active membership', () => {
    const f = fixture(), creating: BrowserNodeRoom = { ...f.state, phase: 'creating', grant: undefined }
    storeNodeRoom(f.store, creating, NOW)
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)).toMatchObject({ phase: 'creating' })
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)?.grant).toBeUndefined()
    expect(() => storeNodeRoom(f.store, { ...creating, authoritySk: undefined }, NOW)).toThrow('could not be saved')
    expect(() => storeNodeRoom(f.store, { ...creating, phase: 'active' }, NOW)).toThrow('could not be saved')
    storeNodeRoom(f.store, f.state, NOW)
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)).toMatchObject({ phase: 'active', node: { room: f.room } })
  })
  it('keeps the approved roster on a pending Veil room and rejects a damaged or downgraded room record', () => {
    const f = fixture()
    const node = readNodeRoom(signNodeRoom({ authoritySk: f.authoritySk, room: f.room, serviceKey: f.node.serviceKey,
      origin: f.node.origin, now: NOW, endsAt: NOW + 3600 }), NOW)!
    const veil = { startsAt: NOW, members: [getPublicKey(generateSecretKey()), getPublicKey(generateSecretKey())].sort() }
    const key = NODE_ROOM_PREFIX + f.participant + '.' + f.room
    storeNodeRoom(f.store, { ...f.state, node, phase: 'creating', grant: undefined, veil }, NOW)
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)?.veil).toEqual(veil)
    const raw = JSON.parse(f.store.get(key)!)
    expect(raw.v).toBe(2)
    f.store.set(key, JSON.stringify({ ...raw, v: 1 }))
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)).toBeUndefined()
    f.store.set(key, JSON.stringify({ ...raw, veil: undefined }))
    expect(loadNodeRoom(f.store, f.participant, f.room, NOW)).toBeUndefined()
  })
  it('revalidates room secrets, authority keys, device grants and descriptor signatures on restore', () => {
    const f = fixture(); storeNodeRoom(f.store, f.state, NOW)
    const key = NODE_ROOM_PREFIX + f.participant + '.' + f.room, saved = JSON.parse(f.store.get(key)!)
    expect(loadNodeRoom(f.store, getPublicKey(generateSecretKey()), f.room, NOW)).toBeUndefined()
    for (const change of [{ secret: bytesToHex(generateSecretKey()) }, { authoritySk: bytesToHex(generateSecretKey()) },
      { node: { ...saved.node, content: saved.node.content + 'x' } }, { grant: finalizeEvent({ ...f.grant, created_at: NOW + 1 }, generateSecretKey()) }]) {
      f.store.set(key, JSON.stringify({ ...saved, ...change }))
      expect(loadNodeRoom(f.store, f.participant, f.room, NOW)).toBeUndefined()
    }
    f.store.set(key, JSON.stringify(saved)); expect(loadNodeRoom(f.store, f.participant, f.room, NOW)?.secret).toEqual(f.secret)
  })
  it('separates the public completion reference from room-private pending closure and wipes every local account copy', async () => {
    const f = fixture(), other = getPublicKey(generateSecretKey()); storePairedNode(f.store, f.participant, f.pair); storeNodeRoom(f.store, f.state, NOW)
    nodeDeviceKeyFor(f.store, other, f.room)
    const instruction = prepareNodeRoomClose({ node: f.node, authoritySk: f.authoritySk, roomSecret: f.secret, current: { epoch: 0, secret: f.secret }, now: NOW })
    const pending = pendingNodeRoomClose(f.pair, f.node, instruction, NOW), store = nodeCloseStore(f.store)
    await store.stage(pending)
    for (const prefix of [NODE_ACCESS_PREFIX, NODE_KEEPER_PREFIX]) f.store.set(prefix + f.participant + '.' + f.room, 'private room state')
    expect(f.store.keys().some(key => key.startsWith(NODE_PENDING_CLOSE_PREFIX))).toBe(true)
    forgetNodeRoom(f.store, f.room)
    expect(f.store.keys().some(key => key.endsWith('.' + f.room))).toBe(false)
    expect(loadPairedNode(f.store, f.participant)).toEqual(f.pair)
    expect(nodeCloseReferences(f.store, f.participant)).toEqual([pending.reference])
    expect(nodeCloseReferences(f.store, other)).toEqual([])
    expect(JSON.stringify(nodeCloseReferences(f.store, f.participant))).not.toContain(f.room)
    forgetNodeCloseReference(f.store, f.participant, instruction.operation)
    expect(nodeCloseReferences(f.store, f.participant)).toEqual([])
  })
})

describe('nodeGrantHeld', () => {
  const journal = (f: ReturnType<typeof fixture>, events: unknown[], extra: object = {}) =>
    f.store.set(NODE_ACCESS_PREFIX + f.participant + '.' + f.room, JSON.stringify({ v: 1, descriptor: f.node.event.id, device: getPublicKey(f.deviceSk), grants: { events, acknowledged: [] }, ...extra }))
  const parsedGrant = (f: ReturnType<typeof fixture>) => {
    const parsed = parseGroupEvent(f.grant)
    if (!parsed.ok || parsed.parsed.type !== 'grant') throw Error('fixture grant')
    return parsed.parsed
  }

  it('an active record whose grant has not ended holds one, with or without a journal', () => {
    const f = fixture()
    expect(nodeGrantHeld(f.store, f.state, NOW)).toBe(true)
    journal(f, [f.grant])
    expect(nodeGrantHeld(f.store, f.state, NOW)).toBe(true)
  })
  it('can ring on a renewal after the original grant expires, until the renewal ends or is withdrawn', () => {
    const f = fixture(), original = parsedGrant(f), at = original.expiration
    const event = buildGrant({ authoritySk: f.authoritySk, roomId: f.room, device: original.device, server: original.server,
      scopes: original.scopes, grantId: original.grantId, createdAt: at - 86400, expiration: at + 86400 })
    const renewal = parseGroupEvent(event)
    if (!renewal.ok || renewal.parsed.type !== 'grant') throw Error('fixture')
    journal(f, [event])
    expect(nodeGrantHeld(f.store, f.state, at)).toBe(true)
    expect(nodeGrantHeld(f.store, f.state, at + 86400)).toBe(false)
    expect(nodeGrantHeld(f.store, { ...f.state, grant: { ...f.grant, content: 'changed' } }, at)).toBe(false)
    journal(f, [event, buildRevocation(renewal.parsed, f.authoritySk, at)])
    expect(nodeGrantHeld(f.store, f.state, at)).toBe(false)
    journal(f, [event, buildReset({ authoritySk: f.authoritySk, roomId: f.room, server: original.server, createdAt: at })])
    expect(nodeGrantHeld(f.store, f.state, at)).toBe(false)
    journal(f, [event], { closure: {} })
    expect(nodeGrantHeld(f.store, f.state, at)).toBe(false)
  })
  it('nothing is held before enrolment, after the grant ends, or after the node record ends', () => {
    const f = fixture()
    expect(nodeGrantHeld(f.store, { ...f.state, phase: 'creating' }, NOW)).toBe(false)
    expect(nodeGrantHeld(f.store, { ...f.state, grant: undefined }, NOW)).toBe(false)
    expect(nodeGrantHeld(f.store, f.state, NOW + 30 * 86400)).toBe(false)
    // A grant for another device is not this device's.
    const other = buildGrant({ authoritySk: f.authoritySk, roomId: f.room, device: getPublicKey(generateSecretKey()), server: 'node.example', scopes: ['turn', 'relay-read', 'relay-write'],
      grantId: '02'.repeat(16), createdAt: NOW, expiration: NOW + 86400 })
    expect(nodeGrantHeld(f.store, { ...f.state, grant: other }, NOW)).toBe(false)
  })
  it('a revocation, reset or closure the journal carries wins over the record\'s copy', () => {
    const f = fixture()
    journal(f, [f.grant, buildRevocation(parsedGrant(f), f.authoritySk, NOW + 1)])
    expect(nodeGrantHeld(f.store, f.state, NOW + 2)).toBe(false)
    journal(f, [f.grant, buildReset({ authoritySk: f.authoritySk, roomId: f.room, server: 'node.example', createdAt: NOW + 1 })])
    expect(nodeGrantHeld(f.store, f.state, NOW + 2)).toBe(false)
    journal(f, [f.grant], { closure: { kind: 27543 } })
    expect(nodeGrantHeld(f.store, f.state, NOW)).toBe(false)
  })
  it('a journal for another node record or device, or one that does not read, holds nothing', () => {
    const f = fixture()
    journal(f, [f.grant], { descriptor: '00'.repeat(32) })
    expect(nodeGrantHeld(f.store, f.state, NOW)).toBe(false)
    journal(f, [f.grant], { device: getPublicKey(generateSecretKey()) })
    expect(nodeGrantHeld(f.store, f.state, NOW)).toBe(false)
    f.store.set(NODE_ACCESS_PREFIX + f.participant + '.' + f.room, 'not json')
    expect(nodeGrantHeld(f.store, f.state, NOW)).toBe(false)
  })
})

describe('holdsNodeRoom', () => {
  it('says a room is on a node from its stored record alone, under any identity, and nothing else', () => {
    const store = memoryDeviceStore()
    const room = 'a'.repeat(64), other = 'b'.repeat(64), participant = 'c'.repeat(64)
    expect(holdsNodeRoom(store, room)).toBe(false)
    store.set(NODE_ROOM_PREFIX + participant + '.' + room, '{}')
    expect(holdsNodeRoom(store, room)).toBe(true)
    expect(holdsNodeRoom(store, other)).toBe(false)
    expect(holdsNodeRoom(store, 'not-a-room')).toBe(false)
  })
})
