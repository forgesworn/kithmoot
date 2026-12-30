import { describe, it, expect, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { encrypt, decrypt, getConversationKey } from 'nostr-tools/nip44'
import type { SignetSigner } from 'signet-login'
import type { RelayTransport } from '../../src/relay-pool.js'
import { encodeJoinUrl, generateRoomSecret, deriveRoom } from '../../src/room.js'
import { memoryDeviceStore } from './device-store.js'
import { knownRooms, rememberRoom, type KnownRoom } from './rooms-store.js'
import { bytesToHex } from '@noble/hashes/utils'
import { signNodeRoom, encodeNodeRoomLink } from '@forgesworn/fold-kit/node-room'
import { RoomBookmarks, accountRoomStore, type BookmarkAdmissions } from './room-bookmarks.js'
import type { SharedOwner } from './room-owner-share.js'

function signer(sk = generateSecretKey()): SignetSigner {
  const pubkey = getPublicKey(sk)
  return { pubkey, method: 'nip07', capabilities: { canSignEvents: true, hasNip44: true },
    signEvent: vi.fn(async template => finalizeEvent(template, sk)), close: async () => {},
    nip44: {
      encrypt: async (peer, plaintext) => encrypt(plaintext, getConversationKey(sk, peer)),
      decrypt: async (peer, ciphertext) => decrypt(ciphertext, getConversationKey(sk, peer)),
    },
  }
}

function room(name = 'Private room'): KnownRoom {
  const secret = generateRoomSecret()
  return { roomId: deriveRoom(secret).roomId, name,
    link: encodeJoinUrl('https://example.test/j/', secret, ['wss://relay.example']),
    openedAt: Math.floor(Date.now() / 1000), readAt: 123, keep: true }
}

function harness(identity = signer(), store = memoryDeviceStore(), admissions?: BookmarkAdmissions) {
  const events: Event[] = []
  let incoming: ((event: Event) => void) | undefined
  let finished: (() => void) | undefined
  const relay: RelayTransport = {
    publish: vi.fn(async event => { events.push(event) }),
    subscribe: (_filters, callback, eose) => { incoming = callback; finished = eose; return () => { incoming = undefined; finished = undefined } },
    close: vi.fn(),
  }
  const status = vi.fn(), changed = vi.fn()
  const library = new RoomBookmarks(store, identity, relay, changed, status, admissions)
  library.start()
  return { library, store, events, relay, status, changed, identity, incoming: (event: Event) => incoming?.(event), eose: () => finished?.() }
}

async function saved(h: ReturnType<typeof harness>, expected = 1) {
  await vi.waitFor(() => expect(h.events).toHaveLength(expected))
}

/** A device's kept group memberships, as the app keeps them: room id to secret. */
function kept(initial: Record<string, string> = {}) {
  const held = new Map(Object.entries(initial))
  const admissions: BookmarkAdmissions = {
    current: room => held.get(room.roomId),
    adopt: vi.fn((room, secret) => { if (!held.has(room.roomId)) held.set(room.roomId, secret) }),
  }
  return { held, admissions }
}

function roomWithSecret(name = 'Private chat') {
  const secret = generateRoomSecret()
  const r: KnownRoom = { roomId: deriveRoom(secret).roomId, name,
    link: encodeJoinUrl('https://example.test/j/', secret, ['wss://relay.example']),
    openedAt: Math.floor(Date.now() / 1000), readAt: 0, keep: true }
  return { r, secret: bytesToHex(secret) }
}

describe('private Nostr room bookmarks', () => {
  it('syncs a second room even when the first signature fails while it is queued', async () => {
    const a = harness(), phone = harness(a.identity)
    const first = room('First'), second = room('Second')
    let decline!: () => void
    vi.mocked(a.identity.signEvent).mockImplementationOnce(() => new Promise((_, reject) => { decline = () => reject(Error('declined')) }))
    try {
      a.library.save(first)
      await vi.waitFor(() => expect(decline).toBeDefined())
      a.library.save(second)
      decline()
      await saved(a)
      await phone.library.receive(a.events[0])
      expect(knownRooms(phone.library.rooms).map(r => r.roomId)).toEqual([second.roomId])
      expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('signer'))
      expect(a.identity.signEvent).toHaveBeenCalledTimes(2)
      await a.library.retry()
      await phone.library.receive(a.events[1])
      expect(knownRooms(phone.library.rooms).map(r => r.roomId).sort()).toEqual([first.roomId, second.roomId].sort())
    } finally { a.library.close(); phone.library.close() }
  })

  it('does not send an unfinished node room from an earlier version, and resumes it once admitted', async () => {
    const a = harness(), pending = room('Awaiting admission'), ready = room('Ready')
    const storage = 'kithmoot.bookmarks.' + a.identity.pubkey + '.' + pending.roomId
    a.store.set(storage, JSON.stringify({ pending: { d: 'kithmoot.rooms.v1.' + crypto.randomUUID(),
      value: { room: pending, roomId: pending.roomId, at: Date.now() } } }))
    a.library.close()
    let creating = true
    const restored = harness(a.identity, a.store, { ...kept().admissions, defer: r => creating && r.roomId === pending.roomId })
    const phone = harness(a.identity)
    try {
      restored.library.save(ready)
      await saved(restored)
      await phone.library.receive(restored.events[0])
      expect(knownRooms(phone.library.rooms).map(r => r.roomId)).toEqual([ready.roomId])
      expect(a.identity.signEvent).toHaveBeenCalledTimes(1)
      creating = false
      restored.library.save(pending)
      await saved(restored, 2)
      await phone.library.receive(restored.events[1])
      expect(knownRooms(phone.library.rooms)).toHaveLength(2)
    } finally { restored.library.close(); phone.library.close() }
  })

  it('keeps a refused relay write pending without blocking the next room or re-signing the first', async () => {
    const a = harness()
    const first = room(), second = room()
    let original!: Event
    vi.mocked(a.relay.publish).mockImplementationOnce(async e => { original = e; throw new Error('lost reply') })
    try {
      a.library.save(first)
      a.library.save(second)
      await saved(a)
      expect(a.events[0].id).not.toBe(original.id)
      expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('not confirmed'))
      await a.library.retry()
      expect(a.events[1]).toEqual(original)
      expect(a.identity.signEvent).toHaveBeenCalledTimes(2)
    } finally { a.library.close() }
  })

  it('syncs a personal chat label only to our own devices, including a reset', async () => {
    const a = harness(), second = harness(a.identity), other = harness()
    const r = { ...room('Legacy shared name'), chatLabel: 'Taylor at work' }
    a.library.save(r)
    await saved(a)
    expect(a.events[0].content).not.toContain('Taylor at work')
    await second.library.receive(a.events[0])
    await other.library.receive(a.events[0])
    expect(knownRooms(second.library.rooms)[0]?.chatLabel).toBe('Taylor at work')
    expect(knownRooms(other.library.rooms)).toEqual([])
    const { chatLabel: _label, ...reset } = r
    a.library.save(reset)
    await saved(a, 2)
    await second.library.receive(a.events[1])
    expect(knownRooms(second.library.rooms)[0]?.chatLabel).toBeUndefined()
    a.library.close(); second.library.close(); other.library.close()
  })
  it('encrypts names, ids and links to self; does not sync device state', async () => {
    const h = harness()
    const r = room()
    h.library.save(r)
    await saved(h)
    const event = h.events[0]
    for (const privateValue of [r.name!, r.roomId, r.link]) expect(JSON.stringify(event)).not.toContain(privateValue)
    const value = JSON.parse(await h.identity.nip44!.decrypt(h.identity.pubkey, event.content))
    expect(value.room).toMatchObject({ name: r.name, link: r.link, readAt: 0 })
    expect(value.room.keep).toBeUndefined()
    expect(event.pubkey).toBe(h.identity.pubkey)
    h.library.close()
  })

  it('restores an encrypted bookmark after three empty signed records', async () => {
    const source = harness()
    const target = harness(source.identity)
    const decrypt = vi.spyOn(source.identity.nip44!, 'decrypt')
    const savedRoom = room('Restored room')
    try {
      source.library.save(savedRoom)
      await saved(source)
      const { kind, created_at } = source.events[0]
      for (let index = 0; index < 3; index++) {
        const empty = await source.identity.signEvent({
          kind, created_at, tags: [['d', 'kithmoot.rooms.v1.' + crypto.randomUUID()], ['l', 'kithmoot.rooms.v1']], content: '',
        })
        await target.library.receive(empty)
      }
      await target.library.receive(source.events[0])
      target.eose()

      expect(knownRooms(target.library.rooms).map(room => room.roomId)).toEqual([savedRoom.roomId])
      expect(decrypt).toHaveBeenCalledExactlyOnceWith(source.identity.pubkey, source.events[0].content)
      expect(target.library.lookupState).toBe('finished')
    } finally {
      source.library.close()
      target.library.close()
    }
  })

  it('never carries having joined, or as whom, in a bookmark', async () => {
    const h = harness()
    h.library.save({ ...room(), joinedAt: 1_800_000_000, joinedAs: 'a'.repeat(64) })
    await saved(h)
    const value = JSON.parse(await h.identity.nip44!.decrypt(h.identity.pubkey, h.events[0].content))
    expect(value.room).not.toHaveProperty('joinedAt')
    expect(value.room).not.toHaveProperty('joinedAs')
    expect(JSON.stringify(value)).not.toContain('a'.repeat(64))
    h.library.close()
  })

  it('restores on an independent device and keeps visitor and other accounts separate', async () => {
    const a = harness()
    const b = harness(a.identity)
    const r = room()
    rememberRoom(b.store, room('Visitor history'))
    a.library.save(r)
    await saved(a)
    await b.library.receive(a.events[0])
    expect(knownRooms(b.library.rooms).map(r => r.name)).toEqual(['Private room'])
    expect(knownRooms(b.store).map(r => r.name)).toEqual(['Visitor history'])
    expect(knownRooms(accountRoomStore(b.store, signer().pubkey))).toEqual([])
    expect(b.events).toEqual([])
    a.library.close(); b.library.close()
  })

  describe('group admission', () => {
    it('carries the room secret beside the room, encrypted, and opens it on a second device', async () => {
      const { r, secret } = roomWithSecret()
      const first = kept({ [r.roomId]: secret })
      const a = harness(signer(), memoryDeviceStore(), first.admissions)
      a.library.save(r)
      await saved(a)
      expect(JSON.stringify(a.events[0])).not.toContain(secret)
      const value = JSON.parse(await a.identity.nip44!.decrypt(a.identity.pubkey, a.events[0].content))
      expect(value.admission).toEqual({ secret })
      expect(value.room.admission).toBeUndefined()
      const second = kept()
      const b = harness(a.identity, memoryDeviceStore(), second.admissions)
      await b.library.receive(a.events[0])
      expect(second.held.get(r.roomId)).toBe(secret)
      a.library.close(); b.library.close()
    })

    it('does not replace a membership the device already keeps', async () => {
      const { r, secret } = roomWithSecret()
      const a = harness(signer(), memoryDeviceStore(), kept({ [r.roomId]: secret }).admissions)
      a.library.save(r)
      await saved(a)
      const own = kept({ [r.roomId]: 'a'.repeat(64) })
      const b = harness(a.identity, memoryDeviceStore(), own.admissions)
      await b.library.receive(a.events[0])
      expect(own.held.get(r.roomId)).toBe('a'.repeat(64))
      a.library.close(); b.library.close()
    })

    it('ignores a secret that is not the room\'s own, but still lists the room', async () => {
      const { r } = roomWithSecret()
      const wrong = bytesToHex(generateRoomSecret())
      const a = harness(signer(), memoryDeviceStore(), kept({ [r.roomId]: wrong }).admissions)
      a.library.save(r)
      await saved(a)
      const second = kept()
      const b = harness(a.identity, memoryDeviceStore(), second.admissions)
      await b.library.receive(a.events[0])
      expect(second.held.size).toBe(0)
      expect(knownRooms(b.library.rooms).map(x => x.name)).toEqual(['Private chat'])
      a.library.close(); b.library.close()
    })

    it('leaves a bookmark without a secret alone, and keeps a secret a save from a device without one would drop', async () => {
      const { r, secret } = roomWithSecret()
      const plain = harness(signer(), memoryDeviceStore(), kept().admissions)
      plain.library.save(r)
      await saved(plain)
      const nothing = kept()
      const b = harness(plain.identity, memoryDeviceStore(), nothing.admissions)
      await b.library.receive(plain.events[0])
      expect(nothing.admissions.adopt).not.toHaveBeenCalled()
      const a = harness(signer(), memoryDeviceStore(), kept({ [r.roomId]: secret }).admissions)
      a.library.save(r)
      await saved(a)
      // A device with no secret of its own renames the room: the record keeps the one it holds.
      const c = harness(a.identity, memoryDeviceStore(), kept().admissions)
      await c.library.receive(a.events[0])
      c.library.save({ ...r, name: 'Renamed' })
      await vi.waitFor(() => expect(c.events).toHaveLength(1))
      const value = JSON.parse(await c.identity.nip44!.decrypt(c.identity.pubkey, c.events[0].content))
      expect(value.room.name).toBe('Renamed')
      expect(value.admission).toEqual({ secret })
      plain.library.close(); a.library.close(); b.library.close(); c.library.close()
    })

    it('saves again when a room gains a secret it was bookmarked without', async () => {
      const { r, secret } = roomWithSecret()
      const mine = kept()
      const a = harness(signer(), memoryDeviceStore(), mine.admissions)
      a.library.save(r)
      await saved(a)
      mine.held.set(r.roomId, secret)
      a.library.save(r)
      await saved(a, 2)
      const value = JSON.parse(await a.identity.nip44!.decrypt(a.identity.pubkey, a.events[1].content))
      expect(value.admission).toEqual({ secret })
      a.library.close()
    })
  })

  it('merges different rooms saved concurrently without replacing either list', async () => {
    const a = harness()
    const b = harness(a.identity)
    a.library.save(room('First'))
    b.library.save(room('Second'))
    await saved(a); await saved(b)
    await a.library.receive(b.events[0]); await b.library.receive(a.events[0])
    expect(knownRooms(a.library.rooms).map(r => r.name).sort()).toEqual(['First', 'Second'])
    expect(knownRooms(b.library.rooms).map(r => r.name).sort()).toEqual(['First', 'Second'])
    a.library.close(); b.library.close()
  })

  it('removes across devices, survives replay and restores tombstones after reload', async () => {
    const a = harness()
    const r = room()
    a.library.save(r)
    await saved(a)
    a.library.remove(r.roomId)
    await saved(a, 2)
    expect(a.events[1].created_at).toBeGreaterThan(a.events[0].created_at)
    expect(a.events[1].tags).toEqual(a.events[0].tags)
    const b = harness(a.identity)
    await b.library.receive(a.events[1]); await b.library.receive(a.events[0])
    expect(knownRooms(b.library.rooms)).toEqual([])
    b.library.close()
    const reloaded = harness(a.identity, b.store)
    await reloaded.library.receive(a.events[0])
    expect(knownRooms(reloaded.library.rooms)).toEqual([])
    a.library.close(); reloaded.library.close()
  })

  it('resolves simultaneous same-room edits using the same winner a NIP-01 relay retains', async () => {
    const a = harness()
    const original = room('Original')
    a.library.save(original)
    await saved(a)
    const b = harness(a.identity)
    await b.library.receive(a.events[0])
    const clock = vi.spyOn(Date, 'now').mockReturnValue(a.events[0].created_at * 1000)
    try {
      a.library.save({ ...original, name: 'Edit A' })
      b.library.save({ ...original, name: 'Edit B' })
      await saved(a, 2); await saved(b)
      expect(a.events[1].created_at).toBe(b.events[0].created_at)
      await a.library.receive(b.events[0]); await b.library.receive(a.events[1])
      const winner = a.events[1].id < b.events[0].id ? 'Edit A' : 'Edit B'
      expect(knownRooms(a.library.rooms)[0].name).toBe(winner)
      expect(knownRooms(b.library.rooms)[0].name).toBe(winner)
    } finally { clock.mockRestore(); a.library.close(); b.library.close() }
  })

  it('refreshes lookup without claiming a write was accepted when there is nothing to retry', async () => {
    const a = harness()
    await a.library.retry()
    expect(a.events).toEqual([])
    expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('Looking for'))
    a.library.close()
  })

  it('retries the identical signed event after an ambiguous acknowledgement, even after reload', async () => {
    const a = harness()
    const attempted: Event[] = []
    vi.mocked(a.relay.publish).mockImplementation(async e => { attempted.push(e); throw new Error('lost ack') })
    a.library.save(room())
    await vi.waitFor(() => expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('not confirmed')))
    expect(knownRooms(a.library.rooms)).toHaveLength(1)
    a.library.close()
    const restored = harness(a.identity, a.store)
    await restored.library.retry()
    expect(JSON.stringify(restored.events[0])).toEqual(JSON.stringify(attempted[0]))
    expect(a.identity.signEvent).toHaveBeenCalledTimes(1)
    restored.library.close()
  })

  it('publishes a new room after the current repair, before the remaining backlog', async () => {
    const a = harness()
    try {
      for (const name of ['Old one', 'Old two', 'Old three']) a.library.save(room(name))
      await saved(a, 3)
      const old = new Set(a.events.map(event => event.id))
      let release!: () => void
      vi.mocked(a.relay.publish).mockImplementationOnce(async event => {
        a.events.push(event)
        await new Promise<void>(resolve => { release = resolve })
      })
      await a.library.retry()
      a.eose()
      await saved(a, 4)
      a.library.save(room('Just created'))
      release()
      await saved(a, 7)
      expect(a.events.slice(3).map(event => old.has(event.id))).toEqual([true, false, true, true])
      expect(a.identity.signEvent).toHaveBeenCalledTimes(4)
    } finally { a.library.close() }
  })

  it('resumes only the signed journal after a restart, without re-prompting or looping on reconnect', async () => {
    const a = harness()
    let original!: Event
    vi.mocked(a.relay.publish).mockImplementationOnce(async event => { original = event; throw Error('offline') })
    a.library.save(room('Signed before disconnection'))
    await vi.waitFor(() => expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('No relay confirmed')))
    vi.mocked(a.identity.signEvent).mockRejectedValueOnce(Error('declined'))
    a.library.save(room('Refused by the signer'))
    await vi.waitFor(() => expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('could not sign')))
    a.library.close()
    const b = harness(a.identity, a.store)
    try {
      vi.mocked(b.relay.publish).mockImplementation(async event => { b.events.push(event); throw Error('offline') })
      b.eose()
      await saved(b)
      b.eose()
      // The signer attaches a non-serialised verification symbol in memory.
      expect(JSON.stringify(b.events)).toEqual(JSON.stringify([original]))
      expect(b.identity.signEvent).toHaveBeenCalledTimes(2)
      expect(knownRooms(b.library.rooms)).toHaveLength(2)
      await b.library.retry()
      expect(b.identity.signEvent).toHaveBeenCalledTimes(3)
      expect(JSON.stringify(b.events.slice(0, 2))).toEqual(JSON.stringify([original, original]))
    } finally { b.library.close() }
  })

  it('keeps the signed journal when the final storage write fails and can retry without the signer', async () => {
    const a = harness()
    let fault = true
    const write = a.store.set.bind(a.store)
    vi.spyOn(a.store, 'set').mockImplementation((key, text) => {
      if (fault && key.startsWith('kithmoot.bookmarks.') && JSON.parse(text).record) throw Error('quota')
      write(key, text)
    })
    try {
      a.library.save(room())
      await saved(a)
      expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('could not save'))
      fault = false
      await a.library.retry()
      expect(a.events[1]).toEqual(a.events[0])
      expect(a.identity.signEvent).toHaveBeenCalledTimes(1)
      expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('accepted by a relay'))
    } finally { a.library.close() }
  })

  it('applies a burst of incoming rooms immediately but rebuilds the list only once, never after close', async () => {
    const a = harness(), b = harness(a.identity)
    try {
      for (let i = 0; i < 13; ++i) a.library.save(room('Room ' + i))
      await saved(a, 13)
      vi.useFakeTimers()
      await Promise.all(a.events.slice(0, 12).map(event => b.library.receive(event)))
      expect(knownRooms(b.library.rooms)).toHaveLength(12)
      await vi.advanceTimersByTimeAsync(100)
      expect(b.changed).toHaveBeenCalledTimes(1)
      await b.library.receive(a.events[12]!)
      expect(knownRooms(b.library.rooms)).toHaveLength(13)
      b.library.close()
      await vi.advanceTimersByTimeAsync(100)
      expect(b.changed).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers(); a.library.close(); b.library.close() }
  })

  it('retains a denied signing request for an explicit retry', async () => {
    const a = harness()
    vi.mocked(a.identity.signEvent).mockRejectedValueOnce(new Error('denied'))
    a.library.save(room())
    await vi.waitFor(() => expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('not confirmed')))
    expect(a.events).toEqual([])
    await a.library.retry()
    expect(a.events).toHaveLength(1)
    a.library.close()
  })

  it('keeps a save confirmed while a relay armed before it finishes the lookup late', async () => {
    const a = harness()
    a.library.save(room())
    await vi.waitFor(() => expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('accepted by a relay')))
    // The lookup was armed at sign-in, before the save. A relay reconnecting
    // can answer it seconds later; it must not undo what the person just saw.
    a.eose()
    expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('accepted by a relay'))
    a.library.close()
  })

  it('still reports a lookup that finishes after a fresh retry with nothing pending', async () => {
    const a = harness()
    a.library.save(room())
    await vi.waitFor(() => expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('accepted by a relay')))
    await a.library.retry()
    a.incoming(a.events[0])
    a.eose()
    expect(a.status).toHaveBeenLastCalledWith('Up to date: 1 room on your account.')
    a.library.close()
  })

  describe('putting back records the relays lost', () => {
    it('sends the exact signed copy again when a retry finds it missing, without the signer', async () => {
      const a = harness()
      a.library.save(room())
      await saved(a)
      const signs = vi.mocked(a.identity.signEvent).mock.calls.length
      await a.library.retry()
      a.eose()
      await saved(a, 2)
      expect(a.events[1]).toEqual(a.events[0])
      expect(vi.mocked(a.identity.signEvent).mock.calls.length).toBe(signs)
      await vi.waitFor(() => expect(a.status).toHaveBeenLastCalledWith('Put back 1 room change your relays had lost. Up to date: 1 room on your account.'))
      a.library.close()
    })

    it('puts back only what a later session finds missing, tombstones included', async () => {
      const a = harness()
      const kept = room('Kept'), lost = room('Lost'), gone = room('Gone')
      a.library.save(kept); a.library.save(lost); a.library.save(gone)
      await saved(a, 3)
      a.library.remove(gone.roomId)
      await saved(a, 4)
      a.library.close()
      const b = harness(a.identity, a.store)
      b.incoming(a.events[0])
      // The relay still holds the room, not its removal.
      b.incoming(a.events[2])
      b.eose()
      // The lost room and the lost removal, then the kept room sent again
      // for any relay that dropped it.
      await saved(b, 3)
      expect(b.events.map(event => event.id).sort()).toEqual([a.events[0]!.id, a.events[1]!.id, a.events[3]!.id].sort())
      expect(vi.mocked(b.identity.signEvent).mock.calls.length).toBe(4)
      await vi.waitFor(() => expect(b.status).toHaveBeenLastCalledWith('Put back 2 room changes your relays had lost. Up to date: 2 rooms on your account.'))
      b.library.close()
    })

    it('sends a record still on a relay again, quietly and only once a session', async () => {
      const a = harness()
      a.library.save(room())
      await saved(a)
      a.library.close()
      const b = harness(a.identity, a.store)
      b.incoming(a.events[0])
      b.eose()
      await saved(b, 1)
      expect(b.events[0]!.id).toBe(a.events[0]!.id)
      await vi.waitFor(() => expect(b.status).toHaveBeenLastCalledWith('Up to date: 1 room on your account.'))
      b.library.start()
      b.incoming(a.events[0])
      b.eose()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(b.events).toHaveLength(1)
      b.library.close()
    })

    it('clears a change left pending once a relay returns it', async () => {
      const a = harness()
      vi.mocked(a.relay.publish).mockImplementationOnce(async event => { a.events.push(event); throw new Error('no relay could be reached in time') })
      a.library.save(room())
      await vi.waitFor(() => expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('not confirmed')))
      await a.library.receive(a.events[0]!)
      a.library.close()
      // The next sign-in has nothing left to send: the relay already had it.
      const b = harness(a.identity, a.store)
      expect(b.status).toHaveBeenCalledWith(expect.stringContaining('Looking for your encrypted room bookmarks'))
      expect(b.status).not.toHaveBeenCalledWith(expect.stringContaining('not synced'))
      b.library.close()
    })

    it('does not send a copy a newer save has replaced', async () => {
      const a = harness()
      const first = room('First'), second = room('Before')
      a.library.save(first); a.library.save(second)
      await saved(a, 2)
      a.library.close()
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const b = harness(a.identity, a.store)
      vi.mocked(b.relay.publish).mockImplementation(async event => { await gate; b.events.push(event) })
      b.incoming(a.events[0]); b.incoming(a.events[1])
      b.eose()
      // The first copy is on its way when the second room is renamed.
      b.library.save({ ...second, name: 'After' })
      release()
      await saved(b, 2)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(b.events.map(event => event.id)).toContain(a.events[0]!.id)
      expect(b.events.map(event => event.id)).not.toContain(a.events[1]!.id)
      expect(b.events).toHaveLength(2)
      b.library.close()
    })

    it('does nothing after a lookup that found no records at all', async () => {
      const a = harness()
      a.library.save(room())
      await saved(a)
      a.library.close()
      const b = harness(a.identity, a.store)
      b.eose()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(b.events).toEqual([])
      b.library.close()
    })

    it('signs an older cached record again at its own time', async () => {
      const a = harness()
      const lost = room('Lost')
      a.library.save(room('Kept')); a.library.save(lost)
      await saved(a, 2)
      a.library.close()
      // A cache written before records kept their signed copy.
      for (const key of a.store.keys().filter(key => key.startsWith('kithmoot.bookmarks.'))) {
        const saved = JSON.parse(a.store.get(key)!)
        delete saved.record.event
        a.store.set(key, JSON.stringify(saved))
      }
      const b = harness(a.identity, a.store)
      b.incoming(a.events[0])
      b.eose()
      await saved(b, 2)
      // The kept room learned its signed copy from the relay and goes back
      // unchanged; the lost one is signed again at its own time.
      expect(b.events.map(event => event.id)).toContain(a.events[0]!.id)
      const resigned = b.events.find(event => event.id !== a.events[0]!.id)!
      expect(resigned.id).not.toBe(a.events[1]!.id)
      expect(resigned.created_at).toBe(a.events[1]!.created_at)
      expect(resigned.tags).toEqual(a.events[1]!.tags)
      expect(JSON.parse(await b.identity.nip44!.decrypt(b.identity.pubkey, resigned.content)).room.name).toBe('Lost')
      b.library.close()
    })
  })

  it('never publishes plaintext when the signer cannot encrypt', async () => {
    const identity = signer()
    delete identity.nip44
    const a = harness(identity)
    a.library.save(room())
    await a.library.retry()
    expect(a.events).toEqual([])
    expect(identity.signEvent).not.toHaveBeenCalled()
    expect(knownRooms(a.library.rooms)).toHaveLength(1)
    expect(a.status).toHaveBeenLastCalledWith(expect.stringContaining('browser only'))
    a.library.close()
  })

  it('rejects foreign signatures, tampered events and unreadable ciphertext', async () => {
    const a = harness()
    a.library.save(room())
    await saved(a)
    const b = harness(a.identity)
    await b.library.receive({ ...a.events[0], content: 'plaintext room' })
    const other = signer()
    await b.library.receive(await other.signEvent({ ...a.events[0] }))
    await b.library.receive(await a.identity.signEvent({ ...a.events[0], content: 'not ciphertext' }))
    expect(knownRooms(b.library.rooms)).toEqual([])
    a.library.close(); b.library.close()
  })

  it('asks the signer once for a bookmark however many relays deliver it', async () => {
    const sk = generateSecretKey()
    const a = harness(signer(sk))
    a.library.save(room())
    await saved(a)
    const s = signer(sk)
    const decrypt = vi.fn(s.nip44!.decrypt)
    const b = harness({ ...s, nip44: { ...s.nip44!, decrypt } })
    await Promise.all([0, 1, 2, 3].map(() => b.library.receive(a.events[0])))
    expect(decrypt).toHaveBeenCalledOnce()
    expect(knownRooms(b.library.rooms)).toHaveLength(1)
    a.library.close(); b.library.close()
  })

  it('decrypts many bookmarks a few at a time, each once', async () => {
    const sk = generateSecretKey()
    const a = harness(signer(sk))
    for (let i = 0; i < 8; i++) a.library.save(room(`Room ${i}`))
    await saved(a, 8)
    const s = signer(sk)
    let calls = 0, active = 0, peak = 0
    const decrypt = async (peer: string, ciphertext: string) => {
      calls++; peak = Math.max(peak, ++active)
      try { await new Promise(resolve => setTimeout(resolve, 5)); return await s.nip44!.decrypt(peer, ciphertext) } finally { active-- }
    }
    const b = harness({ ...s, nip44: { ...s.nip44!, decrypt } })
    await Promise.all(a.events.flatMap(event => [0, 1, 2, 3].map(() => b.library.receive(event))))
    expect(calls).toBe(8)
    expect(peak).toBeLessThanOrEqual(3)
    expect(knownRooms(b.library.rooms)).toHaveLength(8)
    a.library.close(); b.library.close()
  })

  it('stops asking a signer that refuses, until the person retries', async () => {
    const sk = generateSecretKey()
    const a = harness(signer(sk))
    for (let i = 0; i < 8; i++) a.library.save(room(`Room ${i}`))
    await saved(a, 8)
    const s = signer(sk)
    const decrypt = vi.fn(async () => { throw new Error('rejected by signer policy') })
    const b = harness({ ...s, nip44: { ...s.nip44!, decrypt } })
    await Promise.all(a.events.map(event => b.library.receive(event)))
    // Bounded by the refusal limit plus what was already in flight, not one
    // request per bookmark per relay.
    const first = decrypt.mock.calls.length
    expect(first).toBeLessThan(8)
    expect(b.status).toHaveBeenCalledWith(expect.stringContaining('refused to decrypt'))
    await Promise.all(a.events.map(event => b.library.receive(event)))
    expect(decrypt.mock.calls.length).toBe(first)
    await b.library.retry()
    await Promise.all(a.events.map(event => b.library.receive(event)))
    expect(decrypt.mock.calls.length).toBeGreaterThan(first)
    a.library.close(); b.library.close()
  })

  it('stops pending encryption and incoming decryptions from crossing sign-out', async () => {
    const a = harness()
    let release!: (value: string) => void
    a.identity.nip44!.encrypt = () => new Promise(resolve => { release = resolve })
    a.library.save(room())
    a.library.close()
    release('ciphertext')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(a.events).toEqual([])
    expect(a.identity.signEvent).not.toHaveBeenCalled()
    expect(a.relay.close).toHaveBeenCalledOnce()
  })
})

