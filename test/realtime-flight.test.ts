import { describe, expect, it } from 'vitest'
import { AudioFlight, ProducerCadence } from './realtime-flight.js'
import { FrameSealer, fragmentPacket } from '../src/realtime/wire.js'

const { flightSummary, continuitySummary, galleryContinuity } = await import(new URL('./realtime-flight.mjs', import.meta.url).href)
const sample = (...rows: unknown[]) => ({ rows, clockShiftMs: 0, overflow: false })
describe('generated single-host microphone timing', () => {
  it('attributes a 250 ms delay to the uplink and keeps missing packets out of decoder percentiles', () => {
    const source = sample([7, { capture: 1000, sent: 1010 }], [8, { capture: 1020, sent: 1030 }])
    const relay = sample([8, { entered: 1032, left: 1035 }], [7, { entered: 1260, left: 1264 }])
    const listener = sample([7, { received: 1267, submitted: 1268, decoded: 1270 }], [8, { received: 1038 }])
    const result = flightSummary(source, relay, listener)
    expect(result).toMatchObject({ sent: 2, complete: 1, invalid: 0, shifted: false, truncated: false })
    expect(result).not.toHaveProperty('rows')
    const stats = result.milliseconds
    expect(stats.sendToOperator).toEqual({ samples: 2, median: 2, p95: 250, max: 250, over200ms: 1 })
    expect(stats.inOperator.max).toBe(4)
    expect(stats.operatorToBrowser.max).toBe(3)
    expect(stats.captureToBrowser).toMatchObject({ samples: 2, max: 267 })
    expect(stats.browserToDecode).toMatchObject({ samples: 1, max: 1 })
    expect(stats.inDecoder.max).toBe(2)
    expect(stats.captureToDecode).toMatchObject({ samples: 1, max: 270 })
  })

  it('reports clock changes, reversed samples, truncation and absent data', () => {
    const source = sample([1, { capture: 100, sent: 110 }])
    const reversed = sample([1, { entered: 106, left: 120 }])
    const result = flightSummary(source, reversed, { ...sample(), overflow: true })
    expect(result).toMatchObject({ invalid: 1, truncated: true })
    expect(result.milliseconds.sendToOperator).toMatchObject({ samples: 0, median: null, p95: null, max: null })
    expect(flightSummary({ ...source, clockShiftMs: 18 }, sample(), sample()).milliseconds).toBeNull()
  })

  it('samples only one audio publication and joins decoder output by encoded timestamp', () => {
    const pub = { id: '12'.repeat(16), sender: 'ab'.repeat(32) }
    const sealer = new FrameSealer(pub, new Uint8Array(32))
    const frame = { kind: 'audio' as const, type: 'key' as const, timestampUs: 998765,
      durationUs: 20000, data: new Uint8Array([3, 2, 1]) }
    const [packet] = fragmentPacket(sealer.seal(frame).packet)
    const [picture] = fragmentPacket(sealer.seal({ ...frame, kind: 'video' }).packet)
    const probe = new AudioFlight(pub.id)
    const other = new AudioFlight('34'.repeat(16))
    other.packet(packet, 'received')
    probe.packet(picture, 'received')
    probe.packet(packet, 'received', 1000)
    probe.packet(packet, 'received', 1200)
    probe.decoder(999999, 'decoded')
    expect(probe.read().rows).toEqual([[0, { received: probe.origin + 1000 }]])
    probe.decoder(frame.timestampUs, 'submitted')
    probe.decoder(frame.timestampUs, 'decoded')
    expect(probe.read().rows[0][1]).toHaveProperty('decoded')
    expect(other.read().rows).toEqual([])
    expect(JSON.stringify(probe.read())).not.toContain(pub.id)
    sealer.close()
  })
})

