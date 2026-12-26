import type { RoomSession } from '../../src/session.js'

/** Ephemeral presence arrives in replies to joining, after the join itself.
 * Give those replies time before creating a second call in the same room. */
export async function waitForExistingCall(session: Pick<RoomSession, 'calls' | 'onChange' | 'closed'>, readyAt: number): Promise<void> {
  const remaining = readyAt - Date.now()
  if (remaining <= 0 || session.closed || session.calls().length) return
  await new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); stop(); resolve() }
    const timer = setTimeout(finish, remaining)
    const stop = session.onChange(() => { if (session.closed || session.calls().length) finish() })
  })
}

/**
 * How a press on Start call or Join call ended. `joinCall` returns one of
 * these from every way out, so a way out nobody named does not compile: a
 * join that stopped without a word left the button looking dead.
 */
export type JoinOutcome =
  | 'joined'
  /** Already on this call, or a join for it was already under way. */
  | 'already-on'
  /** The person said "Not now" to a question the join asked them. */
  | 'declined'
  /** The signer is being asked, with its own notice on screen. */
  | 'signer'
  /** The person left the call or the room, or another tab took the call. */
  | 'left'
  /** The screen or window picked for a share-only start is gone. */
  | 'share-ended'
  /** On a call in another room already. */
  | 'docked'
  /** This window is restarting into an update. */
  | 'updating'
  /** The room's session was replaced or closed underneath the join. */
  | 'interrupted'

/** What to tell the person, or undefined where they chose it or something
 *  else on the screen already says it. */
export function joinOutcomeMessage(outcome: JoinOutcome): string | undefined {
  switch (outcome) {
    case 'docked': return 'You are on a call in another room. Leave it to join this one.'
    case 'updating': return 'KithMoot is restarting to update. Join the call once it is back.'
    case 'interrupted': return 'The call did not start because this room closed or reconnected. Try again.'
    case 'joined': case 'already-on': case 'declined': case 'signer': case 'left': case 'share-ended': return undefined
  }
}

export interface JoinEndFacts {
  /** The room the join began in is the one on screen. */
  sameRoom: boolean
  /** The session it began with is still the current one, and open. */
  sameSession: boolean
  /** Leave was pressed, or the call was taken elsewhere, since it began. */
  left: boolean
}

/** Why a join that found the ground had moved must stop: the person's own
 *  doing, which needs no words, or something done to them. */
export function joinStopped({ sameRoom, sameSession, left }: JoinEndFacts): 'left' | 'interrupted' {
  if (!sameRoom || (left && sameSession)) return 'left'
  return 'interrupted'
}

/** The relay stayed silent for as long as a publish is retried. */
export const JOIN_UNCONFIRMED = "The call did not start: the room's relay did not answer. Check your connection and try again."

/** The same silence met while leaving. This device is off the call all the
 *  same; the others drop it when it stops answering. */
export const LEAVE_UNCONFIRMED = "You have left the call. The room's relay did not answer, so others may see you on it a little longer."

/** What a join can be waiting for, in the words the person sees. */
const JOIN_WAITS = {
  relay: 'the call relay',
  servers: 'the call servers',
  node: 'your KithMoot node',
  announce: "the room's relay to confirm",
} as const
export type JoinWait = keyof typeof JOIN_WAITS

/** Longer than the two and a half seconds an ordinary join may wait for a
 *  call already going, so an ordinary join never shows it. */
export const JOIN_SLOW_MS = 3_500
/** The longest any one wait before the announcement may take. The slowest
 *  real one, a relay asked four times over, gives up by itself well inside it. */
export const JOIN_WAIT_LIMIT_MS = 60_000

/**
 * Says so when a join is taking its time, and ends a wait that never does.
 *
 * Only waiting is counted. A question put to the person is asked outside
 * `wait`, so taking a minute to answer it is not a slow join.
 */
export class JoinProgress {
  #waited = 0
  #ended = false
  /** The wait it is on, or was last on, for the call log. */
  stage: JoinWait | undefined

  constructor(private readonly hooks: { slow: (message: string) => void; stalled: (message: string) => Error }) {}

  /** Await `work`. Past the limit it throws, unless `bounded` says the work
   *  has a limit of its own and must not be abandoned half done. */
  async wait<T>(stage: JoinWait, work: Promise<T>, { bounded = false } = {}): Promise<T> {
    this.stage = stage
    const began = Date.now()
    const timers: ReturnType<typeof setTimeout>[] = []
    timers.push(setTimeout(() => {
      if (!this.#ended) this.hooks.slow(`Still joining the call. Waiting for ${JOIN_WAITS[stage]}…`)
    }, Math.max(0, JOIN_SLOW_MS - this.#waited)))
    try {
      if (bounded) return await work
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timers.push(setTimeout(() => reject(this.hooks.stalled(`The call did not start: no answer from ${JOIN_WAITS[stage]}. Try again.`)), JOIN_WAIT_LIMIT_MS))
      })])
    } finally {
      for (const timer of timers) clearTimeout(timer)
      this.#waited += Date.now() - began
    }
  }

  end(): void { this.#ended = true }
}
