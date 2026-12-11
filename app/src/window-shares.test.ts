import { afterEach, expect, test, vi } from 'vitest'
import { WindowShares } from './window-shares.js'

const INTERVAL = 1000 / 24

class FakeTrack extends EventTarget {
  readyState: 'live' | 'ended' = 'live'
  muted = false
  surface = 'window'
  requestFrame = vi.fn()
  getSettings() { return { displaySurface: this.surface } }
  stop() { this.readyState = 'ended' }
}

class FakeVideo {
  muted = false
  playsInline = false
  srcObject: unknown = null
  readyState = 4
  videoWidth = 640
  videoHeight = 360
  /** Frames delivered, as Chromium's counter reports them; 0 where a browser does not count. */
  counted = 0
  counts = true
  callbacks = new Map<number, () => void>()
  handles = 0
  play = vi.fn(async () => {})
  requestVideoFrameCallback?: (callback: () => void) => number = callback => { this.callbacks.set(++this.handles, callback); return this.handles }
  cancelVideoFrameCallback = (handle: number) => { this.callbacks.delete(handle) }
  getVideoPlaybackQuality() { return { totalVideoFrames: this.counts ? this.counted : 0 } }
  /** A new frame reaches the element, and its callbacks run; `counted` false when the count already moved. */
  deliver(counted = true) {
    if (counted) this.counted++
    const callbacks = [...this.callbacks.values()]
    this.callbacks.clear()
    for (const callback of callbacks) callback()
  }
}

const shares: WindowShares[] = []

afterEach(() => {
  for (const share of shares.splice(0)) share.track.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function setup(video: Partial<FakeVideo> = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] })
  const context = { fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }
  const output = new FakeTrack()
  const videos: FakeVideo[] = []
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag === 'canvas') return { width: 0, height: 0, getContext: () => context, captureStream: () => ({ getVideoTracks: () => [output] }) }
      const element = Object.assign(new FakeVideo(), video)
      videos.push(element)
      return element
    },
  })
  vi.stubGlobal('MediaStream', class { constructor(readonly tracks: unknown[]) {} })
  vi.stubGlobal('HTMLMediaElement', { HAVE_CURRENT_DATA: 2 })
  const redaction = {
    hidden: false,
    boxes: false,
    paints: new Set<() => void>(),
    changes: new Set<() => void>(),
    anyOn() { return this.boxes },
    onPaint(paint: () => void) { this.paints.add(paint); return () => this.paints.delete(paint) },
    onChange(listener: () => void) { this.changes.add(listener); return () => this.changes.delete(listener) },
  }
  const share = new WindowShares(redaction, () => {}, true)
  shares.push(share)
  const add = (id = 'one') => {
    const track = new FakeTrack()
    expect(share.add({ id, track: track as unknown as MediaStreamTrack })).toBe(true)
    return { track, video: videos.at(-1)! }
  }
  /** Paints so far, and how many window pictures they drew. */
  const paints = () => context.fillRect.mock.calls.length
  const draws = () => context.drawImage.mock.calls.length
  const change = () => { for (const listener of redaction.changes) listener() }
  return { share, add, context, output, redaction, paints, draws, change, videos }
}

test('a window\'s new frame goes out at once, and a burst of frames waits for the next turn', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const before = f.paints()
  f.output.requestFrame.mockClear()
  video.deliver()
  expect(f.paints()).toBe(before + 1)
  expect(f.output.requestFrame).toHaveBeenCalledTimes(1)
  // Three more frames straight after: one more paint, of the newest, once a turn is free.
  vi.advanceTimersByTime(5); video.deliver()
  vi.advanceTimersByTime(5); video.deliver()
  vi.advanceTimersByTime(5); video.deliver()
  expect(f.paints()).toBe(before + 1)
  vi.advanceTimersByTime(INTERVAL - 15)
  expect(f.paints()).toBe(before + 2)
  expect(f.draws()).toBeGreaterThan(0)
})

test('frames arriving at 24 or 60 a second go out at 24, with no repeats in between', () => {
  for (const rate of [24, 60]) {
    const f = setup()
    const { video } = f.add()
    vi.advanceTimersByTime(INTERVAL * 3)
    const before = f.paints()
    for (let i = 0; i < rate; i++) { vi.advanceTimersByTime(1000 / rate); video.deliver() }
    expect(f.paints() - before).toBeGreaterThanOrEqual(23)
    expect(f.paints() - before).toBeLessThanOrEqual(25)
    f.share.track.stop(); shares.length = 0
    vi.useRealTimers(); vi.unstubAllGlobals()
  }
})