describe('room secrets in bookmarks', () => {
  async function value(h: ReturnType<typeof harness>, index: number) {
    return JSON.parse(await h.identity.nip44!.decrypt(h.identity.pubkey, h.events[index].content))
  }

  /** A room made on a node, as its maker lists it. */
  function nodeRoomWithSecret(name = 'On the node') {
    const secret = generateRoomSecret(), roomId = deriveRoom(secret).roomId, at = Math.floor(Date.now() / 1000)
    const event = signNodeRoom({ authoritySk: generateSecretKey(), room: roomId, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), now: at })
    const r: KnownRoom = { roomId, name, link: encodeNodeRoomLink('https://example.test/j/', event, at), openedAt: at, readAt: 0, keep: true }
    return { r, secret: bytesToHex(secret) }
  }

  it('gives the account a node room\'s secret its record lacks once the first lookup ends, as it does an owner key', async () => {
    // A room this device keeps on a node, saved by another device that held no secret.
    const { r, secret } = nodeRoomWithSecret(), plain = harness(signer(), memoryDeviceStore(), kept().admissions)
    plain.library.save(r)
    await saved(plain)
    const mine = kept(), b = harness(plain.identity, memoryDeviceStore(), mine.admissions)
    await b.library.receive(plain.events[0])
    expect(b.events).toHaveLength(0)
    mine.held.set(r.roomId, secret)
    b.eose()
    await saved(b)
    expect((await value(b, 0)).admission).toEqual({ secret })
    // Once is enough: the next lookup's end asks the signer for nothing more.
    const signed = vi.mocked(b.identity.signEvent).mock.calls.length
    b.eose()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(vi.mocked(b.identity.signEvent).mock.calls.length).toBe(signed)
    expect(new Set(b.events.map(event => event.id)).size).toBe(1)
    plain.library.close(); b.library.close()
  })

  it('sends no save for a group\'s secret alone at the end of a lookup', async () => {
    const { r, secret } = roomWithSecret(), plain = harness(signer(), memoryDeviceStore(), kept().admissions)
    plain.library.save(r)
    await saved(plain)
    const mine = kept({ [r.roomId]: secret }), b = harness(plain.identity, memoryDeviceStore(), mine.admissions)
    await b.library.receive(plain.events[0])
    const signed = vi.mocked(b.identity.signEvent).mock.calls.length
    b.eose()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(vi.mocked(b.identity.signEvent).mock.calls.length).toBe(signed)
    plain.library.close(); b.library.close()
  })

  it('tells the device the room secret its account record carries, and nothing for a removed room', async () => {
    const { r, secret } = roomWithSecret(), other = roomWithSecret('Other')
    const a = harness(signer(), memoryDeviceStore(), kept({ [r.roomId]: secret }).admissions)
    a.library.save(r); a.library.save(other.r)
    await saved(a, 2)
    const b = harness(a.identity, memoryDeviceStore(), kept().admissions)
    for (const event of a.events) await b.library.receive(event)
    expect(b.library.admissionSecret(r.roomId)).toBe(secret)
    expect(b.library.admissionSecret(other.r.roomId)).toBeUndefined()
    b.library.remove(r.roomId)
    expect(b.library.admissionSecret(r.roomId)).toBeUndefined()
    a.library.close(); b.library.close()
  })
})

