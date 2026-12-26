/** Public inbox suggestions, each verified with an expiring gift wrap: Primal
 * and Ditto on 19 November 2026, data.haus on 26 December 2026, when it took
 * the place of nos.lol, which had stopped answering home lines. These are an
 * editor draft until the account publishes its own list. */
export const DEFAULT_NOSTR_INBOX_RELAYS: readonly string[] = Object.freeze([
  'wss://relay.primal.net/',
  'wss://relay.ditto.pub/',
  'wss://nostr.data.haus/',
])

export function nostrInboxRelayDraft(published: readonly string[] | undefined): string {
  if (published === undefined) return ''
  return (published.length ? published : DEFAULT_NOSTR_INBOX_RELAYS).join('\n')
}
