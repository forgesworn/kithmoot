import { ORDINARY_SIGNET_KEYS } from './ordinary-signet-snapshot.js'

/**
 * Keeping a Signet sign-in reachable.
 *
 * Signet serves its remote signer on one relay of its own,
 * `wss://relay.primal.net` (signet-app `PRODUCTION_RELAY_URL`), since nos.lol
 * stopped answering in October 2026. A pairing
 * made over some other relay is answered there for two minutes only, so a
 * sign-in whose link named just the person's first KithMoot relay worked on
 * the day and then failed at every later launch, which reads as having to
 * sign in again each time. App-generated links name Signet's relay.
 * Restoring an existing pairing respects the current account network.
 */
export const SIGNET_RELAY = 'wss://relay.primal.net'

const relayKey = (url: string) => url.trim().toLowerCase().replace(/\/$/, '')

/** The person's first relay, then Signet's, then the rest: signet-login
 *  carries only the first three, and Signet's must be among them. */
export function signinRelays(relays: readonly string[]): string[] {
  const out: string[] = [], seen = new Set<string>()
  for (const url of [relays[0], SIGNET_RELAY, ...relays.slice(1)]) {
    if (!url?.trim() || seen.has(relayKey(url))) continue
    seen.add(relayKey(url))
    out.push(url.trim())
  }
  return out
}

/** During public Nostr restore only, try Signet's relay in addition to
 * the saved pairing. Never write that fallback into a person's link.
 * Forward actual SDK updates (including a signer-directed relay switch)
 * to the original store. Both local and persona stores are synchronous. */
export function signerRestoreStorage(
  store: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  network: { readonly nostr: boolean },
) {
  return {
    getItem(key: string) {
      const storage = store()
      const value = storage.getItem(key)
      if (key === ORDINARY_SIGNET_KEYS.bunkerUri && value && network.nostr &&
          storage.getItem(ORDINARY_SIGNET_KEYS.method) === 'bunker') return withSignetRelay(value) ?? value
      return value
    },
    setItem(key: string, value: string) { store().setItem(key, value) },
    removeItem(key: string) { store().removeItem(key) },
  }
}

/** A stored `bunker://` link that also names Signet's relay, or undefined
 *  when it already does or is not a bunker link at all. */
export function withSignetRelay(uri: string): string | undefined {
  let url: URL
  try { url = new URL(uri.trim()) } catch { return undefined }
  if (url.protocol !== 'bunker:' || !url.host) return undefined
  if (url.searchParams.getAll('relay').some(relay => relayKey(relay) === relayKey(SIGNET_RELAY))) return undefined
  url.searchParams.append('relay', SIGNET_RELAY)
  return url.toString()
}
