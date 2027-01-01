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

/** Two seconds of polling is 100 packets at the expected fifty a second.
 *  `clear` names connections that never lose anything. */
function setup(keys = ['a'], clear: string[] = []) {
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
    for (const key of keys) priority.update(key, connections.get(key)!, reports(n * 2000, sent, clear.includes(key) ? 0 : lost, mic), 'mic')
  }
  poll(0, 0)
  return { priority, changed, reduce: calls.get(keys[0]!)!, calls, connections, poll }
}

/** One lossy connection among others, where a cut proves nothing. */
const inGroup = () => setup(['a', 'b'], ['b'])

it('reduces then pauses only the affected camera and recovers in steps on fresh reports', () => {
  const { priority, changed, reduce, calls, connections } = setup(['a', 'b'])
  const bystander = calls.get('b')!
  // Loss on one connection only: b reports clean, a does not.
  const split = (n: number, lost: number) => {
    priority.update('a', connections.get('a')!, reports(n * 2000, n * 100, lost), 'mic')
    priority.update('b', connections.get('b')!, reports(n * 2000, n * 100, 0), 'mic')
  }
  split(1, 0); split(2, 6)
  expect(reduce.mock.calls).toEqual([[false, 'low']])
  split(3, 12)
  expect(reduce).toHaveBeenLastCalledWith(true)
  expect(changed).toHaveBeenLastCalledWith('connection')
  vi.advanceTimersByTime(60_000)
  for (let i = 4; i <= 7; i++) split(i, 12)
  expect(reduce).toHaveBeenLastCalledWith(true)
  split(8, 12)
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
  expect(changed).toHaveBeenLastCalledWith(undefined)
  for (let i = 9; i <= 18; i++) split(i, 12)
  expect(reduce.mock.calls).toEqual([[false, 'low'], [true], [false, 'low'], [false, 'medium'], [false]])
  expect(bystander).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps a loss pause through mute and a new peer connection, and drops it when the connection closes', () => {
  const { priority, reduce, connections, poll, changed } = inGroup()
  poll(1, 10); poll(2, 20)
  expect(reduce.mock.calls).toEqual([[false, 'low'], [true]])
  // Muted: the watch stops and the encoder is released, the notice clears.
  priority.update('a', connections.get('a'), [], undefined)
  expect(reduce.mock.calls).toEqual([[false, 'low'], [true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  // Unmuted: paused again straight away, with no new loss needed.
  poll(3, 20)
  expect(reduce.mock.calls).toEqual([[false, 'low'], [true], [false], [true]])
  priority.forget('a')
  expect(reduce.mock.calls).toEqual([[false, 'low'], [true], [false], [true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
})

it('has no trigger across counter resets, missing streams or a gap in samples', () => {
  const { reduce, poll } = inGroup()
  poll(1, 8)
  poll(2, 1)
  poll(3, 9)
  poll(4, 17, 1, 'shared-sound')
  poll(5, 25, 1, 'shared-sound')
  poll(9, 57)
  poll(10, 65)
  expect(reduce.mock.calls).toEqual([[false, 'low']])
})

it('counts reports eight seconds apart, not repeated polls, as evidence', () => {
  const { poll, reduce } = inGroup()
  for (let i = 1; i <= 3; i++) {
    vi.advanceTimersByTime(8000)
    poll(i * 4, Math.min(2, i) * 30)
    poll(i * 4, Math.min(2, i) * 30)
  }
  expect(reduce.mock.calls).toEqual([[false, 'low'], [true]])
})

it('stops a failed trial immediately and requires twice as much clear speech next time', () => {
  const { poll, reduce, priority } = inGroup()
  poll(1, 5); poll(2, 10)
  for (let n = 3; n <= 7; n++) poll(n, 10)
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
  poll(8, 15)
  expect(priority.pause).toBe('connection')
  vi.advanceTimersByTime(20_000)
  for (let n = 9; n <= 17; n++) poll(n, 15)
  expect(reduce).toHaveBeenLastCalledWith(true)
  poll(18, 15)
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
})

it('protects the first window at the normal budget and forgets a stable trial', () => {
  for (const intervals of [15, 20]) {
    const { poll, priority } = inGroup()
    poll(1, 6); poll(2, 12)
    for (let i = 3; i <= intervals + 2; i++) poll(i, 12)
    poll(intervals + 3, 18)
    expect(priority.pause).toBe(intervals === 15 ? 'connection' : undefined)
  }
})

it('starts a new evidence window on a replacement connection', () => {
  const { priority, poll } = inGroup()
  poll(1, 6)
  for (let i = 2; i <= 6; i++) poll(i, 12)
  const peer = {}, reduce = vi.fn()
  priority.register(peer, reduce)
  for (let i = 0; i <= 4; i++) priority.update('a', peer, reports(i * 2000, i * 100, 0), 'mic')
  expect(reduce.mock.calls).toEqual([[true]])
  priority.update('a', peer, reports(10_000, 500, 0), 'mic')
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
})

it('requires a fresh run after repeated, missing, stale or reset reports and middling loss', () => {
  const { poll, priority, connections, reduce } = inGroup()
  poll(1, 5); poll(2, 10)
  for (let n = 3; n <= 6; n++) poll(n, 10)
  for (let n = 0; n < 10; n++) poll(6, 10)
  poll(7, 13) // 3% breaks the clean run
  for (let n = 8; n <= 11; n++) poll(n, 13)
  priority.update('a', connections.get('a'), [], 'mic')
  for (let n = 12; n <= 16; n++) poll(n, 13)
  poll(22, 13)
  for (let n = 23; n <= 26; n++) poll(n, 13)
  poll(27, 1)
  for (let n = 28; n <= 31; n++) poll(n, 1)
  expect(reduce).toHaveBeenLastCalledWith(true)
  poll(32, 1)
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
})

it('cannot speed up the recovery by polling more frequently', () => {
  const { poll, priority } = inGroup()
  poll(1, 6); poll(2, 12)
  for (let i = 1; i < 20; i++) poll(2 + i / 4, 12)
  expect(priority.pause).toBe('connection')
  poll(7, 12)
  expect(priority.pause).toBeUndefined()
})

// With one other person there is one connection to answer for, and a cut can
// be judged by what it did.
/** Reports on one connection, with the browser's bandwidth estimate. */
function two(room?: number) {
  const { priority, changed, reduce, connections } = setup()
  let lost = 0
  return { priority, changed, reduce, poll: (n: number, more: number, estimate = room) => priority.update('a', connections.get('a')!,
    [...reports(n * 2000, n * 100, lost += more), { type: 'candidate-pair', nominated: true, state: 'succeeded', availableOutgoingBitrate: estimate }], 'mic') }
}

const LOW = [false, 'low'], WHOLE = [false], PAUSED = [true]

it('gives two people the full picture back when a cut leaves the loss as it was', () => {
  const { reduce, changed, poll, priority } = two(4_000_000)
  for (let n = 1; n <= 4; n++) poll(n, 6)
  expect(reduce.mock.calls).toEqual([LOW, WHOLE])
  // The link loses the same few packets for the rest of the call.
  for (let n = 5; n <= 150; n++) poll(n, 5 + n % 3)
  expect(reduce.mock.calls).toEqual([LOW, WHOLE])
  expect(changed).not.toHaveBeenCalled()
  expect(priority.pause).toBeUndefined()
})

it('does not cut a settled picture for one gap', () => {
  const { reduce, poll } = two(4_000_000)
  for (let n = 1; n <= 100; n++) poll(n, n % 15 === 1 ? 15 : 0)
  expect(reduce).not.toHaveBeenCalled()
})

it('keeps a cut that clears the sound, steps back up, and cuts again at once', () => {
  const { reduce, poll } = two(860_000)
  poll(1, 8); poll(2, 8)
  for (let n = 3; n <= 7; n++) poll(n, 0)
  expect(reduce.mock.calls).toEqual([LOW, [false, 'medium']])
  for (let n = 8; n <= 12; n++) poll(n, 0)
  expect(reduce).toHaveBeenLastCalledWith(false)
  // The whole picture fills the link again: this is not a gap, and not left alone.
  poll(13, 8)
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
})

it('steps back up with the loss that a cut which helped left behind', () => {
  const { reduce, poll } = two(4_000_000)
  poll(1, 10); poll(2, 10)
  for (let n = 3; n <= 13; n++) poll(n, 3)
  expect(reduce.mock.calls).toEqual([LOW, [false, 'medium'], WHOLE])
})

it.each([[2, 140_000], [4, undefined]])('pauses for two people after %i bad reports where a reduced camera can still be in the way (estimate %s)', (bad, room) => {
  const { reduce, poll, priority } = two(room)
  for (let n = 1; n <= 7; n++) poll(n, 0)
  for (let n = 8; n < 8 + bad; n++) poll(n, 16)
  expect(reduce.mock.calls).toEqual([LOW, PAUSED])
  expect(priority.pause).toBe('connection')
  // Paused, the loss is gone: it stays paused for the clean run it needs.
  for (let n = 8 + bad; n < 12 + bad; n++) poll(n, 0)
  expect(priority.pause).toBe('connection')
  poll(12 + bad, 0)
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
})

it('goes by the estimate from before the cut, which a cut camera pulls down', () => {
  const { reduce, changed, poll } = two()
  poll(1, 6, 4_000_000); poll(2, 6, 4_000_000)
  for (let n = 3; n <= 8; n++) poll(n, 6, 200_000)
  expect(reduce.mock.calls).toEqual([LOW, WHOLE])
  expect(changed).not.toHaveBeenCalled()
})

it('does not wait for a second bad report on a tight link', () => {
  const { reduce, poll } = two(720_000)
  for (let n = 1; n <= 7; n++) poll(n, 0)
  poll(8, 8)
  expect(reduce.mock.calls).toEqual([LOW])
})

it('does not trust the estimate as a call begins, when it is low on every link', () => {
  const { reduce, changed, poll } = two()
  poll(1, 6, 380_000)
  expect(reduce).not.toHaveBeenCalled()
  poll(2, 6, 1_900_000)
  for (let n = 3; n <= 12; n++) poll(n, 6, 700_000)
  expect(reduce.mock.calls).toEqual([LOW, WHOLE])
  expect(changed).not.toHaveBeenCalled()
})

it('leaves the camera alone for an hour of steady loss after its one trial', () => {
  const { reduce, poll } = two(4_000_000)
  for (let n = 1; n <= 1800; n++) poll(n, [5, 3, 8, 6, 2, 7, 4][n % 7]!)
  expect(reduce.mock.calls).toEqual([LOW, WHOLE])
})

it('sends the camera again when even a pause does not help', () => {
  const { reduce, poll, priority } = two()
  for (let n = 1; n <= 6; n++) poll(n, 6)
  expect(reduce.mock.calls).toEqual([LOW, PAUSED, WHOLE])
  expect(priority.pause).toBeUndefined()
})

it('judges a cut without the first report, which reaches back to before it', () => {
  const { reduce, poll } = two(4_000_000)
  for (let n = 1; n <= 3; n++) poll(n, 16)
  poll(4, 0)
  expect(reduce.mock.calls).toEqual([LOW])
})

it('tries again once the loss has doubled for two reports', () => {
  const { reduce, poll } = two(4_000_000)
  for (let n = 1; n <= 10; n++) poll(n, 6)
  poll(11, 13); poll(12, 6)
  expect(reduce).toHaveBeenCalledTimes(2)
  poll(13, 13); poll(14, 13)
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
})

it('does not let a bad start excuse a link that fills up later', () => {
  const { reduce, poll } = two(4_000_000)
  for (let n = 1; n <= 8; n++) poll(n, 8)
  expect(reduce.mock.calls).toEqual([LOW, WHOLE])
  for (let n = 9; n <= 20; n++) poll(n, 0)
  // Ten is not twice eight, but eight is long gone.
  poll(21, 10); poll(22, 10)
  expect(reduce).toHaveBeenLastCalledWith(false, 'low')
})

it('forgets what an old connection showed, and not across a mute', () => {
  const { priority, connections } = setup()
  let lost = 0
  const poll = (link: object, n: number, from = 0) => priority.update('a', link, reports((n - from) * 2000, (n - from) * 100, lost += 6), 'mic')
  const first = connections.get('a')!
  for (let n = 1; n <= 6; n++) poll(first, n)
  const again = vi.fn(), next = {}
  priority.update('a', first, [], undefined)
  priority.register(first, again)
  // The same control is the same connection; a new control is a new one.
  lost = 0
  priority.register(next, again)
  for (let n = 10; n <= 12; n++) poll(next, n, 10)
  expect(again).toHaveBeenLastCalledWith(false, 'low')
})

it('judges a cut only by reports that follow one another', () => {
  const { reduce, poll, priority } = two(4_000_000)
  poll(1, 6); poll(2, 6); poll(3, 6)
  poll(11, 48) // sixteen seconds without a report
  poll(12, 0); poll(13, 0)
  expect(reduce.mock.calls).toEqual([LOW])
  expect(priority.pause).toBeUndefined()
})

it('keeps the cut for a forwarder, whose one connection carries a whole call', () => {
  const priority = new SpeechPriority(vi.fn(), false), link = {}, reduce = vi.fn()
  priority.register(link, reduce)
  for (let n = 0; n <= 10; n++) priority.update('a', link, reports(n * 2000, n * 100, n * 6), 'mic')
  expect(reduce.mock.calls).toEqual([LOW, PAUSED])
})

it('keeps the cut in a group, where one connection cannot show whose loss it is', () => {
  const { reduce, poll } = inGroup()
  for (let n = 1; n <= 6; n++) poll(n, n * 6)
  expect(reduce.mock.calls).toEqual([[false, 'low'], [true]])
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
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[false, 'low'], [true]], [[false, 'low'], [true]]])
  priority.override()
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[false, 'low'], [true], [false]], [[false, 'low'], [true], [false]]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  for (let n = 3; n <= 9; n++) both(n, 20 + 20 * (n - 2))
  expect([...calls.values()].map(r => r.mock.calls)).toEqual([[[false, 'low'], [true], [false]], [[false, 'low'], [true], [false]]])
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

it('pauses the camera for everyone once every connection sends twice its floor target for two polls', () => {
  const { priority, calls, changed, poll } = uplink(['a', 'b'])
  // The first report is the baseline; two intervals follow it.
  for (let n = 1; n <= 2; n++) poll(n, () => 30_000)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
  poll(3, () => 30_000)
  for (const reduce of calls.values()) expect(reduce.mock.calls).toEqual([[true]])
  expect(changed).toHaveBeenLastCalledWith('uplink')
  // A connection opened later starts paused: the uplink is the same.
  const later = vi.fn(), connection = {}
  priority.register(connection, later)
  priority.update('c', connection, reports(12_000, 600, 0), 'mic', 'cam')
  expect(later.mock.calls).toEqual([[true]])
  // Only one camera starts at a time. A connection without reports stays protected.
  for (let n = 4; n <= 8; n++) { vi.advanceTimersByTime(2000); poll(n, () => 2_000_000) }
  expect(calls.get('a')).toHaveBeenLastCalledWith(false, 'low')
  expect(calls.get('b')).toHaveBeenLastCalledWith(true)
  expect(priority.pausedKeys).toEqual(['b', 'c'])
  for (let n = 9; n <= 13; n++) { vi.advanceTimersByTime(2000); poll(n, () => 2_000_000) }
  expect(calls.get('b')).toHaveBeenLastCalledWith(false, 'low')
  expect(priority.pausedKeys).toEqual(['c'])
  priority.forget('c')
  expect(priority.pause).toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
})

it('cannot carry an apparent uplink pause from partial teardown into another call', () => {
  const { priority, poll, calls } = uplink(['a', 'b'])
  for (let n = 1; n <= 4; n++) poll(n, key => key === 'a' ? 300_000 : 30_000)
  priority.clear()
  poll(5, () => 300_000)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
  expect(priority.pause).toBeUndefined()
})

it('leaves the camera alone at the floor while it sends within twice its target', () => {
  const { calls, changed, poll } = uplink(['a', 'b'])
  // 56 kbit/s against 30 kbit/s: starved of bandwidth, but the link carries what it sends.
  for (let n = 1; n <= 20; n++) poll(n, () => 30_000, () => n * 14_000)
  for (const reduce of calls.values()) expect(reduce).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('needs two polls in a row over twice the target', () => {
  const { reduce, poll } = uplink(['a'])
  const sent = [5000, 20_000, 10_000, 20_000, 10_000, 20_000, 20_000]
  const total = (n: number) => sent.slice(0, n).reduce((sum, bytes) => sum + bytes, 0)
  // Loud polls each followed by one at 40 kbit/s, then one loud poll: not yet.
  for (let n = 1; n <= 6; n++) poll(n, () => 30_000, () => total(n))
  expect(reduce).not.toHaveBeenCalled()
  poll(7, () => 30_000, () => total(7))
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
  for (const n of [1, 2, 2, 2]) repeated.poll(n, () => 30_000)
  expect(repeated.reduce).not.toHaveBeenCalled()
  // A counter reset starts the count again.
  repeated.poll(3, () => 30_000, () => 1000)
  repeated.poll(4, () => 30_000, () => 1000 + 20_000)
  expect(repeated.reduce).not.toHaveBeenCalled()
  repeated.poll(5, () => 30_000, () => 1000 + 2 * 20_000)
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

it('clears both loss and uplink notices while muted', () => {
  const { priority, calls, connections, changed } = uplink(['a', 'b'])
  const step = (n: number, lostA: number) => {
    priority.update('a', connections.get('a')!, [...reports(n * 2000, n * 100, lostA), ...camera(n * 2000, n * 20_000, 300_000)], 'mic', 'cam')
    priority.update('b', connections.get('b')!, [...reports(n * 2000, n * 100, 0), ...camera(n * 2000, n * 20_000, n >= 4 ? 30_000 : 300_000)], 'mic', 'cam')
  }
  for (let n = 1; n <= 7; n++) step(n, (n - 1) * 10)
  expect(changed).toHaveBeenLastCalledWith('uplink')
  // No notice when no camera is paused.
  for (const key of ['a', 'b']) priority.update(key, connections.get(key), [], undefined)
  for (const reduce of calls.values()) expect(reduce.mock.calls.at(-1)).toEqual([false])
  expect(changed).toHaveBeenLastCalledWith(undefined)
})

it('counts connections already paused for loss as paused, and says the uplink is the reason', () => {
  const { priority, calls, connections, changed } = uplink(['a', 'b'])
  const step = (n: number, lostA: number) => {
    priority.update('a', connections.get('a')!, [...reports(n * 2000, n * 100, lostA), ...camera(n * 2000, n * 20_000, 300_000)], 'mic', 'cam')
    // b's camera reaches the floor only after a has been paused for loss.
    priority.update('b', connections.get('b')!, [...reports(n * 2000, n * 100, 0), ...camera(n * 2000, n * 20_000, n >= 4 ? 30_000 : 300_000)], 'mic', 'cam')
  }
  step(1, 0); step(2, 10); step(3, 20); step(4, 30)
  expect(calls.get('a')!.mock.calls).toEqual([[false, 'low'], [true]])
  expect(calls.get('b')).not.toHaveBeenCalled()
  expect(changed).toHaveBeenLastCalledWith('connection')
  step(5, 40)
  expect(calls.get('a')!.mock.calls).toEqual([[false, 'low'], [true]])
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

// A processor-bound camera can degrade well before the microphone starts
// falling behind. Check the actual per-connection limits, including on mute.
function encoderReports(n: number, reason: string | undefined, track = 'cam', encoded = n * 30) {
  const rows = camera(n * 2000, n * 20_000, 300_000, track)
  return [rows[0]!, { ...rows[1]!, framesEncoded: encoded, qualityLimitationReason: reason }]
}

it('eases just the busy camera before speech breaks up and restores it in steps', () => {
  const { priority, changed, connections, calls } = setup(['a', 'b'])
  const busy = calls.get('a')!
  const update = (n: number, reason: string) => {
    for (const key of ['a', 'b']) {
      priority.update(key, connections.get(key), [
        ...reports(n * 2000, n * 100, 0), ...encoderReports(n, key === 'a' ? reason : 'bandwidth'),
      ], 'mic', 'cam')
    }
  }
  update(0, 'cpu'); update(1, 'cpu'); update(1, 'cpu')
  expect(busy).not.toHaveBeenCalled()
  update(2, 'cpu')
  expect(busy.mock.calls).toEqual([[false, 'medium']])
  for (let n = 3; n <= 10; n++) update(n, 'cpu')
  expect(busy.mock.calls).toEqual([[false, 'medium'], [false, 'low']])
  for (let n = 11; n <= 39; n++) update(n, 'none')
  expect(busy).toHaveBeenCalledTimes(2)
  for (let n = 40; n <= 73; n++) update(n, 'none')
  expect(busy.mock.calls).toEqual([[false, 'medium'], [false, 'low'], [false, 'medium'], [false]])
  expect(calls.get('b')).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('ignores screen shares, frozen counters, gaps and missing CPU stats, and respects mute and override', () => {
  const { priority, reduce, connections } = setup()
  const pc = connections.get('a')!
  const send = (n: number, reason?: string, track = 'cam', frames?: number) =>
    priority.update('a', pc, encoderReports(n, reason, track, frames), undefined, 'cam')
  for (let n = 0; n < 6; n++) send(n, 'cpu', 'screen')
  for (let n = 6; n < 10; n++) send(n, 'cpu', 'cam', 120)
  send(10); send(11, 'other'); send(12, 'cpu'); send(13, 'cpu'); send(45, 'cpu')
  expect(reduce).not.toHaveBeenCalled()
  send(46, 'cpu'); send(47, 'cpu')
  expect(reduce.mock.calls).toEqual([[false, 'medium']])
  send(80, 'none')
  expect(reduce).toHaveBeenCalledTimes(1)
  priority.override()
  for (let n = 81; n < 90; n++) send(n, 'cpu')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false]])
})

it('does not let CPU pressure weaken the speech limit or affect a forwarded screen', () => {
  const { priority, reduce, connections } = setup(['a', 'b'])
  const peer = connections.get('a')!
  const publisher = new SpeechPriority(vi.fn(), false), control = vi.fn()
  publisher.register(peer, control)
  for (let n = 0; n < 4; n++) {
    const video = encoderReports(n, 'cpu')
    publisher.update('a', peer, [...reports(n * 2000, n * 100, 0), ...video], 'mic', 'cam')
    priority.update('a', peer, [...reports(n * 2000, n * 100, Math.max(0, n - 1) * 6), ...video], 'mic', 'cam')
  }
  expect(reduce.mock.calls).toEqual([[false, 'low'], [true]])
  expect(control).not.toHaveBeenCalled()
  priority.clear()
  expect(reduce).toHaveBeenLastCalledWith(false)
})

it('keeps CPU caps without extra calls across mute, unmute and live mic replacement', () => {
  const { priority, reduce, connections, changed } = inGroup()
  const pc = connections.get('a')!
  const step = (n: number, lost: number, reason: string, mic: string | null = 'mic') => {
    const audio = mic ? reports(n * 2000, n * 100, lost, mic) : []
    priority.update('a', pc, [...audio, ...encoderReports(n, reason)], mic ?? undefined, 'cam')
  }
  step(0, 0, 'cpu'); step(1, 0, 'cpu'); step(2, 0, 'cpu')
  expect(reduce.mock.calls).toEqual([[false, 'medium']])
  // Mute, unmute and replace the live microphone while only the CPU cap applies.
  step(3, 0, 'cpu', null)
  step(4, 0, 'cpu', 'mic-2')
  step(5, 0, 'cpu', 'mic-3')
  expect(reduce.mock.calls).toEqual([[false, 'medium']])
  // Speech pressure tightens to low; mute relaxes straight back to the CPU cap
  // and unmute tightens again with a single call each time.
  step(6, 10, 'none', 'mic-3')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false, 'low']])
  step(7, 10, 'none', null)
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false, 'low'], [false, 'medium']])
  step(8, 10, 'none', 'mic-4')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false, 'low'], [false, 'medium'], [false, 'low']])
  // Replacing the live microphone after a bad report keeps low with no release
  // and resets loss samples so the next bad report does not pause at once.
  step(9, 20, 'none', 'mic-4')
  step(10, 20, 'none', 'mic-5')
  step(11, 30, 'none', 'mic-5')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false, 'low'], [false, 'medium'], [false, 'low']])
  expect(changed).not.toHaveBeenCalled()
})