describe('room owner keys in bookmarks', () => {
  const person = () => getPublicKey(generateSecretKey())
  /** A device's owner keys, as the app holds them: room id to owner. */
  function owners(initial: Record<string, SharedOwner> = {}) {
    const held = new Map(Object.entries(initial))
    const admissions: BookmarkAdmissions = {
      current: () => undefined, adopt: vi.fn(),
      owner: room => held.get(room.roomId),
      adoptOwner: vi.fn((room, owner) => { if (!held.has(room.roomId)) held.set(room.roomId, owner) }),
    }
    return { held, admissions }
  }
  async function value(h: ReturnType<typeof harness>, index: number) {
    return JSON.parse(await h.identity.nip44!.decrypt(h.identity.pubkey, h.events[index].content))
  }
  /** A record as an app from before owner keys writes it, newer than `after`. */
  async function olderAppRecord(h: ReturnType<typeof harness>, r: KnownRoom, after: Event): Promise<Event> {
    const at = (after.created_at + 5) * 1000, d = after.tags.find(t => t[0] === 'd')![1]
    const content = await h.identity.nip44!.encrypt(h.identity.pubkey, JSON.stringify({ roomId: r.roomId, at, room: { ...r, name: 'Renamed', readAt: 0, keep: undefined } }))
    return h.identity.signEvent({ kind: 30078, created_at: at / 1000, tags: [['d', d], ['l', 'kithmoot.rooms.v1']], content })
  }

  it('carries the owner key with its lists, encrypted, and a second device takes it in', async () => {
    const { r } = roomWithSecret(), owner = { key: bytesToHex(generateSecretKey()), members: [person()], removed: [person()] }
    const a = harness(signer(), memoryDeviceStore(), owners({ [r.roomId]: owner }).admissions)
    a.library.save(r)
    await saved(a)
    expect(JSON.stringify(a.events[0])).not.toContain(owner.key)
    expect((await value(a, 0)).owner).toEqual(owner)
    const second = owners()
    const b = harness(a.identity, memoryDeviceStore(), second.admissions)
    await b.library.receive(a.events[0])
    expect(second.admissions.adoptOwner).toHaveBeenCalledWith(expect.objectContaining({ roomId: r.roomId }), owner)
    a.library.close(); b.library.close()
  })

  it('offers nobody a malformed owner key', async () => {
    const { r } = roomWithSecret(), a = harness(signer(), memoryDeviceStore(), owners().admissions)
    const at = Date.now(), content = await a.identity.nip44!.encrypt(a.identity.pubkey, JSON.stringify({ roomId: r.roomId, at, room: r, owner: { key: 'not a key' } }))
    const event = await a.identity.signEvent({ kind: 30078, created_at: Math.floor(at / 1000), tags: [['d', 'kithmoot.rooms.v1.' + crypto.randomUUID()], ['l', 'kithmoot.rooms.v1']], content })
    const second = owners(), b = harness(a.identity, memoryDeviceStore(), second.admissions)
    await b.library.receive(event)
    expect(knownRooms(b.library.rooms).map(x => x.roomId)).toEqual([r.roomId])
    expect(second.admissions.adoptOwner).not.toHaveBeenCalled()
    a.library.close(); b.library.close()
  })

  it('gives the account an owner key its record lacks once the first lookup ends', async () => {
    const { r } = roomWithSecret(), plain = harness(signer(), memoryDeviceStore(), owners().admissions)
    plain.library.save(r)
    await saved(plain)
    const mine = owners(), b = harness(plain.identity, memoryDeviceStore(), mine.admissions)
    await b.library.receive(plain.events[0])
    expect(b.events).toHaveLength(0)
    // The key was here all along, as for a room made before keys were shared.
    mine.held.set(r.roomId, { key: bytesToHex(generateSecretKey()), members: [], removed: [] })
    b.eose()
    await saved(b)
    expect((await value(b, 0)).owner.key).toBe(mine.held.get(r.roomId)!.key)
    plain.library.close(); b.library.close()
  })

  it('puts the key back when an older app saves the room without it', async () => {
    const { r } = roomWithSecret(), owner = { key: bytesToHex(generateSecretKey()), members: [], removed: [] }
    const a = harness(signer(), memoryDeviceStore(), owners({ [r.roomId]: owner }).admissions)
    a.library.save(r)
    await saved(a)
    await a.library.receive(await olderAppRecord(a, r, a.events[0]))
    await saved(a, 2)
    const restored = await value(a, 1)
    expect(restored.owner).toEqual(owner)
    expect(restored.room.name).toBe('Renamed')
    a.library.close()
  })

  it('keeps the key when a device without it saves the room', async () => {
    const { r } = roomWithSecret(), owner = { key: bytesToHex(generateSecretKey()), members: [], removed: [] }
    const a = harness(signer(), memoryDeviceStore(), owners({ [r.roomId]: owner }).admissions)
    a.library.save(r)
    await saved(a)
    const lacking = owners(), c = harness(a.identity, memoryDeviceStore(), { ...lacking.admissions, adoptOwner: vi.fn() })
    await c.library.receive(a.events[0])
    c.library.save({ ...r, name: 'Renamed' })
    await saved(c)
    expect((await value(c, 0)).owner).toEqual(owner)
    a.library.close(); c.library.close()
  })

  it('sends a removal at once, but no save for new members alone', async () => {
    const { r } = roomWithSecret(), k = bytesToHex(generateSecretKey()), first = person(), gone = person()
    const mine = owners({ [r.roomId]: { key: k, members: [first], removed: [] } })
    const a = harness(signer(), memoryDeviceStore(), mine.admissions)
    a.library.save(r)
    await saved(a)
    mine.held.set(r.roomId, { key: k, members: [first, person()], removed: [] })
    a.library.save(r)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(a.events).toHaveLength(1)
    mine.held.set(r.roomId, { key: k, members: [first], removed: [gone] })
    a.library.save(r)
    await saved(a, 2)
    expect((await value(a, 1)).owner.removed).toEqual([gone])
    a.library.close()
  })
})
