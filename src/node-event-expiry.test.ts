import { expect, it, vi } from 'vitest'
import { withExpiration } from './expiration.js'
import { expiryForEvent, nodeEpochTiming, rollingNodeExpiry } from './node-event-expiry.js'

const lifetime = 30 * 86400

it('caps a rolling node deadline at the earlier of the event time and the live clock', () => {
  let clock = 1_900_000_000
  const deadline = rollingNodeExpiry(() => clock)
  const at = clock
  const signed = expiryForEvent(deadline, at)
  clock += 1
  expect(withExpiration([], signed)).toEqual([['expiration', String(at + lifetime)]])
  expect(withExpiration([], expiryForEvent(deadline, clock + 1))).toEqual([['expiration', String(clock + lifetime)]])
  expect(withExpiration([['expiration', String(clock + 60)]], signed)).toEqual([['expiration', String(clock + 60)]])
  const fixed = expiryForEvent(rollingNodeExpiry(() => clock, clock + 60), at)
  expect(withExpiration([], fixed)).toEqual([['expiration', String(clock + 60)]])
  clock += 60
  expect(() => withExpiration([], fixed)).toThrow('room has ended')
})

it('leaves ordinary callbacks and fixed room deadlines intact', () => {
  const ordinary = vi.fn(() => 17)
  expect(expiryForEvent(ordinary, 10)).toBe(ordinary)
  expect(ordinary).not.toHaveBeenCalled()
  expect(expiryForEvent(25, 10)).toBe(25)
  expect(expiryForEvent(undefined, 10)).toBeUndefined()
})

it('takes a fresh sample per epoch grant on a retained node desk', () => {
  let clock = 1_900_000_000
  const desk = nodeEpochTiming(() => clock++)
  const first = desk.now()
  expect(desk.expiresAt()).toBe(first + lifetime)
  clock += 31 * 86400
  const later = desk.now()
  expect(desk.expiresAt()).toBe(later + lifetime)
  const end = later + 60
  const fixed = nodeEpochTiming(() => clock++, end)
  fixed.now()
  expect(fixed.expiresAt()).toBe(end)
})
