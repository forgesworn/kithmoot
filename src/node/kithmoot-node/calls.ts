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
export type Selection = 'selected' | 'connecting' | 'refused' | 'lost'
/** One room's forwarder. It outlives a change of audience, so that people who
 * stay can keep their connections. It holds no key and learns no room, device
 * or person: positions, routing labels and publications only. The caller has
 * already checked who is asking. */
export interface ForwarderCall {
  /** Begin an approved audience, after `stop` for any previous one. `keep` gives each new position the
   * old position whose empty connection it may reuse, or -1. */
  start(route: ForwardingRoute, keep: readonly number[]): Promise<void>
  /** The first description from this position, or a relay restart. A failure
   * closes this position only. Throw NodeRefusal if nothing was attempted.
   *
   * This and the two below name the audience they are for. The forwarder must
   * refuse any other before it touches a connection: a request can be overtaken
   * by a removal, and its position may then belong to somebody else. */
  answer(digest: string, position: number, offer: string): Promise<string>
  /** The first accepted page also starts forwarding for this position. The
   * forwarder must first confirm a relay at both ends of its own pair, and
   * says `connecting` until then, and `lost` if that connection has ended.
   * Repeating the last accepted page is fine. */
  select(digest: string, position: number, sequence: number, ids: readonly string[]): Promise<Selection>
  renew(digest: string, expires: number): Promise<boolean>
  /** Ask for every route to end, before returning. Empty connections may wait
   * for `start`, except those of the positions in `gone`. */
  stop(gone: readonly number[]): void
  /** End everything. Safe to repeat. */
  close(): void
}
/** Resolve once the forwarder can take a call. Report a loss through `lost`. */
export type OpenForwarder = (room: string, lost: () => void) => Promise<ForwarderCall>
interface CallLedger {
  room(room: string): (NodeRoom & { state: string }) | undefined
  forwarder(room: string): { device: string } | undefined
  devices(): DeviceAccess[]
}
type Answer = { answer: string; proof: string }
interface Generation {
  readonly held: Held
  readonly digest: string
  readonly labels: readonly string[]
  readonly devices: readonly string[]
  /** The latest offer from each position, so that a lost reply can be asked
   * for again. A second negotiation of the same offer would be refused. */
  readonly offers: Map<number, { offer: string; result: Promise<Answer>; settled: boolean }>
  readonly failed: Set<number>
  expires: number
  closed: boolean
  ready: boolean
  timer?: ReturnType<typeof setTimeout>
}
/** The room's forwarder and whoever it currently holds connections for. */
interface Held {
  readonly room: string
  readonly forwarder: Promise<ForwarderCall>
  running?: ForwarderCall
  devices: readonly string[]
  call?: Generation
  closed: boolean
  idle?: ReturnType<typeof setTimeout>
}
/** After a withdrawal, wait this long for the next audience before letting the
 * empty connections go. */