it('keeps a loss pause across live mic replacement and unpauses once onto a CPU cap on mute', () => {
  const { priority, reduce, connections, changed } = inGroup()
  const pc = connections.get('a')!
  const step = (n: number, lost: number, reason: string, mic: string | null = 'mic') => {
    const audio = mic ? reports(n * 2000, n * 100, lost, mic) : []
    priority.update('a', pc, [...audio, ...encoderReports(n, reason)], mic ?? undefined, 'cam')
  }
  step(0, 0, 'cpu'); step(1, 0, 'cpu'); step(2, 0, 'cpu')
  step(3, 10, 'none'); step(4, 20, 'none')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false, 'low'], [true]])
  expect(changed).toHaveBeenLastCalledWith('connection')
  const notices = changed.mock.calls.length
  // Four clean polls, then a live mic replacement: stays paused with no calls
  // and needs a fresh clean window before resuming.
  for (let n = 5; n <= 8; n++) step(n, 20, 'none')
  step(9, 20, 'none', 'mic-2')
  step(10, 20, 'none', 'mic-2')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false, 'low'], [true]])
  expect(changed).toHaveBeenCalledTimes(notices)
  expect(priority.pause).toBe('connection')
  // Muting unpauses once straight onto the CPU cap; unmuting pauses once.
  step(11, 20, 'none', null)
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false, 'low'], [true], [false, 'medium']])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  step(12, 20, 'none', 'mic-3')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false, 'low'], [true], [false, 'medium'], [true]])
  expect(changed).toHaveBeenLastCalledWith('connection')
})

