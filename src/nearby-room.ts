import { equalBytes } from '@noble/curves/utils.js'
import { matchFilters, type Filter } from 'nostr-tools/filter'
import type { Event } from 'nostr-tools/pure'
import { KINDS } from './kinds.js'
import { connectNearbyBle, isSmallEnvelopeNearbyLink, type ConnectNearbyBleOptions, type NearbyBleLink } from './nearby-ble.js'
import { NEARBY_MAX_FRAME_BYTES, nearbyRoomDiscovery } from './nearby-ble-wire.js'
import type { HandoverPublishOptions, RelayTransport } from './relay-pool.js'
import { deriveRoom } from './room.js'
import { RoomSession, type PrimaryRoomSessionOptions, type SecondaryRoomSessionOptions } from './session.js'
import { verifyEventUncached } from './verify.js'

const ROOM_EVENT = 'kithmoot-lab/event/v1'
const ROOM_QUERY = 'kithmoot-lab/query/v1'
const MAX_EVENT_BYTES = 16 * 1024
const MAX_EVENT_IDS = 512
const MAX_QUERY_BYTES = 3500
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const hex64 = /^[0-9a-f]{64}$/
const hex128 = /^[0-9a-f]{128}$/
const historyKinds = new Set<number>([KINDS.CHAT, KINDS.GROUP_INVITATION])
const liveKinds = new Set<number>([
  KINDS.CHAT, KINDS.ROSTER, KINDS.DELIVERY_RECEIPT, KINDS.EPOCH_REQUEST, KINDS.MEMBER_EPOCH_REQUEST,
])
const inboundKinds = new Set<number>([
  ...liveKinds, ...historyKinds, KINDS.ROOM_REKEY, KINDS.ROOM_REKEY_SHARD, KINDS.EPOCH_GRANT, KINDS.MEMBER_EPOCH_GRANT,
])

export const smallEnvelopeNearbyTransports = new WeakSet<RelayTransport>()

function packet(kind: string, payload: object): Uint8Array {
  const json = encoder.encode(JSON.stringify({ k: kind, p: payload }))
  if (json.length + 4 > NEARBY_MAX_FRAME_BYTES) throw new Error('The nearby room frame is too large.')
  const frame = new Uint8Array(json.length + 4)
  new DataView(frame.buffer).setUint32(0, json.length)
  frame.set(json, 4)
  return frame
}

function readRoomEvent(bytes: Uint8Array, scope: string): unknown {
  if (bytes.length < 6 || bytes.length > NEARBY_MAX_FRAME_BYTES ||
      new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) !== bytes.length - 4) return
  try {
    const frame = JSON.parse(decoder.decode(bytes.subarray(4)))
    if (frame?.k === ROOM_EVENT && frame.p?.scope === scope && frame.p.event) {
      const { id, pubkey, sig, kind, content, created_at, tags } = frame.p.event
      return { id, pubkey, sig, kind, content, created_at, tags }
    }
  } catch {
    // Ignore malformed room frames.
  }
}

function isRoomEvent(raw: unknown, now: number): raw is Event {
  if (!raw || typeof raw !== 'object') return false
  const event = raw as Event
  return typeof event.id === 'string' && hex64.test(event.id) &&
    typeof event.pubkey === 'string' && hex64.test(event.pubkey) &&
    typeof event.sig === 'string' && hex128.test(event.sig) &&
    Number.isSafeInteger(event.kind) && inboundKinds.has(event.kind) &&
    Number.isSafeInteger(event.created_at) && event.created_at >= 0 && event.created_at <= now + 300 &&
    typeof event.content === 'string' &&
    Array.isArray(event.tags) && event.tags.every(tag => Array.isArray(tag) &&
      tag.every(value => typeof value === 'string') &&
      (tag[0] !== 'expiration' || (/^\d+$/.test(tag[1]) && Number.isSafeInteger(Number(tag[1])) && Number(tag[1]) > now))) &&
    encoder.encode(JSON.stringify(event)).length <= MAX_EVENT_BYTES &&
    verifyEventUncached(event)
}

type Subscription = { filters: Filter[]; onEvent: (event: Event) => void; observed: Set<string> }

/** The radio wrote all packets. Room acceptance remains unknown. */
export class NearbyPublicationUnconfirmed extends Error {
  constructor() {
    super('The nearby device has yet to confirm receipt of this message.')
    this.name = 'NearbyPublicationUnconfirmed'
  }
}

class NearbyRoomTransport implements RelayTransport {
  #subscriptions = new Set<Subscription>()
  #offered = new Set<string>()
  #epochKey?: Uint8Array
  #closed = false

  constructor(
    private readonly link: NearbyBleLink,
    private readonly scope: string,
    private readonly now: () => number,
    private readonly onClose: () => void,
    private readonly onDisconnect: () => void,
  ) {}

