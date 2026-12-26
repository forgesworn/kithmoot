import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { canonicalRoomRelays, missingDefaultRelays, signRoomRelays, verifyRoomRelays, withTodaysDefaults, MAX_ROOM_RELAYS } from './room-relays.js'
import { DEFAULT_PUBLIC_RELAYS, FORMER_DEFAULT_RELAYS, PROJECT_RELAY } from './public-relays.js'
import { decodeControl, encodeControl } from './control.js'

const roomId = 'ab'.repeat(32)
const authoritySk = generateSecretKey()
const authority = getPublicKey(authoritySk)

describe('room relays', () => {
  it('canonicalises: normalised, deduplicated, sorted', () => {
    expect(canonicalRoomRelays(['wss://Relay.Example.org', 'wss://nos.lol', 'wss://relay.example.org/'])).toEqual(['wss://nos.lol/', 'wss://relay.example.org/'])
  })

  it('refuses what could not be a relay, and more than the cap', () => {
    expect(() => canonicalRoomRelays(['https://relay.example.org'])).toThrow()
    expect(() => canonicalRoomRelays(['ws://relay.example.org'])).toThrow()
    expect(() => canonicalRoomRelays([])).toThrow()
    expect(() => canonicalRoomRelays(Array.from({ length: MAX_ROOM_RELAYS + 1 }, (_, i) => `wss://r${i}.example.org`))).toThrow()
  })

  it('is believed on the authority signature, for exactly that room, version and list', () => {
    const relays = canonicalRoomRelays(['wss://relay.example.org', 'wss://nos.lol'])
    const sig = signRoomRelays({ roomId, version: 100, relays, authoritySk })
    expect(verifyRoomRelays({ roomId, version: 100, relays, sig, authority })).toBe(true)
    expect(verifyRoomRelays({ roomId, version: 101, relays, sig, authority })).toBe(false)
    expect(verifyRoomRelays({ roomId: 'cd'.repeat(32), version: 100, relays, sig, authority })).toBe(false)
    expect(verifyRoomRelays({ roomId, version: 100, relays: relays.slice(0, 1), sig, authority })).toBe(false)
    expect(verifyRoomRelays({ roomId, version: 100, relays, sig, authority: getPublicKey(generateSecretKey()) })).toBe(false)
    expect(verifyRoomRelays({ roomId, version: 100, relays: ['not a url'], sig, authority })).toBe(false)
  })

  it('travels as a control op anybody may repost', () => {
    const relays = canonicalRoomRelays(['wss://relay.example.org'])
    const op = { op: 'relays' as const, relays, version: 7, sig: signRoomRelays({ roomId, version: 7, relays, authoritySk }) }
    expect(decodeControl(encodeControl(op))).toEqual(op)
    expect(decodeControl(JSON.stringify({ ...op, relays: [] }))).toBeNull()
    expect(decodeControl(JSON.stringify({ ...op, version: -1 }))).toBeNull()
    expect(decodeControl(JSON.stringify({ ...op, sig: 'x' }))).toBeNull()
  })
})

describe('today\'s defaults for a room made on earlier ones', () => {
  const today = DEFAULT_PUBLIC_RELAYS.map(relay => relay.url)
  /** Every default set shipped before the present one, on the web and Android. */
  const shipped = [
    ['relay.damus.io', 'nos.lol'],
    ['relay.damus.io', 'nos.lol', 'relay.primal.net'],
    ['nos.lol', 'relay.primal.net'],
    ['nos.lol', 'relay.primal.net', 'relay.trotters.cc'],
    ['nos.lol', 'relay.primal.net', 'nostr.mom'],
    ['relay.primal.net', 'nostr.oxtr.dev', 'relay.nostr.net'],
    ['relay.primal.net', 'nostr.oxtr.dev', 'relay.ditto.pub'],
    ['relay.primal.net', 'relay.ditto.pub', 'offchain.pub'],
    ['relay.trotters.cc', 'relay.primal.net', 'relay.ditto.pub', 'offchain.pub'],
  ].map(hosts => hosts.map(host => `wss://${host}/`))

  it.each(shipped.map(set => [set]))('completes %j', set => {
    const missing = missingDefaultRelays(set)
    expect([...set, ...missing]).toEqual(expect.arrayContaining(today))
    expect(missing).toEqual(today.filter(url => !set.includes(url)))
    // Worked out again from the result, there is nothing left to add.
    expect(missingDefaultRelays([...set, ...missing])).toEqual([])
  })

  it('recognises them however they are spelt, and a room fixed to only some', () => {
    expect(missingDefaultRelays(['wss://NOS.LOL', 'wss://relay.primal.net'])).toEqual(['wss://relay.ditto.pub/', 'wss://nostr.data.haus/'])
    expect(missingDefaultRelays(['wss://relay.ditto.pub', 'wss://offchain.pub'])).toEqual(['wss://relay.primal.net/', 'wss://nostr.data.haus/'])
  })

  it('leaves a room alone when somebody may have chosen its relays', () => {
    for (const set of [[], ['wss://nos.lol/'], [PROJECT_RELAY], [PROJECT_RELAY, 'wss://offchain.pub/'], ['wss://mine.example/', 'wss://offchain.pub/'],
      ['wss://relay.primal.net/', 'wss://relay.ditto.pub/'], today, ['not a relay', 'wss://nos.lol/', 'wss://relay.primal.net/']]) expect(missingDefaultRelays(set)).toEqual([])
  })

  it('never lists a relay as both a present and a former default', () => {
    expect(FORMER_DEFAULT_RELAYS.filter(url => today.includes(url))).toEqual([])
  })

  it('offers a saved list its former defaults swapped, keeping the rest as they are', () => {
    const own = { url: 'wss://mine.example/', read: true, write: false }
    const both = (url: string) => ({ url, read: true, write: true })
    expect(withTodaysDefaults([own, both('wss://relay.primal.net/'), both('wss://relay.ditto.pub/'), both('wss://offchain.pub/')])).toEqual({
      from: ['wss://offchain.pub/'], to: ['wss://nostr.data.haus/'],
      relays: [own, both('wss://relay.primal.net/'), both('wss://relay.ditto.pub/'), both('wss://nostr.data.haus/')],
    })
    expect(withTodaysDefaults([own])).toBeUndefined()
    // A long list keeps every relay of its own; what is added takes only the room left.
    const many = Array.from({ length: 15 }, (_, i) => both(`wss://own${i}.example/`))
    expect(withTodaysDefaults([...many, both('wss://offchain.pub/')])).toEqual({
      from: ['wss://offchain.pub/'], to: ['wss://relay.primal.net/'], relays: [...many, both('wss://relay.primal.net/')],
    })
    // Somebody who put one back beside today's keeps it, unasked.
    expect(withTodaysDefaults([...today, 'wss://offchain.pub/'].map(both))).toBeUndefined()
  })
})
