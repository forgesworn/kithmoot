import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { unwrapForwardedSignal, unwrapSignal, wrapForwardedSignal } from '../src/signal.js'
import { initSync } from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { ForwardedFleetwing } from '../app/src/forwarded-fleetwing.js'
import { FrameOpener, FrameSealer, fragmentPacket, newPublication } from '../src/realtime/wire.js'
import { SLOT_KINDS, SLOT_ORDER } from '../src/peer-slots.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })
const id = (n: number) => n.toString(16).padStart(64, '0')
const members = Array.from({ length: 32 }, (_, i) => ({ device: id(i + 1), join: id(i + 1).slice(-32) }))
const context = { room: id(40), call: '12'.repeat(16), epoch: 0, generation: '23'.repeat(16), members }
const roomKey = crypto.getRandomValues(new Uint8Array(32))

it.each(SLOT_ORDER)('requires the signed %s publication before accepting a new stream', role => {
  const source = new ForwardedFleetwing(context, id(1))
  const listener = new ForwardedFleetwing({ ...context, members: members.slice().reverse() }, id(2))
  const pub = newPublication(id(1)), grant = source.issue(pub, role)
  const kind = SLOT_KINDS[role]
  const media = { kind, type: 'key' as const, timestampUs: 33_333, durationUs: 20_000,
    data: crypto.getRandomValues(new Uint8Array(kind === 'audio' ? 80 : 24_000)) }
  try {
    listener.accept(id(1), pub, role, grant)
    const up = new FrameSealer(pub, roomKey, source.sender(pub, role))
    const down = new FrameOpener(pub, roomKey, () => 0, listener.receiver(pub, role))
    const legacy = new FrameSealer(pub, roomKey)
    const unsigned = new FrameOpener(pub, roomKey)
    const parts = fragmentPacket(up.seal(media).packet)
    expect(parts[0][3]).toBe(50)
    for (const bytes of fragmentPacket(legacy.seal(media).packet)) expect(down.push(bytes)).toBeNull()
    for (const bytes of parts) expect(unsigned.push(bytes)).toBeNull()
    const decoded = parts.slice().reverse().map(bytes => down.push(bytes)).filter(Boolean)
    expect(decoded).toHaveLength(1)
    expect(Buffer.from(decoded[0]!.data).equals(Buffer.from(media.data))).toBe(true)
    for (const bytes of parts) expect(down.push(bytes)).toBeNull()
    expect(() => source.sender(pub, role)).toThrow()
    expect(() => listener.receiver(pub, role)).toThrow()
    up.close(); down.close(); legacy.close(); unsigned.close()
  } finally { source.close(); listener.close(); grant.key.fill(0) }
})

it('binds the current device joins, audience, room, call, generation, publisher, role and publication', () => {
  const source = new ForwardedFleetwing(context, id(1))
  const pub = newPublication(id(1)), grant = source.issue(pub, 'mic')
  const listener = new ForwardedFleetwing(context, id(2))
  try {
    for (const change of [{ room: id(100) }, { call: 'ed'.repeat(16) }, { generation: '11'.repeat(16) },
      { epoch: 1 }, { members: members.slice(0, -1) }, { members: members.map((m, i) => i === 1 ? { ...m, join: 'ab'.repeat(16) } : m) }]) {
      const other = new ForwardedFleetwing({ ...context, ...change }, id(2))
      try { expect(() => other.accept(id(1), pub, 'mic', grant)).toThrow() } finally { other.close() }
    }
    expect(() => new ForwardedFleetwing(context, id(55))).toThrow()
    expect(() => new ForwardedFleetwing({ ...context, members: [...members, members[0]] }, id(2))).toThrow()
    expect(() => new ForwardedFleetwing({ ...context, members: [members[0], members[0]] }, id(1))).toThrow()
    expect(() => source.issue(newPublication(id(1)), 'mic')).toThrow()
    expect(() => listener.accept(id(3), pub, 'mic', grant)).toThrow()
    expect(() => listener.accept(id(1), pub, 'screen-audio', grant)).toThrow()
    expect(() => listener.accept(id(1), newPublication(id(1)), 'mic', grant)).toThrow()
    expect(() => listener.issue(pub, 'mic')).toThrow()
    listener.accept(id(1), pub, 'mic', grant)
    expect(() => listener.accept(id(1), pub, 'mic', grant)).toThrow()
    expect(() => listener.receiver(pub, 'screen-audio')).toThrow()
    listener.close()
    expect(listener.signal.aborted).toBe(true)
    expect(() => listener.receiver(pub, 'mic')).toThrow()
  } finally { listener.close(); source.close(); grant.key.fill(0) }
})

