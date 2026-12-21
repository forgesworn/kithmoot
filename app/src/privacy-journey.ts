import type { CallPrivacy, PrivacyCheckId, PrivacyRoute } from './privacy-score.js'
import type { StepSwitch } from './privacy-switch.js'

/** `roomRoutes`, `moveRoom`, `pairNode` and `replaceKey` open the exact control.
 *  A setting changed in place is a switch on the step (`toggle`), not an action. */
export type PrivacyJourneyAction = PrivacyCheckId | 'roomRoutes' | 'moveRoom' | 'pairNode' | 'replaceKey'

export interface PrivacyMilestone {
  title: string
  why: string
  step: string
  achieved: boolean
  evidence?: string
  failedRelayTest?: boolean
  action?: PrivacyJourneyAction
  actionLabel?: string
  agent?: string
  future?: boolean
  requirements?: readonly { label: string; ready: boolean; action?: PrivacyJourneyAction }[]
  /** A switch on the step itself, shown whether the step is met or not. */
  toggle?: StepSwitch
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

/**
 * Who answers a room's link, as this device sees it, for a room anyone with
 * the link can enter. Only `admission` decides whether level 2 is met; the
 * door decides what the dial says and offers about it.
 */
export type RoomDoor =
  /** A keeper answers the link; only whoever runs it can change that. */
  | 'keeper'
  /** A Bothy text route, which has no invitations of its own. */
  | 'bothy'
  /** This device answers the temporary link and lets people straight in. */
  | 'device-open'
  /** This device answers the temporary link and asks its owner first. */
  | 'device-asks'
  /** Other members' devices answer the temporary link; this one does not. */
  | 'others'
  /** A group link that lets anyone in by itself. */
  | 'walk-in'
  /** A link that knocks (version 8): only the device that made the room answers it. */
  | 'owner'
  /** An older link that carries the room's key. */
  | 'legacy'

/** What this person can change in this room. Every open step offers one of
 *  these or says, in a fixed sentence, who can; never a button to a page with
 *  nothing this person can change. */
export interface RoomPowers {
  door: RoomDoor
  /** This device holds the room's own key: it made the room. */
  maker: boolean
  /** Move room to your node can run now: the maker, with a paired node. */
  move: boolean
  /** Replace this room's shared key can run now. */
  recover: boolean
  /** This device's relay settings choose the room's message route. */
  relays: boolean
  /** This device's call settings reach this room's calls (not a node's, not text-only). */
  calls: boolean
  /** A keeper manages shared storage for this room. */
  keeper: boolean
  /** The room is hosted on a KithMoot node, whose host runs its routes. */
  node: boolean
  /** Ask before letting people in, for a room made in a browser: the switch
   *  as the caller's facts have it. Shown on the join step of a room whose
   *  link a device answers; never on a keeper's, node's or Bothy's. */
  askFirst?: StepSwitch
  /** Ask before letting people in, for a keeper room: the keeper's word on
   *  its door and what this person may do about it. */
  keeperAskFirst?: KeeperAskFirst
}

/**
 * A keeper room's "Ask before letting people in", as this person's app knows
 * it. Only the keeper's signed `ask-first-state` says where the door stands:
 * never this switch, and never a timer.
 */
export interface KeeperAskFirst {
  /** The keeper's newest signed state, once heard. */
  state?: { on: boolean; can: boolean }
  /** The keeper is plainly running at the room's current key (its signed
   *  admin list was heard there) and has never said a word about its door:
   *  it predates the switch. */
  silent: boolean
  /** This person is one of the room's admins, as the keeper announced them. */
  admin: boolean
  /** How many admins the room has besides this person. */
  otherAdmins: number
  /** A switch this person turned that the keeper has not yet confirmed. */
  pendingTo?: boolean
  /** The last switch did not happen, and what to do. */
  failed?: string
}

export const ONLY_ROOM_ADMINS = 'Only this room’s admins can change this.'
export const KEEPER_NEEDS_UPDATE = 'This room’s keeper needs an update to ask first.'
export const KEEPER_CANNOT_ASK = 'This room’s keeper can’t ask first. Whoever runs it can change that.'
export const WAITING_FOR_KEEPER = 'Waiting for this room’s keeper…'
export const KEEPER_DID_NOT_ANSWER = 'This room’s keeper didn’t answer. It may be offline. Try again in a few minutes.'
export const KEEPER_DID_NOT_CHANGE = 'This room’s keeper didn’t make the change. Try again, or ask whoever runs it to check its log.'
const KEEPER_LETS_IN = 'Anyone with the link can join. This room’s keeper lets them in.'
const ASK_FIRST_SWITCH_LABEL = 'Ask before letting people in'

interface RoomJourney extends JourneyRoutes {
  admission: 'approved' | 'members' | 'link'
  quiet: boolean
  deliveryReceipts: boolean
  textOnly: boolean
  powers: RoomPowers
}

type JoinStep = Pick<PrivacyMilestone, 'step' | 'evidence' | 'action' | 'actionLabel' | 'toggle'>

const ONLY_MAKER = 'Only the person who made this room can change who can join.'

/** For a door this device does not hold closed: the maker's way to approve
 *  everyone, or who can. */
function makerJoinStep(powers: RoomPowers): Pick<PrivacyMilestone, 'step' | 'action' | 'actionLabel'> {
  if (!powers.maker) return { step: ONLY_MAKER }
  return powers.move
    ? { step: 'To approve everyone who joins, move this room to your KithMoot node.', action: 'moveRoom', actionLabel: 'Move room to your node' }
    : { step: 'To approve everyone who joins, pair your KithMoot node, then move this room to it.', action: 'pairNode', actionLabel: 'Pair your node' }
}

/** A keeper room whose keeper's door is not known here. */
function keeperJoinStep(): JoinStep {
  return {
    evidence: KEEPER_LETS_IN,
    step: 'Only whoever runs this room’s keeper can change who can join.',
  }
}

/** A keeper room's join step: the switch, met or not, for whoever can turn
 *  it, and for everybody else locked with who can. */
function keeperAskFirstStep(askFirst: KeeperAskFirst): JoinStep {
  const state = askFirst.state
  // Running at this key and never a word on its door: it predates asking
  // first. Not heard yet: nothing to say, since every keeper that asks
  // first says where its door stands straight away.
  if (!state) return askFirst.silent ? { step: KEEPER_NEEDS_UPDATE, evidence: KEEPER_LETS_IN } : { step: '' }
  const others = askFirst.otherAdmins
  const evidence = !state.on ? KEEPER_LETS_IN
    : !askFirst.admin ? 'Joining needs approval. This room’s keeper asks its admins about everyone new.'
    : others > 0 ? `Joining needs approval. This room’s keeper asks you and ${others} other admin${others === 1 ? '' : 's'} about everyone new.`
    : 'Joining needs approval. This room’s keeper asks you about everyone new.'
  const toggle = keeperAskFirstSwitch(askFirst)!
  return { evidence, step: toggle.status === 'locked' ? '' : 'Turn it on to approve everyone who joins.', toggle }
}

/** A keeper room's switch, once its keeper has said where its door stands:
 *  on the dial's step and in Room details alike. */
export function keeperAskFirstSwitch(askFirst: KeeperAskFirst): StepSwitch | undefined {
  const state = askFirst.state
  if (!state) return undefined
  const base = { setting: 'askFirst' as const, label: ASK_FIRST_SWITCH_LABEL, on: state.on }
  return !state.can ? { ...base, status: 'locked', note: KEEPER_CANNOT_ASK }
    : !askFirst.admin ? { ...base, status: 'locked', note: ONLY_ROOM_ADMINS }
    : askFirst.pendingTo !== undefined ? { ...base, status: 'pending', to: askFirst.pendingTo, note: WAITING_FOR_KEEPER }
    : askFirst.failed !== undefined ? { ...base, status: 'failed', note: askFirst.failed }
    : { ...base, status: 'ready' }
}

/** What the link does now, as this device sees it. */
function doorEvidence(admission: RoomJourney['admission'], powers: RoomPowers): string | undefined {
  switch (powers.door) {
    case 'device-open': return 'Anyone with the link can join. This device lets them straight in.'
    case 'device-asks': return 'This device asks you before letting anyone in. Other members’ devices answer the link too and may let people straight in.'
    case 'others': return 'Anyone with the link can ask to join. Other members’ devices let them in.'
    case 'walk-in': return 'Anyone with the link can join without asking.'
    case 'owner': return admission === 'approved'
      // True of whichever device shows it: only one that holds the room's
      // key as its maker does, and it answers while the room is open on it.
      ? powers.maker ? 'Joining needs your approval. This device lets people in while the room is open on it.' : 'Joining needs approval from the person who made this room.'
      : powers.maker ? 'Anyone with the link can join. This device lets them straight in.' : 'Anyone with the link can join. The person who made this room lets them straight in.'
    default: return undefined
  }
}

const SWITCH_DOORS: readonly RoomDoor[] = ['device-open', 'device-asks', 'others', 'walk-in', 'owner']

function joinStep(admission: RoomJourney['admission'], powers: RoomPowers): JoinStep {
  if (powers.door === 'keeper' && powers.keeperAskFirst) return keeperAskFirstStep(powers.keeperAskFirst)
  // The switch is the fix, on the step itself, met or not.
  if (powers.askFirst && admission !== 'members' && SWITCH_DOORS.includes(powers.door)) {
    return {
      evidence: doorEvidence(admission, powers),
      step: powers.askFirst.status === 'locked' ? '' : 'Turn it on to approve everyone who joins.',
      toggle: powers.askFirst,
    }
  }
  if (admission === 'members') return { step: 'Only named members can join.', evidence: 'Only named members can join.' }
  if (admission === 'approved') return { step: 'Joining needs approval.', evidence: 'Joining needs approval.' }
  switch (powers.door) {
    case 'keeper': return keeperJoinStep()
    case 'bothy': return { evidence: 'Anyone with the link can join.', step: 'Invitations are off on this Bothy route. ' + ONLY_MAKER }
    case 'device-open':
    case 'device-asks':
    case 'others':
    case 'walk-in':
    case 'owner': return { evidence: doorEvidence(admission, powers), ...makerJoinStep(powers) }
    case 'legacy': return {
      evidence: 'Anyone with the link can join. The link carries this room’s key.',
      ...powers.recover
        ? { step: 'Replace the shared key, then approve each device as it returns.', action: 'replaceKey' as const, actionLabel: 'Replace this room’s shared key' }
        : { step: 'This older link cannot ask first. Start a new room to choose who can join.' },
    }
  }
}

/** The storage controls are in the room sheet, outside the dial. */
function roomFilesWho(powers: RoomPowers): string {
  if (powers.keeper) return 'Only whoever runs this room’s keeper can choose shared storage for everyone. You choose where your own files go in Settings.'
  return powers.maker
    ? 'Open Files and voice notes to choose a server, who can use it and an upload limit per device. If you already set this up, use the same device.'
    : 'Ask the room owner about shared storage. If everyone chooses their own server, choose yours in Settings.'
}

function routeWho(powers: RoomPowers, what: 'route' | 'call relay'): string {
  return powers.node ? `Only whoever runs this room’s node controls its ${what}.`
    : powers.door === 'bothy' ? `Only whoever runs this room’s Bothy controls its ${what}.`
    : `Only the person who made this room can change its ${what}.`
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

function hidesIp(calls: CallPrivacy): boolean {
  return !calls.turn.testFailed && calls.hideIp && calls.stun.trust === 'off' && calls.turn.trust !== 'off' && calls.turn.trust !== 'unknown'
}

function ipEvidence(calls: CallPrivacy): string {
  if (!calls.hideIp) return 'Direct calls are allowed.'
  if (calls.turn.testFailed) return 'Relay-only is selected, but the last relay test failed. Check the relay at level 7.'
  if (!hidesIp(calls)) return 'Relay-only is selected. Check that a call relay is available.'
  return 'Relay-only is selected. Try a call to check the connection.'
}

function selected(route: PrivacyRoute): boolean {
  if (route.testFailed) return false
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
      evidence: !publicAccountNetwork ? 'Public lookups are paused in Private invitations mode.' : publicProfiles ? 'Public lookups are on.' : 'Public lookups are off.',
      action: publicAccountNetwork ? 'profiles' : 'network', actionLabel: publicAccountNetwork ? 'Review profile lookups' : 'Review account networking',
      agent: 'Show me where to switch off public profile lookups in KithMoot and how to keep names for people I know on this device.',
    },
    {
      title: 'Keep delivery timing to yourself',
      why: 'Delivery confirmations tell senders when a message reaches this device.',
      step: 'Turn off delivery confirmations for every room on this device.',
      achieved: !deliveryReceipts,
      evidence: deliveryReceipts ? 'Delivery confirmations are on.' : 'Delivery confirmations are off.',
      action: 'delivery', actionLabel: 'Open message settings',
      agent: 'Walk me through turning off delivery confirmations in KithMoot. Explain what people will still see when they send me a message.',
    },
    {
      title: 'Keep your IP address from other callers',
      why: 'A direct connection can reveal your IP address to the people on a call. A call relay forwards encrypted media and can see when you connect.',
      step: 'Turn on Hide my IP address in Calls, then try a call. This requires a reachable call relay and skips separate STUN discovery.',
      achieved: hidesIp(calls), evidence: ipEvidence(calls), failedRelayTest: calls.turn.testFailed,
      action: 'calls', actionLabel: 'Open call settings',
      agent: 'Show me how to enable Hide my IP address in KithMoot Calls and test a relay-only call on Wi-Fi and mobile data. Explain who can see my IP address and what happens if the relay is unavailable.',
    },
    {
      title: 'Choose where files go',
      why: 'A storage service can see who connects, when they upload and how large the encrypted files are.',
      step: 'Choose a Wildbloom or Blossom service you trust, or switch off uploads if you don’t need them.',
      achieved: selected(files) || files.trust === 'off', evidence: files.service,
      action: 'files', actionLabel: 'Open file settings',
      agent: 'Help me choose a Wildbloom or Blossom server for KithMoot, or turn uploads off. Explain who runs the service, what it can log, and how to test an encrypted upload.',
    },
    {
      title: 'Choose how messages find you',
      why: 'Public account networking helps people find you. Its operators can see when you connect and some lookup activity.',
      step: 'Use Private invitations to pause public account discovery and sync, or review the default relays and switch to ones you trust.',
      achieved: !publicAccountNetwork || selected(relays), evidence: relays.service,
      action: 'network', actionLabel: 'Review account networking',
      agent: 'Compare Private invitations with staying discoverable through chosen Nostr relays in KithMoot. Explain which discovery and sync features change. Show me where to choose either setup and test that my contacts can still reach me.',
    },
    {
      title: 'Choose a call relay you trust',
      why: 'A TURN operator can see your IP and call timing. A relay you choose makes that relationship explicit.',
      step: 'Add a TURN server or pair a Spry relay. Check which service Calls shows and try a short call.',
      achieved: selected(calls.turn), evidence: calls.turn.service, failedRelayTest: calls.turn.testFailed,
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
        { label: 'Verified message relays or public networking paused', ready: controlled(relays), action: 'relays' },
        { label: 'Controlled storage or uploads off', ready: controlled(files), action: 'files' },
        { label: 'Managed call relay with no reported public fallback', ready: calls.turn.trust === 'controlled', action: 'turn' as const },
      ],
      action: !controlled(relays) ? 'relays' : !controlled(files) ? 'files' : 'turn',
      actionLabel: !controlled(relays) ? 'Review message relays' : !controlled(files) ? 'Review file storage' : 'Review call relays',
      agent: 'Plan a KithMoot setup with verified circle relays or private invitations, paired Wildbloom or uploads off, and a managed TURN route. Check for public fallback, including during outages, and tell me what this build can verify before we change anything.',
    },
    ...protocols,
  ]
}

