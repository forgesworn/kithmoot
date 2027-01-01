import { describe, it, expect, vi } from 'vitest'
import { fitsInlineChat, fitsInlineDraft, MAX_INLINE_CHAT_BYTES } from './inline-chat.js'
import { chatEventDeadline } from './chat-expiry.js'
import { finalizeEvent, generateSecretKey, getPublicKey, verifiedSymbol, type Event } from 'nostr-tools/pure'
import { nip44 } from 'nostr-tools'
import { deriveRoom } from './room.js'
import { createDeviceCredential } from './credential.js'
import { localIdentity } from './identity.js'
import {
  encodeChatEvent,
  decodeChatEvent,
  ChatLog,
  CredentialExpiredError,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_MESSAGES_PER_MINUTE,
  MAX_CHAT_TEXT_LENGTH,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_PAST_EPOCHS,
  CHAT_RETENTION_SECONDS,
  deriveChannel,
  chatEnvelope2Digest,
  chatOuterSecretKey,
  chatStreamsOf,
  ownEnvelope2Events,
} from './chat.js'
import { resolveConversation } from './messages.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils'
import { issueKindredProof } from './access.js'
import type { ChatMessage } from './chat.js'
import type { Filter } from 'nostr-tools/filter'
import type { RelayConfig, RelayTransport } from './relay-pool.js'
import { KINDS } from './kinds.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'

const NOW = 1_800_000_000

describe('chat expiry', () => {
  it('never treats an invalid deadline as permanent', () => {
    expect(chatEventDeadline({ tags: [['d', 'chat']] })).toBeUndefined()
    for (const value of ['', ' 300', '-3', '1.5', 'Infinity', '2e10', '9007199254740992']) {
      expect(chatEventDeadline({ tags: [['expiration', value]] })).toBe(0)
    }
    expect(chatEventDeadline({ tags: [['expiration', '5'], ['expiration', '9']] })).toBe(0)
  })

  it('removes messages on their own deadline, refreshes the view and leaves permanent neighbours', async () => {
    const f = await fixture()
    const relay = new SimRelay()
    vi.useFakeTimers({ now: NOW * 1000 })
    const log = new ChatLog({ ...f, transport: new SimTransport(relay) })
    try {
      const visible: number[] = []
      log.onChange(messages => visible.push(messages.length))
      for (const ttl of [10, 2, 0]) {
        relay.publish(encodeChatEvent({ ...f.msg, id: 'message-' + ttl }, { ...f, ...(ttl ? { expiresAt: NOW + ttl } : {}) }))
      }
      expect(log.messages()).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(2000)
      expect(visible.at(-1)).toBe(2)
      expect(log.messages().map(m => m.id)).not.toContain('message-2')
      // Simulate a suspended app reading before the next timer has run.
      vi.setSystemTime((NOW + 11) * 1000)
      expect(log.messages().map(m => m.id)).toEqual(['message-0'])
      await Promise.resolve()
      expect(visible.at(-1)).toBe(1)
      vi.setSystemTime(NOW * 1000)
      expect(log.messages()).toHaveLength(1)
    } finally {
      log.close()
      vi.useRealTimers()
    }
  })

  it('does not archive an acknowledgement that arrives at the deadline without a relay echo', async () => {
    const f = await fixture()
    const transport = new SimTransport(new SimRelay())
    const keep = vi.fn(), onAccepted = vi.fn()
    let now = NOW
    const publish = vi.spyOn(transport, 'publish').mockImplementation(async () => { now++ })
    const log = new ChatLog({ ...f, transport, now: () => now, expiresAt: NOW + 1,
      archive: { keep, read: async () => [] }, onAccepted })
    try {
      await log.prepare('In flight').publish()
      expect(publish).toHaveBeenCalledOnce()
      expect(log.messages()).toEqual([])
      expect(keep).not.toHaveBeenCalled()
      expect(onAccepted).not.toHaveBeenCalled()
    } finally { log.close() }
  })

  it('refuses expired relay history, late retries and archive imports before acceptance', async () => {
    const f = await fixture()
    const relay = new SimRelay()
    const keep = vi.fn(), onAccepted = vi.fn()
    let now = NOW
    const log = new ChatLog({ ...f, transport: new SimTransport(relay), now: () => now, expiresAt: NOW + 1,
      archive: { keep, read: async () => [] }, onAccepted })
    try {
      const prepared = log.prepare('Expired before Send')
      now++
      await expect(prepared.publish()).rejects.toThrow('expired')
      relay.publish(prepared.event)
      expect(log.messages()).toEqual([])
      expect(log.acceptsRetainedEvent(prepared.event)).toBe(false)
      expect(keep).not.toHaveBeenCalled()
      expect(onAccepted).not.toHaveBeenCalled()
    } finally { log.close() }
  })
})

async function fixture() {
  const secret = new Uint8Array(32).fill(7)
  const { roomId, roomKey } = deriveRoom(secret)
  const deviceSk = generateSecretKey()
  const device = getPublicKey(deviceSk)
  const participantSk = generateSecretKey()
  const participant = getPublicKey(participantSk)
  const credential = await createDeviceCredential({
    identity: localIdentity(participantSk),
    devicePubkey: device,
    roomId,
    expiresAt: NOW + 3600,
  })
  const msg: ChatMessage = {
    id: 'msg-1',
    participant,
    device,
    credential,
    text: 'hello room',
    sentAt: NOW,
  }
  return { roomId, roomKey, deviceSk, identity: localIdentity(participantSk), credential, msg }
}

/** A credential for `deviceSk`, minted by a freshly generated participant. */
async function credentialFor(deviceSk: Uint8Array, roomId: string) {
  const participantSk = generateSecretKey()
  return createDeviceCredential({
    identity: localIdentity(participantSk),
    devicePubkey: getPublicKey(deviceSk),
    roomId,
    expiresAt: NOW + 3600,
  })
}

