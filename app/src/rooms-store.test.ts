import { describe, it, expect } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { signNodeRoom, encodeNodeRoomLink } from '@forgesworn/fold-kit/node-room'
import { loadKeptAdmission, memoryDeviceStore, storeKeptAdmission } from './device-store.js'
import {
  ROOM_PREFIX,
  applyRemoteRead,
  autoJoinable,
  clearRoomJoined,
  forgetRoom,
  isMessageRead,
  knownRoom,
  knownRooms,
  markEnded,
  markRead,
  markRoomJoined,
  rememberRoom,
  roomLabel,
  setKeepRoom,
  storedReadPosition,
  unreadCount,
} from './rooms-store.js'
import { createRoomInvitation, deriveInvitationId } from '../../src/invitation.js'
import { parseRoomLink } from '../../src/link.js'
import { encodeRoomLink } from '../../src/link.js'
import { encodeJoinUrl } from '../../src/room.js'
import type { ChatMessage } from '../../src/chat.js'

const NOW = 1_800_000_000
const BASE = 'https://example.test/j/'
const ROOM_A = 'a'.repeat(64)
const ROOM_B = 'b'.repeat(64)

it('keeps an ask-only node link bound to its signed room without making it a legacy invitation', () => {
  const store = memoryDeviceStore()
  const event = signNodeRoom({ authoritySk: generateSecretKey(), room: ROOM_A, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), now: NOW })
  const link = encodeNodeRoomLink(BASE, event, NOW)
  expect(() => parseRoomLink(link)).toThrow()
  expect(rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW, destruct: true })).toMatchObject({ keep: true, destruct: true, link })
  expect(() => rememberRoom(store, { roomId: ROOM_B, link, openedAt: NOW })).toThrow('another room')
  expect(setKeepRoom(store, ROOM_A, false)).toBe(true)
  expect(knownRoom(store, ROOM_A)?.keep).toBe(false)
})
const SELF = 'c'.repeat(64)
const SENDER = 'd'.repeat(64)
const CRED = { kind: 20460, created_at: 0, tags: [], content: '', pubkey: '', id: '', sig: '' }

function msg(sentAt: number, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: `${sentAt}`, participant: SENDER, device: SENDER, credential: CRED, text: 'hi', sentAt, ...extra }
}

function invitationLink(extra: { name?: string; pairingCode?: Uint8Array } = {}): string {
  const { invitation } = createRoomInvitation()
  return encodeRoomLink(BASE, { invitation, relays: ['wss://relay.example'], iceUrls: [], ...extra })
}

