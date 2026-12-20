/**
 * Where this browser keeps the rooms it has been in.
 *
 * A person is in several standing rooms - project rooms, a weekly town
 * hall, a bench their agents sit on - and a browser that forgets every one
 * of them the moment the tab closes makes each of those a link to go and
 * find again. So a room that admitted this device is written down here:
 * its id, what it is called, the link that opens it, when this device was
 * last in it, and how far through its chat this device has read.
 *
 * These are private invitation links, not a public directory. A v2 link
 * uses live admission; a v3 link resolves a signed, encrypted group invitation
 * on the relays. Neither carries the traffic secret. Membership is retained
 * separately by device-store.ts. A new group remembers membership by default;
 * a temporary meeting asks first and keeps its twelve-hour storage lifetime.
 * Pairing links are single-use and must never be stored here.
 *
 * Pure functions over the same injected `DeviceStore` the device keys use,
 * so the rules are tested with no browser.
 */
import { parseRoomLink } from '../../src/link.js'
import { parseNodeRoomLink } from '@forgesworn/fold-kit/node-room'
import { deriveInvitationId } from '../../src/invitation.js'
import { sanitiseDisplayName } from '../../src/display-name.js'
import { isRoomEnds } from '../../src/expiration.js'
import { unreadSplit, type Named, type UnreadSplit } from '../../src/messages.js'
import type { ChatMessage } from '../../src/chat.js'
import { forgetKeptAdmission, type DeviceStore } from './device-store.js'
import { forgetRoomAccess } from './invitation-store.js'

export const ROOM_PREFIX = 'kithmoot.room.'

export interface KnownRoom {
  roomId: string
  /** What the room is called, off its link. Undefined when nobody named it;
   *  see `roomLabel` for what is shown then. */
  name?: string
  /** A personal label for a direct chat. Account-private, never a room op. */
  chatLabel?: string
  /** The join link, as this app would hand it on. Never a pairing link. */
  link: string
  /** Unix seconds this device last opened the room. */
  openedAt: number
  /** `sentAt` of the newest chat message this device has been shown. Zero
   *  until it has been shown any, so everything in the room is new. */
  readAt: number
  /** Messages actually seen at readAt; absent on older devices. */
  readIds?: string[]
  /** Synced upper-bound message id at readAt from another device's wire read position. */
  readUpToId?: string
  /** The person chose to keep this room's admission on this device, so the
   *  list and notifications can read it with no tab open on it. Off unless
   *  they did. */
  keep?: boolean
  /** Unix seconds this device learned the room was ended for everyone. An
   *  ended room stays listed, so a person can see what happened to it. */
  endedAt?: number
  /** A conference room's end, unix seconds: when it ends by itself. See
   *  `endLapsedConferences`. */
  endsAt?: number
  /** The room self-destructs when it ends, by its time or by its authority
   *  closing it: every device deletes what it wrote and forgets the room.
   *  Kept so a device offline at the end still does so when it next starts.
   *  Never taken back once set. See `self-destruct.ts`. */
  destruct?: true
  /** Unix seconds this device first knew the room, or when it was made, for
   *  scaling the countdown to the room's lifetime. Only for a room with an
   *  end. A late joiner's lifetime is shorter than the room's: close enough
   *  for choosing colours. */
  startsAt?: number
  /** Unix seconds this device last established a session in the room: it was
   *  joined, not only looked at. A link to a room this device has joined
   *  opens the room; a link to one it has only seen opens the door. Local to
   *  the device, never sent in a bookmark and never shown. */
  joinedAt?: number
  /** The hex pubkey of the identity that joined at `joinedAt`. The door
   *  opens the room by itself only for that same identity: a device that
   *  joined as one account and is now signed in as another is asked first.
   *  Local to the device, never sent in a bookmark and never shown. */
  joinedAs?: string
  /** Last confirmed connection and main conversation viewport, local to the joined identity. */
  connectedAt?: number
  readingPlace?: { id: string; offset: number }
}

