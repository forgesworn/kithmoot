import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { normaliseHex } from './hex.js'
import { isRoomEnds } from './expiration.js'
import { canonicalChannels, MAX_HISTORY_EPOCHS } from './epoch.js'
import type { LeftEpoch } from './epoch.js'
import type { KeeperState, KeptDevice } from './agent.js'
import { isInvitationStorage } from '@forgesworn/fold-kit'
import { KINDS } from './kinds.js'
import type { Event } from 'nostr-tools/pure'

/**
 * The keeper's state file, as written and read.
 *
 * Version 1 held the room: secret, inviter key, bearer. Version 2 adds the
 * epoch the room is in, that epoch's secret, the participants removed so
 * far, and whether the room was closed. A version 1 file is read as epoch
 * 0 with nobody removed, so a keeper upgraded in place reopens the same
 * room on the same link without anybody having done anything.
 *
 * Phase 2a adds, still under version 2, when the current epoch began
 * (`epochAt`), the epochs the room left within the history window with
 * their secrets (`past`), and the newest credential of every device seen
 * within that window (`devices`), which a scheduled rekey is sealed to.
 * All three are additive: a reader from before them builds its state from
 * the fields it names and never looks at these, so going back to an older
 * keeper is safe. They are read leniently: a malformed one is dropped, the
 * rest of the file is kept, and the keeper rebuilds what it lost as the
 * room goes on.
 *
 * Version 3 is a room that asks first (`askFirst`): its link only knocks,
 * and an admin lets each person in. It is at epoch 1 or later from the
 * moment it is made, and records when it left its root key (`rotatedAt`).
 * A new version rather than two more fields, because a keeper from before
 * it would read the file as version 2 and host the open link for the same
 * bearer, letting in everybody who knocks; it refuses an unknown version
 * instead. Read strictly for the same reason. A room that does not ask
 * first goes on being written as version 2, so a rollback still reads it.
 */
export const KEEPER_STATE_VERSION = 2

/** The version an ask-first room's state is written as. */
export const ASK_FIRST_KEEPER_STATE_VERSION = 3

export interface StoredKeeperState {
  /** Never true in version 3: an ask-first room has no stored invitation. */
  persistent?: boolean
  v: 1 | 2 | 3
  /** Version 3 only, and always there: the room asks before letting people in. */
  askFirst?: true
  /** Version 3 only, and always there: when the room left its root key,
   *  unix seconds. Fixed when the room is made. */
  rotatedAt?: number
  /** Version 3 only: the admins switched asking off, so a knock is let in
   *  without a card. Written only when off; the door still knocks. */
  asking?: false
  /** Version 3 only: when asking was last switched, unix seconds: the
   *  version of the keeper's signed `ask-first-state`. */
  askingAt?: number
  /** Version 3 only, and only for a room that changed to asking first:
   *  who its desk hands the key to besides its admins, namely the members
   *  it knew at the change and everybody let in since. The roster adds
   *  nobody: the old link's key is everybody's. Its presence marks the room
   *  as changed. */
  known?: string[]
  /** Version 3 only: the signed retirement of the link the room had before
   *  it asked first, published again at every start. */
  retirement?: unknown
  /** Version 3 only, beside `retirement`: the epoch the room was at when it
   *  changed. Whoever held the old link may hold its key, so a keeper that
   *  finds the room still there moves it on. */
  changedAtEpoch?: number
  secret: string
  inviterSk: string
  bearer: string
  epoch?: number
  epochSecret?: string
  removed?: string[]
  closed?: boolean
  /** Who asked to be nudged. Written only when somebody has. */
  nudge?: string[]
  /** Who the room knows (#207). Written only when anybody is. */
  members?: string[]
  /** A conference room's end, unix seconds. Written only for one. */
  ends?: number
  /** The room self-destructs at its end: every device deletes what it wrote
   *  and forgets the room. Written only for one. */
  destruct?: true
  /** The room's named channels. Written only when there are any; without
   *  them a restarted keeper announced an empty list and every client took
   *  the room's channels off screen. */
  channels?: string[]
  /** When the current epoch began, unix seconds. Phase 2a. */
  epochAt?: number
  /** The epochs the room has left within the history window, newest
   *  first. Epoch 0's is the room secret, so it is written without one. */
  past?: { epoch: number; secret?: string; left: number }[]
  /** The newest credential of each device seen within the history window,
   *  and when it was last seen, unix seconds. */
  devices?: { device: string; credential: unknown; seen: number }[]
  /** The group storage nodes this keeper last signed into the room, in order
   *  (phase S5). Written once any have been signed; `[]` is a withdrawal. */
  storage?: string[]
  /** The newest group invitation (kind 1463) this keeper signed, republished
   *  unchanged on a start when nothing in its body has changed. */
  invitation?: unknown
  /** When the listed `storage` was signed, unix seconds: the version of its op. Set for a room with no invitation to carry it (v2). */
  storageAt?: number
  /** The plain invitation copy of a new room with storage, kept until it has gone out once. */
  compat?: unknown
}