describe('the rooms this device has been in', () => {
  it('keeps a personal chat label through visits and shared name updates, and resets explicitly', () => {
    const store = memoryDeviceStore(), link = invitationLink()
    rememberRoom(store, { roomId: ROOM_A, link, name: 'Old room name', chatLabel: 'Taylor at work', openedAt: NOW })
    rememberRoom(store, { roomId: ROOM_A, link, name: 'Changed by somebody else', openedAt: NOW + 1 })
    expect(knownRoom(store, ROOM_A)?.chatLabel).toBe('Taylor at work')
    rememberRoom(store, { roomId: ROOM_A, link, chatLabel: null, openedAt: NOW + 2 })
    expect(knownRoom(store, ROOM_A)?.chatLabel).toBeUndefined()
  })
  it('writes a room down on a visit, and lists the most recently opened first', () => {
    const store = memoryDeviceStore()
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink({ name: 'Town hall' }), openedAt: NOW })
    rememberRoom(store, { roomId: ROOM_B, link: invitationLink({ name: 'Bench' }), openedAt: NOW + 60 })
    expect(knownRooms(store).map((r) => r.name)).toEqual(['Bench', 'Town hall'])
    expect(knownRoom(store, ROOM_A)?.readAt).toBe(0)
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink({ name: 'Town hall' }), openedAt: NOW + 120 })
    expect(knownRooms(store).map((r) => r.name)).toEqual(['Town hall', 'Bench'])
  })

  it('takes the name off the link when none is given, keeps the held one when the link has none, and prefers a given one', () => {
    const store = memoryDeviceStore()
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink({ name: 'Off the link' }), openedAt: NOW })
    expect(knownRoom(store, ROOM_A)?.name).toBe('Off the link')
    // A later link to the same room with no name on it does not unname it.
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink(), openedAt: NOW + 1 })
    expect(knownRoom(store, ROOM_A)?.name).toBe('Off the link')
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink({ name: 'On the link' }), name: 'Given', openedAt: NOW + 2 })
    expect(knownRoom(store, ROOM_A)?.name).toBe('Given')
  })

  it('shows a room by its name, or "Untitled room" when it has none', () => {
    expect(roomLabel({ roomId: ROOM_A, name: 'Bench' })).toBe('Bench')
    expect(roomLabel({ roomId: ROOM_A })).toBe('Untitled room')
  })

  it('sanitises a name like a display name, wherever it came from', () => {
    const store = memoryDeviceStore()
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink(), name: '  Town​ hall\n2  ', openedAt: NOW })
    expect(knownRoom(store, ROOM_A)?.name).toBe('Town hall 2')
    // Even a name somebody wrote straight into storage.
    store.set(ROOM_PREFIX + ROOM_B, JSON.stringify({ link: invitationLink(), openedAt: NOW, name: 'x'.repeat(100) }))
    expect(knownRoom(store, ROOM_B)?.name).toHaveLength(32)
  })

  it('never keeps a pairing link, and refuses a link or an id it cannot read', () => {
    const store = memoryDeviceStore()
    expect(() =>
      rememberRoom(store, { roomId: ROOM_A, link: invitationLink({ pairingCode: new Uint8Array(16).fill(1) }), openedAt: NOW }),
    ).toThrow(/pairing/)
    expect(() => rememberRoom(store, { roomId: ROOM_A, link: BASE, openedAt: NOW })).toThrow(/fragment/)
    expect(() => rememberRoom(store, { roomId: 'not-a-room', link: invitationLink(), openedAt: NOW })).toThrow(/room id/)
    expect(knownRooms(store)).toEqual([])
  })

  it('keeps a legacy secret link as it is, since that is what opens the room', () => {
    const store = memoryDeviceStore()
    const link = encodeJoinUrl(BASE, new Uint8Array(32).fill(5), ['wss://relay.example'])
    rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW })
    expect(knownRoom(store, ROOM_A)?.link).toBe(link)
  })

  it('marks how far the chat has been read, only ever forwards, and only for a room it knows', () => {
    const store = memoryDeviceStore()
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink(), openedAt: NOW })
    expect(markRead(store, ROOM_A, NOW + 10)).toBe(true)
    expect(knownRoom(store, ROOM_A)?.readAt).toBe(NOW + 10)
    expect(markRead(store, ROOM_A, NOW + 5)).toBe(true)
    expect(knownRoom(store, ROOM_A)?.readAt).toBe(NOW + 10)
    expect(markRead(store, ROOM_B, NOW + 10)).toBe(false)
    expect(markRead(store, ROOM_A, Number.NaN)).toBe(false)
    // A later visit does not reset it.
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink(), openedAt: NOW + 100 })
    expect(knownRoom(store, ROOM_A)?.readAt).toBe(NOW + 10)
  })

  it('retains the messages seen in one second across visits and ignores older reads', () => {
    const store = memoryDeviceStore()
    const link = invitationLink()
    rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW })
    markRead(store, ROOM_A, NOW, ['first'])
    markRead(store, ROOM_A, NOW, ['second', 'first'])
    markRead(store, ROOM_A, NOW - 1, ['older'])
    rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW + 2 })
    expect(knownRoom(store, ROOM_A)?.readIds).toEqual(['first', 'second'])
    markRead(store, ROOM_A, NOW + 1, ['next'])
    expect(knownRoom(store, ROOM_A)?.readIds).toEqual(['next'])
    markRead(store, ROOM_A, NOW + 2)
    expect(knownRoom(store, ROOM_A)?.readIds).toBeUndefined()
    expect(markRead(store, ROOM_A, NOW + 3, ['x'.repeat(129)])).toBe(false)
  })

  it('counts what is newer than the room was read to, as people', () => {
    const messages = [msg(NOW - 10), msg(NOW), msg(NOW + 1), msg(NOW + 2)]
    expect(unreadCount(messages, 0, SELF)).toEqual({ people: 4, agents: 0 })
    expect(unreadCount(messages, NOW, SELF)).toEqual({ people: 2, agents: 0 })
    expect(unreadCount(messages, NOW + 2, SELF)).toEqual({ people: 0, agents: 0 })
    expect(unreadCount([], 0, SELF)).toEqual({ people: 0, agents: 0 })
  })

  it('splits out an agent’s chatter, only when it names the viewer, and never the viewer’s own message', () => {
    const roster = [{ participant: SENDER, agent: true }]
    expect(unreadCount([msg(NOW + 1, { text: '@all done' })], NOW, SELF, roster)).toEqual({ people: 0, agents: 0 })
    expect(unreadCount([msg(NOW + 1, { mentions: ['everyone'] })], NOW, SELF, roster)).toEqual({ people: 0, agents: 0 })
    expect(unreadCount([msg(NOW + 1, { mentions: [SELF] })], NOW, SELF, roster)).toEqual({ people: 0, agents: 1 })
    expect(unreadCount([msg(NOW + 1, { participant: SELF, device: SELF })], NOW, SELF, roster)).toEqual({ people: 0, agents: 0 })
  })

  it('forgets a room and nothing else', () => {
    const store = memoryDeviceStore()
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink(), openedAt: NOW })
    rememberRoom(store, { roomId: ROOM_B, link: invitationLink(), openedAt: NOW })
    store.set('kithmoot.device.' + ROOM_A, 'a device key, left alone')
    forgetRoom(store, ROOM_A)
    expect(knownRoom(store, ROOM_A)).toBeUndefined()
    expect(knownRooms(store).map((r) => r.roomId)).toEqual([ROOM_B])
    expect(store.get('kithmoot.device.' + ROOM_A)).toBe('a device key, left alone')
  })

  it('does not choke on a stored value somebody else wrote', () => {
    const store = memoryDeviceStore()
    store.set(ROOM_PREFIX + ROOM_A, 'not json')
    store.set(ROOM_PREFIX + ROOM_B, JSON.stringify({ openedAt: 'yesterday' }))
    store.set(ROOM_PREFIX + 'short', JSON.stringify({ link: invitationLink(), openedAt: NOW }))
    expect(knownRooms(store)).toEqual([])
    expect(knownRoom(store, ROOM_A)).toBeUndefined()
  })

  it('keeps a room only when asked, remembers the choice across visits, and turning it off removes what was kept', () => {
    const store = memoryDeviceStore()
    const link = invitationLink({ name: 'Town hall' })
    const invitationId = deriveInvitationId(parseRoomLink(link).invitation!)
    rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW })
    expect(knownRoom(store, ROOM_A)?.keep).toBeUndefined()
    expect(setKeepRoom(store, ROOM_B, true)).toBe(false)

    expect(setKeepRoom(store, ROOM_A, true)).toBe(true)
    expect(knownRoom(store, ROOM_A)?.keep).toBe(true)
    rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW + 60 })
    expect(knownRoom(store, ROOM_A)?.keep).toBe(true)

    const admission = { secret: new Uint8Array(32).fill(1), delegate: { delegateSk: generateSecretKey(), chain: [] } }
    storeKeptAdmission(store, invitationId, admission, NOW)
    setKeepRoom(store, ROOM_A, false)
    expect(knownRoom(store, ROOM_A)?.keep).toBeUndefined()
    expect(loadKeptAdmission(store, invitationId, NOW)).toBeUndefined()
  })

  it('forgetting a room takes the admission kept for it too', () => {
    const store = memoryDeviceStore()
    const link = invitationLink()
    const invitationId = deriveInvitationId(parseRoomLink(link).invitation!)
    rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW })
    setKeepRoom(store, ROOM_A, true)
    storeKeptAdmission(store, invitationId, { secret: new Uint8Array(32).fill(2), delegate: { delegateSk: generateSecretKey(), chain: [] } }, NOW)
    forgetRoom(store, ROOM_A)
    expect(knownRoom(store, ROOM_A)).toBeUndefined()
    expect(loadKeptAdmission(store, invitationId, NOW)).toBeUndefined()
  })

  it('marks a room ended once, drops what was kept for it, and a new link for the same room clears the mark', () => {
    const store = memoryDeviceStore()
    const link = invitationLink({ name: 'PowWow' })
    const invitationId = deriveInvitationId(parseRoomLink(link).invitation!)
    expect(markEnded(store, ROOM_A, NOW)).toBe(false)
    rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW })
    setKeepRoom(store, ROOM_A, true)
    storeKeptAdmission(store, invitationId, { secret: new Uint8Array(32).fill(3), delegate: { delegateSk: generateSecretKey(), chain: [] } }, NOW)

    expect(markEnded(store, ROOM_A, NOW + 10)).toBe(true)
    expect(markEnded(store, ROOM_A, NOW + 20)).toBe(true)
    expect(knownRoom(store, ROOM_A)).toMatchObject({ endedAt: NOW + 10 })
    expect(knownRoom(store, ROOM_A)?.keep).toBeUndefined()
    expect(loadKeptAdmission(store, invitationId, NOW)).toBeUndefined()

    rememberRoom(store, { roomId: ROOM_A, link, openedAt: NOW + 30 })
    expect(knownRoom(store, ROOM_A)?.endedAt).toBe(NOW + 10)
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink(), openedAt: NOW + 40 })
    expect(knownRoom(store, ROOM_A)?.endedAt).toBeUndefined()
  })
})