describe('encodeChatEvent / decodeChatEvent', () => {
  it('round-trips a message through encryption', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    // Against the wire shape, not the fixture object: the ciphertext is
    // JSON, so the verifiedSymbol finalizeEvent stamps on a freshly minted
    // credential never crosses it.
    expect(decoded).toEqual(JSON.parse(JSON.stringify(msg)))
  })

  it('leaves the message text unreadable on the wire', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    const wire = JSON.stringify(event)
    expect(wire).not.toContain(msg.text)
    expect(wire).not.toContain(msg.participant)
  })

  it('tags the event with the room id so it is subscribable', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    expect(event.tags).toContainEqual(['d', roomId])
  })

  it('is a durable kind, not an ephemeral one', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    expect(event.kind).toBeGreaterThanOrEqual(1000)
    expect(event.kind).toBeLessThan(10000)
  })

  it('returns null when the room key is wrong', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    const wrongKey = new Uint8Array(32).fill(1)
    expect(decodeChatEvent(event, { roomId, roomKey: wrongKey, now: NOW })).toBeNull()
  })

  it('returns null when the room id does not match', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    expect(decodeChatEvent(event, { roomId: 'a-different-room', roomKey, now: NOW })).toBeNull()
  })

  it('returns null for malformed ciphertext rather than throwing', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = { ...encodeChatEvent(msg, { roomId, roomKey, deviceSk }), content: 'rubbish' }
    expect(() => decodeChatEvent(event, { roomId, roomKey, now: NOW })).not.toThrow()
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('returns null for a payload that decrypts but is not a chat message', async () => {
    const { roomId, roomKey, deviceSk } = await fixture()
    // Built by hand rather than via encodeChatEvent, which requires a
    // well-formed ChatMessage to construct a valid event in the first
    // place - this proves decodeChatEvent is defensive at runtime, not
    // merely type-safe at compile time.
    const content = nip44.v2.encrypt(JSON.stringify({ id: 'x', text: 'no participant, device, or sentAt' }), roomKey)
    const notAMessage = finalizeEvent({ kind: KINDS.CHAT, created_at: NOW, tags: [['d', roomId]], content }, deviceSk)
    expect(decodeChatEvent(notAMessage, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('re-verifies the signature even when the event arrives pre-marked verified', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const genuine = encodeChatEvent(msg, { roomId, roomKey, deviceSk })

    // The attacker holds the room key, so they can mint ciphertext the room
    // decodes - what they cannot do is sign it. They swap the ciphertext of a
    // genuinely signed event and set nostr-tools' own verification cache on
    // the object, which short-circuits verifyEvent for anything that reads it
    // off the raw inbound event rather than a stripped copy.
    const forgedText = 'I never said this'
    const forged: Event = {
      ...genuine,
      content: nip44.v2.encrypt(JSON.stringify({ ...msg, text: forgedText }), roomKey),
    }
    forged[verifiedSymbol] = true

    expect(decodeChatEvent(forged, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('refuses a message attributing itself to a participant the signer cannot speak for', async () => {
    const { roomId, roomKey } = await fixture()
    // The whole attack: a genuine room member signs with their own device
    // key - so the device check passes - and simply names the victim in the
    // participant field. Nothing binds the two, so the message renders under
    // the victim's pubkey, which on the victim's own screen reads as "you".
    const victim = getPublicKey(generateSecretKey())
    const attackerDeviceSk = generateSecretKey()
    const attackerParticipantSk = generateSecretKey()
    const forged: ChatMessage = {
      id: 'forged',
      participant: victim,
      device: getPublicKey(attackerDeviceSk),
      credential: await createDeviceCredential({
        identity: localIdentity(attackerParticipantSk),
        devicePubkey: getPublicKey(attackerDeviceSk),
        roomId,
        expiresAt: NOW + 3600,
      }),
      text: 'the victim never said this',
      sentAt: NOW,
    }
    const event = encodeChatEvent(forged, { roomId, roomKey, deviceSk: attackerDeviceSk })

    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('still verifies a message whose credential has expired since it was sent', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    // Chat is durable and credentials expire in hours, so a late joiner
    // reading history is always reading messages signed under credentials
    // that are dead by now. Checking against the reader's clock would make
    // all history unverifiable; checking as at sentAt keeps it honest.
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW + 999_999 })).toEqual(
      JSON.parse(JSON.stringify(msg)),
    )
  })

  it('refuses a message dated far into the future', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    // Otherwise the window in which the credential is checked could be
    // pushed forward indefinitely.
    const future = { ...msg, sentAt: NOW + 86_400 }
    const event = encodeChatEvent(future, { roomId, roomKey, deviceSk })
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('refuses a message whose credential names a different device', async () => {
    const { roomId, roomKey, msg } = await fixture()
    // The credential is genuine and the participant is genuine - but it
    // authorises somebody else's device, and this event was signed by ours.
    const otherDeviceSk = generateSecretKey()
    const stolen = { ...msg, device: getPublicKey(otherDeviceSk) }
    const event = encodeChatEvent(stolen, { roomId, roomKey, deviceSk: otherDeviceSk })
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('refuses a credential minted for a different room', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const elsewhere = await createDeviceCredential({
      identity: localIdentity(generateSecretKey()),
      devicePubkey: getPublicKey(deviceSk),
      roomId: 'some-other-room',
      expiresAt: NOW + 3600,
    })
    const event = encodeChatEvent(
      { ...msg, participant: elsewhere.pubkey, credential: elsewhere },
      { roomId, roomKey, deviceSk },
    )
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('returns null when the event claims a device that did not sign it', async () => {
    const { roomId, roomKey, msg } = await fixture()
    const impostorSk = generateSecretKey()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk: impostorSk })
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('enforces the room gate on durable chat, independently of the roster', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const hostSk = generateSecretKey()
    const policy = { tier: 'kith' as const, admitted: [getPublicKey(hostSk)] }
    const unproved = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    expect(decodeChatEvent(unproved, { roomId, roomKey, now: NOW, policy })).toBeNull()

    const proof = issueKindredProof({
      hostSk,
      participant: msg.participant,
      tier: 'kith',
      roomId,
      expiresAt: NOW + 3600,
    })
    const proved = encodeChatEvent({ ...msg, proof }, { roomId, roomKey, deviceSk })
    expect(decodeChatEvent(proved, { roomId, roomKey, now: NOW, policy })).toMatchObject({
      participant: msg.participant,
      text: msg.text,
      proof,
    })
  })

  it('keeps ordinary messages on the old wire format, even at the old limit', async () => {
    const f = await fixture()
    const text = 'x'.repeat(MAX_CHAT_TEXT_LENGTH)
    const message = { ...f.msg, text, longText: 'ignore a stray wire field' }
    const event = encodeChatEvent(message, f)
    const wire = JSON.parse(nip44.v2.decrypt(event.content, f.roomKey))
    expect(wire.text).toBe(text)
    expect(wire).not.toHaveProperty('longText')
    expect(decodeChatEvent(event, { ...f, now: NOW })?.text).toBe(text)
  })

  it.each([undefined, 2] as const)('delivers one encrypted message, with a safe old-client preview (envelope %s)', async envelope => {
    const f = await fixture()
    const start = '  '.padEnd(479, 'x')
    const text = start + '🎉' + '\n'.repeat(100) + 'π'.repeat(15_700) + ' END '
    const opts = { ...f, envelope, channel: 'reviews' }
    const event = encodeChatEvent({ ...f.msg, text, mentions: [f.msg.participant], replaces: '3'.repeat(32) }, opts)
    const channel = deriveChannel(f.roomId, f.roomKey, opts.channel)
    const outer = JSON.parse(nip44.v2.decrypt(event.content, channel.key))
    const wire = envelope ? JSON.parse(outer.body) : outer
    expect(wire.text).toBe('Long message. Update KithMoot to read the full text.\n\n' + start + '…')
    expect(wire.longText).toBe(text)
    expect(JSON.stringify(event)).not.toContain(start)
    expect(new TextEncoder().encode(JSON.stringify(event)).length).toBeLessThan(65_536)
    const read = decodeChatEvent(event, { ...opts, now: NOW })
    expect(read).toMatchObject({ text, mentions: [f.msg.participant], replaces: '3'.repeat(32) })
    expect(read).not.toHaveProperty('longText')
  })

  it('checks the legacy field and the full message independently, including hostile extensions', async () => {
    const f = await fixture()
    const text = 'x'.repeat(MAX_CHAT_TEXT_LENGTH + 1)
    const preview = 'Long message. Update KithMoot to read the full text.\n\n' + text.slice(0, 480) + '…'
    for (const fields of [
      { text }, { longText: null }, { longText: [text] }, { longText: 'short' }, { longText: text, text: 'different' },
      { longText: text + '\ud800' }, { longText: text + '🐈'.repeat(7_500) }, { longText: text, reaction: null },
      { longText: text, retracts: '3'.repeat(32) }, { longText: text, kind: 'directive' },
      { longText: text, kind: 'transcript' }, { longText: text, poll: {} }, { longText: text, board: {} },
      { longText: text, invite: {} }, { longText: text, roomLogo: null }, { longText: text, assignment: {} },
      { longText: text, padding: 'z'.repeat(40_960) },
    ]) {
      const content = nip44.v2.encrypt(JSON.stringify({ ...f.msg, text: preview, ...fields }), f.roomKey)
      const event = finalizeEvent({ kind: KINDS.CHAT, created_at: f.msg.sentAt, tags: [['d', f.roomId]], content }, f.deviceSk)
      expect(decodeChatEvent(event, { ...f, now: NOW })).toBeNull()
    }
  })

  it('limits bytes after escaping too, and never extends room control or other reserved streams', async () => {
    const f = await fixture()
    const text = '🦊'.repeat(8_000)
    expect(fitsInlineChat(text)).toBe(true)
    expect(fitsInlineDraft(text)).toBe(true)
    expect(fitsInlineDraft('x'.repeat(32_000))).toBe(true)
    expect(fitsInlineDraft('"'.repeat(22_000))).toBe(false)
    expect(fitsInlineDraft('\n'.repeat(22_000))).toBe(false)
    expect(fitsInlineDraft('x'.repeat(2_001), 'control')).toBe(false)
    expect(fitsInlineChat(text + 'a')).toBe(false)
    expect(fitsInlineChat(text + '\udc00')).toBe(false)
    expect(fitsInlineChat('a'.repeat(2001) + '\udc00')).toBe(false)
    expect(() => encodeChatEvent({ ...f.msg, text: '"'.repeat(15_000) }, { ...f, envelope: 2 })).toThrow(/too large/)
    expect(() => encodeChatEvent({ ...f.msg, text: '\n'.repeat(25_000) }, f)).toThrow(/too large/)
    for (const channel of [' Control ', 'assignments', 'boards', 'board', 'agents', 'minutes', 'transcript',
      'diagnostics', 'broadcast-preparation', 'broadcast-live', 'call-studio']) {
      expect(() => encodeChatEvent({ ...f.msg, text }, { ...f, channel })).toThrow(/exceeds/)
      const { id, key } = deriveChannel(f.roomId, f.roomKey, channel)
      const wire = nip44.v2.decrypt(encodeChatEvent({ ...f.msg, text }, f).content, f.roomKey)
      const event = finalizeEvent({ kind: KINDS.CHAT, created_at: f.msg.sentAt, tags: [['d', id]], content: nip44.v2.encrypt(wire, key) }, f.deviceSk)
      expect(decodeChatEvent(event, { ...f, channel, now: NOW })).toBeNull()
    }
  })
})

describe('ChatLog', () => {
  /** A transport that says which relay delivered each event and what relays it has. */
  const attributed = (inner: SimTransport, via: string, relays: RelayConfig[]): RelayTransport => ({
    publish: (event: Event) => inner.publish(event),
    subscribe: (filters: Filter[], onEvent: (event: Event, via?: string) => void, onEose?: () => void) =>
      inner.subscribe(filters, (event) => onEvent(event, via), onEose),
    close: () => inner.close(),
    describe: () => relays,
  })
  const ONION = `wss://${'a'.repeat(56)}.onion`

  it('records the lane a message actually travelled', async () => {
    const f = await fixture()
    const sheltered = new ChatLog({ ...f, transport: attributed(new SimTransport(new SimRelay()), ONION, [{ url: ONION, read: true, write: true, circle: true }]), now: () => NOW })
    await sheltered.send('by the lane')
    expect(sheltered.sendLane()).toBe('sheltered')
    expect(sheltered.messages()[0]!.lane).toBe('sheltered')
    sheltered.close()

    const mixed = attributed(new SimTransport(new SimRelay()), 'wss://relay.example', [
      { url: 'wss://relay.example', read: true, write: true },
      { url: ONION, read: true, write: true, circle: true },
    ])
    const pub = new ChatLog({ ...f, transport: mixed, now: () => NOW })
    await pub.send('in the open')
    expect(pub.sendLane()).toBe('public')
    expect(pub.messages()[0]!.lane).toBe('public')
    pub.close()

    const plain = new ChatLog({ ...f, transport: new SimTransport(new SimRelay()), now: () => NOW })
    await plain.send('nobody said')
    expect(plain.sendLane()).toBeUndefined()
    expect(plain.messages()[0]!.lane).toBeUndefined()
    plain.close()

    // An onion that is not the circle's box is public: the address is hidden, the operator is unknown.
    const strangerOnion = new ChatLog({ ...f, transport: attributed(new SimTransport(new SimRelay()), ONION, [{ url: ONION, read: true, write: true }]), now: () => NOW })
    await strangerOnion.send("through someone else's onion")
    expect(strangerOnion.sendLane()).toBe('public')
    expect(strangerOnion.messages()[0]!.lane).toBe('public')
    strangerOnion.close()
  })

  it('ignores any lane the wire claims for itself', async () => {
    const f = await fixture()
    const relay = new SimRelay()
    const log = new ChatLog({ ...f, transport: attributed(new SimTransport(relay), 'wss://relay.example', [{ url: 'wss://relay.example', read: true, write: true }]), now: () => NOW })
    const claim = { ...f.msg, id: 'claimed', text: 'I went by the lane, honest', sentAt: NOW, lane: 'sheltered' } as unknown as ChatMessage
    relay.publish(encodeChatEvent(claim, { roomId: f.roomId, roomKey: f.roomKey, deviceSk: f.deviceSk }))
    const got = log.messages().find(m => m.id === 'claimed')
    expect(got).toBeDefined()
    expect(got!.lane).toBe('public')
    expect(decodeChatEvent(encodeChatEvent(claim, { roomId: f.roomId, roomKey: f.roomKey, deviceSk: f.deviceSk }), { roomId: f.roomId, roomKey: f.roomKey, now: NOW })!.lane).toBeUndefined()
    log.close()
  })

  it('shows an acknowledged send without a relay echo, then ignores the late duplicate', async () => {
    const f = await fixture()
    const inner = new SimTransport(new SimRelay())
    let acknowledge!: () => void
    let published!: Event
    const transport: RelayTransport = {
      subscribe: inner.subscribe.bind(inner), close: inner.close.bind(inner),
      publish: event => { published = event; return new Promise<void>(resolve => { acknowledge = resolve }) },
    }
    const log = new ChatLog({ ...f, transport, now: () => NOW })
    const sending = log.send('No echo required')
    expect(log.messages()).toHaveLength(0)
    acknowledge()
    await sending
    expect(log.messages().map(message => message.text)).toEqual(['No echo required'])
    // No observed relay means no claim about the lane that accepted it.
    expect(log.messages()[0]!.lane).toBeUndefined()
    await inner.publish(published)
    expect(log.messages()).toHaveLength(1)
    log.close()
  })

  it('does not promote a rejected send into the conversation', async () => {
    const f = await fixture()
    const inner = new SimTransport(new SimRelay())
    const transport: RelayTransport = {
      subscribe: inner.subscribe.bind(inner), close: inner.close.bind(inner),
      publish: async () => { throw new Error('every relay rejected the event') },
    }
    const log = new ChatLog({ ...f, transport, now: () => NOW })
    await expect(log.send('Not accepted')).rejects.toThrow('every relay rejected')
    expect(log.messages()).toHaveLength(0)
    log.close()
  })

  it('a node room checks each attachment against its current external storage policy', async () => {
    const f = await fixture()
    const transport = new SimTransport(new SimRelay())
    const attachment = {
      url: 'https://store.example/' + 'bb'.repeat(32), sha256: 'bb'.repeat(32),
      key: 'cc'.repeat(32), name: 'Voice note.webm', type: 'audio/webm',
    }
    let enabled = false
    const log = new ChatLog({ ...f, transport, now: () => NOW,
      files: file => enabled && file.url === 'https://store.example/' + file.sha256 })
    try {
      expect(() => log.prepareSend('note', { attachments: [attachment] })).toThrow(/Files/)
      enabled = true
      await log.send('note', { attachments: [attachment] })
      expect(log.messages().at(-1)?.attachments).toEqual([attachment])
      expect(() => log.prepareSend('note', { attachments: [attachment, { ...attachment, url: 'https://other.example/file' }] })).toThrow(/Files/)
      enabled = false
      expect(() => log.prepareSend('note', { attachments: [attachment] })).toThrow(/Files/)
    } finally { log.close() }
  })

  it('retries the identical event after delivery with a lost acknowledgement', async () => {
    const f = await fixture()
    const transport = new SimTransport(new SimRelay())
    const events: Event[] = []
    const publish = transport.publish.bind(transport)
    transport.publish = async (event) => {
      events.push(event)
      await publish(event)
      if (events.length === 1) throw new Error('acknowledgement lost')
    }
    const log = new ChatLog({ ...f, transport, now: () => NOW })
    const attachment = {
      event: 'aa'.repeat(32), url: `https://blossom.example/${'bb'.repeat(32)}`,
      sha256: 'bb'.repeat(32), key: 'cc'.repeat(32), name: 'kept.txt',
    }
    const retry = log.prepareSend('do this once', { attachments: [attachment] })
    await expect(retry()).rejects.toThrow('acknowledgement lost')
    await retry()
    expect(events).toHaveLength(2)
    expect(events[1]).toEqual(events[0])
    expect(log.messages()).toHaveLength(1)
    expect(log.messages()[0]!.attachments).toEqual([attachment])
    log.close()
  })

  it('refuses prepared sends after rekeying or closing their conversation', async () => {
    const f = await fixture()
    const log = new ChatLog({ ...f, transport: new SimTransport(new SimRelay()), now: () => NOW })
    const old = log.prepareSend('old key')
    log.rekey({ id: 'a'.repeat(64), key: new Uint8Array(32).fill(12) })
    await expect(old()).rejects.toThrow('changed its key')
    const current = log.prepareSend('current key')
    log.close()
    await expect(current()).rejects.toThrow('closed')
    await expect(log.send('closed')).rejects.toThrow('closed')
  })

  it('goes on reading at most MAX_PAST_EPOCHS left epochs, none left before the retention window, in at most six filters', async () => {
    const f = await fixture()
    const sim = new SimTransport(new SimRelay())
    // The filters read, by subscription: a log holds one at a time, so a
    // relay sees one REQ for it however many epochs it reads.
    const subs = new Set<string[][]>()
    const transport: RelayTransport = {
      publish: (event) => sim.publish(event),
      subscribe: (filters, onEvent, onEose) => {
        const streams = filters.map((f) => f['#d'] as string[])
        subs.add(streams)
        const off = sim.subscribe(filters, onEvent, onEose)
        return () => { subs.delete(streams); off() }
      },
      close: () => sim.close(),
    }
    const filters = () => {
      expect(subs.size).toBeLessThanOrEqual(1)
      return [...subs][0] ?? []
    }
    const opened = () => new Set(filters().flat())
    const log = new ChatLog({ ...f, transport, now: () => NOW })
    const epoch0 = log.stream
    const roots = Array.from({ length: MAX_PAST_EPOCHS + 1 }, (_, i) => ({ id: (i + 1).toString(16).padStart(64, '0'), key: new Uint8Array(32).fill(40 + i) }))
    const streams = [epoch0]
    roots.forEach((root, i) => {
      log.rekey(root, { leftAt: NOW - 100 + i })
      streams.push(log.stream)
    })
    // The current epoch and the sixteen most recently left; epoch 0 has gone.
    expect(MAX_PAST_EPOCHS).toBe(16)
    expect(opened().size).toBe(1 + MAX_PAST_EPOCHS)
    expect(opened().has(epoch0)).toBe(false)
    // The current epoch first, then the four left last, a filter each,
    // newest first; the other twelve share one.
    const newestFirst = [...streams].reverse()
    expect(filters()).toHaveLength(6)
    expect(filters().slice(0, 5)).toEqual(newestFirst.slice(0, 5).map((d) => [d]))
    expect(new Set(filters()[5])).toEqual(new Set(newestFirst.slice(5, 1 + MAX_PAST_EPOCHS)))

    // An epoch left before the retention window is not read at all.
    const left = log.stream
    log.rekey({ id: 'f'.repeat(64), key: new Uint8Array(32).fill(99) }, { leftAt: NOW - CHAT_RETENTION_SECONDS - 1 })
    expect(opened().has(left)).toBe(false)
    expect(opened().size).toBe(1 + MAX_PAST_EPOCHS)
    expect(filters()).toHaveLength(6)

    log.close()
    expect(subs.size).toBe(0)
  })

  it('reads an old left epoch through the shared filter, and gives each recent one a filter of its own', async () => {
    const f = await fixture()
    const relay = new SimRelay({ replay: true })
    const filters: string[][][] = []
    const sim = new SimTransport(relay)
    const transport: RelayTransport = {
      publish: (event) => sim.publish(event),
      subscribe: (fs, onEvent, onEose) => { filters.push(fs.map((x) => x['#d'] as string[])); return sim.subscribe(fs, onEvent, onEose) },
      close: () => sim.close(),
    }
    const roots = Array.from({ length: 8 }, (_, i) => ({ id: (i + 1).toString(16).padStart(64, 'a'), key: new Uint8Array(32).fill(60 + i) }))
    // Something said in epoch 1, which a log in epoch 8 reads as its
    // seventh most recently left: through the shared filter.
    await sim.publish(encodeChatEvent({ ...f.msg, id: 'old', text: 'said a while back', sentAt: NOW - 50 }, { roomId: f.roomId, roomKey: f.roomKey, deviceSk: f.deviceSk, epoch: roots[0]! }))
    const log = new ChatLog({
      ...f,
      transport,
      now: () => NOW,
      epoch: roots[7]!,
      pastEpochs: roots.slice(0, 7).map((root, i) => ({ root, leftAt: NOW - 40 + i })),
    })
    const last = filters.at(-1)!
    // The current epoch, the four left last, and the three before those.
    expect(last).toHaveLength(6)
    expect(last.at(-1)).toHaveLength(3)
    await expect.poll(() => log.messages().map((m) => m.text)).toEqual(['said a while back'])
    log.close()
  })

  it('send() publishes a message that shows up in messages()', async () => {
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(7))
    const deviceSk = generateSecretKey()
    const credential = await credentialFor(deviceSk, roomId)
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })

    await log.send('hello')

    expect(log.messages()).toHaveLength(1)
    expect(log.messages()[0]).toMatchObject({
      participant: credential.pubkey,
      device: getPublicKey(deviceSk),
      text: 'hello',
      sentAt: NOW,
    })
  })

  it('notifies onChange listeners when a message arrives', async () => {
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(7))
    const deviceSk = generateSecretKey()
    const credential = await credentialFor(deviceSk, roomId)
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })
    const snapshots: number[] = []
    log.onChange((messages) => snapshots.push(messages.length))

    await log.send('hello')

    expect(snapshots.at(-1)).toBe(1)
  })

  it('orders messages by sentAt, with a deterministic id tiebreak', async () => {
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(7))
    const deviceSk = generateSecretKey()
    const credential = await credentialFor(deviceSk, roomId)
    const participant = credential.pubkey
    const device = getPublicKey(deviceSk)

    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })

    // Published out of order, and with a tie on sentAt, straight onto the
    // relay - ChatLog has to do the ordering itself, not just replay
    // arrival order.
    const late: ChatMessage = { id: 'b', participant, device, credential, text: 'later', sentAt: NOW + 10 }
    const tieHigh: ChatMessage = { id: 'z-tie', participant, device, credential, text: 'tie-high', sentAt: NOW }
    const tieLow: ChatMessage = { id: 'a-tie', participant, device, credential, text: 'tie-low', sentAt: NOW }

    relay.publish(encodeChatEvent(late, { roomId, roomKey, deviceSk }))
    relay.publish(encodeChatEvent(tieHigh, { roomId, roomKey, deviceSk }))
    relay.publish(encodeChatEvent(tieLow, { roomId, roomKey, deviceSk }))

    expect(log.messages().map((m) => m.text)).toEqual(['tie-low', 'tie-high', 'later'])
  })

  it('orders messages in the same second by sentAtMs, and drops a sentAtMs outside its second', async () => {
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(7))
    const deviceSk = generateSecretKey()
    const credential = await credentialFor(deviceSk, roomId)
    const participant = credential.pubkey
    const device = getPublicKey(deviceSk)
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })

    // Ids chosen against the send order, so the id tiebreak alone would swap them.
    const first: ChatMessage = { id: 'z', participant, device, credential, text: 'first', sentAt: NOW, sentAtMs: NOW * 1000 + 100 }
    const second: ChatMessage = { id: 'y', participant, device, credential, text: 'second', sentAt: NOW, sentAtMs: NOW * 1000 + 900 }
    // From an older client: no sentAtMs, so the start of its second.
    const older: ChatMessage = { id: 'x', participant, device, credential, text: 'older', sentAt: NOW }
    // A sentAtMs from another second is not believed; the message stays.
    const lying: ChatMessage = { id: 'w', participant, device, credential, text: 'lying', sentAt: NOW, sentAtMs: (NOW + 5) * 1000 }

    for (const m of [second, first, lying, older]) relay.publish(encodeChatEvent(m, { roomId, roomKey, deviceSk }))

    expect(log.messages().map((m) => m.text)).toEqual(['lying', 'older', 'first', 'second'])
    expect(log.messages().find((m) => m.text === 'lying')!.sentAtMs).toBeUndefined()
  })

  it('writes sentAtMs within sentAt from one reading of the clock, and none under a fixed clock', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const relay = new SimRelay()
    let ms = NOW * 1000 + 250
    const timed = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, nowMs: () => ms })
    await timed.send('one')
    ms += 500
    await timed.send('two')
    expect(timed.messages().map((m) => [m.text, m.sentAt, m.sentAtMs])).toEqual([
      ['one', NOW, NOW * 1000 + 250],
      ['two', NOW, NOW * 1000 + 750],
    ])

    const fixed = new ChatLog({ transport: new SimTransport(new SimRelay()), roomId, roomKey, credential, deviceSk, now: () => NOW })
    await fixed.send('three')
    expect(fixed.messages()[0]!.sentAtMs).toBeUndefined()
  })

  it('opened without a credential, reads by the same rules and refuses to send', async () => {
    // A device that holds the room key can read the room's chat without
    // being in the room - the rooms list counts what is new that way. It
    // decodes exactly as a member's log does, and has nothing to sign with.
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const relay = new SimRelay()
    // A clock that moves, so the two sends do not share a second and fall
    // to the id tiebreak.
    let clock = NOW
    const member = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => clock })
    const reader = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, now: () => clock })
    expect(reader.readOnly).toBe(true)
    expect(member.readOnly).toBe(false)
    await member.send('one')
    clock++
    await member.send('two')
    expect(reader.messages().map((m) => m.text)).toEqual(['one', 'two'])
    // A forgery is refused on the reading side exactly as on a member's.
    const forgerSk = generateSecretKey()
    const forged = encodeChatEvent(
      { id: 'forged', participant: credential.pubkey, device: getPublicKey(forgerSk), credential, text: 'not me', sentAt: NOW },
      { roomId, roomKey, deviceSk: forgerSk },
    )
    await new SimTransport(relay).publish(forged)
    expect(reader.messages().map((m) => m.text)).toEqual(['one', 'two'])
    await expect(reader.send('three')).rejects.toThrow(/only reads/)
    expect(() => reader.setCredential(credential)).toThrow(/only reads/)
    reader.close()
    member.close()
  })

  it('never admits a forged attribution into the log', async () => {
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(7))
    const deviceSk = generateSecretKey()
    const credential = await credentialFor(deviceSk, roomId)
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })

    const attackerDeviceSk = generateSecretKey()
    const forged: ChatMessage = {
      id: 'forged',
      participant: credential.pubkey, // the victim, whose log this is
      device: getPublicKey(attackerDeviceSk),
      credential: await credentialFor(attackerDeviceSk, roomId),
      text: 'rendered on the victim\u2019s own screen as \u201cyou\u201d',
      sentAt: NOW,
    }
    relay.publish(encodeChatEvent(forged, { roomId, roomKey, deviceSk: attackerDeviceSk }))

    expect(log.messages()).toHaveLength(0)
  })

  it('survives a listener that throws', async () => {
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(7))
    const deviceSk = generateSecretKey()
    const credential = await credentialFor(deviceSk, roomId)
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })
    log.onChange(() => {
      throw new Error('a caller render() blew up')
    })
    const seen: number[] = []
    log.onChange((messages) => seen.push(messages.length))

    await expect(log.send('hello')).resolves.toBeUndefined()
    expect(seen).toEqual([1])
  })

  it('refuses an expired sending credential before a relay can acknowledge an unreadable message', async () => {
    const relay = new SimRelay({ replay: true })
    const { roomId, roomKey, deviceSk, credential, identity } = await fixture()
    let clock = NOW
    const sender = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => clock })
    try {
      await sender.send('Before expiry')
      clock = NOW + 3601
      await expect(sender.send('After expiry')).rejects.toBeInstanceOf(CredentialExpiredError)
      expect(() => sender.prepare('Keep this draft')).toThrow(CredentialExpiredError)
      expect(relay.published).toHaveLength(1)
      sender.setCredential(await createDeviceCredential({ identity, devicePubkey: getPublicKey(deviceSk), roomId,
        expiresAt: NOW + 7200, now: () => clock }))
      await sender.send('After renewal')
      const desktop = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, now: () => clock })
      try { expect(desktop.messages().map(message => message.text)).toEqual(['Before expiry', 'After renewal']) }
      finally { desktop.close() }
    } finally { sender.close() }
  })

  it('bounds one device to thirty messages per minute', async () => {
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(7))
    const deviceSk = generateSecretKey()
    const credential = await credentialFor(deviceSk, roomId)
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })
    const base = {
      participant: credential.pubkey,
      device: getPublicKey(deviceSk),
      credential,
      text: 'bounded',
      sentAt: NOW,
    }
    for (let i = 0; i < MAX_CHAT_MESSAGES_PER_MINUTE + 1; i += 1) {
      relay.publish(encodeChatEvent({ ...base, id: `rate-${i}` }, { roomId, roomKey, deviceSk }))
    }
    expect(log.messages()).toHaveLength(MAX_CHAT_MESSAGES_PER_MINUTE)
  })

  it('rejects oversized sends before publishing and caps retained history', async () => {
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(7))
    const deviceSk = generateSecretKey()
    const credential = await createDeviceCredential({
      identity: localIdentity(generateSecretKey()),
      devicePubkey: getPublicKey(deviceSk),
      roomId,
      expiresAt: NOW + 100_000,
    })
    const clock = NOW + 40_000
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => clock })
    await expect(log.send('x'.repeat(MAX_INLINE_CHAT_BYTES + 1))).rejects.toThrow(/exceeds/)
    expect(relay.published).toHaveLength(0)

    const base = {
      participant: credential.pubkey,
      device: getPublicKey(deviceSk),
      credential,
      text: 'bounded history',
    }
    for (let i = 0; i < MAX_CHAT_MESSAGES + 1; i += 1) {
      relay.publish(encodeChatEvent(
        { ...base, id: `history-${i}`, sentAt: NOW + i * 61 },
        { roomId, roomKey, deviceSk },
      ))
    }
    expect(log.messages()).toHaveLength(MAX_CHAT_MESSAGES)
    expect(log.messages()[0]?.id).toBe('history-1')
  }, 15_000)
})

