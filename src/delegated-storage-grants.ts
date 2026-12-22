/**
 * Delegated room storage grants (G26, G27, G31).
 *
 * Allows a room owner to delegate bounded, revocable storage-grant issuing for
 * a single room, single storage server and single verified Kith contact to a
 * separate optional grant keeper, so that contact can enrol another verified
 * device and renew short grants while the owner's own devices are switched off.
 *
 * Security invariants:
 * - The keeper holds ONLY its own dedicated signing key (never the room
 *   authority key, personal signing key, room messages or file decryption keys).
 * - The keeper cannot change membership, redirect storage, extend the owner's
 *   Kith invitation expiry, exceed per-device or room ceilings, or delegate further.
 * - Replacing a keeper requires only revoking the old keeper and signing a new
 *   delegation under the existing room authority key — the room link never changes.
 * - Clients never fall back to a public file server when a keeper is offline.
 */

import { sha256 } from '@noble/hashes/sha2'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import {
  canonicalBytes,
  isHostName,
  MAX_GRANT_SECONDS,
  type GrantScope,
  type ParsedGrant,
} from './group-grants.js'

export const DELEGATED_STORAGE_LABELS = [
  'kithmoot/v1/storage-delegation:',
  'kithmoot/v1/storage-delegation-revoke:',
  'kithmoot/v1/storage-device-proof:',
] as const

/** Scopes an owner may delegate to a storage grant keeper.
 *  Excludes `purge`, `turn`, `relay-read`, `relay-write` and any membership control. */
export const DELEGATABLE_STORAGE_SCOPES = ['upload', 'get', 'delete'] as const
export type DelegatableStorageScope = (typeof DELEGATABLE_STORAGE_SCOPES)[number]

export type DelegationRevocationReason =
  | 'contact-blocked'
  | 'device-removed'
  | 'keeper-revoked'
  | 'keeper-replaced'

const HEX32 = /^[0-9a-f]{64}$/
const HEX16 = /^[0-9a-f]{32}$/
const HEX64B = /^[0-9a-f]{128}$/
const REASONS: readonly DelegationRevocationReason[] = [
  'contact-blocked',
  'device-removed',
  'keeper-revoked',
  'keeper-replaced',
]

export interface StorageDelegation {
  op: 'storage-delegation'
  /** 32-hex unique delegation identifier. */
  delegationId: string
  /** 64-hex room id (`deriveRoom(secret).roomId`). */
  roomId: string
  /** Lower-case storage server hostname (no scheme, port or path). */
  server: string
  /** 64-hex pubkey of the separate optional grant keeper enrolled on the node. */
  keeper: string
  /** 64-hex participant pubkey of the room owner issuing the delegation. */
  owner: string
  /** 64-hex participant pubkey of the verified Kith contact allowed to enrol devices. */
  contact: string
  /** Non-empty canonical subset of ['upload', 'get', 'delete']. */
  scopes: DelegatableStorageScope[]
  /** Per-device upload ceiling in canonical decimal bytes. */
  maxDeviceBytes: string
  /** Aggregate ceiling across all devices under this delegation in canonical decimal bytes. */
  maxRoomBytes: string
  /** Maximum lifetime of any single renewed grant minted by the keeper (seconds, <= MAX_GRANT_SECONDS). */
  maxGrantSeconds: number
  /** Unix seconds when the delegation starts. */
  issuedAt: number
  /** Hard expiry (unix seconds) of the Kith storage invitation. Only the owner may extend this. */
  expiresAt: number
  /** BIP-340 Schnorr signature by the room's authority key. */
  sig: string
}

export interface StorageDelegationRevocation {
  op: 'storage-delegation-revoke'
  roomId: string
  server: string
  /** Revokes one delegation, or every delegation held by `keeper` when omitted. */
  delegationId?: string
  keeper: string
  /** Optional single device key to revoke without ending the contact's other devices. */
  device?: string
  reason: DelegationRevocationReason
  revokedAt: number
  /** BIP-340 Schnorr signature by the room's authority key. */
  sig: string
}

export interface StorageDeviceProof {
  op: 'storage-device-proof'
  delegationId: string
  roomId: string
  server: string
  /** 64-hex participant pubkey of the verified Kith contact. */
  contact: string
  /** 64-hex per-room device pubkey being enrolled or renewed. */
  device: string
  issuedAt: number
  expiresAt: number
  /** BIP-340 Schnorr signature by the contact's participant key. */
  sig: string
}