describe('having joined a room, kept on this device only', () => {
  it('records when and as whom, on a room already written down, and survives later visits', () => {
    const store = memoryDeviceStore()
    // A room only looked at has no join, and one that is not written down cannot take one.
    expect(markRoomJoined(store, ROOM_A, NOW, SELF)).toBe(false)
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink({ name: 'Town hall' }), openedAt: NOW })
    expect(knownRoom(store, ROOM_A)?.joinedAt).toBeUndefined()
    expect(markRoomJoined(store, ROOM_A, NOW + 5, SELF)).toBe(true)
    expect(knownRoom(store, ROOM_A)).toMatchObject({ joinedAt: NOW + 5, joinedAs: SELF })
    // A later visit, a rotated link, a new name: still joined.
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink({ name: 'Town hall 2' }), openedAt: NOW + 60 })
    expect(knownRoom(store, ROOM_A)).toMatchObject({ joinedAt: NOW + 5, joinedAs: SELF })
  })

  it('forgets having joined when the room is left on purpose, so its link is an invitation again', () => {
    const store = memoryDeviceStore()
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink({ name: 'Town hall' }), openedAt: NOW })
    expect(clearRoomJoined(store, ROOM_A)).toBe(false)
    markRoomJoined(store, ROOM_A, NOW, SELF)
    expect(autoJoinable(knownRoom(store, ROOM_A), SELF)).toBe(true)
    expect(clearRoomJoined(store, ROOM_A)).toBe(true)
    expect(autoJoinable(knownRoom(store, ROOM_A), SELF)).toBe(false)
    expect(knownRoom(store, ROOM_A)?.name).toBe('Town hall')
  })

  it('ignores a malformed joinedAt or joinedAs, even one written straight into storage', () => {
    const store = memoryDeviceStore()
    const link = invitationLink()
    for (const [joinedAt, joinedAs] of [['soon', 'nobody'], [Number.NaN, 42], [null, 'x'.repeat(64)]] as const) {
      store.set(ROOM_PREFIX + ROOM_A, JSON.stringify({ link, openedAt: NOW, readAt: 0, joinedAt, joinedAs }))
      expect(knownRoom(store, ROOM_A)?.joinedAt).toBeUndefined()
      expect(knownRoom(store, ROOM_A)?.joinedAs).toBeUndefined()
    }
  })

  it('opens the room by itself only for the identity that joined it', () => {
    const store = memoryDeviceStore()
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink(), openedAt: NOW })
    // Seen, never joined: the door.
    expect(autoJoinable(knownRoom(store, ROOM_A), SELF)).toBe(false)
    markRoomJoined(store, ROOM_A, NOW, SELF)
    const room = knownRoom(store, ROOM_A)
    expect(autoJoinable(room, SELF)).toBe(true)
    // Signed in now as somebody else, or as nobody the device can name: the door.
    expect(autoJoinable(room, SENDER)).toBe(false)
    expect(autoJoinable(room, undefined)).toBe(false)
    expect(autoJoinable(undefined, SELF)).toBe(false)
    // A record from before the identity was kept never walks in.
    store.set(ROOM_PREFIX + ROOM_A, JSON.stringify({ link: invitationLink(), openedAt: NOW, readAt: 0, joinedAt: NOW }))
    expect(knownRoom(store, ROOM_A)?.joinedAt).toBe(NOW)
    expect(autoJoinable(knownRoom(store, ROOM_A), SELF)).toBe(false)
  })
})

