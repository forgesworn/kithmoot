import { nip44 } from 'nostr-tools'
import { getPublicKey } from 'nostr-tools/pure'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { base64urlnopad } from '@scure/base'
import { hexEquals, normaliseHex } from './hex.js'
import {
  ML_KEM_768_CT_BYTES,
  mlKem768DecapsFromSeed,
  mlKem768Encaps,
  parsePqSealEk,
  pqSealFromSeed,
} from './seal.js'
import type { RoomPolicy } from './types.js'
import type { ChatInvite } from './messages.js'

export const PQ_DM_PREFIX = 'pqdm1.'
export const DM_HYBRID_INFO = 'kithmoot/v1/pq-dm-invite-mlkem768'
export const DM_LABELS = [DM_HYBRID_INFO] as const

const dmUtf8 = new TextEncoder()

function deriveDmPqKey(ss: Uint8Array, ct: Uint8Array, ek: Uint8Array): Uint8Array {
  const prefix = dmUtf8.encode(`${DM_HYBRID_INFO}:`)
  const saltInput = new Uint8Array(prefix.length + ct.length + ek.length)
  saltInput.set(prefix, 0)
  saltInput.set(ct, prefix.length)
  saltInput.set(ek, prefix.length + ct.length)
  const salt = sha256(saltInput)
  return hkdf(sha256, ss, salt, dmUtf8.encode(DM_HYBRID_INFO), 32)
}

/**
 * Direct messages. A DM is a room: a persistent group whose link admits
 * exactly two members, and the key never leaves the pair. What this module
 * adds is the sealing of that room's link to the other member, carried as
 * a chat message in a room both already share. The design is
 * `docs/messages.md`.
 */

/** NIP-44 between this participant and another. A local identity does it
 *  with its key; a signer does it through NIP-07 or NIP-46. */
export interface PeerCrypt {
  encrypt(peer: string, plaintext: string): Promise<string>
  decrypt(peer: string, ciphertext: string): Promise<string>
}

export function localPeerCrypt(participantSk: Uint8Array): PeerCrypt {
  return {
    async encrypt(peer, plaintext) {
      return nip44.v2.encrypt(plaintext, nip44.v2.utils.getConversationKey(participantSk, normaliseHex(peer)))
    },
    async decrypt(peer, ciphertext) {
      return nip44.v2.decrypt(ciphertext, nip44.v2.utils.getConversationKey(participantSk, normaliseHex(peer)))
    },
  }
}

/** The policy of a DM between two participants: open in tier, shut to
 *  everybody but the pair. Sorted, so both sides derive the same bytes. */
export function dmPolicy(a: string, b: string): RoomPolicy {
  const members = [normaliseHex(a), normaliseHex(b)]
  if (members[0] === members[1]) throw new Error('a direct message needs two people')
  members.sort()
  return { tier: 'open', members }
}

/** Whether a policy is a DM's: exactly two members. */
export function isDmPolicy(policy: RoomPolicy | undefined): boolean {
  return policy?.members?.length === 2
}

/** The other member of a DM this participant is in, or undefined when the
 *  policy is not a DM's or does not include them. */
export function dmPeer(policy: RoomPolicy | undefined, self: string): string | undefined {
  if (!isDmPolicy(policy)) return undefined
  const members = policy!.members!
  if (!members.some((m) => hexEquals(m, self))) return undefined
  return members.find((m) => !hexEquals(m, self))
}

export interface SealInviteOptions {
  to: string
  room: string
  crypt: PeerCrypt
  /** Recipient ML-KEM-768 encapsulation key for hybrid PQ wrapping (`pqdm1.`). */
  toPqEk?: Uint8Array | string
}

/** Seal a DM room's link to one participant. */
export async function sealInvite(link: string, opts: SealInviteOptions): Promise<ChatInvite> {
  if (!link) throw new Error('an invitation needs a link')
  const inner = await opts.crypt.encrypt(opts.to, link)
  let sealedLink = inner
  if (opts.toPqEk !== undefined) {
    const ek = parsePqSealEk(opts.toPqEk)
    if (!ek) throw new Error('invalid recipient ML-KEM-768 encapsulation key')
    const { ct, ss } = mlKem768Encaps(ek)
    let pqKey: Uint8Array | undefined
    try {
      pqKey = deriveDmPqKey(ss, ct, ek)
      sealedLink = `${PQ_DM_PREFIX}${base64urlnopad.encode(ct)}.${nip44.v2.encrypt(inner, pqKey)}`
    } finally {
      ss.fill(0)
      pqKey?.fill(0)
    }
  }
  return { to: normaliseHex(opts.to), room: normaliseHex(opts.room), link: sealedLink }
}

export interface OpenInviteOptions {
  /** This participant. */
  self: string
  /** The message's author. */
  sender: string
  crypt: PeerCrypt
  /** Local ML-KEM-768 64-byte `(d || z)` seeds for opening `pqdm1.` invites. */
  pqSeeds?: readonly Uint8Array[]
}

/**
 * Open an invitation, or null. Opens for the addressee, and for the
 * sender's own other devices: the conversation key is the same from either
 * end, so a phone that holds the identity that sent this from a laptop
 * reads it too. Anybody else gets null without a decrypt being tried.
 */
export async function openInvite(invite: ChatInvite, opts: OpenInviteOptions): Promise<string | null> {
  const peer = hexEquals(invite.to, opts.self) ? opts.sender : hexEquals(opts.sender, opts.self) ? invite.to : undefined
  if (peer === undefined) return null
  if (invite.link.startsWith(PQ_DM_PREFIX)) {
    const rest = invite.link.slice(PQ_DM_PREFIX.length)
    const dot = rest.indexOf('.')
    if (dot <= 0 || rest.indexOf('.', dot + 1) !== -1) return null
    const ctB64 = rest.slice(0, dot)
    const outer = rest.slice(dot + 1)
    if (!outer) return null
    let ct: Uint8Array
    try {
      ct = base64urlnopad.decode(ctB64)
      if (ct.length !== ML_KEM_768_CT_BYTES || base64urlnopad.encode(ct) !== ctB64) return null
    } catch {
      return null
    }
    for (const seed of opts.pqSeeds ?? []) {
      if (seed.length !== 64) continue
      let ss: Uint8Array | undefined
      let pqKey: Uint8Array | undefined
      try {
        const { ek } = pqSealFromSeed(seed)
        ss = mlKem768DecapsFromSeed(seed, ct)
        pqKey = deriveDmPqKey(ss, ct, ek)
        const inner = nip44.v2.decrypt(outer, pqKey)
        const link = await opts.crypt.decrypt(peer, inner)
        if (link.length > 0) return link
      } catch {
        // Try next PQ seed.
      } finally {
        ss?.fill(0)
        pqKey?.fill(0)
      }
    }
    return null
  }
  try {
    const link = await opts.crypt.decrypt(peer, invite.link)
    return link.length > 0 ? link : null
  } catch {
    return null
  }
}

/**
 * When both people start a DM with each other before either sees the
 * other's, both keep the one that was sent first, then the lower room id.
 * One DM per pair.
 */
export function preferredDm<T extends { room: string; sentAt: number }>(candidates: readonly T[]): T | undefined {
  let best: T | undefined
  for (const c of candidates) {
    if (!best || c.sentAt < best.sentAt || (c.sentAt === best.sentAt && normaliseHex(c.room) < normaliseHex(best.room))) best = c
  }
  return best
}

/** For tests and keepers that hold a key: the pubkey a crypt speaks as. */
export function peerCryptPubkey(participantSk: Uint8Array): string {
  return getPublicKey(participantSk)
}
