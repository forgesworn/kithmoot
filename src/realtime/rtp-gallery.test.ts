import { expect, it } from 'vitest'
import { RtpCameraBudget, RtpSubscriptions } from './rtp-gallery.js'
import type { SourceBinding } from './adapter.js'

const id = (n: number) => n.toString(16).padStart(32, '0')
const source = (i: number, role: 'camera' | 'screen'): SourceBinding => {
  const sender = id(i).repeat(2)
  return { sender, role, audio: { id: id(2 * i), sender }, video: { id: id(2 * i + 1), sender } }
}

it('allows only the approved page and permanent audio and presentations for one viewer', () => {
  const remote = Array.from({ length: 31 }, (_, i) => source(i, 'camera'))
  remote.push(source(31, 'screen'), source(32, 'screen'))
  const gate = new RtpSubscriptions(remote, 4)
  const cameras = remote.slice(0, 31).map(s => s.video!.id)
  const permanent = [...remote.map(s => s.audio!.id), id(63), id(65)]
  expect(cameras.some(c => gate.allows(c))).toBe(false)
  let seq = 1
  for (let i = 0; i < 31; i += 4) {
    const page = cameras.slice(i, i + 4)
    expect(gate.select(seq, page)).toBe(true)
    expect(gate.select(seq, [])).toBe(false)
    for (const invalid of [[id(400)], [id(0)], [id(63)], [id(1), id(1)], cameras])
      expect(gate.select(seq + 1, invalid)).toBe(false)
    expect(cameras.filter(c => gate.allows(c))).toEqual(page)
    expect(permanent.every(c => gate.allows(c))).toBe(true)
    seq++
  }
  expect(gate.select(seq, [])).toBe(true)
  expect(permanent.every(c => gate.allows(c))).toBe(true)
  gate.close()
  expect(gate.select(seq + 1, [id(1)])).toBe(false)
  expect(permanent.some(c => gate.allows(c))).toBe(false)
})

it('preserves a pin first, cuts only this viewer and restores the current page gradually', () => {
  const budget = new RtpCameraBudget(4), healthy = new RtpCameraBudget(4)
  const page = ['pin', 'a', 'b', 'c']
  let round = 0, lost = 0
  function tick(misses: number, missing = false) {
    round++
    lost += misses
    const stats = new Map(Array.from({ length: missing ? 30 : 31 }, (_, i) =>
      [id(i), { totalSamplesReceived: round * 48000, concealedSamples: lost * 960 }]))
    return budget.sample(stats)
  }
  tick(0)
  expect(tick(5)).toBe(false)
  expect(tick(5)).toBe(true)
  expect(budget.visible(page)).toEqual(['pin'])
  tick(4)
  tick(4)
  expect(budget.visible(page)).toEqual([])
  expect(healthy.visible(page)).toEqual(page)
  for (let i = 0; i < 4; i++) tick(0)
  tick(0, true)
  tick(0)
  expect(budget.visible(page)).toEqual([])
  for (let i = 1; i <= 4; i++) {
    for (let j = 0; j < 5; j++) tick(0)
    expect(budget.visible([...page].reverse())).toEqual([...page].reverse().slice(0, i))
  }
})