test('a still picture is repeated at the old rate, and the next new frame does not wait for it', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const before = f.paints()
  vi.advanceTimersByTime(1000)
  expect(f.paints() - before).toBeGreaterThanOrEqual(23)
  expect(f.paints() - before).toBeLessThanOrEqual(25)
  // Just after a repeat, a new frame still goes at once.
  const last = f.paints()
  while (f.paints() === last) vi.advanceTimersByTime(1)
  const atRepeat = f.paints()
  video.deliver()
  expect(f.paints()).toBe(atRepeat + 1)
})

test('without frame callbacks, the tick paints each new frame the browser counts, at the old rate', () => {
  const f = setup({ requestVideoFrameCallback: undefined })
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const before = f.paints()
  for (let i = 0; i < 60; i++) { vi.advanceTimersByTime(1000 / 60); video.counted++ }
  expect(f.paints() - before).toBeGreaterThanOrEqual(23)
  expect(f.paints() - before).toBeLessThanOrEqual(25)
})

test('with neither callbacks nor a frame count, the share repaints at the old rate as before', () => {
  const f = setup({ requestVideoFrameCallback: undefined, counts: false })
  f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const before = f.paints()
  vi.advanceTimersByTime(1000)
  expect(f.paints() - before).toBeGreaterThanOrEqual(23)
  expect(f.paints() - before).toBeLessThanOrEqual(25)
})

test('hiding the share or switching a box on covers it at once, and every later picture is checked', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const paints = f.paints(), draws = f.draws()
  f.redaction.hidden = true
  for (const paint of f.redaction.paints) paint()
  expect(f.paints()).toBe(paints + 1)
  expect(f.draws()).toBe(draws)
  video.deliver()
  vi.advanceTimersByTime(1000)
  expect(f.draws()).toBe(draws)

  // Shown again: setHidden fires the paint listeners.
  f.redaction.hidden = false
  for (const paint of f.redaction.paints) paint()
  expect(f.draws()).toBe(draws + 1)
  f.redaction.boxes = true
  const beforeBox = f.paints()
  f.change()
  expect(f.paints()).toBe(beforeBox + 1)
  video.deliver()
  vi.advanceTimersByTime(1000)
  expect(f.draws()).toBe(draws + 1)

  f.redaction.boxes = false
  f.change()
  expect(f.draws()).toBe(draws + 2)
})

test('a window that stops sending or stops being a window is no longer drawn', () => {
  const f = setup()
  const { track, video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const draws = f.draws()
  track.muted = true
  track.dispatchEvent(new Event('mute'))
  expect(f.draws()).toBe(draws)
  vi.advanceTimersByTime(1000)
  expect(f.draws()).toBe(draws)
  track.muted = false
  track.surface = 'monitor'
  video.deliver()
  vi.advanceTimersByTime(1000)
  expect(f.draws()).toBe(draws)
})

test('stopping ends the clock, the waiting paint and the frame callbacks', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  video.deliver()
  vi.advanceTimersByTime(5)
  video.deliver()
  f.share.track.stop()
  const paints = f.paints()
  video.deliver()
  vi.advanceTimersByTime(1000)
  expect(f.paints()).toBe(paints)
})

test('a frame the browser counted before it could be drawn still goes out at once', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  // The count moves first, a paint for another reason records it, then the callback arrives.
  video.counted++
  for (const paint of f.redaction.paints) paint()
  const before = f.paints()
  video.deliver(false)
  expect(f.paints()).toBe(before + 1)
})

test('a box moving or resizing does not repaint; only switching the cover on or off does', () => {
  const f = setup()
  f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const before = f.paints()
  for (let i = 0; i < 100; i++) f.change()
  expect(f.paints()).toBe(before)
  f.redaction.boxes = true
  for (let i = 0; i < 100; i++) f.change()
  expect(f.paints()).toBe(before + 1)
  // Hiding paints once, though it calls both the paint and the change listeners.
  f.redaction.hidden = true
  for (const paint of f.redaction.paints) paint()
  f.change()
  expect(f.paints()).toBe(before + 2)
})

test('frame callbacks slower than 24 a second, with no frame count, still go out at about the old rate', () => {
  const f = setup({ counts: false })
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const before = f.paints()
  for (let i = 0; i < 18; i++) { vi.advanceTimersByTime(1000 / 18); video.deliver() }
  expect(f.paints() - before).toBeGreaterThanOrEqual(22)
  expect(f.paints() - before).toBeLessThanOrEqual(26)
})

test('two windows, one moving and one still, go out together at 24 a second', () => {
  const f = setup()
  const moving = f.add('moving'), still = f.add('still')
  vi.advanceTimersByTime(INTERVAL * 3)
  const paints = f.paints(), draws = f.draws()
  for (let i = 0; i < 30; i++) { vi.advanceTimersByTime(1000 / 30); moving.video.deliver() }
  const sent = f.paints() - paints
  expect(sent).toBeGreaterThanOrEqual(23)
  expect(sent).toBeLessThanOrEqual(25)
  expect(f.draws() - draws).toBe(sent * 2)
  expect(still.video.callbacks.size).toBe(1)
})

