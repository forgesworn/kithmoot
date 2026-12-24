import { describe, it, expect, vi } from 'vitest'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { PresenceLedger, RoomWatch, type WatchedRekey } from './room-watch.js'
import { deriveRoom } from '../../src/room.js'
import { createDeviceCredential } from '../../src/credential.js'
import { localIdentity } from '../../src/identity.js'
import { encodeRosterEvent } from '../../src/roster.js'
import { ChatLog, encodeChatEvent } from '../../src/chat.js'
import { decodeDeliveryReceipt, deliveryReceiptIdHash } from '../../src/delivery-receipt.js'
import type { ReceiptPublisher } from '../../src/delivery-receipt-writer.js'
import { deriveEpoch, encodeRekeyEvent, encodeRekeyEvents, generateEpochSecret, type RoomEpoch } from '../../src/epoch.js'
import { generateSealKey } from '../../src/seal.js'
import { CONTROL_CHANNEL, encodeControl } from '../../src/control.js'
import { renameRoomOp } from '../../src/room-name.js'
import { issueKindredProof } from '../../src/access.js'
import { PRESENCE_TTL_SECONDS } from '../../src/session.js'
import { SimRelay, SimTransport } from '../../test/sim-relay.js'
import { KINDS } from '../../src/kinds.js'
import { callBellListenTags, encodeCallBellEvent, type CallBell } from '../../src/call-bell.js'
import type { Filter } from 'nostr-tools/filter'
import type { DeviceCredential, KindredProof, RosterEntry } from '../../src/types.js'

const NOW = 1_800_000_000

/** Shaped like an entry; the ledger checks nothing cryptographic, so
 *  nothing here is signed. */
function entry(over: Partial<RosterEntry> & { device: string; participant: string }): RosterEntry {
  return { credential: {} as DeviceCredential, tracks: [], claims: {}, updatedAt: NOW, ...over }
}

describe('PresenceLedger', () => {
  it('groups devices by person, marks an agent, and lets the latest name win', () => {
    const ledger = new PresenceLedger()
    expect(ledger.ingest(entry({ device: 'd1', participant: 'p1', name: 'Ada', updatedAt: NOW }), NOW)).toBe(true)
    expect(ledger.ingest(entry({ device: 'd2', participant: 'p1', name: 'Ada L', updatedAt: NOW + 1 }), NOW + 1)).toBe(true)
    expect(ledger.ingest(entry({ device: 'd3', participant: 'p2', name: 'Bot', agent: true }), NOW + 1)).toBe(true)
    const present = ledger.present(NOW + 2)
    expect(present).toEqual([
      { participant: 'p1', name: 'Ada L', devices: 2, agent: false },
      { participant: 'p2', name: 'Bot', devices: 1, agent: true },
    ])
  })

  it('carries a declared Lightning address only for an agent', () => {
    const ledger = new PresenceLedger()
    ledger.ingest(entry({ device: 'd1', participant: 'p1', name: 'Ada', zap: 'ada@example.com' }), NOW)
    ledger.ingest(entry({ device: 'd2', participant: 'p2', name: 'Bot', agent: true, zap: 'maker@example.com' }), NOW)
    ledger.ingest(entry({ device: 'd3', participant: 'p3', name: 'Quiet', agent: true }), NOW)
    const byParticipant = new Map(ledger.present(NOW + 1).map((p) => [p.participant, p]))
    expect(byParticipant.get('p1')).not.toHaveProperty('zap')
    expect(byParticipant.get('p2')?.zap).toBe('maker@example.com')
    expect(byParticipant.get('p3')).not.toHaveProperty('zap')
  })

  it('refuses an entry stamped before the presence window, however recently it was delivered', () => {
    // Every relay this project has been pointed at replays the last few
    // dozen roster entries to a new subscriber: the final heartbeat of
    // every device that ever died without a goodbye.
    const ledger = new PresenceLedger()
    expect(ledger.ingest(entry({ device: 'd1', participant: 'p1', updatedAt: NOW - PRESENCE_TTL_SECONDS - 1 }), NOW)).toBe(false)
    expect(ledger.present(NOW)).toEqual([])
    expect(ledger.ingest(entry({ device: 'd1', participant: 'p1', updatedAt: NOW - PRESENCE_TTL_SECONDS + 1 }), NOW)).toBe(true)
    expect(ledger.present(NOW)).toHaveLength(1)
  })

  it('drops a device that says goodbye at once, and a late entry from before the goodbye cannot bring it back', () => {
    const ledger = new PresenceLedger()
    ledger.ingest(entry({ device: 'd1', participant: 'p1', updatedAt: NOW }), NOW)
    expect(ledger.ingest(entry({ device: 'd1', participant: 'p1', updatedAt: NOW + 5, left: true }), NOW + 5)).toBe(true)
    expect(ledger.present(NOW + 5)).toEqual([])
    expect(ledger.ingest(entry({ device: 'd1', participant: 'p1', updatedAt: NOW + 3 }), NOW + 6)).toBe(false)
    expect(ledger.present(NOW + 6)).toEqual([])
    // Stamped after the goodbye: they really are back.
    expect(ledger.ingest(entry({ device: 'd1', participant: 'p1', updatedAt: NOW + 7 }), NOW + 7)).toBe(true)
    expect(ledger.present(NOW + 7)).toHaveLength(1)
  })

  it('lets a device lapse when it has not been heard from inside the window, by our clock', () => {
    const ledger = new PresenceLedger()
    ledger.ingest(entry({ device: 'd1', participant: 'p1', updatedAt: NOW }), NOW)
    expect(ledger.present(NOW + PRESENCE_TTL_SECONDS - 1)).toHaveLength(1)
    expect(ledger.present(NOW + PRESENCE_TTL_SECONDS + 1)).toEqual([])
  })

  it('never lets an older entry overwrite a newer one for the same device', () => {
    const ledger = new PresenceLedger()
    ledger.ingest(entry({ device: 'd1', participant: 'p1', name: 'New', updatedAt: NOW + 10 }), NOW + 10)
    expect(ledger.ingest(entry({ device: 'd1', participant: 'p1', name: 'Old', updatedAt: NOW }), NOW + 11)).toBe(false)
    expect(ledger.present(NOW + 11)[0]?.name).toBe('New')
  })
})

