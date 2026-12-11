export { assertTorRoomTransport, assertV3OnionHostname, normaliseTorRelayUrl } from '@forgesworn/fold-kit'

/** Selects the relay policy. The caller supplies and owns the actual Tor route. */
export type NetworkProfile = 'direct' | 'tor'

/**
 * Make policy crossings explicit at the boundary. A caller must discard its
 * direct-mode signer/session before entering Tor mode; the anonymous profile
 * always begins with a fresh local persona rather than a linked account.
 */
export function requireFreshAnonymousPersona(profile: NetworkProfile, hasExistingIdentity: boolean): void {
  if (profile === 'tor' && hasExistingIdentity) {
    throw new Error('Tor-only mode requires a fresh local persona; sign out and start a new anonymous session')
  }
}
