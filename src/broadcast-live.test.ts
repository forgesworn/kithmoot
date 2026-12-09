import { describe, expect, it, vi } from 'vitest'
import { BROADCAST_LEASE_SECONDS, BROADCAST_RENEW_MS, BroadcastPermission, broadcastLive, type BroadcastLiveInput, type BroadcastLiveMessage, type BroadcastLiveNotice } from './broadcast-live.js'

const scope = { call: '1'.repeat(32), epoch: 7 }
const producer = { participant: '2'.repeat(64), device: '3'.repeat(64), join: '4'.repeat(32) }
const guest = { participant: '5'.repeat(64), device: '6'.repeat(64), join: '7'.repeat(32) }
const phone = { ...guest, device: '8'.repeat(64), join: '9'.repeat(32) }
const roleRevision = 11
const meetingVersion = 12
const offer = 'a'.repeat(32)
const run = 'b'.repeat(32)
const nowMs = 100_000
const duration = BROADCAST_LEASE_SECONDS * 1000
const notice: BroadcastLiveNotice = { ...scope, op: 'live', join: producer.join, roleRevision, meetingVersion,
  offer, run, youtubeChannel: 'UC' + 'q'.repeat(22),
}
const response = { ...scope, offer, run, join: guest.join }

function signedBy(endpoint: typeof guest, payload: BroadcastLiveMessage, id: string, time = nowMs) {
  return { ...endpoint, text: JSON.stringify(payload), id, sentAt: Math.floor(time / 1000), sentAtMs: time }
}

const live = signedBy(producer, notice, 'live')
const renew = signedBy(guest, { ...response, op: 'renew' }, 'renew')
const input: BroadcastLiveInput = {
  scope, nowMs, endpoints: [producer, guest, phone], roleRevision, meetingVersion, messages: [live, renew],
  role: participant => participant === producer.participant ? 'host' : undefined,
}

