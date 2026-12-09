import { PROGRAMME_FRAME_BYTES, PROGRAMME_PROTOCOL, PROGRAMME_TICKET, programmeMimeType } from './programme-wire.js'

export interface ProgrammeOutputOptions {
  /** Address of the operator's receiver. The destination credential stays on that receiver. */
  url: string
  destination: string
  ticket: string
  mimeType: string
  stream: ReadableStream<Uint8Array>
  /** Share this signal with capture, and abort it when permission changes. */
  signal: AbortSignal
  /** Recheck expiring permission at the write boundary, including after suspension. */
  checkPermission?: () => void
  /** The receiver accepted the ticket and is ready to accept media. */
  onReady?: () => void
  /** The receiver acknowledged the first media frame. */
  onSending?: () => void
}

const DECLINED = 'The programme receiver declined the feed. Check its destination and ticket.'

export function programmeReceiverUrl(address: string): URL {
  let url: URL
  try { url = new URL(address) } catch { throw new TypeError('Enter a secure programme receiver address.') }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'wss:' && !(loopback && url.protocol === 'ws:')) ||
      url.username || url.password || url.search || url.hash) throw new TypeError('Use a secure programme receiver address.')
  return url
}

/** Send one authorised container stream to an operator-owned receiver. A frame
 * is acknowledged before another is sent, keeping the browser and receiver
 * queues bounded even if the publisher stalls. */
export async function sendProgramme(options: ProgrammeOutputOptions): Promise<void> {
  const url = programmeReceiverUrl(options.url)
  if (!PROGRAMME_TICKET.test(options.ticket) || !programmeMimeType(options.mimeType) ||
      !options.destination || options.destination.length > 128) throw new TypeError('Invalid programme ticket or destination.')
  options.signal.throwIfAborted()
  options.checkPermission?.()

  const reader = options.stream.getReader()
  const connection = new AbortController()
  const signal = AbortSignal.any([connection.signal, options.signal])
  let admitted = false
  const lost = (event: Event) => {
    const declined = event.type === 'close' && (event as CloseEvent).code === 1008
    connection.abort(new Error(declined
      ? admitted ? 'The programme receiver could not continue the feed.' : DECLINED
      : 'The programme receiver disconnected.'))
  }
  const stopReading = () => { void reader.cancel(signal.reason).catch(() => {}) }
  signal.addEventListener('abort', stopReading, { once: true })
  let socket: WebSocket | undefined
  let completed = false
  try {
    const wire = socket = new WebSocket(url, PROGRAMME_PROTOCOL)
    wire.addEventListener('close', lost)
    wire.addEventListener('error', lost)
    await waitFor(wire, 'open', signal, 5000)
    if (wire.protocol !== PROGRAMME_PROTOCOL) throw new Error('Incompatible programme receiver.')
    await waitFor(wire, 'ready', signal, 8000, () => {
      options.checkPermission?.()
      wire.send(JSON.stringify({ ticket: options.ticket, destination: options.destination, mimeType: options.mimeType }))
    })
    signal.throwIfAborted()
    admitted = true
    options.onReady?.()
    let notifySending = options.onSending
    for (;;) {
      signal.throwIfAborted()
      const next = await reader.read()
      signal.throwIfAborted()
      if (next.done) break
      for (let offset = 0; offset < next.value.byteLength; offset += PROGRAMME_FRAME_BYTES) {
        const frame = next.value.subarray(offset, offset + PROGRAMME_FRAME_BYTES)
        const payload = frame.buffer instanceof ArrayBuffer ? frame as Uint8Array<ArrayBuffer> : new Uint8Array(frame)
        await waitFor(wire, 'ack', signal, 10000, () => {
          options.checkPermission?.()
          wire.send(payload)
        })
        signal.throwIfAborted()
        notifySending?.()
        notifySending = undefined
      }
    }
    await waitFor(wire, 'done', signal, 20000, () => {
      options.checkPermission?.()
      wire.send('end')
    })
    completed = true
  } finally {
    signal.removeEventListener('abort', stopReading)
    socket?.removeEventListener('close', lost)
    socket?.removeEventListener('error', lost)
    socket?.close()
    if (!completed) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function waitFor(
  socket: WebSocket, expected: 'open' | 'ready' | 'ack' | 'done', signal: AbortSignal, timeoutMs: number,
  send?: () => void,
): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const event = expected === 'open' ? 'open' : 'message'
    const timeout = setTimeout(() => finish(new Error('The programme receiver stopped responding.')), timeoutMs)
    const abort = () => finish(signal.reason)
    const reply = (received: Event) => {
      if (event === 'open' || (received as MessageEvent).data === expected) finish()
      else finish(new Error(expected === 'ready' ? DECLINED : 'The programme receiver sent an unexpected reply.'))
    }
    function finish(error?: unknown): void {
      clearTimeout(timeout)
      socket.removeEventListener(event, reply)
      signal.removeEventListener('abort', abort)
      if (error !== undefined) reject(error)
      else resolve()
    }
    socket.addEventListener(event, reply, { once: true })
    signal.addEventListener('abort', abort, { once: true })
    try { send?.() } catch (error) { finish(error) }
  })
}
