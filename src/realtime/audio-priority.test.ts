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