const HANDOFF_MS = 10_000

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
  readonly #held = new Map<string, Held>()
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

  /** Lend the key that signs this room's relay login requests, and only
   * while the login is being asked for. It has no other access. */
  async relayLogin<T>(room: string, request: (key: Uint8Array) => Promise<T>): Promise<T> {
    if (this.#stopped) throw new NodeRefusal(503, 'forwarder-unavailable')
    const key = derived(this.#service, 'relay', room)
    try { return await request(key) } finally { key.fill(0) }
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
  /** A device that may use this room's forwarder once the keeper lets it in. */
  admits(room: string, device: string): boolean {
    return !this.#stopped && this.ledger.forwarder(room) !== undefined && !!this.#access(room, device)
  }
  /** Who may be approved, and until when. Each of the owner's devices admits
   * people on its own, so none of them can answer this for all. */
  members(actor: string, value: Record<string, unknown>): { members: { device: string; expires: number }[] } {
    const record = typeof value.room === 'string' && KEY.test(value.room) ? this.ledger.room(value.room) : undefined
    if (!record || record.authority !== actor) throw new NodeRefusal(403, 'room-authority-required')
    const pin = this.ledger.forwarder(record.room)?.device, now = this.now()
    if (!pin) throw new NodeRefusal(409, 'forwarder-not-reserved')
    return { members: this.ledger.devices().filter(d => d.room === record.room && d.turn && d.expires > now && d.device !== pin)
      .map(({ device, expires }) => ({ device, expires })) }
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
  /** End one audience. Nobody may use it again. The empty connections of those
   * who are still admitted wait a little for the next one. */
  #end(call: Generation, gone: readonly string[] = []): void {
    if (call.closed) return
    call.closed = true
    clearTimeout(call.timer)
    call.offers.clear()
    if (call.held.call === call) call.held.call = undefined
    if (!call.held.closed) this.#rest(call.held, gone)
  }
  #rest(held: Held, gone: readonly string[]): void {
    held.running?.stop(held.devices.flatMap((device, i) => gone.includes(device) ? [i] : []))
    held.devices = held.devices.map(device => gone.includes(device) ? '' : device)
    clearTimeout(held.idle)
    held.idle = setTimeout(() => this.#release(held), HANDOFF_MS)
    held.idle.unref()
  }
  #release(held: Held): void {
    if (held.closed) return
    held.closed = true
    clearTimeout(held.idle)
    if (held.call) this.#end(held.call)
    if (this.#held.get(held.room) === held) this.#held.delete(held.room)
    held.running?.close()
  }
  #arm(call: Generation, expires: number): void {
    clearTimeout(call.timer)
    call.expires = expires
    call.timer = setTimeout(() => this.#release(call.held), Math.max(0, expires - this.now()) * 1000)
    call.timer.unref()
  }
  #hold(room: string): Held {
    const current = this.#held.get(room)
    if (current) { clearTimeout(current.idle); return current }
    const held: Held = { room, devices: [], closed: false, forwarder: this.launch(room, () => this.#release(held)).then(forwarder => {
      // Released while it was still starting.
      if (held.closed) { forwarder.close(); throw Error('Released forwarder') }
      return held.running = forwarder
    }) }
    held.forwarder.catch(() => this.#release(held))
    this.#held.set(room, held)
    return held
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
    const previous = this.#held.get(record.room)?.call
    if (previous?.digest === digest) throw new NodeRefusal(409, 'call-already-open')
    this.#sequence.set(record.room, value.sequence as number)
    if (previous) this.#end(previous)
    const held = this.#hold(record.room)
    const call: Generation = { held, digest, devices: [...devices as string[]], expires, closed: false, ready: false, offers: new Map(), failed: new Set(),
      labels: (sources as SourceBinding[][]).map(s => s[0]!.sender) }
    held.call = call
    this.#arm(call, expires)
    try {
      const forwarder = await held.forwarder
      // Withdrawn or replaced while the forwarder was starting.
      if (call.closed) throw new NodeRefusal(409, 'call-withdrawn')
      const keep = call.devices.map(device => held.devices.indexOf(device))
      held.devices = call.devices
      await forwarder.start({ digest, operator: this.identity(record.room).operator, expires, sources: structuredClone(sources) as SourceBinding[][] }, keep)
    } catch (error) {
      if (error instanceof NodeRefusal) throw error
      // A later audience may already be using this forwarder.
      if (call.closed && !held.closed) throw new NodeRefusal(409, 'call-withdrawn')
      this.#release(held)
      throw new NodeRefusal(503, 'forwarder-unavailable')
    }
    if (call.closed) throw new NodeRefusal(409, 'call-withdrawn')
    call.ready = true
    return { opened: true }
  }
  #current(room: string, digest: unknown): Generation {
    const call = this.#held.get(room)?.call
    if (!call || call.digest !== digest) throw new NodeRefusal(409, 'call-not-open')
    if (call.expires <= this.now()) { this.#release(call.held); throw new NodeRefusal(409, 'call-not-open') }
    return call
  }
  async renew(actor: string, value: Record<string, unknown>): Promise<{ renewed: true }> {
    const record = this.#keeper(actor, value.room, value.sequence), call = this.#current(record.room, value.digest)
    const expires = this.#until(record, call.devices, value.expires)
    if (expires <= call.expires) throw new NodeRefusal(409, 'stale-call-instruction')
    if (!call.ready) throw new NodeRefusal(409, 'call-opening')
    this.#sequence.set(record.room, value.sequence as number)
    const renewed = await call.held.running!.renew(call.digest, expires).catch(() => false)
    // Ended meanwhile, perhaps for a later audience on the same forwarder.
    if (call.closed) throw new NodeRefusal(409, 'call-not-open')
    if (!renewed) { this.#release(call.held); throw new NodeRefusal(409, 'call-not-open') }
    this.#arm(call, expires)
    return { renewed: true }
  }
  /** Works while the forwarder is still starting. An unknown generation is
   * already withdrawn, but remember the number so its late start is refused. */
  withdraw(actor: string, value: Record<string, unknown>): { withdrawn: true } {
    const record = this.#keeper(actor, value.room, value.sequence)
    if (typeof value.digest !== 'string' || !KEY.test(value.digest)) throw new NodeRefusal(400, 'invalid-request')
    this.#sequence.set(record.room, value.sequence as number)
    const held = this.#held.get(record.room)
    if (held?.call?.digest === value.digest) this.#end(held.call as Generation)
    return { withdrawn: true }
  }

  /** The device must hold a live grant and the position the keeper gave it.
   * A label is not a credential: naming somebody else's is refused. */
  #member(actor: string, value: Record<string, unknown>): { call: Generation; position: number } {
    if (this.#stopped || typeof value.room !== 'string' || !KEY.test(value.room) || !this.#access(value.room, actor)) throw new NodeRefusal(403, 'access-required')
    const call = this.#current(value.room, value.digest), position = call.devices.indexOf(actor)
    if (position < 0 || call.labels[position] !== value.label) throw new NodeRefusal(403, 'call-not-admitted')
    // A quick member can reach the node before the forwarder is ready. Keep
    // nothing for them: the client asks again.
    if (!call.ready) throw new NodeRefusal(409, 'call-opening')
    // Its connection could not be negotiated. The keeper must admit it again,
    // which leaves everybody else's connection in place.
    if (call.failed.has(position)) throw new NodeRefusal(409, 'call-rejoin')
    return { call, position }
  }
  async offer(actor: string, value: Record<string, unknown>): Promise<Answer> {
    const { call, position } = this.#member(actor, value), offer = value.offer
    if (typeof offer !== 'string' || !offer) throw new NodeRefusal(400, 'invalid-request')
    let entry = call.offers.get(position)
    if (entry?.offer !== offer) {
      if (entry && !entry.settled) throw new NodeRefusal(409, 'call-busy')
      const result = this.#answer(call, position, offer), next = { offer, result, settled: false }
      result.then(() => { next.settled = true }, () => { if (call.offers.get(position) === next) call.offers.delete(position) })
      call.offers.set(position, entry = next)
    }
    const answer = await entry.result
    // Access may have ended while the forwarder was working.
    if (call.closed || !this.#access(call.held.room, actor)) throw new NodeRefusal(409, 'call-not-open')
    return answer
  }
  async #answer(call: Generation, position: number, offer: string): Promise<Answer> {
    let answer: string
    try { answer = await call.held.running!.answer(call.digest, position, offer) } catch (error) {
      if (error instanceof NodeRefusal) throw error
      call.failed.add(position)
      throw new NodeRefusal(409, call.closed ? 'call-not-open' : 'call-rejoin')
    }
    if (this.#stopped || call.closed) throw new NodeRefusal(409, 'call-not-open')
    return { answer, proof: signRtpAnswer(derived(this.#service, 'answer', call.held.room), call.digest, call.labels[position]!, offer, answer) }
  }
  async select(actor: string, value: Record<string, unknown>): Promise<{ selected: boolean }> {
    const { call, position } = this.#member(actor, value), { sequence, ids } = value
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 1 || !Array.isArray(ids) || ids.length > 9
      || ids.some(id => typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id))) throw new NodeRefusal(400, 'invalid-request')
    const selection = await call.held.running!.select(call.digest, position, sequence as number, ids as string[]).catch(() => 'refused' as const)
    if (call.closed) throw new NodeRefusal(409, 'call-not-open')
    if (selection === 'connecting') throw new NodeRefusal(409, 'call-connecting')
    if (selection === 'lost') { call.failed.add(position); throw new NodeRefusal(409, 'call-rejoin') }
    return { selected: selection === 'selected' }
  }

  /** Call after every change of access, before waiting for the relay. */
  sweep(): void {
    const now = this.now()
    for (const held of [...this.#held.values()]) {
      const record = this.ledger.room(held.room), pin = this.ledger.forwarder(held.room)?.device
      if (!record || record.state !== 'active' || record.ends === undefined || record.ends <= now || held.call && held.call.expires <= now
        || !pin || !this.#access(held.room, pin)) { this.#release(held); continue }
      // Include the people whose empty connections are waiting for a call. One
      // removal ends the audience for everybody, and only that connection: the
      // others need a new approval, not a new route.
      const gone = [...new Set([...held.devices, ...held.call?.devices ?? []])].filter(device => device && !this.#access(held.room, device))
      if (gone.length) held.call ? this.#end(held.call, gone) : this.#rest(held, gone)
    }
    for (const room of this.#sequence.keys()) if (!this.ledger.room(room)) this.#sequence.delete(room)
  }
  close(): void {
    this.#stopped = true
    for (const held of [...this.#held.values()]) this.#release(held)
    this.#service.fill(0)
  }
}
