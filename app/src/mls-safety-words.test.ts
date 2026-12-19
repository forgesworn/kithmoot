import { describe, expect, it } from 'vitest'
import { deriveDirectionalPair } from 'spoken-token'
import { checkSpokenPhrase, createSafetyWordsCommitment, safetyWords, safetyWordsCommitment, safetyWordsHash, safetyWordsMaterial,
  SafetyWordsMismatch, SAFETY_WORDS_NAMESPACE, type SafetyWordsTranscript } from './mls-safety-words.js'

const inviter = '11'.repeat(32), invitee = '22'.repeat(32)
function transcript(seed = 1): SafetyWordsTranscript {
  const { nonce, commitment } = createSafetyWordsCommitment(invitee, bytes => bytes.fill(seed))
  return { inviterPersona: inviter, inviteePersona: invitee, joinCodeHash: safetyWordsHash(new TextEncoder().encode('join code ' + seed)),
    invitationHash: safetyWordsHash(new TextEncoder().encode('invitation ' + seed)), commitment, nonce }
}

describe('private group safety words', () => {
  it('follows Signet Contacts v1 word derivation with the installed spoken-token', () => {
    // Public example from spoken-token conformance/signet-invite.json.
    const pair = deriveDirectionalPair('ca05fefcd846794b9fff9f9255cd4c7af47f3bb11c037fd9dfb74161baa449be', 'signet-contacts:exchange:v1',
      ['11'.repeat(32), '22'.repeat(32)], 0, { format: 'words', count: 3 })
    expect(pair).toEqual({ ['11'.repeat(32)]: 'dash situate street', ['22'.repeat(32)]: 'ember raven planet' })
  })
  it('each side says its own phrase; the listener accepts only the speaker’s phrase at counter 0', () => {
    const t = transcript(), words = safetyWords(t)
    expect(words.inviter).not.toBe(words.invitee)
    expect(words.inviter.split(' ')).toHaveLength(3)
    expect(checkSpokenPhrase(t, 'inviter', words.inviter)).toBe(true)
    expect(checkSpokenPhrase(t, 'inviter', `  ${words.inviter.toUpperCase().replace(/ /g, '   ')} `)).toBe(true)
    expect(checkSpokenPhrase(t, 'inviter', words.invitee)).toBe(false)
    expect(checkSpokenPhrase(t, 'invitee', words.inviter)).toBe(false)
    expect(checkSpokenPhrase(t, 'inviter', words.inviter.split(' ').reverse().join(' '))).toBe(false)
    const next = deriveDirectionalPair(safetyWordsMaterial(t), SAFETY_WORDS_NAMESPACE, ['inviter', 'invitee'], 1, { format: 'words', count: 3 })
    expect(checkSpokenPhrase(t, 'inviter', next.inviter!)).toBe(false)
    expect(checkSpokenPhrase(t, 'inviter', '')).toBe(false)
    expect(checkSpokenPhrase(t, 'someone' as never, words.inviter)).toBe(false)
  })
  it('refuses a reveal that does not open the join code’s commitment', () => {
    const t = transcript()
    expect(() => safetyWords({ ...t, nonce: '00'.repeat(32) })).toThrow(SafetyWordsMismatch)
    // The commitment is bound to the invitee persona.
    expect(() => safetyWords({ ...t, inviteePersona: '33'.repeat(32) })).toThrow(SafetyWordsMismatch)
    expect(safetyWordsCommitment(invitee, t.nonce)).toBe(t.commitment)
  })
  it('every transcript field changes the words, so no leg can be swapped unnoticed', () => {
    const t = transcript(), base = safetyWords(t)
    const variants: Partial<SafetyWordsTranscript>[] = [
      { inviterPersona: '44'.repeat(32) }, { joinCodeHash: '55'.repeat(32) }, { invitationHash: '66'.repeat(32) },
    ]
    for (const change of variants) expect(safetyWords({ ...t, ...change })).not.toEqual(base)
    const other = createSafetyWordsCommitment(invitee, bytes => bytes.fill(9))
    expect(safetyWords({ ...t, ...other })).not.toEqual(base)
  })
  it('supports inviting your own second device (equal personas)', () => {
    const { nonce, commitment } = createSafetyWordsCommitment(inviter, bytes => bytes.fill(3))
    const t = { ...transcript(), inviteePersona: inviter, nonce, commitment }
    const words = safetyWords(t)
    expect(words.inviter).not.toBe(words.invitee)
  })
  it('rejects malformed transcripts and wipes the nonce source', () => {
    expect(() => safetyWordsMaterial({ ...transcript(), joinCodeHash: 'XY' })).toThrow('Invalid')
    let seen: Uint8Array | undefined
    createSafetyWordsCommitment(invitee, bytes => { seen = bytes; return bytes.fill(7) })
    expect([...seen!].every(byte => byte === 0)).toBe(true)
  })
})
