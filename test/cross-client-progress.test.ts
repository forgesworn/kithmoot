import { expect, it } from 'vitest'
import { guestProgress } from './cross-client-progress.js'

const sample = (audio: number, video: number, tile: number) => ({
  audio: { mic: audio }, video: { camera: video }, tile: { picture: tile },
})

it('catches silent audio and frozen playback even when camera decoding continues', () => {
  const check = guestProgress(sample(100, 25, 20))
  expect(check(sample(100, 30, 20)).stalled).toEqual([])
  expect(check({ audio: {}, video: { camera: 35 }, tile: {} }).stalled).toEqual([])
  expect(check(sample(100, 40, 20)).stalled).toEqual(['audio', 'tile'])
  expect(check(sample(102, 42, 22)).stalled).toEqual([])
})

it('counts fresh media after ICE counter resets and peer replacement', () => {
  const check = guestProgress(sample(100, 25, 20))
  expect(check(sample(3, 2, 21))).toEqual({ audio: 3, video: 2, tile: 1, resets: 1, stalled: [] })
  expect(check({ audio: { a: 4 }, video: { v: 2 }, tile: { t: 2 } }))
    .toEqual({ audio: 4, video: 2, tile: 2, resets: 0, stalled: [] })
})
