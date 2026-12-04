/**
 * Call bells for saved rooms on a KithMoot node, on the web and desktop,
 * while the app is open and the room is not.
 *
 * A public room's bells ride the list's own watch, on the room's relays
 * (`saved-room-ring.ts`). A room on a node has no public relays: everything
 * it says goes through its node, and its bell tags must too. So each node
 * room that may ring gets a connection of its own to its own node, signed
 * in (NIP-42) with this device's key for the room, as the open room is. On
 * it goes one REQ, the one the list's watch sends for a public room: the
 * room's presence (kind 20461), its call bells (kind 1464) and its
 * authority's rekeys (kind 1462). Presence says whose device rang when the
 * bell itself does not (older Android builds attach no credential), so a
 * call this person starts or answers on another of their devices does not
 * ring here; rekeys mean a person removed from the room stops ringing. No
 * chat is read, and nothing is ever published.
 *
 * Nothing is asked to decide whether to connect: not the signer, not the
 * node's access endpoint. The device's own record and access journal say
 * whether it still holds a grant; if the node refuses the sign-in, or
 * signs it in and then refuses the REQ, the refusal is final for this page
 * and the room is not dialled again until it is opened (`refused`).
 * Android's background listener does the same, from its own service.
 *
 * What the node learns: this device's key for the room, its IP address,
 * and that the app is open. It learned all three already whenever the room
 * was open; the difference is that it now learns them for as long as the
 * app is open. See "Call bell" in `docs/protocol.md`.
 */
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { localIdentity, type ParticipantIdentity } from '../../src/identity.js'
import { assertNodeRoomTransport, nodeRoomTransport } from '../../src/kithmoot-node.js'
import type { RelayTransport } from '../../src/relay-pool.js'
import type { EpochRoot } from '../../src/chat.js'
import type { RekeyNotice } from '../../src/epoch.js'
import type { CallBell } from '../../src/call-bell.js'
import type { RoomPolicy } from '../../src/types.js'
import { RoomWatch, type WatchedRekey } from './room-watch.js'

/**
 * At most this many node rooms keep a connection open for their bells, in
 * each page. Past it, the rooms opened least recently simply do not ring
 * here until they are opened or another room drops out: the choice is made
 * by `pickNodeBellRooms`, most recently opened first, so it is the same on
 * every refresh. A connection per room is what a node room costs; eight
 * keeps a long list from holding dozens of sockets open.
 */
export const NODE_BELL_WATCH_CAP = 8

/** How often a watch looks at whether the node refused it. */
const REFUSAL_CHECK_MS = 5_000

/**
 * The rooms that get a bell watch: those `eligible` says may ring, in the
 * order given (the list's order, most recently opened first), up to
 * `NODE_BELL_WATCH_CAP`. `eligible` is not asked about rooms past the cap.
 */
export function pickNodeBellRooms<T>(rooms: readonly T[], eligible: (room: T) => boolean, cap = NODE_BELL_WATCH_CAP): T[] {
  const picked: T[] = []
  for (const room of rooms) {
    if (picked.length >= cap) break
    if (eligible(room)) picked.push(room)
  }
  return picked
}

export interface NodeBellWatchOptions {
  /** The room's node record, as this device holds it. */
  node: NodeRoomRecord
  /** The room's key: epoch 0's. Copied. */
  roomKey: Uint8Array
  /** The room's admission rule, when it has one: presence is read under it,
   *  as the open room reads it. */
  policy?: RoomPolicy
  /** The epoch this device last knew the room in, when later than 0. */
  epoch?: EpochRoot & { epoch: number }
  /** This device's key for the room on its node: what it signs in with and
   *  what a rekey's copy for it is sealed to. Copied, and the copy wiped on
   *  close, after which nothing more can be signed. */
  deviceSk: Uint8Array
  /** The seal keys this device's credentials named in the room. */
  sealSks?: () => readonly Uint8Array[]
  /** Checked before every frame: false stops the watch sending anything. */
  allowed: () => boolean
  now?: () => number
  onBell: (bell: CallBell, owner: { participant: string; name?: string } | undefined) => void
  /** Followed a rekey with this device's copy. */
  onEpoch?: (moved: WatchedRekey) => void
  /** A rekey had no copy for this device: possibly removed. The watch has
   *  already stopped asking for bells; the caller closes it. */
  onUnreachable?: () => void
  /** The authority closed the room. */
  onClosed?: (notice: RekeyNotice) => void
  /** The node refused this device's sign-in, or its REQ. The watch is
   *  already closed. */
  onRefused?: () => void
  /** Builds the connection. The node's own pinned transport unless a test
   *  says otherwise; whatever it returns must pass `assertNodeRoomTransport`. */
  openTransport?: (node: NodeRoomRecord, identity: ParticipantIdentity, allowed: () => boolean) => RelayTransport & { health?: () => readonly NodeRelayHealth[] }
  websocketImplementation?: typeof WebSocket
  refusalCheckMs?: number
}

