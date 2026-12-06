import { describe, expect, it } from 'vitest'
import { NoiseGate } from './noise-gate.js'

describe('microphone noise gate', () => {
  it('attenuates the room floor, opens on speech and holds through brief pauses', () => {
    const gate = new NoiseGate(48_000, -42)
    const gains = new Float32Array(128)
    gate.envelope(0.002, gains)
    expect(gate.open).toBe(false)
    expect(gains[127]).toBeCloseTo(10 ** (-24 / 20))

    gate.envelope(0.03, gains)
    expect(gainAtEnd(gains)).toBeGreaterThan(0.8)
    expect(gate.open).toBe(true)
    for (let block = 0; block < 25; block++) gate.envelope(0.0001, gains)
    expect(gate.open).toBe(true)
    expect(gainAtEnd(gains)).toBeCloseTo(1)

    for (let block = 0; block < 160; block++) gate.envelope(0.0001, gains)
    expect(gate.open).toBe(false)
    expect(gainAtEnd(gains)).toBeLessThan(0.09)
    gate.setThreshold(null)
    gate.envelope(0, gains)
    expect([...gains]).toEqual(Array(128).fill(1))
  })
})

function gainAtEnd(gains: Float32Array): number {
  return gains[gains.length - 1]!
}
