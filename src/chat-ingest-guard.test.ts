import { describe, expect, it } from 'vitest'
import {
  CHAT_FLOOD_WINDOW_SECONDS,
  ChatIngestGuard,
  MAX_CHAT_DECODES_PER_WINDOW,
  MAX_INVALID_CHAT_GLOBAL,
  MAX_INVALID_CHAT_PER_PUBKEY,
  MAX_INVALID_CHAT_PER_RELAY,
} from './chat-ingest-guard.js'

describe('ChatIngestGuard', () => {
  it('bounds invalid decodes per pubkey while allowing other senders in the same window', () => {
    const guard = new ChatIngestGuard()
    const attacker = 'aa'.repeat(32)
    const honest = 'bb'.repeat(32)
    for (let i = 0; i < MAX_INVALID_CHAT_PER_PUBKEY; i++) {
      expect(guard.admit(attacker, 'wss://relay.example/', 1_000)).toBe(true)
      guard.recordInvalid(attacker, 'wss://relay.example/', 1_000)
    }
    expect(guard.admit(attacker, 'wss://relay.example/', 1_000)).toBe(false)
    expect(guard.admit(honest, 'wss://relay.example/', 1_000)).toBe(true)
  })

  it('isolates an invalid-event flood to the offending relay and protects known devices', () => {
    const guard = new ChatIngestGuard()
    const member = 'cc'.repeat(32)
    const newcomer = 'dd'.repeat(32)
    guard.markKnownDevice(member)

    for (let i = 0; i < MAX_INVALID_CHAT_PER_RELAY; i++) {
      const k = i.toString(16).padStart(64, '0')
      expect(guard.admit(k, 'wss://flood.example/', 1_000)).toBe(true)
      guard.recordInvalid(k, 'wss://flood.example/', 1_000)
    }

    // Unknown pubkey on the flooding relay is refused, while a known room device
    // on the same relay and a newcomer on another relay continue uninterrupted.
    expect(guard.admit(newcomer, 'wss://flood.example/', 1_000)).toBe(false)
    expect(guard.admit(member, 'wss://flood.example/', 1_000)).toBe(true)
    expect(guard.admit(newcomer, 'wss://clean.example/', 1_000)).toBe(true)
  })

  it('caps global invalid decodes across random pubkeys and recovers after the window rolls over', () => {
    const guard = new ChatIngestGuard()
    const member = 'ee'.repeat(32)
    guard.markKnownDevice(member)

    for (let i = 0; i < MAX_INVALID_CHAT_GLOBAL; i++) {
      const k = (i + 1).toString(16).padStart(64, '0')
      expect(guard.admit(k, undefined, 1_000)).toBe(true)
      guard.recordInvalid(k, undefined, 1_000)
    }

    const stranger = 'ff'.repeat(32)
    expect(guard.admit(stranger, undefined, 1_000)).toBe(false)
    expect(guard.admit(member, undefined, 1_000)).toBe(true)
    expect(guard.admit(stranger, undefined, 1_000, true)).toBe(true)

    // Window rollover admits fresh arrivals again.
    expect(guard.admit(stranger, undefined, 1_000 + CHAT_FLOOD_WINDOW_SECONDS)).toBe(true)
  })

  it('admits a full EOSE history burst without dropping valid messages', () => {
    const guard = new ChatIngestGuard()
    for (let i = 0; i < 500; i++) {
      const k = (i + 10).toString(16).padStart(64, '0')
      expect(guard.admit(k, 'wss://relay.example/', 1_000)).toBe(true)
      guard.recordValid(k)
    }
    expect(MAX_CHAT_DECODES_PER_WINDOW).toBeGreaterThanOrEqual(2048)
  })
})
