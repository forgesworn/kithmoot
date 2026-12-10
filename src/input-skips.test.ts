import { describe, expect, it } from 'vitest'
import { InputSkips } from './input-skips.js'

const RATE = 48_000

/** A 220 Hz tone at -20 dBFS, `seconds` long, with exact-zero gaps at the given [start s, length ms]. */
function signal(seconds: number, gaps: Array<[number, number]> = [], level = 0.1): Float32Array {
  const x = new Float32Array(Math.round(seconds * RATE))
  for (let i = 0; i < x.length; i++) x[i] = level * Math.sin((2 * Math.PI * 220 * i) / RATE)
  for (const [start, ms] of gaps) x.fill(0, Math.round(start * RATE), Math.round(start * RATE) + Math.round((ms / 1000) * RATE))
  return x
}

/** Push in 128-frame render blocks, as the worklet does. */
function run(x: Float32Array, block = 128): InputSkips {
  const skips = new InputSkips(RATE)
  for (let i = 0; i < x.length; i += block) skips.push(x.subarray(i, Math.min(x.length, i + block)))
  return skips
}

describe('InputSkips', () => {
  it('counts nothing in continuous audio', () => {
    expect(run(signal(10)).count).toBe(0)
  })

  it('counts a 10 ms run of exact zeros between live audio as one skip', () => {
    const skips = run(signal(10, [[5, 10]]))
    expect(skips.count).toBe(1)
    expect(skips.silentMs).toBeCloseTo(10, 0)
  })

  it('counts each of several skips, including one split across render blocks', () => {
    const skips = run(signal(12, [[4.0013, 8.7], [6, 10], [6.25, 10], [9, 30]]), 128)
    expect(skips.count).toBe(4)
    expect(skips.silentMs).toBeCloseTo(58.7, 0)
  })

  it('does not depend on the block size', () => {
    const x = signal(10, [[5, 10], [7.5, 20]])
    expect(run(x, 1).count).toBe(2)
    expect(run(x, 441).count).toBe(2)
  })

  it('leaves out skips in the first 3 seconds of audio', () => {
    expect(run(signal(10, [[1, 10], [2.9, 10]])).count).toBe(0)
    expect(run(signal(10, [[3.2, 10]])).count).toBe(1)
  })

  it('starts the 3 seconds at the first audio, not at the first block', () => {
    const x = new Float32Array(RATE * 12)
    x.set(signal(10, [[3.5, 10]]), RATE * 2)
    // Two seconds of zeros before the microphone starts are not a skip, and the
    // gap 3.5 s after the first audio is counted.
    expect(run(x).count).toBe(1)
  })

  it('ignores runs too short or too long to be a skip', () => {
    // A single exact zero at a crossing, a 2 ms run, and a stopped source.
    const x = signal(10, [[4, 2], [6, 250]])
    x[Math.round(5 * RATE)] = 0
    expect(run(x).count).toBe(0)
  })

  it('needs audio on both sides of the run', () => {
    // A gap right after near-silence, and one right before it.
    const x = signal(10, [[5, 10], [7, 10]])
    x.fill(0.00005, Math.round(4.99 * RATE), Math.round(5 * RATE))
    x.fill(0.00005, Math.round(7.01 * RATE), Math.round(7.02 * RATE))
    expect(run(x).count).toBe(0)
  })

  it('counts a skip in quiet but live audio', () => {
    expect(run(signal(10, [[5, 10]], 0.001)).count).toBe(1)
  })

  it('does not take the zeros after a gap in the input for a skip', () => {
    const skips = new InputSkips(RATE)
    const before = signal(5)
    for (let i = 0; i < before.length; i += 128) skips.push(before.subarray(i, i + 128))
    skips.gap()
    // A new source starts with 20 ms of zeros before its first audio.
    const after = signal(5, [[0, 20]])
    for (let i = 0; i < after.length; i += 128) skips.push(after.subarray(i, i + 128))
    expect(skips.count).toBe(0)
  })

  it('does not count zero crossings of quantised audio', () => {
    // Audio rounded to 16 bits hits exact zero at crossings and in very quiet stretches.
    const x = signal(10, [], 0.0005)
    for (let i = 0; i < x.length; i++) x[i] = Math.round(x[i]! * 32768) / 32768
    expect(run(x).count).toBe(0)
  })
})