function canonicalScopes(scopes: readonly unknown[]): DelegatableStorageScope[] | undefined {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > DELEGATABLE_STORAGE_SCOPES.length) return undefined
  const out: DelegatableStorageScope[] = []
  const seen = new Set<string>()
  for (const s of scopes) {
    if (typeof s !== 'string' || !(DELEGATABLE_STORAGE_SCOPES as readonly string[]).includes(s) || seen.has(s)) return undefined
    seen.add(s)
    out.push(s as DelegatableStorageScope)
  }
  return out
}

export function delegationPayload(d: Omit<StorageDelegation, 'sig'>): string {
  return [
    DELEGATED_STORAGE_LABELS[0] + d.roomId,
    d.delegationId,
    d.server,
    d.keeper,
    d.owner,
    d.contact,
    d.scopes.join(','),
    d.maxDeviceBytes,
    d.maxRoomBytes,
    String(d.maxGrantSeconds),
    String(d.issuedAt),
    String(d.expiresAt),
  ].join(':')
}

export function revocationPayload(r: Omit<StorageDelegationRevocation, 'sig'>): string {
  return [
    DELEGATED_STORAGE_LABELS[1] + r.roomId,
    r.server,
    r.keeper,
    r.delegationId ?? '*',
    r.device ?? '*',
    r.reason,
    String(r.revokedAt),
  ].join(':')
}

export function deviceProofPayload(p: Omit<StorageDeviceProof, 'sig'>): string {
  return [
    DELEGATED_STORAGE_LABELS[2] + p.roomId,
    p.delegationId,
    p.server,
    p.contact,
    p.device,
    String(p.issuedAt),
    String(p.expiresAt),
  ].join(':')
}

function digest(payload: string): Uint8Array {
  return sha256(new TextEncoder().encode(payload))
}

function validateDelegationFields(d: Omit<StorageDelegation, 'sig'>, authority?: string): boolean {
  if (d.op !== 'storage-delegation') return false
  if (!HEX16.test(d.delegationId) || !HEX32.test(d.roomId) || !isHostName(d.server)) return false
  if (!HEX32.test(d.keeper) || !HEX32.test(d.owner) || !HEX32.test(d.contact)) return false
  // Role separation: keeper must never be the room authority, owner or guest contact.
  if (d.keeper === d.owner || d.keeper === d.contact || d.owner === d.contact) return false
  if (authority && d.keeper === authority.toLowerCase()) return false
  const scopes = canonicalScopes(d.scopes)
  if (!scopes) return false
  let deviceBytes: bigint
  let roomBytes: bigint
  try {
    if (canonicalBytes(d.maxDeviceBytes) !== d.maxDeviceBytes) return false
    if (canonicalBytes(d.maxRoomBytes) !== d.maxRoomBytes) return false
    deviceBytes = BigInt(d.maxDeviceBytes)
    roomBytes = BigInt(d.maxRoomBytes)
  } catch {
    return false
  }
  if (deviceBytes > roomBytes) return false
  if (!Number.isSafeInteger(d.maxGrantSeconds) || d.maxGrantSeconds < 60 || d.maxGrantSeconds > MAX_GRANT_SECONDS) return false
  if (!Number.isSafeInteger(d.issuedAt) || !Number.isSafeInteger(d.expiresAt) || d.issuedAt <= 0 || d.expiresAt <= d.issuedAt) return false
  return true
}

export function signStorageDelegation(opts: {
  delegation: Omit<StorageDelegation, 'op' | 'sig'>
  authoritySk: Uint8Array
  auxRand?: Uint8Array
}): StorageDelegation {
  const authority = bytesToHex(schnorr.getPublicKey(opts.authoritySk))
  const full: Omit<StorageDelegation, 'sig'> = { op: 'storage-delegation', ...opts.delegation }
  if (!validateDelegationFields(full, authority)) throw new Error('Invalid storage delegation parameters.')
  const sig = bytesToHex(schnorr.sign(digest(delegationPayload(full)), opts.authoritySk, opts.auxRand))
  return { ...full, sig }
}

export function verifyStorageDelegation(
  raw: unknown,
  ctx: { roomId: string; authority: string; server?: string; now?: number },
): raw is StorageDelegation {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const d = raw as Record<string, unknown>
    const keys = Object.keys(d)
    if (keys.length !== 14 || typeof d.sig !== 'string' || !HEX64B.test(d.sig)) return false
    if (!HEX32.test(ctx.roomId.toLowerCase()) || !HEX32.test(ctx.authority.toLowerCase())) return false
    const candidate = d as unknown as StorageDelegation
    if (!validateDelegationFields(candidate, ctx.authority)) return false
    if (candidate.roomId !== ctx.roomId.toLowerCase()) return false
    if (ctx.server && candidate.server !== ctx.server.toLowerCase()) return false
    if (ctx.now !== undefined && (candidate.issuedAt > ctx.now + 30 || candidate.expiresAt <= ctx.now)) return false
    return schnorr.verify(hexToBytes(candidate.sig), digest(delegationPayload(candidate)), hexToBytes(ctx.authority.toLowerCase()))
  } catch {
    return false
  }
}

