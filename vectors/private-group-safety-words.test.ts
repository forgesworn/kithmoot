import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { deriveDirectionalPair } from 'spoken-token'
import { checkSpokenPhrase, safetyWords, safetyWordsCommitment, safetyWordsMaterial, SAFETY_WORDS_COMMIT_DOMAIN, SAFETY_WORDS_COUNT,
  SAFETY_WORDS_MATERIAL_DOMAIN, SAFETY_WORDS_NAMESPACE, SAFETY_WORD_ROLES, type SafetyWordRole } from '../app/src/mls-safety-words.js'

const file = JSON.parse(readFileSync(new URL('./private-group-safety-words.json', import.meta.url), 'utf8'))

describe('private group safety words vectors', () => {
  it('names the profile the implementation uses', () => {
    expect([file.commitDomain, file.materialDomain, file.namespace, file.roles, file.wordCount])
      .toEqual([SAFETY_WORDS_COMMIT_DOMAIN, SAFETY_WORDS_MATERIAL_DOMAIN, SAFETY_WORDS_NAMESPACE, [...SAFETY_WORD_ROLES], SAFETY_WORDS_COUNT])
  })
  for (const suite of file.suites) it(suite.id, () => {
    const t = suite.kithmoot.transcript
    expect(safetyWordsCommitment(t.inviteePersona, t.nonce)).toBe(t.commitment)
    expect(suite.kithmoot.materialFields).toEqual([file.materialDomain, t.inviterPersona, t.inviteePersona, t.joinCodeHash, t.invitationHash, t.commitment, t.nonce])
    expect(safetyWordsMaterial(t)).toBe(suite.secret)
    for (const c of suite.cases) {
      expect(safetyWords(t)).toEqual(c.expected)
      expect(deriveDirectionalPair(suite.secret, c.context, c.roles, c.counter, c.encoding)).toEqual(c.expected)
      for (const check of c.checks) {
        // spoken-token semantics at the check's counter, as the Kotlin port verifies them.
        const atCounter = deriveDirectionalPair(suite.secret, c.context, c.roles, check.counter, c.encoding)[c.speaker]
        expect(atCounter === check.input, `${c.id} ${check.input} @${check.counter}`).toBe(check.status === 'valid')
        // The app only ever accepts counter 0: the same check there, and the
        // phrase derived at any later counter is refused.
        if (check.counter === 0) expect(checkSpokenPhrase(t, c.speaker as SafetyWordRole, check.input)).toBe(check.status === 'valid')
        else expect(checkSpokenPhrase(t, c.speaker as SafetyWordRole, atCounter)).toBe(false)
      }
    }
  })
})