/** As many devices as a session keeps credentials for. */
const MAX_KEPT_DEVICES = 1_024

const HEX64 = /^[0-9a-f]{64}$/i
const HEX128 = /^[0-9a-f]{128}$/i

function isTime(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0
}

/** The left epochs, or undefined when there is nothing usable. Entries at or
 *  above the current epoch, repeated, or malformed are dropped one by one. */
function parsePast(raw: unknown, epoch: number, roomSecret: Uint8Array, askFirst: boolean): LeftEpoch[] | undefined {
  if (!Array.isArray(raw) || epoch === 0) return undefined
  const byEpoch = new Map<number, LeftEpoch>()
  for (const e of raw as unknown[]) {
    if (typeof e !== 'object' || e === null) continue
    const { epoch: n, secret, left } = e as { epoch?: unknown; secret?: unknown; left?: unknown }
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n >= epoch || byEpoch.has(n) || !isTime(left)) continue
    // A room made asking never spoke under epoch 0, and its key went only to
    // the people let in: there is nothing there to read or hand on. (One
    // that changed to asking did speak there; `askFirst` is false for it.)
    if (askFirst && n === 0) continue
    if (n === 0) {
      byEpoch.set(0, { epoch: 0, secret: roomSecret.slice(), leftAt: left })
      continue
    }
    if (typeof secret !== 'string' || !HEX64.test(secret)) continue
    byEpoch.set(n, { epoch: n, secret: hexToBytes(secret), leftAt: left })
  }
  const past = [...byEpoch.values()].sort((a, b) => b.epoch - a.epoch).slice(0, MAX_HISTORY_EPOCHS)
  return past.length ? past : undefined
}

/** Shaped like a signed event: what a credential has to be before the
 *  session checks its signature (`RoomSession.rememberCredentials`). */
function isEventShape(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const e = raw as Record<string, unknown>
  return typeof e.id === 'string' && HEX64.test(e.id)
    && typeof e.pubkey === 'string' && HEX64.test(e.pubkey)
    && typeof e.sig === 'string' && HEX128.test(e.sig)
    && typeof e.kind === 'number' && Number.isSafeInteger(e.kind)
    && typeof e.created_at === 'number' && Number.isSafeInteger(e.created_at)
    && typeof e.content === 'string'
    && Array.isArray(e.tags) && e.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))
}

/** The kept devices, or undefined when there is nothing usable. A malformed
 *  entry is dropped on its own. */
function parseDevices(raw: unknown): KeptDevice[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const byDevice = new Map<string, KeptDevice>()
  for (const d of raw as unknown[]) {
    if (typeof d !== 'object' || d === null) continue
    const { device, credential, seen } = d as { device?: unknown; credential?: unknown; seen?: unknown }
    if (typeof device !== 'string' || !HEX64.test(device) || !isTime(seen) || !isEventShape(credential)) continue
    const key = normaliseHex(device)
    if (byDevice.has(key)) continue
    byDevice.set(key, { device: key, credential: credential as KeptDevice['credential'], seen })
  }
  const devices = [...byDevice.values()].sort((a, b) => b.seen - a.seen).slice(0, MAX_KEPT_DEVICES)
  return devices.length ? devices : undefined
}

function bytes32(hex: unknown, what: string): Uint8Array {
  if (typeof hex !== 'string' || !HEX64.test(hex)) throw new Error(`keeper state: ${what} is not 32-byte hex`)
  return hexToBytes(hex)
}

