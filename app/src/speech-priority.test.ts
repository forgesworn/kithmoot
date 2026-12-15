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

it('stops one camera after two fresh bad intervals and keeps it stopped for the call', () => {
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
  // A clean minute does not bring it back, nor does a stall in the reports.
  for (let i = 4; i <= 40; i++) { vi.advanceTimersByTime(2000); split(i, 12) }
  vi.advanceTimersByTime(60_000)
  expect(reduce.mock.calls).toEqual([[true]])
  expect(changed).toHaveBeenLastCalledWith('connection')
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps a loss pause through mute and a new peer connection, and drops it when the connection closes', () => {
  const { priority, reduce, connections, poll, changed } = setup()
  poll(1, 10); poll(2, 20)
  expect(reduce.mock.calls).toEqual([[true]])
  // Muted: the watch stops and the encoder is released, the notice stays.
  priority.update('a', connections.get('a'), [], undefined)
  expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith('connection')
  // Unmuted: paused again straight away, with no new loss needed.
  poll(3, 20)
  expect(reduce.mock.calls).toEqual([[true], [false], [true]])
  priority.forget('a')
  expect(reduce.mock.calls).toEqual([[true], [false], [true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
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

it('counts reports eight seconds apart, not repeated polls, as evidence', () => {
  const { poll, reduce } = setup()
  for (let i = 1; i <= 3; i++) {
    vi.advanceTimersByTime(8000)
    poll(i * 4, Math.min(2, i) * 30)
    poll(i * 4, Math.min(2, i) * 30)
  }
  expect(reduce.mock.calls).toEqual([[true]])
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

it('holds a busy pause longer each time it has to be applied again soon after it lifted', () => {
  const { calls, poll } = setup()
  const reduce = calls.get('a')!
  let n = 0
  const run = (polls: number, rate: number) => { for (let i = 0; i < polls; i++) { poll(++n, 0, rate); vi.advanceTimersByTime(2000) } }
  run(2, 0.1); run(5, 1)
  expect(reduce.mock.calls).toEqual([[true], [false]])
  run(2, 0.1)
  expect(reduce.mock.calls).toEqual([[true], [false], [true]])
  // Ten seconds clean is not enough the second time: it is held for thirty.
  run(5, 1)
  expect(reduce.mock.calls).toHaveLength(3)
  run(9, 1)
  expect(reduce.mock.calls).toHaveLength(3)
  run(1, 1)
  expect(reduce.mock.calls).toEqual([[true], [false], [true], [false]])
})

it('resumes every loss-paused camera together on Show camera anyway, and does not pause again', () => {
  const { priority, calls, connections, changed } = setup(['a', 'b'])
  const both = (n: number, lost: number) => {
    for (const key of ['a', 'b']) priority.update(key, connections.get(key)!, reports(n * 2000, n * 100, lost), 'mic')
  }
  both(1, 10); both(2, 20)
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[true]], [[true]]])
  priority.override()
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[true], [false]], [[true], [false]]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  for (let n = 3; n <= 9; n++) both(n, 20 + 20 * (n - 2))
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[true], [false]], [[true], [false]]])
  priority.clear()
  for (let n = 10; n <= 12; n++) both(n, 200 + 20 * n)
  expect(calls.get('a')!.mock.calls.at(-1)).toEqual([true])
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

/** The camera's encoding on one connection: `bytes` sent so far, at `target`. */
function camera(timestamp: number, bytes: number, target: number, track = 'cam') {
  return [
    { type: 'media-source', id: 'video-source', kind: 'video', trackIdentifier: track },
    { type: 'outbound-rtp', kind: 'video', mediaSourceId: 'video-source', id: 'video-out', bytesSent: bytes, targetBitrate: target, timestamp },
  ]
}

/** Polls every connection with clean microphone reports and the given camera
 *  target. By default each camera sends 80 kbit/s: against a 30 kbit/s target,
 *  more than twice what the link was judged able to carry. */
function uplink(keys: string[]) {
  const s = setup(keys)
  const poll = (n: number, target: (key: string) => number, bytes = (_key: string) => n * 20_000, track = 'cam') => {
    for (const key of keys) {
      s.priority.update(key, s.connections.get(key)!, [...reports(n * 2000, n * 100, 0), ...camera(n * 2000, bytes(key), target(key), track)], 'mic', 'cam')
    }
  }
  return { ...s, poll }
}

it('pauses the camera for everyone once every connection sends twice its floor target for four polls', () => {
  const { priority, calls, changed, poll } = uplink(['a', 'b'])
  // The first report is the baseline; four intervals follow it.
  for (let n = 1; n <= 4; n++) poll(n, () => 30_000)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
  poll(5, () => 30_000)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true]])
  expect(changed).toHaveBeenLastCalledWith('uplink')
  // A connection opened later starts paused: the uplink is the same.
  const later = vi.fn(), connection = {}
  priority.register(connection, later)
  priority.update('c', connection, reports(12_000, 600, 0), 'mic', 'cam')
  expect(later.mock.calls).toEqual([[true]])
  // It holds for the call, whatever the targets do next.
  for (let n = 6; n <= 30; n++) poll(n, () => 2_000_000)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true]])
  expect(vi.getTimerCount()).toBe(0)
})

