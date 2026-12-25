import { expect, it } from 'vitest'
import { RtpCameraBudget, RtpSubscriptions, type AudioProgress, type StreamProgress } from './rtp-gallery.js'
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
  // So was the last of them, but only soon after it came. The rest were well.
  expect(seconds(...clean(3), 5, 5).at(-1)).toBe(1)
  expect(everyFifth(seconds(...clean(20)))).toEqual([4, 4, 4, 5])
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

/** Five people and a connection with room for so many of their pictures. Lost
 * sound is sent again, so voices suffer little: `made` packets in fifty. */
function narrow(fits: number, made = 1) {
  const budget = new RtpCameraBudget(9), page = ['a', 'b', 'c', 'd', 'e'], people = page.map(sender => ({ sender, received: 0, lost: 0 }))
  let total = 0, concealed = 0, shown = budget.visible(page).length
  const second = () => {
    total += 48000
    const bad = shown > fits
    if (bad) concealed += made * 960
    people.slice(0, shown).forEach(one => { const got = Math.round(28 * Math.min(1, fits / shown)); one.received += got; one.lost += 28 - got })
    // Nobody listens to the last two. Their sound still comes.
    const voices = page.map(sender => [sender, { sender, totalSamplesReceived: total, concealedSamples: concealed, packetsReceived: total / 960, packetsLost: 0 }] as [string, StreamProgress & AudioProgress])
    budget.sample(new Map(voices.slice(0, 3)), 3, new Map<string, StreamProgress>([...voices.slice(3).map(([sender, sound]): [string, StreamProgress] => ['sound ' + sender, sound]),
      ...people.map(({ sender, received, lost }): [string, StreamProgress] => ['picture ' + sender, { sender, camera: true, packetsReceived: received, packetsLost: lost }])]))
    shown = budget.visible(page).length
    return bad
  }
  return { seconds: (n: number) => Array.from({ length: n }, second), now: () => shown, whole: () => { fits = 5 } }
}

it('keeps as many cameras as there is room for, though sound that was lost is sent again', () => {
  const { seconds, now } = narrow(2)
  // Too little is missing from any voice to say so by itself.
  seconds(12)
  expect(now()).toBe(2)
  const after = seconds(60)
  expect(after.filter(Boolean).length).toBeLessThanOrEqual(8)
  expect(now()).toBeGreaterThanOrEqual(2)
})

it('judges the pictures of several people together, and stays with a number that was well', () => {
  const budget = new RtpCameraBudget(9), page = ['a', 'b', 'c'], pictures = page.map(sender => ({ sender, camera: true, packetsReceived: 0, packetsLost: 0 }))
  let total = 0, concealed = 0
  budget.visible(page.slice(0, 2))
  const second = (made: number, ...lost: number[]) => {
    total += 48000; concealed += made * 960
    lost.forEach((n, i) => { pictures[i]!.packetsReceived += 20; pictures[i]!.packetsLost += n })
    budget.sample(new Map(page.map(sender => [sender, { sender, totalSamplesReceived: total, concealedSamples: concealed }])), 3,
      new Map(pictures.map(one => [one.sender, { ...one }])))
    return budget.visible(page.slice(0, lost.length)).length
  }
  for (let i = 0; i < 12; i++) second(0, 0, 0)
  // One more is tried. One of them looks well by itself.
  expect([second(0, 0, 0, 0), second(0, 8, 0, 7)]).toEqual([3, 2])
  for (let i = 0; i < 6; i++) second(0, 0, 0)
  while (second(0, 0, 0, 0) < 3) { /* until it is tried again */ }
  // Half of everything is missing for a moment, and voices suffer too.
  second(0, 0, 0, 0); second(5, 30, 30, 30); expect(second(5, 30, 30, 30)).toBe(1)
  const after = Array.from({ length: 12 }, () => second(0, 0, 0, 0))
  expect(after.at(-1)).toBe(2)
})

it('does not blame the number before for what a camera that was tried left behind', () => {
  const page = ['a', 'b', 'c'], pictures = page.map(sender => ({ sender, camera: true, packetsReceived: 0, packetsLost: 0 }))
  const budget = new RtpCameraBudget(9)
  let total = 0, concealed = 0, now = 2
  budget.visible(page.slice(0, 2))
  const second = (made: number, lost = 0, open = 3) => {
    total += 48000; concealed += made * 960
    for (const one of pictures.slice(0, now)) { one.packetsReceived += 20; one.packetsLost += lost }
    budget.sample(new Map([['a', { sender: 'a', totalSamplesReceived: total, concealedSamples: concealed }]]), 1, new Map(pictures.map(one => [one.sender, { ...one }])))
    return now = budget.visible(page.slice(0, open)).length
  }
  for (let i = 0; i < 12; i++) second(0, 0, 2)
  second(0); second(0)
  expect(second(1, 8)).toBe(2)
  expect([second(5), second(5)]).toEqual([2, 1])
  expect(Array.from({ length: 5 }, () => second(0)).at(-1)).toBe(2)
})

