import type { Event } from 'nostr-tools/pure'
import { verifyEventUncached } from '../verify.js'
import type { PersonCredential } from './binding.js'

const hex = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)

/** The caller supplies an independently verified credential, never the
 * author and target taken from the incoming revocation itself. */
export function verifyCredentialTombstone(event: Event, expected: PersonCredential, now: number): boolean {
  if (!event || !expected || !Number.isSafeInteger(now) || now < 0 ||
      !hex(expected.id) || !hex(expected.identity) || !hex(event.id) || typeof event.sig !== 'string' || !/^[0-9a-f]{128}$/.test(event.sig) ||
      event.kind !== 5 ||
      event.pubkey !== expected.identity || !Number.isSafeInteger(event.created_at) ||
      event.created_at < 0 || event.created_at > now + 600 || !Array.isArray(event.tags) ||
      event.tags.length !== 1 || !Array.isArray(event.tags[0]) || event.tags[0].length !== 2 ||
      event.tags[0][0] !== 'e' || event.tags[0][1] !== expected.id ||
      (event.content !== '' && event.content !== 'device revoked')) return false
  return verifyEventUncached(event)
}
