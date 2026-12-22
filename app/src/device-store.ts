/**
 * Where this browser keeps its device keys and device credentials: one of
 * each PER ROOM.
 *
 * A relay learns every device pubkey in a room from the roster events it
 * carries, because those are signed by the device key. One device key for
 * every room a browser ever joins would let a relay link one person across
 * all of them, and across time. A fresh key per room stops a relay drawing
 * that line, and it costs the protocol nothing: a device credential is
 * already minted per room, so the key it names may as well be too. The
 * participant key, which is what actually identifies a person, only ever
 * rides inside the room-key ciphertext and is unaffected.
 *
 * This is the same reasoning as ForgeSworn Link's rendezvous-tag routing -
 * the relay must learn no stable pseudonym - applied to what can be fixed in
 * the app today, without a wire change. Blinding the roster and signalling
 * themselves is the wire-level version, and belongs to the spec.
 *
 * Pure functions over an injected store, so the rules are tested with no
 * browser; `browserDeviceStore` is the adapter over `localStorage`.
 */
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import type { DeviceCredential } from '../../src/types.js'
import type { InvitationDelegation, RoomAdmission } from '../../src/invitation.js'
import type { PersistentRoomAdmission } from '../../src/persistent-invitation.js'
import { isRoomEnds } from '../../src/expiration.js'

export type SavedRoomAdmission = RoomAdmission | PersistentRoomAdmission

export interface DeviceStore {
  get(key: string): string | null
  set(key: string, value: string): void
  remove(key: string): void
  keys(): string[]
}

export const DEVICE_PREFIX = 'kithmoot.device.'
export const CREDENTIAL_PREFIX = 'kithmoot.credential.'
/** A joiner's admission, kept on purpose - see `storeKeptAdmission`. Keyed
 *  by invitation id like the creator's record, because both are looked up
 *  from a link before the room's id can be known. */
export const KEPT_ADMISSION_PREFIX = 'kithmoot.admission-kept.v1.'

/** Temporary meeting admissions last the same twelve hours as the creator's
 *  record and a device credential, counted from when it was last kept,
 *  which is every time the room is opened with the choice still on. */
export const KEPT_ADMISSION_TTL_SECONDS = 12 * 60 * 60

/** A room key not used for this long is forgotten. A credential lasts twelve
 *  hours, so nothing depends on a key this old; keeping it would only grow
 *  localStorage by one line per room for ever. */
export const DEVICE_KEY_MAX_AGE_SECONDS = 30 * 24 * 3600

/** The storage keys from before device keys were per room. */
const LEGACY_KEYS = ['kithmoot.device', 'kithmoot.credential']

interface StoredDeviceKey {
  sk: string
  /** Unix seconds this key was last used. */
  at: number
}

export function memoryDeviceStore(): DeviceStore {
  const map = new Map<string, string>()
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => void map.set(key, value),
    remove: (key) => void map.delete(key),
    keys: () => [...map.keys()],
  }
}

export function browserDeviceStore(storage: Storage): DeviceStore {
  return {
    get: (key) => storage.getItem(key),
    set: (key, value) => storage.setItem(key, value),
    remove: (key) => storage.removeItem(key),
    keys: () => Object.keys(storage),
  }
}

/** The account's own device keys and admissions, even when two personas
 * enter the same room on this browser. */
export function personaDeviceStore(store: DeviceStore, pubkey: string): DeviceStore {
  const prefix = `kithmoot.account.${pubkey}.`
  return {
    get: key => store.get(prefix + key),
    set: (key, value) => store.set(prefix + key, value),
    remove: key => store.remove(prefix + key),
    keys: () => store.keys().filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)),
  }
}

function readDeviceKey(store: DeviceStore, roomId: string): StoredDeviceKey | undefined {
  const raw = store.get(DEVICE_PREFIX + roomId)
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<StoredDeviceKey>
    if (typeof parsed.sk !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.sk)) return undefined
    if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return undefined
    return { sk: parsed.sk, at: parsed.at }
  } catch {
    return undefined
  }
}