async function member(roomId: string, name: string, agent = false, proof?: (participant: string) => KindredProof) {
  const deviceSk = generateSecretKey()
  const participantSk = generateSecretKey()
  const participant = getPublicKey(participantSk)
  const credential = await createDeviceCredential({
    identity: localIdentity(participantSk),
    devicePubkey: getPublicKey(deviceSk),
    roomId,
    expiresAt: NOW + 3600,
  })
  const base = { participant, device: getPublicKey(deviceSk), credential, name, ...(proof ? { proof: proof(participant) } : {}) }
  return {
    participant,
    deviceSk,
    credential,
    heartbeat: (updatedAt: number, left = false): RosterEntry => ({
      ...base,
      tracks: [],
      claims: {},
      updatedAt,
      ...(agent ? { agent: true } : {}),
      ...(left ? { left: true } : {}),
    }),
  }
}

describe('RoomWatch', () => {
  it('counts what is new in the chat by the library’s own rules, and publishes nothing', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(9))
    const relay = new SimRelay()
    const published: number[] = []
    relay.subscribe([{}], (event) => void published.push(event.kind))
    let clock = NOW
    let changes = 0
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, now: () => clock, onChange: () => changes++ })
    const ada = await member(roomId, 'Ada')
    const send = (text: string, sentAt: number, deviceSk = ada.deviceSk) =>
      new SimTransport(relay).publish(
        encodeChatEvent({ id: text, participant: ada.participant, device: getPublicKey(deviceSk), credential: ada.credential, text, sentAt }, { roomId, roomKey, deviceSk }),
      )
    await send('one', NOW - 100)
    await send('two', NOW - 50)
    await send('three', NOW - 10)
    const observer = 'f'.repeat(64)
    expect(watch.unread(0, observer)).toEqual({ people: 3, agents: 0 })
    expect(watch.unread(NOW - 50, observer)).toEqual({ people: 1, agents: 0 })
    expect(watch.unread(NOW, observer)).toEqual({ people: 0, agents: 0 })
    expect(changes).toBe(3)
    // A message signed by a device the credential does not name is refused
    // here exactly as it is in a member's own log.
    await send('forged', NOW - 5, generateSecretKey())
    expect(watch.unread(0, observer)).toEqual({ people: 3, agents: 0 })
    // The sender's own messages never count, even read back through a
    // watch that never joined the room.
    expect(watch.unread(0, ada.participant)).toEqual({ people: 0, agents: 0 })
    clock = NOW + 1
    expect(published.every((kind) => kind === 1460), 'the watch published something').toBe(true)
    watch.close()
  })

  it('counts a later message in the same second until that message was actually read', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(10))
    const relay = new SimRelay()
    const transport = new SimTransport(relay)
    const watch = new RoomWatch({ transport, roomId, roomKey, now: () => NOW })
    const ada = await member(roomId, 'Ada')
    const send = (id: string) => transport.publish(encodeChatEvent({ id, participant: ada.participant, device: getPublicKey(ada.deviceSk), credential: ada.credential, text: id, sentAt: NOW }, { roomId, roomKey, deviceSk: ada.deviceSk }))
    await send('seen')
    await send('arrived-after-switching')
    const observer = 'f'.repeat(64)
    expect(watch.unread(NOW, observer, undefined, ['seen'])).toEqual({ people: 1, agents: 0 })
    expect(watch.unread(NOW, observer, undefined, ['seen', 'arrived-after-switching'])).toEqual({ people: 0, agents: 0 })
    expect(watch.unread(NOW, observer)).toEqual({ people: 0, agents: 0 })
    watch.close()
  })

  it('preserves remote same-second tie-breaker ids and agrees between unread counts and mentions', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(15))
    const relay = new SimRelay()
    const transport = new SimTransport(relay)
    const watch = new RoomWatch({ transport, roomId, roomKey, now: () => NOW })
    const ada = await member(roomId, 'Ada')
    const observer = 'f'.repeat(64)
    const send = (id: string, mentions?: string[]) => transport.publish(encodeChatEvent({
      id, participant: ada.participant, device: getPublicKey(ada.deviceSk), credential: ada.credential, text: id, sentAt: NOW,
      ...(mentions ? { mentions } : {}),
    }, { roomId, roomKey, deviceSk: ada.deviceSk }))
    await send('aaa', [observer])
    await send('mmm', [observer])
    await send('zzz', [observer])

    // Remote read position { at: NOW, id: 'mmm' } marks <= 'mmm' read and keeps 'zzz' unread and mentioned.
    expect(watch.unread(NOW, observer, undefined, ['mmm'], 'mmm')).toEqual({ people: 1, agents: 0 })
    expect(watch.hasUnreadMention(NOW, observer, undefined, ['mmm'], 'mmm')).toBe(true)

    // Advancing remote read position to 'zzz' clears both unread count and mention together.
    expect(watch.unread(NOW, observer, undefined, ['mmm', 'zzz'], 'zzz')).toEqual({ people: 0, agents: 0 })
    expect(watch.hasUnreadMention(NOW, observer, undefined, ['mmm', 'zzz'], 'zzz')).toBe(false)

    // Legacy timestamp-only read (no readIds or readUpToId) clears both unread count and mention together.
    expect(watch.unread(NOW, observer)).toEqual({ people: 0, agents: 0 })
    expect(watch.hasUnreadMention(NOW, observer)).toBe(false)
    watch.close()
  })

  it('splits people from agents, and knows the viewer by name even though a watch never joins the roster', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(12))
    const relay = new SimRelay()
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, now: () => NOW })
    const ada = await member(roomId, 'Ada')
    const bot = await member(roomId, 'Bot', true)
    const transport = new SimTransport(relay)
    await transport.publish(encodeRosterEvent(bot.heartbeat(NOW), { roomId, roomKey, deviceSk: bot.deviceSk }))
    const send = (participant: typeof ada, text: string, sentAt: number) =>
      transport.publish(encodeChatEvent(
        { id: text, participant: participant.participant, device: getPublicKey(participant.deviceSk), credential: participant.credential, text, sentAt },
        { roomId, roomKey, deviceSk: participant.deviceSk },
      ))
    await send(ada, 'hello', NOW - 10)
    // The bot names the viewer by their display name in plain text, never
    // on the wire as a `mentions` field - the legacy reading `mentionsOf`
    // still has to work here, off a roster this watch built itself.
    await send(bot, 'over to Tally', NOW - 5)
    await send(bot, 'over to you', NOW - 4)
    expect(watch.unread(0, 't'.repeat(64), 'Tally')).toEqual({ people: 1, agents: 1 })
    watch.close()
  })

  it('does not count a message its own author has retracted, so the rooms list and the desktop badge agree', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(13))
    const relay = new SimRelay()
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, now: () => NOW })
    const ada = await member(roomId, 'Ada')
    const transport = new SimTransport(relay)
    const send = (id: string, text: string, sentAt: number, extra: Record<string, unknown> = {}) =>
      transport.publish(encodeChatEvent(
        { id, participant: ada.participant, device: getPublicKey(ada.deviceSk), credential: ada.credential, text, sentAt, ...extra },
        { roomId, roomKey, deviceSk: ada.deviceSk },
      ))
    await send('m1', 'oops', NOW - 10)
    await send('r1', 'Retracted a message', NOW - 5, { retracts: 'm1' })
    expect(watch.unread(0, 't'.repeat(64))).toEqual({ people: 0, agents: 0 })
    watch.close()
  })

  it('hears who is in the room from their heartbeats, says when it has had the chance to, and drops a goodbye', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(10))
    const relay = new SimRelay()
    let clock = NOW
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, now: () => clock })
    expect(watch.settled).toBe(false)
    expect(watch.present()).toEqual([])

    const ada = await member(roomId, 'Ada')
    const bot = await member(roomId, 'Bot', true)
    const transport = new SimTransport(relay)
    await transport.publish(encodeRosterEvent(ada.heartbeat(NOW), { roomId, roomKey, deviceSk: ada.deviceSk }))
    await transport.publish(encodeRosterEvent(bot.heartbeat(NOW), { roomId, roomKey, deviceSk: bot.deviceSk }))
    expect(watch.present()).toEqual([
      { participant: ada.participant, name: 'Ada', devices: 1, agent: false },
      { participant: bot.participant, name: 'Bot', devices: 1, agent: true },
    ])
    clock = NOW + 30
    expect(watch.settled).toBe(true)

    await transport.publish(encodeRosterEvent(ada.heartbeat(NOW + 30, true), { roomId, roomKey, deviceSk: ada.deviceSk }))
    expect(watch.present().map((p) => p.name)).toEqual(['Bot'])
    watch.close()
  })

  it('keeps the room’s gate on what it hears, as a member would', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(11))
    const hostSk = generateSecretKey()
    const policy = { tier: 'kith' as const, admitted: [getPublicKey(hostSk)] }
    const relay = new SimRelay()
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, policy, now: () => NOW })
    const stranger = await member(roomId, 'Stranger')
    const guest = await member(roomId, 'Guest', false, (participant) =>
      issueKindredProof({ hostSk, participant, tier: 'kith', roomId, expiresAt: NOW + 3600 }),
    )
    const transport = new SimTransport(relay)
    await transport.publish(encodeRosterEvent(stranger.heartbeat(NOW), { roomId, roomKey, deviceSk: stranger.deviceSk }))
    await transport.publish(encodeRosterEvent(guest.heartbeat(NOW), { roomId, roomKey, deviceSk: guest.deviceSk }))
    expect(watch.present().map((p) => p.name)).toEqual(['Guest'])
    watch.close()
  })

  it('reads the room where it was last seen: chat, presence and its shared name under a later epoch', async () => {
    const secret = new Uint8Array(32).fill(13)
    const { roomId, roomKey } = deriveRoom(secret)
    const keys = deriveEpoch({ epoch: 2, secret: new Uint8Array(32).fill(14) })
    const epoch = { epoch: 2, id: keys.id, key: keys.key }
    const relay = new SimRelay()
    let changes = 0
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, epoch, now: () => NOW, onChange: () => changes++ })
    const ada = await member(roomId, 'Ada')
    const transport = new SimTransport(relay)
    const message = (text: string, sentAt: number) => ({ id: `${text}-${sentAt}`, participant: ada.participant, device: getPublicKey(ada.deviceSk), credential: ada.credential, text, sentAt })
    const rename = (name: string, sentAt: number, under?: typeof epoch) =>
      transport.publish(encodeChatEvent(message(encodeControl(renameRoomOp(name, sentAt * 1000)), sentAt),
        { roomId, roomKey, deviceSk: ada.deviceSk, channel: CONTROL_CHANNEL, ...(under ? { epoch: under } : {}) }))
    // Under epoch 0, which the room has left: not read.
    await rename('Stale', NOW - 30)
    await transport.publish(encodeChatEvent(message('old', NOW - 30), { roomId, roomKey, deviceSk: ada.deviceSk }))
    expect(watch.roomName()).toBeUndefined()
    expect(watch.messages()).toEqual([])
    // Under the epoch it is in now: read.
    await rename('The moot', NOW - 20, epoch)
    expect(watch.roomName()?.name).toBe('The moot')
    expect(watch.roomName()?.by).toBe(ada.participant)
    await rename('Newer', NOW - 10, epoch)
    await rename('Older', NOW - 15, epoch)
    expect(watch.roomName()?.name).toBe('Newer')
    await transport.publish(encodeChatEvent(message('hello', NOW - 5), { roomId, roomKey, deviceSk: ada.deviceSk, epoch }))
    expect(watch.messages().map((m) => m.text)).toEqual(['hello'])
    await transport.publish(encodeRosterEvent(ada.heartbeat(NOW), { roomId, roomKey, deviceSk: ada.deviceSk, epoch }))
    expect(watch.present().map((p) => p.name)).toEqual(['Ada'])
    expect(changes).toBeGreaterThanOrEqual(5)
    watch.close()
  })

  it('reads a rename in a room never rekeyed, and none in a quiet room', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(15))
    const relay = new SimRelay({ replay: true })
    const ada = await member(roomId, 'Ada')
    const op = encodeChatEvent(
      { id: 'n', participant: ada.participant, device: getPublicKey(ada.deviceSk), credential: ada.credential, text: encodeControl(renameRoomOp('Kitchen', (NOW - 5) * 1000)), sentAt: NOW - 5 },
      { roomId, roomKey, deviceSk: ada.deviceSk, channel: CONTROL_CHANNEL },
    )
    await new SimTransport(relay).publish(op)
    // Already on the relay when the watch opens, as on a cold start.
    // Read as the watch opens, so the caller asks for it then rather than
    // waiting for a change.
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, now: () => NOW })
    const quiet = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, quiet: true, now: () => NOW })
    expect(watch.roomName()?.name).toBe('Kitchen')
    expect(quiet.roomName()).toBeUndefined()
    watch.close()
    quiet.close()
  })

  it('hands each control message over once, as a keeper asks its admins, and nothing in a quiet room', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(16))
    const relay = new SimRelay({ replay: true })
    const keeper = await member(roomId, 'Keeper')
    const ask = (id: string, sentAt: number) => encodeChatEvent(
      { id, participant: keeper.participant, device: getPublicKey(keeper.deviceSk), credential: keeper.credential, sentAt,
        text: encodeControl({ op: 'approval-request', id: `knock-${id}`, text: 'Rowan wants to join', options: ['let in', 'not now'], expiresAt: NOW + 60, knock: { name: 'Rowan', verified: false } }) },
      { roomId, roomKey, deviceSk: keeper.deviceSk, channel: CONTROL_CHANNEL },
    )
    await new SimTransport(relay).publish(ask('a', NOW - 5))
    const heard: string[] = [], hush: string[] = []
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, now: () => NOW, onControl: (m) => heard.push(m.text) })
    const quiet = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, quiet: true, now: () => NOW, onControl: (m) => hush.push(m.text) })
    // One already there as the watch opens, then one live.
    expect(heard).toHaveLength(1)
    await new SimTransport(relay).publish(ask('b', NOW - 1))
    await vi.waitFor(() => expect(heard).toHaveLength(2))
    expect(heard.map((text) => (JSON.parse(text) as { id: string }).id)).toEqual(['knock-a', 'knock-b'])
    expect(hush).toEqual([])
    watch.close()
    quiet.close()
  })

  describe('following rekeys', () => {
    const secret = new Uint8Array(32).fill(31)
    const { roomId, roomKey } = deriveRoom(secret)
    const authoritySk = generateSecretKey()
    const authority = getPublicKey(authoritySk)
    const deviceSk = generateSecretKey()
    const device = getPublicKey(deviceSk)
    const keysOf = (e: RoomEpoch) => deriveEpoch(e)
    const zero = { epoch: 0, id: roomId, key: roomKey }
    const rekey = (from: { epoch: number; id: string; key: Uint8Array }, next: RoomEpoch, opts: { recipients?: Parameters<typeof encodeRekeyEvent>[0]['recipients']; removed?: string[]; closed?: boolean; scheduled?: boolean; sk?: Uint8Array; at?: number } = {}) =>
      encodeRekeyEvent({
        roomId,
        authoritySk: opts.sk ?? authoritySk,
        current: from,
        next,
        recipients: opts.recipients ?? [device],
        removed: opts.removed ?? [],
        ...(opts.closed ? { closed: true } : {}),
        ...(opts.scheduled ? { scheduled: true } : {}),
        commit: true,
        now: opts.at ?? NOW - 10,
      })

    it('follows a rekey with this device\u2019s copy: reads the new epoch, keeps reading the one left, and says so', async () => {
      const relay = new SimRelay()
      const moved: WatchedRekey[] = []
      let changes = 0
      const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, authority, deviceSk, now: () => NOW, onEpoch: (m) => moved.push(m), onChange: () => changes++ })
      const ada = await member(roomId, 'Ada')
      const transport = new SimTransport(relay)
      const message = (text: string, sentAt: number) => ({ id: `${text}-${sentAt}`, participant: ada.participant, device: getPublicKey(ada.deviceSk), credential: ada.credential, text, sentAt })
      await transport.publish(encodeChatEvent(message('before', NOW - 20), { roomId, roomKey, deviceSk: ada.deviceSk }))

      const one = { epoch: 1, secret: generateEpochSecret() }
      await transport.publish(rekey(zero, one, { scheduled: true }))
      expect(watch.epoch).toBe(1)
      expect(moved).toHaveLength(1)
      expect(moved[0]!.epoch).toEqual(one)
      expect(moved[0]!.left).toEqual(zero)
      expect(moved[0]!.notice).toMatchObject({ epoch: 1, scheduled: true, at: NOW - 10 })
      expect(changes).toBeGreaterThan(0)

      // The new epoch is read; the one left still is, for a late message.
      const under = { id: keysOf(one).id, key: keysOf(one).key }
      await transport.publish(encodeChatEvent(message('after', NOW - 5), { roomId, roomKey, deviceSk: ada.deviceSk, epoch: under }))
      await transport.publish(encodeChatEvent(message('late', NOW - 15), { roomId, roomKey, deviceSk: ada.deviceSk }))
      expect(watch.messages().map((m) => m.text)).toEqual(['before', 'late', 'after'])
      // Presence is read there too, and no longer under epoch 0.
      await transport.publish(encodeRosterEvent(ada.heartbeat(NOW), { roomId, roomKey, deviceSk: ada.deviceSk, epoch: under }))
      expect(watch.present().map((p) => p.name)).toEqual(['Ada'])
      watch.close()
    })

    it('follows a rekey that did not fit in one event, its parts arriving before the event that names them', async () => {
      const relay = new SimRelay()
      const transport = new SimTransport(relay)
      const one = { epoch: 1, secret: generateEpochSecret() }
      // This device last, so that its copy is in a part.
      const others = Array.from({ length: 8 }, () => getPublicKey(generateSecretKey()))
      const [primary, ...parts] = encodeRekeyEvents({
        roomId, authoritySk, current: zero, next: one, recipients: [...others, device], removed: [], commit: true, now: NOW - 10, maxBytes: 1_500,
      })
      expect(parts.length).toBeGreaterThan(0)
      const unreachable = vi.fn()
      const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, authority, deviceSk, now: () => NOW, onUnreachable: unreachable })
      for (const part of parts) await transport.publish(part)
      expect(watch.epoch).toBe(0)
      await transport.publish(primary!)
      expect(watch.epoch).toBe(1)
      expect(unreachable).not.toHaveBeenCalled()
      watch.close()
      // The copy was in a part: with none of them, the watch cannot follow.
      const bare = new SimRelay()
      const alone = vi.fn()
      const without = new RoomWatch({ transport: new SimTransport(bare), roomId, roomKey, authority, deviceSk, now: () => NOW, onUnreachable: alone })
      await new SimTransport(bare).publish(primary!)
      expect(without.epoch).toBe(0)
      expect(alone).toHaveBeenCalledOnce()
      without.close()
    })

    it('catches up through several replayed rekeys, the later ones sealed to its seal key', async () => {
      const relay = new SimRelay({ replay: true })
      const seal = generateSealKey()
      const participantSk = generateSecretKey()
      const credential = await createDeviceCredential({ identity: localIdentity(participantSk), devicePubkey: device, roomId, expiresAt: NOW + 3600, seal: seal.pubkey })
      const one = { epoch: 1, secret: generateEpochSecret() }
      const two = { epoch: 2, secret: generateEpochSecret() }
      const three = { epoch: 3, secret: generateEpochSecret() }
      const transport = new SimTransport(relay)
      // Out of order, as relays deliver.
      await transport.publish(rekey(keysOf(two), three, { recipients: [{ device, credential }], at: NOW - 3 }))
      await transport.publish(rekey(zero, one, { at: NOW - 9 }))
      await transport.publish(rekey(keysOf(one), two, { recipients: [{ device, credential }], at: NOW - 6 }))
      const moved: WatchedRekey[] = []
      const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, authority, deviceSk, sealSks: () => [seal.secretKey], now: () => NOW, onEpoch: (m) => moved.push(m) })
      expect(watch.epoch).toBe(3)
      expect(moved.map((m) => [m.left.epoch, m.epoch.epoch, m.notice.at])).toEqual([[0, 1, NOW - 9], [1, 2, NOW - 6], [2, 3, NOW - 3]])
      watch.close()

      // Without the seal key it opens the first, and stops at the second.
      const without = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, authority, deviceSk, now: () => NOW })
      expect(without.epoch).toBe(1)
      without.close()
    })

    it('starts from the epoch it was given, and reads the epochs kept before it', async () => {
      const relay = new SimRelay({ replay: true })
      const one = { epoch: 1, secret: generateEpochSecret() }
      const two = { epoch: 2, secret: generateEpochSecret() }
      const ada = await member(roomId, 'Ada')
      const transport = new SimTransport(relay)
      const message = (text: string, sentAt: number) => ({ id: `${text}-${sentAt}`, participant: ada.participant, device: getPublicKey(ada.deviceSk), credential: ada.credential, text, sentAt })
      await transport.publish(encodeChatEvent(message('in epoch 1', NOW - 20), { roomId, roomKey, deviceSk: ada.deviceSk, epoch: keysOf(one) }))
      await transport.publish(rekey(keysOf(one), two))
      const moved: WatchedRekey[] = []
      const watch = new RoomWatch({
        transport: new SimTransport(relay),
        roomId,
        roomKey,
        authority,
        deviceSk,
        epoch: keysOf(one),
        pastEpochs: [{ leftAt: NOW - 30 }],
        now: () => NOW,
        onEpoch: (m) => moved.push(m),
      })
      expect(watch.epoch).toBe(2)
      expect(moved.map((m) => m.left.epoch)).toEqual([1])
      expect(watch.messages().map((m) => m.text)).toEqual(['in epoch 1'])
      watch.close()
    })

    it('asks for its roster and the authority\u2019s rekeys in one REQ, and opens it again once per rekey followed', async () => {
      const relay = new SimRelay()
      const reqs: Filter[][] = []
      class Counting extends SimTransport {
        override subscribe(filters: Filter[], onEvent: (event: Event) => void, onEose?: () => void): () => void {
          reqs.push(filters)
          return super.subscribe(filters, onEvent, onEose)
        }
      }
      const kindsOf = (filters: Filter[]) => filters.flatMap((f) => f.kinds ?? [])
      const roomReqs = () => reqs.filter((filters) => kindsOf(filters).includes(KINDS.ROSTER))
      const watch = new RoomWatch({ transport: new Counting(relay), roomId, roomKey, authority, deviceSk, now: () => NOW })
      // Chat, control, and the room: never a REQ of its own for rekeys.
      expect(reqs).toHaveLength(3)
      expect(reqs.filter((filters) => kindsOf(filters).includes(KINDS.ROOM_REKEY))).toEqual(roomReqs())
      expect(roomReqs()).toEqual([[
        { kinds: [KINDS.ROSTER], '#d': [roomId] },
        { kinds: [KINDS.ROOM_REKEY, KINDS.ROOM_REKEY_SHARD], '#d': [roomId], authors: [authority] },
      ]])

      const one = { epoch: 1, secret: generateEpochSecret() }
      await new SimTransport(relay).publish(rekey(zero, one))
      expect(watch.epoch).toBe(1)
      // Opened again once, under the new epoch, still carrying the rekeys.
      expect(roomReqs()).toHaveLength(2)
      expect(roomReqs()[1]).toEqual([
        { kinds: [KINDS.ROSTER], '#d': [keysOf(one).id] },
        { kinds: [KINDS.ROOM_REKEY, KINDS.ROOM_REKEY_SHARD], '#d': [roomId], authors: [authority] },
      ])
      watch.close()

      // A watch that cannot open a copy asks for the roster alone.
      reqs.length = 0
      const keyless = new RoomWatch({ transport: new Counting(relay), roomId, roomKey, authority, now: () => NOW })
      expect(roomReqs()).toEqual([[{ kinds: [KINDS.ROSTER], '#d': [roomId] }]])
      keyless.close()
    })

    it('stays where it is when the rekey has no copy for it: removed, closed, or signed by somebody else', async () => {
      const relay = new SimRelay({ replay: true })
      const transport = new SimTransport(relay)
      const someone = getPublicKey(generateSecretKey())
      const one = { epoch: 1, secret: generateEpochSecret() }
      const removing = rekey(zero, one, { recipients: [someone], removed: [getPublicKey(generateSecretKey())] })
      await transport.publish(removing)
      const moved: WatchedRekey[] = []
      let unreachable = 0
      const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, authority, deviceSk, now: () => NOW, onEpoch: (m) => moved.push(m), onUnreachable: () => { unreachable++ } })
      expect(watch.epoch).toBe(0)
      expect(unreachable).toBe(1)

      // Closing seals the secret to nobody.
      const closedRelay = new SimRelay({ replay: true })
      await new SimTransport(closedRelay).publish(rekey(zero, one, { recipients: [], closed: true }))
      const closed = new RoomWatch({ transport: new SimTransport(closedRelay), roomId, roomKey, authority, deviceSk, now: () => NOW, onEpoch: (m) => moved.push(m) })
      expect(closed.epoch).toBe(0)

      // Signed by a key that is not the room's authority.
      const forgedRelay = new SimRelay({ replay: true })
      await new SimTransport(forgedRelay).publish(rekey(zero, one, { sk: generateSecretKey() }))
      const forged = new RoomWatch({ transport: new SimTransport(forgedRelay), roomId, roomKey, authority, deviceSk, now: () => NOW, onEpoch: (m) => moved.push(m), onUnreachable: () => { unreachable++ } })
      expect(forged.epoch).toBe(0)
      expect(unreachable).toBe(1)

      // And with no device key it does not follow at all.
      const keyless = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, authority, now: () => NOW })
      expect(keyless.epoch).toBe(0)
      expect(moved).toEqual([])
      for (const w of [watch, closed, forged, keyless]) w.close()
    })

    it('says a replayed rekey with no copy is unreachable while the watch is still being built, so stopping its bells waits a microtask', async () => {
      const relay = new SimRelay({ replay: true })
      const one = { epoch: 1, secret: generateEpochSecret() }
      await new SimTransport(relay).publish(rekey(zero, one, { recipients: [getPublicKey(generateSecretKey())] }))
      const transport = new RecordingTransport(relay)
      let built = false
      let early = 0
      // As the list does: the watch is not assigned yet when this fires.
      // eslint-disable-next-line prefer-const
      let watch: RoomWatch | undefined
      watch = new RoomWatch({
        transport, roomId, roomKey, authority, deviceSk, now: () => NOW,
        bells: { onBell: () => {} },
        onUnreachable: () => {
          if (!built) early++
          queueMicrotask(() => watch!.stopBells())
        },
      })
      built = true
      expect(early).toBe(1)
      expect(watch.listensForBells).toBe(true)
      await Promise.resolve()
      expect(watch.listensForBells).toBe(false)
      expect(bellFilter(transport.reqs.at(-1))).toBeUndefined()
      expect(transport.reqs.at(-1)!.some(f => f.kinds?.includes(KINDS.ROSTER))).toBe(true)
      watch.close()
    })
  })
})

