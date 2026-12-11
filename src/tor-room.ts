import { RoomAgent } from './agent.js'
import { assertTorRoomTransport, normaliseTorRelayUrl } from './anonymous.js'
import { MAX_CHAT_TEXT_LENGTH, type ChatMessage } from './chat.js'
import { sanitiseDisplayName } from './display-name.js'
import { MAX_ROOM_LINK_FRAGMENT_LENGTH } from './link.js'
import { MAX_RELAY_HINTS } from './network-hints.js'
import { NostrRelayPool } from './relay-pool.js'

type ChatLine = Pick<ChatMessage, 'id' | 'name' | 'text'>
export type TorRoomUpdate = { type: 'messages'; messages: ChatLine[] } | { type: 'closed' }

interface TorRoomRoute {
  base: string
  WebSocket: typeof globalThis.WebSocket
  destroy?: () => void
}

/** Text chat for one temporary identity, over a caller-owned onion route. */
export async function openTorChat(
  input: unknown, update: (state: TorRoomUpdate) => void, signal: AbortSignal, routeFor: () => TorRoomRoute,
) {
  if (!input || typeof input !== 'object') throw new Error('Enter room details.')
  const { name, mode, invite, relays: relayText } = input as Record<string, unknown>
  const displayName = typeof name === 'string' ? sanitiseDisplayName(name) : undefined
  if (!displayName) throw new Error('Enter your display name.')
  signal.throwIfAborted()
  const roomOptions = mode === 'join' ? joinOptions(invite) : mode === 'start' ? startOptions(relayText) : undefined
  if (!roomOptions) throw new Error('Choose whether to open an invitation or start a room.')

  const route = routeFor()
  class OnionSocket extends route.WebSocket {
    constructor(url: string | URL) {
      signal.throwIfAborted()
      super(normaliseTorRelayUrl(String(url)))
    }
  }
  const pools = new Set<NostrRelayPool>()
  const transport = (urls: string[]) => {
    signal.throwIfAborted()
    const pool = new NostrRelayPool(assertTorRoomTransport(urls, []), undefined, {
      profile: 'tor',
      websocketImplementation: OnionSocket,
    })
    pools.add(pool)
    return pool
  }
  const stop = () => {
    for (const pool of pools) pool.close()
    pools.clear()
    route.destroy?.()
  }
  signal.addEventListener('abort', stop, { once: true })
  const common = { name: displayName, agent: false, transport, profile: 'tor' as const }
  let room: RoomAgent
  try {
    room = 'link' in roomOptions
      ? await RoomAgent.join({ ...common, link: roomOptions.link, hostInvitation: false })
      : await RoomAgent.create({ ...common, base: route.base, relays: roomOptions.relays })
  } catch (error) {
    signal.removeEventListener('abort', stop)
    stop()
    if (error instanceof AggregateError) throw new Error('Could not connect through Tor. Check Tor and the onion relay.')
    throw error
  }

  let closing: Promise<void> | undefined
  const close = () => {
    signal.removeEventListener('abort', stop)
    closing ??= room.leave().finally(stop)
    return closing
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