/** Forget every room key that has not been used within the age limit, but
 *  never one `retain` asks to keep: a self-destructing room's key stays until
 *  the room has self-destructed and its deletions have been sent, which may
 *  be long after the device last used it. */
function pruneDeviceKeys(store: DeviceStore, now: number, retain?: (roomId: string) => boolean): void {
  for (const key of store.keys()) {
    if (!key.startsWith(DEVICE_PREFIX)) continue
    const roomId = key.slice(DEVICE_PREFIX.length)
    const stored = readDeviceKey(store, roomId)
    if (stored && retain?.(roomId)) continue
    if (!stored || stored.at + DEVICE_KEY_MAX_AGE_SECONDS <= now) store.remove(key)
  }
}

/**
 * This device's key for one room: the one it used there before, or a fresh
 * one. Using it refreshes its age, and every key past the age limit is
 * forgotten on the way through.
 */
export function deviceKeyFor(
  store: DeviceStore,
  roomId: string,
  now: number,
  generate: () => Uint8Array,
  retain?: (roomId: string) => boolean,
): Uint8Array {
  pruneDeviceKeys(store, now, retain)
  const existing = readDeviceKey(store, roomId)
  const sk = existing ? hexToBytes(existing.sk) : generate()
  store.set(DEVICE_PREFIX + roomId, JSON.stringify({ sk: bytesToHex(sk), at: now } satisfies StoredDeviceKey))
  return sk
}

/** This device's key for one room when it holds one, without using it:
 *  its age is left alone and nothing is minted. What the rooms list opens
 *  its copy of a rekey with, which is not using the room. */
export function loadDeviceKeyFor(store: DeviceStore, roomId: string): Uint8Array | undefined {
  const existing = readDeviceKey(store, roomId)
  return existing ? hexToBytes(existing.sk) : undefined
}

export function loadCredentialFor(store: DeviceStore, roomId: string): DeviceCredential | undefined {
  const raw = store.get(CREDENTIAL_PREFIX + roomId)
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as DeviceCredential) : undefined
  } catch {
    return undefined
  }
}

export function storeCredentialFor(store: DeviceStore, roomId: string, credential: DeviceCredential): void {
  store.set(CREDENTIAL_PREFIX + roomId, JSON.stringify(credential))
}

export function forgetCredentialFor(store: DeviceStore, roomId: string): void {
  store.remove(CREDENTIAL_PREFIX + roomId)
}

/**
 * The credential this browser minted for itself in one room, kept so that
 * joining again does not wait on the signer (see `RoomSession`'s `resume`).
 * A different prefix from a paired device's credential on purpose: holding
 * one of these does not make this browser anybody's secondary, and
 * `isPairedSecondary` must not see it. It authorises only the device key
 * kept beside it, for one room, for at most twelve hours.
 */
export const OWN_CREDENTIAL_PREFIX = 'kithmoot.own-credential.'
/** The secrets of the seal keys this browser's own credentials have named
 *  in a room (see `seal.ts`), oldest first. Rekeys and epoch grants for this
 *  device are sealed to them, not to the device key, and a browser reads a
 *  room again from its first rekey, so every one is kept as the device key
 *  is kept, up to `MAX_OWN_SEAL_KEYS`, and forgotten with the room. */
export const OWN_SEAL_PREFIX = 'kithmoot.own-seal.'
export const OWN_PQ_SEAL_PREFIX = 'kithmoot.own-pq-seal.'
/** The session's own bound (`MAX_SEAL_KEYS`): a renewal every six hours for
 *  a little over a month. */
export const MAX_OWN_SEAL_KEYS = 128

export interface StoredPqSealKey {
  pqSeed: Uint8Array
  sealSk?: Uint8Array
}

/** This browser's own credential for a room, or undefined. One past its
 *  expiry, or that does not parse, is removed on the way through. */
export function loadOwnCredentialFor(store: DeviceStore, roomId: string, now: number): DeviceCredential | undefined {
  const key = OWN_CREDENTIAL_PREFIX + roomId
  const raw = store.get(key)
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as DeviceCredential
    const expiresAt = Number(parsed.tags.find(tag => tag[0] === 'expiration')?.[1])
    if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error('expired')
    return parsed
  } catch {
    store.remove(key)
    return undefined
  }
}

