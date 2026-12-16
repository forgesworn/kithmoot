import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { getPublicKey } from 'nostr-tools/pure'
import { epochsInWindow, MAX_EPOCH, type LeftEpoch } from '../../src/epoch.js'
import type { OwnerApprovedRoomAdmission, RoomInvitation } from '@forgesworn/fold-kit'
import { parseRoomLink } from '../../src/link.js'
import { deriveRoom } from '../../src/room.js'
import type { DeviceStore } from './device-store.js'

export const ROOM_ROTATION_PREFIX = 'kithmoot.rotated-room.v1.'
const HEX = /^[0-9a-f]{64}$/

/** One retained approval. The room stays the same and a different persona
 *  on the same browser needs its own grant before it can use the new key. */
export interface RoomRotation {
  participant: string
  link: string
  admission: OwnerApprovedRoomAdmission
  past: LeftEpoch[]
  ownerSk?: Uint8Array
  members?: string[]
  removed?: string[]
  needsApproval?: true
  /** The newest signed `ask-first-state` heard for the room, as it was
   *  verified: whether its maker's device asks before letting people in. */
  askFirst?: SignedAskFirstState
  /** On the maker's device of a room it changed to asking first: the link
   *  it retired, so it can publish the retirement again. */
  retired?: RetiredLink
  /** When the maker last told the room about the change, in unix seconds. */
  announced?: number
  /** The room's authority answers catch-up (its grant or its keeper said so),
   *  and only it is asked: `epochCatchUp: 'authority'`. Kept for good. */
  desk?: 'authority'
}

export interface SignedAskFirstState { on: boolean; can: boolean; version: number; sig: string }
/** `epoch`: the room's epoch when it changed. Whoever held the old link may
 *  hold that key, so the maker moves the room past it. */
export interface RetiredLink { bearer: string; persistent?: true; epoch?: number }

interface StoredRotation {
  link: string
  roomSecret: string
  epoch: number
  epochSecret: string
  rotatedAt: number
  past: { epoch: number; secret: string; leftAt: number }[]
  ownerSk?: string
  members?: string[]
  removed?: string[]
  needsApproval?: true
  askFirst?: SignedAskFirstState
  retired?: RetiredLink
  announced?: number
  desk?: 'authority'
}

function roomPrefix(roomId: string): string {
  return ROOM_ROTATION_PREFIX + roomId + '.'
}

function invalid(): never {
  throw new Error('This device could not verify its saved access to the rotated room.')
}

function invitationForRotation(link: string, roomId: string): RoomInvitation {
  const invitation = parseRoomLink(link).invitation
  if (!invitation || invitation.ownerApprovedRoom !== roomId) invalid()
  return invitation
}

function participants(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(key => typeof key !== 'string' || !HEX.test(key))) invalid()
  return [...new Set(value)]
}

function askFirstState(value: unknown): SignedAskFirstState | undefined {
  if (value === undefined) return undefined
  const state = value as Partial<SignedAskFirstState> | null
  if (!state || typeof state.on !== 'boolean' || typeof state.can !== 'boolean' || !Number.isSafeInteger(state.version) ||
      (state.version as number) < 0 || typeof state.sig !== 'string' || !/^[0-9a-f]{128}$/.test(state.sig)) invalid()
  return { on: state.on, can: state.can, version: state.version as number, sig: state.sig }
}

function retiredLink(value: unknown): RetiredLink | undefined {
  if (value === undefined) return undefined
  const link = value as Partial<RetiredLink> | null
  if (!link || typeof link.bearer !== 'string' || !HEX.test(link.bearer) || (link.persistent !== undefined && link.persistent !== true) ||
      (link.epoch !== undefined && (!Number.isSafeInteger(link.epoch) || link.epoch < 1 || link.epoch > MAX_EPOCH))) invalid()
  return { bearer: link.bearer, ...(link.persistent ? { persistent: true } : {}), ...(link.epoch !== undefined ? { epoch: link.epoch } : {}) }
}

