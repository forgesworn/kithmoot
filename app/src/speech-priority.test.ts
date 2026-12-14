import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SpeechPriority } from './speech-priority.js'
import { loadSpeechPriority } from './call-prefs.js'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function reports(timestamp: number, sent: number, lost: number, mic = 'mic', fmtp = '') {
  return [
    { type: 'media-source', id: 'source', kind: 'audio', trackIdentifier: mic },
    { type: 'outbound-rtp', kind: 'audio', mediaSourceId: 'source', id: 'out', packetsSent: sent, timestamp, codecId: 'codec' },
    { type: 'codec', id: 'codec', sdpFmtpLine: fmtp },
    { type: 'remote-inbound-rtp', kind: 'audio', id: 'in', localId: 'out', timestamp, packetsLost: lost },
  ]
}

/** Two seconds of polling is 100 packets at the expected fifty a second. */
function setup(keys = ['a']) {
  const changed = vi.fn(), calls = new Map<string, ReturnType<typeof vi.fn>>(), connections = new Map<string, object>()
  const priority = new SpeechPriority(changed)
  for (const key of keys) {
    const reduce = vi.fn(), connection = {}
    priority.register(connection, reduce)
    calls.set(key, reduce); connections.set(key, connection)
  }
  let sent = 0, last = 0
  /** One poll (poll `n` is at 2 s times n) on every connection: `rate` is the
   *  share of the expected fifty packets a second sent since the last one. */
  const poll = (n: number, lost: number, rate = 1, mic = 'mic') => {
    if (n * 2 > last) sent += Math.round(50 * rate * (n * 2 - last))
    last = Math.max(last, n * 2)
    for (const key of keys) priority.update(key, connections.get(key)!, reports(n * 2000, sent, lost, mic), 'mic')
  }
  poll(0, 0)
  return { priority, changed, reduce: calls.get(keys[0]!)!, calls, connections, poll }
}

it('stops one camera after two fresh bad intervals and lifts it after five good ones', () => {
  const { priority, changed, reduce, calls, connections } = setup(['a', 'b'])
  const bystander = calls.get('b')!
  // Loss on one connection only: b reports clean, a does not.
  const split = (n: number, lost: number) => {
    priority.update('a', connections.get('a')!, reports(n * 2000, n * 100, lost), 'mic')
    priority.update('b', connections.get('b')!, reports(n * 2000, n * 100, 0), 'mic')
  }
  split(1, 0); split(2, 6); expect(reduce).not.toHaveBeenCalled(); split(3, 12)
  expect(reduce.mock.calls).toEqual([[true]])
  expect(bystander).not.toHaveBeenCalled()
  expect(changed).toHaveBeenLastCalledWith('connection')
  for (let i = 4; i <= 8; i++) { vi.advanceTimersByTime(2000); split(i, 12) }
  expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  expect(bystander).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('has no trigger across counter resets, missing streams or a gap in samples', () => {
  const { reduce, poll } = setup()
  poll(1, 8)
  poll(2, 1)
  poll(3, 9)
  poll(4, 17, 1, 'shared-sound')
  poll(5, 25, 1, 'shared-sound')
  poll(9, 57)
  poll(10, 65)
  expect(reduce).not.toHaveBeenCalled()
})

it('lets a loss pause expire when receiver reports stall, and resumes on mute or opt-out', () => {
  const { priority, reduce, connections, poll, changed } = setup()
  poll(1, 10); poll(2, 20)
  vi.advanceTimersByTime(8000)
  poll(2, 20)
  vi.advanceTimersByTime(4000)
  expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  poll(9, 30); poll(10, 40); poll(11, 50)
  // Mute (no microphone passed): the camera is not left stopped.
  priority.update('a', connections.get('a'), [], undefined)
  expect(reduce.mock.calls).toEqual([[true], [false], [true], [false]])
  poll(12, 60); poll(13, 70); poll(14, 80)
  priority.clear()
  expect(reduce).toHaveBeenLastCalledWith(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('uses fresh reports eight seconds apart without counting repeated polls as new evidence', () => {
  const { poll, reduce } = setup()
  for (let i = 1; i <= 7; i++) {
    vi.advanceTimersByTime(8000)
    poll(i * 4, Math.min(2, i) * 30)
    if (i >= 2 && i < 7) expect(reduce.mock.calls).toEqual([[true]])
  }
  expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(vi.getTimerCount()).toBe(0)
})

it('stops the camera on every connection when the microphone sends well under its packet rate, and says why', () => {
  const { changed, calls, poll } = setup(['a', 'b', 'c'])
  poll(1, 0, 0.5)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
  poll(2, 0, 0.5)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true]])
  expect(changed).toHaveBeenLastCalledWith('device')
  // Between the thresholds is neither busy nor recovered.
  for (let i = 3; i <= 9; i++) poll(i, 0, 0.7)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true]])
  // Five polls at 80 percent or better recover it.
  for (let i = 10; i <= 14; i++) { vi.advanceTimersByTime(2000); poll(i, 0, 0.85) }
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  expect(vi.getTimerCount()).toBe(0)
})