/** The seal key secrets kept for this browser in a room, oldest first. An
 *  entry that does not parse is dropped; the rest stand. */
export function loadOwnSealKeysFor(store: DeviceStore, roomId: string): Uint8Array[] {
  try {
    const parsed = JSON.parse(store.get(OWN_SEAL_PREFIX + roomId) ?? '[]') as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((h): h is string => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)).map((h) => hexToBytes(h))
  } catch {
    return []
  }
}

/** Keep the credential, and add the secret of the seal key (and optional paired
 *  ML-KEM-768 seed) it names to those kept for the room. */
export function storeOwnCredentialFor(
  store: DeviceStore,
  roomId: string,
  credential: DeviceCredential,
  sealSk?: Uint8Array,
  pqSeed?: Uint8Array,
): void {
  store.set(OWN_CREDENTIAL_PREFIX + roomId, JSON.stringify(credential))
  if (sealSk && sealSk.length === 32) {
    const hex = bytesToHex(sealSk)
    const kept = loadOwnSealKeysFor(store, roomId).map((sk) => bytesToHex(sk)).filter((h) => h !== hex)
    store.set(OWN_SEAL_PREFIX + roomId, JSON.stringify([...kept, hex].slice(-MAX_OWN_SEAL_KEYS)))
  }
  if (pqSeed && pqSeed.length === 64) {
    const pqHex = bytesToHex(pqSeed)
    const sealHex = sealSk && sealSk.length === 32 ? bytesToHex(sealSk) : undefined
    const kept = loadOwnPqSealKeysFor(store, roomId)
      .filter((entry) => bytesToHex(entry.pqSeed) !== pqHex)
      .map((entry) => ({
        pqSeed: bytesToHex(entry.pqSeed),
        ...(entry.sealSk ? { sealSk: bytesToHex(entry.sealSk) } : {}),
      }))
    const next = [...kept, { pqSeed: pqHex, ...(sealHex ? { sealSk: sealHex } : {}) }].slice(-MAX_OWN_SEAL_KEYS)
    store.set(OWN_PQ_SEAL_PREFIX + roomId, JSON.stringify(next))
  }
}

/** Paired PQ + classical seal key secrets kept for this browser in a room, oldest first. */
export function loadOwnPqSealKeysFor(store: DeviceStore, roomId: string): StoredPqSealKey[] {
  try {
    const parsed = JSON.parse(store.get(OWN_PQ_SEAL_PREFIX + roomId) ?? '[]') as unknown
    if (!Array.isArray(parsed)) return []
    const out: StoredPqSealKey[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const row = item as { pqSeed?: unknown; sealSk?: unknown }
      if (typeof row.pqSeed !== 'string' || !/^[0-9a-f]{128}$/i.test(row.pqSeed)) continue
      const sealSk = typeof row.sealSk === 'string' && /^[0-9a-f]{64}$/i.test(row.sealSk)
        ? hexToBytes(row.sealSk)
        : undefined
      out.push({ pqSeed: hexToBytes(row.pqSeed), ...(sealSk ? { sealSk } : {}) })
    }
    return out
  } catch {
    return []
  }
}

/** Forget this browser's own credential for one room, or for every room. */
export function forgetOwnCredentials(store: DeviceStore, roomId?: string): void {
  if (roomId !== undefined) {
    store.remove(OWN_CREDENTIAL_PREFIX + roomId)
    store.remove(OWN_SEAL_PREFIX + roomId)
    store.remove(OWN_PQ_SEAL_PREFIX + roomId)
    return
  }
  for (const key of store.keys()) {
    if (key.startsWith(OWN_CREDENTIAL_PREFIX) || key.startsWith(OWN_SEAL_PREFIX) || key.startsWith(OWN_PQ_SEAL_PREFIX)) {
      store.remove(key)
    }
  }
}

/** Whether this browser has been paired as somebody's secondary device, in
 *  any room. Such a browser must never mint a participant key of its own,
 *  which would silently turn it back into a separate person. */
