import { expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { fourMemberPolicy, maySendNamedInvite } from './named-room.js'
import { evaluateAccess } from '../../src/access.js'

const [self, a, b, c, other] = Array.from({ length: 5 }, () => getPublicKey(generateSecretKey()))
const peers = [a, b, c].map(k => npubEncode(k))
const form = (...lines: string[]) => fourMemberPolicy(self, lines.join('\n'), () => false)

it('admits exactly four different accounts including the creator', () => {
  const policy = form(...peers)
  expect(policy.members).toEqual([self, a, b, c].sort())
  for (const key of [self, a, b, c, other]) {
    expect(evaluateAccess(policy, key, undefined, 1, '1'.repeat(64)).admitted).toBe(key !== other)
  }
})

it('refuses an incomplete, duplicate, invalid or blocked list without echoing the input', () => {
  for (const lines of [[], peers.slice(1), [...peers, npubEncode(other)], [peers[0], ...peers.slice(0, 2)],
    ...[npubEncode(self), 'nsec1never-private', a, npubEncode('ff'.repeat(32)), peers[0].slice(0, -1) + 'b'].map(v => [v, ...peers.slice(1)])]) {
    expect(() => form(...lines)).toThrow()
  }
  expect(() => fourMemberPolicy(self, peers.join('\r\n'), k => k === c)).toThrow(/blocked/)
  expect(() => form('nsec1never-private', ...peers.slice(1))).toThrow(/^Check line 1\. Use a valid public npub only\.$/)
})

it('only offers sealed invitations from the owner to the person in their private chat', () => {
  const policy = form(...peers)
  expect(maySendNamedInvite(policy, self, b, true, b)).toBe(true)
  expect(maySendNamedInvite(policy, self, other, true, other)).toBe(false)
  expect(maySendNamedInvite(policy, self, b, true, a)).toBe(false)
  expect(maySendNamedInvite(policy, self, b, true)).toBe(false)
  expect(maySendNamedInvite(policy, self, b, false, b)).toBe(false)
  expect(maySendNamedInvite(policy, other, b, true, b)).toBe(false)
  expect(maySendNamedInvite(policy, self, self, true, self)).toBe(false)
})
