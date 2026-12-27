import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { busiest, faultOf, pausesDuring, quietTogether } from './call-gate-fault.mjs'

// Two real failures of 26 December 2026. The relay did not time its pauses then, so the tests supply them.
const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
const constrained = fixture('call-gate-relay-paused'), relayed = fixture('call-gate-all-relayed-quiet')
const pause = (report, atMs, ms) => ({ pauses: [{ at: Date.parse(report.measurementStartedAt) + atMs, ms }] })

describe('why a workload failed the call gate', () => {
  it('names the relay when every lost sound was due while it was paused', () => {
    const pauses = pausesDuring(pause(constrained, 20_800, 300), constrained)
    expect(pauses).toEqual([{ atMs: 20_800, ms: 300 }])
    expect(faultOf(constrained, [2, 3], pauses)).toBe('test-relay')
  })

  it('leaves the call suspect without a pause, or with one at another time', () => {
    expect(faultOf(constrained, [2, 3], [])).toBe('unexplained')
    expect(faultOf(constrained, [2, 3], [{ atMs: 5_000, ms: 300 }])).toBe('unexplained')
    expect(faultOf(constrained, [2, 3], [{ atMs: 23_000, ms: 300 }])).toBe('unexplained')
  })

  it('leaves the call suspect when one sound of several was lost at another time', () => {
    const report = structuredClone(constrained)
    report.listening.receivers[0].sources[0].missedAtMs.push(29_775)
    expect(faultOf(report, [2, 3], [{ atMs: 20_800, ms: 300 }])).toBe('unexplained')
  })

  it('never blames the relay for a link that does not use it, or for loss over the whole call', () => {
    const during = [{ atMs: 20_800, ms: 300 }]
    expect(faultOf(constrained, [6, 7], during)).toBe('unexplained')
    const loss = { ...constrained, gate: { pass: false, failures: [{ sender: 2, receiver: 4, kind: 'loss', detail: '9.1% lost' }] } }
    expect(faultOf(loss, [2, 3], during)).toBe('unexplained')
  })

  it('explains a sound split in two by when it was due', () => {
    const report = structuredClone(relayed)
    for (const { sources } of report.listening.receivers) sources[0].repeatedAtMs = [18_075]
    expect(faultOf(report, 'all', [{ atMs: 18_200, ms: 190 }])).toBe('test-relay')
    // A report from before the times were kept cannot be explained.
    expect(faultOf(relayed, 'all', [{ atMs: 18_200, ms: 190 }])).toBe('unexplained')
  })

  it('separates a recorder that lost its clock, a pass, and a failure outside the verdict', () => {
    expect(faultOf({ failure: 'RecorderFault', gate: null }, [], [])).toBe('recorder')
    expect(faultOf({ failure: null, gate: { pass: true, failures: [] } }, [], [])).toBeNull()
    expect(faultOf({ failure: 'Error', gate: { pass: true, failures: [] } }, 'all', [{ atMs: 1, ms: 900 }])).toBe('unexplained')
    expect(faultOf(undefined, 'all', [])).toBe('unexplained')
  })

  it('counts only pauses long enough to be heard, inside the workload', () => {
    const at = Date.parse(relayed.measurementStartedAt)
    expect(pausesDuring({ pauses: [{ at: at - 5_000, ms: 200 }, { at: at + 100, ms: 60 }, { at: at + 200, ms: 150 }, { at: at + 90_000, ms: 200 }] }, relayed))
      .toEqual([{ atMs: 200, ms: 150 }])
    expect(pausesDuring(undefined, relayed)).toEqual([])
    expect(pausesDuring({ pauses: [{ at, ms: 200 }] }, { failure: 'Error' })).toEqual([])
  })
})

describe('links that go quiet together', () => {
  it('finds the moment every relayed link paused, and none on the direct links beside them', () => {
    expect(quietTogether(constrained, [2, 3], [2, 3])).toEqual([
      { route: 'relay', links: 10, fromMs: 19_470, toMs: 22_087, shortestMs: 220, longestMs: 330 },
    ])
    const [moment, ...more] = quietTogether(relayed, 'all', [2, 3])
    expect(more).toEqual([])
    expect(moment).toMatchObject({ route: 'relay', fromMs: 16_633, toMs: 19_645 })
    expect(moment.shortestMs).toBeGreaterThanOrEqual(150)
  })

  it('says nothing when packets were lost or a link kept playing', () => {
    const inbound = report => report.samples.at(-2).clients.flatMap(c => c.media.connections.flatMap(k => k.streams))
    const lossy = structuredClone(relayed), playing = structuredClone(relayed)
    for (const s of lossy.samples.slice(1).flatMap(x => x.clients.flatMap(c => c.media.connections.flatMap(k => k.streams)))) s.packetsLost += 5
    for (const sample of playing.samples) sample.clients[0].media.connections.forEach(k => k.streams.forEach(s => { s.concealedSamples = 0 }))
    expect(inbound(lossy).length).toBeGreaterThan(0)
    expect(quietTogether(lossy, 'all', [2, 3])).toEqual([])
    expect(quietTogether(playing, 'all', [2, 3])).toEqual([])
    expect(quietTogether(undefined, [], [])).toEqual([])
  })
})

it('adds up the busiest programs by name, without paths or arguments', () => {
  expect(busiest(' 310.5 /System/Library/AUHostingServiceXPC_arrow\n  90.0 /usr/local/bin/ffmpeg\n 95.4 /opt/ffmpeg\n  3.0 /usr/sbin/idle\nnot a row\n'))
    .toEqual([{ name: 'AUHostingServiceXPC_arrow', cpu: 311 }, { name: 'ffmpeg', cpu: 185 }])
})