test('a removed window stops asking to paint, even with a paint waiting', () => {
  const f = setup()
  const first = f.add('first'), second = f.add('second')
  vi.advanceTimersByTime(INTERVAL * 3)
  first.video.deliver()
  vi.advanceTimersByTime(5)
  second.video.deliver()
  f.share.removeLast()
  expect(second.video.callbacks.size).toBe(0)
  expect(second.track.readyState).toBe('ended')
  vi.advanceTimersByTime(INTERVAL)
  expect(f.share.ids).toEqual(['first'])
})

test('every paint, repeats included, is sent at once, and nothing is sent after stopping', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  f.output.requestFrame.mockClear()
  const before = f.paints()
  video.deliver()
  vi.advanceTimersByTime(1000)
  expect(f.output.requestFrame).toHaveBeenCalledTimes(f.paints() - before)
  f.share.track.stop()
  f.output.requestFrame.mockClear()
  video.deliver()
  f.change()
  vi.advanceTimersByTime(1000)
  expect(f.output.requestFrame).not.toHaveBeenCalled()
  expect(video.callbacks.size).toBe(0)
})

test('a window that starts sending again is drawn without waiting for its next frame', () => {
  const f = setup()
  const { track } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  track.muted = true
  track.dispatchEvent(new Event('mute'))
  const draws = f.draws()
  track.muted = false
  track.dispatchEvent(new Event('unmute'))
  expect(f.draws()).toBe(draws + 1)
})

/** Paint times, to check each frame against when it went out. */
function paintTimes(f: ReturnType<typeof setup>): number[] {
  const times: number[] = []
  f.context.fillRect.mockImplementation(() => { times.push(performance.now()) })
  return times
}

function waits(deliveries: number[], times: number[]): number[] {
  return deliveries.map(at => (times.find(time => time >= at) ?? Infinity) - at)
}

test('a frame that comes late does not hold back the on-time frames after it', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const times = paintTimes(f)
  const start = performance.now(), deliveries: number[] = []
  for (let k = 1; k <= 12; k++) {
    const at = start + INTERVAL * (k === 6 ? 6.3 : k)
    vi.advanceTimersByTime(at - performance.now())
    video.deliver()
    deliveries.push(performance.now())
  }
  for (const wait of waits(deliveries, times)) expect(wait).toBeLessThanOrEqual(2)
})

test('a window at the helper\'s own period, a few milliseconds early or late, goes out on arrival for minutes', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const times = paintTimes(f)
  // The helper's interval is G_USEC_PER_SEC / 24 in whole microseconds.
  const period = 41.666, start = performance.now(), deliveries: number[] = []
  let seed = 7
  for (let k = 1; k <= 3000; k++) {
    seed = (seed * 48271) % 2147483647
    const at = start + k * period + (seed / 2147483647 - 0.5) * 10
    vi.advanceTimersByTime(Math.max(0, at - performance.now()))
    video.deliver()
    deliveries.push(performance.now())
  }
  const all = waits(deliveries, times)
  expect(Math.max(...all)).toBeLessThanOrEqual(2)
})

/** Frames at the helper's own period, each with a few milliseconds of jitter. */
function helperFrames(count: number, jitter: number): number[] {
  const times: number[] = []
  let seed = 11
  for (let k = 1; k <= count; k++) {
    seed = (seed * 48271) % 2147483647
    times.push(k * 41.666 + (seed / 2147483647 - 0.5) * jitter)
  }
  return times
}

test('a frame the browser counts a few milliseconds before its callback still goes out with it', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const times = paintTimes(f)
  const start = performance.now(), counted: number[] = []
  for (const at of helperFrames(2000, 10)) {
    vi.advanceTimersByTime(Math.max(0, start + at - performance.now()))
    video.counted++
    counted.push(performance.now())
    vi.advanceTimersByTime(3)
    video.deliver(false)
  }
  expect(Math.max(...waits(counted, times))).toBeLessThanOrEqual(5)
})

test('callbacks that come on a 60 Hz display\'s refreshes still go out on arrival', () => {
  const f = setup()
  const { video } = f.add()
  vi.advanceTimersByTime(INTERVAL * 3)
  const times = paintTimes(f)
  const start = performance.now(), deliveries: number[] = []
  const refresh = 1000 / 60
  for (const at of helperFrames(2000, 4)) {
    const shown = Math.ceil(at / refresh) * refresh
    vi.advanceTimersByTime(Math.max(0, start + shown - performance.now()))
    video.deliver()
    deliveries.push(performance.now())
  }
  expect(Math.max(...waits(deliveries, times))).toBeLessThanOrEqual(2)
})
