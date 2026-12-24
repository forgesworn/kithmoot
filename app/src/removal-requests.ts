/**
 * Removals this device asked a room's keeper for, watched until the room's
 * own signed key change says they happened.
 *
 * A keeper that cannot get the key change out has nobody to tell and, most
 * likely, no way to tell them, so its silence is what is watched for. What
 * settles a request is the room's list of who was removed, never a reply.
 */

/** How long a keeper that is in the room has to act. A removal that works
 *  takes a second or two; this covers one whose relays had to be reopened. */
export const REMOVAL_CONFIRM_MS = 60_000

export type RemovalRequestState = 'waiting' | 'unconfirmed'

export interface RemovalRequestOptions {
  /** Whether the room says this participant was removed. */
  removed(participant: string): boolean
  /** Whether the keeper is in the room now. */
  keeperHere(): boolean
  /** Whether this device still has the room open. Once it has not, there is
   *  nobody left to tell. */
  open(): boolean
  /** Something became unconfirmed. Read `untold` for what to say. */
  onUnconfirmed(): void
  waitMs?: number
}

interface Request { label: string; state: RemovalRequestState; told: boolean; timer?: ReturnType<typeof setTimeout> }

export class RemovalRequests {
  readonly #opts: RemovalRequestOptions
  readonly #requests = new Map<string, Request>()

  constructor(opts: RemovalRequestOptions) { this.#opts = opts }

  /** The request went out. Asking again starts the wait again. */
  asked(participant: string, label: string): void {
    clearTimeout(this.#requests.get(participant)?.timer)
    this.#requests.delete(participant)
    if (this.#opts.removed(participant)) return
    const request: Request = { label, state: 'waiting', told: false }
    this.#requests.set(participant, request)
    this.#wait(participant, request)
  }

  state(participant: string): RemovalRequestState | undefined {
    return this.#requests.get(participant)?.state
  }

  /** Everybody still being waited on, in the order they were asked for. */
  pending(): Array<{ participant: string; label: string; state: RemovalRequestState }> {
    return [...this.#requests].map(([participant, { label, state }]) => ({ participant, label, state }))
  }

  /** Names not yet said to be unconfirmed, each given once. */
  untold(): string[] {
    const requests = [...this.#requests.values()].filter((r) => r.state === 'unconfirmed' && !r.told)
    for (const request of requests) request.told = true
    return requests.map((r) => r.label)
  }

  /** Let go of whatever the room has now confirmed, and name it. `told` is
   *  whether it had been said to be unconfirmed. */
  settle(): Array<{ label: string; told: boolean }> {
    const done: Array<{ label: string; told: boolean }> = []
    for (const [participant, request] of this.#requests) {
      if (!this.#opts.removed(participant)) continue
      clearTimeout(request.timer)
      this.#requests.delete(participant)
      done.push({ label: request.label, told: request.told })
    }
    return done
  }

  #wait(participant: string, request: Request): void {
    // A keeper that is away has not been asked yet as far as it knows. Its
    // time starts from the first look that finds it back.
    const here = this.#opts.keeperHere()
    request.timer = setTimeout(() => {
      if (!this.#opts.open() || this.#opts.removed(participant)) { this.#requests.delete(participant); return }
      if (!here) { this.#wait(participant, request); return }
      request.state = 'unconfirmed'
      this.#opts.onUnconfirmed()
    }, this.#opts.waitMs ?? REMOVAL_CONFIRM_MS)
  }
}
