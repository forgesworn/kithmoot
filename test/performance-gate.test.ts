import { describe, expect, it } from 'vitest'
import { callGateVerdict, GATE_LIMITS, type GateInput, type ListeningReceiver } from './performance-gate.js'
import type { AudioPair, PairReport } from './performance-pairs.js'

const audio = (sender: number, receiver: number, over: Partial<AudioPair> = {}): AudioPair => ({
  sender, receiver, seconds: 30, received: 1500, lost: 0, lossPct: 0, concealedPct: 0,
  jitterBufferMs: 40, jitterMs: 1, sentPackets: 1500, bad: false, reasons: [], ...over,
})
const report = (devices: number, speakers = devices, over: (pair: AudioPair) => AudioPair = pair => pair): PairReport => ({
  thresholds: { concealedPct: 5, lossPct: 3 }, video: [], uplink: [], unmatched: [],
  audio: Array.from({ length: speakers }, (_, s) => Array.from({ length: devices }, (_, r) => [s + 1, r + 1] as const))
    .flat().filter(([s, r]) => s !== r).map(([s, r]) => over(audio(s, r))),
})
const listening = (devices: number, speakers = devices): ListeningReceiver[] =>
  Array.from({ length: devices }, (_, r) => ({
    device: r + 1, presentation: 'call', captureValid: true,
    sources: Array.from({ length: speakers }, (_, s) => s + 1).map(source => source === r + 1
      ? { source, expected: false, scored: null, missing: null, duplicated: null, unexpected: 0, shortestMarkerMs: null, maxRepeatDelayMs: null, settlingScored: null, settlingMissing: null }
      : { source, expected: true, scored: 19, missing: 0, duplicated: 0, unexpected: null, shortestMarkerMs: 290, maxRepeatDelayMs: null, settlingScored: 0, settlingMissing: 0 }),
  }))
const input = (over: Partial<GateInput> = {}): GateInput => ({
  devices: 4, speakers: 4, impaired: [], pairs: report(4), listening: listening(4), markerDurationMs: 300,
  offLoopback: { requests: 0, sockets: 0, iceServers: 0, probes: 4, clients: 4 }, ...over,
})
const kinds = (over: Partial<GateInput>) => callGateVerdict(input(over)).failures.map(f => [f.sender, f.receiver, f.kind])
const withSource = (rows: ListeningReceiver[], receiver: number, sender: number, change: object) => rows.map(row => row.device !== receiver ? row
  : { ...row, sources: row.sources.map(source => source.source === sender ? { ...source, ...change } : source) })

