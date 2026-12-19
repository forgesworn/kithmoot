import { expect, it } from 'vitest'
import { RealtimeAudioTiming } from './audio-timing.js'

it('rejects the stale part of a burst while admitting current speech across different clock origins', () => {
  const timing = new RealtimeAudioTiming()
  const sourceStart = 7_000_000
  expect(timing.observe(sourceStart, 200)).toBe(true)
  for (let ms = 20; ms < 420; ms += 20) {
    expect(timing.observe(sourceStart + ms * 1_000, 820)).toBe(false)
  }
  expect(timing.observe(sourceStart + 440_000, 820)).toBe(true)
  expect(timing.isLate(sourceStart + 420_000, 825)).toBe(true)
  expect(timing.isLate(sourceStart + 440_000, 825)).toBe(false)
})

it('adopts a sustained step in route delay and ignores isolated late arrivals when rebasing', () => {
  const timing = new RealtimeAudioTiming()
  expect(timing.observe(0, 50)).toBe(true)
  expect(timing.observe(20_000, 350)).toBe(false)
  expect(timing.observe(1_040_000, 1_370)).toBe(false)

  for (let n = 1; n < 50; n++) {
    expect(timing.observe(1_040_000 + n * 20_000, 1_370 + n * 20)).toBe(false)
  }
  expect(timing.observe(2_040_000, 2_370)).toBe(true)
  expect(timing.observe(2_060_000, 2_390)).toBe(true)
  timing.reset()
  expect(timing.observe(100_000, 3_000)).toBe(true)
})

it('recovers when a growing delay settles to a steady route delay', () => {
  const timing = new RealtimeAudioTiming()
  expect(timing.observe(0, 0)).toBe(true)
  // The route backs up. The first second carries only 500 ms of media.
  for (let n = 1; n <= 26; n++) {
    expect(timing.observe(n * 20_000, 300 + (n - 1) * 40)).toBe(false)
  }
  // Packets now arrive every 20 ms. The original delay must not
  // penalise the stream indefinitely once it is keeping pace again.
  for (let n = 1; n < 50; n++) {
    expect(timing.observe(520_000 + n * 20_000, 1300 + n * 20)).toBe(false)
  }
  expect(timing.observe(1_520_000, 2300)).toBe(true)
  expect(timing.observe(1_540_000, 2320)).toBe(true)
})
