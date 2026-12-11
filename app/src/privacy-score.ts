export type PrivacyCheckId = 'calls' | 'stun' | 'turn' | 'relays' | 'network' | 'profiles' | 'files' | 'delivery'
export type PrivacyTrust = 'off' | 'controlled' | 'controlled-fallback' | 'chosen' | 'public' | 'unknown'

export interface PrivacyRoute {
  trust: PrivacyTrust
  service: string
}

export interface CallPrivacy {
  hideIp: boolean
  ipDetail?: string
  stun: PrivacyRoute
  turn: PrivacyRoute
}

interface PrivacyChoices extends CallPrivacy {
  relays: PrivacyRoute
  publicAccountNetwork: boolean
  publicProfiles: boolean
  files: PrivacyRoute
  deliveryReceipts: boolean
}

export interface PrivacyCheck {
  id: PrivacyCheckId
  label: string
  points: number
  max: number
  detail: string
  action: string
}

export const PRIVACY_PROMPT = 'Help me reduce metadata exposure in KithMoot. Explain how to review public and private STUN, TURN, Nostr relays and Wildbloom or Blossom storage. Walk me through Privacy, Calls and Relay settings. Cover who sees my IP address, connection times, activity and upload sizes. Use example hostnames and credentials, and do not ask for my real credentials, invitation links or IP address.'

/** Hostnames for the breakdown. Room invitations can carry untrusted ICE addresses. */
export function privacyIceHosts(addresses: readonly string[]): string[] {
  const hosts = addresses.flatMap(address => {
    const match = /^(?:stuns?|turns?):(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?)(?::[0-9]{1,5})?(?:\?transport=(?:udp|tcp))?$/i.exec(address.trim())
    return match ? [match[1]!.toLowerCase().replace(/\.$/, '')] : []
  })
  return [...new Set(hosts)]
}

function routePoints(route: PrivacyRoute, max: number, storage = false): number {
  switch (route.trust) {
    case 'off': return max
    case 'controlled': return storage ? Math.floor(max * .8) : max
    case 'controlled-fallback': return Math.floor(max * .75)
    case 'chosen': return Math.floor(max * .55)
    default: return 0
  }
}

function routeCheck(id: PrivacyCheckId, label: string, route: PrivacyRoute, max: number, metadata: string, action: string): PrivacyCheck {
  const detail = route.trust === 'off' ? route.service : `${route.service} ${metadata}`
  return { id, label, max, points: routePoints(route, max, id === 'files'), detail, action }
}

function callChecks(call: CallPrivacy, max: { peers: number; stun: number; turn: number }): PrivacyCheck[] {
  const ip = call.ipDetail ?? (call.hideIp
    ? 'This route keeps your IP address out of direct connections to other callers.'
    : 'Direct calls can disclose your IP address to the people you connect to.')
  return [
    { id: 'calls', label: 'IP address on calls', points: call.hideIp ? max.peers : 0, max: max.peers,
      detail: ip, action: 'Open call settings' },
    routeCheck('stun', 'STUN address discovery', call.stun, max.stun,
      'A STUN operator can see your IP address and when you connect.', 'Change STUN server'),
    routeCheck('turn', 'TURN and call relays', call.turn, max.turn,
      'A call relay can see your IP address and call timing.', 'See call relay options'),
  ]
}

const RELAY_METADATA = 'Relays can see your connection and traffic timing even when messages are encrypted.'
const FILE_METADATA = 'Storage can see connections, upload times and encrypted file sizes.'

/** Scores known settings locally. A route's source is stronger evidence than its hostname. */
export function privacyChecks(choices: PrivacyChoices): PrivacyCheck[] {
  const { relays, publicAccountNetwork, publicProfiles, files, deliveryReceipts } = choices
  return [
    ...callChecks(choices, { peers: 15, stun: 10, turn: 15 }),
    routeCheck('relays', 'Default message relays', relays, 20, RELAY_METADATA, 'Open relay settings'),
    routeCheck('files', 'File uploads', files, 15, FILE_METADATA, 'Choose where files go'),
    { id: 'network', label: 'Public account networking', points: publicAccountNetwork ? 0 : 15, max: 15,
      detail: publicAccountNetwork ? 'Account lookups, discovery and sync can reach Nostr relays.' : 'Private invitations pauses public account discovery and sync.', action: 'Open account networking' },
    { id: 'profiles', label: 'Public profile lookups', points: publicProfiles ? 0 : 5, max: 5, action: 'Open profile settings',
      detail: publicProfiles ? 'Public relays and picture hosts can see lookups for other people’s profiles.' : 'Automatic lookups for other people’s public profiles are off on this device.' },
    { id: 'delivery', label: 'Delivery confirmations', points: deliveryReceipts ? 0 : 5, max: 5, action: 'Open message settings',
      detail: deliveryReceipts ? 'Senders can see when a message reaches this device.' : 'This device has delivery confirmations turned off.' },
  ]
}

export function roomPrivacyChecks(
  admission: 'approved' | 'members' | 'link',
  quiet: boolean,
  relays: PrivacyRoute,
  files: PrivacyRoute,
  call: CallPrivacy,
) {
  const routeRows = [
    routeCheck('relays', 'Room message relays', relays, 25, RELAY_METADATA, ''),
    routeCheck('files', 'Room file storage', files, 15, FILE_METADATA, ''),
    ...callChecks(call, { peers: 10, stun: 5, turn: 5 }),
  ]
  return [
    { label: 'Who can join', points: admission === 'link' ? 0 : 25, max: 25,
      detail: admission === 'approved' ? 'New devices need approval to join.'
        : admission === 'members' ? 'The room restricts access to listed members.'
          : 'Anyone with a valid shared link can join. Use a member-restricted room or an invitation that needs approval.' },
    { label: 'Activity signals', points: quiet ? 15 : 0, max: 15,
      detail: quiet ? 'Quiet mode limits the room’s live activity signals.'
        : 'This room uses normal activity signals. Use a Quiet chat for a conversation with fewer live signals.' },
    ...routeRows,
  ]
}
