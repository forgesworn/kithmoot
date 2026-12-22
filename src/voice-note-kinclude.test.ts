import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { decryptEnvelope } from '@forgesworn/context/blossom'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { ChatLog, decodeChatEvent } from './chat.js'
import { createDeviceCredential } from './credential.js'
import { localIdentity } from './identity.js'
import { deriveRoom } from './room.js'
import { RoomMessageTimers, signRoomMessageTimer } from './room-message-timer.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'

interface KincludeVoiceNoteVector {
  version: number
  format: string
  cases: Array<{
    label: string
    descriptor: { url: string; sha256: string; key: string; name: string; type: string; size: number }
    plaintextBase64: string
    envelopeBase64: string
    envelopeMagic: string
    durationSeconds: number
    disappearsAfterSeconds?: number
  }>
}

describe('Kinclude voice-note cross-client vector', () => {
  it('round-trips synthetic Ogg/Opus and WebM/Opus FSWNENC2 voice notes and expiring attachments', async () => {
    const vector = JSON.parse(readFileSync(new URL('../vectors/voice-note-kinclude-v1.json', import.meta.url), 'utf8')) as KincludeVoiceNoteVector
    expect(vector.version).toBe(1)
    expect(vector.format).toBe('FSWNENC2')
    expect(vector.cases.length).toBeGreaterThanOrEqual(2)

    for (const item of vector.cases) {
      const envelope = new Uint8Array(Buffer.from(item.envelopeBase64, 'base64'))
      const expected = new Uint8Array(Buffer.from(item.plaintextBase64, 'base64'))
      expect(Buffer.from(envelope.subarray(0, 8)).toString('ascii')).toBe('FSWNENC2')
      expect(item.envelopeMagic).toBe('FSWNENC2')
      const opened = decryptEnvelope(envelope, item.descriptor.key)
      expect(new Uint8Array(opened.source)).toEqual(expected)
      expect(opened.name).toBe(item.descriptor.name)
      expect(opened.type).toBe(item.descriptor.type)
      expect(opened.size).toBe(item.descriptor.size)
    }

    // Disappearing voice-note message binds attachment + NIP-40 expiration and purges eagerly at deadline.
    const disappearingCase = vector.cases.find(c => c.disappearsAfterSeconds !== undefined)!
    const now = 1_800_000_000
    const clock = { time: now }
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(19))
    const authoritySk = generateSecretKey()
    const authority = getPublicKey(authoritySk)
    const deviceSk = generateSecretKey()
    const credential = await createDeviceCredential({
      identity: localIdentity(generateSecretKey()),
      devicePubkey: getPublicKey(deviceSk),
      roomId,
      expiresAt: now + 7200,
    })
    const timers = new RoomMessageTimers(roomId, authority)
    timers.apply(signRoomMessageTimer({ roomId, version: now, seconds: 300, authoritySk }), now)
    const expiredIds: string[] = []
    const relay = new SimRelay()
    const log = new ChatLog({
      roomId,
      roomKey,
      deviceSk,
      credential,
      messageTimers: timers,
      now: () => clock.time,
      transport: new SimTransport(relay),
      onExpired: msgs => { expiredIds.push(...msgs.map(m => m.id)) },
    })
    try {
      const prepared = log.prepare('Voice note', { attachments: [disappearingCase.descriptor] })
      expect(prepared.message.disappearsAt).toBe(now + 300)
      expect(prepared.message.attachments).toHaveLength(1)
      await prepared.publish()
      expect(log.messages()).toHaveLength(1)
      expect(decodeChatEvent(prepared.event, { roomId, roomKey, now, messageTimers: timers })?.attachments?.[0]?.sha256)
        .toBe(disappearingCase.descriptor.sha256)

      clock.time = now + 300
      expect(log.purgeExpired()).toBe(true)
      expect(log.messages()).toEqual([])
      expect(expiredIds).toContain(prepared.message.id)
      expect(decodeChatEvent(prepared.event, { roomId, roomKey, now: clock.time, messageTimers: timers })).toBeNull()
    } finally {
      log.close()
    }
  })
})