describe('chat display names', () => {
  it('carries the sender’s name with the message, so history reads after they leave', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const named = { ...msg, name: 'Robin' }
    const event = encodeChatEvent(named, { roomId, roomKey, deviceSk })
    // The roster is ephemeral and chat is durable: a message read out of
    // history was sent by somebody who may be in nobody's roster now, so
    // the name has to travel with the message rather than be looked up.
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })!.name).toBe('Robin')
  })

  it('leaves no name on the wire', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent({ ...msg, name: 'Robin' }, { roomId, roomKey, deviceSk })
    expect(JSON.stringify(event)).not.toContain('Robin')
  })

  it('neutralises a hostile name on a message', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(
      { ...msg, name: '‮nerrad\nyou' } as ChatMessage,
      { roomId, roomKey, deviceSk },
    )
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })!
    expect(decoded.name).toBe('nerrad you')
    expect(decoded.name).not.toMatch(/\p{C}/u)
  })

  it('drops a name that is not a string', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent({ ...msg, name: 7 } as unknown as ChatMessage, { roomId, roomKey, deviceSk })
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).not.toHaveProperty('name')
  })

  it('uses the current name for future sends and keeps the same credential', async () => {
    const { roomId, roomKey, deviceSk, identity, credential } = await fixture()
    const relay = new SimRelay()
    const log = new ChatLog({
      transport: new SimTransport(relay),
      roomId,
      roomKey,
      credential,
      deviceSk,
      name: '  Robin  ',
      now: () => NOW,
    })
    await log.send('hello room')

    const sent = log.messages()[0]
    expect(sent.name).toBe('Robin')
    // The credential is still what says who sent this.
    expect(sent.participant).toBe(identity.pubkey)

    log.setDisplayName('  Robin Live  ')
    await log.send('hello again')
    expect(log.messages().find(message => message.text === 'hello room')?.name).toBe('Robin')
    expect(log.messages().find(message => message.text === 'hello again')).toMatchObject({ name: 'Robin Live', participant: identity.pubkey })
    log.close()
  })
})