export function isPairedSecondary(store: DeviceStore): boolean {
  return store.keys().some((key) => key.startsWith(CREDENTIAL_PREFIX))
}

/** Remove the single shared device key and credential this module
 *  replaces. A credential lasts twelve hours, so nothing of value is lost. */
export function forgetLegacyStorage(store: DeviceStore): void {
  for (const key of LEGACY_KEYS) store.remove(key)
}

interface StoredKeptAdmission {
  roomSecret: string
  delegateSk?: string
  delegation?: InvitationDelegation[]
  persistent?: true
  /** What the responder said the room's epoch was. See `RoomAdmission.epoch`. */
  epoch?: number
  /** A conference room's end, unix seconds. See `PersistentRoomAdmission.endsAt`. */
  ends?: number
  /** The room self-destructs. See `PersistentRoomAdmission.destruct`. */
  destruct?: true
  /** Unix seconds it was kept, or last kept again. */
  createdAt: number
}

/** Keep membership beyond the tab. Temporary meeting admissions retain their
 * twelve-hour local lifetime; explicit group memberships last until forgotten
 * or the person switches remembering off. This storage lifetime never extends
 * a delegated responder certificate or a paired device credential. */
export function storeKeptAdmission(store: DeviceStore, invitationId: string, admission: SavedRoomAdmission, now: number): void {
  const value: StoredKeptAdmission = {
    roomSecret: bytesToHex(admission.secret),
    ...('delegate' in admission
      ? { delegateSk: bytesToHex(admission.delegate.delegateSk), delegation: admission.delegate.chain }
      : { persistent: true as const }),
    ...(admission.epoch !== undefined ? { epoch: admission.epoch } : {}),
    ...('endsAt' in admission && admission.endsAt !== undefined ? { ends: admission.endsAt } : {}),
    ...('destruct' in admission && admission.destruct ? { destruct: true as const } : {}),
    createdAt: now,
  }
  store.set(KEPT_ADMISSION_PREFIX + invitationId, JSON.stringify(value))
}

/** The kept admission for an invitation, or undefined. One that has lapsed
 *  or does not parse is removed on the way through. */
export function loadKeptAdmission(store: DeviceStore, invitationId: string, now: number): SavedRoomAdmission | undefined {
  const key = KEPT_ADMISSION_PREFIX + invitationId
  const raw = store.get(key)
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as Partial<StoredKeptAdmission>
    if (
      typeof value.roomSecret !== 'string' ||
      typeof value.createdAt !== 'number' ||
      !Number.isFinite(value.createdAt) ||
      (value.persistent !== true && value.createdAt + KEPT_ADMISSION_TTL_SECONDS <= now)
    ) {
      store.remove(key)
      return undefined
    }
    const secret = hexToBytes(value.roomSecret)
    if (secret.length !== 32) throw new Error('invalid room secret')
    if (value.persistent === true) {
      if (value.epoch !== 0 || value.delegateSk !== undefined || value.delegation !== undefined) throw new Error('invalid group membership')
      if (value.ends !== undefined && !isRoomEnds(value.ends)) throw new Error('invalid conference end')
      const group: PersistentRoomAdmission = value.ends === undefined ? { secret, persistent: true, epoch: 0 } : { secret, persistent: true, epoch: 0, endsAt: value.ends }
      if (value.destruct === true) group.destruct = true
      return group
    }
    if (typeof value.delegateSk !== 'string' || !Array.isArray(value.delegation)) throw new Error('invalid delegation')
    const delegateSk = hexToBytes(value.delegateSk)
    if (secret.length !== 32 || delegateSk.length !== 32) {
      store.remove(key)
      return undefined
    }
    const admission: RoomAdmission = { secret, delegate: { delegateSk, chain: value.delegation } }
    if (Number.isSafeInteger(value.epoch) && (value.epoch as number) >= 0) admission.epoch = value.epoch
    return admission
  } catch {
    store.remove(key)
    return undefined
  }
}

export function forgetKeptAdmission(store: DeviceStore, invitationId: string): void {
  store.remove(KEPT_ADMISSION_PREFIX + invitationId)
}
