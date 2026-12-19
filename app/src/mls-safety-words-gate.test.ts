import { afterEach, describe, expect, it, vi } from 'vitest'
import { readMlsRoom, saveMlsRoom, type MlsRoomRecord } from './mls-room-store.js'
import type { PersonaTransaction } from './mls-persona-coordinator.js'
import { awaitingWelcome, derivedSafetyWords, dropStaleSafetyWords, forgetDerivedSafetyWords, rememberRecordedReply, replyRecorded, recordSafetyWords, rememberDerivedSafetyWords, requireSafetyWords,
  safetyWordsKey, safetyWordsRequired, safetyWordsState } from './mls-safety-words-gate.js'

const id = (n: number) => n.toString(16).padStart(64, '0')
const INVITATION = id(20), OTHER = id(21), CONTEXT = id(30), MATERIAL = id(50), NEWER = id(51)
const invitation = { groupId: id(8), groupInstallation: id(9), hostInstallation: id(10), localAnchor: id(11), adminSetCommitment: id(12) }
// The inviter's group: an Active Admin2 room that issued one invitation.
const inviter = (): MlsRoomRecord => ({ version: 1, profile: 'InvitationAdmins2', session: id(1), name: 'Allotment', generation: '3', history: [],
  invitation: { ...invitation, issued: [INVITATION] },
  binding: { device: id(2), credentialId: id(3), rendezvousKey: id(4), homeBox: id(5), installation: id(6) } })
// The invitee's pending join: signed reply sent, no Welcome adopted yet.
const invitee = (): MlsRoomRecord => ({ version: 1, profile: 'InvitationAdmins2', session: id(40), name: 'Allotment', generation: '1', history: [],
  invitation: { ...invitation, context: CONTEXT },
  binding: { device: id(41), credentialId: id(42), rendezvousKey: id(43), homeBox: id(5), installation: null },
  join: { operation: CONTEXT, adderRz: id(4), introductionBox: id(5), counter: '0', expiresAt: 2_000_000_000 } })
async function reopen(r: MlsRoomRecord) {
  let stored: Uint8Array | undefined
  const tx = { putVault: async (_: string, bytes: Uint8Array) => { stored = bytes.slice() }, readVault: async () => stored } as unknown as PersonaTransaction
  await saveMlsRoom(tx, r)
  return readMlsRoom(tx, r.session)
}
const product = () => { vi.stubEnv('DEV', false); vi.stubEnv('VITE_MLS_INVITATION_PROFILE', 'admin2') }
afterEach(() => { vi.unstubAllEnvs(); forgetDerivedSafetyWords() })

// The checks room operations make, with the material this page derived:
// registration and Add (key: invitation id), Welcome adoption (key: context).
const registrationOrAdd = (room: MlsRoomRecord, current?: string) => () => requireSafetyWords(room, INVITATION, current)
const welcome = (room: MlsRoomRecord, current?: string) => () => { if (awaitingWelcome(room)) requireSafetyWords(room, room.invitation?.context ?? '', current) }