describe('channels', () => {
  it('derives a channel id and key from the room key, and never from the room id', async () => {
    const { roomId, roomKey } = await fixture()
    const agents = deriveChannel(roomId, roomKey, 'agents')
    expect(agents.id).toMatch(/^[0-9a-f]{64}$/)
    expect(agents.id).not.toBe(roomId)
    expect(agents.key).not.toEqual(roomKey)
    expect(agents.key.length).toBe(32)
    // The same room, a different key: a different channel, so a party that
    // holds the room id alone can find neither.
    const other = deriveChannel(roomId, new Uint8Array(32).fill(8), 'agents')
    expect(other.id).not.toBe(agents.id)
    // Unnamed is the main chat, byte for byte.
    expect(deriveChannel(roomId, roomKey)).toEqual({ id: roomId, key: roomKey })
    // Two names, two channels.
    expect(deriveChannel(roomId, roomKey, 'transcript').id).not.toBe(agents.id)
  })

  it('keeps a channel message out of the main chat, and the main chat out of a channel', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const onChannel = encodeChatEvent(msg, { roomId, roomKey, deviceSk, channel: 'agents' })
    expect(onChannel.tags.find((t) => t[0] === 'd')?.[1]).toBe(deriveChannel(roomId, roomKey, 'agents').id)
    expect(decodeChatEvent(onChannel, { roomId, roomKey, now: NOW })).toBeNull()
    expect(decodeChatEvent(onChannel, { roomId, roomKey, now: NOW, channel: 'agents' })).toMatchObject({ text: 'hello room' })
    expect(decodeChatEvent(onChannel, { roomId, roomKey, now: NOW, channel: 'transcript' })).toBeNull()

    const onMain = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    expect(decodeChatEvent(onMain, { roomId, roomKey, now: NOW, channel: 'agents' })).toBeNull()
  })

  it('still checks the credential against the ROOM on a channel - a channel is a place in a room, not a room', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const otherRoom = deriveRoom(new Uint8Array(32).fill(8))
    // Encrypted under this room's channel, but carrying a credential for
    // another room entirely.
    const foreign = await credentialFor(deviceSk, otherRoom.roomId)
    const event = encodeChatEvent({ ...msg, credential: foreign, participant: foreign.pubkey }, { roomId, roomKey, deviceSk, channel: 'agents' })
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW, channel: 'agents' })).toBeNull()
  })

  it('two logs on different channels of one room do not hear each other', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const relay = new SimRelay()
    const main = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })
    const agents = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW, channel: 'agents' })
    await agents.send('plan: split the work')
    await main.send('hello everybody')
    expect(agents.messages().map((m) => m.text)).toEqual(['plan: split the work'])
    expect(main.messages().map((m) => m.text)).toEqual(['hello everybody'])
    expect(agents.channel).toBe('agents')
    expect(main.channel).toBeUndefined()
    main.close()
    agents.close()
  })

  it('refuses a channel name that is empty or absurdly long', async () => {
    const { roomId, roomKey } = await fixture()
    expect(() => deriveChannel(roomId, roomKey, '')).toThrow()
    expect(() => deriveChannel(roomId, roomKey, 'x'.repeat(MAX_CHANNEL_NAME_LENGTH + 1))).toThrow()
  })
})