describe('generated audio continuity on independent clocks', () => {
  const order = ['capture', 'sent', 'entered', 'left', 'received', 'submitted', 'decoded']
  function gaps(...elapsed: number[]) {
    const build = (origin: number, start: number, end: number) => sample(...[0, 1].map(i => [
      4 + i, Object.fromEntries(order.slice(start, end).map((key, j) => [key, origin + j * 1000 + i * elapsed[start + j]])),
    ]))
    return [build(9e9, 0, 2), build(1e6, 2, 4), build(2e8, 4, 7)]
  }

  it('separates interior omissions from overtaking, including arrivals on the same clock tick', () => {
    const source = sample(...[0, 1, 2, 3, 4, 5, 6, 7].map(n => [n, { capture: n, sent: n }]))
    const relay = sample(...[1, 2, 3, 4, 5, 6, 7].map(n => [n, { entered: n + 100, left: n + 101 }]))
    const heard = (n: number, t: number) => [n, { received: t, submitted: t, decoded: t }]
    const listener = sample(heard(1, 0), heard(3, 1), [2, { received: 1 }], heard(6, 2), [4, { received: 5 }])
    const result = continuitySummary(source, relay, listener).sequence
    expect(result.sent.observed).toBe(6)
    expect(result.entered.absent).toBe(0)
    expect(result.received).toEqual({ observed: 5, absent: 1, reordered: 2, notSubmitted: 2, maxBehind: 2, maxWaitMs: 3 })
    expect(result.submitted).toMatchObject({ absent: 2, reordered: 0 })
    expect(result.decoded.absent).toBe(0)
  })

  it('measures from the first overtaking frame, even if several more pass before recovery', () => {
    const ids = [0, 1, 2, 3, 4]
    const source = sample(...ids.map(n => [n, { capture: n, sent: n }]))
    const relay = sample(...ids.map(n => [n, { entered: n, left: n }]))
    const listener = sample(...[0, 2, 3, 4, 1].map((n, t) => [n, { received: t, submitted: 4, decoded: 5 }]))
    const result = continuitySummary(source, relay, listener).sequence
    expect(result.received).toMatchObject({ reordered: 1, notSubmitted: 0, maxBehind: 3, maxWaitMs: 3 })
    expect(result.submitted).toMatchObject({ absent: 0, reordered: 0 })
    expect(continuitySummary(source, sample(), listener).sequence).toBeNull()
  })

  it('measures the median interval between the ends of recurring pauses on one clock', () => {
    const listener = sample(...[0, 110, 130, 590, 610, 1110].map((decoded, i) => [i, { decoded }]))
    const result = continuitySummary(sample(), sample(), listener)
    expect(result.intervals.decoded).toMatchObject({ over80: 3, medianRepeatOver80Ms: 500 })
    expect(result.decodedOver80.unmatched).toBe(3)
  })

  it.each(order)(
    'identifies the first sustained gap at %s despite unrelated clock origins', name => {
      const result = continuitySummary(...gaps(...order.map((_, i) => i < order.indexOf(name) ? 20 : 210)))
      expect(result.complete).toBe(1)
      expect(result.decodedOver150.firstObserved[name]).toBe(1)
      expect(result.intervals.decoded).toEqual({ samples: 2, maxMs: 210, over80: 1, over150: 1, medianRepeatOver80Ms: null })
      expect(JSON.stringify(result)).not.toContain('9000000000')
      expect(result).not.toHaveProperty('rows')
    },
  )

  it('matches only the page transition on the listener clock and keeps its first gap', () => {
    const source = sample(...[1, 2, 3, 4].map(i => [i, { capture: 5000 + i * 20, sent: 5010 + i * 20 }]))
    const operator = sample(...[1, 2, 3, 4].map(i => [i, { entered: i * 20, left: 1 + i * 20 }]))
    const receiver = sample(...[100, 120, 320, 620].map((t, i) =>
      [i + 1, { received: 10000 + t, submitted: 10001 + t, decoded: 10002 + t }]))
    const result = galleryContinuity(source, operator, receiver, 10122, 10322)
    expect(result.intervals.sent.samples).toBe(2)
    expect(result.intervals.decoded.maxMs).toBe(200)
    expect(result.decodedOver150.firstObserved.received).toBe(1)
    expect(galleryContinuity(source, operator, receiver, 1, 10322)).toBeNull()
    expect(galleryContinuity(source, operator, receiver, 10122, 10321)).toBeNull()
  })

  it('counts the final continuous gap and keeps the thresholds strict', () => {
    const result = continuitySummary(...gaps(180, 80, 90, 150, 151, 166, 170))
    expect(result.decodedOver80.firstObserved.entered).toBe(1)
    expect(result.decodedOver150.firstObserved.received).toBe(1)
    expect(result.intervals.sent.over80).toBe(0)
    expect(result.intervals.left.over150).toBe(0)
  })

  it('does not assign a delay to a missing, skipped or reordered pair', () => {
    const [a, b, c] = gaps(20, 20, 20, 20, 170, 170, 170)
    const missing = { ...b, rows: b.rows.slice(1), overflow: true }
    const reordered = sample([5, { entered: 100, left: 101 }], [4, { entered: 120, left: 121 }])
    const skipped = sample([4, { decoded: 20 }], [6, { decoded: 190 }])
    for (const inputs of [[a, missing, c], [a, reordered, c], [a, b, skipped]]) {
      expect(continuitySummary(...inputs)).toMatchObject({ complete: 0, decodedOver150: { unmatched: 1 } })
    }
    expect(continuitySummary(a, missing, c)).toMatchObject({ truncated: true, intervals: { entered: { maxMs: null } } })
  })
})

describe('producer callback intervals', () => {
  it('observes ongoing starvation across windows without confusing packet arrivals and decoder output', () => {
    const probe = new ProducerCadence()
    expect(probe.take(90).received).toEqual({ count: 0, longestMs: null })
    probe.received.mark(100)
    probe.submitted.mark(101)
    probe.decoded.mark(104)
    probe.received.mark(120)
    probe.received.mark(136)
    expect(probe.take(140)).toEqual({
      received: { count: 3, longestMs: 20 }, submitted: { count: 1, longestMs: 39 }, decoded: { count: 1, longestMs: 36 },
    })
    expect(probe.take(305).decoded).toEqual({ count: 0, longestMs: 201 })
    probe.decoded.mark(330)
    expect(probe.take(331).decoded).toEqual({ count: 1, longestMs: 226 })
    probe.decoded.mark(350)
    expect(probe.take(352).decoded).toEqual({ count: 1, longestMs: 20 })
  })
})
