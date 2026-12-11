import { expect, test } from 'vitest'
import { roomPrivacyChecks } from './privacy-score.js'

test('room privacy counts restricted membership, quiet activity and room storage', () => {
  const score = (...input: Parameters<typeof roomPrivacyChecks>) =>
    Object.values(roomPrivacyChecks(...input)).reduce((sum, check) => sum + check.points, 0)
  expect(score('link', false, 'device')).toBe(0)
  expect(score('approved', false, 'device')).toBe(50)
  expect(score('members', true, 'room')).toBe(100)
  expect(score('members', true, 'off')).toBe(100)
})