/** The newer of two signed states. */
function newerState(a: SignedAskFirstState | undefined, b: SignedAskFirstState | undefined): SignedAskFirstState | undefined {
  if (!a) return b
  if (!b) return a
  return b.version > a.version ? b : a
}

function decodeRotation(raw: string, roomId: string, participant: string): RoomRotation {
  const value = JSON.parse(raw) as Partial<StoredRotation> | null
  if (!value || typeof value.link !== 'string' || !HEX.test(value.roomSecret ?? '') ||
      !HEX.test(value.epochSecret ?? '') || value.roomSecret === value.epochSecret ||
      typeof value.epoch !== 'number' || !Number.isSafeInteger(value.epoch) || value.epoch < 1 || value.epoch > MAX_EPOCH ||
      typeof value.rotatedAt !== 'number' || !Number.isSafeInteger(value.rotatedAt) || value.rotatedAt < 1 ||
      !Array.isArray(value.past) || (value.needsApproval !== undefined && value.needsApproval !== true)) invalid()
  const original = hexToBytes(value.roomSecret!)
  if (deriveRoom(original).roomId !== roomId) invalid()
  const invitation = invitationForRotation(value.link, roomId)
  let ownerSk: Uint8Array | undefined
  if (value.ownerSk !== undefined) {
    if (!HEX.test(value.ownerSk)) invalid()
    ownerSk = hexToBytes(value.ownerSk)
    if (getPublicKey(ownerSk) !== invitation.inviter) invalid()
  }
  const epoch = value.epoch
  const rotatedAt = value.rotatedAt
  const past = value.past.map(item => {
    if (!item || !Number.isSafeInteger(item.epoch) || item.epoch < 1 || item.epoch >= epoch ||
        !HEX.test(item.secret) || item.secret === value.roomSecret || item.secret === value.epochSecret ||
        !Number.isSafeInteger(item.leftAt) || item.leftAt < rotatedAt) invalid()
    return { epoch: item.epoch, secret: hexToBytes(item.secret), leftAt: item.leftAt }
  })
  if (new Set(past.map(item => item.epoch)).size !== past.length) invalid()
  const askFirst = askFirstState(value.askFirst)
  const retired = retiredLink(value.retired)
  if (value.announced !== undefined && (!Number.isSafeInteger(value.announced) || value.announced < 0)) invalid()
  if (value.desk !== undefined && value.desk !== 'authority') invalid()
  return {
    participant, link: value.link, past, ...(ownerSk ? { ownerSk } : {}),
    members: participants(value.members), removed: participants(value.removed),
    ...(value.needsApproval ? { needsApproval: true } : {}),
    ...(askFirst ? { askFirst } : {}),
    ...(retired ? { retired } : {}),
    ...(value.announced !== undefined ? { announced: value.announced } : {}),
    ...(value.desk ? { desk: value.desk } : {}),
    admission: { secret: original, epoch: { epoch, secret: hexToBytes(value.epochSecret!), rotatedAt } },
  }
}

/** A corrupt record also fences the old link. Nobody may silently open a
 *  room with its original key once this browser has recorded a rotation. */
export function hasRoomRotation(store: DeviceStore, roomId: string): boolean {
  return store.get(ROOM_ROTATION_PREFIX + roomId) !== null || store.keys().some(key => key.startsWith(roomPrefix(roomId)))
}

export function loadRoomRotation(store: DeviceStore, roomId: string, participant: string | undefined): RoomRotation | undefined {
  if (!participant || !HEX.test(participant)) return undefined
  const raw = store.get(roomPrefix(roomId) + participant)
  return raw === null ? undefined : decodeRotation(raw, roomId, participant)
}

