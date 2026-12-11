import type { CallPrivacy, PrivacyCheckId, PrivacyRoute } from './privacy-score.js'

export type PrivacyJourneyAction = PrivacyCheckId | 'invitations' | 'roomRoutes' | 'roomFiles'

export interface PrivacyMilestone {
  title: string
  why: string
  step: string
  achieved: boolean
  action?: PrivacyJourneyAction
  actionLabel?: string
  agent?: string
  future?: boolean
  requirements?: readonly { label: string; ready: boolean }[]
}

interface JourneyRoutes {
  calls: CallPrivacy
  files: PrivacyRoute
  relays: PrivacyRoute
}

interface DeviceJourney extends JourneyRoutes {
  publicProfiles: boolean
  deliveryReceipts: boolean
  publicAccountNetwork: boolean
}

interface RoomJourney extends JourneyRoutes {
  admission: 'approved' | 'members' | 'link'
  quiet: boolean
  deliveryReceipts: boolean
  textOnly: boolean
}

const protocols: readonly PrivacyMilestone[] = [
  {
    title: 'Give messages fresh keys',
    why: 'Rotating group keys helps protect past messages if a device key is exposed and keeps removed members out of future messages.',
    step: 'Look for a released MLS room option with documented tests for adding and removing devices and recovering after a compromised key.',
    achieved: false, future: true,
    agent: 'Check the latest KithMoot release for MLS room support. Find published evidence for device removal, forward secrecy and recovery after compromise. Tell me what my release supports and what a migration would involve.',
  },
  {
    title: 'Reveal less about who talks to whom',
    why: 'Encrypted contents still leave clues in connection timing, IP addresses and traffic sizes.',
    step: 'Look for a supported Vennel route and evidence of what room traffic exposes to each operator, including when a route fails.',
    achieved: false, future: true,
    agent: 'Check whether Vennel is supported in my KithMoot release. Explain who can see IP addresses, delivery timing and which devices talk. Check message, file and call routes and what happens when a private route fails.',
  },
  {
    title: 'Verify the whole setup',
    why: 'People need a way to check what the installed app and its services actually do with their data.',
    step: 'Earn 100/100 by meeting the full privacy benchmark. Check the installed build against its published source and independent review, then confirm its routes, recovery and behaviour during an outage.',
    achieved: false, future: true,
    agent: 'Find the published build provenance and independent review for my exact KithMoot release. Check which supported functions use my chosen services and which retain metadata. Give me a checklist for verifying a normal conversation, a service outage and device recovery.',
  },
]

function selected(route: PrivacyRoute): boolean {
  return route.trust === 'chosen' || route.trust === 'controlled' || route.trust === 'controlled-fallback'
}

function controlled(route: PrivacyRoute): boolean {
  return route.trust === 'controlled' || route.trust === 'off'
}

export function privacyLevel(milestones: readonly PrivacyMilestone[]): number {
  const next = milestones.findIndex(milestone => !milestone.achieved)
  return next === -1 ? milestones.length : next
}

