import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { getPublicKey } from 'nostr-tools/pure'
import type { SourceBinding } from '../../realtime/adapter.js'
import { signRtpAnswer } from '../../realtime/rtp-admission.js'
import { rtpReceiverLayout } from '../../realtime/rtp-routing.js'
import type { DeviceAccess, NodeRoom } from './ledger.js'
import { NodeRefusal } from './refusal.js'

const LEASE = 300, KEY = /^[0-9a-f]{64}$/

export interface ForwardingRoute {
  readonly digest: string
  readonly operator: string
  readonly expires: number
  readonly sources: readonly (readonly SourceBinding[])[]
}
/** One running forwarder for one generation. It holds no key and learns no
 * room, device or person: positions, routing labels and publications only.
 * The caller has already checked who is asking. */
export interface ForwarderCall {
  /** The first description from this position, or a relay restart. */
  answer(position: number, offer: string): Promise<string>
  /** The first accepted page also starts forwarding for this position. The
   * forwarder must first confirm a relay at both ends of its own pair. */
  select(position: number, sequence: number, ids: readonly string[]): Promise<boolean>
  renew(expires: number): Promise<boolean>
  /** Stop every port in the same turn. Safe to repeat. */
  close(): void
}
/** Resolve once the forwarder can take offers. Report a loss through `lost`. */
export type OpenForwarder = (room: string, route: ForwardingRoute, lost: () => void) => Promise<ForwarderCall>
interface CallLedger {
  room(room: string): (NodeRoom & { state: string }) | undefined
  forwarder(room: string): { device: string } | undefined
  devices(): DeviceAccess[]
}
interface Generation {
  readonly room: string
  readonly digest: string
  readonly labels: readonly string[]
  readonly devices: readonly string[]
  readonly busy: Set<number>
  expires: number
  closed: boolean
  timer?: ReturnType<typeof setTimeout>
  forwarder?: ForwarderCall
}

/** The node's own keys for one room's calls. The plan pins the answer key
 * before a call exists, so derive both rather than store another secret. */
function derived(service: Uint8Array, purpose: 'answer' | 'relay', room: string): Uint8Array {
  return hmac(sha256, service, utf8ToBytes(`kithmoot/node/call-${purpose}/v1:${room}`))
}

/** Private group calls that this node forwards. The keeper decides who is in
 * a call. Each member device signs its own offers and page choices. Access is
 * read from the ledger on every request, and [sweep] ends a call as soon as
 * one of its devices loses access. State is deliberately not kept: after a
 * restart the keeper must open the call again. */
