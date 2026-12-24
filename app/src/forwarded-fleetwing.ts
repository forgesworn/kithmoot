import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { sha256 } from '@noble/hashes/sha2'
import { getPublicKey, type Event } from 'nostr-tools/pure'
import { unwrapForwardedSignal, wrapForwardedSignal, type WrapOptions } from '../../src/signal.js'
import type { SignedMediaGroup } from '../../src/realtime/adapter.js'
import type { Publication } from '../../src/realtime/wire.js'
import type { TrackRole } from '../../src/types.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import { FrameSender, FrameReceiver } from './vendor/fleetwing/forgesworn_sframe.js'

export type FrameKey = readonly [id: number, kid: bigint, key: Uint8Array, binding: Uint8Array, epoch: bigint, track: Uint8Array]
type Held<T> = { cipher?: T; free(): void }
/** Where this audience's frame keys are used. By default that is this thread.
 * A page keeps them in the worker that its media passes through. */
export interface FrameKeys {
  sender(pub: Publication, role: TrackRole, key: FrameKey, seed: Uint8Array): Held<FrameSender> & { verificationKey: Uint8Array }
  receiver(pub: Publication, role: TrackRole, key: FrameKey, verificationKey: Uint8Array): Held<FrameReceiver>
}
export const localFrameKeys: FrameKeys = {
  sender(_pub, _role, key, seed) {
    const cipher = FrameSender.signed(...key, seed)
    try { return { cipher, verificationKey: cipher.public_key(), free: () => cipher.free() } } catch (error) { cipher.free(); throw error }
  },
  receiver(_pub, _role, key, verificationKey) {
    const cipher = FrameReceiver.signed(...key, verificationKey)
    return { cipher, free: () => cipher.free() }
  },
}

export interface ForwardedAudience {
  room: string
  call: string
  epoch: number
  generation: string
  members: readonly { device: string; join: string }[]
}

/** Private recipient data. Deliver only over the authenticated device
 * control channel. The signing seed never leaves the publisher. */
export interface ForwardedGrant {
  binding: string
  key: Uint8Array
  verificationKey: Uint8Array
}

type PublishedTracks = Partial<Record<TrackRole, Publication>>

const deviceId = (value: string) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const nonce = (value: string) => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
const fresh = () => crypto.getRandomValues(new Uint8Array(32))

/** One already-authorised audience. The room controller must close this
 * instance on every membership, join, epoch or permission change. */
export class ForwardedFleetwing implements SignedMediaGroup {
  #controller = new AbortController()
  readonly signal = this.#controller.signal
  #devices = new Set<string>()
  #roles = new Set<string>()
  #bundled = new Set<string>()
  #room: string
  #context: string
  #epoch: bigint
  #tracks = new Map<string, { binding: string; held: Held<FrameSender | FrameReceiver>; taken: boolean }>()
  /** What the others were given, for one of them who asks again. */
  #given?: Partial<Record<TrackRole, string>>

