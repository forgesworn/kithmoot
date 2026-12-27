/** Public inbox suggestions, each verified with an expiring gift wrap: Primal
 * and Ditto on 19 November 2026, data.haus on 26 December 2026, when it took
 * the place of nos.lol, which had stopped answering home lines. These are an
 * editor draft until the account publishes its own list. */
export const DEFAULT_NOSTR_INBOX_RELAYS: readonly string[] = Object.freeze([
  'wss://relay.primal.net/',
  'wss://relay.ditto.pub/',
  'wss://nostr.data.haus/',
])

/** Former suggestions that have stopped answering some connections: messages
 *  sent to them may never be collected. */
const UNREACHED_INBOX_RELAYS = ['wss://nos.lol/', 'wss://nostr.mom/']

/** A published list with such a relay swapped for a suggestion it lacks, or
 *  undefined when there is nothing to swap. Offered, and saved by the person:
 *  the list is signed by their account. */
export function inboxRelaySwap(list: readonly string[]): { from: string; to: string; list: string[] } | undefined {
  const canonical = (url: string) => { try { return new URL(url).href } catch { return url } }
  const from = list.find(url => UNREACHED_INBOX_RELAYS.includes(canonical(url)))
  const to = DEFAULT_NOSTR_INBOX_RELAYS.find(url => !list.some(entry => canonical(entry) === url))
  return from && to ? { from, to, list: list.map(url => url === from ? to : url) } : undefined
}

export function nostrInboxRelayDraft(published: readonly string[] | undefined): string {
  if (published === undefined) return ''
  return (published.length ? published : DEFAULT_NOSTR_INBOX_RELAYS).join('\n')
}
