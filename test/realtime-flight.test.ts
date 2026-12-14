import { describe, expect, it } from 'vitest'
import { AudioFlight } from './realtime-flight.js'
import { FrameSealer, fragmentPacket } from '../src/realtime/wire.js'

const { flightSummary } = await import(new URL('./realtime-flight.mjs', import.meta.url).href)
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
