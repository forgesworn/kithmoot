import { describe, expect, it } from 'vitest'
import { generateSecretKey, verifyEvent } from 'nostr-tools/pure'
import {
  buildNip09DeletionEvent,
  disappearingRoomNotice,
  DISAPPEARING_LIMITS_NOTE,
  formatTimerDuration,
  runExpiryPurge,
} from './expiry-purge.js'

describe('disappearing-message purge and honest limits', () => {
  it('renders honest G32 wording for every supported interval', () => {
    expect(formatTimerDuration(0)).toBe('Off')
    expect(formatTimerDuration(86400)).toBe('24 hours')
    expect(DISAPPEARING_LIMITS_NOTE).toContain('Members who stay offline past the timer may never receive the message.')
    expect(disappearingRoomNotice(86400)).toBe(
      `New messages disappear after 24 hours on supported devices. ${DISAPPEARING_LIMITS_NOTE}`,
    )
    expect(disappearingRoomNotice(0)).toContain('off')
  })

  it('builds a valid signed NIP-09 deletion request and distinguishes confirmed, failed and unknown outcomes', async () => {
    const sk = generateSecretKey()
    const eventId = 'a'.repeat(64)
    const blobHash = 'b'.repeat(64)
    const nip09 = buildNip09DeletionEvent({ eventIds: [eventId], deviceSk: sk, nowSeconds: 1_800_000_000 })
    expect(nip09.kind).toBe(5)
    expect(nip09.tags).toEqual([['e', eventId]])
    expect(verifyEvent(nip09)).toBe(true)

    const report = await runExpiryPurge({
      eventIds: [eventId],
      blobHashes: [blobHash],
      deviceSk: sk,
      nowSeconds: 1_800_000_000,
      localPurged: true,
      relays: [
        { url: 'wss://controlled.example', controlled: true, publish: async () => 'ok' },
        { url: 'wss://public.example', controlled: false, publish: async () => 'ok' },
        { url: 'wss://refusing.example', controlled: true, publish: async () => 'rejected' },
        { url: 'wss://silent.example', controlled: true, publish: async () => 'timeout' },
      ],
      storage: [
        { origin: 'https://store.example', controlled: true, remove: async () => 'deleted' },
        { origin: 'https://thirdparty.example', controlled: false, remove: async () => 'deleted' },
        { origin: 'https://failing.example', controlled: true, remove: async () => 'refused' },
      ],
    })

    expect(report.localPurged).toBe(true)
    expect(report.limitsNote).toBe(DISAPPEARING_LIMITS_NOTE)
    expect(report.relays.map(r => [r.target, r.outcome])).toEqual([
      ['wss://controlled.example', 'confirmed'],
      // Public relays cannot prove deletion even after returning OK.
      ['wss://public.example', 'unknown'],
      ['wss://refusing.example', 'failed'],
      ['wss://silent.example', 'unknown'],
    ])
    expect(report.storage.map(s => [s.target, s.outcome])).toEqual([
      ['https://store.example/bbbbbbbb', 'confirmed'],
      ['https://thirdparty.example/bbbbbbbb', 'unknown'],
      ['https://failing.example/bbbbbbbb', 'failed'],
    ])
  })
})