it('takes back a camera that is being tried after one bad second, and waits for fewer to arrive before it chooses fewer still', () => {
  const page = ['a', 'b', 'c'], pictures = page.map(sender => ({ sender, camera: true, packetsReceived: 0, packetsLost: 0 }))
  const budget = new RtpCameraBudget(9)
  let total = 0, concealed = 0
  budget.visible(page)
  const second = (made: number, came: number) => {
    total += 48000; concealed += made * 960
    for (const one of pictures.slice(0, came)) one.packetsReceived += 20
    budget.sample(new Map([['a', { sender: 'a', totalSamplesReceived: total, concealedSamples: concealed }]]), 1, new Map(pictures.map(one => [one.sender, { ...one }])))
    return budget.visible(page).length
  }
  // A page that was just opened gets two.
  expect([second(0, 3), second(5, 3), second(5, 3)]).toEqual([3, 3, 1])
  // All three still come for a while, and voices are no better for it.
  expect([second(5, 3), second(5, 3), second(5, 2)]).toEqual([1, 1, 1])
  while (second(0, budget.visible(page).length) < 2) { /* well again */ }
  second(0, 2)
  expect(second(5, 2)).toBe(1)
  // It does not wait for ever, nor when no more come than were chosen.
  for (let i = 0; i < 5; i++) expect(second(5, 3)).toBe(1)
  expect(second(5, 3)).toBe(0)
  const other = new RtpCameraBudget(9)
  other.visible(page)
  const seen = [0, 5, 10, 15, 20].map((made, n) => {
    other.sample(new Map([['a', { sender: 'a', totalSamplesReceived: (n + 1) * 48000, concealedSamples: made * 960 }]]))
    return other.visible(page).length
  })
  expect(seen).toEqual([3, 3, 1, 1, 0])
})

it.each([1, 5])('leaves longer each time before it tries a camera that did not fit, and has them all soon after the connection is whole: %i in 50 made up', made => {
  for (const fits of [1, 2, 3, 4]) {
    const { seconds, now, whole } = narrow(fits, made), bad = (n: number) => seconds(n).filter(Boolean).length
    // Trying one more every five seconds would cost some twenty of these.
    expect(bad(75)).toBeLessThanOrEqual(14)
    expect(bad(300)).toBeLessThanOrEqual(30)
    whole()
    let took = 0
    while (now() < 5 && took < 100) { seconds(1); took++ }
    expect(took).toBeLessThanOrEqual(45)
    expect(bad(60)).toBe(0)
    expect(now()).toBe(5)
  }
})

it('leaves the pictures alone when one person sends with holes, a camera comes back, a shared screen has holes, nobody is heard, or the last change is still on its way', () => {
  const page = ['a', 'b', 'c', 'd', 'e']
  function listener() {
    const budget = new RtpCameraBudget(9), counts = new Map<string, { sender: string; camera: boolean; packetsReceived: number; packetsLost: number }>()
    let total = 0
    budget.visible(page)
    return (row: Record<string, [number, number]>, camera = true) => {
      total += 48000
      for (const [sender, [received, lost]] of Object.entries(row)) {
        const old = counts.get(sender)
        counts.set(sender, { sender, camera, packetsReceived: (old?.packetsReceived ?? 0) + received, packetsLost: (old?.packetsLost ?? 0) + lost })
      }
      budget.sample(new Map(page.map(sender => [sender, { sender, totalSamplesReceived: total, concealedSamples: 0 }])), 5, new Map(counts))
      return budget.visible(page).length
    }
  }
  const all = (...one: [number, number]) => Object.fromEntries(page.map(sender => [sender, one]))
  const one = listener()
  for (let i = 0; i < 20; i++) expect(one({ ...all(28, 0), a: [14, 14] })).toBe(5)
  const two = listener()
  for (let i = 0; i < 20; i++) expect(two({ ...all(28, 0), a: [14, 14], b: [14, 14] })).toBe(5)
  // Two seconds of nothing, then the gap in the numbers is reported as loss.
  const back = listener()
  for (let i = 0; i < 6; i++) { back(all(28, 0)); back(all(0, 0)); expect(back(all(20, 60))).toBe(5) }
  const screens = listener()
  for (let i = 0; i < 20; i++) expect(screens(all(14, 14), false)).toBe(5)
  const silent = new RtpCameraBudget(9)
  silent.visible(page)
  for (let n = 1; n < 20; n++) {
    silent.sample(new Map(), 0, new Map(page.map(sender => [sender, { sender, camera: true, packetsReceived: n * 14, packetsLost: n * 14 }])))
    expect(silent.visible(page)).toEqual(page)
  }
  const slow = listener()
  slow(all(28, 0)); slow(all(28, 0)); slow(all(11, 17))
  // Five still come after the change to two.
  expect([slow(all(11, 17)), slow(all(11, 17)), slow(all(11, 17))]).toEqual([2, 2, 2])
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
