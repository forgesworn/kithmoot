import { expect, it } from 'vitest'
import { dialAngle, dialLevel } from './privacy-dial-input.js'

it('hits all eleven marks on both sides of twelve o’clock', () => {
  for (let i = 1; i <= 11; i++) {
    const angle = dialAngle(i) * Math.PI / 180
    expect(dialLevel(80 * Math.sin(angle), -80 * Math.cos(angle))).toBe(i)
  }
  expect(dialLevel(0, -80)).toBe(6)
})

it('stops at the ends of the sweep without jumping across the gap', () => {
  expect(dialLevel(1, 100, 1)).toBe(1)
  expect(dialLevel(-1, 100, 11)).toBe(11)
  expect(dialLevel(-1, 100)).toBe(1)
  expect(dialLevel(1, 100)).toBe(11)
})