/** Read a state file's JSON. Throws on anything that is not one. */
export function parseKeeperState(json: string): KeeperState {
  const stored = JSON.parse(json) as Partial<StoredKeeperState>
  if (stored.v !== 1 && stored.v !== 2 && stored.v !== 3) throw new Error('keeper state: unknown version')
  const askFirst = stored.v === 3
  if (askFirst) {
    if (stored.askFirst !== true) throw new Error('keeper state: version 3 is a room that asks first, and says so')
    if (!isTime(stored.rotatedAt)) throw new Error('keeper state: version 3 needs when the room left its root key (rotatedAt)')
    if (stored.persistent !== undefined && stored.persistent !== false) throw new Error('keeper state: a room that asks first has no persistent invitation')
  } else if (stored.askFirst !== undefined || stored.rotatedAt !== undefined || stored.asking !== undefined || stored.askingAt !== undefined || stored.known !== undefined || stored.retirement !== undefined || stored.changedAtEpoch !== undefined) {
    // Never written: a room that asks first is version 3. Refused rather
    // than reopened as a room anybody with the link walks into.
    throw new Error('keeper state: a room that asks first is written as version 3')
  }
  const state: KeeperState = {
    secret: bytes32(stored.secret, 'secret'),
    inviterSk: bytes32(stored.inviterSk, 'inviterSk'),
    bearer: bytes32(stored.bearer, 'bearer'),
    epoch: 0,
    removed: [],
  }
  if (stored.persistent === true) state.persistent = true
  if (stored.v === 1) return state
  let epoch = 0
  if (stored.epoch !== undefined) {
    if (!Number.isSafeInteger(stored.epoch) || stored.epoch < 0) throw new Error('keeper state: epoch is not a number')
    epoch = stored.epoch
  }
  if (askFirst && epoch < 1) throw new Error('keeper state: a room that asks first is at epoch 1 or later')
  state.epoch = epoch
  if (epoch > 0) state.epochSecret = bytes32(stored.epochSecret, 'epochSecret')
  if (askFirst) {
    state.askFirst = true
    state.rotatedAt = stored.rotatedAt
    // Not lenient: a damaged switch or list must not open the door wider.
    if (stored.asking !== undefined) {
      if (stored.asking !== false) throw new Error('keeper state: asking is written only when it is off')
      state.asking = false
    }
    if (stored.askingAt !== undefined) {
      if (!isTime(stored.askingAt)) throw new Error('keeper state: askingAt is not a time')
      state.askingAt = stored.askingAt
    }
    if (stored.known !== undefined) {
      if (!Array.isArray(stored.known) || !stored.known.every((p) => typeof p === 'string' && HEX64.test(p))) {
        throw new Error('keeper state: known is not a list of pubkeys')
      }
      state.known = [...new Set(stored.known.map(normaliseHex))].sort()
    }
    if (stored.retirement !== undefined) {
      if (!isEventShape(stored.retirement) || (stored.retirement as { kind: number }).kind !== KINDS.INVITATION_RETIREMENT) {
        throw new Error('keeper state: retirement is not an invitation retirement')
      }
      state.retirement = stored.retirement as Event
    }
    if (stored.changedAtEpoch !== undefined) {
      if (state.retirement === undefined || !Number.isSafeInteger(stored.changedAtEpoch) || stored.changedAtEpoch < 1 || stored.changedAtEpoch > epoch) {
        throw new Error('keeper state: changedAtEpoch is the epoch a changed room was at, no later than now')
      }
      state.changedAtEpoch = stored.changedAtEpoch
    }
  }
  if (stored.removed !== undefined) {
    if (!Array.isArray(stored.removed) || !stored.removed.every((p) => typeof p === 'string' && HEX64.test(p))) {
      throw new Error('keeper state: removed is not a list of pubkeys')
    }
    state.removed = [...new Set(stored.removed.map(normaliseHex))].sort()
  }
  if (stored.closed === true) state.closed = true
  if (stored.ends !== undefined) {
    if (!isRoomEnds(stored.ends)) throw new Error('keeper state: ends is not a time')
    state.endsAt = stored.ends
  }
  if (stored.destruct === true) state.destruct = true
  if (stored.nudge !== undefined) {
    if (!Array.isArray(stored.nudge) || !stored.nudge.every((p) => typeof p === 'string' && HEX64.test(p))) {
      throw new Error('keeper state: nudge is not a list of pubkeys')
    }
    const nudge = [...new Set(stored.nudge.map(normaliseHex))].sort()
    if (nudge.length) state.nudge = nudge
  }
  if (stored.members !== undefined) {
    if (!Array.isArray(stored.members) || !stored.members.every((p) => typeof p === 'string' && HEX64.test(p))) {
      throw new Error('keeper state: members is not a list of pubkeys')
    }
    const members = [...new Set(stored.members.map(normaliseHex))].sort()
    if (members.length) state.members = members
  }
  if (stored.channels !== undefined) {
    if (!Array.isArray(stored.channels)) throw new Error('keeper state: channels is not a list')
    let channels: string[]
    try { channels = canonicalChannels(stored.channels) } catch { throw new Error('keeper state: channels holds a name no room may use') }
    if (channels.length) state.channels = channels
  }
  // Phase 2a's fields: lenient, so a bad one costs only itself.
  if (isTime(stored.epochAt)) state.epochAt = stored.epochAt
  const past = parsePast(stored.past, epoch, state.secret, askFirst && state.known === undefined)
  if (past) state.past = past
  const devices = parseDevices(stored.devices)
  if (devices) state.devices = devices
  // Not lenient: a damaged list must not let a keeper start as if the room listed no nodes.
  if (stored.storage !== undefined) {
    if (!isInvitationStorage(stored.storage)) throw new Error('keeper state: storage is not a list of node URLs')
    state.storage = [...stored.storage]
  }
  // Lenient: an unreadable copy only means the next start signs a fresh one.
  if (isEventShape(stored.invitation)) state.invitation = stored.invitation as Event
  if (isEventShape(stored.compat)) state.compat = stored.compat as Event
  if (isTime(stored.storageAt)) state.storageAt = stored.storageAt
  return state
}

