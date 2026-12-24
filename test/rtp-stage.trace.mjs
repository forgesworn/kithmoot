// Bounded packet timing for generated sound on one test host. Hold the RTP
// clock and one or two monotonic times. Never payloads, keys or addresses.
export class PacketRing {
  #rows
  #next = 0
  constructor(size = 512) {
    if (!Number.isSafeInteger(size) || size < 1 || size > 4096) throw Error('Invalid packet ring')
    this.#rows = Array(size)
  }
  add(stamp, ...at) { this.#rows[this.#next++ % this.#rows.length] = [stamp, ...at.map(ms => Math.round(ms * 10) / 10)] }
  rows() {
    const start = Math.max(0, this.#next - this.#rows.length)
    return Array.from({ length: this.#next - start }, (_, i) => this.#rows[(start + i) % this.#rows.length])
  }
}

// When did the controller interrogate the clients? A monitor can add the
// load it is trying to observe.
export function controlSpans(limit = 2048) {
  const rows = []
  const now = () => Math.round((performance.timeOrigin + performance.now()) * 10) / 10
  return {
    begin(method, clients) {
      const row = [method, clients, now(), null]
      rows.push(row)
      if (rows.length > limit) rows.shift()
      return () => { row[3] = now() }
    },
    rows: () => rows,
  }
}
