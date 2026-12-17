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
  media(_kind: number, _ms: number, _data: Uint8Array) {}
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

it.each([false, true])('withdrawal closes all idle outputs with Listen only %s', async listen => {
  class Radio extends Stub { static audioOnly() { return new Radio() } }
  const count = listen ? 3 : 2
  const credentials = await disposableCertificate()
  const abort = new AbortController()
  const before = Stub.freed
  let reads = 0
  const server = createServer(credentials, socket => {
    socket.once('data', () => { if (++reads === count) abort.abort(new Error('Withdrawn')) })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  try {
    const input = new PassThrough()
    const destination = `rtmps://localhost:${(server.address() as AddressInfo).port}/live`
    const publish = sapflowPublisher(Radio, {
      destination, streamKey, lowStreamKey: 'other', audioStreamKey: listen ? 'sound' : undefined, ca: credentials.cert,
    })
    await expect(publish(input, SAPFLOW_SAMPLES, AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]))).rejects.toThrow('Withdrawn')
    expect(input.destroyed).toBe(true)
    expect(Stub.freed - before).toBe(count)
  } finally { server.close() }
})

it.each([false, true])('losing an output after publication closes its siblings with Listen only %s', async listen => {
  // Use the TLS byte stream to drop the sound output (or second picture)
  // only once every connection has received its first AAC access unit.
  class Radio extends Stub {
    static audioOnly() { return new Radio('', 'sound') }
    private pendingAudio = false
    constructor(_app: string, private readonly key: string) { super() }
    override media(kind: number) { this.pendingAudio = kind === 1 }
    override take() {
      if (!this.pendingAudio) return new Uint8Array()
      this.pendingAudio = false
      return new Uint8Array([this.key === (listen ? 'sound' : 'other') ? 1 : 0])
    }
  }
  const credentials = await disposableCertificate()
  const before = Stub.freed
  const count = listen ? 3 : 2
  let reads = 0
  let disconnect: (() => void) | undefined
  const server = createServer(credentials, socket => {
    socket.once('data', data => {
      if (data[0] === 1) disconnect = () => socket.end()
      if (++reads === count) disconnect?.()
    })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  try {
    const input = new PassThrough()
    input.write(dual)
    const destination = `rtmps://localhost:${(server.address() as AddressInfo).port}/live`
    const publish = sapflowPublisher(Radio, {
      destination, streamKey, lowStreamKey: 'other', audioStreamKey: listen ? 'sound' : undefined, ca: credentials.cert,
    })
    await expect(publish(input, SAPFLOW_SAMPLES, AbortSignal.timeout(4000))).rejects.toThrow(/disconnected/)
    expect(reads).toBe(count)
    expect(input.destroyed).toBe(true)
    expect(Stub.freed - before).toBe(count)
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

it('requires a distinct audio event and a binding that declares audio-only tracks', () => {
  const options = { destination: 'rtmps://localhost/live', streamKey: 'main?pass=a', lowStreamKey: 'small?pass=a' }
  class Radio extends Stub { static audioOnly() { return new Radio() } }
  for (const audioStreamKey of ['', 'abc\n', 'bad key', 'x'.repeat(513), 'main?pass=b', 'small', '?pass=a', 'small?pass=a']) {
    expect(() => sapflowPublisher(Radio, { ...options, audioStreamKey })).toThrow(/audio event/)
  }
  expect(() => sapflowPublisher(Stub, { ...options, audioStreamKey: 'sound' })).toThrow(/rebuild/i)
})

it('shares identical AAC timestamps and bytes with Listen only and sends it no video', async () => {
  const credentials = await disposableCertificate()
  const server = createServer(credentials, socket => { socket.resume() })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const seen = new Map<string, number[][]>()
  class Radio extends Stub {
    constructor(_app: string, readonly key: string) { super(); seen.set(key, []) }
    static audioOnly(app: string, key: string) { return new Radio(app, 'audio:' + key) }
    override media(kind: number, ms: number, data: Uint8Array) {
      seen.get(this.key)!.push([kind, ms, ...data])
    }
  }
  try {
    const destination = `rtmps://localhost:${(server.address() as AddressInfo).port}/live`
    const send = sapflowPublisher(Radio, {
      destination, streamKey, lowStreamKey: 'small', audioStreamKey: 'sound', ca: credentials.cert,
    })
    await send(Readable.from([dual, unit(1, 50)]), SAPFLOW_SAMPLES, AbortSignal.timeout(4000))
    const sound = seen.get('audio:sound')
    expect(sound).toEqual([[0, 0, 10], [1, 0, 11], [1, 50, 11]])
    for (const key of [streamKey, 'small']) {
      expect(seen.get(key)!.filter(row => row[0]! < 2)).toEqual(sound)
      expect(seen.get(key)!.filter(row => row[0]! >= 2).map(row => row[0])).toEqual([2, 3, 4])
    }
  } finally { server.close() }
})