it('does not call a healthy rate, or one slow poll, busy', () => {
  const { calls, poll } = setup(['a', 'b'])
  poll(1, 0, 0.3); poll(2, 0, 1); poll(3, 0, 0.3); poll(4, 0, 1)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
})

it('reads the expected rate from the negotiated packet time', () => {
  const changed = vi.fn(), reduce = vi.fn(), connection = {}
  const priority = new SpeechPriority(changed)
  priority.register(connection, reduce)
  // ptime=40 expects 25 a second, so 50 packets in two seconds is healthy.
  for (let n = 0; n <= 4; n++) priority.update('a', connection, reports(n * 2000, n * 50, 0, 'mic', 'minptime=10;ptime=40'), 'mic')
  expect(reduce).not.toHaveBeenCalled()
})

it('ignores the packet rate when the format negotiates discontinuous transmission', () => {
  const reduce = vi.fn(), connection = {}
  const priority = new SpeechPriority(vi.fn())
  priority.register(connection, reduce)
  for (let n = 0; n <= 6; n++) priority.update('a', connection, reports(n * 2000, n * 5, 0, 'mic', 'minptime=10;usedtx=1'), 'mic')
  expect(reduce).not.toHaveBeenCalled()
})

it('lets mute and unmute clear a busy pause instead of leaving the camera stopped', () => {
  const { priority, calls, connections, poll, changed } = setup(['a', 'b'])
  poll(1, 0, 0.1); poll(2, 0, 0.1)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true]])
  for (const key of ['a', 'b']) priority.update(key, connections.get(key), [], undefined)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  // Unmuted again with a healthy rate: nothing is stopped.
  poll(3, 0, 1); poll(4, 0, 1)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false]])
})

it('lets a busy pause expire when polls stop', () => {
  const { calls, poll, changed } = setup()
  poll(1, 0, 0.1); poll(2, 0, 0.1)
  expect(calls.get('a')!.mock.calls).toEqual([[true]])
  vi.advanceTimersByTime(12_000)
  expect(calls.get('a')!.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  expect(vi.getTimerCount()).toBe(0)
})

it('holds a pause longer each time it has to be applied again soon after it lifted', () => {
  const { reduce, poll } = setup()
  let n = 0, lost = 0
  const bad = () => { for (let i = 0; i < 2; i++) { lost += 10; poll(++n, lost); vi.advanceTimersByTime(2000) } }
  const good = (polls: number) => { for (let i = 0; i < polls; i++) { poll(++n, lost); vi.advanceTimersByTime(2000) } }
  bad(); good(5)
  expect(reduce.mock.calls).toEqual([[true], [false]])
  bad()
  expect(reduce.mock.calls).toEqual([[true], [false], [true]])
  good(5)
  // Ten seconds clean is not enough the second time: it is held for thirty.
  expect(reduce.mock.calls).toHaveLength(3)
  good(9)
  expect(reduce.mock.calls).toHaveLength(3)
  good(1)
  expect(reduce.mock.calls).toEqual([[true], [false], [true], [false]])
})

it('brings the camera back on every paused connection together, because the uplink is shared', () => {
  const { priority, calls, connections } = setup(['a', 'b'])
  const both = (n: number, a: number, b: number) => {
    priority.update('a', connections.get('a')!, reports(n * 2000, n * 100, a), 'mic')
    priority.update('b', connections.get('b')!, reports(n * 2000, n * 100, b), 'mic')
  }
  both(1, 10, 10); both(2, 20, 20)
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[true]], [[true]]])
  // a is clean from here on; b keeps losing audio for six more polls.
  for (let n = 3; n <= 8; n++) { vi.advanceTimersByTime(2000); both(n, 20, 20 + 10 * (n - 2)) }
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[true]], [[true]]])
  for (let n = 9; n <= 13; n++) { vi.advanceTimersByTime(2000); both(n, 20, 80) }
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[true], [false]], [[true], [false]]])
})

it('keeps sending once the person chooses to, until the call ends', () => {
  const { priority, calls, changed, poll } = setup(['a', 'b'])
  poll(1, 0, 0.1); poll(2, 0, 0.1)
  priority.override()
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  const shown = changed.mock.calls.length
  poll(3, 0, 0.1); poll(4, 0, 0.1); poll(5, 40); poll(6, 80)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed.mock.calls).toHaveLength(shown)
  priority.clear()
  poll(7, 0, 0.1); poll(8, 0, 0.1); poll(9, 0, 0.1)
  expect(calls.get('a')!.mock.calls.at(-1)).toEqual([true])
})

it('is on unless the stored value is off', () => {
  const store = (value: string | undefined) => ({ get: () => value ?? null }) as never
  expect(loadSpeechPriority(store(undefined))).toBe(true)
  expect(loadSpeechPriority(store('on'))).toBe(true)
  expect(loadSpeechPriority(store('off'))).toBe(false)
  expect(loadSpeechPriority(store('garbage'))).toBe(true)
})
