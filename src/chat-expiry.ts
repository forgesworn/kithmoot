import type { Event } from 'nostr-tools/pure'

/** NIP-40 seconds for a signed chat event. No tag means permanent.
 * Ambiguous or invalid deadlines must never turn into permanent messages. */
export function chatEventDeadline(event: Pick<Event, 'tags'>): number | undefined {
  let deadline: number | undefined
  for (const tag of event.tags) {
    if (tag[0] !== 'expiration') continue
    if (deadline !== undefined || tag.length !== 2 || typeof tag[1] !== 'string' || !/^\d{1,16}$/.test(tag[1])) return 0
    deadline = Number(tag[1])
    if (!Number.isSafeInteger(deadline)) return 0
  }
  return deadline
}
