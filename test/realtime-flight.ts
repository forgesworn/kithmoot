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