it('brings a page that was well back in one step, and a camera at a time when trouble lasts or follows more cameras', () => {
  const all = ['a', 'b', 'c', 'd', 'e']
  function listener(people = 5) {
    const budget = new RtpCameraBudget(9)
    let total = 0, concealed = 0, page = all.slice(0, people)
    const tick = (misses = 0) => {
      total += 48000; concealed += misses * 960
      budget.sample(new Map([1, 2, 3].map(i => [id(i), { totalSamplesReceived: total, concealedSamples: concealed }])))
      return budget.visible(page).length
    }
    tick()
    return { seconds: (...misses: number[]) => misses.map(tick), turn: (n: number) => { page = all.slice(0, n); budget.visible(page) } }
  }
  const clean = (n: number) => Array<number>(n).fill(0), everyFifth = (rows: number[]) => rows.filter((_, i) => i % 5 === 4)

  const { seconds } = listener()
  seconds(...clean(12))
  expect(seconds(20, 10)).toEqual([5, 1])
  expect(seconds(...clean(5))).toEqual([1, 1, 1, 1, 5])
  // All of them at once were too many for this connection.
  expect(seconds(...clean(3), 5, 5).at(-1)).toBe(1)
  expect(everyFifth(seconds(...clean(20)))).toEqual([2, 3, 4, 5])
  // So was the last of them, but only soon after it came.
  expect(seconds(...clean(3), 5, 5).at(-1)).toBe(1)
  expect(everyFifth(seconds(...clean(20)))).toEqual([2, 3, 4, 5])
  expect(seconds(...clean(12), 5, 5).at(-1)).toBe(1)
  expect(seconds(...clean(5)).at(-1)).toBe(5)

  // Trouble that lasts, or comes part of the way up, is no short hold-up.
  seconds(...clean(12))
  expect(seconds(5, 5, 5, 5)).toEqual([5, 1, 1, 0])
  expect(everyFifth(seconds(...clean(15)))).toEqual([1, 2, 3])
  expect(seconds(5, 5).at(-1)).toBe(1)
  expect(everyFifth(seconds(...clean(10)))).toEqual([2, 3])

  // Nothing is known yet of a connection at the start, or of a longer page.
  const early = listener()
  expect(early.seconds(5, 5, ...clean(5)).at(-1)).toBe(2)
  const longer = listener(2)
  longer.seconds(...clean(12)); longer.turn(5)
  expect(longer.seconds(5, 5, ...clean(5)).at(-1)).toBe(2)
})

it('tells one bad upload from trouble of its own, by packets or by lateness, and still recovers beside it', () => {
  const budget = new RtpCameraBudget(4), page = ['a', 'b', 'c', 'd']
  const totals = Array.from({ length: 3 }, () => ({ total: 0, concealed: 0, good: 0, lost: 0 }))
  const tick = (losses: number[], late = false) => {
    totals.forEach((row, i) => { row.total += 48000; row.concealed += losses[i] * 960; row.good += late ? 50 : 50 - losses[i]; row.lost += late ? 0 : losses[i] })
    return budget.sample(new Map(totals.map((row, i) => [id(i), { totalSamplesReceived: row.total, concealedSamples: row.concealed, packetsReceived: row.good, packetsLost: row.lost }])))
  }
  tick([0, 0, 0])
  for (const late of [false, true]) for (let i = 0; i < 6; i++) expect(tick([20, 0, 0], late)).toBe(false)
  expect(budget.visible(page)).toEqual(page)
  tick([20, 5, 5]); expect(tick([20, 5, 5])).toBe(true)
  expect(budget.visible(page)).toEqual(['a'])
  // Our own trouble is over. Theirs is not.
  for (let i = 0; i < 15; i++) tick([20, 0, 0])
  expect(budget.visible(page)).toEqual(page)
})

it('detects sustained transport loss before playout damage without summing the two observations', () => {
  const budget = new RtpCameraBudget(9)
  let total = 0, concealed = 0, good = 0, dropped = 0
  function report(received: number, lost: number, missed = 0, receiver = 'a') {
    total += 48000
    concealed += missed * 960
    good += received
    dropped += lost
    return budget.sample(new Map([['track', { totalSamplesReceived: total, concealedSamples: concealed,
      packetsReceived: good, packetsLost: dropped, receiver }]]))
  }
  expect(report(50, 0)).toBe(false)
  for (let i = 0; i < 5; i++) expect(report(28, 2, 2)).toBe(false)
  expect(report(40, 10)).toBe(false)
  expect(report(52, -2)).toBe(false)
  expect(report(40, 10)).toBe(false)
  expect(report(40, 10)).toBe(true)
  expect(budget.visible(['a', 'b'])).toEqual(['a'])
  expect(report(40, 10)).toBe(false)
  expect(report(40, 10)).toBe(true)
  expect(budget.visible(['a', 'b'])).toEqual([])
  for (let i = 0; i < 4; i++) expect(report(50, 0)).toBe(false)
  expect(report(50, 0, 0, 'restarted')).toBe(false)
  for (let i = 0; i < 5; i++) expect(report(50, 0)).toBe(false)
  expect(report(50, 0)).toBe(true)
  expect(budget.visible(['a', 'b'])).toEqual(['a'])
})
