import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { monitorAudio } from './audio-priority.js'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function monitor() {
  let audioFrames = 0, late = 0
  const sample = vi.fn(() => ({ decoders: [{ audioFrames, videoFrames: 0, droppedAudio: late, droppedVideo: 0,
    audioDecodeDrops: { order: 0, decoderQueue: 0, late, decoderError: 0, outputFormat: 0, playoutQueue: 0 } }] }))
  const send = vi.fn()
  const stop = monitorAudio({ remote: [], sample }, ['first', 'second', 'third'], send)
  const advance = (seconds: number, played: number, missed: number) => {
    for (let i = 0; i < seconds; i++) {
      audioFrames += played
      late += missed
      vi.advanceTimersByTime(1000)
    }
  }
  return { advance, sample, send, stop }
}

describe('listener audio priority', () => {
  it('carries the reduced camera budget onto the replacement page and restores its cameras', () => {
    const { advance, send, stop } = monitor()
    advance(2, 70, 30)
    stop.select(['fourth', 'first'])
    expect(send).toHaveBeenLastCalledWith(2, ['first'])
    advance(5, 50, 0)
    expect(send).toHaveBeenLastCalledWith(4, [])
    stop()
  })

  it('keeps pressure limits across a brief switch to shares only', () => {
    const { advance, send, stop } = monitor()
    advance(2, 60, 40)
    stop.select([])
    expect(send).toHaveBeenLastCalledWith(2, [])
    stop.select(['next', 'more'])
    expect(send).toHaveBeenLastCalledWith(3, ['more'])
    stop()
  })

  it('requires sustained lateness, protects the first camera longest and restores one at a time', () => {
    const { advance, send, stop } = monitor()
    advance(1, 5, 25)
    advance(2, 10, 2)
    advance(2, 100, 4)
    advance(1, 95, 5)
    expect(send).not.toHaveBeenCalled()
    advance(1, 95, 5)
    expect(send).toHaveBeenLastCalledWith(1, ['second', 'third'])
    advance(2, 35, 15)
    expect(send).toHaveBeenLastCalledWith(2, ['first', 'second', 'third'])
    advance(4, 50, 0)
    expect(send).toHaveBeenLastCalledWith(3, ['first', 'second', 'third'])
    advance(1, 50, 0)
    expect(send).toHaveBeenLastCalledWith(4, ['second', 'third'])
    advance(5, 50, 0)
    expect(send).toHaveBeenLastCalledWith(6, ['third'])
    advance(5, 50, 0)
    expect(send).toHaveBeenLastCalledWith(8, [])
    advance(20, 50, 0)
    expect(send).toHaveBeenCalledTimes(8)
    stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers on a live path with occasional late frames but waits out sustained jitter', () => {
    const { advance, send, stop } = monitor()
    advance(2, 80, 20)
    advance(6, 97, 3)
    expect(send).toHaveBeenLastCalledWith(2, ['second', 'third'])
    advance(5, 98, 2)
    expect(send).toHaveBeenLastCalledWith(4, ['third'])
    stop()
  })

  it('lets a pause lapse after silence or lost observations and tolerates a missed signal', () => {
    const { advance, sample, send, stop } = monitor()
    send.mockImplementationOnce(() => { throw new Error('offline') })
    advance(2, 10, 10)
    advance(4, 50, 0)
    expect(send).toHaveBeenLastCalledWith(2, ['second', 'third'])
    advance(13, 0, 0)
    expect(send).toHaveBeenCalledTimes(2)
    advance(2, 10, 10)
    expect(send).toHaveBeenLastCalledWith(3, ['second', 'third'])
    sample.mockImplementationOnce(() => { throw new Error('closed') })
    advance(15, 50, 0)
    expect(send).toHaveBeenCalledTimes(3)
    stop()
  })
})

describe('pressure after timely arrival', () => {
  function playout() {
    let frames = 0, rendered = 0, missing = 0, decoderQueue = 0, playoutQueue = 0
    const send = vi.fn()
    const stop = monitorAudio({ remote: [], sample: () => ({ decoders: [{
      audioFrames: frames, videoFrames: 0, droppedAudio: decoderQueue + playoutQueue, droppedVideo: 0,
      audioDecodeDrops: { order: 0, decoderQueue, late: 0, decoderError: 0, outputFormat: 0, playoutQueue },
      pcmRender: { renderedSamples: rendered, gapSamples: missing, missedSamples: missing,
        gaps: 0, gapsOver20ms: 0, gapsOver150ms: 0 },
    }] }) }, ['lead', 'next'], send)
    return { send, stop, tick(played: number, gaps = 0, decode = 0, refused = 0, scheduled = played) {
      frames += scheduled
      rendered += played * 960
      missing += gaps * 960
      decoderQueue += decode
      playoutQueue += refused
      vi.advanceTimersByTime(1000)
    } }
  }

  it.each([[5, 0, 0], [0, 5, 0], [0, 0, 5]])('responds to repeated render gaps or queue refusals (%i, %i, %i)', (gap, decode, refused) => {
    const { send, tick, stop } = playout()
    tick(95, gap, decode, refused)
    expect(send).not.toHaveBeenCalled()
    tick(95, gap, decode, refused)
    expect(send).toHaveBeenLastCalledWith(1, ['next'])
    // Decoding can keep advancing even if output has stopped.
    for (let i = 0; i < 6; i++) tick(0, 0, 0, 0, 100)
    expect(send).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 5; i++) tick(100)
    expect(send.mock.calls.at(-1)?.[1]).toEqual([])
    stop()
  })

  it('starts a fresh observation window after the mixer resets its counters', () => {
    const { send, tick, stop } = playout()
    tick(90, 10)
    tick(-90, -10, 0, 0, 0)
    tick(90, 10)
    expect(send).not.toHaveBeenCalled()
    tick(90, 10)
    expect(send).toHaveBeenLastCalledWith(1, ['next'])
    stop()
  })

  it('does not count one interruption as both rejected input and missing output', () => {
    const { send, tick, stop } = playout()
    for (let i = 0; i < 8; i++) tick(96, 4, 1, 3)
    expect(send).not.toHaveBeenCalled()
    stop()
  })
})