/** What a visit to a room says about it. */
export interface RoomVisit {
  roomId: string
  link: string
  /** The room's name, when the visit learned one. Omit to keep whatever
   *  name is already held, or the one on the link. */
  name?: string
  /** Omit to retain a personal label; null explicitly restores the peer name. */
  chatLabel?: string | null
  /** Unix seconds. */
  openedAt: number
  /** A conference room's end, when the visit learned one. */
  endsAt?: number
  /** The room self-destructs, when the visit learned so. */
  destruct?: boolean
  /** When the room was made, when the visit knows. */
  startsAt?: number
}

const ROOM_ID = /^[0-9a-f]{64}$/

function keyFor(roomId: string): string {
  return ROOM_PREFIX + roomId
}

function readRoom(store: DeviceStore, roomId: string): KnownRoom | undefined {
  const raw = store.get(keyFor(roomId))
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<KnownRoom>
    if (typeof parsed.link !== 'string' || !parsed.link) return undefined
    if (typeof parsed.openedAt !== 'number' || !Number.isFinite(parsed.openedAt)) return undefined
    const room: KnownRoom = {
      roomId,
      link: parsed.link,
      openedAt: parsed.openedAt,
      readAt: typeof parsed.readAt === 'number' && Number.isFinite(parsed.readAt) ? parsed.readAt : 0,
    }
    if (Array.isArray(parsed.readIds) && parsed.readIds.length <= 2048 && parsed.readIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128)) room.readIds = [...new Set(parsed.readIds)]
    if (typeof parsed.readUpToId === 'string' && parsed.readUpToId.length > 0 && parsed.readUpToId.length <= 128) room.readUpToId = parsed.readUpToId
    if (typeof parsed.keep === 'boolean') room.keep = parsed.keep
    if (typeof parsed.endedAt === 'number' && Number.isFinite(parsed.endedAt)) room.endedAt = parsed.endedAt
    if (isRoomEnds(parsed.endsAt)) room.endsAt = parsed.endsAt
    if (parsed.destruct === true) room.destruct = true
    if (typeof parsed.startsAt === 'number' && Number.isFinite(parsed.startsAt)) room.startsAt = parsed.startsAt
    if (typeof parsed.joinedAt === 'number' && Number.isFinite(parsed.joinedAt)) room.joinedAt = parsed.joinedAt
    if (typeof parsed.joinedAs === 'string' && ROOM_ID.test(parsed.joinedAs)) room.joinedAs = parsed.joinedAs
    if (Number.isSafeInteger(parsed.connectedAt) && parsed.connectedAt! > 0) room.connectedAt = parsed.connectedAt
    const place = parsed.readingPlace
    if (place && typeof place.id === 'string' && place.id.length <= 128 && Number.isFinite(place.offset)) room.readingPlace = { id: place.id, offset: place.offset }
    // Sanitised on the way out of storage as well as on the way in, because
    // a stored value is only as trustworthy as whatever wrote it.
    const name = sanitiseDisplayName(parsed.name)
    if (name !== undefined) room.name = name
    const chatLabel = sanitiseDisplayName(parsed.chatLabel)
    if (chatLabel !== undefined) room.chatLabel = chatLabel
    return room
  } catch {
    return undefined
  }
}

function writeRoom(store: DeviceStore, room: KnownRoom): void {
  const { roomId, ...rest } = room
  store.set(keyFor(roomId), JSON.stringify(rest))
}

/** One room this device has been in, or undefined. */
export function knownRoom(store: DeviceStore, roomId: string): KnownRoom | undefined {
  return ROOM_ID.test(roomId) ? readRoom(store, roomId) : undefined
}

/** Every room this device has been in, most recently opened first. */
export function knownRooms(store: DeviceStore): KnownRoom[] {
  const rooms: KnownRoom[] = []
  for (const key of store.keys()) {
    if (!key.startsWith(ROOM_PREFIX)) continue
    const roomId = key.slice(ROOM_PREFIX.length)
    if (!ROOM_ID.test(roomId)) continue
    const room = readRoom(store, roomId)
    if (room) rooms.push(room)
  }
  return rooms.sort((a, b) => b.openedAt - a.openedAt || (a.roomId < b.roomId ? -1 : 1))
}

