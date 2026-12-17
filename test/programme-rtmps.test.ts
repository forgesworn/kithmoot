import { createServer as httpServer } from 'node:http'
import { WebSocket } from 'ws'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { PassThrough, Readable } from 'node:stream'
import { createServer } from 'node:tls'
import { expect, it } from 'vitest'
import { createProgrammeIngress } from '../src/programme-ingress.js'
import { programmeSamples, sapflowPublisher } from '../src/programme-rtmps.js'
import { PROGRAMME_PROTOCOL, PROGRAMME_TICKET, programmeMode, SAMPLE_HEADER, SAMPLE_LIMIT, SAPFLOW_SAMPLES } from '../src/programme-wire.js'
import { disposableCertificate } from './programme-certificate.js'

function unit(kind: number, ms = 0, size = 1) {
  const b = Buffer.alloc(SAMPLE_HEADER + 1)
  b[0] = kind
  b.writeUInt32BE(ms, 1)
  b.writeUInt32BE(size, 5)
  b[SAMPLE_HEADER] = kind + 10
  return b
}

const full = Buffer.concat([unit(0), unit(1), unit(2), unit(3)])
const dual = Buffer.concat([full, unit(5), unit(6), unit(7, 40), unit(4, 40)])
const parse = (pieces: Buffer[], low = false) => Array.fromAsync(programmeSamples(Readable.from(pieces), low))

it('preserves split headers, payloads and sample boundaries in both renditions', async () => {
  const bytes = Buffer.concat([dual, unit(1, 50, 3), Buffer.from([13, 14])])
  const result = await parse(Array.from(bytes, b => Buffer.from([b])), true)
  expect(result).toEqual(await parse([bytes], true))
  expect(result.map(s => [s.track, s.type])).toEqual([[0, 0], [0, 1], [1, 2], [1, 3], [2, 2], [2, 3], [2, 4], [1, 4], [0, 1]])
  expect(result.at(-1)?.payload).toEqual(new Uint8Array([11, 13, 14]))
})

it('rejects incomplete, excessive, backwards and undeclared samples', async () => {
  for (const bytes of [Buffer.alloc(0), full.subarray(0, -1), unit(1), unit(4), dual, unit(8), unit(0, 0, 0),
    unit(0, 0, SAMPLE_LIMIT + 1), Buffer.concat([full, unit(4, 60), unit(4, 40)]),
    Buffer.concat([full, unit(2), unit(4)]), Buffer.concat([full, unit(3).subarray(0, 3)])]) {
    await expect(parse([bytes])).rejects.toThrow(/programme/)
  }
  await expect(parse([full], true)).rejects.toThrow(/Incomplete/)
})

it('binds the rendition count to the ticket without shortening the random value', async () => {
  for (const mode of ['single', 'dual', 'container'] as const) {
    const ingress = createProgrammeIngress({ mode, destination: 'test', origin: 'https://example.invalid', async publish() {} })
    try {
      const ticket = ingress.issueTicket()
      expect(PROGRAMME_TICKET.test(ticket)).toBe(true)
      expect(programmeMode(ticket)).toBe(mode)
      expect(ticket).toMatch(/[a-f0-9]{64}$/)
      expect(PROGRAMME_TICKET.test(ticket.slice(1))).toBe(false)
    } finally { await ingress.close() }
  }
})

// A test binding to observe the TLS boundary without loading the optional WASM.
class Stub {
  static created = 0
  static freed = 0
  sent = false
  constructor() { Stub.created++ }
  ready() { return true }
  pending() { return 0 }
  take() {
    if (this.sent) return new Uint8Array()
    this.sent = true
    return new Uint8Array([3])
  }
  tick() {}
  receive() {}
  media() {}
  finish() {}
  free() { Stub.freed++ }
}
const streamKey = 'test'

it('requires trusted TLS with a matching hostname before starting Sapflow', async () => {
  const credentials = await disposableCertificate()
  const server = createServer(credentials)
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const before = Stub.created
  try {
    const port = (server.address() as AddressInfo).port
    for (const [host, ca] of [['localhost', undefined], ['127.0.0.1', credentials.cert]] as const) {
      const publish = sapflowPublisher(Stub, { destination: `rtmps://${host}:${port}/live`, streamKey, ca })
      await expect(publish(new PassThrough(), SAPFLOW_SAMPLES, AbortSignal.timeout(4000))).rejects.toThrow(/cert|self.signed/i)
    }
    expect(Stub.created).toBe(before)
  } finally { server.close() }
})

it('withdrawal interrupts an idle dual publication and closes both outputs', async () => {
  const credentials = await disposableCertificate()
  const abort = new AbortController()
  const before = Stub.freed
  let reads = 0
  const server = createServer(credentials, socket => {
    socket.once('data', () => { if (++reads === 2) abort.abort(new Error('Withdrawn')) })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  try {
    const input = new PassThrough()
    const destination = `rtmps://localhost:${(server.address() as AddressInfo).port}/live`
    const publish = sapflowPublisher(Stub, { destination, streamKey, lowStreamKey: 'other', ca: credentials.cert })
    await expect(publish(input, SAPFLOW_SAMPLES, AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]))).rejects.toThrow('Withdrawn')
    expect(input.destroyed).toBe(true)
    expect(Stub.freed - before).toBe(2)
  } finally { server.close() }
})

it('losing one receiver cancels its sibling and ends an idle read', async () => {
  const credentials = await disposableCertificate()
  const before = Stub.freed
  let reads = 0
  const server = createServer(credentials, socket => {
    socket.once('data', () => { if (++reads === 2) socket.end() })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  try {
    const input = new PassThrough()
    const destination = `rtmps://localhost:${(server.address() as AddressInfo).port}/live`
    const publish = sapflowPublisher(Stub, { destination, streamKey, lowStreamKey: 'other', ca: credentials.cert })
    await expect(publish(input, SAPFLOW_SAMPLES, AbortSignal.timeout(4000))).rejects.toThrow(/disconnected/)
    expect(input.destroyed).toBe(true)
    expect(Stub.freed - before).toBe(2)
  } finally { server.close() }
})

it('refuses mismatched formats and replay before starting the publisher', async () => {
  const origin = 'https://example.invalid'
  const destination = 'fixture'
  let started = 0
  const ingress = createProgrammeIngress({ origin, destination, mode: 'single', async publish(input) {
    started++
    for await (const _ of input) { /* drain */ }
  } })
  const server = httpServer()
  server.on('upgrade', ingress.upgrade)
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/programme`
  async function attempt(ticket: string, mimeType: string) {
    const wire = new WebSocket(url, PROGRAMME_PROTOCOL, { origin })
    await once(wire, 'open')
    wire.on('message', data => { if (String(data) === 'ready') wire.send('end') })
    wire.send(JSON.stringify({ ticket, destination, mimeType }))
    const [code] = await once(wire, 'close')
    return code
  }
  try {
    const ticket = ingress.issueTicket()
    expect(await attempt(ticket, 'video/webm')).toBe(1008)
    expect(await attempt(ticket.replace('sf1-', 'sf2-'), SAPFLOW_SAMPLES)).toBe(1008)
    expect(await attempt(ticket.slice(4), SAPFLOW_SAMPLES)).toBe(1008)
    expect(started).toBe(0)
    expect(await attempt(ticket, SAPFLOW_SAMPLES)).toBe(1000)
    expect(await attempt(ticket, SAPFLOW_SAMPLES)).toBe(1008)
    expect(started).toBe(1)
  } finally { await ingress.close(); server.close() }
})