describe('live broadcast permission', () => {
  it('admits current attendance only, and never borrows a lease across runs, offers or devices', () => {
    expect(broadcastLive(input)?.permissionUntil(guest)).toBe(nowMs + duration)
    expect(broadcastLive(input)?.permissionUntil(producer)).toBeUndefined()
    expect(broadcastLive(input)?.permissionUntil(phone)).toBeUndefined()
    const rejoined = { ...guest, join: 'c'.repeat(32) }
    expect(broadcastLive({ ...input, endpoints: [producer, rejoined] })?.permissionUntil(rejoined)).toBeUndefined()
    for (const invalid of [{ offer: 'c'.repeat(32) }, { run: 'd'.repeat(32) }, { join: phone.join }]) {
      const wrong = signedBy(guest, { ...response, ...invalid, op: 'renew' }, 'wrong')
      expect(broadcastLive({ ...input, messages: [live, wrong] })?.permissionUntil(guest)).toBeUndefined()
    }
  })

  it('ignores stale or far-future renewals, resets with call policy and rejects an unprivileged producer', () => {
    const old = signedBy(guest, { ...response, op: 'renew' }, 'old', nowMs - duration)
    const future = signedBy(guest, { ...response, op: 'renew' }, 'future', nowMs + 3001)
    expect(broadcastLive({ ...input, messages: [live, old, future] })?.permissionUntil(guest)).toBeUndefined()
    for (const changed of [{ roleRevision: 12 }, { meetingVersion: 13 }, { role: () => 'moderator' as const }, { endpoints: [guest] },
      { scope: { ...scope, epoch: 8 } }, { nowMs: nowMs + duration }]) {
      expect(broadcastLive({ ...input, ...changed })).toBeUndefined()
    }
  })

  it('honours a withdrawal over a reordered renewal and accepts end only from the producer', () => {
    const withdraw = signedBy(guest, { ...response, op: 'withdraw' }, 'withdraw', nowMs - 10)
    const fakeEnd = signedBy(guest, { ...response, op: 'end' }, 'forged')
    const end = signedBy(producer, { ...response, join: producer.join, op: 'end' }, 'end')
    expect(broadcastLive({ ...input, messages: [withdraw, fakeEnd, live, renew] })?.permissionUntil(guest)).toBeUndefined()
    expect(broadcastLive({ ...input, messages: [fakeEnd, live, renew] })?.permissionUntil(guest)).toBe(nowMs + duration)
    expect(broadcastLive({ ...input, messages: [end, live, renew] })).toBeUndefined()
  })

  it('extends a running output on renewal and aborts on the first missed deadline', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(nowMs)
      let messages = input.messages
      const guard = new BroadcastPermission({ expected: notice, producer, admitted: [guest],
        read: () => broadcastLive({ ...input, messages, nowMs: Date.now() }),
      })
      guard.assert()
      vi.advanceTimersByTime(BROADCAST_RENEW_MS)
      messages = [signedBy(producer, notice, 'live-2', Date.now()), signedBy(guest, { ...response, op: 'renew' }, 'renew-2', Date.now())]
      guard.refresh()
      vi.advanceTimersByTime(duration - 1)
      expect(guard.signal.aborted).toBe(false)
      vi.advanceTimersByTime(1)
      expect(guard.signal.aborted).toBe(true)
      expect(() => guard.assert()).toThrow('Broadcast permission ended.')
    } finally { vi.useRealTimers() }
  })

  it('stops at the write boundary after a suspended tab misses expiry, even when a fresh renewal is queued', () => {
    let clock = nowMs
    let messages = input.messages
    const guard = new BroadcastPermission({ expected: notice, producer, admitted: [guest], now: () => clock,
      read: () => broadcastLive({ ...input, messages, nowMs: clock }),
    })
    clock += duration + 1
    messages = [signedBy(producer, notice, 'live-2', clock), signedBy(guest, { ...response, op: 'renew' }, 'renew-2', clock)]
    expect(() => guard.assert()).toThrow('Broadcast permission ended.')
    expect(guard.signal.aborted).toBe(true)
  })

  it('ends the whole queued programme on a signed withdrawal or destination change', () => {
    for (const changed of [signedBy(guest, { ...response, op: 'withdraw' }, 'change'),
      signedBy(producer, { ...notice, youtubeChannel: 'UC' + 'z'.repeat(22) }, 'zchange')]) {
      let messages = input.messages
      const guard = new BroadcastPermission({ expected: notice, producer, admitted: [guest], now: () => nowMs,
        read: () => broadcastLive({ ...input, messages }),
      })
      expect(guard.signal.aborted).toBe(false)
      messages = [...messages, changed]
      expect(() => guard.assert()).toThrow('Broadcast permission ended.')
    }
  })

  it('ties an X audio lease to the exact Space and rejects a mixed-destination notice', () => {
    const { youtubeChannel, ...base } = notice
    const expected = { ...base, xSpace: 'https://x.com/i/spaces/1abcd' }
    let messages = [signedBy(producer, expected, 'live'), renew]
    const guard = new BroadcastPermission({ expected, producer, admitted: [guest], now: () => nowMs,
      read: () => broadcastLive({ ...input, messages }),
    })
    expect(guard.assert()).toBe(nowMs + duration)
    const mixed = { ...live, text: JSON.stringify({ ...expected, youtubeChannel }) }
    expect(broadcastLive({ ...input, messages: [mixed, renew] })).toBeUndefined()
    const noncanonical = { ...live, text: JSON.stringify({ ...notice, youtubeChannel: `${youtubeChannel}\n` }) }
    expect(broadcastLive({ ...input, messages: [noncanonical, renew] })).toBeUndefined()
    messages = [signedBy(producer, { ...expected, xSpace: 'https://x.com/i/spaces/1changed' }, 'changed'), renew]
    expect(() => guard.assert()).toThrow('Broadcast permission ended.')
  })

  it('fails closed when the room permission state becomes unreadable', () => {
    let readable = true
    const guard = new BroadcastPermission({ expected: notice, producer, admitted: [guest], now: () => nowMs,
      read: () => {
        if (!readable) throw new Error('Room unavailable')
        return broadcastLive(input)
      },
    })
    expect(guard.signal.aborted).toBe(false)
    readable = false
    expect(() => guard.assert()).toThrow('Broadcast permission ended.')
    expect(guard.signal.aborted).toBe(true)
  })
})
