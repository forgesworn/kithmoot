// Opt-in loopback rehearsal only. Keep at most 163 seconds of one 50 Hz
// microphone in memory. No packet bytes, keys or source IDs in samples.
import { inspectDatagram } from '../src/realtime/wire.js'

type Point = 'sent' | 'entered' | 'left' | 'received' | 'submitted' | 'decoded'
type Row = Partial<Record<Point | 'capture', number>>
export class AudioFlight {
  readonly rows = new Map<number, Row>()
  readonly stamps = new Map<number, Row>()
  readonly origin = performance.timeOrigin
  readonly initialOffset = Date.now() - performance.now()
  overflow = false
  constructor(readonly publication: string) {}

  packet(bytes: Uint8Array, point: 'sent' | 'entered' | 'left' | 'received', at = performance.now()) {
    const header = inspectDatagram(bytes)
    if (header?.kind !== 'audio' || header.count !== 1 || header.publication !== this.publication) return
    let row = this.rows.get(header.sequence)
    if (!row) {
      if (this.rows.size >= 8192) { this.overflow = true; return }
      row = {}
      this.rows.set(header.sequence, row)
    }
    if (row[point] !== undefined) return
    row[point] = this.origin + at
    if (point === 'sent') row.capture = this.origin + header.timestampUs / 1000
    if (point === 'received') this.stamps.set(header.timestampUs, row)
  }

  decoder(timestamp: number, point: 'submitted' | 'decoded') {
    const row = this.stamps.get(timestamp)
    if (row) row[point] ??= this.origin + performance.now()
  }

  read() {
    return { rows: [...this.rows], overflow: this.overflow,
      clockShiftMs: Math.abs(Date.now() - performance.now() - this.initialOffset) }
  }
}

// The full packet trace fills up after about 163 seconds. A programme can
// last hours. Keep only counts and the longest interval between callbacks
// per input on the producer's clock. Never retain datagrams or timestamps
// from the sender. Include a gap still open at the end of a sample.
class Cadence {
  private count = 0
  private longest = 0
  private last?: number

  mark(now: number) {
    if (this.last !== undefined) this.longest = Math.max(this.longest, now - this.last)
    this.last = now
    this.count++
  }

  take(now: number) {
    const longestMs = this.last === undefined ? null : Math.max(this.longest, now - this.last)
    const count = this.count
    this.longest = this.count = 0
    return { count, longestMs }
  }
}

export class ProducerCadence {
  readonly received = new Cadence()
  readonly submitted = new Cadence()
  readonly decoded = new Cadence()

  take(now: number) {
    return { received: this.received.take(now), submitted: this.submitted.take(now), decoded: this.decoded.take(now) }
  }
}
