/** Release builds carry the engine. The per-device preference controls activation.
 * It is independent of the account-network default: Private groups run beside
 * ordinary rooms whether a fresh profile starts on Nostr or private invitations. */
export type MlsInvitationProfile = 'disabled' | 'admin2'
type Environment = Record<string, unknown>
export function mlsInvitationProfile(env: Environment = import.meta.env ?? {}): MlsInvitationProfile {
  const value = env.VITE_MLS_INVITATION_PROFILE
  if (value !== undefined && value !== '' && value !== 'disabled' && value !== 'admin2') throw new Error('VITE_MLS_INVITATION_PROFILE must be disabled or admin2')
  const product = env.MODE === 'production' || env.PROD === true
  const profile = value === 'admin2' || (product && value !== 'disabled') ? 'admin2' : 'disabled'
  if (profile === 'admin2') {
    for (const flag of ['VITE_BROWSER_MLS_PREVIEW', 'VITE_BROWSER_MLS_INVITATION_PREVIEW', 'VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW', 'VITE_MIXED_INVITATION_LAB', 'VITE_MIXED_VAULT_ENGINE']) {
      if (env[flag] !== undefined && env[flag] !== '' && env[flag] !== 'false') throw new Error(`Admin2 product candidate cannot mix with ${flag}`)
    }
  }
  return profile
}
export const admin2ProductSelected = () => mlsInvitationProfile() === 'admin2'
/** The lost-device request's only transport today is a public DM relay
 * (directory lookup plus a gift wrap p-tagged to the keeper, sent from this
 * address). Private groups send nothing to public relays in either account
 * network, so the product build withholds it until a private keeper route
 * exists. The DEV preview keeps its explicit, disclosed public path. */
export const publicKeeperRequestAllowed = (accountNetworkNostr: boolean) => accountNetworkNostr && !admin2ProductSelected()
/** The persona panel's lost-device transport: none in the product build (the
 * panel then explains that the request is withheld), otherwise a factory
 * over the public read relays only when the account network is Nostr. */
export function keeperRequestTransport<T>(accountNetworkNostr: boolean, relays: () => string[], make: (relays: string[]) => T): (() => T) | undefined {
  if (admin2ProductSelected()) return undefined
  return () => make(publicKeeperRequestAllowed(accountNetworkNostr) ? relays() : [])
}
export const browserMlsEnabled = () => admin2ProductSelected() || import.meta.env?.DEV === true && import.meta.env?.VITE_BROWSER_MLS_PREVIEW === 'true'
export function selectedRoomCreateOptions<T extends { experimentalInvitation?: boolean; experimentalAdminInvitation?: boolean }>(options: T): T {
  if (!admin2ProductSelected()) return { ...options }
  if (options.experimentalInvitation) throw new Error('Admin2 candidate refuses legacy invitation creation')
  return { ...options, experimentalInvitation: false, experimentalAdminInvitation: true }
}
/** Applied before any native snapshot opener. Unprofiled FullVmls1 is held too. */
export function roomProfileAllowed(room: { profile?: string; invitation?: unknown }): boolean {
  if (admin2ProductSelected()) return room.profile === 'InvitationAdmins2' && !!room.invitation
  if (room.profile === 'InvitationAdmins2') return import.meta.env?.DEV === true && import.meta.env?.VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW === 'true'
  if (room.invitation) return import.meta.env?.DEV === true && import.meta.env?.VITE_BROWSER_MLS_INVITATION_PREVIEW === 'true'
  return true
}