it('clears a busy timer on mic change, avoids peer flicker, and still releases on link replacement', () => {
  const { priority, calls, connections, changed } = setup(['a', 'b'])
  const a = calls.get('a')!, b = calls.get('b')!
  let sent = 0
  const send = (key: string, n: number, packets: number, reason: string, mic: string | null = 'mic') => {
    const audio = mic ? reports(n * 2000, packets, 0, mic) : []
    priority.update(key, connections.get(key)!, [...audio, ...encoderReports(n, reason)], mic ?? undefined, 'cam')
  }
  for (let n = 0; n <= 2; n++) {
    sent = n * 100
    send('a', n, sent, 'cpu')
    send('b', n, sent, 'none')
  }
  expect(a.mock.calls).toEqual([[false, 'medium']])
  expect(b).not.toHaveBeenCalled()
  // Two slow polls pause both cameras for device load.
  for (const n of [3, 4]) {
    sent += 10
    send('a', n, sent, 'none')
    send('b', n, sent, 'none')
  }
  expect(a.mock.calls).toEqual([[false, 'medium'], [true]])
  expect(b.mock.calls).toEqual([[true]])
  expect(changed).toHaveBeenLastCalledWith('device')
  expect(vi.getTimerCount()).toBe(2)
  // Replacing the live mic on a while b is still busy keeps a paused with no flicker.
  send('a', 5, sent + 100, 'none', 'mic-2')
  expect(a.mock.calls).toEqual([[false, 'medium'], [true]])
  expect(b.mock.calls).toEqual([[true]])
  expect(vi.getTimerCount()).toBe(1)
  // Muting b clears the remaining busy timer and restores a straight onto its CPU cap.
  send('b', 5, sent + 100, 'none', null)
  expect(a.mock.calls).toEqual([[false, 'medium'], [true], [false, 'medium']])
  expect(b.mock.calls).toEqual([[true], [false]])
  expect(changed).toHaveBeenLastCalledWith(undefined)
  expect(vi.getTimerCount()).toBe(0)
  vi.advanceTimersByTime(12_000)
  expect(a.mock.calls).toHaveLength(3)
  expect(b.mock.calls).toHaveLength(2)
  // Replacing the connection still releases the old handle and starts a fresh encoder.
  const next = {}, nextReduce = vi.fn()
  priority.register(next, nextReduce)
  priority.update('a', next, encoderReports(6, 'cpu'), 'mic-2', 'cam')
  expect(a.mock.calls).toEqual([[false, 'medium'], [true], [false, 'medium'], [false]])
  expect(nextReduce).not.toHaveBeenCalled()
})