export function signStorageDelegationRevocation(opts: {
  revocation: Omit<StorageDelegationRevocation, 'op' | 'sig'>
  authoritySk: Uint8Array
  auxRand?: Uint8Array
}): StorageDelegationRevocation {
  const r: Omit<StorageDelegationRevocation, 'sig'> = { op: 'storage-delegation-revoke', ...opts.revocation }
  if (!HEX32.test(r.roomId) || !isHostName(r.server) || !HEX32.test(r.keeper)) throw new Error('Invalid revocation target.')
  if (r.delegationId !== undefined && !HEX16.test(r.delegationId)) throw new Error('Invalid delegation id.')
  if (r.device !== undefined && !HEX32.test(r.device)) throw new Error('Invalid device pubkey.')
  if (!REASONS.includes(r.reason) || !Number.isSafeInteger(r.revokedAt) || r.revokedAt <= 0) throw new Error('Invalid revocation metadata.')
  const sig = bytesToHex(schnorr.sign(digest(revocationPayload(r)), opts.authoritySk, opts.auxRand))
  return { ...r, sig }
}

export function verifyStorageDelegationRevocation(
  raw: unknown,
  ctx: { roomId: string; authority: string; server?: string },
): raw is StorageDelegationRevocation {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const obj = raw as Record<string, unknown>
    if (obj.op !== 'storage-delegation-revoke' || typeof obj.sig !== 'string' || !HEX64B.test(obj.sig)) return false
    const allowed = new Set(['op', 'roomId', 'server', 'delegationId', 'keeper', 'device', 'reason', 'revokedAt', 'sig'])
    if (Object.keys(obj).some(k => !allowed.has(k))) return false
    const r = obj as unknown as StorageDelegationRevocation
    if (!HEX32.test(r.roomId) || r.roomId !== ctx.roomId.toLowerCase() || !isHostName(r.server) || !HEX32.test(r.keeper)) return false
    if (ctx.server && r.server !== ctx.server.toLowerCase()) return false
    if (r.delegationId !== undefined && !HEX16.test(r.delegationId)) return false
    if (r.device !== undefined && !HEX32.test(r.device)) return false
    if (!REASONS.includes(r.reason) || !Number.isSafeInteger(r.revokedAt) || r.revokedAt <= 0) return false
    return schnorr.verify(hexToBytes(r.sig), digest(revocationPayload(r)), hexToBytes(ctx.authority.toLowerCase()))
  } catch {
    return false
  }
}

export function signStorageDeviceProof(opts: {
  proof: Omit<StorageDeviceProof, 'op' | 'sig'>
  contactSk: Uint8Array
  auxRand?: Uint8Array
}): StorageDeviceProof {
  const pubkey = bytesToHex(schnorr.getPublicKey(opts.contactSk))
  const p: Omit<StorageDeviceProof, 'sig'> = { op: 'storage-device-proof', ...opts.proof }
  if (p.contact !== pubkey) throw new Error('Device proof must be signed by the named contact.')
  if (!HEX16.test(p.delegationId) || !HEX32.test(p.roomId) || !isHostName(p.server) || !HEX32.test(p.device) || p.device === p.contact) {
    throw new Error('Invalid storage device proof.')
  }
  if (!Number.isSafeInteger(p.issuedAt) || !Number.isSafeInteger(p.expiresAt) || p.issuedAt <= 0 || p.expiresAt <= p.issuedAt) {
    throw new Error('Invalid storage device proof timestamps.')
  }
  const sig = bytesToHex(schnorr.sign(digest(deviceProofPayload(p)), opts.contactSk, opts.auxRand))
  return { ...p, sig }
}