export function devicePrivacyJourney({ calls, files, relays, publicProfiles, deliveryReceipts, publicAccountNetwork }: DeviceJourney): PrivacyMilestone[] {
  return [
    {
      title: 'Start with encryption',
      why: 'Encrypted chats and calls and a phone-free setup already protect your conversations and identity.',
      step: 'These protections come with KithMoot.',
      achieved: true,
    },
    {
      title: 'Keep profile lookups local',
      why: 'Public relays and picture hosts can see which profiles this device looks up.',
      step: 'Turn off public profile lookups. You can still use locally saved names.',
      achieved: !publicProfiles,
      action: 'profiles', actionLabel: 'Review profile lookups',
      agent: 'Show me where to switch off public profile lookups in KithMoot and how to keep names for people I know on this device.',
    },
    {
      title: 'Keep delivery timing to yourself',
      why: 'Delivery confirmations tell senders when a message reaches this device.',
      step: 'Turn off delivery confirmations in Messages.',
      achieved: !deliveryReceipts,
      action: 'delivery', actionLabel: 'Open message settings',
      agent: 'Walk me through turning off delivery confirmations in KithMoot. Explain what people will still see when they send me a message.',
    },
    {
      title: 'Keep your IP address from other callers',
      why: 'A direct connection can reveal your IP address to the people on a call. A call relay forwards encrypted media and can see when you connect.',
      step: 'Turn on Hide my IP address in Calls, then try a call. This requires a reachable call relay and skips separate STUN discovery.',
      achieved: calls.hideIp && calls.stun.trust === 'off' && calls.turn.trust !== 'off',
      action: 'calls', actionLabel: 'Open call settings',
      agent: 'Show me how to enable Hide my IP address in KithMoot Calls and test a relay-only call on Wi-Fi and mobile data. Explain who can see my IP address and what happens if the relay is unavailable.',
    },
    {
      title: 'Choose where files go',
      why: 'A storage service can see who connects, when they upload and how large the encrypted files are.',
      step: 'Choose a Wildbloom or Blossom service you trust, or switch off uploads if you don’t need them.',
      achieved: selected(files) || files.trust === 'off',
      action: 'files', actionLabel: 'Open file settings',
      agent: 'Help me choose a Wildbloom or Blossom server for KithMoot, or turn uploads off. Explain who runs the service, what it can log, and how to test an encrypted upload.',
    },
    {
      title: 'Choose how messages find you',
      why: 'Public account networking helps people find you. Its operators can see when you connect and some lookup activity.',
      step: 'Use Private invitations to pause public account discovery and sync, or review the default relays and switch to ones you trust.',
      achieved: !publicAccountNetwork || selected(relays),
      action: 'network', actionLabel: 'Review account networking',
      agent: 'Compare Private invitations with staying discoverable through chosen Nostr relays in KithMoot. Explain which discovery and sync features change. Show me where to choose either setup and test that my contacts can still reach me.',
    },
    {
      title: 'Choose a call relay you trust',
      why: 'A TURN operator can see your IP and call timing. A relay you choose makes that relationship explicit.',
      step: 'Add a TURN server or pair a Spry relay. Check which service Calls shows and try a short call.',
      achieved: selected(calls.turn),
      action: 'turn', actionLabel: 'Review call relays',
      agent: 'Help me choose or run a Spry or TURN relay for KithMoot. Include expiring credentials, the fallback behaviour and a short Wi-Fi-to-mobile call test.',
    },
    {
      title: 'Run the services you rely on',
      why: 'Services you control let you decide who can connect and what gets logged.',
      step: !controlled(relays) ? 'Review your message relays. Use verified circle relays or pause public account networking.'
        : !controlled(files) ? 'Pair your Wildbloom storage, or switch off uploads if you don’t need them.'
        : 'Use a KithMoot-managed call relay with no public fallback reported for its route.',
      achieved: controlled(relays) && controlled(files) && calls.turn.trust === 'controlled',
      requirements: [
        { label: 'Verified message relays or public networking paused', ready: controlled(relays) },
        { label: 'Controlled storage or uploads off', ready: controlled(files) },
        { label: 'Managed call relay with no reported public fallback', ready: calls.turn.trust === 'controlled' },
      ],
      action: !controlled(relays) ? 'relays' : !controlled(files) ? 'files' : 'turn',
      actionLabel: !controlled(relays) ? 'Review message relays' : !controlled(files) ? 'Review file storage' : 'Review call relays',
      agent: 'Plan a KithMoot setup with verified circle relays or private invitations, paired Wildbloom or uploads off, and a managed TURN route. Check for public fallback, including during outages, and tell me what this build can verify before we change anything.',
    },
    ...protocols,
  ]
}