describe('a declared Lightning address across devices', () => {
  it('shows the most recently restated address, as it does the name', () => {
    const ledger = new PresenceLedger()
    ledger.ingest(entry({ device: 'old', participant: 'bot', name: 'Bot', agent: true, zap: 'old@example.com', updatedAt: NOW - 30 }), NOW)
    ledger.ingest(entry({ device: 'new', participant: 'bot', name: 'Bot', agent: true, zap: 'new@example.com', updatedAt: NOW - 5 }), NOW)
    const first = ledger.present(NOW + 1).find((p) => p.participant === 'bot')
    expect(first?.zap).toBe('new@example.com')
    // Insertion order must not decide it: the same two entries the other
    // way round give the same answer.
    const other = new PresenceLedger()
    other.ingest(entry({ device: 'new', participant: 'bot', name: 'Bot', agent: true, zap: 'new@example.com', updatedAt: NOW - 5 }), NOW)
    other.ingest(entry({ device: 'old', participant: 'bot', name: 'Bot', agent: true, zap: 'old@example.com', updatedAt: NOW - 30 }), NOW)
    expect(other.present(NOW + 1).find((p) => p.participant === 'bot')?.zap).toBe('new@example.com')
  })
})

describe('RoomWatch delivery receipts', () => {
  async function room(seed: number) {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(seed))
    const relay = new SimRelay()
    const ada = await member(roomId, 'Ada')
    const bo = await member(roomId, 'Bo')
    const say = (id: string, sentAt: number) => new SimTransport(relay).publish(
      encodeChatEvent({ id, participant: ada.participant, device: getPublicKey(ada.deviceSk), credential: ada.credential, text: id, sentAt }, { roomId, roomKey, deviceSk: ada.deviceSk }))
    // Everything published in the room from here on, by kind.
    const seen: number[] = []
    relay.subscribe([{}], event => void seen.push(event.kind))
    const kinds = (): number[] => seen
    return { roomId, roomKey, relay, ada, bo, say, kinds }
  }

  it('confirms what reached this device with the credential it holds, as the open room would, and publishes nothing else', async () => {
    const { roomId, roomKey, relay, ada, bo, say, kinds } = await room(21)
    const offered: string[] = []
    const sent: Promise<Event>[] = []
    const receipts: Event[] = []
    relay.subscribe([{ kinds: [KINDS.DELIVERY_RECEIPT] }], event => void receipts.push(event))
    const watch = new RoomWatch({
      transport: new SimTransport(relay), roomId, roomKey, now: () => NOW,
      receipts: {
        deviceSk: bo.deviceSk,
        credential: () => bo.credential,
        onAccepted: (message, d, publisher) => {
          offered.push(message.id)
          sent.push(publisher.publishDeliveryReceipt({ d, messageIds: [message.id], createdAt: NOW }))
        },
      },
    })
    await say('hello', NOW - 5)
    await new Promise(r => setTimeout(r, 0))
    expect(offered).toEqual(['hello'])
    await Promise.all(sent)
    expect(receipts).toHaveLength(1)
    const reader = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey })
    const decoded = decodeDeliveryReceipt(receipts[0]!, { roomId, streams: reader.streams(), now: NOW })
    expect(decoded?.participant).toBe(bo.participant)
    expect(decoded?.got).toEqual([deliveryReceiptIdHash('hello')])
    // Signed with a key made for the one receipt, never the device key.
    expect(receipts[0]!.pubkey).not.toBe(getPublicKey(bo.deviceSk))
    // Nothing but chat and that receipt: no roster entry, no announcement.
    expect(new Set(kinds())).toEqual(new Set([1460, receipts[0]!.kind]))
    expect(ada.participant).not.toBe(bo.participant)
    reader.close()
    watch.close()
  })

  it('offers nothing, and can publish nothing, without a current credential naming its device key', async () => {
    const { roomId, roomKey, relay, bo, say } = await room(22)
    const other = await member(roomId, 'Bo elsewhere')
    // Lapsed: this device has not had the room open in time to renew it.
    const lapsed = await createDeviceCredential({ identity: localIdentity(generateSecretKey()), devicePubkey: getPublicKey(bo.deviceSk), roomId, expiresAt: NOW + 60 })
    const cases: Array<[string, () => DeviceCredential | undefined]> = [
      ['lapsed', () => lapsed],
      ['another device', () => other.credential],
      ['none held', () => undefined],
    ]
    for (const [why, credential] of cases) {
      const offered: string[] = []
      const watch = new RoomWatch({
        transport: new SimTransport(relay), roomId, roomKey, now: () => NOW + 120,
        receipts: { deviceSk: bo.deviceSk, credential, onAccepted: message => void offered.push(message.id) },
      })
      await say(`m-${why}`, NOW + 100)
      await new Promise(r => setTimeout(r, 0))
      expect(watch.unread(0, bo.participant).people, `${why}: the message was read`).toBeGreaterThan(0)
      expect(offered, why).toEqual([])
      watch.close()
    }
  })

  it('stops publishing once closed, so what waits is confirmed by the open room instead', async () => {
    const { roomId, roomKey, relay, bo, say } = await room(23)
    let publisher: ReceiptPublisher | undefined
    const watch = new RoomWatch({
      transport: new SimTransport(relay), roomId, roomKey, now: () => NOW,
      receipts: { deviceSk: bo.deviceSk, credential: () => bo.credential, onAccepted: (_m, _d, p) => { publisher = p } },
    })
    await say('late', NOW - 5)
    await new Promise(r => setTimeout(r, 0))
    expect(publisher?.closed).toBe(false)
    watch.close()
    expect(publisher?.closed).toBe(true)
    await expect(publisher!.publishDeliveryReceipt({ d: 'ab'.repeat(32), messageIds: ['late'], createdAt: NOW })).rejects.toThrow()
  })

  it('a quiet room is not read here, so nothing is confirmed from the list', async () => {
    const { roomId, roomKey, relay, bo, say } = await room(24)
    const offered: string[] = []
    const watch = new RoomWatch({
      transport: new SimTransport(relay), roomId, roomKey, now: () => NOW, quiet: true,
      receipts: { deviceSk: bo.deviceSk, credential: () => bo.credential, onAccepted: message => void offered.push(message.id) },
    })
    await say('hush', NOW - 5)
    await new Promise(r => setTimeout(r, 0))
    expect(offered).toEqual([])
    watch.close()
  })
})

