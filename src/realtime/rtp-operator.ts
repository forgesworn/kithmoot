import { checkOperatorDescription } from './rtp-layout.js'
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
  readonly #pending = new Set<number>()
  readonly #bound = new Set<number>()
  readonly #active = new Set<number>()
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

  /** Called by the trusted controller on keeper withdrawal. Match the
   * generation so a delayed command cannot close its replacement. Stop
   * transport queues in the same turn if the withdrawal succeeds. */
  withdraw(digest: string) {
    if (!this.live || digest !== this.#digest) return false
    this.close()
    return true
  }

  /** Only a trusted controller can assign this connection to an index.
   * Check the client's offer before entering the WebRTC implementation.
   * A matched answer only reserves the port. The trusted controller must
   * also confirm endpoint verification and a selected relay pair. */
  prepare(index: number, digest: string, label: string, offer: string, previous: readonly string[] = []) {
    if (!this.live || !Number.isSafeInteger(index) || index < 0 || index >= this.#labels.length ||
        digest !== this.#digest || this.#labels[index] !== label || this.#bound.has(index) ||
        this.#pending.has(index)) throw Error('Unapproved forwarding endpoint')
    const directions = this.slots.map(s => ({ video: s.video, local: s.owner === index }))
    const retired = previous.slice()
    const layout = checkOperatorDescription(offer, directions, retired, false)
    this.#pending.add(index)
    return (answer: string) => {
      if (!this.live || !this.#pending.delete(index)) throw Error('Expired forwarding offer')
      checkOperatorDescription(answer, directions, retired, true, layout)
      const port = this.#bind(index)
      let restarting = false
      return Object.freeze({
        ...port, layout,
        // A relay renewal keeps every MID, role and direction. The
        // transport checks the fresh ICE identity and selected pair.
        restart: (next: string) => {
          if (!this.live || !this.#active.has(index) || restarting) throw Error('Unavailable forwarding restart')
          checkOperatorDescription(next, directions, retired, false, layout)
          restarting = true
          let done = false
          return (response: string) => {
            if (!this.live || done) throw Error('Expired forwarding restart')
            done = true
            try {
              checkOperatorDescription(response, directions, retired, true, layout)
              restarting = false
            } catch (error) {
              this.#expire()
              throw error
            }
          }
        },
      })
    }
  }

  #bind(index: number) {
    this.#bound.add(index)
    const gate = this.#gates[index]
    return Object.freeze({
      limit: gate.limit,
      // This is an internal capability, never a peer RPC. Page selection
      // can be prepared while verification is pending, without traffic.
      activate: (digest: string, label: string) => {
        if (!this.live || this.#digest !== digest || this.#labels[index] !== label ||
            this.#active.has(index)) return false
        this.#active.add(index)
        return true
      },
      allows: (id: string) => this.live && this.#active.has(index) && gate.allows(id),
      // An empty selection carries no publication ids. Require the same
      // approval and viewer even for a delayed request to suspend cameras.
      select: (digest: string, label: string, sequence: number, ids: readonly string[]) =>
        this.live && this.#digest === digest && this.#labels[index] === label && gate.select(sequence, ids),
      forward: (position: number, write: (viewer: number) => void) => {
        if (!this.live || !this.#active.has(index) || !Number.isSafeInteger(position)) return
        const slot = this.slots[position]
        if (!slot || slot.owner !== index) return
        for (const viewer of this.#active) {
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
    this.#pending.clear()
    this.#bound.clear()
    this.#active.clear()
    for (const gate of this.#gates) gate.close()
  }
}
