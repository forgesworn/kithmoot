import { admin2ProductSelected } from './mls-invitation-profile.js'
import { MlsRoomRefused, type MlsRoomRecord } from './mls-room-store.js'

/** The safety words gate (E4 timing, owner decision 19 December 2026:
 * "after reply, before adding"). Join signs the reply, which carries the
 * reveal; each side then derives the words and both people compare them.
 * Until the person on each side confirms they match:
 * - the inviter's app does not export the package registration or propose
 *   the Add for that invitation;
 * - the invitee's app does not process anything for its pending join, so
 *   it never adopts a Welcome.
 * A decision is refused (`safety-words-not-ready`) until this page has
 * derived the words for that invitation; the derived material is held in
 * memory only, so after a restart the exchange must start again. The
 * inviter derives only after recording the reply on this page; the invitee's
 * pending join exists only once its reply is made. A confirmation records
 * the hash of the material its words came from. Deriving different material
 * drops that confirmation from the room record, so it stays absent after a
 * lock or restart too. A rejection is final and abandons the invitation.
 *
 * The gate is always on for Admin2 rooms in the product build. Development
 * builds enforce it once a decision has been recorded for the room. */
export type SafetyWordsDecision = 'confirmed' | 'rejected'
export type SafetyWordsState = 'pending' | SafetyWordsDecision
/** Stored per invitation key: `rejected`, or `confirmed:<material hash>`. */
export type StoredSafetyWords = 'rejected' | `confirmed:${string}`

const hex = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export const validStoredSafetyWords = (value: unknown): value is StoredSafetyWords =>
  value === 'rejected' || typeof value === 'string' && value.startsWith('confirmed:') && hex(value.slice('confirmed:'.length))

// Memory only: the hash of the material this page derived the words from,
// per persona, session and invitation key, and the inviter's invitations
// whose reply was recorded on this page. Never persisted (S2).
const derived = new Map<string, string>(), replied = new Set<string>()
const slot = (persona: string, session: string, key: string) => `${persona}:${session}:${key}`
export function rememberDerivedSafetyWords(persona: string, session: string, key: string, materialHash: string): void {
  if (!hex(persona) || !hex(session) || !hex(key) || !hex(materialHash)) throw new MlsRoomRefused('malformed')
  derived.set(slot(persona, session, key), materialHash)
}
export function derivedSafetyWords(persona: string, session: string, key: string): string | undefined {
  return derived.get(slot(persona, session, key))
}
export function rememberRecordedReply(persona: string, session: string, invitationId: string): void {
  if (hex(persona) && hex(session) && hex(invitationId)) replied.add(slot(persona, session, invitationId))
}
export const replyRecorded = (persona: string, session: string, invitationId: string): boolean => replied.has(slot(persona, session, invitationId))
/** Forget every derivation (account change, lock, sign-out). */
export function forgetDerivedSafetyWords(): void { derived.clear(); replied.clear() }

/** Newly derived material replaces any confirmation bound to other material
 * on the record itself. Rejections stand. */
export function dropStaleSafetyWords(room: MlsRoomRecord, key: string, current: string): void {
  const stored = room.safetyWords?.[key]
  if (stored === undefined || stored === 'rejected' || stored === `confirmed:${current}`) return
  const { [key]: _stale, ...rest } = room.safetyWords!
  room.safetyWords = rest
}

export const safetyWordsRequired = (room: MlsRoomRecord): boolean =>
  room.profile === 'InvitationAdmins2' && (admin2ProductSelected() || room.safetyWords !== undefined)

/** The invitee side: a pending join that has not adopted a Welcome. */
export const awaitingWelcome = (room: MlsRoomRecord): boolean => !!room.join && room.binding.installation === null

/** The key a decision is recorded under. The invitee's pending join has one
 * invitation (its context commitment); the inviter names an issued one. */
export function safetyWordsKey(room: MlsRoomRecord, invitationId?: string): string {
  if (room.profile !== 'InvitationAdmins2' || !room.invitation) throw new MlsRoomRefused('wrong-profile')
  if (awaitingWelcome(room)) {
    if (!hex(room.invitation.context)) throw new MlsRoomRefused('invitation-absent')
    return room.invitation.context
  }
  if (!hex(invitationId) || !room.invitation.issued?.includes(invitationId)) throw new MlsRoomRefused('invitation-absent')
  return invitationId
}

/** `current` is the material hash derived on this page, if any. A
 * confirmation bound to different material reads as `pending`. */
export function safetyWordsState(room: MlsRoomRecord, key: string, current?: string): SafetyWordsState {
  const stored = room.safetyWords?.[key]
  if (stored === undefined) return 'pending'
  if (stored === 'rejected') return 'rejected'
  return current === undefined || stored === `confirmed:${current}` ? 'confirmed' : 'pending'
}

/** Throws unless the words for `key` were confirmed for the current
 * material (when the gate applies). */
export function requireSafetyWords(room: MlsRoomRecord, key: string, current?: string): void {
  if (!safetyWordsRequired(room)) return
  const state = safetyWordsState(room, key, current)
  if (state === 'rejected') throw new MlsRoomRefused('safety-words-rejected')
  if (state !== 'confirmed') throw new MlsRoomRefused('safety-words-unconfirmed')
}

/** Records the person's decision on the room record (inside a witnessed
 * edit). Needs the words derived on this page (`current`). Repeating the
 * same decision for the same material is idempotent. A confirmation bound
 * to material that has since changed may be replaced; any other change of
 * decision is refused. */
export function recordSafetyWords(room: MlsRoomRecord, key: string, decision: SafetyWordsDecision, current: string | undefined): void {
  if (decision !== 'confirmed' && decision !== 'rejected') throw new MlsRoomRefused('malformed')
  if (!hex(current)) throw new MlsRoomRefused('safety-words-not-ready')
  const next: StoredSafetyWords = decision === 'rejected' ? 'rejected' : `confirmed:${current}`
  const stored = room.safetyWords?.[key]
  if (stored === next) return
  if (stored !== undefined && safetyWordsState(room, key, current) !== 'pending') throw new MlsRoomRefused('safety-words-decided')
  const words = room.safetyWords ?? {}
  if (stored === undefined && Object.keys(words).length >= 64) throw new MlsRoomRefused('too-many-invitations')
  room.safetyWords = { ...words, [key]: next }
}