export function roomPrivacyJourney({ calls, files, relays, admission, quiet, deliveryReceipts, textOnly }: RoomJourney): PrivacyMilestone[] {
  return [
    {
      title: 'Start with an encrypted room',
      why: 'Messages are encrypted on the devices in this room.',
      step: 'This protection is already active.',
      achieved: true,
    },
    {
      title: 'Decide who can join',
      why: 'Forwarded links can travel further than you intended. Named members or join approval give you a say in who enters.',
      step: 'Review this room’s invitation options. If the room uses a shared link, use approval or a room restricted to named members.',
      achieved: admission !== 'link',
      action: 'invitations', actionLabel: 'Review invitations',
      agent: 'Help me check who can join my KithMoot room. Explain how to use named members or approval and how to deal with links that have already been shared.',
    },
    {
      title: 'Share fewer activity signals',
      why: quiet ? 'Quiet chat limits live activity signals and skips delivery confirmations for this conversation.'
        : 'Delivery confirmations let other people in the room know when a message reaches this device.',
      step: 'Turn off delivery confirmations on this device. For a separate conversation with fewer live signals, you can start a Quiet chat.',
      achieved: quiet || !deliveryReceipts,
      action: 'delivery', actionLabel: 'Open message settings',
      agent: 'Show me how to turn off delivery confirmations on my device in KithMoot. Explain how this affects the room and what extra activity a Quiet chat hides.',
    },
    {
      title: 'Choose this room’s message route',
      why: 'Message relays see when devices connect and when encrypted traffic passes through.',
      step: 'Review which relays or node this room uses. Choose a route whose operators the room can trust.',
      achieved: selected(relays),
      action: 'roomRoutes', actionLabel: 'Review room routes',
      agent: 'Help me inspect the relays, Bothy or KithMoot node for this room. Explain who operates each route and how to test a chosen route with another participant.',
    },
    {
      title: 'Agree where room files go',
      why: 'A shared storage policy lets people know which service can see upload timing and encrypted file sizes.',
      step: 'Ask the room owner to choose shared storage the group trusts or turn shared uploads off where the room supports it.',
      achieved: selected(files) || files.trust === 'off',
      action: 'roomFiles', actionLabel: 'Review room storage',
      agent: 'Show me how to review the shared file policy for a KithMoot room. Check whether users choose storage individually or the room has a shared policy. Explain how the owner can select trusted storage or disable uploads.',
    },
    {
      title: 'Keep call IPs off direct connections',
      why: textOnly ? 'This Bothy route carries text only. There is no call connection to expose an IP address.'
        : 'Routing calls through a relay keeps direct connections from revealing your IP address to other callers.',
      step: textOnly ? 'If the room moves to a route with calls, check its IP protection again.'
        : 'Check how calls are routed from this device. On a direct route, use Hide my IP address in Calls and test the connection.',
      achieved: textOnly || (calls.hideIp && calls.stun.trust === 'off' && calls.turn.trust !== 'off'),
      ...(textOnly ? {} : { action: 'calls', actionLabel: 'Open call settings',
        agent: 'Check how my device routes KithMoot calls for this room. Show me how to use relay-only calls and check that the room still connects.' }),
    },
    {
      title: 'Know who carries calls',
      why: textOnly ? 'This room has no call relay on its current route.'
        : 'A chosen call relay makes it clear who can see call timing and connection addresses from this device.',
      step: textOnly ? 'Review TURN when choosing a route that supports calls.'
        : 'Choose a TURN relay you trust or use a room hosted on a trusted node. Test a call with another participant.',
      achieved: textOnly || selected(calls.turn),
      ...(textOnly ? {} : { action: 'turn', actionLabel: 'Review call relays',
        agent: 'Help me review which TURN relay my device uses in this KithMoot room. Compare choosing a TURN relay with hosting the room on a node and give me a two-device call test.' }),
    },
    {
      title: 'Bring the room’s services under your control',
      why: 'The room relies less on outside operators when its routing and storage are controlled by people it trusts.',
      step: 'Use a paired node or verified circle relays, confirm controlled or disabled file storage, and check the relay and fallback for any calls this room supports.',
      achieved: relays.trust === 'controlled' && controlled(files) && (textOnly || calls.turn.trust === 'controlled'),
      requirements: [
        { label: 'Controlled message route', ready: relays.trust === 'controlled' },
        { label: 'Controlled room storage or uploads off', ready: controlled(files) },
        ...(textOnly ? [] : [{ label: 'Managed call relay with no reported public fallback', ready: calls.turn.trust === 'controlled' }]),
      ],
      action: 'roomRoutes', actionLabel: 'Review room routes',
      agent: 'Help the room owner plan a move to infrastructure we control. Check KithMoot node or circle relays, Wildbloom, TURN and public fallback. Work out how to keep invitations, message history and uploads available, then propose a test before moving people.',
    },
    ...protocols,
  ]
}

export function privacyAgentPrompt(milestone: PrivacyMilestone, scope: 'device' | 'room'): string {
  return `${milestone.agent} This is for ${scope === 'device' ? 'one device' : 'one room'}. Use example addresses. Keep real credentials and invitation links out of the chat. Start with a read-only check and tell me before changing anything.`
}