describe('transcripts', () => {
  it('carries a transcript as `kind: transcript` with a speaker, and an ordinary message carries neither', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const speakerSk = generateSecretKey()
    const speaker = getPublicKey(speakerSk)
    const event = encodeChatEvent({ ...msg, kind: 'transcript', speaker: speaker.toUpperCase() }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded).toMatchObject({ kind: 'transcript', speaker, text: 'hello room' })
    const plain = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    const wire = JSON.parse(nip44.v2.decrypt(plain.content, roomKey))
    expect(wire).not.toHaveProperty('kind')
    expect(wire).not.toHaveProperty('speaker')
  })

  it('reads anything that is not exactly a transcript as an ordinary message, with no speaker', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    for (const hostile of ['shout', 1, true, {}]) {
      const event = encodeChatEvent({ ...msg, kind: hostile, speaker: 'abc' } as unknown as ChatMessage, { roomId, roomKey, deviceSk })
      const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
      expect(decoded, `kind=${JSON.stringify(hostile)}`).not.toBeNull()
      expect(decoded).not.toHaveProperty('kind')
      expect(decoded).not.toHaveProperty('speaker')
    }
    // A transcript whose speaker is not a pubkey keeps the kind and loses
    // the speaker, which a renderer shows as "somebody said".
    const event = encodeChatEvent({ ...msg, kind: 'transcript', speaker: 'not-a-key' }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded?.kind).toBe('transcript')
    expect(decoded).not.toHaveProperty('speaker')
  })

  it('sends a transcript through the log with the speaker named', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const relay = new SimRelay()
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW, channel: 'transcript' })
    const speaker = getPublicKey(generateSecretKey())
    await log.send('we should ship on friday', { transcriptOf: speaker })
    expect(log.messages()[0]).toMatchObject({ kind: 'transcript', speaker, text: 'we should ship on friday' })
    log.close()
  })

  it('carries a directive as `kind: directive`, with no speaker and nothing else on the wire', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent({ ...msg, kind: 'directive' }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded).toMatchObject({ kind: 'directive', text: 'hello room' })
    // The sender said these words, so `participant` already answers whose
    // they are and a speaker would only be a weaker second claim.
    expect(decoded).not.toHaveProperty('speaker')
  })

  it('drops a speaker smuggled onto a directive', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const other = getPublicKey(generateSecretKey())
    const event = encodeChatEvent({ ...msg, kind: 'directive', speaker: other }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded?.kind).toBe('directive')
    expect(decoded, 'a directive must never carry somebody else as its speaker').not.toHaveProperty('speaker')
  })

  it('sends a directive through the log, attributed to the sender', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const relay = new SimRelay()
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })
    await log.send('summarise what we just agreed', { directive: true })
    const sent = log.messages()[0]
    expect(sent).toMatchObject({ kind: 'directive', text: 'summarise what we just agreed' })
    expect(sent.participant).toBe(credential.pubkey)
    expect(sent).not.toHaveProperty('speaker')
    log.close()
  })

  it('a client that never heard of directives sees an ordinary message from the person who spoke', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent({ ...msg, kind: 'directive' }, { roomId, roomKey, deviceSk })
    const wire = JSON.parse(nip44.v2.decrypt(event.content, roomKey))
    // Everything an older reader needs is where it always was; the marker
    // is one extra field it ignores.
    expect(wire.text).toBe('hello room')
    expect(wire.participant).toBe(msg.participant)
    expect(wire.kind).toBe('directive')
  })
})

describe('attachments', () => {
  const share = (n = 1) => ({
    event: `${n}`.padStart(2, '0').repeat(32),
    url: `https://blossom.example/${'ab'.repeat(32)}`,
    sha256: 'cd'.repeat(32),
    key: 'ef'.repeat(32),
    name: `photo-${n}.jpg`,
    type: 'image/jpeg',
    size: 65608,
  })

  it('round-trips attachments, and a message without any is byte-identical to one sent before they existed', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const attachments = [share(1), share(2)]
    const event = encodeChatEvent({ ...msg, attachments }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded?.attachments).toEqual(attachments)
    expect(JSON.stringify(event)).not.toContain(attachments[0]!.key)

    const plain = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    const empty = encodeChatEvent({ ...msg, attachments: [] }, { roomId, roomKey, deviceSk })
    const bare = nip44.v2.decrypt(plain.content, roomKey)
    expect(bare).not.toContain('attachments')
    expect(nip44.v2.decrypt(empty.content, roomKey)).toBe(bare)
  })

  it('round-trips a quiet-room attachment, which carries no event id', async () => {
    // What `shareDroppedFile` stages in a quiet room: everything a reader
    // needs to open the file, and no kind-1063 event id, because none was
    // ever published. See src/quiet.ts.
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const { event: _unused, ...noEvent } = share(1)
    const attachments = [noEvent]
    const event = encodeChatEvent({ ...msg, attachments }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded?.attachments).toEqual(attachments)
    expect(decoded?.attachments?.[0]).not.toHaveProperty('event')
    expect(nip44.v2.decrypt(event.content, roomKey)).not.toContain('"event"')
  })

  it('drops a malformed entry and keeps the rest, and drops the field when nothing valid is left', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const forged = (attachments: unknown) => {
      const content = nip44.v2.encrypt(JSON.stringify({ ...msg, attachments }), roomKey)
      return finalizeEvent({ kind: KINDS.CHAT, created_at: NOW, tags: [['d', roomId]], content }, deviceSk)
    }
    const good = share(1)
    const mixed = decodeChatEvent(
      forged([good, { ...share(2), url: 'http://plain.example/x' }, { ...share(3), key: 'short' }, 'a string']),
      { roomId, roomKey, now: NOW },
    )
    expect(mixed?.attachments).toEqual([good])
    expect(mixed?.text).toBe('hello room')

    const none = decodeChatEvent(
      forged([{ url: 'https://x.example/' }, { ...share(4), event: 'zz'.repeat(32) }, null]),
      { roomId, roomKey, now: NOW },
    )
    expect(none).not.toBeNull()
    expect(none).not.toHaveProperty('attachments')

    // The cap counts entries as sent, not entries that survive: a list of
    // five is not something a conformant client writes, whatever is in it.
    expect(decodeChatEvent(forged([good, null, null, null, null]), { roomId, roomKey, now: NOW })).toBeNull()

    for (const notAList of ['nope', 1, {}, true]) {
      const decoded = decodeChatEvent(forged(notAList), { roomId, roomKey, now: NOW })
      expect(decoded, JSON.stringify(notAList)).not.toBeNull()
      expect(decoded).not.toHaveProperty('attachments')
    }
  })

  it('refuses more than the cap, on the way out and on the way in', async () => {
    const { roomId, roomKey, deviceSk, msg, credential } = await fixture()
    const five = [1, 2, 3, 4, 5].map(share)
    expect(() => encodeChatEvent({ ...msg, attachments: five }, { roomId, roomKey, deviceSk })).toThrow(/at most 4/)
    const content = nip44.v2.encrypt(JSON.stringify({ ...msg, attachments: five }), roomKey)
    const forged = finalizeEvent({ kind: KINDS.CHAT, created_at: NOW, tags: [['d', roomId]], content }, deviceSk)
    expect(decodeChatEvent(forged, { roomId, roomKey, now: NOW })).toBeNull()

    const log = new ChatLog({ transport: new SimTransport(new SimRelay()), roomId, roomKey, credential, deviceSk, now: () => NOW })
    await expect(log.send('too many', { attachments: five })).rejects.toThrow(/at most 4/)
    await expect(log.send('not a share', { attachments: [{ ...share(1), sha256: 'nope' }] })).rejects.toThrow(/not a Wildbloom share/)
    log.close()
  })

  it('canonicalises the hex fields and sanitises the hints', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const shouted = {
      ...share(1),
      event: 'AB'.repeat(32),
      sha256: 'CD'.repeat(32),
      key: 'EF'.repeat(32),
      name: '  photo‮\n of the\tday.jpg  ',
      type: 'Image/JPEG',
      size: 12.5,
    }
    const event = encodeChatEvent({ ...msg, attachments: [shouted] }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded?.attachments).toEqual([
      {
        event: 'ab'.repeat(32),
        url: shouted.url,
        sha256: 'cd'.repeat(32),
        key: 'ef'.repeat(32),
        name: 'photo of the day.jpg',
        type: 'image/jpeg',
      },
    ])
  })

  it('sends attachments through the log with the caption', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const relay = new SimRelay()
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })
    await log.send('the whiteboard from this morning', { attachments: [share(1)] })
    expect(log.messages()[0]).toMatchObject({ text: 'the whiteboard from this morning', attachments: [share(1)] })
    log.close()
  })
})

