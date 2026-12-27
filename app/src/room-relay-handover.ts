import { RelayHandoverError } from '../../src/relay-pool.js'

export const NOBODY_TOLD = 'None of the relays this room already uses confirmed this, so nobody has been told yet. Try again when one is answering.'

/**
 * Sends the room authority's new relay list and says when the room has been
 * told, without waiting for a relay that isn't answering: that is often why
 * another one is being added.
 *
 * `shared` is the relays every member already uses, whichever version of the
 * app they have. One of those confirming is enough for `told`. A relay that
 * is being added, or one only this device uses, is not: nobody else may be
 * reading it. If none of them ever confirms, any relay this device was using
 * for the room (`before`) counts once every relay has had its chance.
 *
 * `finished` settles when they all have, with the relays that never confirmed.
 */
export function tellRoom(
  post: (onConfirmed: (url: string) => void) => Promise<void>,
  { shared, before }: { shared: readonly string[]; before: readonly string[] },
): { told: Promise<void>; finished: Promise<string[]> } {
  let heard!: () => void
  const first = new Promise<void>(resolve => { heard = resolve })
  const finished = post(url => { if (shared.includes(url)) heard() }).then((): string[] => [], (error: unknown) => {
    if (!(error instanceof RelayHandoverError)) throw error
    if (!error.confirmed.some(url => before.includes(url))) throw new Error(NOBODY_TOLD)
    return error.missing
  })
  // Leaving the room ends what is left of it, after the caller was answered.
  finished.catch(() => {})
  return { told: Promise.race([first, finished.then(() => {})]), finished }
}
