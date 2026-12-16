import { describe, it, expect } from 'vitest'
import { decodeControl, encodeControl } from './control.js'
import { GRANT_SCOPES, buildGrant, buildReset, buildRevocation, parseGroupEvent, type ParsedGrant } from './group-grants.js'
import { signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { getPublicKey } from 'nostr-tools/pure'

const HOST = 'ab'.repeat(32)

describe('control messages', () => {
  it('accepts signed node announcements and refuses changed signatures, versions and extra fields', () => {
    const event = signNodeRoom({ authoritySk: new Uint8Array(32).fill(3), room: '01'.repeat(32), origin: 'https://node.example',
      serviceKey: getPublicKey(new Uint8Array(32).fill(4)), now: 1_900_000_000 })
    expect(decodeControl(encodeControl({ op: 'node', event }))).toEqual(JSON.parse(encodeControl({ op: 'node', event })))
    for (const value of [{ op: 'node', event: { ...event, content: event.content + ' ' } }, { op: 'node', event, extra: true },
      { op: 'node', event: { ...event, extra: true } }, { op: 'node', event: { ...event, kind: 27543 } }]) expect(decodeControl(JSON.stringify(value))).toBeNull()
    const grant = buildGrant({ authoritySk: new Uint8Array(32).fill(3), roomId: '01'.repeat(32), device: getPublicKey(new Uint8Array(32).fill(5)), server: 'node.example',
      scopes: ['turn', 'relay-read', 'relay-write'], grantId: '01'.repeat(16), createdAt: 1_900_000_000, expiration: 1_900_086_400 })
    expect(decodeControl(encodeControl({ op: 'node-grant', event: grant }))).toEqual({ op: 'node-grant', event: grant })
    expect(decodeControl(JSON.stringify({ op: 'node-grant', event: { ...grant, extra: true } }))).toBeNull()
  })
  it('round-trips every shape', () => {
    const shapes = [
      { op: 'catalogue?' as const },
      { op: 'catalogue' as const, host: HOST, name: 'Laptop', agents: [{ id: 'ada', name: 'Ada', description: 'Research', listens: true }], running: [{ id: 'ada', name: 'Ada', since: 1 }] },
      { op: 'invite' as const, host: HOST, agent: 'ada' },
      { op: 'dismiss' as const, host: HOST, agent: 'ada' },
      { op: 'invited' as const, host: HOST, agent: 'ada', name: 'Ada', participant: 'cd'.repeat(32) },
      { op: 'dismissed' as const, host: HOST, agent: 'ada', name: 'Ada', reason: 'exited with 1' },
      { op: 'error' as const, host: HOST, agent: 'ada', message: 'no such agent' },
      { op: 'admins' as const, host: HOST, admins: ['ab'.repeat(32), 'cd'.repeat(32)], epoch: 2, sig: 'ef'.repeat(64) },
      { op: 'remove' as const, participant: 'cd'.repeat(32) },
      { op: 'mute' as const, participant: 'cd'.repeat(32) },
      { op: 'close' as const },
      { op: 'nudge' as const, on: true },
      { op: 'nudge' as const, on: false },
      { op: 'stats' as const, on: true, version: 1_765_000_000_000, until: 1_765_028_800, sig: 'ef'.repeat(64) },
      { op: 'stats' as const, on: false, version: 1_765_000_000_001, until: 1_765_000_000, sig: 'ef'.repeat(64) },
    ]
    for (const shape of shapes) expect(decodeControl(encodeControl(shape))).toEqual(shape)
  })

  it('canonicalises an admin list and refuses one it cannot trust the shape of', () => {
    const decoded = decodeControl(JSON.stringify({ op: 'admins', host: HOST, admins: ['CD'.repeat(32), 'ab'.repeat(32), 'ab'.repeat(32)], epoch: 0, sig: 'EF'.repeat(64) }))
    expect(decoded).toEqual({ op: 'admins', host: HOST, admins: ['ab'.repeat(32), 'cd'.repeat(32)], epoch: 0, sig: 'ef'.repeat(64) })
    expect(decodeControl(JSON.stringify({ op: 'admins', host: HOST, admins: ['not a key'], epoch: 0, sig: 'ef'.repeat(64) }))).toBeNull()
    expect(decodeControl(JSON.stringify({ op: 'admins', host: HOST, admins: [], epoch: -1, sig: 'ef'.repeat(64) }))).toBeNull()
    expect(decodeControl(JSON.stringify({ op: 'admins', host: HOST, admins: [], epoch: 0, sig: 'short' }))).toBeNull()
  })

  it('round-trips a channel list, canonicalising it, and refuses one it cannot render', () => {
    const sig = 'ef'.repeat(64)
    const decoded = decodeControl(JSON.stringify({ op: 'channels', host: HOST, channels: ['shipping', 'design', 'shipping'], epoch: 3, sig: 'EF'.repeat(64) }))
    expect(decoded).toEqual({ op: 'channels', host: HOST, channels: ['design', 'shipping'], epoch: 3, sig })
    // A name that is not a legal channel name takes the whole message with
    // it: a registry quietly missing an entry is worse than one that
    // refuses to load, because nobody can see what is absent.
    expect(decodeControl(JSON.stringify({ op: 'channels', host: HOST, channels: ['Design'], epoch: 0, sig }))).toBeNull()
    expect(decodeControl(JSON.stringify({ op: 'channels', host: HOST, channels: ['has space'], epoch: 0, sig }))).toBeNull()
    // And the three the room already means something by.
    expect(decodeControl(JSON.stringify({ op: 'channels', host: HOST, channels: ['agents'], epoch: 0, sig }))).toBeNull()
    expect(decodeControl(JSON.stringify({ op: 'channels', host: HOST, channels: [], epoch: -1, sig }))).toBeNull()
    expect(decodeControl(JSON.stringify({ op: 'channels', host: HOST, channels: [], epoch: 0, sig: 'short' }))).toBeNull()
    // An empty list is a room that has had its channels removed, which is
    // a thing an authority may legitimately say.
    expect(decodeControl(JSON.stringify({ op: 'channels', host: HOST, channels: [], epoch: 0, sig }))).toEqual({ op: 'channels', host: HOST, channels: [], epoch: 0, sig })
    expect(decodeControl(JSON.stringify({ op: 'remove', participant: 'bob' }))).toBeNull()
    expect(decodeControl(JSON.stringify({ op: 'mute' }))).toBeNull()
  })

  it('refuses a statistics notice with a missing end, a fractional version or a short signature', () => {
    const base = { op: 'stats', on: true, version: 1_765_000_000_000, until: 1_765_028_800, sig: 'ef'.repeat(64) }
    for (const bad of [{ ...base, until: undefined }, { ...base, version: 1.5 }, { ...base, sig: 'ef'.repeat(32) }, { ...base, on: 'yes' }]) {
      expect(decodeControl(JSON.stringify(bad))).toBeNull()
    }
  })

  it('reads a person typing into the channel as not a control message', () => {
    expect(decodeControl('hello agents')).toBeNull()
    expect(decodeControl('{"op":"invite"}')).toBeNull()
    expect(decodeControl('{"op":"launch","host":"x"}')).toBeNull()
    // A nudge is on or off, not "yes".
    expect(decodeControl('{"op":"nudge","on":"yes"}')).toBeNull()
    expect(decodeControl('{"op":"nudge"}')).toBeNull()
  })

  it('refuses a host that is not a pubkey and an agent id that is not an id', () => {
    expect(decodeControl(JSON.stringify({ op: 'invite', host: 'laptop', agent: 'ada' }))).toBeNull()
    expect(decodeControl(JSON.stringify({ op: 'invite', host: HOST, agent: '../etc' }))).toBeNull()
    expect(decodeControl(JSON.stringify({ op: 'invite', host: HOST, agent: 'Ada Lovelace' }))).toBeNull()
  })

  it('drops catalogue entries it cannot use, keeps the rest, and canonicalises keys', () => {
    const decoded = decodeControl(
      JSON.stringify({
        op: 'catalogue',
        host: HOST.toUpperCase(),
        name: 'Box',
        agents: [{ id: 'ada', name: 'Ada' }, { id: 'no name' }, 'junk', { id: 'bob', name: 'Bob', description: 'x'.repeat(500) }],
        running: [{ id: 'ada', name: 'Ada', since: 'yesterday' }, { id: 'ada', name: 'Ada', since: 5, participant: 'EF'.repeat(32) }],
      }),
    )
    expect(decoded).toEqual({
      op: 'catalogue',
      host: HOST,
      name: 'Box',
      // Bob stays; only his overlong description goes.
      agents: [{ id: 'ada', name: 'Ada' }, { id: 'bob', name: 'Bob' }],
      running: [{ id: 'ada', name: 'Ada', since: 5, participant: 'ef'.repeat(32) }],
    })
  })

  it('refuses to encode something the chat could not carry', () => {
    const agents = Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, name: 'x'.repeat(64), description: 'y'.repeat(140) }))
    expect(() => encodeControl({ op: 'catalogue', host: HOST, name: 'Box', agents, running: [] })).toThrow(/too long/)
  })

  describe('storage-grant', () => {
    const sk = new Uint8Array(32).fill(3)
    const grant = buildGrant({
      authoritySk: sk, roomId: 'a'.repeat(64), device: 'b'.repeat(64), server: 'grove.example.net', scopes: ['upload', 'get', 'delete'],
      bytes: 1073741824, grantId: 'c'.repeat(32), createdAt: 1_800_000_000, expiration: 1_802_592_000,
    })

    it('round trips an event exactly as sent, and the question', () => {
      const text = encodeControl({ op: 'storage-grant', event: grant })
      expect(text.length).toBeLessThan(800)
      expect(decodeControl(text)).toEqual({ op: 'storage-grant', event: grant })
      // Nothing mended: what the web app's snapshot custody compares is the JSON as sent.
      expect(JSON.stringify((decodeControl(text) as { event: unknown }).event)).toBe(JSON.stringify(grant))
      expect(decodeControl(encodeControl({ op: 'storage-grant?' }))).toEqual({ op: 'storage-grant?' })
    })

    it('carries revocations and resets, and the largest legal event fits one control message', () => {
      const parsed = (parseGroupEvent(grant) as { ok: true; parsed: ParsedGrant }).parsed
      expect(decodeControl(encodeControl({ op: 'storage-grant', event: buildRevocation(parsed, sk, parsed.createdAt + 1) }))).not.toBeNull()
      expect(decodeControl(encodeControl({ op: 'storage-grant', event: buildReset({ authoritySk: sk, roomId: 'a'.repeat(64), server: 'grove.example.net', createdAt: 1_800_000_000 }) }))).not.toBeNull()
      const server = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.')
      const biggest = buildGrant({
        authoritySk: sk, roomId: 'a'.repeat(64), device: 'b'.repeat(64), server, scopes: GRANT_SCOPES, bytes: (1n << 63n) - 1n,
        grantId: 'c'.repeat(32), createdAt: 1_800_000_000, expiration: 1_807_776_000, status: 'revoked',
      })
      const text = encodeControl({ op: 'storage-grant', event: biggest })
      expect(text.length).toBeLessThanOrEqual(1_100)
      expect(decodeControl(text)).toEqual({ op: 'storage-grant', event: biggest })
    })

    it('is null for anything not shaped like an event, or with anything extra', () => {
      const wrap = (event: unknown, extra: object = {}) => JSON.stringify({ op: 'storage-grant', event, ...extra })
      expect(decodeControl(wrap(grant, { extra: 1 }))).toBeNull()
      expect(decodeControl(wrap({ ...grant, extra: 1 }))).toBeNull()
      expect(decodeControl(wrap({ ...grant, kind: 1 }))).toBeNull()
      expect(decodeControl(wrap({ ...grant, tags: [['t', 1]] }))).toBeNull()
      expect(decodeControl(wrap({ ...grant, created_at: 1.5 }))).toBeNull()
      expect(decodeControl(wrap(null))).toBeNull()
      expect(decodeControl(wrap([]))).toBeNull()
      expect(decodeControl(JSON.stringify({ op: 'storage-grant' }))).toBeNull()
      expect(decodeControl(JSON.stringify({ op: 'storage-grant?', host: 'x' }))).toBeNull()
    })

    it('older readers drop what they do not know: an unknown op is still null', () => {
      expect(decodeControl(JSON.stringify({ op: 'storage-grant-v2', event: grant }))).toBeNull()
    })
  })
})

