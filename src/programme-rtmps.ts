import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { isIP } from 'node:net'
import type { Readable } from 'node:stream'
import { checkServerIdentity, connect } from 'node:tls'
import { programmeDestination, type ProgrammePublisherOptions } from './programme-publisher.js'
import { SAMPLE_HEADER, SAMPLE_LIMIT, SAPFLOW_SAMPLES } from './programme-wire.js'

/** Node bindings built from tool/sapflow-rtmp. No network access in WASM. */
interface Publisher {
  ready(): boolean
  receive(bytes: Uint8Array, now: bigint): void
  tick(now: bigint): void
  pending(): number
  take(): Uint8Array
  media(type: number, ms: number, data: Uint8Array): void
  finish(): void
  free(): void
}

type Binding = new (app: string, key: string, url: string, seed: bigint) => Publisher
type Options = Pick<ProgrammePublisherOptions, 'destination' | 'streamKey' | 'lowStreamKey' | 'ca'>

// WebSocket boundaries have no relationship to sample boundaries. Hold
// at most one partial record, even for a large keyframe sent in pieces.
export async function* programmeSamples(input: Readable, dual: boolean) {
  const header = new Uint8Array(SAMPLE_HEADER)
  const view = new DataView(header.buffer)
  let payload: Uint8Array | undefined
  let filled = 0
  const last = [-1, -1, -1]
  const active = [false, false, false]
  for await (const chunk of input) {
    if (!(chunk instanceof Uint8Array)) throw new Error('Expected binary programme data.')
    let offset = 0
    while (offset < chunk.length) {
      const part = payload ?? header
      const n = Math.min(part.length - filled, chunk.length - offset)
      part.set(chunk.subarray(offset, offset + n), filled)
      filled += n
      offset += n
      if (filled !== part.length) continue
      filled = 0
      const kind = header[0]!
      const ms = view.getUint32(1)
      const track = kind < 2 ? 0 : kind < 5 ? 1 : 2
      if (!payload) {
        const size = view.getUint32(5)
        if (kind > (dual ? 7 : 4) || !size || size > SAMPLE_LIMIT || ms < last[track]!) {
          throw new Error('Invalid programme sample header.')
        }
        payload = new Uint8Array(size)
        continue
      }
      const type = track === 2 ? kind - 3 : kind
      if (type === 0 || type === 2) active[track] = false
      else {
        if (last[track] === -1 || (!active[track] && type === 4)) throw new Error('Missing programme configuration or keyframe.')
        active[track] = true
      }
      last[track] = ms
      yield { type, ms, track, payload }
      payload = undefined
    }
  }
  if (filled || payload || !active[0] || !active[1] || (dual && !active[2])) throw new Error('Incomplete programme feed.')
}

async function openOutput(Output: Binding, destination: URL, key: string, ca: Options['ca'],
  signal: AbortSignal, fail: (reason: unknown) => void) {
  signal.throwIfAborted()
  const hostname = destination.hostname.replace(/^\[|\]$/g, '')
  const socket = connect({
    host: hostname, port: Number(destination.port || 443), ca, minVersion: 'TLSv1.2',
    ...(isIP(hostname) ? {} : { servername: hostname }),
    rejectUnauthorized: true,
    checkServerIdentity: (_, certificate) => checkServerIdentity(hostname, certificate),
  })
  let publisher: Publisher | undefined
  let timer: NodeJS.Timeout | undefined
  let wake: (() => void) | undefined
  let writing = false
  let done = false
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    clearInterval(timer)
    signal.removeEventListener('abort', close)
    socket.destroy()
    publisher?.free()
    wake?.()
  }
  signal.addEventListener('abort', close, { once: true })
  socket.on('error', fail)
  const disconnected = () => { if (!done && !closed) fail(new Error('RTMPS destination disconnected.')) }
  socket.once('end', disconnected)
  socket.once('close', disconnected)
  socket.setTimeout(15_000, () => fail(new Error('RTMPS destination timed out.')))
  try {
    await once(socket, 'secureConnect', { signal })
    signal.throwIfAborted()
    socket.setNoDelay(true)
    const started = performance.now()
    const now = () => BigInt(Math.floor(performance.now() - started))
    const client = publisher = new Output(destination.pathname.slice(1), key,
      'rtmps://' + destination.host + destination.pathname, randomBytes(8).readBigUInt64BE())
    // One outstanding TLS write. A blocked peer must not accumulate
    // unbounded output, even when it still sends acknowledgements.
    let deadline = Infinity
    const pump = (bytes?: Uint8Array) => {
      if (closed || done) return
      try {
        if (performance.now() > deadline) throw new Error('RTMPS output fell behind.')
        if (bytes) client.receive(bytes, now())
        else client.tick(now())
        if (!writing) {
          const output = client.take()
          if (output.length) {
            writing = true
            deadline = performance.now() + 1000
            socket.write(output, error => {
              writing = false
              deadline = Infinity
              if (error) fail(error)
              else pump()
            })
          }
        }
        wake?.()
      } catch (error) { fail(error) }
    }
    const wait = async (starting = false) => {
      for (;;) {
        signal.throwIfAborted()
        if (!writing && !client.pending() && (!starting || client.ready())) return
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
      }
    }
    socket.on('data', pump)
    timer = setInterval(pump, 100)
    pump()
    await wait(true)
    return {
      async write(type: number, ms: number, bytes: Uint8Array) {
        signal.throwIfAborted()
        client.media(type, ms, bytes)
        pump()
        await wait()
      },
      async finish() {
        signal.throwIfAborted()
        client.finish()
        pump()
        await wait()
        done = true
        socket.end()
        await once(socket, 'finish', { signal })
      },
    }
  } catch (error) {
    close()
    throw error
  }
}

/** Build an operator-owned publisher. Either output failing ends both.
 * The caller's input contains only H.264/AAC and no provider credentials. */
export function sapflowPublisher(Output: Binding, options: Options) {
  const destination = programmeDestination(options)
  const { streamKey, lowStreamKey, ca } = options
  return async (input: Readable, mimeType: string, external: AbortSignal) => {
    if (mimeType !== SAPFLOW_SAMPLES) throw new Error('This receiver needs an encoded Sapflow feed.')
    const failure = new AbortController()
    const signal = AbortSignal.any([external, failure.signal])
    const stop = () => input.destroy()
    signal.throwIfAborted()
    signal.addEventListener('abort', stop, { once: true })
    const connectOutput = (key: string) => openOutput(Output, destination, key, ca, signal, reason => failure.abort(reason))
    try {
      const [full, low] = await Promise.all([connectOutput(streamKey), lowStreamKey ? connectOutput(lowStreamKey) : undefined])
      for await (const { type, ms, track, payload } of programmeSamples(input, !!low)) {
        if (track === 0 && low) await Promise.all([full.write(type, ms, payload), low.write(type, ms, payload)])
        else await (track === 2 ? low! : full).write(type, ms, payload)
      }
      await Promise.all([full.finish(), low?.finish()])
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', stop)
      failure.abort()
      input.destroy()
    }
  }
}