export function verifyStorageDeviceProof(
  raw: unknown,
  ctx: { delegation: StorageDelegation; now: number },
): raw is StorageDeviceProof {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const obj = raw as Record<string, unknown>
    if (Object.keys(obj).length !== 9 || obj.op !== 'storage-device-proof' || typeof obj.sig !== 'string' || !HEX64B.test(obj.sig)) return false
    const p = obj as unknown as StorageDeviceProof
    if (!HEX16.test(p.delegationId) || !HEX32.test(p.roomId) || !isHostName(p.server) || !HEX32.test(p.contact) || !HEX32.test(p.device)) return false
    if (p.device === p.contact) return false
    if (p.delegationId !== ctx.delegation.delegationId || p.roomId !== ctx.delegation.roomId ||
        p.server !== ctx.delegation.server || p.contact !== ctx.delegation.contact) return false
    if (!Number.isSafeInteger(p.issuedAt) || !Number.isSafeInteger(p.expiresAt) || p.issuedAt > ctx.now + 30 || p.expiresAt <= ctx.now) return false
    return schnorr.verify(hexToBytes(p.sig), digest(deviceProofPayload(p)), hexToBytes(p.contact))
  } catch {
    return false
  }
}

export type DelegatedGrantCheck =
  | { ok: true }
  | { ok: false; reason: 'wrong-keeper' | 'wrong-room' | 'wrong-server' | 'scope-escalation' | 'bytes-exceeded' | 'exceeds-delegation-expiry' | 'exceeds-grant-lifetime' | 'delegation-revoked' | 'device-revoked' }

/** Client-side verification that a kind-27541 grant minted by a delegated keeper
 *  stays strictly within the owner's signed delegation and active revocations. */
export function verifyGrantWithinDelegation(
  grant: ParsedGrant,
  delegation: StorageDelegation,
  revocations: readonly StorageDelegationRevocation[] = [],
): DelegatedGrantCheck {
  if (grant.signer !== delegation.keeper) return { ok: false, reason: 'wrong-keeper' }
  if (grant.roomId !== delegation.roomId) return { ok: false, reason: 'wrong-room' }
  if (grant.server !== delegation.server) return { ok: false, reason: 'wrong-server' }

  for (const rev of revocations) {
    if (rev.roomId !== delegation.roomId || rev.server !== delegation.server || rev.keeper !== delegation.keeper) continue
    if (rev.delegationId !== undefined && rev.delegationId !== delegation.delegationId) continue
    if (rev.device !== undefined) {
      if (rev.device === grant.device) return { ok: false, reason: 'device-revoked' }
    } else {
      return { ok: false, reason: 'delegation-revoked' }
    }
  }

  if (grant.status === 'revoked') return { ok: true }

  const allowedScopes = new Set<GrantScope>(delegation.scopes)
  if (!grant.scopes.every(s => allowedScopes.has(s))) return { ok: false, reason: 'scope-escalation' }
  if (grant.bytes !== undefined && grant.bytes > BigInt(delegation.maxDeviceBytes)) return { ok: false, reason: 'bytes-exceeded' }
  if (grant.expiration > delegation.expiresAt) return { ok: false, reason: 'exceeds-delegation-expiry' }
  if (grant.expiration - grant.createdAt > delegation.maxGrantSeconds) return { ok: false, reason: 'exceeds-grant-lifetime' }
  return { ok: true }
}

export interface DelegatedKeeperStatus {
  readonly state: 'ready' | 'using-existing-grant' | 'waiting-for-keeper' | 'revoked' | 'expired'
  readonly allowPublicFallback: false
  readonly message: string
}

/** Honest UI state when a delegated grant keeper is offline or unreachable.
 *  Always sets `allowPublicFallback: false` — never falls back to a public file server. */
export function describeDelegatedKeeperStatus(opts: {
  keeperReachable: boolean
  hasValidExistingGrant: boolean
  delegationActive: boolean
  revoked: boolean
  ownerName?: string
}): DelegatedKeeperStatus {
  const owner = opts.ownerName?.trim() || 'the room owner'
  if (opts.revoked) {
    return {
      state: 'revoked',
      allowPublicFallback: false,
      message: `Shared room storage access was revoked by ${owner}. Files will not fall back to a public server.`,
    }
  }
  if (!opts.delegationActive) {
    return {
      state: 'expired',
      allowPublicFallback: false,
      message: `Shared room storage access has expired. Only ${owner} can extend it. Files will not fall back to a public server.`,
    }
  }
  if (opts.keeperReachable) {
    return {
      state: 'ready',
      allowPublicFallback: false,
      message: 'Room storage grant keeper is reachable.',
    }
  }
  if (opts.hasValidExistingGrant) {
    return {
      state: 'using-existing-grant',
      allowPublicFallback: false,
      message: `The grant keeper is offline. Your current storage grant keeps working until it expires; ${owner} can restore or replace the keeper without changing the room link.`,
    }
  }
  return {
    state: 'waiting-for-keeper',
    allowPublicFallback: false,
    message: `Waiting for a new storage grant while the grant keeper is offline. ${owner} can restore or replace the keeper without changing the room link. Files will not fall back to a public server.`,
  }
}