export function roomPrivacyJourney({ calls, files, relays, admission, quiet, deliveryReceipts, textOnly, powers }: RoomJourney): PrivacyMilestone[] {
  const routeAction = powers.relays ? 'roomRoutes' as const : undefined
  const callAction = !textOnly && powers.calls
  const services = [
    { label: 'Controlled message route', ready: relays.trust === 'controlled', action: routeAction,
      step: routeAction ? 'Use verified circle relays for this room, or a KithMoot node you run.' : routeWho(powers, 'route'), actionLabel: 'Review room routes' },
    { label: 'Controlled room storage or uploads off', ready: controlled(files), action: undefined, step: roomFilesWho(powers), actionLabel: undefined },
    ...(textOnly ? [] : [{ label: 'Managed call relay with no reported public fallback', ready: calls.turn.trust === 'controlled',
      action: callAction ? 'turn' as const : undefined,
      step: callAction ? 'Pair a Spry call relay with no public fallback, or run the call relay on this device.' : routeWho(powers, 'call relay'),
      actionLabel: 'Review call relays' }]),
  ]
  const servicesReady = services.every(check => check.ready)
  const missing = services.find(check => !check.ready)
  const join = joinStep(admission, powers)
  const filesReady = selected(files) || files.trust === 'off'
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
      achieved: admission !== 'link',
      ...join,
      agent: 'Help me check who can join my KithMoot room. Explain how to use named members or approval and how to deal with links that have already been shared.',
    },
    {
      title: 'Share fewer activity signals',
      why: quiet ? 'Quiet chat limits live activity signals and skips delivery confirmations for this conversation.'
        : 'Delivery confirmations let other people in the room know when a message reaches this device.',
      step: 'Turn off delivery confirmations on this device. For a separate conversation with fewer live signals, you can start a Quiet chat.',
      achieved: quiet || !deliveryReceipts,
      evidence: quiet ? 'Quiet chat skips confirmations.' : deliveryReceipts ? 'Confirmations are on for this device.' : 'Confirmations are off for this device.',
      action: 'delivery', actionLabel: 'Open message settings',
      agent: 'Show me how to turn off delivery confirmations on my device in KithMoot. Explain how this affects the room and what extra activity a Quiet chat hides.',
    },
    {
      title: 'Choose this room’s message route',
      why: 'Message relays see when devices connect and when encrypted traffic passes through.',
      step: routeAction ? 'Review which relays this room uses on this device. Choose relays whose operators the room can trust.' : routeWho(powers, 'route'),
      achieved: selected(relays), evidence: relays.service,
      ...(routeAction ? { action: routeAction, actionLabel: 'Review room routes' } : {}),
      agent: 'Help me inspect the relays, Bothy or KithMoot node for this room. Explain who operates each route and how to test a chosen route with another participant.',
    },
    {
      title: 'Agree where room files go',
      why: 'A shared storage policy lets people know which service can see upload timing and encrypted file sizes.',
      step: roomFilesWho(powers),
      achieved: filesReady, evidence: files.service,
      agent: 'Show me how to review the shared file policy for a KithMoot room. Check whether users choose storage individually or the room has a shared policy. Explain how the owner can select trusted storage or disable uploads.',
    },
    {
      title: 'Keep call IPs off direct connections',
      why: textOnly ? 'This Bothy route carries text only. There is no call connection to expose an IP address.'
        : 'Routing calls through a relay keeps direct connections from revealing your IP address to other callers.',
      step: textOnly ? 'If the room moves to a route with calls, check its IP protection again.'
        : callAction ? 'Check how calls are routed from this device. On a direct route, use Hide my IP address in Calls and test the connection.'
        : 'Calls in this room go through its node, so other callers do not see your IP address.',
      achieved: textOnly || hidesIp(calls), failedRelayTest: !textOnly && calls.turn.testFailed,
      evidence: textOnly ? undefined : callAction ? ipEvidence(calls) + ' Reopen this room after changing call settings.' : undefined,
      ...(textOnly ? {} : { agent: 'Check how my device routes KithMoot calls for this room. Show me how to use relay-only calls and check that the room still connects.' }),
      ...(callAction ? { action: 'calls' as const, actionLabel: 'Open call settings' } : {}),
    },
    {
      title: 'Know who carries calls',
      why: textOnly ? 'This room has no call relay on its current route.'
        : 'A chosen call relay makes it clear who can see call timing and connection addresses from this device.',
      step: textOnly ? 'Review TURN when choosing a route that supports calls.'
        : callAction ? 'Choose a TURN relay you trust or use a room hosted on a trusted node. Test a call with another participant.'
        : routeWho(powers, 'call relay'),
      achieved: textOnly || selected(calls.turn), evidence: textOnly ? undefined : calls.turn.service, failedRelayTest: !textOnly && calls.turn.testFailed,
      ...(textOnly ? {} : { agent: 'Help me review which TURN relay my device uses in this KithMoot room. Compare choosing a TURN relay with hosting the room on a node and give me a two-device call test.' }),
      ...(callAction ? { action: 'turn' as const, actionLabel: 'Review call relays' } : {}),
    },
    {
      title: 'Bring the room’s services under your control',
      why: 'The room relies less on outside operators when its routing and storage are controlled by people it trusts.',
      step: missing?.step ?? 'Use a paired node or verified circle relays, confirm controlled or disabled file storage, and check the relay and fallback for any calls this room supports.',
      achieved: servicesReady,
      requirements: services.map(({ label, ready, action }) => ({ label, ready, ...(action ? { action } : {}) })),
      ...(missing?.action ? { action: missing.action, actionLabel: missing.actionLabel } : {}),
      agent: 'Help the room owner plan a move to infrastructure we control. Check KithMoot node or circle relays, Wildbloom, TURN and public fallback. Work out how to keep invitations, message history and uploads available, then propose a test before moving people.',
    },
    ...protocols,
  ]
}