describe('call gate verdict', () => {
  it('passes a call where every pair hears every other', () => {
    expect(callGateVerdict(input())).toMatchObject({ pass: true, expectedPairs: 12, failures: [] })
  })

  it('fails a pair with no measurement, no packets or a connection that changed peer', () => {
    const pairs = report(4)
    pairs.audio = pairs.audio.filter(pair => !(pair.sender === 2 && pair.receiver === 3))
    expect(kinds({ pairs })).toEqual([[2, 3, 'unmeasured']])
    expect(kinds({ pairs: report(4, 4, pair => pair.sender === 1 && pair.receiver === 4 ? { ...pair, received: 0, concealedPct: null } : pair) }))
      .toEqual([[1, 4, 'silent']])
    expect(kinds({ pairs: { ...report(4), unmatched: [{ device: 2, connection: 1, reason: 'peer changed' }] } })).toEqual([[null, 2, 'unmeasured']])
    expect(kinds({ pairs: undefined })).toEqual([[null, null, 'unmeasured']])
  })

  it('holds clean senders to the clean limits and impaired senders to looser ones', () => {
    const lossy = report(4, 4, pair => pair.sender === 2 ? { ...pair, concealedPct: 6, lossPct: 4 } : pair)
    expect(kinds({ pairs: lossy })).toEqual([
      [2, 1, 'concealed'], [2, 1, 'loss'], [2, 3, 'concealed'], [2, 3, 'loss'], [2, 4, 'concealed'], [2, 4, 'loss'],
    ])
    expect(kinds({ pairs: lossy, impaired: [2] })).toEqual([])
    const worse = report(4, 4, pair => pair.receiver === 3 ? {
      ...pair, concealedPct: GATE_LIMITS.impaired.concealedPct + 1, lossPct: GATE_LIMITS.impaired.lossPct + 1,
    } : pair)
    expect(kinds({ pairs: worse, impaired: [1, 2, 3, 4] })).toEqual([
      [1, 3, 'concealed'], [1, 3, 'loss'], [2, 3, 'concealed'], [2, 3, 'loss'], [4, 3, 'concealed'], [4, 3, 'loss'],
    ])
    // Nothing shapes what an impaired device receives, so its incoming pairs keep the clean limits.
    const toImpaired = report(4, 4, pair => pair.receiver === 3 ? { ...pair, concealedPct: 6, lossPct: 4 } : pair)
    expect(kinds({ pairs: toImpaired, impaired: [3] })).toEqual([
      [1, 3, 'concealed'], [1, 3, 'loss'], [2, 3, 'concealed'], [2, 3, 'loss'], [4, 3, 'concealed'], [4, 3, 'loss'],
    ])
  })

  it('requires the listening probe to hear every expected marker once, on every link', () => {
    expect(kinds({ listening: withSource(listening(4), 3, 1, { missing: 1 }), impaired: [1] })).toEqual([[1, 3, 'missing']])
    expect(kinds({ listening: withSource(listening(4), 3, 1, { scored: 0 }) })).toEqual([[1, 3, 'unmeasured']])
    expect(kinds({ listening: withSource(listening(4), 2, 2, { unexpected: 3 }) })).toEqual([[2, 2, 'unexpected']])
    expect(kinds({ listening: listening(4).map(row => row.device === 4 ? { ...row, captureValid: false } : row) })).toEqual([[null, 4, 'invalid']])
    expect(kinds({ listening: listening(4).filter(row => row.device !== 2) })).toEqual([[null, 2, 'unmeasured']])
    expect(kinds({ listening: undefined })).toEqual([[null, null, 'unmeasured']])
  })

  it('lets each listener lose one marker while a cut link settles, and none afterwards', () => {
    const settling = (missing: number, settlingMissing: number) =>
      kinds({ listening: withSource(listening(4), 3, 2, { missing, settlingScored: 5, settlingMissing }), impaired: [2] })
    expect(settling(0, 1)).toEqual([])
    expect(settling(0, 2)).toEqual([[2, 3, 'missing']])
    expect(settling(1, 0)).toEqual([[2, 3, 'missing']])
    expect(settling(1, 1)).toEqual([[2, 3, 'missing']])
  })

  it('lets loss split a marker on an impaired link, but never play it twice', () => {
    const split = withSource(listening(4), 4, 2, { duplicated: 1, maxRepeatDelayMs: 160, shortestMarkerMs: 100 })
    expect(kinds({ listening: split })).toEqual([[2, 4, 'duplicated']])
    expect(kinds({ listening: split, impaired: [2] })).toEqual([])
    expect(kinds({ listening: split, impaired: [4] })).toEqual([[2, 4, 'duplicated']])
    expect(kinds({ listening: withSource(listening(4), 4, 2, { duplicated: 1, maxRepeatDelayMs: 620 }), impaired: [2] })).toEqual([[2, 4, 'duplicated']])
    expect(kinds({ listening: withSource(listening(4), 4, 2, { duplicated: 1, maxRepeatDelayMs: 300 }), impaired: [2] })).toEqual([[2, 4, 'duplicated']])
    expect(kinds({ listening: withSource(listening(4), 4, 2, { duplicated: 1, maxRepeatDelayMs: null }), impaired: [2] })).toEqual([[2, 4, 'duplicated']])
  })

  it('fails a run that reaches beyond loopback, or whose refusal is unproven', () => {
    const away = (change: object) => kinds({ offLoopback: { requests: 0, sockets: 0, iceServers: 0, probes: 4, clients: 4, ...change } })
    expect(away({ requests: 1 })).toEqual([[null, null, 'off-loopback']])
    expect(away({ sockets: 2 })).toEqual([[null, null, 'off-loopback']])
    expect(away({ iceServers: 1 })).toEqual([[null, null, 'off-loopback']])
    expect(away({ probes: 3 })).toEqual([[null, null, 'unmeasured']])
    expect(kinds({ offLoopback: undefined })).toEqual([[null, null, 'unmeasured']])
  })

  it('expects audio only from speakers in a moderated call', () => {
    const verdict = callGateVerdict(input({ devices: 5, speakers: 2, pairs: report(5, 2), listening: listening(5, 2) }))
    expect(verdict).toMatchObject({ pass: true, expectedPairs: 8 })
    const silentAudience = report(5, 2)
    silentAudience.audio = silentAudience.audio.filter(pair => pair.receiver !== 5)
    expect(kinds({ devices: 5, speakers: 2, pairs: silentAudience, listening: listening(5, 2) })).toEqual([[1, 5, 'unmeasured'], [2, 5, 'unmeasured']])
  })
})
