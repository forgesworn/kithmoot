import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { deriveDirectionalPair } from 'spoken-token'

/** Private group safety words (E4), derived the way Signet Contacts v1 does
 * at the end of an exchange. The invitee commits to a fresh nonce in its join
 * code (leg 2) and reveals it with its reply (leg 4), after the invitation
 * (leg 3) is fixed. A person in the middle must choose any forged leg before
 * the nonce is known, so seeing real words does not let them grind a forged
 * invitation to match: each attempt is one blind guess. The commitment and
 * nonce travel in KithMoot's leg framing, never in the engine's bytes. */
export const SAFETY_WORDS_COMMIT_DOMAIN = 'kithmoot:private-group-invite:commit:v1'
export const SAFETY_WORDS_MATERIAL_DOMAIN = 'kithmoot:private-group-invite:words-material:v1'
export const SAFETY_WORDS_NAMESPACE = 'kithmoot:private-group-invite:v1'
export const SAFETY_WORDS_COUNT = 3
export const SAFETY_WORDS_COUNTER = 0
/** Fixed labels: inviting your own second device has equal personas, which
 * deriveDirectionalPair refuses as roles. The personas are in the material. */
export const SAFETY_WORD_ROLES = ['inviter', 'invitee'] as const
export type SafetyWordRole = typeof SAFETY_WORD_ROLES[number]

export interface SafetyWordsTranscript {
  inviterPersona: string
  inviteePersona: string
  /** SHA-256 (hex) of the exact leg-2 join code payload, which carries the commitment. */
  joinCodeHash: string
  /** SHA-256 (hex) of the exact leg-3 invitation payload. */
  invitationHash: string
  commitment: string
  /** The 32-byte nonce revealed with the leg-4 reply (hex). */
  nonce: string
}
export class SafetyWordsMismatch extends Error { constructor() { super('The revealed value does not match this person’s join code.') } }
export class SafetyWordsCollision extends Error { constructor() { super('Both phrases are the same. Start the exchange again.') } }

const hex32 = /^[0-9a-f]{64}$/
const digest = (fields: readonly string[]) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(fields))))
const role = (value: unknown): value is SafetyWordRole => value === 'inviter' || value === 'invitee'

export function safetyWordsHash(payload: Uint8Array): string { return bytesToHex(sha256(payload)) }

export function safetyWordsCommitment(inviteePersona: string, nonce: string): string {
  if (!hex32.test(inviteePersona) || !hex32.test(nonce)) throw new Error('Invalid safety words commitment input.')
  return digest([SAFETY_WORDS_COMMIT_DOMAIN, inviteePersona, nonce])
}

/** The invitee's leg-2 commitment. Keep the nonce in memory only (S2). */
export function createSafetyWordsCommitment(inviteePersona: string, random: (bytes: Uint8Array) => Uint8Array = bytes => crypto.getRandomValues(bytes)): { nonce: string; commitment: string } {
  const bytes = random(new Uint8Array(32))
  try {
    const nonce = bytesToHex(bytes)
    return { nonce, commitment: safetyWordsCommitment(inviteePersona, nonce) }
  } finally { bytes.fill(0) }
}

/** Opens the commitment, then hashes the transcript. Throws on a mismatch. */
export function safetyWordsMaterial(t: SafetyWordsTranscript): string {
  const fields = [t.inviterPersona, t.inviteePersona, t.joinCodeHash, t.invitationHash, t.commitment, t.nonce]
  if (!fields.every(value => typeof value === 'string' && hex32.test(value))) throw new Error('Invalid safety words transcript.')
  if (safetyWordsCommitment(t.inviteePersona, t.nonce) !== t.commitment) throw new SafetyWordsMismatch()
  return digest([SAFETY_WORDS_MATERIAL_DOMAIN, ...fields])
}

export function safetyWords(t: SafetyWordsTranscript): Record<SafetyWordRole, string> {
  const material = hexToBytes(safetyWordsMaterial(t))
  try {
    const pair = deriveDirectionalPair(material, SAFETY_WORDS_NAMESPACE, [...SAFETY_WORD_ROLES], SAFETY_WORDS_COUNTER, { format: 'words', count: SAFETY_WORDS_COUNT })
    const words = { inviter: pair.inviter!, invitee: pair.invitee! }
    if (words.inviter === words.invitee) throw new SafetyWordsCollision()
    return words
  } finally { material.fill(0) }
}

/** What a confirmation is bound to: a domain-separated hash of the
 * material, so the stored value reveals nothing that derives the words. */
export const SAFETY_WORDS_BINDING_DOMAIN = 'kithmoot:private-group-invite:words-binding:v1'
export function safetyWordsBinding(t: SafetyWordsTranscript): string {
  return digest([SAFETY_WORDS_BINDING_DOMAIN, safetyWordsMaterial(t)])
}

export const normaliseSpokenPhrase = (input: string) => input.toLowerCase().trim().replace(/\s+/g, ' ')

/** The listener checks what `speaker` said: only that role's phrase at
 * counter 0 is valid. Your own phrase, reversed words and the counter-1
 * phrase are all invalid. */
export function checkSpokenPhrase(t: SafetyWordsTranscript, speaker: SafetyWordRole, input: string): boolean {
  if (!role(speaker) || typeof input !== 'string') return false
  const expected = safetyWords(t)[speaker], heard = normaliseSpokenPhrase(input)
  if (expected.length !== heard.length) return false
  let difference = 0
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ heard.charCodeAt(i)
  return difference === 0
}