/**
 * Write a room down, or bring what is written up to date.
 *
 * Called whenever a link is opened and admission succeeds, and when a room
 * is created, so the list is what this device has actually been let into.
 * The name is the one given, else the one on the link, else the one already
 * held; how far the chat has been read is never touched here. Throws on a
 * link that does not parse or that carries a pairing code, because both are
 * a caller's mistake and neither is a thing to keep.
 */
export function rememberRoom(store: DeviceStore, visit: RoomVisit): KnownRoom {
  if (!ROOM_ID.test(visit.roomId)) throw new Error('a room id is 64 lowercase hex characters')
  const node = parseNodeRoomLink(visit.link, Math.floor(visit.openedAt))
  if (node && node.room !== visit.roomId) throw Error('The hosted room link names another room')
  const link: Partial<ReturnType<typeof parseRoomLink>> = node ? {} : parseRoomLink(visit.link)
  if (link.pairingCode) throw new Error('a pairing link is single-use and is never kept')
  const existing = readRoom(store, visit.roomId)
  const room: KnownRoom = {
    roomId: visit.roomId,
    link: visit.link,
    openedAt: visit.openedAt,
    readAt: existing?.readAt ?? 0,
  }
  if (existing?.readIds !== undefined) room.readIds = existing.readIds
  if (existing?.readUpToId !== undefined) room.readUpToId = existing.readUpToId
  const name = sanitiseDisplayName(visit.name) ?? link.name ?? existing?.name
  if (name !== undefined) room.name = name
  const chatLabel = visit.chatLabel === undefined ? existing?.chatLabel : sanitiseDisplayName(visit.chatLabel)
  if (chatLabel !== undefined) room.chatLabel = chatLabel
  if (existing?.keep !== undefined) room.keep = existing.keep
  else if (node || link.invitation?.persistent) room.keep = true
  if (existing?.endedAt !== undefined && existing.link === visit.link) room.endedAt = existing.endedAt
  // A conference room's end belongs to the room, not to one link to it: a
  // rotated link ends when the room does.
  const endsAt = isRoomEnds(visit.endsAt) ? visit.endsAt : existing?.endsAt
  if (endsAt !== undefined) room.endsAt = endsAt
  // Self-destruct sticks: a visit that did not learn it never clears it.
  if (visit.destruct === true || existing?.destruct) room.destruct = true
  const startsAt = existing?.startsAt ?? (typeof visit.startsAt === 'number' && Number.isFinite(visit.startsAt) ? visit.startsAt : undefined)
  if (startsAt !== undefined) room.startsAt = startsAt
  else if (endsAt !== undefined) room.startsAt = visit.openedAt
  // Having joined belongs to the room on this device, not to one visit.
  if (existing?.joinedAt !== undefined) room.joinedAt = existing.joinedAt
  if (existing?.joinedAs !== undefined) room.joinedAs = existing.joinedAs
  if (existing?.connectedAt) room.connectedAt = existing.connectedAt
  if (existing?.readingPlace) room.readingPlace = existing.readingPlace
  writeRoom(store, room)
  return room
}

/** Note that this device has joined the room as `as` (hex pubkey), set
 *  together. False when the room is not one this device has written down. */
export function markRoomJoined(store: DeviceStore, roomId: string, at: number, as: string): boolean {
  const room = knownRoom(store, roomId)
  if (!room || !Number.isFinite(at) || !ROOM_ID.test(as)) return false
  if (room.joinedAs !== as) delete room.readingPlace
  writeRoom(store, { ...room, joinedAt: at, joinedAs: as, connectedAt: at })
  return true
}

export function saveReadingPlace(store: DeviceStore, roomId: string, as: string, place?: KnownRoom['readingPlace']): void {
  const room = knownRoom(store, roomId)
  if (!room?.keep || room.joinedAs !== as || room.endedAt !== undefined) return
  if (room.readingPlace?.id === place?.id && room.readingPlace?.offset === place?.offset) return
  if (place) room.readingPlace = place
  else delete room.readingPlace
  writeRoom(store, room)
}

/** The room was left on purpose: its link is an invitation again, and opens
 *  the door rather than the room. False when there was nothing to clear. */
