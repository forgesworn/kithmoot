import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SpeechPriority } from './speech-priority.js'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function reports(timestamp: number, sent: number, lost: number, mic = 'mic') {
  return [
    { type: 'media-source', id: 'source', kind: 'audio', trackIdentifier: mic },
    { type: 'outbound-rtp', kind: 'audio', mediaSourceId: 'source', id: 'out', packetsSent: sent },
    { type: 'remote-inbound-rtp', kind: 'audio', id: 'in', localId: 'out', timestamp, packetsLost: lost },
  ]
}

function setup() {
  const changed = vi.fn(), reduce = vi.fn(), connection = {}
  const priority = new SpeechPriority(changed)
  priority.register(connection, reduce)
  const tick = (n: number, lost: number, mic = 'mic') =>
    priority.update('a', connection, reports(n * 2000, n * 100, lost, mic), 'mic')
  tick(0, 0)
  return { priority, changed, reduce, connection, tick }
}

it('reduces one camera after two fresh bad intervals and lifts after five good ones', () => {
  const { priority, changed, reduce, tick } = setup()
  const other = {}, otherLimit = vi.fn()
  priority.register(other, otherLimit)
  tick(1, 5)
  tick(1, 10)
  tick(2, 20, 'share')
  expect(reduce).not.toHaveBeenCalled()
  tick(2, 10)
  expect(reduce).toHaveBeenCalledWith(true)
  for (let i = 3; i <= 7; i++) {
    expect(changed).toHaveBeenLastCalledWith(true)
    vi.advanceTimersByTime(2000)
    tick(i, 10 + 2 * (i - 2))
    priority.update('b', other, reports(i * 2000, i * 100, 0), 'mic')
  }
  expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(otherLimit).not.toHaveBeenCalled()
  expect(changed).toHaveBeenLastCalledWith(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('has no trigger across counter resets, missing streams or a gap in samples', () => {
  const { reduce, tick } = setup()
  tick(1, 8)
  tick(2, 1)
  tick(3, 9)
  tick(4, 17, 'shared-sound')
  tick(5, 25, 'shared-sound')
  tick(9, 57)
  tick(10, 65)
  expect(reduce).not.toHaveBeenCalled()
})

it('expires a cap if receiver reports stall, and clears pending work on opt-out or mute', () => {
  const { priority, reduce, connection, tick } = setup()
  tick(1, 10); tick(2, 20)
  vi.advanceTimersByTime(8000)
  tick(2, 20)
  vi.advanceTimersByTime(4000)
  expect(reduce.mock.calls).toEqual([[true], [false]])
  tick(9, 30); tick(10, 40); tick(11, 50)
  priority.update('a', connection, [], undefined)
  expect(reduce.mock.calls).toEqual([[true], [false], [true], [false]])
  tick(12, 60); tick(13, 70); tick(14, 80)
  priority.clear()
  expect(reduce).toHaveBeenLastCalledWith(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('uses fresh reports eight seconds apart without counting repeated polls as new evidence', () => {
  const { tick, reduce } = setup()
  for (let i = 1; i <= 7; i++) {
    vi.advanceTimersByTime(8000)
    tick(i * 4, Math.min(2, i) * 30)
    if (i >= 2 && i < 7) expect(reduce.mock.calls).toEqual([[true]])
  }
  expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(vi.getTimerCount()).toBe(0)
})