/** Only include fixed instructions and check states. Service descriptions can
 * include a user-supplied address. Never copy them or a room name into a prompt. */
export function privacyAgentPrompt(milestone: PrivacyMilestone, scope: 'device' | 'room', level?: number, desktop = false): string {
  const context = `This is for ${scope === 'device' ? 'one device' : 'one room'} in KithMoot ${desktop ? 'Desktop' : 'on the web'}.`
  const target = level ? `Level ${level} of 11 · ${milestone.title}.` : milestone.title + '.'
  const state = milestone.failedRelayTest ? 'The saved call relay failed its last test. Help me check the relay and try again.'
    : milestone.future ? 'This level is in development. Check what is released before suggesting any setup.'
    : milestone.achieved ? 'KithMoot shows this as configured. Help me verify it.' : 'This level is still open. I can prepare it before earlier levels.'
  const checks = milestone.requirements?.map(check => `${check.ready ? 'Configured' : 'Still needed'} — ${check.label}.`) ?? []
  const task = milestone.achieved
    ? 'Show me how to confirm the setting is still in effect after reopening KithMoot. Explain what can still be observed and what needs a live test.'
    : milestone.agent
  return [context, target, state, ...checks, task,
    'Use example addresses. Keep real credentials and invitation links out of the chat. Start with a read-only check and ask before changing anything.',
    milestone.future ? 'Only suggest preparations supported by the current version. List what still needs to be released.'
      : 'Give me one step at a time, the exact setting to use, how to test it and how to undo it.'].join(' ')
}