it('separates generations even when an offline receiver still has the previous credentials', () => {
  // Use the same outer room key and publication here to isolate the effect
  // of replacing the Fleetwing grant. Real restarts use fresh IDs too.
  const before = new ForwardedFleetwing(context, id(1))
  const removed = new ForwardedFleetwing(context, id(2))
  const update = { ...context, generation: '45'.repeat(16), members: [
    members[0], ...members.slice(2), { device: id(80), join: 'cc'.repeat(16) },
  ] }
  const after = new ForwardedFleetwing(update, id(1))
  const joined = new ForwardedFleetwing(update, id(80))
  const pub = newPublication(id(1))
  const media = { kind: 'audio' as const, type: 'key' as const, timestampUs: 50, durationUs: 20_000, data: Uint8Array.of(9, 8, 7) }
  const handles: (FrameSealer | FrameOpener)[] = []
  try {
    const setup = (source: ForwardedFleetwing, listener: ForwardedFleetwing) => {
      const grant = source.issue(pub, 'mic')
      try { listener.accept(id(1), pub, 'mic', grant) } finally { grant.key.fill(0) }
      const up = new FrameSealer(pub, roomKey, source.sender(pub, 'mic'))
      const down = new FrameOpener(pub, roomKey, () => 0, listener.receiver(pub, 'mic'))
      handles.push(up, down)
      return { packet: fragmentPacket(up.seal(media).packet)[0], down }
    }
    const old = setup(before, removed)
    before.close()
    const current = setup(after, joined)
    // A failed signature must not advance either replay window or bind
    // a receiver to the other generation's random stream salt.
    expect(old.down.push(current.packet)).toBeNull()
    expect(current.down.push(old.packet)).toBeNull()
    expect(old.down.push(old.packet)).toMatchObject(media)
    expect(current.down.push(current.packet)).toMatchObject(media)
  } finally {
    for (const handle of handles) handle.close()
    before.close(); removed.close(); after.close(); joined.close()
  }
})

it('opens the exact four forwarded datagrams shared with the Android native and JVM tests', () => {
  const rows = readFileSync('test/fixtures/forwarded-fleetwing.txt', 'utf8').trim().split('\n').slice(1)
  expect(rows).toHaveLength(SLOT_ORDER.length)
  const listener = new ForwardedFleetwing({ ...context, epoch: 7 }, id(2))
  try {
    for (const [index, role] of SLOT_ORDER.entries()) {
      const [label, binding, publicHex, signedHex, datagramHex] = rows[index].split(' ')
      expect(label).toBe(role)
      const pub = { sender: id(1), id: (0xa1 + index).toString(16).repeat(16) }
      const grant = { binding, verificationKey: Buffer.from(publicHex, 'hex'), key: new Uint8Array(32).fill(0x10 + index) }
      listener.accept(pub.sender, pub, role, grant)
      const receiver = listener.receiver(pub, role)
      let signedBody: string | undefined
      const opener = new FrameOpener(pub, new Uint8Array(32).fill(0x30), () => 0, {
        open(bytes, metadata) {
          signedBody = Buffer.from(bytes).toString('hex')
          return receiver.open(bytes, metadata)
        },
      })
      try {
        const packet = Uint8Array.from(Buffer.from(datagramHex, 'hex'))
        expect(opener.push(packet)).toEqual({
          kind: SLOT_KINDS[role], type: role === 'screen' ? 'delta' : 'key', sequence: 0,
          timestampUs: 4_294_967_298, durationUs: SLOT_KINDS[role] === 'video' ? 66_667 : 20_000,
          data: Uint8Array.from({ length: 14 }, (_, i) => i + index),
        })
        expect(signedBody).toBe(signedHex)
        expect(opener.push(packet)).toBeNull()
      } finally { opener.close() }
    }
  } finally { listener.close() }
})