describe('the message layer on the wire', () => {
  const OTHER = 'b'.repeat(64)

  it('carries a reply, a thread and mentions, and is byte-identical without them', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const plain = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    const ref = { messageId: 'root-1', participant: OTHER }
    const withAll = encodeChatEvent({ ...msg, reply: ref, thread: ref, mentions: [OTHER, 'everyone'] }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(withAll, { roomId, roomKey, now: NOW })
    expect(decoded!.reply).toEqual(ref)
    expect(decoded!.thread).toEqual(ref)
    expect(decoded!.mentions).toEqual([OTHER, 'everyone'])
    const decodedPlain = decodeChatEvent(plain, { roomId, roomKey, now: NOW })
    expect(decodedPlain).not.toHaveProperty('reply')
    expect(decodedPlain).not.toHaveProperty('mentions')
  })

  it('drops a malformed reference and a bad mention, and keeps the message', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent({ ...msg, reply: { messageId: '', participant: OTHER } as never, mentions: ['Ada', OTHER] }, { roomId, roomKey, deviceSk })
    const decoded = decodeChatEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded!.text).toBe(msg.text)
    expect(decoded).not.toHaveProperty('reply')
    expect(decoded!.mentions).toEqual([OTHER])
  })

  it('refuses more mentions than a message may name', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const key = nip44.v2.utils.getConversationKey
    void key
    const plaintext = JSON.stringify({ ...msg, mentions: Array.from({ length: 33 }, (_, i) => i.toString(16).padStart(64, '0')) })
    const event = finalizeEvent({ kind: KINDS.CHAT, created_at: msg.sentAt, tags: [['d', roomId]], content: nip44.v2.encrypt(plaintext, roomKey) }, deviceSk)
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('carries an edit and a retraction, and refuses one that names nothing', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const edit = decodeChatEvent(encodeChatEvent({ ...msg, id: 'e1', replaces: 'msg-1' }, { roomId, roomKey, deviceSk }), { roomId, roomKey, now: NOW })
    expect(edit!.replaces).toBe('msg-1')
    const retract = decodeChatEvent(encodeChatEvent({ ...msg, id: 'r1', retracts: 'msg-1' }, { roomId, roomKey, deviceSk }), { roomId, roomKey, now: NOW })
    expect(retract!.retracts).toBe('msg-1')
    for (const bad of [{ replaces: '' }, { retracts: 'x'.repeat(129) }, { replaces: 7 }]) {
      const plaintext = JSON.stringify({ ...msg, ...bad })
      const event = finalizeEvent({ kind: KINDS.CHAT, created_at: msg.sentAt, tags: [['d', roomId]], content: nip44.v2.encrypt(plaintext, roomKey) }, deviceSk)
      expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
    }
  })

  it('refuses two statements in one message, and a statement beside conversation', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const reaction = { messageId: 'msg-0', participant: OTHER, emoji: '👍', active: true, revision: 1 }
    const invite = { to: OTHER, room: 'd'.repeat(64), link: 'sealed' }
    const ref = { messageId: 'root-1', participant: OTHER }
    const bad: Array<Partial<ChatMessage>> = [
      { replaces: 'm', retracts: 'm' },
      { reaction, replaces: 'm' },
      { invite, reaction },
      { retracts: 'm', attachments: [] },
      { retracts: 'm', mentions: [OTHER] },
      { retracts: 'm', reply: ref },
      { invite, kind: 'directive' },
      { invite, thread: ref },
      { replaces: 'm', reply: ref },
      { replaces: 'm', kind: 'transcript', speaker: OTHER },
      { reaction, mentions: [OTHER] },
    ]
    for (const extra of bad) {
      const plaintext = JSON.stringify({ ...msg, ...extra })
      const event = finalizeEvent({ kind: KINDS.CHAT, created_at: msg.sentAt, tags: [['d', roomId]], content: nip44.v2.encrypt(plaintext, roomKey) }, deviceSk)
      expect(decodeChatEvent(event, { roomId, roomKey, now: NOW }), JSON.stringify(extra)).toBeNull()
    }
    // An edit may carry the new attachments and mentions: it is the whole new message.
    const ok = decodeChatEvent(encodeChatEvent({ ...msg, replaces: 'm', mentions: [OTHER] }, { roomId, roomKey, deviceSk }), { roomId, roomKey, now: NOW })
    expect(ok!.mentions).toEqual([OTHER])
  })

  it('carries an invitation and refuses a malformed one', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const invite = { to: OTHER.toUpperCase(), room: 'd'.repeat(64), link: 'sealed' }
    const decoded = decodeChatEvent(encodeChatEvent({ ...msg, invite }, { roomId, roomKey, deviceSk }), { roomId, roomKey, now: NOW })
    expect(decoded!.invite).toEqual({ to: OTHER, room: 'd'.repeat(64), link: 'sealed' })
    const plaintext = JSON.stringify({ ...msg, invite: { to: 'rowan', room: 'd'.repeat(64), link: 'sealed' } })
    const event = finalizeEvent({ kind: KINDS.CHAT, created_at: msg.sentAt, tags: [['d', roomId]], content: nip44.v2.encrypt(plaintext, roomKey) }, deviceSk)
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('ChatLog.send works out the thread root, and refuses a caller mixing statements', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const relay = new SimRelay()
    const log = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, credential, deviceSk, now: () => NOW })
    await log.send('root')
    const root = log.messages()[0]!
    await log.send('reply', { replyTo: root, mentions: [OTHER] })
    const reply = log.messages().find((m) => m.text === 'reply')!
    expect(reply.reply).toEqual({ messageId: root.id, participant: root.participant })
    expect(reply.thread).toEqual(reply.reply)
    await log.send('deeper', { replyTo: reply })
    const deeper = log.messages().find((m) => m.text === 'deeper')!
    expect(deeper.thread).toEqual({ messageId: root.id, participant: root.participant })
    expect(deeper.reply).toEqual({ messageId: reply.id, participant: reply.participant })
    await log.send('root, corrected', { replaces: root.id })
    await log.send('Retracted a message', { retracts: reply.id })
    expect(log.messages().some((m) => m.replaces === root.id)).toBe(true)
    expect(log.messages().some((m) => m.retracts === reply.id)).toBe(true)
    expect(() => log.prepareSend('x', { replaces: root.id, retracts: root.id })).toThrow()
    expect(() => log.prepareSend('x', { retracts: root.id, replyTo: root })).toThrow()
    expect(() => log.prepareSend('x', { retracts: root.id, mentions: [OTHER] })).toThrow()
    expect(() => log.prepareSend('x', { replaces: root.id, directive: true })).toThrow()
    expect(() => log.prepareSend('x', { mentions: Array.from({ length: 33 }, () => OTHER) })).toThrow()
    log.close()
  })
})

describe('opening an old room', () => {
  it('asks for no more than it keeps, and decodes each event once however many relays send it', async () => {
    const f = await fixture()
    const relay = new SimRelay({ replay: true })
    // Newest first, as a relay answers, and three relays' worth of copies.
    const events = Array.from({ length: MAX_CHAT_MESSAGES + 20 }, (_, i) => encodeChatEvent({ ...f.msg, id: `old-${i}`, sentAt: NOW - 86_400 + i * 60 }, f)).reverse()
    for (const event of events) for (let copy = 0; copy < 3; copy++) relay.publish(event)
    const filters: Filter[][] = []
    const inner = new SimTransport(relay)
    const transport: RelayTransport = { publish: e => inner.publish(e), subscribe: (fs, on, eose) => { filters.push(fs); return inner.subscribe(fs, on, eose) }, close: () => inner.close() }
    let decrypts = 0
    const decrypt = nip44.v2.decrypt
    nip44.v2.decrypt = (payload, key) => { decrypts++; return decrypt(payload, key) }
    try {
      const log = new ChatLog({ ...f, transport, now: () => NOW })
      expect(filters[0]![0]!.limit).toBe(MAX_CHAT_MESSAGES)
      expect(log.messages()).toHaveLength(MAX_CHAT_MESSAGES)
      expect(log.messages()[0]!.id).toBe('old-20')
      // The newest 500, each once: not the 1,560 copies, nor the 20 older ones.
      expect(decrypts).toBe(MAX_CHAT_MESSAGES)
      log.close()
    } finally { nip44.v2.decrypt = decrypt }
  // Signs 520 events and publishes 1,560 copies before it asks anything. On
  // a busy machine or a shared CI runner that alone runs past five seconds.
  }, 15_000)
})

