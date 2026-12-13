import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import type { Event } from 'nostr-tools/pure'
import { verifyPersonCredential } from './binding.js'
import { verifyCredentialTombstone } from './credential-tombstone.js'

const suite = JSON.parse(readFileSync(new URL('../../vectors/vmls/credential-tombstone.json', import.meta.url), 'utf8')) as {
  now: number; credential: Event; expected: { identity: string; credentialId: string }
  cases: { name: string; event: Event; ok: boolean }[]
}
const person = verifyPersonCredential(suite.credential, suite.now, suite.expected.identity)
it('checks the exact known binding', () => {
  expect(person.id).toBe(suite.expected.credentialId)
  expect(suite.cases).toHaveLength(13)
})
it.each(suite.cases)('$name', ({ event, ok }) => {
  expect(verifyCredentialTombstone(event, person, suite.now)).toBe(ok)
  expect(verifyCredentialTombstone(event, { ...person, identity: '0'.repeat(64) }, suite.now)).toBe(false)
  expect(verifyCredentialTombstone(event, { ...person, id: '0'.repeat(64) }, suite.now)).toBe(false)
  const revoked = ok ? new Set([person.id]) : new Set<string>()
  const admit = () => verifyPersonCredential(suite.credential, suite.now, person.identity, revoked)
  if (ok) expect(admit).toThrow()
  else expect(admit()).toEqual(person)
})