export function clearRoomJoined(store: DeviceStore, roomId: string): boolean {
  const room = knownRoom(store, roomId)
  if (!room || (room.joinedAt === undefined && room.joinedAs === undefined)) return false
  const { joinedAt: _at, joinedAs: _as, connectedAt: _connected, readingPlace: _place, ...rest } = room
  writeRoom(store, rest)
  return true
}

/** Whether a link to this room goes straight in: the device has joined it,
 *  and as the identity it would join with now. Anything else (never joined,
 *  joined as somebody else, no identity to compare, a record from before
 *  this was kept) is an invitation and gets the door. */
export function autoJoinable(room: KnownRoom | undefined, as: string | undefined): boolean {
  return room?.joinedAt !== undefined && room.joinedAs !== undefined && as !== undefined && room.joinedAs === as
}

/** Note that a room self-destructs, learned after it was written down (its
 *  closing rekey said so). False when the room is not one this device has
 *  written down. */
export function markDestruct(store: DeviceStore, roomId: string): boolean {
  const room = knownRoom(store, roomId)
  if (!room) return false
  if (!room.destruct) writeRoom(store, { ...room, destruct: true })
  return true
}

/** The self-destructing rooms whose end has come, by date or by closure,
 *  and which this device has not yet tidied away. */
export function destructDue(store: DeviceStore, now: number): KnownRoom[] {
  return knownRooms(store).filter(room => room.destruct && (room.endedAt !== undefined || (room.endsAt !== undefined && now >= room.endsAt)))
}

/** Mark ended every conference room whose end has come, as of its end, so
 *  the list shows it ended and nothing goes on watching it. Returns the
 *  rooms it marked. */
export function endLapsedConferences(store: DeviceStore, now: number): string[] {
  const ended: string[] = []
  for (const room of knownRooms(store)) {
    if (room.endsAt === undefined || room.endedAt !== undefined || now < room.endsAt) continue
    if (markEnded(store, room.roomId, room.endsAt)) ended.push(room.roomId)
  }
  return ended
}

/** Note that a room was ended for everyone. Its kept admission goes, since
 *  nothing can be read with it any more. False when the room is not one
 *  this device has written down. */
export function markEnded(store: DeviceStore, roomId: string, at: number): boolean {
  if (!Number.isFinite(at)) return false
  const room = knownRoom(store, roomId)
  if (!room) return false
  const { keep: _kept, ...rest } = room
  // A room that self-destructs keeps its admission until it has been
  // tidied away: the tidy-up needs the room's key to find what to delete,
  // and removes the admission itself once it has.
  if (!room.destruct) forgetKeptFor(store, room.link)
  writeRoom(store, { ...rest, endedAt: room.endedAt ?? at })
  return true
}

/**
 * Whether to keep this room's admission on this device - see
 * `storeKeptAdmission`. The choice is written here; the admission itself
 * is written by whoever holds it, which is the page in the room. Turning
 * it off removes whatever was kept for the room's current link. False when
 * the room is not one this device has written down.
 */
export function setKeepRoom(store: DeviceStore, roomId: string, keep: boolean): boolean {
  const room = knownRoom(store, roomId)
  if (!room) return false
  const { keep: _was, ...rest } = room
  if (!keep) delete rest.readingPlace
  const persistent = !!parseNodeRoomLink(room.link, Math.floor(room.openedAt)) || parseRoomLink(room.link).invitation?.persistent === true
  writeRoom(store, keep ? { ...rest, keep: true } : persistent ? { ...rest, keep: false } : rest)
  if (!keep) forgetKeptFor(store, room.link)
  return true
}

export interface ReadBoundary {
  readAt: number
  readIds?: readonly string[]
  readUpToId?: string
}

/** Whether a message at `(sentAt, id)` is already covered by `boundary`.
 *  Shared across unread counts, room mention checks and workspace mentions
 *  so every surface agrees on same-second messages. */
export function isMessageRead(sentAt: number, id: string, boundary: ReadBoundary): boolean {
  if (sentAt < boundary.readAt) return true
  if (sentAt > boundary.readAt) return false
  if (boundary.readIds === undefined && boundary.readUpToId === undefined) return true
  if (boundary.readIds?.includes(id)) return true
  if (boundary.readUpToId !== undefined && id <= boundary.readUpToId) return true
  return false
}