describe('bundled artwork on encrypted chat', () => {
  const artwork = { pack: 'kithmoot-original-v1', id: 'coffee', kind: 'gif' as const, sha256: 'ab'.repeat(32), label: 'Coffee' }

  it('reaches another reader through a tiny encrypted event, with no file announcement', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const relay = new SimRelay()
    const sender = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, deviceSk, credential, now: () => NOW })
    const reader = new ChatLog({ transport: new SimTransport(relay), roomId, roomKey, now: () => NOW })
    await sender.send('GIF: Coffee', { artwork: [artwork] })
    expect(reader.messages()[0]).toMatchObject({ text: 'GIF: Coffee', artwork: [artwork] })
    expect(reader.messages()[0]).not.toHaveProperty('attachments')
    expect(relay.published).toHaveLength(1)
    expect(relay.published[0]!.kind).toBe(KINDS.CHAT)
    expect(relay.published[0]!.content.length).toBeLessThan(3000)
    expect(JSON.stringify(relay.published[0])).not.toContain('coffee')
    expect(JSON.stringify(relay.published[0])).not.toContain('kithmoot-original-v1')
    sender.close(); reader.close()
  })

  it('omits absent or empty artwork without changing the plaintext of ordinary messages', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const opts = { roomId, roomKey, deviceSk }
    const plain = nip44.v2.decrypt(encodeChatEvent(msg, opts).content, roomKey)
    expect(plain).not.toContain('artwork')
    expect(nip44.v2.decrypt(encodeChatEvent({ ...msg, artwork: [] }, opts).content, roomKey)).toBe(plain)
  })

  it('drops malformed incoming entries, retains unknown packs, and refuses over-cap messages', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const forged = (artwork: unknown) => finalizeEvent({ kind: KINDS.CHAT, created_at: NOW, tags: [['d', roomId]], content: nip44.v2.encrypt(JSON.stringify({ ...msg, artwork }), roomKey) }, deviceSk)
    const opts = { roomId, roomKey, now: NOW }
    const unknown = { ...artwork, pack: 'future-pack' }
    expect(decodeChatEvent(forged([{ ...artwork, id: '../coffee' }, unknown]), opts)?.artwork).toEqual([unknown])
    expect(decodeChatEvent(forged('bad'), opts)).toMatchObject({ text: msg.text })
    expect(decodeChatEvent(forged([null]), opts)).not.toHaveProperty('artwork')
    expect(decodeChatEvent(forged(Array(5).fill(artwork)), opts)).toBeNull()
  })

  it('refuses artwork on reactions, retractions, invitations and assignment payloads before sanitising it', async () => {
    const { roomId, roomKey, deviceSk, msg, credential } = await fixture()
    const extras = [{ reaction: { messageId: 'target', participant: msg.participant, emoji: '👍', active: true, revision: 1 } }, { retracts: 'target' }, { invite: {} }, { assignment: {} }]
    for (const extra of extras) {
      const event = finalizeEvent({ kind: KINDS.CHAT, created_at: NOW, tags: [['d', roomId]], content: nip44.v2.encrypt(JSON.stringify({ ...msg, ...extra, artwork: [] }), roomKey) }, deviceSk)
      expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
    }
    const log = new ChatLog({ transport: new SimTransport(new SimRelay()), roomId, roomKey, deviceSk, credential, now: () => NOW })
    expect(() => log.prepare('Reacted', { reaction: { messageId: 'target', participant: msg.participant, emoji: '👍', active: true, revision: 1 }, artwork: [artwork] })).toThrow()
    expect(() => log.prepare('Retracted', { retracts: 'target', artwork: [artwork] })).toThrow(/carries nothing else/)
    log.close()
  })
})

describe('chat envelope 2: a throwaway outer author', () => {
  const plaintextOf = (event: Event, roomId: string, roomKey: Uint8Array) =>
    JSON.parse(nip44.v2.decrypt(event.content, deriveChannel(roomId, roomKey).key))
  /** Rewrap an envelope's plaintext under a fresh outer key: what anybody
   *  holding the room key, but not the sender's outer key, could publish. */
  const rewrap = (event: Event, roomId: string, roomKey: Uint8Array, plaintext: unknown, createdAt = event.created_at) =>
    finalizeEvent({ kind: KINDS.CHAT, created_at: createdAt, tags: event.tags, content: nip44.v2.encrypt(JSON.stringify(plaintext), deriveChannel(roomId, roomKey).key) }, generateSecretKey())

  it('round-trips, and the event is not signed by the device', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk, envelope: 2 })
    expect(event.pubkey).not.toBe(msg.device)
    expect(event.created_at).toBe(msg.sentAt)
    expect(decodeChatEvent(event, { roomId, roomKey, now: NOW })).toEqual(JSON.parse(JSON.stringify(msg)))
    const inner = plaintextOf(event, roomId, roomKey)
    expect(Object.keys(inner).sort()).toEqual(['body', 'sig', 'v'])
    expect(inner.v).toBe(2)
    expect(JSON.parse(inner.body).device).toBe(msg.device)
  })

  it('gives every message its own outer key, derived from the device key and the message', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const a = encodeChatEvent(msg, { roomId, roomKey, deviceSk, envelope: 2 })
    const b = encodeChatEvent({ ...msg, id: 'msg-2' }, { roomId, roomKey, deviceSk, envelope: 2 })
    expect(a.pubkey).not.toBe(b.pubkey)
    const { id } = deriveChannel(roomId, roomKey)
    expect(a.pubkey).toBe(getPublicKey(chatOuterSecretKey(deviceSk, id, 'msg-1')))
    // The same message encoded again keeps its outer key, so a resend is the same author.
    expect(encodeChatEvent(msg, { roomId, roomKey, deviceSk, envelope: 2 }).pubkey).toBe(a.pubkey)
  })

  it('refuses a body lifted into another event', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk, envelope: 2 })
    const lifted = rewrap(event, roomId, roomKey, plaintextOf(event, roomId, roomKey))
    expect(decodeChatEvent(lifted, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('refuses a body restamped to another time', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk, envelope: 2 })
    const plaintext = plaintextOf(event, roomId, roomKey)
    const outerSk = chatOuterSecretKey(deviceSk, deriveChannel(roomId, roomKey).id, msg.id)
    // Even the sender's own outer key cannot move the time: sentAt and the signed time disagree.
    const restamped = finalizeEvent({ kind: KINDS.CHAT, created_at: NOW - 60, tags: event.tags, content: nip44.v2.encrypt(JSON.stringify(plaintext), deriveChannel(roomId, roomKey).key) }, outerSk)
    expect(decodeChatEvent(restamped, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('refuses a member signing words in another device\'s name', async () => {
    const { roomId, roomKey, msg } = await fixture()
    const mallorySk = generateSecretKey()
    // Mallory holds the room key and a device of her own, and names the victim's device and credential.
    expect(() => encodeChatEvent(msg, { roomId, roomKey, deviceSk: mallorySk, envelope: 2 })).toThrow()
    const honest = encodeChatEvent(msg, { roomId, roomKey, deviceSk: mallorySk })
    const body = nip44.v2.decrypt(honest.content, deriveChannel(roomId, roomKey).key)
    const outerSk = generateSecretKey()
    const outer = getPublicKey(outerSk)
    const sig = bytesToHex(schnorr.sign(chatEnvelope2Digest(roomId, deriveChannel(roomId, roomKey).id, outer, NOW, body), mallorySk))
    const forged = finalizeEvent({ kind: KINDS.CHAT, created_at: NOW, tags: honest.tags, content: nip44.v2.encrypt(JSON.stringify({ v: 2, body, sig }), deriveChannel(roomId, roomKey).key) }, outerSk)
    expect(decodeChatEvent(forged, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('refuses a malformed envelope 2', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk, envelope: 2 })
    const inner = plaintextOf(event, roomId, roomKey)
    for (const bad of [
      { ...inner, extra: 1 },
      { ...inner, v: 3 },
      { ...inner, sig: inner.sig.toUpperCase() },
      { ...inner, sig: inner.sig.slice(2) },
      { v: 2, body: inner.body },
      { ...inner, body: JSON.parse(inner.body) },
    ]) {
      expect(decodeChatEvent(rewrap(event, roomId, roomKey, bad), { roomId, roomKey, now: NOW })).toBeNull()
    }
  })

  it('applies an edit and a retraction across envelopes by the inner author only', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const read = (e: Event) => decodeChatEvent(e, { roomId, roomKey, now: NOW + 10 })!
    const original = read(encodeChatEvent(msg, { roomId, roomKey, deviceSk }))
    const edit = read(encodeChatEvent({ ...msg, id: 'msg-edit', text: 'hello, room', sentAt: NOW + 5, replaces: 'msg-1' }, { roomId, roomKey, deviceSk, envelope: 2 }))
    expect(resolveConversation([original, edit]).stream[0]!.shown.text).toBe('hello, room')

    // Another member's envelope-2 edit of the same id is their own message, never this one's edit.
    const other = await fixture()
    const theirs = decodeChatEvent(encodeChatEvent({ ...other.msg, id: 'msg-x', text: 'not yours', sentAt: NOW + 6, replaces: 'msg-1' }, { roomId, roomKey, deviceSk: other.deviceSk, envelope: 2 }), { roomId, roomKey, now: NOW + 10 })!
    expect(theirs).not.toBeNull()
    const resolved = resolveConversation([original, edit, theirs])
    expect(resolved.byKey.get(`${msg.participant}:msg-1`)!.shown.text).toBe('hello, room')

    const retraction = read(encodeChatEvent({ ...msg, id: 'msg-retract', text: 'retracted', sentAt: NOW + 7, retracts: 'msg-1' }, { roomId, roomKey, deviceSk, envelope: 2 }))
    expect(resolveConversation([original, edit, retraction]).byKey.get(`${msg.participant}:msg-1`)!.retracted).toBe(true)
    const theirRetraction = decodeChatEvent(encodeChatEvent({ ...other.msg, id: 'msg-y', text: 'retracted', sentAt: NOW + 8, retracts: 'msg-1' }, { roomId, roomKey, deviceSk: other.deviceSk, envelope: 2 }), { roomId, roomKey, now: NOW + 10 })!
    expect(resolveConversation([original, edit, theirRetraction]).byKey.get(`${msg.participant}:msg-1`)!.retracted).toBe(false)
  })

  it('leaves an envelope-1 event byte-identical when no envelope is asked for', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const event = encodeChatEvent(msg, { roomId, roomKey, deviceSk })
    expect(event.pubkey).toBe(msg.device)
    expect(plaintextOf(event, roomId, roomKey).v).toBeUndefined()
  })
})

describe('ownEnvelope2Events: what this device wrote in envelope 2', () => {
  it('finds its own, never its envelope-1 messages, another member\'s, or a forgery naming it', async () => {
    const { roomId, roomKey, deviceSk, msg } = await fixture()
    const streams = chatStreamsOf([{ id: roomId, key: roomKey }], [undefined, 'side'])
    const mine = encodeChatEvent(msg, { roomId, roomKey, deviceSk, envelope: 2 })
    const mineSide = encodeChatEvent({ ...msg, id: 'msg-side' }, { roomId, roomKey, deviceSk, envelope: 2, channel: 'side' })
    const old = encodeChatEvent({ ...msg, id: 'msg-old' }, { roomId, roomKey, deviceSk })
    const other = await fixture()
    const theirs = encodeChatEvent(other.msg, { roomId, roomKey, deviceSk: other.deviceSk, envelope: 2 })
    // A member who holds the room key writes a body naming this device under
    // a key of their own: it is not this device's, whatever it says.
    const plain = JSON.parse(nip44.v2.decrypt(mine.content, deriveChannel(roomId, roomKey).key))
    const forged = finalizeEvent({ kind: KINDS.CHAT, created_at: NOW, tags: mine.tags, content: nip44.v2.encrypt(JSON.stringify(plain), deriveChannel(roomId, roomKey).key) }, generateSecretKey())
    const found = ownEnvelope2Events([mine, mineSide, old, theirs, forged], streams, deviceSk)
    expect(found.map((f) => f.event.id).sort()).toEqual([mine.id, mineSide.id].sort())
    for (const f of found) expect(getPublicKey(f.sk)).toBe(f.event.pubkey)
    // A stream this device was not given is not read.
    expect(ownEnvelope2Events([mineSide], chatStreamsOf([{ id: roomId, key: roomKey }], [undefined]), deviceSk)).toEqual([])
  })
})

