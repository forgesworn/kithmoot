import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { RoomMessageTimers, signRoomMessageTimer } from '../../src/room-message-timer.js'
import {
  DISAPPEARING_HONEST_NOTE,
  describeRoomMessageTimer,
  loadRoomMessageTimers,
  saveRoomMessageTimers,
} from './room-message-timers-ui.js'

function memoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() { return data.size },
    clear() { data.clear() },
    getItem(k: string) { return data.get(k) ?? null },
    key(i: number) { return [...data.keys()][i] ?? null },
    removeItem(k: string) { data.delete(k) },
    setItem(k: string, v: string) { data.set(k, v) },
  }
}

describe('room-message-timers-ui', () => {
  it('persists verified signed history, rejects tampered records, and describes G32 copy honestly', () => {
    const store = memoryStorage()
    const roomId = 'aa'.repeat(32)
    const authoritySk = generateSecretKey()
    const authority = getPublicKey(authoritySk)
    const now = 1_800_000_000

    const timers = new RoomMessageTimers(roomId, authority)
    timers.apply(signRoomMessageTimer({ roomId, version: now, seconds: 300, authoritySk }), now)
    saveRoomMessageTimers(store, roomId, timers)

    const restored = loadRoomMessageTimers(store, roomId, authority, now + 10)
    expect(restored?.current()?.seconds).toBe(300)
    const summary = describeRoomMessageTimer(restored)
    expect(summary.active).toBe(true)
    expect(summary.badge).toBe('Disappearing messages: 5 minutes')
    expect(summary.detail).toContain(DISAPPEARING_HONEST_NOTE)

    // Tampered storage is refused when re-verified against the room authority.
    const wrongSk = generateSecretKey()
    store.setItem(
      'kithmoot.room-message-timers.v1.' + roomId,
      JSON.stringify([signRoomMessageTimer({ roomId, version: now + 5, seconds: 3600, authoritySk: wrongSk })]),
    )
    expect(loadRoomMessageTimers(store, roomId, authority, now + 20)).toBeUndefined()
  })
})
