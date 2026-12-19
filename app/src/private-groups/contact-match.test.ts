import { describe, expect, it } from 'vitest'
import { matchContact } from './contact-match.js'

const sam = 'a'.repeat(64), other = 'b'.repeat(64)
describe('matching an inviter with saved contacts', () => {
  it('trusts an exact key and uses the saved name', () => {
    expect(matchContact([{ p: sam, name: 'Sam Reed' }], sam.toUpperCase(), 'sam')).toEqual({ kind: 'exact', name: 'Sam Reed' })
  })
  it('warns when a different key wears a contact\'s name', () => {
    expect(matchContact([{ p: sam, name: 'Sam' }], other, 'SAM!')).toEqual({ kind: 'lookalike', name: 'Sam' })
  })
  it('knows nobody it has not saved', () => {
    expect(matchContact([{ p: sam, name: 'Sam' }], other, 'Rin')).toEqual({ kind: 'none' })
    expect(matchContact([], other, '')).toEqual({ kind: 'none' })
  })
})
