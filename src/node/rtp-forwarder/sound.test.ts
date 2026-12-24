import { expect, it } from 'vitest'
import { LostSound } from './sound.js'

/** What is asked for as each of these packets arrives, 20 ms apart. */
const asked = (sequences: number[]) => { const lost = new LostSound(); return sequences.map((n, i) => lost.arrived(n & 0xffff, i * 20)) }

it('asks for nothing while all sound arrives, also past the last number', () => {
  expect(asked([65533, 65534, 65535, 65536, 65537]).flat()).toEqual([])
})
it('asks at once for what is missing, and no more when it comes', () => {
  expect(asked([10, 13, 11, 14, 12, 15, 16, 17, 18, 19, 20, 21])).toEqual([[], [11, 12], ...Array(10).fill([])])
  expect(asked([65534, 65537])[1]).toEqual([65535, 0])
})
it('asks three times in all for what never comes', () => {
  const rows = asked([1, 3, ...Array.from({ length: 40 }, (_, i) => 4 + i)])
  expect(rows.flatMap((row, i) => row.map(n => [n, i * 20]))).toEqual([[2, 20], [2, 120], [2, 220]])
})
it('does not ask for a long silence or an old packet', () => {
  expect(asked([1, 500, 501, 3, 2, 502]).flat()).toEqual([])
  expect(asked([1, 3, 500, 501, 502, 503, 504, 505, 506]).flat()).toEqual([2])
})
it('keeps no more than a gap or two in mind', () => {
  const lost = new LostSound()
  let most = 0
  for (let i = 0; i < 2000; i++) most = Math.max(most, lost.arrived(i * 16 & 0xffff, i * 20).length)
  expect(most).toBeLessThanOrEqual(45)
})
