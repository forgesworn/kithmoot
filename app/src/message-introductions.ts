import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import type { ParticipantIdentity } from '../../src/identity.js'
import { sealTo } from '../../src/seal.js'
import { verifyEventUncached } from '../../src/verify.js'
import { introductionAccountKey } from './node-introductions.js'

const PREFIX = 'kithmoot-message-intro1:'
const KIND = 20479
const TTL = 86400
const KEY = /^[0-9a-f]{64}$/
export const MAX_MESSAGE_INTRODUCTION = 4096

export interface MessageIntroduction { sponsor: string; sender: string; expiresAt: number }
export interface MessageIntroductionRecipient {
  pubkey: string
  decrypt(sender: string, ciphertext: string): Promise<string>
}

function read(event: Event, recipient: string, now: number): MessageIntroduction {
  if (event?.kind !== KIND || !Array.isArray(event.tags) || event.tags.length || typeof event.content !== 'string'
    || event.content.length > 240 || !Number.isSafeInteger(event.created_at) || event.created_at < 0
    || event.created_at > now + 60 || now >= event.created_at + TTL || !verifyEventUncached(event)) throw Error('Invalid introduction.')
  const data: unknown = JSON.parse(event.content)
  if (!Array.isArray(data) || data.length !== 3) throw Error('Invalid introduction.')
  const [scope, to, sender] = data
  if (scope !== 'kithmoot-message-intro-v1' || to !== recipient || typeof sender !== 'string' || !KEY.test(sender)
    || sender === recipient || sender === event.pubkey || event.pubkey === recipient) throw Error('Invalid introduction.')
  return { sponsor: event.pubkey, sender, expiresAt: event.created_at + TTL }
}

export async function createMessageIntroduction(sponsor: ParticipantIdentity, recipientInput: string, senderInput: string, now: number): Promise<string> {
  const recipient = introductionAccountKey(recipientInput), sender = introductionAccountKey(senderInput)
  if (sponsor.pubkey === recipient || sponsor.pubkey === sender || recipient === sender) throw Error('Choose three different accounts for the sponsor, sender and recipient.')
  const content = JSON.stringify(['kithmoot-message-intro-v1', recipient, sender])
  const event = await sponsor.signEvent({ kind: KIND, tags: [], content, created_at: now })
  if (event?.pubkey !== sponsor.pubkey || event.content !== content || event.created_at !== now || !read(event, recipient, now)) {
    throw Error('The signer returned an invalid introduction.')
  }
  const { kind, tags, pubkey, created_at, id, sig } = event
  const key = generateSecretKey()
  try { return PREFIX + getPublicKey(key) + ':' + sealTo(JSON.stringify({ kind, tags, content, pubkey, created_at, id, sig }), key, recipient) }
  finally { key.fill(0) }
}

export async function openMessageIntroduction(recipient: MessageIntroductionRecipient, input: string, now: () => number): Promise<MessageIntroduction> {
  const text = input.trim()
  if (text.length <= MAX_MESSAGE_INTRODUCTION && text.startsWith(PREFIX)) {
    const [key, ciphertext, extra] = text.slice(PREFIX.length).split(':')
    if (KEY.test(key ?? '') && ciphertext && extra === undefined) {
      try {
        const clear = await recipient.decrypt(key!, ciphertext)
        if (clear.length <= MAX_MESSAGE_INTRODUCTION) return read(JSON.parse(clear) as Event, recipient.pubkey, now())
      } catch { /* A malformed envelope, wrong recipient or declined signer action. */ }
    }
  }
  throw Error('Open an unexpired message introduction intended for your account and allow your signer to decrypt it.')
}
