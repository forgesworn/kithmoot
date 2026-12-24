import { DEFAULT_STUN_URLS, LEGACY_DEFAULT_ICE_URLS } from '../../src/ice-defaults.js'
import { admin2ProductSelected } from './mls-invitation-profile.js'

export type PrivacyCheckId = 'calls' | 'stun' | 'turn' | 'relays' | 'network' | 'profiles' | 'files' | 'delivery'
export type PrivacyTrust = 'off' | 'controlled' | 'controlled-fallback' | 'chosen' | 'public' | 'unknown'

export interface PrivacyRoute {
  trust: PrivacyTrust
  service: string
  testFailed?: boolean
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
  id?: PrivacyCheckId
  label: string
  points: number
  max: number
  detail: string
  action?: string
}

const ROOM_ENCRYPTION = { label: 'Encrypted messages', points: 30, max: 30, detail: 'Room content is encrypted on participants’ devices.' }
function roomKeyRotation(): PrivacyCheck {
  return {
    label: 'Rotating message keys',
    points: 0,
    max: 10,
    detail: admin2ProductSelected()
      ? 'The standard room protocol uses a shared key. Private groups (MLS) use rotating keys when enabled in Settings → Relays.'
      : 'The standard room protocol uses a shared key. Protected MLS rooms are still in preview.',
  }
}

function privacyBaseline(): PrivacyCheck[] {
  return [
    ROOM_ENCRYPTION,
    { label: 'Encrypted calls', points: 10, max: 10, detail: 'Call relays forward encrypted media without access to its keys.' },
    { label: 'Phone-free setup', points: 15, max: 15, detail: 'KithMoot works without registering a phone number.' },
    roomKeyRotation(),
  ]
}

export const PRIVACY_REFERENCES = [
  { name: 'SMS', score: 0, detail: 'Carrier text messages lack end-to-end encryption.', source: 'https://support.apple.com/en-gb/104972' },
  { name: 'Telegram', score: 10, detail: 'Encrypted calls. Ordinary cloud chats differ from optional encrypted Secret Chats.', source: 'https://core.telegram.org/techfaq' },
  { name: 'WhatsApp', score: 50, detail: 'Encrypted personal chats and calls, with rotating message keys. A phone number is required and the service collects activity data.', source: 'https://www.whatsapp.com/security/' },
  { name: 'Signal', score: 60, detail: 'Encrypted chats and calls, rotating keys, private contact discovery, encrypted profiles and reduced relay metadata. A phone number is required.', source: 'https://support.signal.org/hc/en-us/articles/6829998083994-Phone-Number-Privacy-and-Usernames-Deeper-Dive' },
] as const

export const PRIVACY_PROMPT = 'Help me reduce metadata exposure in KithMoot. Explain how to review public and private STUN, TURN, Nostr relays and Wildbloom or Blossom storage. Walk me through Privacy, Calls and Relay settings. Cover who sees my IP address, connection times, activity and upload sizes. Use example hostnames and credentials, and do not ask for my real credentials, invitation links or IP address.'

/** Hostnames for the breakdown. Room invitations can carry untrusted ICE addresses. */
export function privacyIceHosts(addresses: readonly string[]): string[] {
  const hosts = addresses.flatMap(address => {
    const match = /^(?:stuns?|turns?):(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?)(?::[0-9]{1,5})?(?:\?transport=(?:udp|tcp))?$/i.exec(address.trim())
    return match ? [match[1]!.toLowerCase().replace(/\.$/, '')] : []
  })
  return [...new Set(hosts)]
}

/** Who tells this device its public address on a direct call. `off` is the
 * person's own choice, which is not the same as knowing of no server. */
export function privacyStunRoute(addresses: readonly string[], off: boolean, additional = ''): PrivacyRoute {
  if (off) return { trust: 'off', service: 'STUN is off on this device.' }
  const hosts = privacyIceHosts(addresses.filter(address => /^stuns?:/i.test(address)))
  const providers = new Map<string, string>()
  for (const host of privacyIceHosts(LEGACY_DEFAULT_ICE_URLS)) providers.set(host, 'Google')
  for (const host of privacyIceHosts(DEFAULT_STUN_URLS)) providers.set(host, 'Cloudflare')
  if (!hosts.length) return { trust: 'unknown', service: `No STUN address is visible in these settings.${additional}` }
  const anyPublic = hosts.some(host => providers.has(host))
  const label = hosts.map(host => providers.has(host) ? `${providers.get(host)} (${host})` : host).join(', ')
  return { trust: anyPublic ? 'public' : 'chosen', service: `${anyPublic ? 'Includes public STUN' : 'Configured STUN'} · ${label}.${additional}` }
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
    ...privacyBaseline(),
    ...callChecks(choices, { peers: 5, stun: 4, turn: 5 }),
    routeCheck('relays', 'Default message relays', relays, 7, RELAY_METADATA, 'Open relay settings'),
    routeCheck('files', 'File uploads', files, 6, FILE_METADATA, 'Choose where files go'),
    { id: 'network', label: 'Public account networking', points: publicAccountNetwork ? 0 : 5, max: 5,
      detail: publicAccountNetwork ? 'Account lookups, discovery and sync can reach Nostr relays.' : 'Private invitations pauses public account discovery and sync.', action: 'Open account networking' },
    { id: 'profiles', label: 'Public profile lookups', points: publicProfiles ? 0 : 2, max: 2, action: 'Open profile settings',
      detail: publicProfiles ? 'Public relays and picture hosts can see lookups for other people’s profiles.' : 'Automatic lookups for other people’s public profiles are off on this device.' },
    { id: 'delivery', label: 'Delivery confirmations', points: deliveryReceipts ? 0 : 1, max: 1, action: 'Open message settings',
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
    routeCheck('relays', 'Room message relays', relays, 15, RELAY_METADATA, ''),
    routeCheck('files', 'Room file storage', files, 9, FILE_METADATA, ''),
    ...callChecks(call, { peers: 6, stun: 3, turn: 3 }),
  ]
  return [
    { label: 'Who can join', points: admission === 'link' ? 0 : 15, max: 15,
      detail: admission === 'approved' ? 'New devices need approval to join.'
        : admission === 'members' ? 'The room restricts access to listed members.'
          : 'Anyone with a valid shared link can join. Use a member-restricted room or an invitation that needs approval.' },
    { label: 'Activity signals', points: quiet ? 9 : 0, max: 9,
      detail: quiet ? 'Quiet mode limits the room’s live activity signals.'
        : 'This room uses normal activity signals. Use a Quiet chat for a conversation with fewer live signals.' },
    ROOM_ENCRYPTION,
    roomKeyRotation(),
    ...routeRows,
  ]
}