/** Canonical wire ReadPosition corresponding to a stored room's read state. */
export function storedReadPosition(room: Pick<KnownRoom, 'readAt' | 'readIds' | 'readUpToId'> | undefined): { at: number; id?: string } {
  if (!room || !Number.isFinite(room.readAt) || room.readAt <= 0) return { at: 0 }
  let best = room.readUpToId
  for (const id of room.readIds ?? []) {
    if (best === undefined || id > best) best = id
  }
  return best !== undefined ? { at: room.readAt, id: best } : { at: room.readAt }
}

/**
 * Note how far this device has read a room's chat: the `sentAt` of the
 * newest message it was shown. Only ever moves forward, so a log rendered
 * out of order cannot mark the room less read than it is. False when the
 * room is not one this device has written down.
 */
export function markRead(
  store: DeviceStore,
  roomId: string,
  readAt: number,
  readIds?: readonly string[],
  options?: { upToId?: string },
): boolean {
  if (!Number.isFinite(readAt)) return false
  const room = knownRoom(store, roomId)
  if (!room) return false
  if (readAt < room.readAt) return true
  if (readIds !== undefined && (readIds.length > 2048 || readIds.some(id => !id || id.length > 128))) return false
  const upToId = options?.upToId
  if (upToId !== undefined && (!upToId || upToId.length > 128)) return false
  if (readAt === room.readAt && readIds === undefined && upToId === undefined) return true
  const { readIds: previousIds, readUpToId: previousUpToId, ...rest } = room
  const sameSecond = readAt === room.readAt
  const baseIds = sameSecond ? previousIds : undefined
  const ids = readIds === undefined
    ? baseIds
    : [...new Set([...(baseIds ?? []), ...readIds])]
  const mergedUpToId = sameSecond
    ? (previousUpToId !== undefined && upToId !== undefined
      ? (upToId > previousUpToId ? upToId : previousUpToId)
      : (upToId ?? previousUpToId))
    : upToId
  // If the bound is exceeded, retain the legacy timestamp semantics.
  writeRoom(store, {
    ...rest,
    readAt,
    ...(ids && ids.length <= 2048 ? { readIds: ids } : {}),
    ...(mergedUpToId !== undefined ? { readUpToId: mergedUpToId } : {}),
  })
  return true
}

/** Apply a remote synced ReadPosition without discarding same-second identity. */
export function applyRemoteRead(store: DeviceStore, roomId: string, position: { at: number; id?: string }): boolean {
  return position.id !== undefined
    ? markRead(store, roomId, position.at, [position.id], { upToId: position.id })
    : markRead(store, roomId, position.at)
}

/** Forget a room on this device. The link goes with it, and so does any
 *  admission kept for it; the room itself, and this device's standing in
 *  it, are untouched. */
export function forgetRoom(store: DeviceStore, roomId: string): void {
  if (!ROOM_ID.test(roomId)) return
  const room = readRoom(store, roomId)
  if (room) forgetKeptFor(store, room.link)
  forgetRoomAccess(store, roomId)
  store.remove(keyFor(roomId))
}

/** Remove the kept admission behind a link, if the link is an invitation. */
function forgetKeptFor(store: DeviceStore, link: string): void {
  try {
    const parsed = parseRoomLink(link)
    if (parsed.invitation) forgetKeptAdmission(store, deriveInvitationId(parsed.invitation))
  } catch {
    // A link that does not parse kept nothing.
  }
}

/** What to call a room on screen: its name, or enough of its id to tell it
 *  from the next one. The id is shown beside the name either way, for the
 *  same reason a pubkey is shown beside a person's - two rooms can be
 *  called the same thing. */
export function roomLabel(room: Pick<KnownRoom, 'roomId' | 'name'>): string {
  return room.name ?? 'Untitled room'
}

/** How many of these messages are newer than the room was last read to,
 *  split into what a person said and what an agent addressed to `self` -
 *  see `unreadSplit` in `src/messages.ts`. */
export function unreadCount(
  messages: readonly ChatMessage[],
  readAt: number,
  self: string,
  roster: readonly Named[] = [],
): UnreadSplit {
  return unreadSplit(messages, readAt, self, roster)
}