describe('same-second read positions and remote sync', () => {
  it('preserves remote tie-breaker ids without letting timestamp-only reads erase same-second ids', () => {
    const store = memoryDeviceStore()
    rememberRoom(store, { roomId: ROOM_A, link: invitationLink(), openedAt: NOW })
    expect(applyRemoteRead(store, ROOM_A, { at: NOW + 10, id: 'mmm' })).toBe(true)
    const afterRemote = knownRoom(store, ROOM_A)!
    expect(afterRemote.readAt).toBe(NOW + 10)
    expect(afterRemote.readIds).toEqual(['mmm'])
    expect(afterRemote.readUpToId).toBe('mmm')
    expect(storedReadPosition(afterRemote)).toEqual({ at: NOW + 10, id: 'mmm' })
    expect(isMessageRead(NOW + 10, 'aaa', afterRemote)).toBe(true)
    expect(isMessageRead(NOW + 10, 'mmm', afterRemote)).toBe(true)
    expect(isMessageRead(NOW + 10, 'zzz', afterRemote)).toBe(false)

    // A timestamp-only remote read at the same second does not wipe exact same-second tracking.
    expect(applyRemoteRead(store, ROOM_A, { at: NOW + 10 })).toBe(true)
    expect(knownRoom(store, ROOM_A)?.readUpToId).toBe('mmm')

    // Advancing the remote id in the same second moves the upper bound forward, never backward.
    expect(applyRemoteRead(store, ROOM_A, { at: NOW + 10, id: 'bbb' })).toBe(true)
    expect(knownRoom(store, ROOM_A)?.readUpToId).toBe('mmm')
    expect(applyRemoteRead(store, ROOM_A, { at: NOW + 10, id: 'zzz' })).toBe(true)
    expect(knownRoom(store, ROOM_A)?.readUpToId).toBe('zzz')
    expect(storedReadPosition(knownRoom(store, ROOM_A))).toEqual({ at: NOW + 10, id: 'zzz' })

    // A later second clears stale same-second state.
    expect(markRead(store, ROOM_A, NOW + 11, ['first'])).toBe(true)
    const nextSecond = knownRoom(store, ROOM_A)!
    expect(nextSecond.readAt).toBe(NOW + 11)
    expect(nextSecond.readIds).toEqual(['first'])
    expect(nextSecond.readUpToId).toBeUndefined()
    expect(isMessageRead(NOW + 11, '000', nextSecond)).toBe(false)
    expect(isMessageRead(NOW + 11, 'first', nextSecond)).toBe(true)
  })
})