it('carries bounded migration fragments inside the encrypted control message schema', () => {
  const frame = { op: 'node-migration' as const, v: 1 as const, id: 'ab'.repeat(32), part: 0, total: 1, data: 'YWJj' }
  expect(decodeControl(encodeControl(frame))).toEqual(frame)
  for (const raw of [{ ...frame, total: 1_000_000 }, { ...frame, data: 'x'.repeat(2000) }, { ...frame, extra: true }, { ...frame, part: -1 }]) {
    expect(decodeControl(JSON.stringify(raw))).toBeNull()
  }
})

describe('the ask-first ops', () => {
  const sig = 'ab'.repeat(64)
  const bearer = 'cd'.repeat(32)

  it('round-trip, an admin\u2019s switch and the keeper\u2019s two signed words', () => {
    for (const op of [
      { op: 'ask-first', on: true },
      { op: 'ask-first', on: false },
      { op: 'ask-first-state', on: true, can: true, version: 1_800_000_000, sig },
      { op: 'ask-first-state', on: false, can: false, version: 0, sig },
      { op: 'link', bearer, version: 1_800_000_000, rotatedAt: 1_799_000_000, sig },
    ] as const) {
      expect(decodeControl(encodeControl(op))).toEqual(op)
    }
    // Hex is read in any case and kept lower-case.
    expect(decodeControl(JSON.stringify({ op: 'link', bearer: bearer.toUpperCase(), version: 1, rotatedAt: 1, sig: sig.toUpperCase() }))).toEqual({ op: 'link', bearer, version: 1, rotatedAt: 1, sig })
  })

  it('drops a malformed one', () => {
    for (const bad of [
      { op: 'ask-first' },
      { op: 'ask-first', on: 'yes' },
      { op: 'ask-first-state', on: true, version: 1, sig },
      { op: 'ask-first-state', on: true, can: true, version: -1, sig },
      { op: 'ask-first-state', on: true, can: true, version: 1, sig: 'nope' },
      { op: 'link', bearer: 'short', version: 1, rotatedAt: 1, sig },
      { op: 'link', bearer, version: 1.5, rotatedAt: 1, sig },
      { op: 'link', version: 1, rotatedAt: 1, sig },
      { op: 'link', bearer, version: 1, sig },
      { op: 'link', bearer, version: 1, rotatedAt: 0, sig },
    ]) {
      expect(decodeControl(JSON.stringify(bad)), JSON.stringify(bad)).toBeNull()
    }
  })
})
