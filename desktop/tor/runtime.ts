import { randomBytes } from 'node:crypto'
import { SocksProxyAgent } from 'socks-proxy-agent'
import WebSocket from 'ws'
import { RoomAgent } from '../../src/agent.js'
import { assertTorRoomTransport, normaliseTorRelayUrl } from '../../src/anonymous.js'
import { MAX_CHAT_TEXT_LENGTH, type ChatMessage } from '../../src/chat.js'
import { sanitiseDisplayName } from '../../src/display-name.js'
import { MAX_ROOM_LINK_FRAGMENT_LENGTH } from '../../src/link.js'
import { MAX_RELAY_HINTS } from '../../src/network-hints.js'
import { NostrRelayPool } from '../../src/relay-pool.js'

const INVITE_BASE = 'https://kithmoot.app/j/'
const DIAL_TIMEOUT = 40_000

type ChatLine = Pick<ChatMessage, 'id' | 'name' | 'text'>
type RoomUpdate = { type: 'messages'; messages: ChatLine[] } | { type: 'closed' }

/** Each window owns one temporary identity and one isolated Tor SOCKS session. */
export async function openTorRoom(input: unknown, update: (state: RoomUpdate) => void, signal: AbortSignal) {
  if (!input || typeof input !== 'object') throw new Error('Enter room details.')
  const { name, port, mode, invite, relays: relayText } = input as Record<string, unknown>
  const displayName = typeof name === 'string' ? sanitiseDisplayName(name) : undefined
  if (!displayName) throw new Error('Enter your display name.')
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('Enter the SOCKS port of the local Tor service.')
  }
  signal.throwIfAborted()
  const roomOptions = mode === 'join' ? joinOptions(invite) : mode === 'start' ? startOptions(relayText) : undefined
  if (!roomOptions) throw new Error('Choose whether to open an invitation or start a room.')

  // A distinct SOCKS username allows Tor to isolate this room's streams. The
  // h suffix sends the verified onion hostname through SOCKS, without DNS.
  const proxy = new SocksProxyAgent(`socks5h://${randomBytes(16).toString('hex')}:room@127.0.0.1:${port}`,
    { timeout: DIAL_TIMEOUT })
  class OnionSocket extends WebSocket {
    constructor(url: string | URL) {
      signal.throwIfAborted()
      super(normaliseTorRelayUrl(String(url)), {
        agent: proxy,
        handshakeTimeout: DIAL_TIMEOUT,
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: 512 * 1024,
      })
    }
  }
  const pools = new Set<NostrRelayPool>()
  const transport = (urls: string[]) => {
    signal.throwIfAborted()
    const pool = new NostrRelayPool(assertTorRoomTransport(urls, []), undefined, {
      profile: 'tor',
      websocketImplementation: OnionSocket as unknown as typeof globalThis.WebSocket,
    })
    pools.add(pool)
    return pool
  }
  const stop = () => {
    for (const pool of pools) pool.close()
    pools.clear()
    proxy.destroy()
  }
  signal.addEventListener('abort', stop, { once: true })
  const common = { name: displayName, agent: false, transport, profile: 'tor' as const }
  let room: RoomAgent
  try {
    room = 'link' in roomOptions
      ? await RoomAgent.join({ ...common, link: roomOptions.link, hostInvitation: false })
      : await RoomAgent.create({ ...common, base: INVITE_BASE, relays: roomOptions.relays })
  } catch (error) {
    signal.removeEventListener('abort', stop)
    stop()
    if (error instanceof AggregateError) throw new Error('Could not connect through Tor. Check Tor and the onion relay.')
    throw error
  }

  const close = async () => {
    signal.removeEventListener('abort', stop)
    try { await room.leave() } finally { stop() }
  }
  if (signal.aborted) {
    await close()
    signal.throwIfAborted()
  }
  const show = (messages: ChatMessage[]) => update({ type: 'messages',
    messages: messages.map(({ id, name, text }) => ({ id, name, text })) })
  const closed = () => { void close().catch(() => {}).then(() => update({ type: 'closed' })) }
  room.onClosed(closed)
  room.onEnded(closed)
  room.onRemoved(closed)
  room.chat.onChange(show)
  show(room.chat.messages())
  return {
    invite: room.url,
    async send(value: unknown) {
      signal.throwIfAborted()
      if (typeof value !== 'string' || !value.trim() || value.length > MAX_CHAT_TEXT_LENGTH) {
        throw new Error(`Enter a message of up to ${MAX_CHAT_TEXT_LENGTH} characters.`)
      }
      await room.chat.send(value.trim())
    },
    close,
  }
}

function joinOptions(value: unknown) {
  if (typeof value !== 'string' || value.length > MAX_ROOM_LINK_FRAGMENT_LENGTH + 2048) {
    throw new Error('Paste an invitation to a Tor-only room.')
  }
  return { link: value.trim() }
}

function startOptions(value: unknown) {
  if (typeof value !== 'string' || value.length > 16_384) throw new Error('Enter the onion relay addresses.')
  const urls = value.split(/\s+/u).filter(Boolean)
  if (urls.length > MAX_RELAY_HINTS) throw new Error(`Enter up to ${MAX_RELAY_HINTS} onion relays.`)
  return { relays: assertTorRoomTransport(urls, []) }
}
