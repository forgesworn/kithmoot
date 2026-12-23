import type { SourceBinding } from './adapter.js'
import { rtpReceiverLayout } from './rtp-routing.js'

export interface RtpRouteLease {
  readonly operator: string
  readonly digest: string
  readonly expires: number
}

const clock = { now: () => Date.now(), monotonic: () => performance.now() }
const key = (v: string) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)

/** Operator side of one authorised audience. The trusted controller must
 * already have checked the keeper decision and the endpoint of each
 * negotiated transport. Neither a lease nor a label is a bearer credential.
 * The control connection is private. Losing it revokes every port.
 *
 * Retain only routing metadata. A synchronous visitor writes the current
 * packet directly to selected transports. No media is queued here. */
export class RtpOperatorCall {
  readonly #digest: string
  readonly #labels: readonly string[]
  readonly #gates: ReturnType<typeof rtpReceiverLayout>['subscriptions']
  readonly #bound = new Set<number>()
  readonly slots: readonly Readonly<ReturnType<typeof rtpReceiverLayout>['slots'][number]>[]
  #closed = false
  #expires = 0
  #until = 0
  #timer?: ReturnType<typeof setTimeout>

  constructor(private readonly pin: string, lease: RtpRouteLease, sources: readonly (readonly SourceBinding[])[],
      private readonly control: AbortSignal, private readonly retire: () => void, private readonly time = clock) {
    if (control.aborted || !key(pin) || !key(lease.digest)) throw Error('Inactive forwarding control')
    const { slots, subscriptions } = rtpReceiverLayout(sources)
    this.slots = Object.freeze(slots.map(s => Object.freeze(s)))
    this.#gates = subscriptions
    this.#labels = sources.map(s => s[0].sender)
    this.#digest = lease.digest
    if (!this.#arm(lease)) throw Error('Invalid forwarding lease')
    control.addEventListener('abort', this.#expire, { once: true })
  }

  #arm(lease: RtpRouteLease) {
    if (!lease || typeof lease !== 'object' || Object.keys(lease).length !== 3 ||
        lease.operator !== this.pin || lease.digest !== this.#digest ||
        !Number.isSafeInteger(lease.expires) || lease.expires <= this.#expires) return false
    const ms = lease.expires * 1000 - this.time.now()
    if (!(ms > 0 && ms <= 300_000)) return false
    clearTimeout(this.#timer)
    this.#expires = lease.expires
    this.#until = this.time.monotonic() + ms
    this.#timer = setTimeout(this.#expire, ms)
    return true
  }

  #expire = () => {
    if (this.#closed) return
    this.close()
    this.retire()
  }

  get live() {
    if (!this.#closed && !this.control.aborted && this.time.now() < this.#expires * 1000 &&
        this.time.monotonic() < this.#until) return true
    this.#expire()
    return false
  }

  /** Only a later approval of the same generation can extend a route. */
  renew(lease: RtpRouteLease) { return this.live && this.#arm(lease) }

  /** Call once per approved, authenticated connection, never in response
   * to an arbitrary sender label in RTP, a page request or an offer. */
  bind(index: number, digest: string, label: string) {
    if (!this.live || !Number.isSafeInteger(index) || index < 0 || index >= this.#labels.length ||
        digest !== this.#digest || this.#labels[index] !== label || this.#bound.has(index))
      throw Error('Unapproved forwarding endpoint')
    this.#bound.add(index)
    const gate = this.#gates[index]
    return Object.freeze({
      limit: gate.limit,
      allows: (id: string) => this.live && gate.allows(id),
      select: (sequence: number, ids: readonly string[]) => this.live && gate.select(sequence, ids),
      forward: (position: number, write: (viewer: number) => void) => {
        if (!this.live || !Number.isSafeInteger(position)) return
        const slot = this.slots[position]
        if (!slot || slot.owner !== index) return
        for (const viewer of this.#bound) {
          if (viewer !== index && this.#gates[viewer].allows(slot.id) && this.live) write(viewer)
        }
      },
    })
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#timer)
    this.control.removeEventListener('abort', this.#expire)
    this.#bound.clear()
    for (const gate of this.#gates) gate.close()
  }
}
