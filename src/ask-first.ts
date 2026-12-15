/**
 * What a room's keeper says about its door, signed so a member's app can
 * believe it whoever reposted it: whether the room asks before letting
 * people in, and which link now knocks on it.
 *
 * Both ride the `control` channel, which every member can write to, so both
 * are signed by the room's authority (the inviter key pinned in every link)
 * over the room id and a version, exactly as `storage` and `meeting` are. A
 * client checks a copy against its pinned inviter, ignores one that fails,
 * and takes only the highest version, so a member reposting an old "on" or
 * an old link changes nothing once the keeper has said something newer.
 *
 * `ask-first-state` is also the keeper's word that it knows the switch: a
 * keeper that announces its admins and never this predates it, which an app
 * can tell apart from a keeper that cannot ask first (`can: false`: a
 * conference room, a Tor-only room, a node room's live keeper, or a room
 * with no admins to ask).
 */
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { schnorr } from '@noble/curves/secp256k1.js'

export interface AskFirstState {
  /** The room asks: a knock goes to its admins as a card. Off, in a room
   *  whose door already knocks, a knock is let in without asking. */
  on: boolean
  /** This keeper can ask first at all. */
  can: boolean
  /** Newest wins. Unix seconds of the last switch; 0 for a room that has
   *  never asked. */
  version: number
}

function digest(text: string): Uint8Array {
  return sha256(new TextEncoder().encode(text))
}

function requireRoomId(roomId: string): string {
  if (!/^[0-9a-f]{64}$/i.test(roomId)) throw new Error('room id must be 64 hex characters')
  return roomId.toLowerCase()
}

function requireVersion(version: number): number {
  if (!Number.isSafeInteger(version) || version < 0) throw new Error('version must be a non-negative integer')
  return version
}

function requireBearer(bearer: string): string {
  if (!/^[0-9a-f]{64}$/i.test(bearer)) throw new Error('a link bearer is 64 hex characters')
  return bearer.toLowerCase()
}

function stateMessage(roomId: string, state: AskFirstState): Uint8Array {
  if (typeof state.on !== 'boolean' || typeof state.can !== 'boolean') throw new Error('an ask-first state is two booleans and a version')
  return digest(`kithmoot/v1/ask-first-state:${requireRoomId(roomId)}:${requireVersion(state.version)}:${state.on ? 1 : 0}:${state.can ? 1 : 0}`)
}

function requireRotatedAt(rotatedAt: number): number {
  if (!Number.isSafeInteger(rotatedAt) || rotatedAt <= 0) throw new Error('rotatedAt must be a positive integer')
  return rotatedAt
}

function linkMessage(roomId: string, version: number, rotatedAt: number, bearer: string): Uint8Array {
  return digest(`kithmoot/v1/room-link:${requireRoomId(roomId)}:${requireVersion(version)}:${requireRotatedAt(rotatedAt)}:${requireBearer(bearer)}`)
}

function sign(message: Uint8Array, authoritySk: Uint8Array): string {
  if (authoritySk.length !== 32) throw new Error('authority secret key must be 32 bytes')
  return bytesToHex(schnorr.sign(message, authoritySk))
}

function verify(message: () => Uint8Array, sig: string, authority: string): boolean {
  try {
    if (!/^[0-9a-f]{128}$/i.test(sig) || !/^[0-9a-f]{64}$/i.test(authority)) return false
    return schnorr.verify(hexToBytes(sig), message(), hexToBytes(authority))
  } catch {
    return false
  }
}

export function signAskFirstState(opts: { roomId: string; state: AskFirstState; authoritySk: Uint8Array }): string {
  return sign(stateMessage(opts.roomId, opts.state), opts.authoritySk)
}

export function verifyAskFirstState(opts: { roomId: string; state: AskFirstState; sig: string; authority: string }): boolean {
  return verify(() => stateMessage(opts.roomId, opts.state), opts.sig, opts.authority)
}

/**
 * The room's current link is the version 8 link (it knocks, and carries no
 * key) for this room and its authority, with this bearer. Sent by a keeper
 * whose room asks first, so members' apps replace the link they share, and
 * the old one, which the keeper has retired, stops being passed on.
 * `rotatedAt` is the room's own, the one every grant on that link carries,
 * so a member's stored rotation matches a later grant exactly.
 */
export function signRoomLink(opts: { roomId: string; version: number; rotatedAt: number; bearer: string; authoritySk: Uint8Array }): string {
  return sign(linkMessage(opts.roomId, opts.version, opts.rotatedAt, opts.bearer), opts.authoritySk)
}

export function verifyRoomLink(opts: { roomId: string; version: number; rotatedAt: number; bearer: string; sig: string; authority: string }): boolean {
  return verify(() => linkMessage(opts.roomId, opts.version, opts.rotatedAt, opts.bearer), opts.sig, opts.authority)
}

/** Every wire-format literal this module owns, for `src/labels.test.ts`. */
export const ASK_FIRST_LABELS = [
  'kithmoot/v1/ask-first-state:',
  'kithmoot/v1/room-link:',
] as const