  constructor(audience: ForwardedAudience, private readonly local: string, readonly transport: 'krf2' | 'rtp' = 'krf2',
      private readonly keys: FrameKeys = localFrameKeys) {
    if (transport !== 'krf2' && transport !== 'rtp') throw Error('Unknown forwarded profile')
    const { room, call, epoch, generation, members } = audience
    if (!deviceId(room) || !nonce(call) || !nonce(generation) || !Number.isSafeInteger(epoch) || epoch < 0
      || !Array.isArray(members) || members.length < 2 || members.length > 32) throw Error('Invalid forwarded audience')
    const sorted = members.map(({ device, join }) => {
      if (!deviceId(device) || !nonce(join) || this.#devices.has(device)) throw Error('Invalid forwarded member')
      this.#devices.add(device)
      return device + '/' + join
    }).sort()
    if (!this.#devices.has(local)) throw Error('Local device outside audience')
    this.#room = room
    // The approved profile is fixed before receiving any signal or media.
    const domain = transport === 'rtp' ? 'kithmoot/forwarded/fleetwing/rtp/v1' : 'kithmoot/forwarded/fleetwing/v1'
    this.#context = [domain, room, call, epoch, generation, ...sorted].join('/')
    this.#epoch = BigInt(epoch)
  }

  #binding(pub: Publication, role: TrackRole): string {
    if (this.signal.aborted || !this.#devices.has(pub.sender) || !nonce(pub.id) || !SLOT_ORDER.includes(role))
      throw Error('Invalid forwarded publication')
    const context = [this.#context, pub.sender, pub.id, role].join('/')
    return bytesToHex(sha256(new TextEncoder().encode(context)))
  }

  #arguments(pub: Publication, binding: string, key: Uint8Array): FrameKey {
    return [4, BigInt('0x' + pub.id.slice(0, 16)), key, hexToBytes(binding), this.#epoch, hexToBytes(pub.id)]
  }

  issue(pub: Publication, role: TrackRole): ForwardedGrant {
    const binding = this.#binding(pub, role)
    if (pub.sender !== this.local || this.#tracks.has(pub.id) || this.#roles.has(pub.sender + role)) throw Error('Invalid publisher')
    const key = fresh(), seed = fresh()
    try {
      const held = this.keys.sender(pub, role, this.#arguments(pub, binding, key), seed)
      this.#tracks.set(pub.id, { binding, held, taken: false })
      this.#roles.add(pub.sender + role)
      return { binding, key: key.slice(), verificationKey: held.verificationKey }
    } finally { seed.fill(0); key.fill(0) }
  }

  /** Issue once for this snapshot. Return a separately encrypted event
   * per other admitted device. */
  wrapGrants(tracks: PublishedTracks, senderSk: Uint8Array, expiresAt?: WrapOptions['expiresAt']): Map<string, Event> {
    if (this.signal.aborted || this.#bundled.has(this.local) || getPublicKey(senderSk) !== this.local) throw Error('Wrong publisher device')
    const grants: Partial<Record<TrackRole, string>> = {}
    try {
      for (const [name, pub] of Object.entries(tracks)) {
        const role = name as TrackRole
        const grant = this.issue(pub, role)
        try { grants[role] = pub.id + grant.binding + bytesToHex(grant.key) + bytesToHex(grant.verificationKey) }
        finally { grant.key.fill(0) }
      }
      const events = new Map<string, Event>()
      for (const recipientPubkey of this.#devices) {
        if (recipientPubkey !== this.local)
          events.set(recipientPubkey, wrapForwardedSignal(this.#room, grants, { senderSk, recipientPubkey, expiresAt }))
      }
      this.#bundled.add(this.local)
      this.#given = grants
      return events
    } catch (error) {
      // A partially issued set must never be used or resumed.
      this.close()
      throw error
    }
  }

  /** The same keys once more for one device, sealed afresh. A client drops an
   * event that it has already seen, and refuses one that has grown old, so
   * the first event cannot help somebody who could not use it when it came. */
  wrapAgain(recipientPubkey: string, senderSk: Uint8Array, expiresAt?: WrapOptions['expiresAt']): Event {
    if (this.signal.aborted || !this.#given || recipientPubkey === this.local || !this.#devices.has(recipientPubkey) || getPublicKey(senderSk) !== this.local)
      throw Error('No grants for this device')
    return wrapForwardedSignal(this.#room, this.#given, { senderSk, recipientPubkey, expiresAt })
  }

  /** Compare the whole batch with the independently approved publications.
   * Discard only newly staged receivers if any record fails. */
  acceptWrapped(event: Event, recipientSk: Uint8Array,
    approved: PublishedTracks | ((publisher: string) => PublishedTracks | undefined), now?: number): boolean {
    if (this.signal.aborted || getPublicKey(recipientSk) !== this.local) return false
    const opened = unwrapForwardedSignal(event, { recipientSk, roomId: this.#room, now })
    if (!opened || opened.from === this.local || !this.#devices.has(opened.from) || this.#bundled.has(opened.from)) return false
    // The wrapped event has an ephemeral outer key. Resolve the track map
    // only after the device signing the inner event has been identified.
    const expected = typeof approved === 'function' ? approved(opened.from) : approved
    if (!expected || Object.keys(opened.body.grants).length !== Object.keys(expected).length) return false
    const added: { id: string; role: TrackRole }[] = []
    try {
      for (const [name, record] of Object.entries(opened.body.grants)) {
        const role = name as TrackRole
        const pub = expected[role]
        if (!pub || pub.id !== record.slice(0, 32)) throw Error('Unexpected publication')
        const key = hexToBytes(record.slice(96, 160))
        try {
          this.accept(opened.from, pub, role, { binding: record.slice(32, 96), key,
            verificationKey: hexToBytes(record.slice(160)) })
        } finally { key.fill(0) }
        added.push({ id: pub.id, role })
      }
      this.#bundled.add(opened.from)
      return true
    } catch {
      for (const { id, role } of added) {
        const entry = this.#tracks.get(id)
        this.#tracks.delete(id)
        this.#roles.delete(opened.from + role)
        entry?.held.free()
      }
      return false
    }
  }

  /** The caller supplies the verified origin separately from the grant. */
  accept(from: string, pub: Publication, role: TrackRole, grant: ForwardedGrant): void {
    const binding = this.#binding(pub, role)
    if (from !== pub.sender || from === this.local || this.#tracks.has(pub.id) || this.#roles.has(pub.sender + role)
      || grant.binding !== binding
      || grant.key.length !== 32 || grant.verificationKey.length !== 32) throw Error('Invalid forwarded grant')
    const held = this.keys.receiver(pub, role, this.#arguments(pub, binding, grant.key), grant.verificationKey)
    this.#tracks.set(pub.id, { binding, held, taken: false })
    this.#roles.add(pub.sender + role)
  }

  #take<T extends FrameSender | FrameReceiver>(pub: Publication, role: TrackRole, kind: { prototype: T; new(...args: never[]): T }) {
    const record = this.#tracks.get(pub.id)
    if (!record || record.taken || record.binding !== this.#binding(pub, role) || !(record.held.cipher instanceof kind))
      throw Error('No current forwarded grant')
    record.taken = true
    return record.held.cipher
  }

  sender(pub: Publication, role: TrackRole) { return this.#take(pub, role, FrameSender) }
  receiver(pub: Publication, role: TrackRole) { return this.#take(pub, role, FrameReceiver) }

  close(): void {
    if (this.signal.aborted) return
    this.#controller.abort()
    this.#given = undefined
    for (const { held } of this.#tracks.values()) {
      try { held.free() } catch { /* Release every other track as well. */ }
    }
    this.#tracks.clear()
    this.#roles.clear()
    this.#bundled.clear()
  }
}
