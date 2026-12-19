import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { PassThrough, type Duplex, type Readable } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { PROGRAMME_FRAME_BYTES, PROGRAMME_PROTOCOL, PROGRAMME_TICKET, programmeMimeType, SAPFLOW_SAMPLES, type ProgrammeMode } from './programme-wire.js'

export interface ProgrammeIngressOptions {
  /** Exact origin of the app allowed to open this receiver. */
  origin: string
  /** Operator-selected identity for the output, such as a YouTube channel ID. */
  destination: string
  mode?: ProgrammeMode
  /** Open the configured provider feed. Must abort and resolve cleanup on signal. */
  publish(input: Readable, mimeType: string, signal: AbortSignal): Promise<void>
}

const TICKET_SECONDS = 120
const MAX_PENDING = 8

/** One operator-owned output. Attach upgrade() at the caller's chosen HTTPS
 * route. Tickets are single-use, bound to the configured destination and never
 * placed in URLs. The callback closes over the provider's private configuration. */
export function createProgrammeIngress({ origin, destination, publish, mode = 'container' }: ProgrammeIngressOptions) {
  const prefix = mode === 'single' ? 'sf1-' : mode === 'dual' ? 'sf2-' : ''
  const app = new URL(origin)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(app.hostname)
  if (app.origin !== origin || (app.protocol !== 'https:' && !(loopback && app.protocol === 'http:')) ||
      !destination || destination.length > 128) {
    throw new TypeError('Configure a programme origin and destination.')
  }
  const server = new WebSocketServer({ noServer: true, maxPayload: PROGRAMME_FRAME_BYTES, perMessageDeflate: false })
  const sockets = new Set<WebSocket>()
  const encoder = new TextEncoder()
  let ticket: { key: string; expiresAt: number } | undefined
  let publishing: Promise<void> | undefined
  let closed = false

  function attach(socket: WebSocket): void {
    sockets.add(socket)
    const signal = new AbortController()
    let input: PassThrough | undefined
    let pending = false
    let phase: 'ticket' | 'media' | 'ended' | 'closed' = 'ticket'
    let timer: ReturnType<typeof setTimeout>
    function setDeadline(ms: number): void {
      clearTimeout(timer)
      timer = setTimeout(() => terminate(), ms)
      timer.unref()
    }
    function terminate(notify = false): void {
      if (phase === 'closed') return
      phase = 'closed'
      clearTimeout(timer)
      signal.abort()
      input?.destroy()
      if (notify && socket.readyState === WebSocket.OPEN) socket.close(1008, 'Programme feed declined')
      else socket.terminate()
    }
    function start(data: RawData): void {
      const request = handshake(data)
      if (!request || publishing || !ticket || ticket.expiresAt <= Date.now() || request.destination !== destination ||
          !request.ticket.startsWith(prefix) || request.ticket.length !== ticket.key.length ||
          (request.mimeType === SAPFLOW_SAMPLES) !== (mode !== 'container') ||
          !timingSafeEqual(encoder.encode(ticket.key), encoder.encode(request.ticket))) return terminate(true)
      ticket = undefined
      phase = 'media'
      const stream = input = new PassThrough({ highWaterMark: PROGRAMME_FRAME_BYTES })
      stream.on('error', () => terminate())
      setDeadline(8000)
      publishing = Promise.resolve().then(() => publish(stream, request.mimeType, signal.signal)).then(() => {
        if (phase !== 'ended') return terminate()
        clearTimeout(timer)
        phase = 'closed'
        socket.send('done', () => socket.close(1000))
      }).catch(() => terminate(true)).finally(() => { publishing = undefined })
      socket.send('ready')
    }
    setDeadline(5000)
    socket.once('error', () => terminate())
    socket.once('close', () => { sockets.delete(socket); terminate() })
    socket.on('message', (data, binary) => {
      if (phase === 'ticket' && !binary) return start(data)
      if (phase !== 'media' || pending || !input) return terminate()
      if (!binary && data instanceof Uint8Array && data.length === 3 && new TextDecoder().decode(data) === 'end') {
        phase = 'ended'
        setDeadline(15000)
        input.end()
        return
      }
      if (!binary || !(data instanceof Uint8Array) || !data.length) return terminate()
      setDeadline(8000)
      pending = true
      input.write(data, error => {
        if (error) return terminate()
        if (phase !== 'media' || socket.readyState !== WebSocket.OPEN) return
        pending = false
        socket.send('ack')
      })
    })
  }

  return {
    issueTicket(): string {
      if (closed || publishing) throw new Error('The programme receiver is busy or closed.')
      const key = prefix + randomBytes(32).toString('hex')
      ticket = { key, expiresAt: Date.now() + TICKET_SECONDS * 1000 }
      return key
    },
    upgrade(request: IncomingMessage, socket: Duplex, head: Uint8Array): void {
      if (closed || request.headers.origin !== origin ||
          request.headers['sec-websocket-protocol'] !== PROGRAMME_PROTOCOL || sockets.size >= MAX_PENDING) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        return
      }
      server.handleUpgrade(request, socket, head as Parameters<WebSocketServer['handleUpgrade']>[2], attach)
    },
    async close(): Promise<void> {
      closed = true
      ticket = undefined
      for (const socket of sockets) socket.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await publishing
    },
  }
}

function handshake(data: RawData): { ticket: string; destination: string; mimeType: string } | undefined {
  if (!(data instanceof Uint8Array) || data.length > 512) return
  let value: unknown
  try { value = JSON.parse(new TextDecoder().decode(data)) } catch { return }
  if (!value || typeof value !== 'object') return
  const m = value as Record<string, unknown>
  if (Object.keys(m).length === 3 && typeof m.ticket === 'string' && PROGRAMME_TICKET.test(m.ticket) &&
      typeof m.destination === 'string' && programmeMimeType(m.mimeType)) {
    return { ticket: m.ticket, destination: m.destination, mimeType: m.mimeType }
  }
}
