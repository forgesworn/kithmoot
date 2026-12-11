export type PrivacyCheckId = 'calls' | 'stun' | 'profiles' | 'files' | 'delivery'
type Files = 'off' | 'chosen' | 'public' | 'unset'

interface PrivacyChoices {
  hideIp: boolean
  stun: 'default' | 'chosen'
  publicProfiles: boolean
  files: Files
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

export const PRIVACY_PROMPT = 'Help me make my KithMoot calls more private. Explain how to choose a STUN server I trust or use relay-only calls with a TURN server I control. Walk me through Settings › Calls › Advanced and Relay server, and explain how to test a call. Use example hostnames and credentials, and do not ask for my real credentials or IP address.'

/** Scores device preferences without opening a connection or checking a room. */
export function privacyChecks(choices: PrivacyChoices): PrivacyCheck[] {
  const { hideIp, stun, publicProfiles, files, deliveryReceipts } = choices
  const discovery = hideIp
    ? { points: 20, detail: 'Relay-only calls skip separate STUN discovery.' }
    : stun === 'chosen'
      ? { points: 10, detail: 'You chose a STUN server. Its operator can still see your public IP address and when you connect.' }
      : { points: 0, detail: 'Calls can use Cloudflare’s public STUN fallback, a relay’s STUN listener or one set by a room. The operator can see your public IP address and when you connect.' }
  const uploads = {
    off: { points: 15, detail: 'You chose Nowhere for this device’s uploads. Rooms can have their own storage settings.' },
    chosen: { points: 10, detail: 'You chose a file server. Its operator can see when you connect.' },
    public: { points: 0, detail: 'This device can send encrypted uploads to a public file server.' },
    unset: { points: 0, detail: 'There’s no explicit file storage choice on this device. Choose Nowhere to turn device uploads off.' },
  }[files]
  return [
    { id: 'calls', label: 'IP address on calls', points: hideIp ? 35 : 0, max: 35, action: 'Open call settings',
      detail: hideIp ? 'Calls using this preference require a working relay. Its operator can still see your IP address.' : 'People you connect to directly can see your IP address. In Calls, turn on Hide my IP address and choose a relay you trust.' },
    { id: 'stun', label: 'STUN address discovery', ...discovery, max: 20, action: 'Change STUN server' },
    { id: 'profiles', label: 'Public profile lookups', points: publicProfiles ? 0 : 20, max: 20, action: 'Open profile settings',
      detail: publicProfiles ? 'Public relays and picture hosts can see lookups for other people’s profiles.' : 'Automatic lookups for other people’s public profiles are off on this device.' },
    { id: 'files', label: 'File uploads', ...uploads, max: 15, action: 'Choose where files go' },
    { id: 'delivery', label: 'Delivery confirmations', points: deliveryReceipts ? 0 : 10, max: 10, action: 'Open message settings',
      detail: deliveryReceipts ? 'Senders can see when a message reaches this device.' : 'This device has delivery confirmations turned off.' },
  ]
}

export function roomPrivacyChecks(
  admission: 'approved' | 'members' | 'link',
  quiet: boolean,
  files: 'room' | 'off' | 'device',
) {
  return {
    Join: {
      points: admission === 'link' ? 0 : 50, max: 50,
      detail: admission === 'approved' ? 'New devices need approval to join.'
        : admission === 'members' ? 'The room restricts access to listed members.'
          : 'Anyone with a valid shared link can join. For tighter access, use a member-restricted room or an invitation that needs approval.',
    },
    Activity: {
      points: quiet ? 25 : 0, max: 25,
      detail: quiet ? 'Quiet mode limits the room’s live activity signals.'
        : 'This room uses normal activity signals. Use a Quiet chat for a conversation with fewer live signals.',
    },
    Files: {
      points: files === 'device' ? 0 : 25, max: 25,
      detail: files === 'off' ? 'This room has uploads turned off for everyone.'
        : files === 'room' ? 'The room sets where uploads go. The storage operator can still see connections.'
          : 'Members’ device or connection settings determine where uploads go. The room owner can set a shared file policy where supported.',
    },
  }
}