/** Write the current version: 3 for a room that asks first, else 2. Throws
 *  on a state that could not be read back, rather than write one a restart
 *  would refuse, or read as a room that lets anybody in. */
export function serialiseKeeperState(state: KeeperState): string {
  const askFirst = state.askFirst === true
  if (askFirst) {
    if (state.persistent) throw new Error('keeper state: a room that asks first has no persistent invitation')
    if (!isTime(state.rotatedAt)) throw new Error('keeper state: a room that asks first needs rotatedAt')
    if ((state.epoch ?? 0) < 1 || !state.epochSecret) throw new Error('keeper state: a room that asks first is at epoch 1 or later, with its secret')
    if (state.askingAt !== undefined && !isTime(state.askingAt)) throw new Error('keeper state: askingAt is not a time')
    if (state.asking !== undefined && state.asking !== false) throw new Error('keeper state: asking is written only when it is off')
  } else if (state.rotatedAt !== undefined || state.asking !== undefined || state.askingAt !== undefined || state.known !== undefined || state.retirement !== undefined || state.changedAtEpoch !== undefined) {
    throw new Error('keeper state: rotatedAt, asking, askingAt, known, retirement and changedAtEpoch belong to a room that asks first')
  }
  const stored: StoredKeeperState = {
    v: askFirst ? ASK_FIRST_KEEPER_STATE_VERSION : KEEPER_STATE_VERSION,
    ...(askFirst ? { askFirst: true as const, rotatedAt: state.rotatedAt } : {}),
    ...(askFirst && state.asking === false ? { asking: false as const } : {}),
    ...(askFirst && state.askingAt !== undefined ? { askingAt: state.askingAt } : {}),
    ...(askFirst && state.known ? { known: [...new Set(state.known.map(normaliseHex))].sort() } : {}),
    ...(askFirst && state.retirement ? { retirement: state.retirement } : {}),
    ...(askFirst && state.retirement && state.changedAtEpoch !== undefined ? { changedAtEpoch: state.changedAtEpoch } : {}),
    secret: bytesToHex(state.secret),
    inviterSk: bytesToHex(state.inviterSk),
    bearer: bytesToHex(state.bearer),
    epoch: state.epoch ?? 0,
    removed: [...new Set((state.removed ?? []).map(normaliseHex))].sort(),
  }
  if ((state.epoch ?? 0) > 0) {
    if (!state.epochSecret) throw new Error('keeper state: an epoch above 0 needs its secret')
    stored.epochSecret = bytesToHex(state.epochSecret)
  }
  if (state.persistent) stored.persistent = true
  if (state.closed) stored.closed = true
  if (state.endsAt !== undefined) stored.ends = state.endsAt
  if (state.destruct) stored.destruct = true
  if (state.nudge?.length) stored.nudge = [...new Set(state.nudge.map(normaliseHex))].sort()
  if (state.members?.length) stored.members = [...new Set(state.members.map(normaliseHex))].sort()
  if (state.channels?.length) stored.channels = canonicalChannels(state.channels)
  if (state.epochAt !== undefined) stored.epochAt = state.epochAt
  const past = (state.past ?? []).filter((e) => e.epoch < (state.epoch ?? 0) && !(askFirst && !state.known && e.epoch === 0))
  if (past.length) {
    stored.past = [...past]
      .sort((a, b) => b.epoch - a.epoch)
      .map((e) => (e.epoch === 0 ? { epoch: 0, left: e.leftAt } : { epoch: e.epoch, secret: bytesToHex(e.secret), left: e.leftAt }))
  }
  if (state.devices?.length) {
    stored.devices = [...state.devices]
      .sort((a, b) => b.seen - a.seen)
      .slice(0, MAX_KEPT_DEVICES)
      .map((d) => ({ device: normaliseHex(d.device), credential: d.credential, seen: d.seen }))
  }
  if (state.storage !== undefined) {
    if (!isInvitationStorage(state.storage)) throw new Error('keeper state: storage is not a list of node URLs')
    stored.storage = [...state.storage]
  }
  if (state.invitation) stored.invitation = state.invitation
  if (state.compat) stored.compat = state.compat
  if (state.storageAt !== undefined) stored.storageAt = state.storageAt
  return JSON.stringify(stored, null, 2) + '\n'
}
