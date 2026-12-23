import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { sha256 } from '@noble/hashes/sha2'
import type { SignedMediaGroup } from '../../src/realtime/adapter.js'
import type { Publication } from '../../src/realtime/wire.js'
import type { TrackRole } from '../../src/types.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import { FrameSender, FrameReceiver } from './vendor/fleetwing/forgesworn_sframe.js'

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
  #context: string
  #epoch: bigint
  #tracks = new Map<string, { binding: string; cipher: FrameSender | FrameReceiver; taken: boolean }>()

  constructor(audience: ForwardedAudience, private readonly local: string) {
    const { room, call, epoch, generation, members } = audience
    if (!deviceId(room) || !nonce(call) || !nonce(generation) || !Number.isSafeInteger(epoch) || epoch < 0
      || !Array.isArray(members) || members.length < 2 || members.length > 32) throw Error('Invalid forwarded audience')
    const sorted = members.map(({ device, join }) => {
      if (!deviceId(device) || !nonce(join) || this.#devices.has(device)) throw Error('Invalid forwarded member')
      this.#devices.add(device)
      return device + '/' + join
    }).sort()
    if (!this.#devices.has(local)) throw Error('Local device outside audience')
    this.#context = ['kithmoot/forwarded/fleetwing/v1', room, call, epoch, generation, ...sorted].join('/')
    this.#epoch = BigInt(epoch)
  }

  #binding(pub: Publication, role: TrackRole): string {
    if (this.signal.aborted || !this.#devices.has(pub.sender) || !nonce(pub.id) || !SLOT_ORDER.includes(role))
      throw Error('Invalid forwarded publication')
    const context = [this.#context, pub.sender, pub.id, role].join('/')
    return bytesToHex(sha256(new TextEncoder().encode(context)))
  }

  #arguments(pub: Publication, binding: string, key: Uint8Array) {
    return [4, BigInt('0x' + pub.id.slice(0, 16)), key, hexToBytes(binding), this.#epoch, hexToBytes(pub.id)] as const
  }

  issue(pub: Publication, role: TrackRole): ForwardedGrant {
    const binding = this.#binding(pub, role)
    if (pub.sender !== this.local || this.#tracks.has(pub.id) || this.#roles.has(pub.sender + role)) throw Error('Invalid publisher')
    const key = fresh(), seed = fresh()
    let cipher: FrameSender | undefined
    try {
      cipher = FrameSender.signed(...this.#arguments(pub, binding, key), seed)
      const verificationKey = cipher.public_key()
      this.#tracks.set(pub.id, { binding, cipher, taken: false })
      this.#roles.add(pub.sender + role)
      return { binding, key: key.slice(), verificationKey }
    } catch (error) {
      cipher?.free()
      throw error
    } finally { seed.fill(0); key.fill(0) }
  }

  /** The caller supplies the verified origin separately from the grant. */
  accept(from: string, pub: Publication, role: TrackRole, grant: ForwardedGrant): void {
    const binding = this.#binding(pub, role)
    if (from !== pub.sender || from === this.local || this.#tracks.has(pub.id) || this.#roles.has(pub.sender + role)
      || grant.binding !== binding
      || grant.key.length !== 32 || grant.verificationKey.length !== 32) throw Error('Invalid forwarded grant')
    const cipher = FrameReceiver.signed(...this.#arguments(pub, binding, grant.key), grant.verificationKey)
    this.#tracks.set(pub.id, { binding, cipher, taken: false })
    this.#roles.add(pub.sender + role)
  }

  #take<T extends FrameSender | FrameReceiver>(pub: Publication, role: TrackRole, kind: { prototype: T; new(...args: never[]): T }) {
    const record = this.#tracks.get(pub.id)
    if (!record || record.taken || record.binding !== this.#binding(pub, role) || !(record.cipher instanceof kind))
      throw Error('No current forwarded grant')
    record.taken = true
    return record.cipher
  }

  sender(pub: Publication, role: TrackRole) { return this.#take(pub, role, FrameSender) }
  receiver(pub: Publication, role: TrackRole) { return this.#take(pub, role, FrameReceiver) }

  close(): void {
    if (this.signal.aborted) return
    this.#controller.abort()
    for (const { cipher } of this.#tracks.values()) {
      try { cipher.free() } catch { /* Release every other track as well. */ }
    }
    this.#tracks.clear()
    this.#roles.clear()
  }
}
