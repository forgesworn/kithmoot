import { expect, it } from 'vitest'
import { AudioFrameOrder } from './audio-order.js'

function setup(initialLead = 100) {
  const sent: number[] = []
  let now = 0, lead = initialLead
  const order = new AudioFrameOrder(frame => { sent.push(frame.sequence); return true }, () => now, () => lead)
  const push = (sequence: number, size = 60) => order.push({ kind: 'audio', type: 'key', sequence,
    timestampUs: sequence * 20000, durationUs: 20000, data: new Uint8Array(size) })
  return { order, sent, push, at: (ms: number) => { now = ms }, remaining: (ms: number) => { lead = ms } }
}

it('passes an arbitrary first packet and in-order audio immediately', () => {
  const f = setup()
  f.push(500)
  f.push(501)
  expect(f.sent).toEqual([500, 501])
})

it('gives up on a missing packet at the first deadline and never emits stale audio', () => {
  const f = setup()
  f.push(0)
  f.push(4)
  f.at(34)
  f.push(3)
  f.push(2)
  expect(f.order.stats().pending).toBe(3)
  f.at(40)
  f.order.tick()
  f.push(1)
  expect(f.sent).toEqual([0, 2, 3, 4])
  expect(f.order.stats()).toEqual({ pending: 0, skipped: 1, recovered: 2 })
})

it('spends only spare time and checks for a gap before accepting a late predecessor', () => {
  const f = setup(29)
  f.push(0)
  f.push(2)
  f.at(8)
  f.order.tick()
  expect(f.sent).toEqual([0])
  f.at(9)
  f.push(1)
  expect(f.sent).toEqual([0, 2])
  f.push(4)
  f.remaining(19)
  f.order.tick()
  expect(f.sent).toEqual([0, 2, 4])
})

it.each([0, 20, -1, NaN, Infinity])('adds no delay for %s ms of unusable lead', lead => {
  const f = setup(lead)
  f.push(1)
  f.push(3)
  expect(f.sent).toEqual([1, 3])
})

it('forces progress on large jumps and does not hold oversized packets', () => {
  const f = setup()
  f.push(0)
  f.push(2)
  f.push(5000)
  f.push(5002, 1501)
  expect(f.sent).toEqual([0, 2, 5000, 5002])
})

it('discards pending frames on a transport change or grant withdrawal', () => {
  const f = setup()
  f.push(1)
  f.push(3)
  f.order.reset()
  f.push(2)
  f.push(4)
  f.push(6)
  f.order.close()
  f.push(5)
  f.at(100)
  f.order.tick()
  expect(f.sent).toEqual([1, 4])
  expect(f.order.stats().pending).toBe(0)
})