/** What the watch reads of its connection's health. */
type NodeRelayHealth = { authentication?: string; readEvidence?: string }

/** The node said no: to the sign-in (latched by the pool, never redialled),
 *  or to the REQ after it, which the pool would otherwise ask again. */
function nodeRefused(relay: NodeRelayHealth): boolean {
  return relay.authentication === 'failed' || relay.readEvidence === 'refused' || relay.readEvidence === 'authentication-required'
}

/** One node room's bells, with its presence and rekeys, on its own node. */
export class NodeBellWatch {
  readonly roomId: string
  /** This device's public key for the room: whose bells are its own. */
  readonly device: string
  #deviceSk: Uint8Array
  #roomKey: Uint8Array
  #transport: (RelayTransport & { health?: () => readonly NodeRelayHealth[]; probe?: () => Promise<void> }) | undefined
  #watch: RoomWatch | undefined
  #timer: ReturnType<typeof setInterval> | undefined
  #closed = false
  #refused = false

  constructor(opts: NodeBellWatchOptions) {
    this.roomId = opts.node.room
    this.#deviceSk = opts.deviceSk.slice()
    this.#roomKey = opts.roomKey.slice()
    const identity = localIdentity(this.#deviceSk)
    this.device = identity.pubkey
    const allowed = () => !this.#closed && opts.allowed()
    try {
      const transport = opts.openTransport
        ? opts.openTransport(opts.node, identity, allowed)
        : nodeRoomTransport(opts.node, identity, 'room', {
            allowed,
            ...(opts.now ? { now: opts.now } : {}),
            ...(opts.websocketImplementation ? { websocketImplementation: opts.websocketImplementation } : {}),
          })
      this.#transport = transport
      // The bell tags go to this room's own node, signed in as this device,
      // and nowhere else: never to a public relay. Checked before any REQ.
      assertNodeRoomTransport(transport, opts.node, identity.pubkey)
      this.#watch = new RoomWatch({
        transport,
        roomId: opts.node.room,
        roomKey: this.#roomKey,
        // Presence, bells and rekeys: no chat.
        quiet: true,
        ...(opts.policy ? { policy: opts.policy } : {}),
        ...(opts.epoch ? { epoch: opts.epoch } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        authority: opts.node.authority,
        deviceSk: this.#deviceSk,
        ...(opts.sealSks ? { sealSks: opts.sealSks } : {}),
        bells: { onBell: (bell, owner) => { if (!this.#closed) opts.onBell(bell, owner) } },
        onEpoch: moved => { if (!this.#closed) opts.onEpoch?.(moved) },
        onUnreachable: () => {
          // Deferred: a node can replay a rekey before the watch is built.
          queueMicrotask(() => {
            if (this.#closed) return
            this.#watch?.stopBells()
            opts.onUnreachable?.()
          })
        },
        onClosed: notice => { queueMicrotask(() => { if (!this.#closed) opts.onClosed?.(notice) }) },
      })
    } catch (error) {
      this.close()
      throw error
    }
    this.#timer = setInterval(() => {
      if (this.#closed || !this.#transport?.health?.().some(nodeRefused)) return
      this.#refused = true
      this.close()
      opts.onRefused?.()
    }, opts.refusalCheckMs ?? REFUSAL_CHECK_MS)
  }

  /** Whether the node refused this device's sign-in or its REQ. */
  get refused(): boolean { return this.#refused }
  get closed(): boolean { return this.#closed }
  /** The epoch this watch reads the room in. */
  get epoch(): number { return this.#watch?.epoch ?? 0 }
  /** The day tags asked for now. Empty once bells have stopped. */
  bellTags(): readonly string[] { return this.#watch?.bellTags() ?? [] }

  /** A cheap liveness check, as the list's own pools get on waking. */
  probe(): void {
    if (this.#closed) return
    void this.#transport?.probe?.().catch(() => {})
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    clearInterval(this.#timer)
    this.#timer = undefined
    try { this.#watch?.close() } catch { /* Closing a closed watch is not news. */ }
    try { this.#transport?.close() } catch { /* Nor is closing its connection. */ }
    this.#watch = undefined
    this.#transport = undefined
    this.#deviceSk.fill(0)
    this.#roomKey.fill(0)
  }
}