it('resets the CPU limit when the camera changes after missing stats', () => {
  const { priority, reduce, connections } = setup()
  const pc = connections.get('a')!
  const send = (stats: ReturnType<typeof encoderReports>, track: string) =>
    priority.update('a', pc, stats, undefined, track)
  for (let n = 0; n <= 2; n++) send(encoderReports(n, 'cpu', 'cam-1'), 'cam-1')
  expect(reduce.mock.calls).toEqual([[false, 'medium']])
  // Missing stats for the same camera keep the limit.
  send([], 'cam-1')
  expect(reduce.mock.calls).toEqual([[false, 'medium']])
  // Switching camera after missing stats drops the old limit and starts fresh.
  send(encoderReports(4, 'cpu', 'cam-2'), 'cam-2')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false]])
  send(encoderReports(5, 'cpu', 'cam-2'), 'cam-2')
  expect(reduce).toHaveBeenCalledTimes(2)
  send(encoderReports(6, 'cpu', 'cam-2'), 'cam-2')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false], [false, 'medium']])
  // Switching camera even while stats are still missing also drops the limit.
  send([], 'cam-2')
  send([], 'cam-3')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false], [false, 'medium'], [false]])
})

it('requires two advancing intervals as well as 4 s before cutting for CPU, and recovers cleanly', () => {
  const { priority, reduce, connections } = setup()
  const pc = connections.get('a')!
  const send = (at: number, reason: string | undefined, frames: number, track = 'cam') => {
    const rows = camera(at, frames * 1000, 300_000, track)
    priority.update('a', pc, [rows[0]!, { ...rows[1]!, framesEncoded: frames, qualityLimitationReason: reason }], undefined, track)
  }
  // One delayed 5 s poll is only a single advancing interval, not two.
  send(0, 'cpu', 30)
  send(5_000, 'cpu', 105)
  send(5_000, 'cpu', 105)
  expect(reduce).not.toHaveBeenCalled()
  // A frozen frame resets the interval count so the next delayed poll still cannot cut.
  send(7_000, 'cpu', 105)
  send(12_000, 'cpu', 180)
  expect(reduce).not.toHaveBeenCalled()
  send(14_000, 'cpu', 210)
  expect(reduce.mock.calls).toEqual([[false, 'medium']])
  // Two short advancing intervals under 4 s on a fresh camera wait until 4 s have elapsed.
  send(16_000, 'cpu', 30, 'cam-2')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false]])
  send(17_500, 'cpu', 60, 'cam-2')
  send(19_000, 'cpu', 90, 'cam-2')
  expect(reduce).toHaveBeenCalledTimes(2)
  send(20_500, 'cpu', 120, 'cam-2')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false], [false, 'medium']])
  // Recovery needs a continuous 60 s clean run; missing stats reset it.
  send(22_500, 'none', 150, 'cam-2')
  for (let i = 1; i <= 20; i++) send(22_500 + i * 2000, 'none', 150 + i * 30, 'cam-2')
  priority.update('a', pc, [], undefined, 'cam-2')
  send(66_500, 'none', 800, 'cam-2')
  for (let i = 1; i <= 29; i++) send(66_500 + i * 2000, 'none', 800 + i * 30, 'cam-2')
  expect(reduce).toHaveBeenCalledTimes(3)
  send(66_500 + 30 * 2000, 'none', 800 + 30 * 30, 'cam-2')
  expect(reduce.mock.calls).toEqual([[false, 'medium'], [false], [false, 'medium'], [false]])
})