it('leaves the camera alone at the floor while it sends within twice its target', () => {
  const { calls, changed, poll } = uplink(['a', 'b'])
  // 56 kbit/s against 30 kbit/s: starved of bandwidth, but the link carries what it sends.
  for (let n = 1; n <= 20; n++) poll(n, () => 30_000, () => n * 14_000)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('needs four polls in a row over twice the target', () => {
  const { reduce, poll } = uplink(['a'])
  const sent = [5000, 20_000, 20_000, 20_000, 10_000, 20_000, 20_000, 20_000, 20_000]
  const total = (n: number) => sent.slice(0, n).reduce((sum, bytes) => sum + bytes, 0)
  // Three loud polls, one at 40 kbit/s, then three more: not yet.
  for (let n = 1; n <= 8; n++) poll(n, () => 30_000, () => total(n))
  expect(reduce).not.toHaveBeenCalled()
  poll(9, () => 30_000, () => total(9))
  expect(reduce.mock.calls).toEqual([[true]])
})

it('leaves the camera alone while any connection carries it above the floor', () => {
  const { calls, changed, poll } = uplink(['a', 'b'])
  for (let n = 1; n <= 10; n++) poll(n, key => key === 'a' ? 30_000 : 41_000)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('counts only a camera that is sending, on fresh reports, and never a screen share', () => {
  const stalled = uplink(['a'])
  // Bytes not moving: an encoder switched off uses none of the uplink.
  for (let n = 1; n <= 8; n++) stalled.poll(n, () => 30_000, () => 5000)
  expect(stalled.reduce).not.toHaveBeenCalled()
  const share = uplink(['a'])
  for (let n = 1; n <= 8; n++) share.poll(n, () => 30_000, undefined, 'screen')
  expect(share.reduce).not.toHaveBeenCalled()
  const repeated = uplink(['a'])
  // The same report again is one poll, not several.
  for (const n of [1, 2, 3, 4, 4, 4]) repeated.poll(n, () => 30_000)
  expect(repeated.reduce).not.toHaveBeenCalled()
  // A counter reset starts the count again.
  repeated.poll(5, () => 30_000, () => 1000)
  for (let n = 6; n <= 8; n++) repeated.poll(n, () => 30_000, () => 1000 + (n - 5) * 20_000)
  expect(repeated.reduce).not.toHaveBeenCalled()
  repeated.poll(9, () => 30_000, () => 1000 + 4 * 20_000)
  expect(repeated.reduce.mock.calls).toEqual([[true]])
})

it('waits while any connection that is not paused is not sending the camera', () => {
  const { calls, changed, poll } = uplink(['a', 'b', 'c'])
  // a and b send loudly at the floor; c's camera sends nothing, so the uplink is unproven.
  for (let n = 1; n <= 12; n++) poll(n, () => 30_000, key => key === 'c' ? 5000 : n * 20_000)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('sends the camera while muted with no uplink note, and pauses it again on unmute', () => {
  const { priority, calls, connections, changed, poll } = uplink(['a', 'b'])
  for (let n = 1; n <= 5; n++) poll(n, () => 30_000)
  expect(changed).toHaveBeenLastCalledWith('uplink')
  // Muted: the encoders are released, so the note no longer says the camera is paused.
  for (const key of ['a', 'b']) priority.update(key, connections.get(key), [], undefined)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  // Unmuted on a healthy target: paused again straight away, and said so.
  poll(6, () => 2_000_000)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false], [true]])
  expect(changed).toHaveBeenLastCalledWith('uplink')
})

it('falls back to the loss note while muted when a connection was paused for loss first', () => {
  const { priority, calls, connections, changed } = uplink(['a', 'b'])
  const step = (n: number, lostA: number) => {
    priority.update('a', connections.get('a')!, [...reports(n * 2000, n * 100, lostA), ...camera(n * 2000, n * 20_000, 300_000)], 'mic', 'cam')
    priority.update('b', connections.get('b')!, [...reports(n * 2000, n * 100, 0), ...camera(n * 2000, n * 20_000, n >= 4 ? 30_000 : 300_000)], 'mic', 'cam')
  }
  for (let n = 1; n <= 7; n++) step(n, (n - 1) * 10)
  expect(changed).toHaveBeenLastCalledWith('uplink')
  // Muted: nothing is paused, but the loss note stays through mute as it always has.
  for (const key of ['a', 'b']) priority.update(key, connections.get(key), [], undefined)
  for (const reduce of calls.values()) expect(reduce.mock.calls.at(-1)).toEqual([false])
  expect(changed).toHaveBeenLastCalledWith('connection')
})

it('counts connections already paused for loss as paused, and says the uplink is the reason', () => {
  const { priority, calls, connections, changed } = uplink(['a', 'b'])
  const step = (n: number, lostA: number) => {
    priority.update('a', connections.get('a')!, [...reports(n * 2000, n * 100, lostA), ...camera(n * 2000, n * 20_000, 300_000)], 'mic', 'cam')
    // b's camera reaches the floor only after a has been paused for loss.
    priority.update('b', connections.get('b')!, [...reports(n * 2000, n * 100, 0), ...camera(n * 2000, n * 20_000, n >= 4 ? 30_000 : 300_000)], 'mic', 'cam')
  }
  step(1, 0); step(2, 10); step(3, 20); step(4, 30)
  expect(calls.get('a')!.mock.calls).toEqual([[true]])
  expect(calls.get('b')).not.toHaveBeenCalled()
  expect(changed).toHaveBeenLastCalledWith('connection')
  step(5, 40); step(6, 50)
  expect(calls.get('b')).not.toHaveBeenCalled()
  step(7, 60)
  expect(calls.get('a')!.mock.calls).toEqual([[true]])
  expect(calls.get('b')!.mock.calls).toEqual([[true]])
  expect(changed).toHaveBeenLastCalledWith('uplink')
})

it('lifts the uplink pause on Show camera anyway, and only a new call can bring it back', () => {
  const { priority, calls, changed, poll } = uplink(['a', 'b'])
  for (let n = 1; n <= 5; n++) poll(n, () => 30_000)
  priority.override()
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  for (let n = 6; n <= 14; n++) poll(n, () => 30_000)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true], [false]])
  priority.clear()
  for (let n = 15; n <= 19; n++) poll(n, () => 30_000)
  for (const reduce of calls.values()) expect(reduce.mock.calls.at(-1)).toEqual([true])
  expect(changed).toHaveBeenLastCalledWith('uplink')
})