describe('ChatLog monitored catch-up, tied timestamps and delayed-block filtering', () => {
  it('relays per-relay updates, targets retries only to unfinished relays, resets on rekey, and suppresses delayed messages from newly blocked senders', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const sender = await fixture()
    let blocked = false
    const retried: Array<{ urls: readonly string[]; force?: boolean }> = []
    let emitRelay: ((update: import('./relay-pool.js').SubscriptionRelayUpdate) => void) | undefined
    let deliverEvent: ((event: Event, via?: string) => void) | undefined
    const transport: import('./relay-pool.js').RelayTransport = {
      describe: () => [
        { url: 'wss://working.example/', read: true, write: true },
        { url: 'wss://held.example/', read: true, write: true },
      ],
      publish: async () => {},
      subscribe: () => () => {},
      subscribeMonitored: (_filters, onEvent, monitor) => {
        deliverEvent = onEvent
        emitRelay = monitor.onRelay
        monitor.onRelay?.({ url: 'wss://working.example/', phase: 'complete', eventsSeen: 1 })
        monitor.onRelay?.({ url: 'wss://held.example/', phase: 'timeout', eventsSeen: 0, reason: 'timed out' })
        return {
          unsubscribe: () => {},
          retry: (urls, options) => { retried.push({ urls: [...urls], ...(options?.force !== undefined ? { force: options.force } : {}) }) },
        }
      },
      close: () => {},
    }

    const log = new ChatLog({
      transport,
      roomId,
      roomKey,
      credential,
      deviceSk,
      now: () => NOW + 10,
      isBlocked: p => blocked && p === sender.msg.participant,
    })

    const observed: import('./relay-pool.js').SubscriptionRelayUpdate[] = []
    log.onRelayStatus(update => observed.push(update))
    expect(log.relayBacked()).toBe(true)
    expect(log.readRelays()).toEqual(['wss://working.example/', 'wss://held.example/'])
    expect(observed.map(u => `${u.url}:${u.phase}`)).toEqual([
      'wss://working.example/:complete',
      'wss://held.example/:timeout',
    ])

    // Two tied-timestamp messages arrive out of order (and one duplicated across relays):
    // both stay present, ordered deterministically by id with zero gaps or duplicates.
    const tiedB = encodeChatEvent({ ...sender.msg, id: 'msg-b', text: 'second by id', sentAt: NOW }, { roomId, roomKey, deviceSk: sender.deviceSk })
    const tiedA = encodeChatEvent({ ...sender.msg, id: 'msg-a', text: 'first by id', sentAt: NOW }, { roomId, roomKey, deviceSk: sender.deviceSk })
    deliverEvent!(tiedB, 'wss://working.example/')
    deliverEvent!(tiedA, 'wss://held.example/')
    deliverEvent!(tiedB, 'wss://held.example/')
    expect(log.messages().map(m => m.id)).toEqual(['msg-a', 'msg-b'])

    // Targeted retry only asks for the unfinished relay.
    log.retryUnfinishedRelays(['wss://held.example/'], { force: true })
    expect(retried).toEqual([{ urls: ['wss://held.example/'], force: true }])

    // Newer local block suppresses delayed catch-up messages from that sender.
    blocked = true
    const delayedFromBlocked = encodeChatEvent({ ...sender.msg, id: 'msg-c', text: 'arrived late', sentAt: NOW + 1 }, { roomId, roomKey, deviceSk: sender.deviceSk })
    deliverEvent!(delayedFromBlocked, 'wss://held.example/')
    expect(log.messages()).toEqual([])

    // Rekey notifies stream-reset observers so catch-up controllers cancel stale retries.
    let resets = 0
    log.onStreamReset(() => { resets++ })
    log.rekey({ id: '1'.repeat(64), key: new Uint8Array(32).fill(7) })
    expect(resets).toBe(1)

    emitRelay?.({ url: 'wss://held.example/', phase: 'complete', eventsSeen: 2 })
    expect(observed.at(-1)).toMatchObject({ url: 'wss://held.example/', phase: 'complete', eventsSeen: 2 })
    log.close()
  })
})

describe('ChatLog pre-crypto flood guard on public relays', () => {
  it('bounds signature/decrypt work on a 5,000-event #d-tag flood, preserves valid dedup, and delivers legitimate member chat', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const alice = await fixture()
    const { id: streamId } = deriveChannel(roomId, roomKey)
    let now = NOW
    let deliver!: (event: Event, via?: string) => void
    const transport: RelayTransport = {
      describe: () => [{ url: 'wss://public.example/', read: true, write: true }],
      publish: async () => {},
      subscribe: (_filters, onEvent) => {
        deliver = onEvent
        return () => {}
      },
      close: () => {},
    }

    const log = new ChatLog({
      transport,
      roomId,
      roomKey,
      credential,
      deviceSk,
      now: () => now,
      isKnownDevice: pubkey => pubkey === getPublicKey(alice.deviceSk),
    })

    const decryptSpy = vi.spyOn(nip44.v2, 'decrypt')
    try {
      const early = encodeChatEvent(
        { ...alice.msg, id: 'alice-early', text: 'before flood', sentAt: NOW },
        { roomId, roomKey, deviceSk: alice.deviceSk },
      )
      deliver(early, 'wss://public.example/')
      expect(log.messages().map(m => m.id)).toEqual(['alice-early'])
      const beforeFloodDecrypts = decryptSpy.mock.calls.length
      expect(beforeFloodDecrypts).toBe(1)

      // 5,000 bogus #d-tag events across distinct random keys (100 valid outer Schnorr signatures
      // with garbage ciphertext + 4,900 malformed-signature #d-tag events).
      decryptSpy.mockClear()
      for (let i = 0; i < 5_000; i++) {
        const bogus: Event = i < 100
          ? finalizeEvent({
              kind: KINDS.CHAT,
              created_at: NOW,
              tags: [['d', streamId]],
              content: `not-nip44-${i}`,
            }, generateSecretKey())
          : {
              id: (i + 1).toString(16).padStart(64, '0'),
              pubkey: (i + 100).toString(16).padStart(64, '0'),
              created_at: NOW,
              kind: KINDS.CHAT,
              tags: [['d', streamId]],
              content: `bad-sig-${i}`,
              sig: '00'.repeat(64),
            }
        deliver(bogus, 'wss://public.example/')
      }
      expect(decryptSpy.mock.calls.length).toBeLessThanOrEqual(64)

      // Re-delivering Alice's valid earlier event must not re-run crypto: #decoded was not evicted.
      decryptSpy.mockClear()
      deliver(early, 'wss://public.example/')
      expect(decryptSpy.mock.calls.length).toBe(0)

      // Legitimate member chat during the flood still arrives uninterrupted.
      const during = encodeChatEvent(
        { ...alice.msg, id: 'alice-during', text: 'during flood', sentAt: NOW + 1 },
        { roomId, roomKey, deviceSk: alice.deviceSk },
      )
      deliver(during, 'wss://public.example/')
      expect(log.messages().map(m => m.id)).toEqual(['alice-early', 'alice-during'])

      // After the window rolls over, even a brand-new sender (not in knownDevices yet) is accepted again.
      now += 25
      const bob = await fixture()
      const after = encodeChatEvent(
        { ...bob.msg, id: 'bob-after', text: 'after window', sentAt: now },
        { roomId, roomKey, deviceSk: bob.deviceSk },
      )
      deliver(after, 'wss://public.example/')
      expect(log.messages().map(m => m.id)).toEqual(['alice-early', 'alice-during', 'bob-after'])
    } finally {
      decryptSpy.mockRestore()
      log.close()
    }
  })

  it('bounds single-pubkey 5,000-event #d-tag flood and preserves full 500-message EOSE history catch-up', async () => {
    const { roomId, roomKey, deviceSk, credential } = await fixture()
    const { id: streamId } = deriveChannel(roomId, roomKey)
    let deliver!: (event: Event, via?: string) => void
    const transport: RelayTransport = {
      describe: () => [{ url: 'wss://public.example/', read: true, write: true }],
      publish: async () => {},
      subscribe: (_filters, onEvent) => {
        deliver = onEvent
        return () => {}
      },
      close: () => {},
    }

    const log = new ChatLog({ transport, roomId, roomKey, credential, deviceSk, now: () => NOW })
    const decryptSpy = vi.spyOn(nip44.v2, 'decrypt')
    try {
      // Normal EOSE burst of 500 valid messages across 25 senders (20 messages each, well within per-minute cap).
      for (let s = 0; s < 25; s++) {
        const member = await fixture()
        for (let m = 0; m < 20; m++) {
          const ev = encodeChatEvent(
            { ...member.msg, id: `hist-${s}-${m}`, text: `history ${s}-${m}`, sentAt: NOW - 500 + s * 20 + m },
            { roomId, roomKey, deviceSk: member.deviceSk },
          )
          deliver(ev, 'wss://public.example/')
        }
      }
      expect(log.messages()).toHaveLength(500)

      // Single attacker pubkey sends 5,000 bogus #d-tag events (50 valid-sig + 4,950 bogus-sig).
      decryptSpy.mockClear()
      const attackerSk = generateSecretKey()
      const attackerPk = getPublicKey(attackerSk)
      for (let i = 0; i < 5_000; i++) {
        const bogus: Event = i < 50
          ? finalizeEvent({
              kind: KINDS.CHAT,
              created_at: NOW,
              tags: [['d', streamId]],
              content: `spam-${i}`,
            }, attackerSk)
          : {
              id: (i + 50_000).toString(16).padStart(64, '0'),
              pubkey: attackerPk,
              created_at: NOW,
              kind: KINDS.CHAT,
              tags: [['d', streamId]],
              content: `spam-${i}`,
              sig: '11'.repeat(64),
            }
        deliver(bogus, 'wss://public.example/')
      }
      expect(decryptSpy.mock.calls.length).toBeLessThanOrEqual(8)
    } finally {
      decryptSpy.mockRestore()
      log.close()
    }
  }, 15_000)
})