describe('safety words gate (E4: after reply, before adding)', () => {
  it('a decision before the words are derived is not ready and leaves everything held', () => {
    product()
    const a = inviter(), b = invitee()
    expect(() => recordSafetyWords(a, INVITATION, 'confirmed', undefined)).toThrow('safety-words-not-ready')
    expect(() => recordSafetyWords(b, CONTEXT, 'rejected', undefined)).toThrow('safety-words-not-ready')
    expect(a.safetyWords).toBeUndefined(); expect(b.safetyWords).toBeUndefined()
    expect(registrationOrAdd(a)).toThrow('safety-words-unconfirmed')
    expect(welcome(b)).toThrow('safety-words-unconfirmed')
  })

  it('product build: the inviter cannot register or Add until the derived words are confirmed', async () => {
    product()
    const room = inviter()
    expect(safetyWordsRequired(room)).toBe(true)
    expect(registrationOrAdd(room, MATERIAL)).toThrow('safety-words-unconfirmed')
    recordSafetyWords(room, safetyWordsKey(room, INVITATION), 'confirmed', MATERIAL)
    const saved = await reopen(room)
    expect(saved.safetyWords).toEqual({ [INVITATION]: 'confirmed:' + MATERIAL })
    expect(registrationOrAdd(saved, MATERIAL)).not.toThrow()
    expect(() => requireSafetyWords(saved, OTHER, MATERIAL)).toThrow('safety-words-unconfirmed')
  })

  it('product build: the invitee adopts no Welcome until confirmed; the confirmation survives a restart', async () => {
    product()
    const room = invitee()
    expect(welcome(room, MATERIAL)).toThrow('safety-words-unconfirmed')
    recordSafetyWords(room, safetyWordsKey(room), 'confirmed', MATERIAL)
    // After a restart nothing is derived in memory; the recorded confirmation stands.
    expect(welcome(await reopen(room))).not.toThrow()
  })

  it('a confirmation bound to stale material does not release the gate', async () => {
    product()
    const a = inviter(), b = invitee()
    recordSafetyWords(a, INVITATION, 'confirmed', MATERIAL)
    recordSafetyWords(b, CONTEXT, 'confirmed', MATERIAL)
    // Different material derived since (another reply, another transcript).
    expect(registrationOrAdd(a, NEWER)).toThrow('safety-words-unconfirmed')
    expect(welcome(b, NEWER)).toThrow('safety-words-unconfirmed')
    expect(safetyWordsState(a, INVITATION, NEWER)).toBe('pending')
    // The person may decide again for the current material.
    recordSafetyWords(a, INVITATION, 'confirmed', NEWER)
    expect(registrationOrAdd(await reopen(a), NEWER)).not.toThrow()
    recordSafetyWords(b, CONTEXT, 'rejected', NEWER)
    expect(welcome(b, NEWER)).toThrow('safety-words-rejected')
  })

  it('deriving other material drops a stale confirmation from the record; rejections stand', async () => {
    product()
    const a = inviter(), b = invitee()
    recordSafetyWords(a, INVITATION, 'confirmed', MATERIAL)
    recordSafetyWords(b, CONTEXT, 'rejected', MATERIAL)
    dropStaleSafetyWords(a, INVITATION, MATERIAL)
    expect(a.safetyWords).toEqual({ [INVITATION]: 'confirmed:' + MATERIAL })
    dropStaleSafetyWords(a, INVITATION, NEWER); dropStaleSafetyWords(b, CONTEXT, NEWER)
    const saved = await reopen(a)
    expect(saved.safetyWords).toEqual({})
    // Without the derived material in memory (after a restart) it stays held.
    expect(registrationOrAdd(saved)).toThrow('safety-words-unconfirmed')
    expect(welcome(b)).toThrow('safety-words-rejected')
  })

  it('rejection abandons the invitation on either side, permanently', async () => {
    product()
    const a = inviter(), b = invitee()
    recordSafetyWords(a, safetyWordsKey(a, INVITATION), 'rejected', MATERIAL)
    recordSafetyWords(b, safetyWordsKey(b), 'rejected', MATERIAL)
    const [savedA, savedB] = [await reopen(a), await reopen(b)]
    expect(registrationOrAdd(savedA, MATERIAL)).toThrow('safety-words-rejected')
    expect(registrationOrAdd(savedA)).toThrow('safety-words-rejected')
    expect(welcome(savedB, NEWER)).toThrow('safety-words-rejected')
    expect(() => recordSafetyWords(savedA, INVITATION, 'confirmed', MATERIAL)).toThrow('safety-words-decided')
    expect(() => recordSafetyWords(savedB, CONTEXT, 'confirmed', NEWER)).toThrow('safety-words-decided')
    expect(() => recordSafetyWords(savedA, INVITATION, 'rejected', MATERIAL)).not.toThrow()
  })

  it('a current confirmation cannot be turned into a rejection after the fact', () => {
    product()
    const room = inviter()
    recordSafetyWords(room, INVITATION, 'confirmed', MATERIAL)
    expect(() => recordSafetyWords(room, INVITATION, 'rejected', MATERIAL)).toThrow('safety-words-decided')
  })

  it('remembers derived material per persona, session and invitation, in memory only', () => {
    rememberDerivedSafetyWords(id(1), id(2), INVITATION, MATERIAL)
    expect(derivedSafetyWords(id(1), id(2), INVITATION)).toBe(MATERIAL)
    expect(derivedSafetyWords(id(9), id(2), INVITATION)).toBeUndefined()
    expect(derivedSafetyWords(id(1), id(3), INVITATION)).toBeUndefined()
    expect(() => rememberDerivedSafetyWords(id(1), id(2), INVITATION, 'short')).toThrow('malformed')
    rememberRecordedReply(id(1), id(2), INVITATION)
    expect(replyRecorded(id(1), id(2), INVITATION)).toBe(true)
    expect(replyRecorded(id(1), id(2), OTHER)).toBe(false)
    forgetDerivedSafetyWords()
    expect(derivedSafetyWords(id(1), id(2), INVITATION)).toBeUndefined()
    expect(replyRecorded(id(1), id(2), INVITATION)).toBe(false)
  })

  it('the inviter can only decide for an invitation it issued; the invitee needs no id', () => {
    const a = inviter(), b = invitee()
    expect(() => safetyWordsKey(a, OTHER)).toThrow('invitation-absent')
    expect(() => safetyWordsKey(a)).toThrow('invitation-absent')
    expect(safetyWordsKey(a, INVITATION)).toBe(INVITATION)
    expect(safetyWordsKey(b)).toBe(CONTEXT)
    expect(safetyWordsKey(b, OTHER)).toBe(CONTEXT)
    expect(() => safetyWordsKey({ ...a, profile: 'Invitation1' })).toThrow('wrong-profile')
  })

  it('an adopted group is no longer gated by the invitee check', () => {
    product()
    const joined = { ...invitee(), binding: { ...invitee().binding, installation: id(6) } }
    expect(awaitingWelcome(joined)).toBe(false)
    expect(welcome(joined)).not.toThrow()
  })

  it('development builds gate a room once a decision is recorded, and never gate other profiles', () => {
    vi.stubEnv('DEV', true); vi.stubEnv('VITE_MLS_INVITATION_PROFILE', 'disabled')
    const room = inviter()
    expect(safetyWordsRequired(room)).toBe(false)
    expect(registrationOrAdd(room)).not.toThrow()
    recordSafetyWords(room, INVITATION, 'rejected', MATERIAL)
    expect(safetyWordsRequired(room)).toBe(true)
    expect(registrationOrAdd(room)).toThrow('safety-words-rejected')
    product()
    expect(safetyWordsRequired({ ...inviter(), profile: 'Invitation1' })).toBe(false)
  })

  it('the room record refuses malformed decisions', async () => {
    await expect(reopen({ ...inviter(), safetyWords: { [INVITATION]: 'confirmed' as never } })).rejects.toThrow()
    await expect(reopen({ ...inviter(), safetyWords: { [INVITATION]: 'confirmed:short' as never } })).rejects.toThrow()
    await expect(reopen({ ...inviter(), safetyWords: { short: 'rejected' } })).rejects.toThrow()
    const legacy = { ...inviter(), profile: 'Invitation1' as const, invitation }
    await expect(reopen({ ...legacy, safetyWords: { [INVITATION]: 'rejected' } })).rejects.toThrow()
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, n) => [id(100 + n), 'rejected' as const]))
    await expect(reopen({ ...inviter(), safetyWords: many })).rejects.toThrow()
    expect((await reopen({ ...inviter(), safetyWords: { [INVITATION]: `confirmed:${MATERIAL}` } })).safetyWords).toEqual({ [INVITATION]: `confirmed:${MATERIAL}` })
  })
})