export class NodeCalls {
  readonly #calls = new Map<string, Generation>()
  /** Highest keeper instruction seen, so a delayed one cannot undo a later. */
  readonly #sequence = new Map<string, number>()
  readonly #service: Uint8Array
  #stopped = false
  constructor(private readonly ledger: CallLedger, service: Uint8Array, private readonly launch: OpenForwarder,
    readonly now = () => Math.floor(Date.now() / 1000)) { this.#service = service.slice() }

  /** Public halves, for the plan and the forwarder's relay-only grant. */
  identity(room: string): { operator: string; relayDevice: string } {
    if (!KEY.test(room)) throw new NodeRefusal(400, 'invalid-request')
    if (this.#stopped) throw new NodeRefusal(503, 'forwarder-unavailable')
    return { operator: getPublicKey(derived(this.#service, 'answer', room)), relayDevice: getPublicKey(derived(this.#service, 'relay', room)) }
  }

  /** Room id and authority must match, and the room must be reserved, timed
   * and open. Each keeper instruction needs a later number than the last. */
  #keeper(actor: string, room: unknown, sequence: unknown): NodeRoom & { ends: number } {
    const record = typeof room === 'string' && KEY.test(room) ? this.ledger.room(room) : undefined
    if (!record || record.authority !== actor) throw new NodeRefusal(403, 'room-authority-required')
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 1) throw new NodeRefusal(400, 'invalid-request')
    if ((sequence as number) <= (this.#sequence.get(record.room) ?? 0)) throw new NodeRefusal(409, 'stale-call-instruction')
    if (record.state !== 'active' || record.ends === undefined || record.ends <= this.now()) throw new NodeRefusal(409, 'room-closed')
    if (this.ledger.forwarder(record.room)?.device !== this.identity(record.room).relayDevice) throw new NodeRefusal(409, 'forwarder-not-reserved')
    return record as NodeRoom & { ends: number }
  }
  #access(room: string, device: string): DeviceAccess | undefined {
    const now = this.now()
    return this.ledger.devices().find(d => d.room === room && d.device === device && d.turn && d.expires > now)
  }
  /** No approval may outlast the room, the forwarder's grant or any member's. */
  #until(record: NodeRoom & { ends: number }, devices: readonly string[], expires: unknown): number {
    const now = this.now()
    if (!Number.isSafeInteger(expires) || (expires as number) <= now || (expires as number) > now + LEASE || (expires as number) > record.ends)
      throw new NodeRefusal(400, 'invalid-call-lease')
    for (const device of [...devices, this.ledger.forwarder(record.room)!.device]) {
      const access = this.#access(record.room, device)
      if (!access || access.expires < (expires as number)) throw new NodeRefusal(409, 'call-access-changed')
    }
    return expires as number
  }
  #end(call: Generation): void {
    if (call.closed) return
    call.closed = true
    clearTimeout(call.timer)
    if (this.#calls.get(call.room) === call) this.#calls.delete(call.room)
    call.forwarder?.close()
  }
  #arm(call: Generation, expires: number): void {
    clearTimeout(call.timer)
    call.expires = expires
    call.timer = setTimeout(() => this.#end(call), Math.max(0, expires - this.now()) * 1000)
    call.timer.unref()
  }

  /** Start one approved generation. The previous one stops first: the keeper
   * opens a new generation only when the audience changes, and nobody may use
   * the old one from then on. */
  async open(actor: string, value: Record<string, unknown>): Promise<{ opened: true }> {
    const record = this.#keeper(actor, value.room, value.sequence)
    const { digest, sources, devices } = value
    if (typeof digest !== 'string' || !KEY.test(digest) || !Array.isArray(sources) || !Array.isArray(devices) || devices.length !== sources.length
      || devices.some(d => typeof d !== 'string' || !KEY.test(d)) || new Set(devices).size !== devices.length
      || devices.includes(this.ledger.forwarder(record.room)!.device)) throw new NodeRefusal(400, 'invalid-call')
    try { rtpReceiverLayout(sources as SourceBinding[][]) } catch { throw new NodeRefusal(400, 'invalid-call') }
    const expires = this.#until(record, devices as string[], value.expires)
    const previous = this.#calls.get(record.room)
    if (previous?.digest === digest) throw new NodeRefusal(409, 'call-already-open')
    this.#sequence.set(record.room, value.sequence as number)
    if (previous) this.#end(previous)
    const call: Generation = { room: record.room, digest, devices: [...devices as string[]], expires, closed: false, busy: new Set(),
      labels: (sources as SourceBinding[][]).map(s => s[0]!.sender) }
    this.#calls.set(record.room, call)
    this.#arm(call, expires)
    let forwarder: ForwarderCall
    try {
      forwarder = await this.launch(record.room, { digest, operator: this.identity(record.room).operator, expires, sources: structuredClone(sources) as SourceBinding[][] },
        () => this.#end(call))
    } catch { this.#end(call); throw new NodeRefusal(503, 'forwarder-unavailable') }
    // Withdrawn, replaced or lost while the forwarder was starting.
    if (call.closed) { forwarder.close(); throw new NodeRefusal(409, 'call-withdrawn') }
    call.forwarder = forwarder
    return { opened: true }
  }
  #current(room: string, digest: unknown): Generation {
    const call = this.#calls.get(room)
    if (!call || call.digest !== digest) throw new NodeRefusal(409, 'call-not-open')
    if (call.closed || call.expires <= this.now()) { this.#end(call); throw new NodeRefusal(409, 'call-not-open') }
    return call
  }
  async renew(actor: string, value: Record<string, unknown>): Promise<{ renewed: true }> {
    const record = this.#keeper(actor, value.room, value.sequence), call = this.#current(record.room, value.digest)
    const expires = this.#until(record, call.devices, value.expires)
    if (expires <= call.expires) throw new NodeRefusal(409, 'stale-call-instruction')
    if (!call.forwarder) throw new NodeRefusal(409, 'call-opening')
    this.#sequence.set(record.room, value.sequence as number)
    if (!await call.forwarder.renew(expires) || call.closed) { this.#end(call); throw new NodeRefusal(409, 'call-not-open') }
    this.#arm(call, expires)
    return { renewed: true }
  }
  /** Works while the forwarder is still starting. An unknown generation is
   * already withdrawn, but remember the number so its late start is refused. */
  withdraw(actor: string, value: Record<string, unknown>): { withdrawn: true } {
    const record = this.#keeper(actor, value.room, value.sequence)
    if (typeof value.digest !== 'string' || !KEY.test(value.digest)) throw new NodeRefusal(400, 'invalid-request')
    this.#sequence.set(record.room, value.sequence as number)
    const call = this.#calls.get(record.room)
    if (call?.digest === value.digest) this.#end(call)
    return { withdrawn: true }
  }

  /** The device must hold a live grant and the position the keeper gave it.
   * A label is not a credential: naming somebody else's is refused. */
  #member(actor: string, value: Record<string, unknown>): { call: Generation; position: number; forwarder: ForwarderCall } {
    if (this.#stopped || typeof value.room !== 'string' || !KEY.test(value.room) || !this.#access(value.room, actor)) throw new NodeRefusal(403, 'access-required')
    const call = this.#current(value.room, value.digest), position = call.devices.indexOf(actor)
    if (position < 0 || call.labels[position] !== value.label) throw new NodeRefusal(403, 'call-not-admitted')
    // A quick member can reach the node before the forwarder is ready. Keep
    // nothing for them: the client asks again.
    if (!call.forwarder) throw new NodeRefusal(409, 'call-opening')
    return { call, position, forwarder: call.forwarder }
  }
  async offer(actor: string, value: Record<string, unknown>): Promise<{ answer: string; proof: string }> {
    const { call, position, forwarder } = this.#member(actor, value), offer = value.offer
    if (typeof offer !== 'string' || !offer) throw new NodeRefusal(400, 'invalid-request')
    if (call.busy.has(position)) throw new NodeRefusal(409, 'call-busy')
    call.busy.add(position)
    try {
      const answer = await forwarder.answer(position, offer).catch(() => { throw new NodeRefusal(409, 'call-offer-refused') })
      // Access may have ended while the forwarder was working.
      if (call.closed || !this.#access(call.room, actor)) throw new NodeRefusal(409, 'call-not-open')
      return { answer, proof: signRtpAnswer(derived(this.#service, 'answer', call.room), call.digest, call.labels[position]!, offer, answer) }
    } finally { call.busy.delete(position) }
  }
  async select(actor: string, value: Record<string, unknown>): Promise<{ selected: boolean }> {
    const { call, position, forwarder } = this.#member(actor, value), { sequence, ids } = value
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 1 || !Array.isArray(ids) || ids.length > 9
      || ids.some(id => typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id))) throw new NodeRefusal(400, 'invalid-request')
    const selected = await forwarder.select(position, sequence as number, ids as string[]).catch(() => false)
    return { selected: selected === true && !call.closed }
  }

  /** Call after every change of access, before waiting for the relay. */
  sweep(): void {
    const now = this.now()
    for (const call of [...this.#calls.values()]) {
      const record = this.ledger.room(call.room), pin = this.ledger.forwarder(call.room)?.device
      if (!record || record.state !== 'active' || record.ends === undefined || record.ends <= now || call.expires <= now
        || !pin || [...call.devices, pin].some(d => !this.#access(call.room, d))) this.#end(call)
    }
    for (const room of this.#sequence.keys()) if (!this.ledger.room(room)) this.#sequence.delete(room)
  }
  close(): void {
    this.#stopped = true
    for (const call of [...this.#calls.values()]) this.#end(call)
    this.#service.fill(0)
  }
}
