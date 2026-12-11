import { randomBytes } from 'node:crypto'
import { SocksProxyAgent } from 'socks-proxy-agent'
import WebSocket from 'ws'
import { openTorChat, type TorRoomUpdate } from '../../src/tor-room.js'

const DIAL_TIMEOUT = 40_000

export function openTorRoom(input: unknown, update: (state: TorRoomUpdate) => void, signal: AbortSignal) {
  return openTorChat(input, update, signal, () => {
    const port = (input as { port?: unknown }).port
    if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error('Enter the SOCKS port of the local Tor service.')
    }
    // A distinct SOCKS username allows Tor to isolate this room's streams. The
    // h suffix sends the verified onion hostname through SOCKS, without DNS.
    const proxy = new SocksProxyAgent(`socks5h://${randomBytes(16).toString('hex')}:room@127.0.0.1:${port}`,
      { timeout: DIAL_TIMEOUT })
    class TorSocket extends WebSocket {
      constructor(url: string | URL) {
        super(url, {
          agent: proxy,
          handshakeTimeout: DIAL_TIMEOUT,
          followRedirects: false,
          perMessageDeflate: false,
          maxPayload: 512 * 1024,
        })
      }
    }
    return { base: 'https://kithmoot.app/j/', WebSocket: TorSocket as unknown as typeof globalThis.WebSocket,
      destroy: () => proxy.destroy() }
  })
}