/** A transport that remembers every REQ it was asked to open. */
class RecordingTransport extends SimTransport {
  readonly reqs: Filter[][] = []
  override subscribe(filters: Filter[], onEvent: (event: Event) => void, onEose?: () => void): () => void {
    this.reqs.push(filters)
    return super.subscribe(filters, onEvent, onEose)
  }
}
const bellFilter = (req: Filter[] | undefined) => req?.find(f => f.kinds?.includes(KINDS.CALL_BELL))

describe('RoomWatch call bells', () => {
  const call = { id: '3'.repeat(32), since: NOW - 2 }

  it('asks for no bells unless told to, so the workspace observer and other watches send no tags', () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(40))
    const transport = new RecordingTransport(new SimRelay())
    const watch = new RoomWatch({ transport, roomId, roomKey, now: () => NOW })
    expect(transport.reqs.some(req => bellFilter(req))).toBe(false)
    expect(watch.listensForBells).toBe(false)
    watch.close()
  })

  it('asks on the room\'s own REQ for today\'s tags under the epoch key, and hands over what verifies with its caller', async () => {
    const secret = new Uint8Array(32).fill(41)
    const { roomId, roomKey } = deriveRoom(secret)
    const keys = deriveEpoch({ epoch: 3, secret: new Uint8Array(32).fill(42) })
    const epoch = { epoch: 3, id: keys.id, key: keys.key }
    const relay = new SimRelay()
    const transport = new RecordingTransport(relay)
    const heard: Array<{ bell: CallBell; owner?: { participant: string; name?: string } }> = []
    const watch = new RoomWatch({ transport, roomId, roomKey, epoch, now: () => NOW, bells: { onBell: (bell, owner) => heard.push({ bell, ...(owner ? { owner } : {}) }) } })
    // The roster's REQ carries the bells too: no subscription of their own.
    const withBells = transport.reqs.filter(req => bellFilter(req))
    expect(withBells).toHaveLength(1)
    expect(withBells[0]!.some(f => f.kinds?.includes(KINDS.ROSTER))).toBe(true)
    expect(bellFilter(withBells[0])?.['#d']).toEqual(callBellListenTags(keys.key, NOW))
    expect(watch.bellTags()).toEqual(callBellListenTags(keys.key, NOW))

    const bob = await member(roomId, 'Bob')
    const publisher = new SimTransport(relay)
    // Attributed by the bell's own credential.
    await publisher.publish(encodeCallBellEvent({ roomId, key: keys.key, deviceSk: bob.deviceSk, state: 'start', call, createdAt: NOW, credential: bob.credential }))
    expect(heard).toHaveLength(1)
    expect(heard[0]!.bell.state).toBe('start')
    expect(heard[0]!.owner?.participant).toBe(bob.participant)
    // Without a credential, by the roster: and the name comes with it.
    await publisher.publish(encodeRosterEvent(bob.heartbeat(NOW), { roomId, roomKey, deviceSk: bob.deviceSk, epoch }))
    await publisher.publish(encodeCallBellEvent({ roomId, key: keys.key, deviceSk: bob.deviceSk, state: 'end', call, createdAt: NOW }))
    expect(heard[1]?.owner).toEqual({ participant: bob.participant, name: 'Bob' })
    // A bell under the room's epoch-0 key is another tag and another key: not this epoch's.
    await publisher.publish(encodeCallBellEvent({ roomId, key: roomKey, deviceSk: bob.deviceSk, state: 'start', call, createdAt: NOW }))
    expect(heard).toHaveLength(2)
    watch.close()
  })

  it('a bell from a device the roster has not seen, with no credential, comes with no caller', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(43))
    const relay = new SimRelay()
    const heard: Array<{ participant: string } | undefined> = []
    const watch = new RoomWatch({ transport: new SimTransport(relay), roomId, roomKey, now: () => NOW, bells: { onBell: (_bell, owner) => heard.push(owner) } })
    await new SimTransport(relay).publish(encodeCallBellEvent({ roomId, key: roomKey, deviceSk: generateSecretKey(), state: 'start', call, createdAt: NOW }))
    expect(heard).toEqual([undefined])
    watch.close()
  })

  it('stopBells drops the bell filter and keeps the roster', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(44))
    const relay = new SimRelay()
    const transport = new RecordingTransport(relay)
    let heard = 0
    const watch = new RoomWatch({ transport, roomId, roomKey, now: () => NOW, bells: { onBell: () => heard++ } })
    watch.stopBells()
    expect(bellFilter(transport.reqs.at(-1))).toBeUndefined()
    expect(transport.reqs.at(-1)?.some(f => f.kinds?.includes(KINDS.ROSTER))).toBe(true)
    expect(watch.listensForBells).toBe(false)
    await new SimTransport(relay).publish(encodeCallBellEvent({ roomId, key: roomKey, deviceSk: generateSecretKey(), state: 'start', call, createdAt: NOW }))
    expect(heard).toBe(0)
    watch.close()
  })

  it('re-opens the REQ when the day tags change, at a minute to UTC midnight and two minutes after', () => {
    vi.useFakeTimers()
    try {
      const midnight = Math.floor(NOW / 86_400) * 86_400 + 86_400
      let clock = midnight - 90
      const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(45))
      const transport = new RecordingTransport(new SimRelay())
      const watch = new RoomWatch({ transport, roomId, roomKey, now: () => clock, bells: { onBell: () => {} } })
      expect(bellFilter(transport.reqs.at(-1))?.['#d']).toEqual(callBellListenTags(roomKey, midnight - 90))
      expect(bellFilter(transport.reqs.at(-1))?.['#d']).toHaveLength(1)
      clock = midnight - 60
      vi.advanceTimersByTime(30_000)
      expect(bellFilter(transport.reqs.at(-1))?.['#d']).toHaveLength(2)
      expect(bellFilter(transport.reqs.at(-1))?.['#d']).toEqual(callBellListenTags(roomKey, midnight - 60))
      clock = midnight + 120
      vi.advanceTimersByTime(180_000)
      expect(bellFilter(transport.reqs.at(-1))?.['#d']).toEqual(callBellListenTags(roomKey, midnight + 120))
      expect(bellFilter(transport.reqs.at(-1))?.['#d']).toHaveLength(1)
      const opened = transport.reqs.length
      watch.close()
      vi.advanceTimersByTime(86_400_000)
      expect(transport.reqs.length).toBe(opened)
    } finally { vi.useRealTimers() }
  })

  it('each room\'s tags go only to that room\'s own transport', () => {
    const one = deriveRoom(new Uint8Array(32).fill(46))
    const two = deriveRoom(new Uint8Array(32).fill(47))
    const a = new RecordingTransport(new SimRelay())
    const b = new RecordingTransport(new SimRelay())
    const first = new RoomWatch({ transport: a, roomId: one.roomId, roomKey: one.roomKey, now: () => NOW, bells: { onBell: () => {} } })
    const second = new RoomWatch({ transport: b, roomId: two.roomId, roomKey: two.roomKey, now: () => NOW, bells: { onBell: () => {} } })
    const tagsOn = (t: RecordingTransport) => t.reqs.flatMap(req => (bellFilter(req)?.['#d'] ?? []) as string[])
    expect(tagsOn(a)).toEqual(callBellListenTags(one.roomKey, NOW))
    expect(tagsOn(b)).toEqual(callBellListenTags(two.roomKey, NOW))
    expect(tagsOn(a).some(tag => tagsOn(b).includes(tag))).toBe(false)
    first.close(); second.close()
  })
})
