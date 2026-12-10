import { describe, expect, it } from 'vitest'
import { generateSecretKey } from 'nostr-tools/pure'
import { localIdentity } from '../../src/identity.js'
import { openSealed } from '../../src/seal.js'
import { createMessageIntroduction, openMessageIntroduction } from './message-introductions.js'

const now = 1_800_000_000
const account = () => {
  const key = generateSecretKey()
  return { ...localIdentity(key), decrypt: async (sender: string, ciphertext: string) => openSealed(ciphertext, sender, key) }
}
describe('private message introductions', () => {
  it('binds signed consent to one recipient and sender without exposing the account keys', async () => {
    const sponsor = account(), sender = account(), recipient = account(), other = account()
    const envelope = await createMessageIntroduction(sponsor, recipient.pubkey, sender.pubkey, now)
    for (const person of [sponsor, sender, recipient]) expect(envelope).not.toContain(person.pubkey)
    expect(await openMessageIntroduction(recipient, envelope, () => now)).toEqual({
      sponsor: sponsor.pubkey, sender: sender.pubkey, expiresAt: now + 86400,
    })
    await expect(openMessageIntroduction(other, envelope, () => now)).rejects.toThrow(/intended for your account/)
    await expect(openMessageIntroduction(recipient, envelope, () => now + 86400)).rejects.toThrow(/unexpired/)
    await expect(openMessageIntroduction(recipient, envelope.slice(0, -8), () => now)).rejects.toThrow(/unexpired/)
  })

  it('rejects a sponsor vouching for their own first message', async () => {
    const sponsor = account(), recipient = account()
    await expect(createMessageIntroduction(sponsor, recipient.pubkey, sponsor.pubkey, now)).rejects.toThrow(/different accounts/)
  })
})