it('wraps all roles once per admitted recipient and refuses a stale or partial grant batch atomically', () => {
  const keys = members.map(() => generateSecretKey())
  const devices = keys.map(key => getPublicKey(key))
  const audience = { ...context, members: members.map((member, i) => ({ ...member, device: devices[i] })) }
  const source = new ForwardedFleetwing(audience, devices[0])
  const listener = new ForwardedFleetwing(audience, devices[1])
  const rejoined = new ForwardedFleetwing({ ...audience, members: audience.members.map((member, i) =>
    i === 1 ? { ...member, join: 'ff'.repeat(16) } : member) }, devices[1])
  const tracks = { mic: newPublication(devices[0]), camera: newPublication(devices[0]),
    screen: newPublication(devices[0]), 'screen-audio': newPublication(devices[0]) }
  try {
    expect(() => source.wrapGrants(tracks, keys[1])).toThrow()
    const wraps = source.wrapGrants(tracks, keys[0])
    expect(wraps.size).toBe(31)
    expect(wraps.has(devices[0])).toBe(false)
    const event = wraps.get(devices[1])!
    const opts = { recipientSk: keys[1], roomId: context.room }
    expect(unwrapSignal(event, opts)).toBeNull()
    const identified = unwrapForwardedSignal(event, opts)!
    expect(identified.from).toBe(devices[0])
    const { grants } = identified.body
    expect(JSON.stringify(event)).not.toContain(grants.mic!.slice(96, 160))
    expect(unwrapForwardedSignal(event, { ...opts, roomId: id(888) })).toBeNull()
    expect(unwrapForwardedSignal(event, { ...opts, recipientSk: keys[2] })).toBeNull()
    expect(listener.acceptWrapped(event, keys[1], tracks, event.created_at + 3600)).toBe(false)
    expect(listener.acceptWrapped(wraps.get(devices[2])!, keys[1], tracks)).toBe(false)
    expect(rejoined.acceptWrapped(event, keys[1], tracks)).toBe(false)
    expect(listener.acceptWrapped(event, keys[1], { mic: tracks.mic })).toBe(false)
    const forged = wrapForwardedSignal(context.room, grants, { senderSk: keys[2], recipientPubkey: devices[1] })
    expect(listener.acceptWrapped(forged, keys[1], tracks)).toBe(false)
    expect(listener.acceptWrapped(event, keys[1], { ...tracks, 'screen-audio': newPublication(devices[0]) })).toBe(false)
    expect(() => listener.receiver(tracks.mic, 'mic')).toThrow()
    const lookups: string[] = []
    const approved = (from: string) => {
      lookups.push(from)
      return from === devices[0] ? tracks : undefined
    }
    expect(listener.acceptWrapped(wraps.get(devices[2])!, keys[1], approved)).toBe(false)
    const outside = wrapForwardedSignal(context.room, grants, { senderSk: generateSecretKey(), recipientPubkey: devices[1] })
    expect(listener.acceptWrapped(outside, keys[1], approved)).toBe(false)
    expect(lookups).toEqual([])
    expect(listener.acceptWrapped(forged, keys[1], approved)).toBe(false)
    expect(listener.acceptWrapped(event, keys[1], approved)).toBe(true)
    expect(listener.acceptWrapped(event, keys[1], approved)).toBe(false)
    expect(lookups).toEqual([devices[2], devices[0]])
    for (const role of SLOT_ORDER) {
      const meta = Uint8Array.of(1, 2, 3)
      const sealed = source.sender(tracks[role], role).seal(meta, meta)
      expect(listener.receiver(tracks[role], role).open(sealed, meta)).toEqual(meta)
    }
    listener.close()
    expect(listener.acceptWrapped(event, keys[1], tracks)).toBe(false)
  } finally { source.close(); listener.close(); rejoined.close() }
})

it('installs the same encrypted grant fixture as Android and verifies each corresponding media frame', () => {
  const fixture = JSON.parse(readFileSync('test/fixtures/forwarded-grants.json', 'utf8'))
  const sender = getPublicKey(new Uint8Array(32).fill(7))
  const sk = new Uint8Array(32).fill(10)
  const device = getPublicKey(sk)
  const listener = new ForwardedFleetwing({ ...context, room: 'cd'.repeat(32), epoch: 7,
    members: [{ device: sender, join: '14'.repeat(16) }, { device, join: '15'.repeat(16) }] }, device)
  const tracks = Object.fromEntries(SLOT_ORDER.map((role, i) =>
    [role, { sender, id: (0xa1 + i).toString(16).repeat(16) }]))
  try {
    expect(listener.acceptWrapped(fixture.wrap, sk, tracks, fixture.wrap.created_at)).toBe(true)
    for (const role of SLOT_ORDER) {
      const pub = tracks[role]
      const opener = new FrameOpener(pub, new Uint8Array(32).fill(0x30), () => 0, listener.receiver(pub, role))
      try {
        const frame = opener.push(Uint8Array.from(Buffer.from(fixture.packets[role], 'hex')))
        expect(new TextDecoder().decode(frame?.data)).toBe(role)
      } finally { opener.close() }
    }
  } finally { listener.close() }
})