  async publish(event: Event, options?: HandoverPublishOptions): Promise<void> {
    if (this.#closed || !this.#epochKey) throw new Error('The nearby room connection is closed.')
    if (options?.allRelays || !liveKinds.has(event.kind)) throw new Error('This action requires a relay connection.')
    if (!isRoomEvent(event, this.now())) throw new Error('Invalid nearby room event.')
    const frame = packet(ROOM_EVENT, { scope: this.scope, event })
    // Remember before the first write. A peer may replay the exact event
    // and a replay must not confirm the sender's pending publication.
    this.#remember(this.#offered, event.id)
    await this.link.write(frame)
    if (event.kind === KINDS.CHAT) throw new NearbyPublicationUnconfirmed()
    if (this.#closed) throw new Error('The nearby room connection closed during publication.')
  }

  subscribe(filters: Filter[], onEvent: (event: Event) => void): () => void {
    if (this.#closed) return () => {}
    const subscription = { filters: structuredClone(filters), onEvent, observed: new Set<string>() }
    this.#subscriptions.add(subscription)
    const history = filters.flatMap(filter => {
      if (filter.search !== undefined || Object.keys(filter).some(key => key.startsWith('#') && key.length !== 2)) return []
      const kinds = (filter.kinds ?? [...historyKinds]).filter(kind => historyKinds.has(kind))
      return kinds.length ? [{ ...filter, kinds, limit: Math.max(0, Math.min(filter.limit ?? 64, 64)) }] : []
    }).slice(0, 8)
    if (this.#epochKey && history.length && encoder.encode(JSON.stringify(history)).length <= MAX_QUERY_BYTES) {
      void this.link.write(packet(ROOM_QUERY, { scope: this.scope, filters: history })).catch(() => {})
    }
    return () => { this.#subscriptions.delete(subscription) }
  }

  receive(bytes: Uint8Array): void {
    if (this.#closed || !this.#epochKey) return
    const event = readRoomEvent(bytes, this.scope)
    if (!isRoomEvent(event, this.now()) || this.#offered.has(event.id)) return
    for (const subscription of [...this.#subscriptions]) {
      if (!this.#subscriptions.has(subscription) || subscription.observed.has(event.id) || !matchFilters(subscription.filters, event)) continue
      this.#remember(subscription.observed, event.id)
      subscription.onEvent(structuredClone(event))
    }
  }

  rekey(key: Uint8Array): void {
    if (this.#closed) return
    if (!this.#epochKey) {
      this.#epochKey = key.slice()
    } else if (!equalBytes(this.#epochKey, key)) {
      // Stop any old-epoch writes immediately. Opening a connection for the
      // next epoch requires the owner to establish a new room session.
      this.close()
      queueMicrotask(this.onDisconnect)
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#epochKey?.fill(0)
    this.#epochKey = undefined
    this.#offered.clear()
    this.#subscriptions.clear()
    this.link.close()
    this.onClose()
  }

  #remember(ids: Set<string>, id: string): void {
    ids.add(id)
    if (ids.size > MAX_EVENT_IDS) ids.delete(ids.values().next().value!)
  }
}

interface ConnectNearbyRoomTransportOptions extends Omit<ConnectNearbyBleOptions, 'onFrame'> {
  now?: () => number
}

async function connectNearbyRoomTransport(options: ConnectNearbyRoomTransportOptions): Promise<RelayTransport> {
  const { scope } = nearbyRoomDiscovery(options.rootRoomId)
  let transport: NearbyRoomTransport | undefined
  const ended = () => {
    transport?.close()
    options.onDisconnect?.()
  }
  const link = await connectNearbyBle({ ...options, onFrame: frame => transport?.receive(frame.bytes), onDisconnect: ended })
  options.signal?.throwIfAborted()
  transport = new NearbyRoomTransport(link, scope, options.now ?? (() => Math.floor(Date.now() / 1000)),
    () => options.signal?.removeEventListener('abort', ended), ended)
  if (isSmallEnvelopeNearbyLink(link)) smallEnvelopeNearbyTransports.add(transport)
  options.signal?.addEventListener('abort', ended, { once: true })
  return transport
}

type ManagedRoomOptions = 'transport' | 'requireFreshEpoch' | 'admissionSignal' | 'callBell' | 'epochCatchUp' | 'memberEpochDesk'

export interface ConnectNearbyRoomOptions extends Pick<ConnectNearbyBleOptions, 'bluetooth' | 'signal' | 'onDisconnect'> {
  room: Omit<PrimaryRoomSessionOptions, ManagedRoomOptions> | Omit<SecondaryRoomSessionOptions, ManagedRoomOptions>
}

/** Reopen a previously admitted text room over the selected Bluetooth peer.
 * Call from the user's Bluetooth chooser gesture. The host owns foreground
 * lifecycle and must close the route when it hides or leaves the room.
 */
export async function connectNearbyRoom({ room, bluetooth, signal, onDisconnect }: ConnectNearbyRoomOptions):
  Promise<{ session: RoomSession; close(): Promise<void> }> {
  if (room.policy?.quiet || room.node || room.factory || room.commitRekey || room.forwarders?.length ||
      room.relay || room.assist || room.forwarderMediaPipeline || room.forwarderMedia) {
    throw new Error('This room configuration requires a different connection.')
  }
  const { roomId, roomKey } = deriveRoom(room.secret)
  roomKey.fill(0)
  const admission = new AbortController()
  let session: RoomSession | undefined
  const transport = await connectNearbyRoomTransport({ rootRoomId: roomId, bluetooth, signal, now: room.now, onDisconnect: () => {
    admission.abort()
    void session?.leave()
    onDisconnect?.()
  } })
  try {
    session = new RoomSession({ ...room, transport, requireFreshEpoch: !!room.authority, admissionSignal: admission.signal,
      memberEpochDesk: false, epochCatchUp: false, callBell: false })
    await session.join([], {})
    const joined = session
    return { session: joined, close: async () => {
      try { await joined.leave() } finally { transport.close() }
    } }
  } catch (error) {
    transport.close()
    await session?.leave()
    throw error
  }
}
