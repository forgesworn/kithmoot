import { MAX_ROOM_ENDS_SECONDS, type ExpirationDeadline } from './expiration.js'

// Only a new node room has this rolling limit. Do not reinterpret a caller's
// own deadline or shorten an ordinary room's chat history.
const rolling = Symbol('node event expiry')

export function rollingNodeExpiry(clock: () => number, endsAt?: number): () => number {
  const deadline = () => {
    const now = clock()
    if (endsAt !== undefined && endsAt <= now) throw new Error('This room has ended')
    return Math.min(now + MAX_ROOM_ENDS_SECONDS, endsAt ?? Infinity)
  }
  return Object.assign(deadline, { [rolling]: true })
}

/** The relay counts from the signed timestamp, even if signing spans a
 * second boundary. Keep the live check and any earlier room end. */
export function expiryForEvent(deadline: ExpirationDeadline | undefined, createdAt: number): ExpirationDeadline | undefined {
  if (typeof deadline !== 'function' || !(rolling in deadline)) return deadline
  return () => Math.min(deadline(), createdAt + MAX_ROOM_ENDS_SECONDS)
}

/** The epoch encoder samples now immediately before signing. Keep the sample
 * local to this request or desk and renew it for every new grant. */
export function nodeEpochTiming(clock: () => number, endsAt?: number) {
  let sampledAt = Infinity
  return {
    now: () => (sampledAt = clock()),
    expiresAt: () => Math.min(Math.min(sampledAt, clock()) + MAX_ROOM_ENDS_SECONDS, endsAt ?? Infinity),
  }
}