export function requireRoomRotationOwner(store: DeviceStore, roomId: string, owner: string): void {
  const pin = store.get(ROOM_ROTATION_PREFIX + roomId)
  if (pin !== null && pin !== owner) throw new Error('This invitation does not match the owner already kept for this room.')
  const prefix = roomPrefix(roomId)
  for (const key of store.keys().filter(key => key.startsWith(prefix))) {
    const retained = loadRoomRotation(store, roomId, key.slice(prefix.length))
    if (!retained) invalid()
    if (invitationForRotation(retained.link, roomId).inviter !== owner) {
      throw new Error('This invitation does not match the owner already kept for this room.')
    }
  }
}

/** Pin the first authenticated owner and cutoff on this browser. A later
 *  answer cannot replace either or return an approved member to an old key.
 *  Callers serialise changes for this room across tabs before writing. */
export function storeRoomRotation(store: DeviceStore, roomId: string, state: RoomRotation, now: number): RoomRotation {
  if (!HEX.test(roomId) || !HEX.test(state.participant) || state.admission.epoch.rotatedAt > now) invalid()
  const prefix = roomPrefix(roomId)
  const invitation = invitationForRotation(state.link, roomId)
  requireRoomRotationOwner(store, roomId, invitation.inviter)
  const current = state.admission.epoch
  for (const key of store.keys().filter(key => key.startsWith(prefix))) {
    const retained = loadRoomRotation(store, roomId, key.slice(prefix.length))
    if (!retained) invalid()
    const held = retained.admission.epoch
    if (held.rotatedAt !== current.rotatedAt) {
      throw new Error('This invitation does not match the owner and key change already kept for this room.')
    }
    if (held.epoch === current.epoch && bytesToHex(held.secret) !== bytesToHex(current.secret)) {
      throw new Error('This invitation does not match the latest room key this device holds.')
    }
  }
  const previous = loadRoomRotation(store, roomId, state.participant)
  if (previous && (current.epoch < previous.admission.epoch.epoch ||
      (previous.needsApproval && !state.needsApproval && current.epoch === previous.admission.epoch.epoch))) {
    throw new Error('This invitation does not match the latest room key this device holds.')
  }
  const ownerSk = state.ownerSk ?? previous?.ownerSk
  const askFirst = newerState(previous?.askFirst, state.askFirst)
  const retired = state.retired ?? previous?.retired
  const announced = Math.max(state.announced ?? -1, previous?.announced ?? -1)
  const desk = state.desk ?? previous?.desk
  const stored: StoredRotation = {
    link: state.link,
    roomSecret: bytesToHex(state.admission.secret),
    epoch: current.epoch,
    epochSecret: bytesToHex(current.secret),
    rotatedAt: current.rotatedAt,
    past: epochsInWindow(state.past.filter(item => item.epoch > 0), now).map(item => ({ ...item, secret: bytesToHex(item.secret) })),
    ...(ownerSk ? { ownerSk: bytesToHex(ownerSk) } : {}),
    members: state.members, removed: state.removed,
    ...(state.needsApproval ? { needsApproval: true } : {}),
    ...(askFirst ? { askFirst } : {}),
    ...(retired ? { retired } : {}),
    ...(announced >= 0 ? { announced } : {}),
    ...(desk ? { desk } : {}),
  }
  const raw = JSON.stringify(stored)
  const validated = decodeRotation(raw, roomId, state.participant)
  store.set(prefix + state.participant, raw)
  return validated
}

/** Forget the persona's keys but keep the public owner pin so an older link
 *  still cannot reopen the original shared-key stream here. */
export function forgetRoomRotation(store: DeviceStore, roomId: string, participant: string | undefined): void {
  const rotation = loadRoomRotation(store, roomId, participant)
  if (!rotation) return
  store.set(ROOM_ROTATION_PREFIX + roomId, invitationForRotation(rotation.link, roomId).inviter)
  store.remove(roomPrefix(roomId) + rotation.participant)
}

export function rotationHistory(state: RoomRotation, now: number): LeftEpoch[] {
  return epochsInWindow([...state.past, { epoch: 0, secret: state.admission.secret, leftAt: state.admission.epoch.rotatedAt }], now)
}
