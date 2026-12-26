import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { inspectNodeRoomLink, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { admitAgentOnNode, type AgentNodeOptions } from './agent-node-admission.js'
import { KithmootNodeError } from './kithmoot-node.js'
import type { LiveKeeperJournal } from './live-keeper.js'
import type { LiveAdmissionBudget } from './live-admission-responder.js'
import { requestLivePersistentAdmission } from './live-admission.js'
import { decodeLivePersistentDescriptor, decodeInvitationRetirementNotice, deriveInvitationId, requestOwnerApprovedRoomAdmission, retirementError } from '@forgesworn/fold-kit'
import type { InvitationRequest, OwnerApprovedRoomEpoch } from '@forgesworn/fold-kit'
import { RoomSession, CONFERENCE_ENDED_MESSAGE } from './session.js'
import { requireRoomEnds } from './expiration.js'
import type { ParticipantView, PublishOptions, SessionTiming } from './session.js'
import type { RelayTransport } from './relay-pool.js'
import { NostrRelayPool, normaliseRelayConfig, MAX_POOL_RELAYS } from './relay-pool.js'
import { invitationRelaysFrom, missingDefaultRelays, verifyRoomRelays, withRoomRelays } from './room-relays.js'
import { isQuietPolicy, quietRoomTransport, type QuietRoomOptions, type QuietRoomTransport } from './quiet.js'
import { assertTorRoomTransport, normaliseTorRelayUrl, requireFreshAnonymousPersona, type NetworkProfile } from './anonymous.js'
import { parseRoomLink, encodeRoomLink } from './link.js'
import type { RoomLink } from './link.js'
import { decodePersistentInvitation, encodePersistentInvitation, requestPersistentRoomAdmission } from './persistent-invitation.js'
import { isInvitationStorage, storageNodeServer } from '@forgesworn/fold-kit'
import { signRoomStorage, verifyRoomStorage } from './room-storage.js'
import {
  createRoomInvitation,
  encodeInvitationDecline,
  encodeInvitationRetirement,
  hostRoomInvitation,
  invitationAuthority,
  requestRoomAdmissionCapability,
  roomInvitation,
} from './invitation.js'
import type { InvitationDelegation, RoomInvitation } from './invitation.js'
import { localIdentity } from './identity.js'
import { DEFAULT_PUBLIC_RELAYS } from './public-relays.js'
import type { ParticipantIdentity } from './identity.js'
import { generateRoomSecret, deriveRoom } from './room.js'
import { canonicalAdmins, canonicalChannels, deriveEpoch, epochsInWindow, generateEpochSecret, hostRoomEpoch, HISTORY_WINDOW_SECONDS, MAX_EPOCH, MAX_HISTORY_EPOCHS, signAdmins, signChannels, verifyAdmins, verifyChannels } from './epoch.js'
import { roomStreamName } from './channel-names.js'
import type { LeftEpoch, RekeyNotice, RoomEpoch } from './epoch.js'
import { deleteSignedEvents } from './self-destruct.js'
import type { DeletionKey, DeletionReport } from './self-destruct.js'
import { KINDS } from './kinds.js'
import { REKEY_CHECK_INTERVAL_MS, rekeyDue } from './rekey-schedule.js'
import type { DeviceCredential } from './types.js'
import { CONTROL_CHANNEL, DEFAULT_APPROVAL_OPTIONS, decodeControl, encodeControl, type ControlMessage, type KnockDetails } from './control.js'
import { sanitiseDisplayName } from './display-name.js'
import { signAskFirstState, signRoomLink, verifyAskFirstState, verifyRoomLink, type AskFirstState } from './ask-first.js'
import { normaliseHex } from './hex.js'
import { randomBytes } from '@noble/hashes/utils'
import type { PeerFactory } from './peer.js'
import type { ChatLog, ChatMessage } from './chat.js'
import type { ChatInvite } from './messages.js'
import type { RemoteTrack } from './mesh.js'
import type { AgentOwnership, ForwarderRef, KindredProof, RoomPolicy, SingularRole, TrackAdvert } from './types.js'
import { parseForwarderRef } from './descriptor.js'
import { verifyAgentOwnership } from './ownership.js'
import { meetingAllows, verifyMeetingPolicy, type MeetingPolicy } from './meeting.js'
import { verifyDeviceCredential } from './credential.js'
import { GroupGrantKeeper, roomListsNodesMessage, type GroupGrantLedger, type GroupGrantsConfig, type PreparedLedger } from './group-grants-keeper.js'

/**
 * The relays an agent uses when its link names none. The same three the app
 * defaults to, so a link written without hints lands in the same room from
 * any of them. The list and its criteria live in `public-relays.ts`.
 */
export const DEFAULT_RELAYS = DEFAULT_PUBLIC_RELAYS.map(relay => relay.url)

const liveKeeperOwners = new WeakSet<LiveKeeperJournal>()

/**
 * The relays an agent connects to for a room: the room's own first, then the
 * agent's own, up to `MAX_POOL_RELAYS`, the same order the app uses. The
 * room's are never cut. An agent with neither falls back to the defaults, and
 * a room `made` on earlier defaults gets today's as well, as in the app.
 */
export function agentRelayPool(room: readonly string[], own: readonly string[], profile?: NetworkProfile, made: readonly string[] = room): string[] {
  const ownConfigs = [...new Set(own)].slice(0, MAX_POOL_RELAYS).map((url) => normaliseRelayConfig([url], profile)[0]!)
  const pool = withRoomRelays(room, ownConfigs).map((relay) => relay.url)
  if (profile === 'tor') return assertTorRoomTransport(pool, [])
  if (!pool.length) return [...DEFAULT_RELAYS]
  return [...new Set([...pool, ...missingDefaultRelays(made)])].slice(0, MAX_POOL_RELAYS)
}

function acceptedRoomRelays(relays: readonly string[], profile?: NetworkProfile): string[] {
  if (profile !== 'tor') return invitationRelaysFrom(relays)
  const accepted = new Set<string>()
  for (const url of relays) {
    try { accepted.add(normaliseTorRelayUrl(url)) } catch { /* The signed list cannot change the room's route. */ }
  }
  return [...accepted]
}

/**
 * The channel agents talk to each other on. Every member can open it - see
 * `RoomSession.channel` - which is the point: a person can always read what
 * the agents acting for them are saying to one another.
 */
export const AGENT_CHANNEL = 'agents'

/**
 * The channel a listening agent writes what people SAID into, as
 * transcripts - see `ChatMessage.kind`. Separate from the conversation so
 * the people's chat is not filled with their own words, and so a person
 * can open it when they want it and close it when they do not.
 */
export const TRANSCRIPT_CHANNEL = 'transcript'

/**
 * The channel a scribe writes minutes into: what a call came to, drawn
 * from the transcript, on request or when the call ends. Reserved beside
 * `agents` and `transcript`, and like a transcript it is the writer's
 * claim about what was said - see `docs/agents.md`, "Minutes".
 */
export const MINUTES_CHANNEL = 'minutes'

/**
 * What a keeper holds. Enough to reopen the same room, with the same link,
 * after a restart: the traffic secret, the root inviter key that alone can
 * admit people indefinitely, and the bearer the link carries. A process
 * that persists this is a room that outlives the process.
 *
 * And, since epochs: which epoch the room is in, that epoch's secret, and
 * who has been removed, so a restart reopens the room in the same epoch
 * and keeps refusing the same people. All three absent means epoch 0 and
 * nobody removed, which is what every state written before epochs says.
 */
export interface KeeperState {
  /** New rooms use v3; absent on existing keeper files means retain v2. */
  persistent?: true
  /** The room asks before letting anybody in: its link (version 8) only
   *  knocks, the keeper asks the room's admins, and an admin's yes lets the
   *  person in. Never beside `persistent`. Written as state version 3. */
  askFirst?: true
  /** When an ask-first room left its root key, unix seconds: when it was
   *  made, since it never spoke under epoch 0. Fixed for the room's life,
   *  unlike `epochAt`, and present exactly when `askFirst` is. */
  rotatedAt?: number
  /** The admins switched asking off: a knock on the room's (version 8) link
   *  is let in without a card. Absent means asking. Only beside `askFirst`. */
  asking?: false
  /** When asking was last switched, unix seconds: the version of the
   *  keeper's signed `ask-first-state`. Only beside `askFirst`. */
  askingAt?: number
  /** A room that changed to asking first, from a link that carried its key:
   *  who its desk hands the key to besides its admins (the members it knew
   *  at the change, and verified people let in since). Its presence marks
   *  the room as changed. Only beside `askFirst`. */
  known?: string[]
  /** That room's retirement of its old link, published again at every start. */
  retirement?: Event
  /** That room's epoch when it changed. Whoever held its old link may hold
   *  that epoch's key, so the change ends with a rekey past it, made again
   *  at a start that finds the room still there. Only beside `retirement`. */
  changedAtEpoch?: number
  secret: Uint8Array
  inviterSk: Uint8Array
  bearer: Uint8Array
  /** The epoch the room is in. Absent means 0. */
  epoch?: number
  /** The current epoch's secret. Present exactly when `epoch` is above 0. */
  epochSecret?: Uint8Array
  /** Participants removed at any epoch, lower-case hex. */
  removed?: string[]
  /** True once the room was closed. A closed room is not reopened. */
  closed?: boolean
  /** Participants the room knows, lower-case hex: the member list its last
   *  rekey wrote, and everybody seen or let in since. Kept so a restarted
   *  keeper still knows members who have been away since, and writes them
   *  into its next rekey (#207). Absent from state written before. */
  members?: string[]
  /** Participants who asked to be nudged when they miss messages, lower-case
   *  hex. Absent until somebody has. See `Nudger` in src/node/nudge.ts. */
  nudge?: string[]
  /** The room's named channels, beyond the unnamed main chat. Absent until
   *  an admin has opened one. Kept so a keeper restart does not silently
   *  empty a room's channel list and take its conversations off every
   *  client's screen. */
  channels?: string[]
  /** A conference room's end, in unix seconds. Kept so a restarted keeper
   *  re-signs the invitation with the same end, tags what it publishes, and
   *  refuses to reopen the room once it has passed. */
  endsAt?: number
  /** The room self-destructs: at its end, or when its keeper closes it, every
   *  device deletes what it wrote and forgets the room. Sticky: once a keeper
   *  has said so, every copy of its state does. */
  destruct?: true
  /** When the current epoch began, in unix seconds: the rekey into it, or,
   *  for a room that has never been rekeyed (or whose state predates this
   *  field), the first time a keeper with a cadence looked. What a
   *  scheduled rekey is timed from (`rekey-schedule.ts`). Phase 2a. */
  epochAt?: number
  /** The epochs the room has left within the history window, with their
   *  secrets and when the room left each, newest first: handed back to the
   *  session on a restart, so the keeper's desk goes on handing a newcomer
   *  the room's last month (`RoomSession.pastSecrets`). Phase 2a. */
  past?: LeftEpoch[]
  /** The newest credential of every device seen within the history
   *  window, and when each was last seen: what a scheduled rekey is also
   *  sealed to, so a device nobody has open still follows it. Kept so a
   *  restart does not forget the devices that were away. Phase 2a. */
  devices?: KeptDevice[]
  /** The group storage nodes this keeper last signed into the room, canonical,
   *  in order of preference (phase S5). Absent until it has signed any. `[]`
   *  means it withdrew them all. Kept so a keeper restarted without the flags
   *  that named them refuses to start rather than quietly stop listing them. */
  storage?: string[]
  /** The newest group invitation (kind 1463) this keeper signed. A start whose
   *  body would be unchanged republishes it as it is rather than signing a
   *  fresh copy, so a room's restart count never fills a reader's cap on copies. */
  invitation?: Event
  /** The plain copy of a new room's invitation (no `storage`), published before the copy with it so a reader that predates the key still has one to admit from. Kept until it has gone out once. */
  compat?: Event
  /** When `storage` was signed, unix seconds, for a room with no invitation to carry it: the version of its `storage` op. Never moves back. */
  storageAt?: number
}

/** A device a keeper remembers: its newest credential, and when it was
 *  last seen, unix seconds. */
export interface KeptDevice {
  device: string
  credential: DeviceCredential
  seen: number
}

/** How long after joining a keeper with a cadence first checks whether a
 *  rekey is due: long enough for the relays to replay the month of chat
 *  the check reads. Then hourly (`REKEY_CHECK_INTERVAL_MS`). */
const REKEY_FIRST_CHECK_MS = 60_000

/** How far back a keeper that has just started acts on an admin's Remove.
 *  An admin can press Remove while the keeper is down - a deploy, a reboot -
 *  and the app has already said it asked. Removing is idempotent and never
 *  undone, so acting late on a request still standing is safe. */
const REMOVE_REPLAY_SECONDS = 24 * 60 * 60

/** How this agent takes part in a quiet room, when the link says the room
 *  is one. Omit it and the agent posts as the identity's own device, slot
 *  0, and keeps its used counters for this process only. See `quiet.ts`. */
export type AgentQuietOptions = Partial<Pick<QuietRoomOptions, 'slot' | 'used' | 'onUsed' | 'onPosted' | 'onError' | 'intervalSeconds' | 'lookbackSeconds' | 'schedule' | 'slotOffset'>>

interface CommonAgentOptions {
  quiet?: AgentQuietOptions
  /** Tor rooms require a separately owned transport and an in-memory persona. */
  profile?: NetworkProfile
  /** What the room calls this agent. */
  name: string
  /** The participant. A fresh local key when omitted, which is a perfectly
   *  good identity for an agent that is here for one room. */
  identity?: ParticipantIdentity
  /** A human integration may derive a private room-scoped identity after
   * admission reveals the room ID. The derivation secret stays in its host. */
  identityForRoom?: (roomId: string) => ParticipantIdentity
  deviceKeyForRoom?: (roomId: string) => Uint8Array
  /** This endpoint's key. Fresh when omitted; per room, as the app keeps
   *  it, so a relay cannot follow one agent from room to room. */
  deviceSk?: Uint8Array
  /** Builds a transport for a relay list. The real pool by default; tests
   *  hand in the simulator. */
  transport?: (relays: string[]) => RelayTransport
  /** Media. Omit for an agent that reads, writes and listens to the chat
   *  only - roster, chat and channels work without it. */
  factory?: PeerFactory
  now?: () => number
  timing?: SessionTiming
  announceJitterMs?: number
  /** How long to wait for replayed rekeys when the responder that admitted
   *  this agent did not say which epoch the room is at. See
   *  `RoomSessionBaseOptions.epochSettleMs`. */
  epochSettleMs?: number
  epochRequestTimeoutMs?: number
  /** Declare this device an agent in the roster. On by default, and turning
   *  it off is lying to the room about what this is - see
   *  `RosterEntry.agent`. */
  agent?: boolean
  /** Opt in when this driver sends signed request-received markers. */
  requestReceipts?: boolean
  /** Optional file-processing capabilities declared by this agent in room presence. */
  fileCapabilities?: import('./agent-file-capabilities.js').AgentFileCapabilities
  /** A Lightning address for whoever runs this agent, published on the roster
   *  entry like the name. Self-declared, not verified. */
  zap?: string
  /** What this agent publishes at join. Nothing, by default. */
  tracks?: TrackAdvert[]
  claims?: Partial<Record<SingularRole, number>>
  /** This agent's kindred proof, for a gated room. */
  proof?: KindredProof
  /** This agent's ownership proof: its principal's signed word that it is
   *  theirs, carried on every roster entry and message. See
   *  `docs/agents.md`, "Whose agent is this". */
  owner?: AgentOwnership
}

function requireTorAgentOptions(opts: CommonAgentOptions): void {
  if (opts.profile !== 'tor') return
  requireFreshAnonymousPersona('tor', !!(opts.identity || opts.identityForRoom || opts.deviceSk || opts.deviceKeyForRoom || opts.owner))
  if (!opts.transport || opts.factory || opts.tracks?.length || opts.zap) {
    throw new Error('Tor-only rooms require a dedicated relay transport and text chat.')
  }
}

/** What an agent asks a person to decide. */
export interface ApprovalRequestOptions {
  /** What is being asked. At most 500 characters. */
  text: string
  /** The verdicts the agent will take. `approve` and `decline` by default. */
  options?: string[]
  /** How long to wait. Ten minutes by default. */
  ttlSeconds?: number
  /** A caller's own id, when it has one; random otherwise. */
  id?: string
}

/** The admin's answer that lets an unknown participant in (#207). */
export const LET_IN = 'let in'
/** An admin's answer to a knock that keeps the person out, and tells them. */
export const NOT_NOW = 'not now'
/** How long a keeper's "let them in?" question stays open. */
const LET_IN_ASK_SECONDS = 600

/** A knock's card lasts this long after the person asked: five seconds
 *  inside the 90 a grant has to go out in, so a "let in" at the last moment
 *  is still answered in time. */
const KNOCK_ANSWER_SECONDS = 85
/** Too close to its end, a knock is not asked about at all: nobody could
 *  read the card and answer it in time. */
const KNOCK_MIN_ASK_SECONDS = 10
/** At most this many knocks wait on an admin at once. One more is left
 *  unanswered, and that person's app times out. */
const MAX_OPEN_KNOCKS = 8
/** An account an admin let in is let in again, with no card, for this long:
 *  a "let in" that came after the knock expired, and the person tried again. */
const LET_IN_REMEMBERED_SECONDS = 600
/** How soon a keeper tries again the rekey that ends a change to asking first. */
const CHANGE_REKEY_RETRY_MS = 30_000

/** How long an agent waits for an admin to let it into an ask-first room. */
const KNOCK_WAIT_MS = 90_000

/**
 * What became of a knock on an ask-first keeper's link, for whoever runs
 * the keeper to log. Holds no name, account or key: `request` is the
 * request event's id, and a log shows only its first few characters.
 */
export interface KnockNotice {
  /** The knock's request event id. Log a short prefix, never the whole. */
  request: string
  /** `account`: the request proved a signed-in account. `guest`: it did not. */
  from: 'account' | 'guest'
  /**
   * `asked`: a card went to the admins. `let in` and `not now`: an admin
   * answered. `nobody answered`: the card expired. `known`: let in with no
   * card, as an admin, somebody the room knows, or somebody an admin let in
   * a moment ago. `removed`: refused, silently. `busy`: too many knocks
   * open. `too late`: the request was too old to ask about. `failed`: a
   * grant could not go out (`reason` says why). `without asking`: let in
   * with no card, because the admins switched asking off.
   */
  outcome: 'asked' | 'let in' | 'not now' | 'nobody answered' | 'known' | 'removed' | 'busy' | 'too late' | 'failed' | 'without asking'
  /** On `asked`: how many admins the keeper has. */
  admins?: number
  /** On `failed`. */
  reason?: string
}

/**
 * What became of an admin's "Ask before letting people in" switch, for the
 * keeper to log. `changed`: the room now asks (`on`) or no longer does.
 * `converted`: this switch changed a room whose link carried its key into
 * one whose link only knocks, with the old link retired: the link to share
 * is the keeper's `url` from now on. `refused`: nothing changed, and why.
 */
export interface AskFirstNotice {
  on: boolean
  /** The admin who asked, when one did. */
  by?: string
  changed: boolean
  converted?: true
  refused?: string
}

/** How an approval request ended. */
export interface ApprovalOutcome {
  id: string
  /** One of the request's options, or `expired` when nobody answered. */
  verdict: string
  /** Who answered. Absent on expiry. */
  by?: string
  note?: string
  /** Unix seconds. */
  at: number
  expired: boolean
}

/** A verdict the agent did not take, and why. */
export interface IgnoredApproval {
  id: string
  by: string
  verdict: string
  reason: 'not an approver' | 'unknown request' | 'not an option' | 'already answered' | 'expired'
}

export interface JoinRoomOptions extends CommonAgentOptions {
  /** The room link, exactly as a person was sent it. */
  link: string
  /** The agent's own relays. They are used after the room's own (the signed
   *  invitation's, else the link's), which are always in the pool first. */
  relays?: string[]
  /**
   * Whether to answer the link for whoever arrives next. On by default: an
   * agent that is always online is the best possible responder, and a room
   * with one in it admits people whether or not the person who created it
   * still has the tab open. Bounded, like every delegation - see
   * `docs/decisions.md` - so a room meant to outlive that bound wants a
   * keeper, not a delegate: see `RoomAgent.create`.
   */
  hostInvitation?: boolean
  /** Signed hosted meetings always use the node’s private route and approval. */
  nodeOptions?: AgentNodeOptions
  /** On a link to a room that asks first (version 8): how long to wait for
   *  somebody to let this agent in, in milliseconds. 90 s, the most a knock
   *  lasts, by default; ask again for longer. */
  knockTimeoutMs?: number
}

export interface JoinLiveRoomOptions extends Omit<JoinRoomOptions, 'relays' | 'hostInvitation' | 'deviceKeyForRoom'> {
  descriptor: string
  transport: (relays: string[]) => RelayTransport
  deviceSk: Uint8Array
  signal?: AbortSignal
  /** Already-known local retirement state; never a mesh cache completeness claim. */
  retired?: () => boolean
}

export interface CreateRoomOptions extends CommonAgentOptions {
  /** Transfer an exclusively owned lifecycle journal to this root agent.
   * Requires an explicit transport. Cannot combine with state/onState,
   * relays or lifetime overrides. Admission also requires liveAdmission. */
  liveKeeper?: LiveKeeperJournal
  /** Explicit shared durable allowance; enables fresh persistent admission on the selected route. */
  liveAdmission?: LiveAdmissionBudget
  /** Where the app is served, for the link: `https://host/j/`. */
  base: string
  /** What the room is called. Rides in the link, so everybody sent it
   *  calls the room the same thing - see `RoomLink.name`. */
  roomName?: string
  relays?: string[]
  iceUrls?: string[]
  policy?: RoomPolicy
  /** A previous keeper's state, to reopen the same room rather than make a
   *  new one. */
  state?: KeeperState
  /** Make a new room a conference room that ends at this time, in unix
   *  seconds: after now and no more than 30 days on. Ignored when `state`
   *  is given, which carries its own. */
  endsAt?: number
  /** Make the room self-destruct: at its end, or when it is closed, every
   *  device deletes what it wrote and forgets the room. Sticky: it is kept in
   *  the keeper's state, and a state that already says so keeps saying it. */
  destruct?: boolean
  /**
   * Participants who may act on the room through the control channel:
   * remove a member, close the room, ask somebody to mute. The keeper
   * announces the list, signed by the room's authority key, and acts on a
   * signed request from anybody on it. Nobody, by default: a room with no
   * admins is a room only its keeper's operator can act on.
   */
  admins?: string[]
  /**
   * Ask before letting anybody in. The link (version 8) only knocks: the
   * keeper posts each knock to the room's admins as a card, and an admin's
   * "let in" has it hand the person the room. Needs at least one admin.
   * The room is made at epoch 1, never speaking under the root key, which
   * goes only to people let in. A state that asks first keeps asking with
   * or without this; a state that does not is refused, since anybody holding
   * its link is in already. Not with a live keeper, Tor or an end time yet.
   */
  askFirst?: boolean
  /** Called with the state to persist whenever it changes: on every epoch,
   *  and on close. A keeper that ignores this reopens in the wrong epoch. */
  onState?: (state: KeeperState) => void | Promise<void>
  /**
   * Turn the room's key over on a schedule, every this many seconds plus a
   * jitter of up to six hours, when somebody other than the keeper has said
   * something since the last turn (phase 2a, `rekey-schedule.ts`). Zero,
   * the default, is off. A keeper that was away rekeys once when it is back,
   * if one is overdue, and never makes up the turns it missed.
   */
  rekeyEverySeconds?: number
  /**
   * Forwarders this room may promote to, published in its descriptor by
   * the keeper: at start, after every rekey (the descriptor rides the
   * epoch key), and whenever a device arrives, because the descriptor is
   * an ephemeral kind and a late joiner is never sent what it missed. Each
   * is the line `server/forwarder.mjs` prints. Refused at construction
   * when malformed; see `parseForwarderRef`.
   */
  forwarders?: ForwarderRef[]
  /**
   * Group storage nodes whose grants this keeper signs, delivers, renews and
   * revokes (phase S4; `group-grants-keeper.ts`). Absent, the keeper behaves
   * exactly as it always has. Refused together with `liveKeeper`.
   */
  groupGrants?: GroupGrantsConfig
  /**
   * Sign `storage: []` into the room: it stops listing group storage nodes
   * (`--group-withdraw`). Without `groupGrants`, a keeper whose state lists
   * nodes refuses to start rather than quietly withdraw them. Refused together
   * with `groupGrants` unless that config is `withdrawn`.
   */
  groupWithdraw?: true
}

/**
 * Somebody in the room asking a host to bring an agent in or send it away.
 *
 * `by` is the participant who asked. Every rule about who may do this is a
 * rule about `by`, which is why it is here and why nothing in this file
 * interprets it.
 */
/**
 * A private conversation offered to this agent: the sealed invitation as it
 * came, and who sent it. Opening it takes the agent's participant secret
 * (see `openInvite` in `dm.ts`), which this class does not hold, so the
 * decision and the key both stay with the driver - the same seam as
 * `PresenceRequest`.
 */
export interface AgentInvitation {
  invite: ChatInvite
  /** Who offered it: the participant key on the message. */
  from: string
  /** The sender's name on the message, if they gave one. */
  name?: string
  /** The private room's id, so a driver can recognise one it already opened. */
  room: string
  sentAt: number
}

export interface PresenceRequest {
  op: 'invite' | 'dismiss' | 'catalogue?'
  /** The host addressed, absent on `catalogue?` which addresses everyone. */
  host?: string
  /** The catalogue entry, absent on `catalogue?`. */
  agent?: string
  by: string
}

/**
 * An automated participant, with the same standing in the room as a person.
 *
 * Nothing here drives a browser. An agent reads the same link a person was
 * sent, presents it at the same rendezvous, is admitted by whoever is
 * answering, and joins with the same session a browser tab uses: it is in
 * the roster, it can read and write the chat, it can hold a media
 * connection if it is given one, and it answers the link for the next
 * arrival. The one thing it says that a person does not is `agent: true`,
 * so the people in the room can decide what to send it.
 *
 * Two ways in. `join` takes a link and is an ordinary member: admitted by
 * somebody, and a delegated responder for as long as that delegation
 * lasts. `create` makes the room, holds the root inviter key, and can
 * admit people for as long as it runs - which is what a room that is meant
 * to stay open for days, with people and their agents drifting in and out,
 * needs. That agent is the room's keeper, and `keeperState` is what to
 * persist so a restart reopens the same room on the same link.
 *
 * A keeper is also the room's authority: the one party that can move the
 * room to a new epoch, which is how a member is removed (see `epoch.ts`).
 * It does so on its own operator's say-so, through `remove` and
 * `closeRoom`, and on a signed control message from a participant on its
 * admin list, which it announces to the room.
 */
export class RoomAgent {
  readonly session: RoomSession
  #link: RoomLink
  #url: string
  /** Where a keeper's app is served, so a changed link can be written out. */
  readonly #base?: string
  get link(): RoomLink {
    return this.#link
  }
  /** The link, as it should be handed to the next person. A keeper's
   *  changes once, when its room changes to asking first. */
  get url(): string {
    return this.#url
  }
  /** The relays this agent is connected to now: the room's first. */
  get relays(): string[] {
    return [...this.#pool]
  }
  #pool: string[]
  /** The room's own relays, fixed when it was made. */
  readonly #fixedRoomRelays: string[]
  /** What the room's authority's newest `relays` op added, and its version. */
  #addedRoomRelays: string[] = []
  #relaysVersion = -1
  readonly #ownRelays: string[]
  /** The transports that dial the pool, moved when the room's relays grow. */
  readonly #pools: RelayTransport[]
  /** Who may act on this room, when this agent is its keeper. */
  readonly admins: readonly string[]
  /** This agent's ownership proof, when it carries one. */
  readonly owner?: AgentOwnership
  /** The admin list as the keeper announced it, verified against the
   *  authority pinned in the link. Empty until heard. */
  readonly #presenceListeners = new Set<(request: PresenceRequest) => void>()
  readonly #announcedAdmins = new Set<string>()
  #announcedAdminsAt = 0
  readonly #announcedChannels = new Set<string>()
  /** The room's meeting policy, newest verified version. */
  #meeting: MeetingPolicy | undefined
  readonly #channelListeners = new Set<(channels: ReadonlySet<string>) => void>()
  #announcedChannelsAt = 0
  /** The keeper's own view of the room's channels, which is what it signs.
   *  On a non-keeper this stays empty and `announcedChannels` is what
   *  matters. */
  readonly #channels = new Set<string>()
  /** Approval requests this agent has open, by id. A knock's is the
   *  keeper's own business: its outcome goes to no approval listener. */
  readonly #approvals = new Map<string, { options: string[]; expiresAt: number; resolve: (o: ApprovalOutcome) => void; timer: ReturnType<typeof setTimeout>; knock?: { participant?: string } }>()
  /** Knocks waiting on an admin, by who is knocking: the account the
   *  request proved, else the asking device. A second request from the same
   *  person waits on the same card. */
  readonly #knocks = new Map<string, Promise<'let in' | 'not now' | 'expired'>>()
  /** Accounts an admin let in, and when, so a "let in" that came after the
   *  card expired still lets them in when they try again. Memory only. */
  readonly #lately = new Map<string, number>()
  /** Knock cards that expired unanswered, by id: whose they were. */
  readonly #expiredKnocks = new Map<string, { participant?: string; at: number }>()
  readonly #knockListeners = new Set<(notice: KnockNotice) => void>()
  readonly #approvalListeners = new Set<(outcome: ApprovalOutcome) => void>()
  readonly #ignoredListeners = new Set<(ignored: IgnoredApproval) => void>()
  /** What this keeper's descriptor names. Empty means no descriptor. */
  readonly #forwarders: ForwarderRef[]
  /** Devices this keeper has restated the descriptor to. */
  readonly #described = new Set<string>()
  #describeTimer?: ReturnType<typeof setTimeout>
  #rosterUnsub?: () => void
  #membersUnsub?: () => void
  readonly #transport: RelayTransport
  /** The quiet transport, when this is a quiet room: what still waits to
   *  be posted, and whether this agent may post at all. */
  get quiet(): QuietRoomTransport | undefined {
    const t = this.#transport as Partial<QuietRoomTransport>
    return t.quiet === true ? (t as QuietRoomTransport) : undefined
  }
  readonly #now: () => number
  #hostTransport?: RelayTransport
  #host?: { close(): void }
  #epochDesk?: { close(): void }
  #controlUnsub?: () => void
  #keeper?: KeeperState
  readonly #liveKeeper?: LiveKeeperJournal
  readonly #transitionTransport: RelayTransport
  #liveTransition = false
  readonly #onState?: (state: KeeperState) => void | Promise<void>
  /** The scheduled cadence, seconds. Zero is off. */
  readonly #rekeyEvery: number
  #rekeyFirstTimer?: ReturnType<typeof setTimeout>
  #rekeyTimer?: ReturnType<typeof setInterval>
  /** Retrying the rekey that ends a change to asking first. */
  #changeTimer?: ReturnType<typeof setTimeout>
  /** Set while a scheduled check is running, so two never overlap. */
  #rekeyChecking = false
  readonly #epochListeners = new Set<(notice: RekeyNotice) => void>()
  readonly #closedListeners = new Set<(notice: { epoch: number; by?: string; destruct?: true }) => void>()
  readonly #endedListeners = new Set<() => void>()
  #destruct = false
  #endTimer?: ReturnType<typeof setTimeout>
  readonly #deviceSk: Uint8Array
  readonly #makeTransport: (relays: string[]) => RelayTransport
  readonly #profile?: NetworkProfile
  #leaving?: Promise<void>
  readonly #removedListeners = new Set<(notice: { epoch: number; by?: string }) => void>()
  #left = false
  #closeNodeAccess?: () => void
  /** Group storage grants, for a keeper given nodes for them. */
  #grants?: GroupGrantKeeper
  #grantsRosterUnsub?: () => void
  /** The room's group storage nodes as the authority last signed them, and that list's version. */
  #storage?: { nodes: string[]; version: number }
  /** The signed `storage` op this keeper last posted, and when. */
  #storageOp?: Extract<ControlMessage, { op: 'storage' }>
  #storagePostedAt = 0
  #storageTimer?: ReturnType<typeof setInterval>
  #storageWarned = -1
  readonly #storageLog?: (line: string) => void
  /** A room that changed to asking first: who its desk hands the key to,
   *  besides its admins. Set from the change on; see `KeeperState.known`. */
  #deskKnown?: Set<string>
  /** One switch at a time: a second `on`, or one mid-rekey, waits. */
  #switching: Promise<unknown> = Promise.resolve()
  readonly #askFirstListeners = new Set<(notice: AskFirstNotice) => void>()
  /** Not a keeper: what the keeper last signed about its door. */
  #announcedAskFirst?: AskFirstState
  #announcedLink?: { bearer: string; version: number; rotatedAt: number }

  private constructor(fields: {
    session: RoomSession
    link: RoomLink
    url: string
    base?: string
    relays: string[]
    room: string[]
    own: string[]
    pools: RelayTransport[]
    transport: RelayTransport
    now: () => number
    keeper?: KeeperState
    liveKeeper?: LiveKeeperJournal
    transitionTransport: RelayTransport
    admins?: string[]
    owner?: AgentOwnership
    onState?: (state: KeeperState) => void | Promise<void>
    forwarders?: ForwarderRef[]
    rekeyEverySeconds?: number
    destruct?: boolean
    deviceSk: Uint8Array
    makeTransport: (relays: string[]) => RelayTransport
    profile?: NetworkProfile
    storage?: { nodes: string[]; version: number }
    storageLog?: (line: string) => void
  }) {
    if (fields.storage) this.#storage = fields.storage
    this.#storageLog = fields.storageLog
    this.#destruct = fields.destruct === true
    this.#deviceSk = fields.deviceSk
    this.#makeTransport = fields.makeTransport
    this.#profile = fields.profile
    this.#rekeyEvery = fields.rekeyEverySeconds ?? 0
    this.#forwarders = fields.forwarders ?? []
    this.session = fields.session
    this.#link = fields.link
    this.#url = fields.url
    this.#base = fields.base
    this.#pool = fields.relays
    this.#fixedRoomRelays = fields.room
    this.#ownRelays = fields.own
    this.#pools = fields.pools
    this.#transport = fields.transport
    this.#now = fields.now
    this.#keeper = fields.keeper
    this.#liveKeeper = fields.liveKeeper
    this.#transitionTransport = fields.transitionTransport
    // A keeper restart must not silently empty the room's channel list and
    // take its conversations off every client's screen.
    for (const name of fields.keeper?.channels ?? []) this.#channels.add(name)
    this.admins = fields.admins ?? []
    this.owner = fields.owner
    this.#onState = fields.onState
  }

  /** Join the room behind `link`. */
  static async join(opts: JoinRoomOptions): Promise<RoomAgent> {
    requireTorAgentOptions(opts)
    const now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    const hosted = inspectNodeRoomLink(opts.link, now())
    if (hosted && opts.profile === 'tor') throw new Error('Tor-only rooms use onion relay invitations.')
    if (hosted?.state === 'open') return RoomAgent.#joinNode(opts, hosted.node, now)
    if (hosted?.state === 'ended') {
      const previous = inspectNodeRoomLink(opts.link, hosted.endsAt - 1)
      const destruct = previous?.state === 'open' && previous.node.existing?.destruct !== false
      throw Object.assign(new Error(CONFERENCE_ENDED_MESSAGE), destruct ? { destruct: true as const } : {})
    }
    if (hosted?.state === 'early') throw new Error('This meeting link was signed ahead of this device’s clock.')
    const link = parseRoomLink(opts.link, { profile: opts.profile })
    if (link.pairingCode) {
      throw new Error('this is a pairing link for somebody’s second device, not an invitation to the room')
    }
    const own = opts.relays ?? []
    let room = acceptedRoomRelays(link.relays, opts.profile)
    const makeTransport = opts.transport ?? ((r: string[]) => new NostrRelayPool(r))

    let secret: Uint8Array
    let authority: { inviterSk: Uint8Array; delegation: InvitationDelegation[] } | undefined
    let expectedEpoch: number | undefined
    let endsAt: number | undefined
    let destruct = false
    let storage: { nodes: string[]; version: number } | undefined
    // Settled before asking, so the request can say who is asking: the host
    // that lets this agent in then knows it, and hands it the room's key even
    // after a removal (#207). A room-scoped identity is known only once the
    // room is, so that request goes unnamed and a member is asked instead.
    // A link to a room that asks first names the room, so even a room-scoped
    // identity is known before knocking: the request proves it, and the
    // keeper lets it straight back in after the first time.
    const askFirstRoom = link.invitation?.ownerApprovedRoom
    const identity = opts.identityForRoom
      ? (askFirstRoom !== undefined ? opts.identityForRoom(askFirstRoom) : undefined)
      : (opts.identity ?? localIdentity(generateSecretKey()))
    let approved: OwnerApprovedRoomEpoch | undefined
    if (link.invitation && askFirstRoom !== undefined) {
      const transport = makeTransport(agentRelayPool(room, own, opts.profile))
      try {
        // A knock: somebody in the room lets this agent in, or nobody does.
        const admission = await requestOwnerApprovedRoomAdmission({
          transport,
          invitation: link.invitation,
          now,
          name: opts.name,
          timeoutMs: opts.knockTimeoutMs ?? KNOCK_WAIT_MS,
          ...(identity ? { participant: identity.pubkey, identity } : {}),
        })
        secret = admission.secret
        approved = admission.epoch
      } finally {
        transport.close()
      }
    } else if (link.invitation) {
      const transport = makeTransport(agentRelayPool(room, own, opts.profile))
      try {
        const admission = link.invitation.persistent
          ? await requestPersistentRoomAdmission({ transport, invitation: link.invitation })
          : await requestRoomAdmissionCapability({
            transport,
            invitation: link.invitation,
            now,
            ...(identity ? { participant: identity.pubkey, identity } : {}),
          })
        secret = admission.secret
        if ('endsAt' in admission && admission.endsAt !== undefined) {
          if (now() >= admission.endsAt) {
            // Said on the error, so a process that kept files for the room
            // knows it is to throw them away.
            throw Object.assign(new Error(CONFERENCE_ENDED_MESSAGE), 'destruct' in admission && admission.destruct ? { destruct: true as const } : {})
          }
          endsAt = admission.endsAt
        }
        if ('destruct' in admission && admission.destruct === true) destruct = true
        if ('delegate' in admission) authority = { inviterSk: admission.delegate.delegateSk, delegation: admission.delegate.chain }
        expectedEpoch = admission.epoch
        // The relays the room's inviter signed beat the link's unsigned hints.
        if ('relays' in admission && admission.relays?.length) {
          const admitted = acceptedRoomRelays(admission.relays, opts.profile)
          if (opts.profile !== 'tor' || admitted.length > 0) room = admitted
        }
        // The group storage nodes the room's authority last signed, with the copy's time as their version.
        if ('storage' in admission && admission.storage && admission.storageAt !== undefined) storage = { nodes: [...admission.storage], version: admission.storageAt }
      } finally {
        transport.close()
      }
    } else {
      secret = link.secret as Uint8Array
    }

    return RoomAgent.#start({
      ...opts,
      identity: askFirstRoom !== undefined ? identity : (opts.identityForRoom?.(deriveRoom(secret).roomId) ?? identity),
      deviceSk: opts.deviceKeyForRoom?.(deriveRoom(secret).roomId) ?? opts.deviceSk,
      link,
      url: opts.link,
      room,
      own,
      secret,
      makeTransport,
      now,
      authority: opts.hostInvitation === false ? undefined : authority,
      expectedEpoch: approved?.epoch ?? expectedEpoch,
      endsAt,
      destruct,
      storage,
      // In at the epoch the grant handed over, reading the room's last month
      // from it. Nobody else is asked for a key: members' desks stay shut,
      // and a device that falls behind asks the keeper alone when the grant
      // says it answers (`desk`), as anybody holding the room's root key
      // may never have been let in.
      ...(approved ? {
        epoch: { epoch: approved.epoch, secret: approved.secret },
        // And epoch 0 up to when the room left it: nothing in a room made
        // asking, the room's earlier talk in one that changed to asking.
        pastEpochs: [...(approved.passed ?? []), { epoch: 0, secret: secret.slice(), leftAt: approved.rotatedAt }],
        memberEpochDesk: false,
        epochCatchUp: approved.desk === 'authority' ? 'authority' as const : false,
      } : {}),
    })
  }

  static async #joinNode(opts: JoinRoomOptions, node: NodeRoomRecord, now: () => number): Promise<RoomAgent> {
    if (opts.factory || isQuietPolicy(node.existing?.policy)) throw Error('Hosted bots currently support chat in standard hosted meetings.')
    const identity = opts.identityForRoom?.(node.room) ?? opts.identity ?? localIdentity(generateSecretKey())
    const heldKey = opts.deviceKeyForRoom?.(node.room) ?? opts.deviceSk
    const deviceSk = heldKey ? Uint8Array.from(heldKey) : generateSecretKey()
    const stop = new AbortController()
    const signal = opts.nodeOptions?.signal ? AbortSignal.any([opts.nodeOptions.signal, stop.signal]) : stop.signal
    let admitted: Awaited<ReturnType<typeof admitAgentOnNode>> | undefined
    try {
      admitted = await admitAgentOnNode(node, identity, deviceSk, opts.name, { ...opts.nodeOptions, now, signal })
      const { access, transport } = admitted
      const agent = await RoomAgent.#start({ ...opts, identity, deviceSk, node, now,
        link: { relays: [node.relay], iceUrls: [], policy: node.existing?.policy }, url: opts.link,
        room: [node.relay], own: [], makeTransport: () => transport, secret: admitted.secret, endsAt: node.endsAt,
        expectedEpoch: admitted.epochHint, requireFreshEpoch: !node.existing, admissionSignal: signal,
        destruct: node.existing?.destruct !== false })
      let checking = false
      const depart = (reason: 'removed' | 'closed' | 'ended') => {
        if (agent.#left) return
        try {
          if (reason === 'removed') agent.#emit(agent.#removedListeners, { epoch: agent.session.epoch })
          else if (reason === 'ended' && agent.destruct) agent.#emit(agent.#endedListeners, undefined)
          else agent.#emit(agent.#closedListeners, { epoch: agent.session.epoch, ...(agent.destruct ? { destruct: true as const } : {}) })
        } finally { void agent.leave().catch(() => {}) }
      }
      async function check(): Promise<void> {
        if (checking || agent.#left) return
        checking = true
        try {
          const status = await access.refresh()
          if (status.state !== 'active') depart(status.state === 'ended' || status.state === 'closed' ? status.state : 'removed')
        } catch (error) {
          if (signal.aborted || !access.allowed() || error instanceof KithmootNodeError && error.reason !== 'unavailable') depart('removed')
        } finally { checking = false }
      }
      const timer = setInterval(() => void check(), 5000)
      const cancel = () => depart('removed')
      signal.addEventListener('abort', cancel, { once: true })
      agent.#closeNodeAccess = () => {
        clearInterval(timer); signal.removeEventListener('abort', cancel)
        stop.abort(); access.close(); deviceSk.fill(0)
      }
      if (signal.aborted) { await agent.leave(); throw Error('The hosted bot stopped before joining.') }
      return agent
    } catch (error) {
      stop.abort()
      admitted?.transport.close(); admitted?.access.close(); admitted?.secret.fill(0); deviceSk.fill(0)
      throw error
    }
  }

  /** Fresh persistent admission on an explicitly selected route, then a pinned-root epoch gate. */
  static async joinLive(opts: JoinLiveRoomOptions): Promise<RoomAgent> {
    if (opts.profile === 'tor') throw new Error('Tor-only rooms use a temporary room identity.')
    const link = parseRoomLink(opts.link)
    if (!opts.transport || !opts.deviceSk || !link.invitation?.persistent || link.pairingCode) throw new Error('live admission needs a persistent invitation, device and explicit route')
    const context = decodeLivePersistentDescriptor(opts.descriptor, link.invitation)
    if (!context) throw new Error('live admission descriptor does not match this invitation')
    if (opts.signal?.aborted || opts.retired?.()) throw new Error('live admission cancelled or retired')
    const now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    const controller = new AbortController()
    const cancel = () => controller.abort()
    opts.signal?.addEventListener('abort', cancel, { once: true })
    let initial: RelayTransport | undefined, stopRetirement = () => {}
    let notice: { ended: boolean; destruct?: true } | undefined
    let retirementChecks = 0
    let agent: RoomAgent | undefined
    try {
      initial = opts.transport(invitationRelaysFrom(link.relays))
      stopRetirement = initial.subscribe([{ kinds: [1461], authors: [context.invitation.inviter], '#d': [deriveInvitationId(context.invitation)] }], event => {
        if (++retirementChecks > 64) { controller.abort(); return }
        try {
          if (typeof event.content !== 'string' || event.content.length > 512 || JSON.stringify(event).length > 4096) return
          const retired = decodeInvitationRetirementNotice(event, context.invitation)
          if (retired) { notice = retired; controller.abort() }
        } catch { /* An invalid tombstone grants no authority. */ }
      })
      const proof = await requestLivePersistentAdmission({ ...context, transport: initial, ownerDevice: getPublicKey(opts.deviceSk),
        now, signal: controller.signal, retired: opts.retired })
      if (notice || opts.retired?.() || opts.signal?.aborted || controller.signal.aborted) throw new Error('live admission cancelled or retired')
      const remaining = (proof.expiresAt - now()) * 1000
      if (remaining <= 0) throw new Error('live admission expired before epoch confirmation')
      const room = invitationRelaysFrom(proof.admission.relays ?? [])
      agent = await RoomAgent.#start({ ...opts, link, url: opts.link, room, own: [], secret: proof.admission.secret,
        identity: opts.identityForRoom?.(context.roomId) ?? opts.identity,
        makeTransport: opts.transport, now, expectedEpoch: proof.epochHint,
        endsAt: proof.admission.endsAt, destruct: proof.admission.destruct,
        ...(proof.admission.storage && proof.admission.storageAt !== undefined ? { storage: { nodes: [...proof.admission.storage], version: proof.admission.storageAt } } : {}),
        requireFreshEpoch: true, admissionSignal: controller.signal,
        epochRequestTimeoutMs: Math.min(opts.epochRequestTimeoutMs ?? 20_000, remaining) })
      if (notice || opts.retired?.() || opts.signal?.aborted || controller.signal.aborted) throw new Error('live admission cancelled or retired')
      return agent
    } catch (error) {
      await agent?.leave()
      throw notice ? retirementError(notice) : error
    } finally {
      opts.signal?.removeEventListener('abort', cancel)
      const cleanupErrors: unknown[] = []
      try { stopRetirement() } catch (error) { cleanupErrors.push(error) }
      try { initial?.close() } catch (error) { cleanupErrors.push(error) }
      if (cleanupErrors.length) {
        // A failed join must not leave an unreachable, publishing room behind.
        try { await agent?.leave() } catch (error) { cleanupErrors.push(error) }
        throw new AggregateError(cleanupErrors, 'live admission route cleanup failed')
      }
    }
  }

  /** Make a room, and keep it. */
  static async create(opts: CreateRoomOptions): Promise<RoomAgent> {
    const journal = opts.liveKeeper
    if (journal && liveKeeperOwners.has(journal)) throw new Error('live keeper already belongs to a room agent')
    if (journal) liveKeeperOwners.add(journal)
    try { return await RoomAgent.#create(opts) }
    catch (error) {
      await journal?.close()
      if (journal) liveKeeperOwners.delete(journal)
      throw error
    }
  }

  static async #create(opts: CreateRoomOptions): Promise<RoomAgent> {
    requireTorAgentOptions(opts)
    const tor = opts.profile === 'tor'
    if (tor && (opts.state || opts.onState || opts.liveKeeper || opts.groupGrants || opts.groupWithdraw || opts.forwarders?.length)) {
      throw new Error('Tor-only rooms require a temporary keeper with onion relays.')
    }
    const journal = opts.liveKeeper
    // A room that asks first goes on asking, flag or no flag. One that lets in
    // anybody with its link cannot start asking by a restart: every holder of
    // that link already holds its key. Refused before anything is read,
    // written or dialled.
    if (opts.askFirst && opts.state && !opts.state.askFirst) throw new Error('This room lets in anyone with its link. Recreate it, or wait for the switch (P7).')
    const askFirst = opts.askFirst === true || opts.state?.askFirst === true
    if (askFirst) {
      if (journal) throw new Error('A room that asks first cannot be kept by a live keeper yet.')
      if (tor) throw new Error('A Tor-only room cannot ask first yet.')
      if (!opts.admins?.length) throw new Error('An ask-first room needs at least one --admin to let people in.')
      if (opts.endsAt !== undefined || opts.state?.endsAt !== undefined) throw new Error('A room that asks first cannot be a conference room yet.')
      if (opts.state?.persistent) throw new Error('keeper state: a room that asks first has no persistent invitation')
    }
    let groupLedger: PreparedLedger | undefined
    let groupGrants = opts.groupGrants
    // What the room lists as its group storage nodes (phase S5). Undefined says nothing about them.
    let storage: string[] | undefined
    const withdrawing = opts.groupWithdraw === true || groupGrants?.withdrawn === true
    if (journal && (opts.groupGrants || opts.groupWithdraw)) throw new Error('group grants cannot be combined with a live keeper')
    if (opts.groupWithdraw && groupGrants && !groupGrants.withdrawn) throw new Error('group storage cannot be withdrawn while group nodes are given')
    if (groupGrants) {
      // Refused before a relay is dialled: a live keeper's journal is strictly validated and exclusive, and takes no grant ledger.
      const validated = GroupGrantKeeper.validate(groupGrants)
      if (!groupGrants.withdrawn) storage = validated.nodes.map((n) => n.base)
      // A withdrawn room with no ledger has nothing to revoke: the grant keeper does not run.
      if (groupGrants.withdrawn && await groupGrants.store.load() === undefined) groupGrants = undefined
    }
    if (storage === undefined) {
      if (withdrawing) storage = []
      else if (opts.state?.storage?.length) {
        // No silent withdrawal: a restart that forgot its flags must not take the room's files away.
        throw new Error(roomListsNodesMessage(opts.state.storage.map((n) => storageNodeServer(n) ?? n)))
      } else if (opts.state?.storage) storage = []
    }
    if (groupGrants) {
      // The ledger is read now, before a relay is dialled or the room joined: an unreadable one stops the start here.
      // A room reopened from a state with no ledger beside it has lost it, and signs a reset first.
      groupLedger = await GroupGrantKeeper.prepare(groupGrants, {
        roomExisted: opts.state !== undefined,
        now: opts.now ?? (() => Math.floor(Date.now() / 1000)),
      })
      // A withdrawn room whose unreadable ledger was moved aside (`--group-reset`) has nothing left to revoke by: it starts with no grant keeper.
      if (groupGrants.withdrawn && groupLedger.resetting) { groupGrants = undefined; groupLedger = undefined }
    }
    if (opts.liveAdmission && !journal) throw new Error('live admission requires a live keeper journal')
    if (journal) {
      if (!opts.transport || opts.state !== undefined || opts.onState !== undefined || opts.relays !== undefined ||
          opts.endsAt !== undefined || opts.destruct !== undefined || isQuietPolicy(opts.policy)) {
        throw new Error('live keeper requires an explicit transport and its own state, relay and lifetime policy')
      }
      if (journal.status === 'pending') {
        const recovery = opts.transport(journal.relayPolicy())
        try {
          if (!await journal.offerPending(event => recovery.publish(event))) throw new Error('live keeper recovery is pending')
        } finally { recovery.close() }
      }
      if (journal.status !== 'active' && journal.status !== 'retired') throw new Error('live keeper is not available for a room')
    }
    const relays = tor ? assertTorRoomTransport(opts.relays ?? [], opts.iceUrls ?? []) :
      journal ? journal.relayPolicy() : opts.relays ?? DEFAULT_RELAYS
    // What the room is made on is fixed, and signed into its invitation.
    const room = tor ? [] : invitationRelaysFrom(relays)
    const makeTransport = opts.transport ?? ((r: string[]) => new NostrRelayPool(r))
    const now = opts.now ?? (() => Math.floor(Date.now() / 1000))

    let state = journal ? journal.snapshot() : opts.state
    if (state?.closed) throw new Error('this room was closed; delete its state to make a new one')
    if (!state && askFirst) {
      // Made straight into epoch 1, under a secret that is not the root's:
      // nothing is ever said under epoch 0, and the root secret travels only
      // in grants to the people let in. No rekey is published into it, as a
      // browser's rotation publishes none.
      const host = createRoomInvitation(false)
      const secret = generateRoomSecret()
      let epochSecret = generateEpochSecret()
      while (sameBytes(epochSecret, secret)) epochSecret = generateEpochSecret()
      const at = now()
      state = { secret, inviterSk: host.inviterSk, bearer: host.invitation.bearer, askFirst: true, rotatedAt: at, epoch: 1, epochSecret, epochAt: at }
    }
    if (!state) {
      const host = createRoomInvitation(true)
      state = { secret: generateRoomSecret(), inviterSk: host.inviterSk, bearer: host.invitation.bearer, persistent: true }
      if (opts.endsAt !== undefined) state.endsAt = requireRoomEnds(opts.endsAt, now())
    }
    if (opts.destruct && !state.destruct) state = { ...state, destruct: true }
    const newRoom = opts.state === undefined && journal === undefined
    if (storage !== undefined) {
      state = { ...state, storage }
      // A room with no invitation (v2) versions its list in state: the same list keeps its version, a changed one is later than the last, whatever this clock says.
      if (!state.persistent) {
        const before = opts.state
        const same = before?.storage !== undefined && before.storage.length === storage.length && before.storage.every((n, i) => n === storage[i])
        state = { ...state, storageAt: same && before?.storageAt !== undefined ? before.storageAt : Math.max(now(), (before?.storageAt ?? 0) + 1) }
      }
    }
    if (state.endsAt !== undefined && now() >= state.endsAt) {
      throw Object.assign(new Error(CONFERENCE_ENDED_MESSAGE), state.destruct ? { destruct: true as const } : {})
    }
    const epochNumber = state.epoch ?? 0
    state = {
      ...state,
      epoch: epochNumber,
      removed: [...new Set((state.removed ?? []).map(normaliseHex))].sort(),
      ...(state.members ? { members: [...new Set(state.members.map(normaliseHex))].sort() } : {}),
    }
    const plainInvitation = roomInvitation(state.bearer, getPublicKey(state.inviterSk), state.persistent === true)
    // An ask-first room's link (version 8) names the room and admits nobody
    // by itself: the same bearer rebuilds the same link on every restart.
    const invitation: RoomInvitation = state.askFirst
      ? { ...plainInvitation, ownerApprovedRoom: deriveRoom(state.secret).roomId }
      : plainInvitation
    const link: RoomLink = { invitation, relays, iceUrls: opts.iceUrls ?? [] }
    if (opts.policy) link.policy = opts.policy
    if (opts.roomName !== undefined) link.name = opts.roomName
    const url = encodeRoomLink(opts.base, link, { profile: opts.profile })
    if (epochNumber > 0 && !state.epochSecret) throw new Error('keeper state names an epoch above 0 without its secret')
    if (state.askFirst && (epochNumber < 1 || !Number.isSafeInteger(state.rotatedAt) || state.rotatedAt! <= 0)) {
      throw new Error('keeper state: a room that asks first is at epoch 1 or later, and knows when it left its root key')
    }
    // Refused here, before a relay is dialled: a keeper in a room with a
    // descriptor it cannot publish is a forwarder nobody will ever reach.
    const forwarders = (opts.forwarders ?? []).map(parseForwarderRef)
    const epoch: RoomEpoch | undefined =
      epochNumber > 0 && state.epochSecret ? { epoch: epochNumber, secret: state.epochSecret } : undefined

    return RoomAgent.#start({
      ...opts,
      link,
      url,
      room,
      own: relays,
      deviceSk: opts.deviceKeyForRoom?.(deriveRoom(state.secret).roomId) ?? opts.deviceSk,
      secret: state.secret,
      makeTransport,
      now,
      authority: { inviterSk: state.inviterSk, delegation: [] },
      keeper: state,
      epoch,
      removed: state.removed,
      admins: canonicalAdmins(opts.admins ?? []),
      forwarders,
      rekeyEverySeconds: opts.rekeyEverySeconds,
      groupGrants,
      groupLedger,
      newRoom,
    })
  }

  static async #start(
    opts: CommonAgentOptions & {
      link: RoomLink
      url: string
      room: string[]
      own: string[]
      secret: Uint8Array
      makeTransport: (relays: string[]) => RelayTransport
      now: () => number
      authority?: { inviterSk: Uint8Array; delegation: InvitationDelegation[] }
      expectedEpoch?: number
      base?: string
      node?: NodeRoomRecord
      requireFreshEpoch?: boolean
      admissionSignal?: AbortSignal
      endsAt?: number
      destruct?: boolean
      keeper?: KeeperState
      liveKeeper?: LiveKeeperJournal
      liveAdmission?: LiveAdmissionBudget
      epoch?: RoomEpoch
      removed?: string[]
      admins?: string[]
      policy?: RoomPolicy
      onState?: (state: KeeperState) => void | Promise<void>
      forwarders?: ForwarderRef[]
      rekeyEverySeconds?: number
      groupGrants?: GroupGrantsConfig
      groupLedger?: PreparedLedger
      /** A keeper making a brand-new room (no earlier state). */
      newRoom?: boolean
      /** What a member read from the room's invitation: its storage nodes and that copy's time. */
      storage?: { nodes: string[]; version: number }
      /** The room's earlier epochs, as a grant handed them over. */
      pastEpochs?: readonly LeftEpoch[]
      memberEpochDesk?: boolean
      epochCatchUp?: boolean | 'authority'
    },
  ): Promise<RoomAgent> {
    const identity = opts.identity ?? localIdentity(generateSecretKey())
    const deviceSk = opts.deviceSk ?? generateSecretKey()
    const destruct = opts.destruct === true || opts.keeper?.destruct === true
    const pool = opts.node || opts.liveKeeper || opts.requireFreshEpoch ? [...opts.room] : agentRelayPool(opts.room, opts.own, opts.profile)
    const plain = opts.makeTransport(pool)
    // A quiet room's chat rides in drops; the session tells the wrapper
    // the epoch key. Everything else the agent does stays in the open.
    let agent: RoomAgent | undefined
    const ready = (): boolean => !opts.liveKeeper ||
      ((opts.liveKeeper.status === 'active' || opts.liveKeeper.status === 'retired') && (!agent || (!agent.#liveTransition && !agent.#left)))
    const guarded: RelayTransport = opts.liveKeeper ? {
      publish: async event => { if (!ready()) throw new Error('live keeper transition blocks publication'); await plain.publish(event) },
      subscribe: (filters, onEvent, onEose) => plain.subscribe(filters, onEvent, onEose),
      close: () => plain.close(),
      ...(plain.rekey ? { rekey: (key: Uint8Array) => plain.rekey!(key) } : {}),
    } : plain
    const transport: RelayTransport = isQuietPolicy(opts.link.policy)
      ? quietRoomTransport(guarded, { policy: opts.link.policy!, participant: identity.pubkey, slot: 0, now: opts.now, ...opts.quiet })
      : guarded
    let session: RoomSession
    try { session = new RoomSession({
      node: opts.node,
      transport,
      secret: opts.secret,
      identity,
      deviceSk,
      factory: opts.factory,
      policy: opts.link.policy,
      proof: opts.proof,
      name: opts.name,
      agent: opts.agent ?? true,
      requestReceipts: opts.requestReceipts,
      fileCapabilities: opts.fileCapabilities,
      zap: opts.zap,
      owner: opts.owner,
      now: opts.now,
      timing: opts.timing,
      announceJitterMs: opts.announceJitterMs,
      epoch: opts.epoch,
      // The room's last month, as the keeper kept it, so its desk goes on
      // handing it to newcomers after a restart; or as a grant handed it over.
      ...(opts.keeper?.past?.length ? { pastEpochs: opts.keeper.past } : opts.pastEpochs?.length ? { pastEpochs: opts.pastEpochs } : {}),
      // A room that asks first: no member's desk hands its key on, the
      // keeper's own included. Its authority desk answers instead.
      ...(opts.memberEpochDesk === false || opts.keeper?.askFirst ? { memberEpochDesk: false } : {}),
      ...(opts.epochCatchUp !== undefined ? { epochCatchUp: opts.epochCatchUp } : {}),
      endsAt: opts.endsAt ?? opts.keeper?.endsAt,
      authority: opts.node?.authority ?? (opts.link.invitation ? invitationAuthority(opts.link.invitation) : undefined),
      // A keeper is the authority: it holds the epoch and waits for nobody.
      expectedEpoch: opts.keeper ? (opts.epoch?.epoch ?? 0) : opts.expectedEpoch,
      epochSettleMs: opts.epochSettleMs,
      epochRequestTimeoutMs: opts.epochRequestTimeoutMs,
      requireFreshEpoch: opts.requireFreshEpoch,
      admissionSignal: opts.admissionSignal,
      ...(opts.liveKeeper ? { commitRekey: (event: Event, next: RoomEpoch, notice: RekeyNotice) => agent!.#commitLiveRekey(event, next, notice) } : {}),
      onEpoch: (notice) => {
        if (agent) agent.#onEpoch(notice)
      },
      onRemoved: (notice) => {
        if (agent) agent.#emit(agent.#removedListeners, notice)
      },
      onClosed: (notice) => {
        if (agent) {
          // A closing rekey that says so makes this a room that self-destructs.
          if (notice.destruct) agent.#destruct = true
          agent.#emit(agent.#closedListeners, notice)
        }
      },
    }) } catch (error) { transport.close(); throw error }
    agent = new RoomAgent({
      session,
      link: opts.link,
      url: opts.url,
      ...(opts.keeper && opts.base !== undefined ? { base: opts.base } : {}),
      relays: pool,
      room: opts.room,
      own: opts.own,
      pools: [plain],
      transport,
      now: opts.now,
      keeper: opts.keeper,
      liveKeeper: opts.liveKeeper,
      transitionTransport: plain,
      admins: opts.admins,
      owner: opts.owner,
      onState: opts.onState,
      forwarders: opts.forwarders,
      rekeyEverySeconds: opts.rekeyEverySeconds,
      destruct,
      deviceSk,
      makeTransport: opts.makeTransport,
      profile: opts.profile,
      ...(opts.storage ? { storage: opts.storage } : {}),
      ...(opts.groupGrants?.log ? { storageLog: opts.groupGrants.log } : {}),
    })
    // A keeper reopening a room remembers who it removed before the roster
    // can tell it anything. Marked on the session by way of the first
    // rekey notice it would otherwise have missed.
    if (opts.keeper && opts.removed?.length) agent.session.forgetParticipants(opts.removed)
    // And who it knew, so a member away since the restart is still one.
    if (opts.keeper?.members?.length) agent.session.rememberMembers(opts.keeper.members)
    // And the devices it had seen, so a scheduled rekey is still sealed to
    // the ones that have been away since.
    if (opts.keeper?.devices?.length) agent.session.rememberCredentials(opts.keeper.devices)
    if (opts.keeper) agent.#keepMembers()

    try {
      if (!opts.liveKeeper && opts.keeper?.persistent && opts.link.invitation) {
        await agent.#publishInvitation(transport, opts.link.invitation, opts.keeper, opts.secret, opts.room, destruct, opts.newRoom === true)
      } else if (opts.keeper && !opts.liveKeeper && opts.keeper.storage !== undefined) {
        // A v2 room has no invitation to carry the list: the op alone, and it is persisted before it is signed.
        agent.#storage = { nodes: [...opts.keeper.storage], version: opts.keeper.storageAt ?? opts.now() }
        await agent.#persist()
      }
      await session.join(opts.tracks ?? [], opts.claims ?? {})
      // Written before the door opens, so no grant can go out for a room
      // whose state is not on disk.
      if (opts.keeper?.askFirst) await agent.#persist()
    } catch (err) {
      await agent.leave()
      throw err
    }

    const askFirst = opts.keeper?.askFirst === true
    if (opts.keeper?.known) agent.#deskKnown = new Set(opts.keeper.known.map(normaliseHex))
    if (opts.authority && opts.link.invitation) {
      const hostTransport = opts.liveKeeper ? transport : opts.makeTransport(agent.#pool)
      try {
        if (askFirst) agent.#host = agent.#hostAskFirst(hostTransport, opts.link.invitation, opts.keeper!, opts.secret)
        else if (!opts.liveKeeper) agent.#host = hostRoomInvitation({
          transport: hostTransport,
          invitation: opts.link.invitation,
          inviterSk: opts.authority.inviterSk,
          delegation: opts.authority.delegation,
          roomSecret: opts.secret,
          now: opts.now,
          epoch: () => session.epoch,
          // Whoever this keeper's link admits is somebody the room knows,
          // so its epoch desk answers them after a removal too (#207).
          admit: (request) => {
            if (request.participant) session.letIn(request.participant)
            return true
          },
          onRetired: () => {
            if (agent) agent.#stopHosting()
          },
        })
        if (opts.liveAdmission && opts.liveKeeper?.status === 'active') {
          agent.#host = opts.liveAdmission.host(opts.liveKeeper, hostTransport, () => { void agent!.leave().catch(() => {}) })
        }
        agent.#hostTransport = hostTransport
        agent.#pools.push(hostTransport)
        if (opts.keeper) {
          // The link the room had before it asked first, retired again: a
          // relay that lost the tombstone tells its holders once more.
          if (opts.keeper.retirement) hostTransport.publish(opts.keeper.retirement).catch(() => {})
          agent.#epochDesk = hostRoomEpoch({
            transport: hostTransport,
            // Answer at once and refuse every time, as before fold-kit 0.12.0
            // made the desk wait and ration refusals: calls broke on the day
            // that shipped, and this rules it out while that is checked.
            replyDelayMs: [0, 0],
            refuseAgainAfter: 0,
            maxRefusalsPerMinute: Number.MAX_SAFE_INTEGER,
            roomId: session.roomId,
            authoritySk: opts.keeper.inviterSk,
            roomKey: deriveRoom(opts.secret).roomKey,
            current: () => session.currentEpoch(),
            removed: () => session.removed,
            // Asked on every request, so a room can change to asking first
            // under a running desk: `#deskKnows` answers yes to everybody
            // until somebody is removed, as the desk itself did before
            // `requireKnown`, except in a room that changed, whose old key
            // went to everybody who ever held its link.
            requireKnown: true,
            known: (participant) => agent!.#deskKnows(participant),
            members: () => session.memberList(),
            // The room's last month, so a newcomer, or a device back after
            // several rekeys, reads it as a member who stayed does.
            past: () => session.pastSecrets(),
            // Sealed by the newest credential the roster has shown for the
            // device, so a copied device heals (see seal.ts).
            credentialFor: (device) => session.credentialFor(device),
            pqSealFor: (device) => session.pqSealFor(device),
            // A room that asks first sends no card from here: somebody it
            // still does not know is a removed person under a new key, a
            // stranger holding a changed room's old link, or a member it lost
            // track of, whose app knocks again on the link. Decided on each
            // call, since a room can change while its keeper runs.
            onUnknown: (request: { participant: string }) => {
              if (agent && !agent.#keeper?.askFirst) agent.#askAdminsToLetIn(request.participant).catch(() => {})
            },
            closed: () => session.closed,
            policy: opts.link.policy,
            legacyParticipants: new Set(agent.admins),
            now: opts.now,
            expiresAt: opts.keeper.endsAt,
          })
        }
      } catch (error) {
        if (opts.liveKeeper) { await agent.leave(); throw error }
        // A keeper that asks first and cannot open its door would run with
        // nobody to let in and no desk: it stops instead.
        if (askFirst) { hostTransport.close(); await agent.leave(); throw error }
        // An expired or malformed delegation removes only this agent's
        // ability to answer newcomers. It is still a member of the room it
        // was admitted to, exactly as the app treats the same case.
        hostTransport.close()
      }
    }
    if (opts.liveKeeper) await agent.#persist()
    if (opts.keeper && opts.groupGrants) {
      try { await agent.#startGrants(opts.groupGrants, opts.keeper.inviterSk, opts.groupLedger) }
      catch (error) { await agent.leave(); throw error }
    }
    agent.#openControl()
    if (opts.keeper && !opts.liveKeeper && agent.#storage) agent.#keepStorageAnnounced()
    if (opts.keeper && agent.#forwarders.length) agent.#keepDescribing()
    if (opts.keeper) agent.#keepRekeying()
    // A room that changed to asking first, stopped before the rekey that
    // ends the change: made now.
    if (opts.keeper?.changedAtEpoch !== undefined) void agent.#moveOnFromChange().catch(() => {})
    agent.#keepEnd(opts.endsAt ?? opts.keeper?.endsAt)
    return agent
  }

  // -------------------------------------------------------------------------
  // The room's group storage nodes (phase S5)
  // -------------------------------------------------------------------------

  /**
   * The group storage nodes the room lists, as its authority last signed them
   * (a keeper's own list included): canonical base URLs in order of
   * preference. `[]` means the room withdrew every node; undefined, that it
   * says nothing about any. Learnt from the invitation at join, then from the
   * newest verified `storage` op.
   */
  get storageNodes(): readonly string[] | undefined {
    return this.#storage ? [...this.#storage.nodes] : undefined
  }

  /**
   * Publish the keeper's invitation. It is republished exactly as signed when
   * nothing in its body has changed since (A8: fold-kit's strict reader holds
   * at most 64 copies, and a fresh one on every start would fill it, while the
   * republish also restores the copy on a relay that dropped it). A changed
   * body is signed anew, and the state that records it is written before
   * anything is published. A brand-new room with storage first publishes the
   * same invitation without `storage`, a second earlier, so a reader that
   * does not know the key still has a copy it can admit from.
   */
  async #publishInvitation(transport: RelayTransport, invitation: RoomInvitation, keeper: KeeperState, secret: Uint8Array, room: string[], destruct: boolean, newRoom: boolean): Promise<void> {
    const storage = keeper.storage
    const relays = room.length ? room : undefined
    const body = { invitation, roomSecret: secret, inviterSk: keeper.inviterSk, endsAt: keeper.endsAt, relays, ...(destruct ? { destruct: true as const } : {}) }
    const kept = keeper.invitation && sameInvitationBody(keeper.invitation, invitation, { secret, endsAt: keeper.endsAt, destruct, relays, storage })
    if (kept) {
      // Unchanged: the very same event, and, if the plain copy of a new room never went out, that first.
      if (keeper.compat) await transport.publish(keeper.compat)
      await transport.publish(keeper.invitation!)
      if (storage !== undefined) this.#storage = { nodes: [...storage], version: keeper.invitation!.created_at }
      if (keeper.compat) await this.#clearCompat()
      return
    }
    // A changed body is later than the copy it replaces, whatever this clock says: members take the newest `created_at`, so a
    // keeper whose clock is behind (a moved host, a step, two restarts in one second) must not sign a list they would never take.
    const now = Math.max(this.#now(), (keeper.invitation?.created_at ?? 0) + 1)
    let compat: Event | undefined
    if ((newRoom || keeper.compat) && storage?.length) compat = encodePersistentInvitation({ ...body, now: now - 1 })
    const signed = encodePersistentInvitation({ ...body, now, ...(storage !== undefined ? { storage } : {}) })
    // Recorded before it is published: a crash between the two must not leave a room listing nodes its keeper's state does not know.
    const { compat: _old, ...rest } = keeper
    this.#keeper = { ...rest, invitation: signed, ...(compat ? { compat } : {}) }
    if (storage !== undefined) this.#storage = { nodes: [...storage], version: signed.created_at }
    // A brand-new room without storage is saved by whoever made it (the CLI writes the state right after create), so no extra write is added to what such a keeper does today.
    if (storage !== undefined || !newRoom) await this.#persist()
    if (compat) await transport.publish(compat)
    await transport.publish(signed)
    if (compat) await this.#clearCompat()
  }

  /** The plain copy has gone out: forget it, so no later start publishes it again. */
  async #clearCompat(): Promise<void> {
    const { compat: _gone, ...rest } = this.#keeper!
    this.#keeper = rest
    await this.#persist()
  }

  /** The keeper posts its signed list once the control channel is open, and again after 20 days, so a newcomer reading the channel's history window still finds it. */
  #keepStorageAnnounced(): void {
    const keeper = this.#keeper
    const state = this.#storage
    if (!keeper || !state) return
    this.#storageOp = this.#signStorage(state, keeper)
    this.#postStorage()
    const timer = setInterval(() => {
      if (this.#now() - this.#storagePostedAt >= STORAGE_REPOST_SECONDS) this.#postStorage()
    }, STORAGE_CHECK_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.#storageTimer = timer
  }

  #signStorage(state: { nodes: string[]; version: number }, keeper: KeeperState): Extract<ControlMessage, { op: 'storage' }> {
    return {
      op: 'storage', nodes: [...state.nodes], version: state.version,
      sig: signRoomStorage({ roomId: this.roomId, version: state.version, nodes: state.nodes, authoritySk: keeper.inviterSk }),
    }
  }

  /**
   * Post the signed `storage` op on the control channel, under the room's
   * current key: at start, every 20 days, after every epoch change (a member
   * who joins after a rekey reads only the new epoch's channel) and on a
   * `catalogue?`, which every app sends as it opens the room, at most once a
   * minute. A joiner whose grant carries no list (a link with no stored
   * invitation) learns it here.
   */
  #postStorage(): void {
    const op = this.#storageOp
    if (!op || this.#left || this.session.closed) return
    this.#storagePostedAt = this.#now()
    this.session.channel(CONTROL_CHANNEL).send(encodeControl(op)).catch(() => {
      // A relay that refused it gets it again at the next check.
      this.#storagePostedAt = 0
    })
  }

  /**
   * The authority's newest `storage` op: the room's node list. Signed, so as
   * true replayed as live. A member takes the highest version (a tie keeps
   * what it holds). A keeper never changes its own list for it: it only says,
   * once, that another keeper copy signed a different one.
   */
  #adoptRoomStorage(control: Extract<ControlMessage, { op: 'storage' }>): void {
    const authority = this.link.invitation ? invitationAuthority(this.link.invitation) : undefined
    if (!authority) return
    if (!verifyRoomStorage({ roomId: this.roomId, version: control.version, nodes: control.nodes, sig: control.sig, authority })) return
    if (this.#keeper) {
      const own = this.#storage
      const same = own && own.nodes.length === control.nodes.length && own.nodes.every((n, i) => n === control.nodes[i])
      if (!same && control.version !== this.#storageWarned && control.version >= (own?.version ?? 0)) {
        this.#storageWarned = control.version
        this.#storageLog?.(`group storage: another keeper copy signed a different storage list (version ${control.version})`)
      }
      return
    }
    if (this.#storage && control.version <= this.#storage.version) return
    this.#storage = { nodes: [...control.nodes], version: control.version }
  }

  // -------------------------------------------------------------------------
  // The keeper's cadence: scheduled rekeys (phase 2a)
  // -------------------------------------------------------------------------

  /** Check once shortly after joining, then every hour. Only a keeper with
   *  a cadence, in a room that is open. */
  #keepRekeying(): void {
    if (!this.#keeper || !(this.#rekeyEvery > 0) || this.session.closed || this.#left) return
    // Open every named channel's log now, so its month of history is in by
    // the first check: speech there counts as much as in the main chat.
    for (const name of this.#channels) this.session.channel(name)
    const check = (): void => {
      this.rekeyIfDue()
        // Hourly, the devices seen since are written down too, so a restart
        // still knows the ones that have since gone away.
        .then((notice) => (notice ? undefined : this.#persist()))
        .catch(() => {})
    }
    const first = setTimeout(() => {
      this.#rekeyFirstTimer = undefined
      check()
    }, REKEY_FIRST_CHECK_MS)
    ;(first as unknown as { unref?: () => void }).unref?.()
    this.#rekeyFirstTimer = first
    const timer = setInterval(check, REKEY_CHECK_INTERVAL_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.#rekeyTimer = timer
  }

  /**
   * Turn the room's key over if a scheduled rekey is due: the room has been
   * at its epoch for the cadence plus its jitter, and somebody other than
   * this keeper has said something, in the main chat or any named channel,
   * since the epoch began. Resolves with the rekey, or undefined when none
   * was due or this is no keeper with a cadence. What the hourly check
   * calls; callable directly.
   *
   * A room whose epoch began before this keeper knew when (epoch 0, or
   * state from before `epochAt`) starts the clock now, so its first
   * scheduled rekey is at least one period away. Nothing is signed while
   * the session is behind the room or waiting for an epoch, which could
   * only race a rekey already made.
   */
  async rekeyIfDue(): Promise<RekeyNotice | undefined> {
    const keeper = this.#keeper
    if (!keeper || this.#left || this.session.closed || !(this.#rekeyEvery > 0) || this.#rekeyChecking) return undefined
    this.#rekeyChecking = true
    try {
      const now = this.#now()
      const current = this.session.currentEpoch()
      const epochAt = this.session.rekeyedAt(current.epoch) ?? ((keeper.epoch ?? 0) === current.epoch ? keeper.epochAt : undefined)
      if (epochAt === undefined) {
        this.#keeper = { ...keeper, epoch: current.epoch, epochAt: now }
        await this.#persist()
        return undefined
      }
      const messages = [this.session.chat, ...[...this.#channels].map((name) => this.session.channel(name))].flatMap((log) => log.messages())
      if (!rekeyDue({ now, epochAt, periodSeconds: this.#rekeyEvery, epochId: deriveEpoch(current).id, keeper: this.participant, messages })) return undefined
      if (this.session.behind || this.session.awaitingEpoch) return undefined
      return await this.session.rekey({ authoritySk: keeper.inviterSk, scheduled: true })
    } finally {
      this.#rekeyChecking = false
    }
  }

  /** The keeper's cadence in seconds; zero when it has none. */
  get rekeyEverySeconds(): number {
    return this.#keeper ? this.#rekeyEvery : 0
  }

  // -------------------------------------------------------------------------
  // The keeper's descriptor: where the room may forward to
  // -------------------------------------------------------------------------

  /** Publish now, and again for every device that arrives. Coalesced, so
   *  twenty arrivals cost one descriptor rather than twenty. */
  #keepDescribing(): void {
    this.#describe().catch(() => {})
    for (const view of this.session.participants()) for (const d of view.devices) this.#described.add(d)
    this.#rosterUnsub = this.session.onChange((views) => {
      let arrived = false
      for (const view of views) {
        for (const device of view.devices) {
          if (this.#described.has(device)) continue
          this.#described.add(device)
          if (device !== this.device) arrived = true
        }
      }
      if (!arrived || this.#describeTimer !== undefined) return
      const timer = setTimeout(() => {
        this.#describeTimer = undefined
        this.#describe().catch(() => {})
      }, 200)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.#describeTimer = timer
    })
  }

  async #describe(): Promise<void> {
    if (this.#left || this.session.closed || !this.#forwarders.length) return
    await this.session.publishDescriptor({ forwarders: this.#forwarders })
  }

  /** The forwarders this keeper publishes for its room. */
  get forwarders(): readonly ForwarderRef[] {
    return this.#forwarders
  }

  #stopHosting(): void {
    this.#host?.close()
    this.#host = undefined
    this.#epochDesk?.close()
    this.#epochDesk = undefined
    this.#hostTransport?.close()
    this.#hostTransport = undefined
  }

  #emit<T>(listeners: Set<(notice: T) => void>, notice: T): void {
    for (const cb of [...listeners]) {
      try {
        cb(notice)
      } catch {
        // A listener's problem, not the room's.
      }
    }
  }

  #onEpoch(notice: RekeyNotice): void {
    if (this.#liveKeeper) {
      // A transition from elsewhere cannot override this exclusive journal.
      const saved = this.#liveKeeper.snapshot()
      if (saved.epoch !== notice.epoch) { void this.#failLive(); return }
      this.#keeper = saved
      if (saved.closed) { this.#host?.close(); this.#host = undefined }
      this.#liveTransition = false
    }
    this.#emit(this.#epochListeners, notice)
    if (this.#keeper) {
      // The list again under the new key, once the move is written down.
      this.#persist().catch(() => {}).then(() => this.#postStorage())
      this.#announceAdmins().catch(() => {})
      this.#announceDoor().catch(() => {})
      // The descriptor rode the old epoch's key; whoever moved needs it
      // again under the new one.
      this.#describe().catch(() => {})
    }
  }

  // -------------------------------------------------------------------------
  // The control channel: the keeper's desk, and every agent's ears for who
  // the admins are and for answers to what it asked
  // -------------------------------------------------------------------------

  /** What this keeper has signed for group storage nodes, as a copy; undefined for a keeper with none configured. Holds no secret. */
  get groupGrantLedger(): Readonly<GroupGrantLedger> | undefined {
    return this.#grants?.ledger
  }

  /** Look now for devices to grant, renew or revoke and send what has not been sent: what a roster change and the hourly timer do. */
  async sweepGroupGrants(): Promise<void> {
    await this.#grants?.sweep()
  }

  /** Group storage: open the ledger, watch the roster, mint for the devices already here. */
  async #startGrants(config: GroupGrantsConfig, authoritySk: Uint8Array, prepared?: PreparedLedger): Promise<void> {
    const grants = await GroupGrantKeeper.open(config, {
      roomId: this.roomId,
      authoritySk,
      keeperParticipant: this.participant,
      now: this.#now,
      // Heard in the current epoch only: see `RoomSession.devicesHeardThisEpoch`.
      devices: () => this.session.devicesHeardThisEpoch()
        .filter((d) => verifyDeviceCredential(d.credential, { roomId: this.roomId, now: this.#now(), acceptPerson: true }).ok)
        .map(({ device, participant }) => ({ device, participant })),
      removed: () => this.session.removed,
      send: (op) => this.session.channel(CONTROL_CHANNEL).send(encodeControl(op)),
      removeParticipant: (participant) => this.remove(participant),
    }, prepared)
    this.#grants = grants
    this.#grantsRosterUnsub = this.session.onChange(() => grants.noteRoster())
    await grants.start()
  }

  #openControl(): void {
    const log = this.session.channel(CONTROL_CHANNEL)
    const seen = new Set<string>()
    const openedAt = this.#now()
    this.#controlUnsub = log.onChange((messages) => {
      for (const m of messages) {
        if (seen.has(m.id)) continue
        seen.add(m.id)
        this.#handleControl(m, openedAt).catch(() => {})
      }
    })
    if (this.#keeper) {
      this.#announceAdmins().catch(() => {})
      this.#announceDoor().catch(() => {})
    }
    // Not a keeper: ask who the admins are, the way the app does on arrival.
    else log.send(encodeControl({ op: 'catalogue?' })).catch(() => {})
  }

  /**
   * The authority's newest `relays` op adds relays to the pool, as it does in
   * the app: additive, never taking one away, room relays still first, only
   * the pool cap ever leaving one of the agent's own out. Anything unsigned,
   * stale or not from the authority is ignored.
   */
  #adoptRoomRelays(control: Extract<ControlMessage, { op: 'relays' }>, m: ChatMessage): void {
    if (this.#liveKeeper) return // This profile's transport/relay policy belongs to its journal owner.
    const authority = this.link.invitation ? invitationAuthority(this.link.invitation) : undefined
    if (!authority) return
    if (control.version <= this.#relaysVersion) return
    if (!verifyRoomRelays({ roomId: this.roomId, version: control.version, relays: control.relays, sig: control.sig, authority })) return
    this.#relaysVersion = control.version
    this.#addedRoomRelays = acceptedRoomRelays(control.relays, this.#profile)
    const next = agentRelayPool([...new Set([...this.#fixedRoomRelays, ...this.#addedRoomRelays])], this.#ownRelays, this.#profile, this.#fixedRoomRelays)
    if (next.join(' ') === this.#pool.join(' ')) return
    this.#pool = next
    for (const transport of this.#pools) {
      try { transport.setRelays?.(next) } catch { /* A closed transport has no pool to move. */ }
    }
  }

  #emitPresence(request: PresenceRequest): void {
    for (const cb of this.#presenceListeners) {
      try {
        cb(request)
      } catch {
        // A driver that throws is not this class's problem to survive badly.
      }
    }
  }

  async #handleControl(m: ChatMessage, openedAt: number): Promise<void> {
    if (this.#left) return
    const control = decodeControl(m.text)
    if (!control) return
    // The admin list is worth reading from history: the keeper said it
    // once, and it is signed, so it is as true replayed as it was live.
    if (control.op === 'admins') {
      const authority = this.link.invitation ? invitationAuthority(this.link.invitation) : undefined
      if (!authority || control.host !== m.participant || m.sentAt < this.#announcedAdminsAt) return
      if (!verifyAdmins({ roomId: this.roomId, epoch: control.epoch, admins: control.admins, sig: control.sig, authority })) return
      this.#announcedAdmins.clear()
      for (const a of control.admins) this.#announcedAdmins.add(a)
      this.#announcedAdminsAt = m.sentAt
      return
    }
    // Same reasoning as the admin list: signed, so as true replayed as live.
    if (control.op === 'channels') {
      const authority = this.link.invitation ? invitationAuthority(this.link.invitation) : undefined
      if (!authority || control.host !== m.participant || m.sentAt < this.#announcedChannelsAt) return
      if (!verifyChannels({ roomId: this.roomId, epoch: control.epoch, channels: control.channels, sig: control.sig, authority })) return
      this.#announcedChannels.clear()
      for (const c of control.channels) this.#announcedChannels.add(c)
      this.#announcedChannelsAt = m.sentAt
      this.#emit(this.#channelListeners, new Set(this.#announcedChannels))
      return
    }
    // Meeting mode: signed by the authority, so believed whoever reposted
    // it, replayed or live; the newest version wins.
    if (control.op === 'meeting') {
      const authority = this.link.invitation ? invitationAuthority(this.link.invitation) : undefined
      if (!authority || (this.#meeting && this.#meeting.version >= control.version)) return
      const policy: MeetingPolicy = { on: control.on, speakers: control.speakers, version: control.version }
      if (!verifyMeetingPolicy({ roomId: this.roomId, policy, sig: control.sig, authority })) return
      this.#meeting = policy
      return
    }
    // The authority's relays op, signed, so as true replayed as live.
    if (control.op === 'relays') {
      this.#adoptRoomRelays(control, m)
      return
    }
    // The room's storage nodes, signed by the authority the same way.
    if (control.op === 'storage') {
      this.#adoptRoomStorage(control)
      return
    }
    // The keeper's door, signed the same way: a keeper is its source and
    // ignores copies.
    if (control.op === 'ask-first-state' || control.op === 'link') {
      if (!this.#keeper) this.#adoptDoor(control)
      return
    }
    // Replayed history: a request from before this agent opened its ears
    // was for one that is gone, and was acted on then or not at all. The
    // exception is a keeper's Remove, which waits a day for it: a request
    // already acted on finds the participant gone and does nothing.
    const waits = control.op === 'remove' && this.#keeper !== undefined && m.sentAt >= openedAt - REMOVE_REPLAY_SECONDS
    if (m.sentAt < openedAt - 10 && !waits) return
    if (m.participant === this.participant) return
    switch (control.op) {
      case 'approval':
        this.#onVerdict(m, control.id, control.verdict, control.note)
        return
      case 'catalogue?':
        if (this.#keeper) {
          await this.#announceAdmins()
          await this.#announceDoor()
          await this.#announceChannels()
          await this.#grants?.announceProblems()
          if (this.#now() - this.#storagePostedAt >= STORAGE_CATALOGUE_REPOST_SECONDS) this.#postStorage()
        }
        this.#emitPresence({ op: 'catalogue?', by: m.participant })
        return
      case 'invite':
      case 'dismiss':
        // Passed up with the asker's key and no judgement applied. This
        // class does not know whose agent it is running.
        this.#emitPresence({ op: control.op, host: control.host, agent: control.agent, by: m.participant })
        return
      case 'remove':
        if (!this.#keeper || !this.admins.includes(m.participant)) return
        await this.remove(control.participant, m.participant)
        return
      case 'close':
        if (!this.#keeper || !this.admins.includes(m.participant)) return
        await this.closeRoom(m.participant)
        return
      case 'ask-first':
        if (!this.#keeper || !this.admins.includes(m.participant)) return
        await this.setAskFirst(control.on, m.participant).catch(() => {})
        return
      case 'storage-grant?':
        // The asker is the message's credential-bound device, as for `hand`.
        if (this.#keeper) await this.#grants?.answer(m.device, m.participant)
        return
      case 'channel':
        if (!this.#keeper || !this.admins.includes(m.participant)) return
        // Refused, not thrown: an app from before the rule may still ask.
        if (control.open && roomStreamName(control.name)) return
        await this.setChannel(control.name, control.open)
        return
      default:
        return
    }
  }

  /** The room's meeting policy, as the authority last signed it, once heard. */
  get meeting(): MeetingPolicy | undefined {
    return this.#meeting
  }

  /**
   * Whether this agent may take in what `participant` says: always, unless
   * the room is in meeting mode and they are not a speaker. The same rule
   * every person's app applies, so an agent in the room - a transcriber
   * above all - hears no more than the people do. A track nobody owns
   * (`participant` undefined) is refused while the meeting is on.
   */
  mayHear(participant: string | undefined): boolean {
    if (!this.#meeting?.on) return true
    return participant !== undefined && meetingAllows(this.#meeting, participant, 'audio')
  }

  /** The admin list as the keeper announced it, once heard. */
  get announcedAdmins(): ReadonlySet<string> {
    return this.#announcedAdmins
  }

  /** Whether a participant's answer counts: on the announced admin list,
   *  or this agent's own verified principal. */
  #isApprover(participant: string): boolean {
    return this.#announcedAdmins.has(participant) || (this.#keeper !== undefined && this.admins.includes(participant)) || (this.owner !== undefined && this.owner.principal === participant && verifyAgentOwnership(this.owner, { agent: this.participant, now: this.#now() }).ok)
  }

  /**
   * Ask a person for a decision, in the room, where everybody can see the
   * question and the answer. Resolves with the first verdict from somebody
   * this agent listens to - an announced admin, or its own principal - or
   * with `expired` when the time runs out. Never rejects for a bad answer:
   * one from anybody else is ignored and reported through
   * `onApprovalIgnored`, so a driver can see who tried.
   */
  async requestApproval(opts: ApprovalRequestOptions): Promise<ApprovalOutcome> {
    return this.#ask(opts)
  }

  /** `requestApproval`, and a keeper's knock card: that one carries who is
   *  knocking, and its outcome is the keeper's own, told to no listener. */
  async #ask(opts: ApprovalRequestOptions, knock?: KnockDetails): Promise<ApprovalOutcome> {
    const id = opts.id ?? hex(randomBytes(8))
    const options = [...new Set(opts.options?.length ? opts.options : DEFAULT_APPROVAL_OPTIONS)]
    const ttl = opts.ttlSeconds ?? 600
    if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('ttlSeconds must be positive')
    if (this.#approvals.has(id)) throw new Error(`approval ${id} is already open`)
    const expiresAt = this.#now() + Math.ceil(ttl)
    const outcome = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.#approvals.delete(id)) return
        const expired: ApprovalOutcome = { id, verdict: 'expired', at: this.#now(), expired: true }
        resolve(expired)
        if (!knock) this.#emit(this.#approvalListeners, expired)
      }, ttl * 1000)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.#approvals.set(id, { options, expiresAt, resolve, timer, ...(knock ? { knock: knock.participant ? { participant: knock.participant } : {} } : {}) })
    })
    try {
      await this.session
        .channel(CONTROL_CHANNEL)
        .send(encodeControl({ op: 'approval-request', id, text: opts.text, options, expiresAt, ...(knock ? { knock } : {}) }))
    } catch (err) {
      const open = this.#approvals.get(id)
      if (open) {
        clearTimeout(open.timer)
        this.#approvals.delete(id)
      }
      throw err
    }
    return outcome
  }

  #onVerdict(m: ChatMessage, id: string, verdict: string, note?: string): void {
    const open = this.#approvals.get(id)
    const ignore = (reason: IgnoredApproval['reason']): void => this.#emit(this.#ignoredListeners, { id, by: m.participant, verdict, reason })
    if (!open) {
      this.#lateLetIn(id, m.participant, verdict)
      return ignore('unknown request')
    }
    if (!this.#isApprover(m.participant)) return ignore('not an approver')
    if (m.sentAt > open.expiresAt) {
      if (open.knock) this.#lateLetIn(id, m.participant, verdict, open.knock.participant)
      return ignore('expired')
    }
    if (!open.options.includes(verdict)) return ignore('not an option')
    clearTimeout(open.timer)
    this.#approvals.delete(id)
    const outcome: ApprovalOutcome = { id, verdict, by: m.participant, ...(note ? { note } : {}), at: m.sentAt, expired: false }
    open.resolve(outcome)
    if (!open.knock) this.#emit(this.#approvalListeners, outcome)
  }

  /** An admin's "let in" on a knock whose card had already expired: the
   *  grant can no longer go out, but the account it proved is let in, with
   *  no card, when it knocks again in the next few minutes. */
  #lateLetIn(id: string, by: string, verdict: string, participant?: string): void {
    if (verdict !== LET_IN || !this.#isApprover(by)) return
    const who = participant ?? this.#expiredKnocks.get(id)?.participant
    if (!who) return
    this.#expiredKnocks.delete(id)
    this.#lately.set(who, this.#now())
    bound(this.#lately, 256)
  }

  /** Every outcome of a request this agent made: a verdict, or expiry. */
  /**
   * Presence requests on the control channel: somebody clicking Invite or
   * Dismiss, or asking every host to say its catalogue again.
   *
   * **`by` is the asking participant.** It is carried because the rule about
   * who may bring an agent into a room cannot be enforced without it, and
   * because the sender is already on the message: not carrying it forward is
   * the omission, not adding it. Deciding what to do with `by` is the
   * driver's, not this class's; an agent run for one person and an agent run
   * for a room have different answers and neither belongs here.
   */
  onPresenceRequest(cb: (request: PresenceRequest) => void): () => void {
    this.#presenceListeners.add(cb)
    return () => this.#presenceListeners.delete(cb)
  }

  /**
   * Private invitations addressed to this agent, from the room's chat.
   *
   * A DM is a room of two (docs/messages.md), and the way in is an
   * `invite` on a message in a room both are already in, sealed to the
   * addressee. Replayed history counts: an invitation from before this
   * process started is still a conversation somebody wanted, and a
   * restarted agent that ignored it would have gone quiet on them. The
   * driver dedupes by `room`. Nothing here decides whether to accept.
   */
  onInvite(cb: (invitation: AgentInvitation) => void): () => void {
    const seen = new Set<string>()
    return this.chat.onChange((messages) => {
      for (const m of messages) {
        if (!m.invite || seen.has(m.id)) continue
        seen.add(m.id)
        if (m.invite.to !== this.participant || m.participant === this.participant) continue
        try {
          cb({ invite: m.invite, from: m.participant, room: m.invite.room, sentAt: m.sentAt, ...(m.name ? { name: m.name } : {}) })
        } catch {
          // A driver that throws is not this class's problem to survive badly.
        }
      }
    })
  }

  /** Say something on the control channel: a catalogue, or a refusal. */
  async sendControl(message: ControlMessage): Promise<void> {
    if (this.#left) return
    await this.session.channel(CONTROL_CHANNEL).send(encodeControl(message))
  }

  onApproval(cb: (outcome: ApprovalOutcome) => void): () => void {
    this.#approvalListeners.add(cb)
    return () => this.#approvalListeners.delete(cb)
  }

  /** A verdict this agent did not take, and why. */
  onApprovalIgnored(cb: (ignored: IgnoredApproval) => void): () => void {
    this.#ignoredListeners.add(cb)
    return () => this.#ignoredListeners.delete(cb)
  }

  /** Say who may act on this room, signed by the authority key. */
  /** The channels the keeper announced, once heard. Empty on a room whose
   *  keeper has never opened one. */
  get announcedChannels(): ReadonlySet<string> {
    return this.#announcedChannels
  }

  onChannels(cb: (channels: ReadonlySet<string>) => void): () => void {
    this.#channelListeners.add(cb)
    return () => this.#channelListeners.delete(cb)
  }

  /**
   * Open or close a named channel. Keeper only.
   *
   * Idempotent: opening one that is already open, or closing one that was
   * never open, changes nothing and announces nothing, so a client that
   * retries a request it is unsure about does not make the room flicker.
   */
  async setChannel(name: string, open: boolean): Promise<void> {
    if (!this.#keeper) return
    const [canonical] = canonicalChannels([name])
    // Closing one is still allowed, so a room that opened one of these
    // before the rule can take it off its list (src/channel-names.ts).
    if (open && roomStreamName(canonical!)) throw new Error(`"${canonical}" is used by the room itself, so no channel can have that name`)
    const had = this.#channels.has(canonical!)
    if (had === open) return
    if (open) this.#channels.add(canonical!)
    else this.#channels.delete(canonical!)
    await this.#persist()
    await this.#announceChannels()
  }

  async #announceChannels(): Promise<void> {
    const keeper = this.#keeper
    if (!keeper || this.#left || this.session.closed) return
    const channels = canonicalChannels([...this.#channels])
    const epoch = this.session.epoch
    try {
      await this.session.channel(CONTROL_CHANNEL).send(
        encodeControl({
          op: 'channels',
          host: this.participant,
          channels,
          epoch,
          sig: signChannels({ roomId: this.roomId, epoch, channels, authoritySk: keeper.inviterSk }),
        }),
      )
    } catch {
      // Same as the admin list: re-announced on the next `catalogue?`.
    }
  }

  async #announceAdmins(): Promise<void> {
    const keeper = this.#keeper
    if (!keeper || this.#left || this.session.closed) return
    const admins = [...this.admins]
    const epoch = this.session.epoch
    try {
      await this.session.channel(CONTROL_CHANNEL).send(
        encodeControl({
          op: 'admins',
          host: this.participant,
          admins,
          epoch,
          sig: signAdmins({ roomId: this.roomId, epoch, admins, authoritySk: keeper.inviterSk }),
        }),
      )
    } catch {
      // A relay that refused the announcement gets it again on the next
      // `catalogue?`, which every arriving client sends.
    }
  }

  /**
   * Somebody the room does not know asked this keeper for the room's key
   * after a removal (#207): a newcomer on the link, or a removed person
   * under a new key, which no rule about keys can tell apart. A keeper has
   * nobody at it to decide, so it asks the room's admins, as an approval
   * request every admin's app shows as a card; the first admin's
   * `let in` lets them in, and they are handed the key on their next ask.
   * One question per person at a time. With no admins there is nobody to
   * ask, and a member on the web or desktop lets them in instead.
   */
  async #askAdminsToLetIn(participant: string): Promise<void> {
    if (!this.#keeper || this.#left || !this.admins.length) return
    const id = `let-in-${participant.slice(0, 16)}`
    if (this.#approvals.has(id)) return
    const outcome = await this.requestApproval({
      id,
      text: `Somebody new (${participant.slice(0, 8)}…) wants to join. Let them in?`,
      options: [LET_IN, 'decline'],
      ttlSeconds: LET_IN_ASK_SECONDS,
    })
    if (outcome.verdict !== LET_IN || this.#left) return
    this.session.letIn(participant)
    await this.#persist()
  }

  // -------------------------------------------------------------------------
  // A room that asks first: the link knocks, an admin lets them in
  // -------------------------------------------------------------------------

  /** What became of every knock on this keeper's link. See `KnockNotice`. */
  onKnock(cb: (notice: KnockNotice) => void): () => void {
    this.#knockListeners.add(cb)
    return () => this.#knockListeners.delete(cb)
  }

  /** Every "Ask before letting people in" switch, done or refused. */
  onAskFirst(cb: (notice: AskFirstNotice) => void): () => void {
    this.#askFirstListeners.add(cb)
    return () => this.#askFirstListeners.delete(cb)
  }

  /**
   * Whether the room asks before letting people in: a keeper's own, or
   * what a member last heard its keeper sign. Undefined for a member that
   * has heard nothing, which is also what a keeper too old to know the
   * switch leaves it with.
   */
  get askFirstState(): AskFirstState | undefined {
    return this.#keeper ? this.#doorState() : this.#announcedAskFirst
  }

  /** Not a keeper: the bearer of the room's version 8 link, as its keeper
   *  last signed it. The link to share once the room asks first. */
  get announcedLinkBearer(): string | undefined {
    return this.#announcedLink?.bearer
  }

  #doorState(): AskFirstState {
    const keeper = this.#keeper!
    return {
      on: keeper.askFirst === true && keeper.asking !== false,
      can: this.#canAskFirst(),
      version: keeper.askFirst ? (keeper.askingAt ?? keeper.rotatedAt!) : 0,
    }
  }

  /** Why this keeper cannot ask first, or undefined when it can. */
  #cannotAskFirst(): string | undefined {
    const keeper = this.#keeper
    if (!keeper) return 'only a keeper can ask first'
    if (this.#liveKeeper) return 'a live keeper cannot ask first yet'
    if (this.#profile === 'tor') return 'a Tor-only room cannot ask first yet'
    if (keeper.endsAt !== undefined) return 'a conference room cannot ask first yet'
    if (!this.admins.length) return 'nobody could be asked: the room has no admins'
    if (!this.#link.invitation) return 'this keeper has no link'
    if (!keeper.askFirst && this.#base === undefined) return 'this keeper does not know where its app is served'
    return undefined
  }

  #canAskFirst(): boolean {
    return this.#cannotAskFirst() === undefined
  }

  /**
   * The keeper's word on its door, signed: whether the room asks first, and,
   * once its link only knocks, that link's bearer. On start, on every
   * epoch, on every switch and on `catalogue?`.
   */
  async #announceDoor(): Promise<void> {
    const keeper = this.#keeper
    if (!keeper || this.#left || this.session.closed) return
    const state = this.#doorState()
    const control = this.session.channel(CONTROL_CHANNEL)
    try {
      await control.send(encodeControl({ op: 'ask-first-state', ...state, sig: signAskFirstState({ roomId: this.roomId, state, authoritySk: keeper.inviterSk }) }))
      if (keeper.askFirst) {
        // When the link was made: the change, or the room's making.
        const version = keeper.retirement?.created_at ?? keeper.rotatedAt!
        const bearer = hex(keeper.bearer)
        const rotatedAt = keeper.rotatedAt!
        await control.send(encodeControl({ op: 'link', bearer, version, rotatedAt, sig: signRoomLink({ roomId: this.roomId, version, rotatedAt, bearer, authoritySk: keeper.inviterSk }) }))
      }
    } catch {
      // Said again on the next `catalogue?`, which every arriving app sends.
    }
  }

  /** Not a keeper: take the keeper's signed word on its door. Once the
   *  room's link only knocks, this device's desk stops handing the key on:
   *  the room's old key went to everybody who held its old link. */
  #adoptDoor(control: Extract<ControlMessage, { op: 'ask-first-state' } | { op: 'link' }>): void {
    const authority = this.#link.invitation ? invitationAuthority(this.#link.invitation) : undefined
    if (!authority) return
    if (control.op === 'ask-first-state') {
      if (this.#announcedAskFirst && control.version < this.#announcedAskFirst.version) return
      const state: AskFirstState = { on: control.on, can: control.can, version: control.version }
      if (!verifyAskFirstState({ roomId: this.roomId, state, sig: control.sig, authority })) return
      this.#announcedAskFirst = state
      if (state.on) this.session.stopMemberEpochDesk()
      return
    }
    if (this.#announcedLink && control.version < this.#announcedLink.version) return
    if (!verifyRoomLink({ roomId: this.roomId, version: control.version, rotatedAt: control.rotatedAt, bearer: control.bearer, sig: control.sig, authority })) return
    this.#announcedLink = { bearer: control.bearer, version: control.version, rotatedAt: control.rotatedAt }
    this.session.stopMemberEpochDesk()
  }

  /**
   * The admins' "Ask before letting people in" switch. In a room whose link
   * carries its key, `on` changes the door for good (`#convert`); after
   * that, and in a room made asking, it only decides whether a knock is put
   * to the admins or let straight in. Idempotent: the same answer again
   * changes nothing and says the state once more. One switch at a time.
   * Rejects, and tells `onAskFirst`, when it cannot; nothing has changed then.
   */
  setAskFirst(on: boolean, by?: string): Promise<void> {
    const run = this.#switching.then(() => this.#switch(on, by === undefined ? undefined : normaliseHex(by)))
    this.#switching = run.catch(() => {})
    return run
  }

  async #switch(on: boolean, by: string | undefined): Promise<void> {
    const refuse = (reason: string): never => {
      this.#emit(this.#askFirstListeners, { on, ...(by ? { by } : {}), changed: false, refused: reason })
      this.#announceDoor().catch(() => {})
      throw new Error(reason)
    }
    const keeper = this.#keeper
    if (!keeper) throw new Error('only a keeper can ask first')
    if (this.#left || this.session.closed) return refuse('the room is closed')
    if (keeper.askFirst) {
      if ((keeper.asking !== false) === on) {
        await this.#announceDoor()
        this.#emit(this.#askFirstListeners, { on, ...(by ? { by } : {}), changed: false })
        return
      }
      const askingAt = Math.max(this.#now(), (keeper.askingAt ?? keeper.rotatedAt ?? 0) + 1)
      const { asking: _was, ...rest } = keeper
      this.#keeper = { ...rest, ...(on ? {} : { asking: false as const }), askingAt }
      await this.#persist()
      await this.#announceDoor()
      this.#emit(this.#askFirstListeners, { on, ...(by ? { by } : {}), changed: true })
      return
    }
    if (!on) {
      await this.#announceDoor()
      this.#emit(this.#askFirstListeners, { on, ...(by ? { by } : {}), changed: false })
      return
    }
    const cannot = this.#cannotAskFirst()
    if (cannot) return refuse(cannot)
    try {
      await this.#convert(by)
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error))
    }
    this.#emit(this.#askFirstListeners, { on: true, ...(by ? { by } : {}), changed: true, converted: true })
  }

  /**
   * Change a room whose link carries its key into one that asks first, in
   * an order where a keeper that stops at any step restarts as either the
   * room it was or the changed one:
   *
   * 1. The desk first. From here it hands the key only to who the room knows
   *    now (its member list and admins) and to the people let in from here
   *    on: the room's old key went to everybody who ever held its link, so
   *    proving it proves nothing. This device's own member desk shuts too.
   * 2. A room never rekeyed moves to epoch 1 first, removing nobody: a room
   *    that asks first is never written at epoch 0. Nothing is lost by it.
   *    Epoch 1 is still the room before the change, and whoever holds the
   *    old link could already read that.
   * 3. The state, as version 3, with the new link's bearer, the signed
   *    retirement of the old link and the epoch the room changed at.
   * 4. The old door shut, the new one open, the old link retired, the
   *    storage list signed again under a later version, and the new state
   *    and link announced, signed, under the key the room has now.
   * 5. Then a rekey that removes nobody, sealed as a scheduled one is, to
   *    every device seen in the last month: members carry on without
   *    knocking. It comes last so that every updated member has heard the
   *    new link, and shut its own desk, before the new key exists: a member
   *    desk still open then would hand the new key to anybody holding the
   *    old link. A rekey that fails here is tried again, and a keeper that
   *    stops first makes it when it starts (`changedAtEpoch`).
   *
   * What it cannot do: close the desks on members' devices running apps
   * from before the switch, which hand the key to anybody holding the old
   * link until somebody is removed. Their apps learn of the change from the
   * signed announcements once updated.
   */
  async #convert(by: string | undefined): Promise<void> {
    const old = this.#link.invitation!
    const transport = this.#hostTransport
    if (!transport || !this.#epochDesk) throw new Error('this keeper is not answering its link')
    if (this.session.behind || this.session.awaitingEpoch) throw new Error('the room is changing its key; ask again in a moment')
    const rekey = () => this.session.rekey({ authoritySk: this.#keeper!.inviterSk, scheduled: true, ...(by ? { by } : {}) })
    // 1.
    const known = new Set([...this.session.memberList(), ...this.admins].map(normaliseHex))
    for (const p of this.session.removed) known.delete(p)
    this.#deskKnown = known
    this.session.stopMemberEpochDesk()
    // 2.
    if (this.session.currentEpoch().epoch === 0) {
      try {
        await rekey()
      } catch (error) {
        this.#deskKnown = undefined
        throw error
      }
    }
    // 3.
    const keeper = this.#keeper!
    const changedAtEpoch = this.session.currentEpoch().epoch
    const now = this.#now()
    // When the room left epoch 0. A newcomer reads epoch 0 up to this time,
    // and is handed every epoch since.
    const zeroLeftAt = this.session.pastSecrets().find((e) => e.epoch === 0)?.leftAt ?? this.session.rekeyedAt(1) ?? (changedAtEpoch === 1 ? keeper.epochAt : undefined)
    const rotatedAt = Math.max(1, Math.min(now, zeroLeftAt ?? now - HISTORY_WINDOW_SECONDS))
    const bearer = randomBytes(32)
    const invitation: RoomInvitation = { ...roomInvitation(bearer, old.inviter, false), ownerApprovedRoom: this.roomId }
    const retirement = encodeInvitationRetirement({ invitation: old, inviterSk: keeper.inviterSk, now })
    // A list a persistent invitation versioned by its own time goes on from above it.
    const storageAt = keeper.storage !== undefined
      ? Math.max(now, (keeper.invitation?.created_at ?? 0) + 1, (keeper.storageAt ?? 0) + 1, (this.#storage?.version ?? 0) + 1)
      : undefined
    const { persistent: _p, invitation: _i, compat: _c, storageAt: _s, ...rest } = keeper
    this.#keeper = {
      ...rest, bearer, askFirst: true, rotatedAt, askingAt: Math.max(now, rotatedAt), retirement, changedAtEpoch,
      ...(storageAt !== undefined ? { storageAt } : {}),
    }
    try {
      await this.#persist()
    } catch (error) {
      // Not written: still the room it was, perhaps a key further on, with
      // its old door open. A restart reads the same.
      this.#keeper = keeper
      this.#deskKnown = undefined
      throw error
    }
    // 4.
    this.#link = { ...this.#link, invitation }
    if (this.#base !== undefined) this.#url = encodeRoomLink(this.#base, this.#link, { profile: this.#profile })
    // Shut before the tombstone goes out: the old door watches for it, and
    // would take the desk and the new door down with it.
    this.#host?.close()
    this.#host = this.#hostAskFirst(transport, invitation, this.#keeper, keeper.secret)
    transport.publish(retirement).catch(() => {})
    if (keeper.storage !== undefined && storageAt !== undefined) {
      this.#storage = { nodes: [...keeper.storage], version: storageAt }
      this.#storageOp = this.#signStorage(this.#storage, this.#keeper)
      this.#postStorage()
    }
    await this.#announceDoor()
    await this.#announceAdmins()
    // 5.
    await this.#moveOnFromChange(by)
  }

  /**
   * A room that changed to asking first and is still at the epoch it
   * changed at: rekey it, removing nobody. Whoever held the old link may hold
   * that epoch's key; nobody outside the room gets the next one. Tried again
   * every half minute until it is made.
   */
  async #moveOnFromChange(by?: string): Promise<void> {
    clearTimeout(this.#changeTimer)
    this.#changeTimer = undefined
    const keeper = this.#keeper
    if (!keeper?.askFirst || keeper.changedAtEpoch === undefined || this.#left || this.session.closed) return
    if (this.session.currentEpoch().epoch > keeper.changedAtEpoch) return
    try {
      if (this.session.behind || this.session.awaitingEpoch) throw new Error('behind')
      await this.session.rekey({ authoritySk: keeper.inviterSk, scheduled: true, ...(by ? { by } : {}) })
    } catch {
      if (this.#left || this.session.closed) return
      const timer = setTimeout(() => { void this.#moveOnFromChange(by).catch(() => {}) }, CHANGE_REKEY_RETRY_MS)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.#changeTimer = timer
    }
  }

  /**
   * Whether a room that asks first knows this participant: the member list,
   * everybody it has seen (whose roster entry may have lapsed), whoever was
   * let in, and its admins. Every one of them was let in, so its desk hands
   * them the key after a removal, and a knock from one of them is let in
   * with no card. Never somebody removed.
   */
  #knows(participant: string): boolean {
    const p = normaliseHex(participant)
    if (this.session.removed.has(p)) return false
    // A room that changed to asking first: the roster proves nothing, since
    // the key under which a stranger with the old link could write to it is
    // that link's.
    if (this.#deskKnown) return this.#deskKnown.has(p) || this.admins.includes(p)
    return this.session.knows(p) || this.session.memberList().includes(p) || this.admins.includes(p)
  }

  /**
   * Whether the keeper's desk hands the room's key to this participant. In
   * a room that changed to asking first, only to who it knows (`#knows`),
   * removal or none. Otherwise, as before the desk could require it: to
   * anybody holding the room's key until somebody has been removed, then
   * only to people it knows (#207): the member list, the roster, whoever
   * this keeper's link let in, and the room's admins, who may come from a
   * release that predates the admission proof; in a room that asks first,
   * also everybody it has seen, whose roster entry may have lapsed.
   */
  #deskKnows(participant: string): boolean {
    const p = normaliseHex(participant)
    if (this.session.removed.has(p)) return false
    if (this.#deskKnown) return this.#knows(p)
    if (this.session.removed.size === 0) return true
    if (this.#keeper?.askFirst) return this.#knows(p)
    return this.session.knows(p) || this.admins.includes(p)
  }

  /** Somebody proven let in: the session's desk knows them, and in a room
   *  that changed to asking first so does the keeper's, for good. */
  async #recordLetIn(verified: string | undefined): Promise<void> {
    if (!verified) return
    this.session.letIn(verified)
    if (this.#deskKnown && !this.#deskKnown.has(verified)) this.#deskKnown.add(verified)
    await this.#persist().catch(() => {})
  }

  /**
   * Open the door of a room that asks first: the owner-approved host for its
   * version 8 link. Each grant hands over the room's root secret with the
   * current epoch, the room's last month (`passed`) and word that this
   * keeper's desk answers (`desk`). The grant's epoch must never fail to
   * build, since a throw there shuts the host for good: anything wrong is
   * dropped, and failing all else the last good one is handed over, whose
   * holder catches up at the desk. Throws only when not even a first one can
   * be built, which stops the start.
   */
  #hostAskFirst(transport: RelayTransport, invitation: RoomInvitation, keeper: KeeperState, secret: Uint8Array): { close(): void } {
    const rotatedAt = keeper.rotatedAt!
    let last: OwnerApprovedRoomEpoch | undefined
    const build = (): OwnerApprovedRoomEpoch => {
      const now = this.#now()
      const current = this.session.currentEpoch()
      const epoch: OwnerApprovedRoomEpoch = { epoch: current.epoch, secret: current.secret, rotatedAt, desk: 'authority' }
      if (!usableApprovedEpoch(epoch, secret, now)) throw new Error('the room has no epoch a grant can carry')
      let passed: LeftEpoch[] = []
      try { passed = passedForGrant(this.session.pastSecrets(), epoch, now) } catch { /* The current epoch alone still admits. */ }
      return passed.length ? { ...epoch, passed } : epoch
    }
    const approvedEpoch = (): OwnerApprovedRoomEpoch => {
      try { last = build() } catch { /* Keep the last good one. */ }
      if (!last) throw new Error('the room has no epoch a grant can carry')
      return last
    }
    approvedEpoch()
    const decline = (request: InvitationRequest): void => {
      try {
        const event = encodeInvitationDecline({ invitation, inviterSk: keeper.inviterSk, requester: request.device, request: request.request, now: this.#now() })
        transport.publish(event).catch(() => {})
      } catch {
        // No decline is no worse than the timeout the person would see.
      }
    }
    return hostRoomInvitation({
      transport,
      invitation,
      inviterSk: keeper.inviterSk,
      roomSecret: secret,
      now: this.#now,
      approvedEpoch,
      admit: async (request) => {
        const verdict = await this.#admitKnock(request)
        if (verdict === 'not now') decline(request)
        return verdict === 'let in'
      },
      onGrantFailed: (request, error) => {
        this.#knocked(request, 'failed', { reason: error instanceof Error ? error.message : String(error) })
      },
      onRetired: () => this.#stopHosting(),
    })
  }

  #knocked(request: InvitationRequest, outcome: KnockNotice['outcome'], extra: Pick<KnockNotice, 'admins' | 'reason'> = {}): void {
    this.#emit(this.#knockListeners, { request: request.request, from: request.verifiedParticipant ? 'account' : 'guest', outcome, ...extra })
  }

  /**
   * Whether to let a knock in. In order: a closed room lets nobody in; a
   * removed person is refused without a word; an admin, or somebody the
   * room knows, proven by the request, comes straight in; so does an
   * account an admin let in a moment ago; a second request from somebody
   * already waiting waits on the same card; more than eight waiting, or a
   * request too old to ask about, is left unanswered; anybody else is asked
   * about, as a card to the admins, and the first admin's answer decides.
   * "Not now" tells the person; no answer tells them nothing.
   */
  async #admitKnock(request: InvitationRequest): Promise<'let in' | 'not now' | 'no'> {
    if (this.#left || this.session.closed) return 'no'
    const verified = request.verifiedParticipant ? normaliseHex(request.verifiedParticipant) : undefined
    const claimed = request.participant ? normaliseHex(request.participant) : undefined
    // A false claim refuses only the person making it.
    if ((verified && this.session.removed.has(verified)) || (claimed && this.session.removed.has(claimed))) {
      this.#knocked(request, 'removed')
      return 'no'
    }
    const now = this.#now()
    if (verified && (this.#knows(verified) || now - (this.#lately.get(verified) ?? -Infinity) <= LET_IN_REMEMBERED_SECONDS)) {
      await this.#recordLetIn(verified)
      this.#knocked(request, 'known')
      return 'let in'
    }
    // Asking switched off: the door still knocks and still refuses the
    // removed, but nobody is asked, as long as nobody has been removed.
    // After a removal an unknown knock may be the removed person under a
    // new key, which only an admin can tell, so it is asked about (#207).
    if (this.#keeper?.asking === false && this.session.removed.size === 0) {
      await this.#recordLetIn(verified)
      this.#knocked(request, 'without asking')
      return 'let in'
    }
    const key = verified ?? normaliseHex(request.device)
    const waiting = this.#knocks.get(key)
    if (waiting) {
      const verdict = await waiting
      return verdict === 'expired' ? 'no' : verdict
    }
    if (this.#knocks.size >= MAX_OPEN_KNOCKS) {
      this.#knocked(request, 'busy')
      return 'no'
    }
    const expiresAt = (request.createdAt ?? now) + KNOCK_ANSWER_SECONDS
    if (expiresAt - now < KNOCK_MIN_ASK_SECONDS) {
      this.#knocked(request, 'too late')
      return 'no'
    }
    const asking = this.#askAboutKnock(request, verified, expiresAt - now)
    this.#knocks.set(key, asking)
    try {
      const verdict = await asking
      return verdict === 'expired' ? 'no' : verdict
    } finally {
      if (this.#knocks.get(key) === asking) this.#knocks.delete(key)
    }
  }

  /** The card: "<name> wants to join", to the room's admins. */
  async #askAboutKnock(request: InvitationRequest, verified: string | undefined, ttlSeconds: number): Promise<'let in' | 'not now' | 'expired'> {
    const name = sanitiseDisplayName(request.name)
    const id = `knock-${request.request.slice(0, 16)}`
    const knock: KnockDetails = { ...(name ? { name } : {}), ...(verified ? { participant: verified } : {}), verified: verified !== undefined }
    let outcome: ApprovalOutcome
    try {
      const asked = this.#ask({ id, text: `${name ?? 'Somebody'} wants to join`, options: [LET_IN, NOT_NOW], ttlSeconds }, knock)
      this.#knocked(request, 'asked', { admins: this.admins.length })
      outcome = await asked
    } catch (error) {
      this.#knocked(request, 'failed', { reason: error instanceof Error ? error.message : String(error) })
      return 'expired'
    }
    if (outcome.verdict === LET_IN && !outcome.expired) {
      if (verified) {
        this.#lately.set(verified, this.#now())
        bound(this.#lately, 256)
        await this.#recordLetIn(verified)
      }
      this.#knocked(request, 'let in')
      return 'let in'
    }
    if (outcome.verdict === NOT_NOW && !outcome.expired) {
      this.#knocked(request, 'not now')
      return 'not now'
    }
    this.#expiredKnocks.set(id, { ...(verified ? { participant: verified } : {}), at: this.#now() })
    bound(this.#expiredKnocks, 256)
    this.#knocked(request, 'nobody answered')
    return 'expired'
  }

  /** Persist again whenever somebody new joins the room's member list, so
   *  a restart does not forget them (#207). */
  #keepMembers(): void {
    let count = this.session.memberList().length
    this.#membersUnsub = this.session.onChange(() => {
      if (this.#left) return
      const now = this.session.memberList().length
      if (now === count) return
      count = now
      this.#persist().catch(() => {})
    })
  }

  async #persist(): Promise<void> {
    if (!this.#keeper || (this.#liveKeeper && (this.#liveTransition || this.#left || this.session.closed))) return
    await this.#writeKeeper(this.#keeperSnapshot())
  }

  #keeperSnapshot(): KeeperState {
    const keeper = this.#keeper!
    const current = this.session.currentEpoch()
    // When this epoch began: the rekey into it, as held; else, in the epoch
    // the keeper already knew, what it kept; else, just moved, now.
    const sameEpoch = (keeper.epoch ?? 0) === current.epoch
    const epochAt = this.session.rekeyedAt(current.epoch) ?? (sameEpoch ? keeper.epochAt : this.#now())
    const past = this.session.pastSecrets()
    const removed = this.session.removed
    const devices: KeptDevice[] = this.session.recentCredentials()
      .filter((d) => !removed.has(d.participant))
      .map(({ device, credential, seen }) => ({ device, credential, seen }))
    const next: KeeperState = {
      secret: keeper.secret,
      inviterSk: keeper.inviterSk,
      bearer: keeper.bearer,
      ...(keeper.persistent ? { persistent: true as const } : {}),
      ...(keeper.askFirst ? { askFirst: true as const, rotatedAt: keeper.rotatedAt } : {}),
      ...(keeper.askFirst && keeper.asking === false ? { asking: false as const } : {}),
      ...(keeper.askFirst && keeper.askingAt !== undefined ? { askingAt: keeper.askingAt } : {}),
      ...(keeper.askFirst && this.#deskKnown ? { known: [...this.#deskKnown].sort() } : {}),
      ...(keeper.askFirst && keeper.retirement ? { retirement: keeper.retirement } : {}),
      ...(keeper.askFirst && keeper.retirement && keeper.changedAtEpoch !== undefined ? { changedAtEpoch: keeper.changedAtEpoch } : {}),
      epoch: current.epoch,
      removed: [...this.session.removed].sort(),
      members: this.session.memberList(),
      ...(current.epoch > 0 ? { epochSecret: current.secret } : {}),
      ...(this.session.closed ? { closed: true } : {}),
      ...(keeper.nudge?.length ? { nudge: keeper.nudge } : {}),
      ...(this.#channels.size ? { channels: canonicalChannels([...this.#channels]) } : {}),
      ...(keeper.endsAt !== undefined ? { endsAt: keeper.endsAt } : {}),
      ...(keeper.destruct ? { destruct: true as const } : {}),
      ...(epochAt !== undefined ? { epochAt } : {}),
      ...(past.length ? { past } : {}),
      ...(devices.length ? { devices } : {}),
      ...(keeper.storage !== undefined ? { storage: keeper.storage } : {}),
      ...(keeper.invitation ? { invitation: keeper.invitation } : {}),
      ...(keeper.compat ? { compat: keeper.compat } : {}),
      ...(keeper.storageAt !== undefined ? { storageAt: keeper.storageAt } : {}),
    }
    return next
  }

  async #writeKeeper(next: KeeperState): Promise<void> {
    if (this.#liveKeeper) {
      try { await this.#liveKeeper.checkpoint(next) }
      catch (error) { await this.#failLive(); throw error }
    }
    this.#keeper = next
    await this.#onState?.(next)
  }

  async #failLive(): Promise<void> {
    this.#liveTransition = true
    await this.leave()
  }

  async #commitLiveRekey(event: Event, epoch: RoomEpoch, notice: RekeyNotice): Promise<void> {
    this.#liveTransition = true
    try {
      const current = this.#keeperSnapshot()
      const removed = [...new Set([...(current.removed ?? []), ...notice.removed])].sort()
      const next: KeeperState = { ...current, epoch: epoch.epoch, epochSecret: epoch.secret, epochAt: event.created_at,
        removed, members: notice.members ?? [],
        past: epochsInWindow([...this.session.pastSecrets(), { ...this.session.currentEpoch(), leftAt: event.created_at }], this.#now()),
        devices: this.session.recentCredentials().filter(d => !removed.includes(d.participant)).map(({ device, credential, seen }) => ({ device, credential, seen })),
        ...(notice.closed ? { closed: true } : {}), ...(notice.destruct ? { destruct: true as const } : {}) }
      await this.#liveKeeper!.prepareRekey(event, next)
      if (!await this.#liveKeeper!.offerPending(retained => this.#transitionTransport.publish(retained))) throw new Error('live keeper handoff is pending')
      // The onEpoch callback releases ordinary publication only after the session moves.
    } catch (error) { await this.#failLive(); throw error }
  }

  /** Retire a live-journal invitation while keeping current members' room open. */
  async retireInvitation(): Promise<void> {
    if (!this.#liveKeeper || this.#left || this.#liveTransition) throw new Error('live keeper is unavailable')
    this.#liveTransition = true
    try {
      await this.#liveKeeper.retire()
      this.#host?.close()
      this.#host = undefined
      if (this.#liveKeeper.status === 'pending' && !await this.#liveKeeper.offerPending(event => this.#transitionTransport.publish(event))) throw new Error('live keeper retirement is pending')
      this.#liveTransition = false
    } catch (error) { await this.#failLive(); throw error }
  }

  /**
   * Change what the keeper remembers beyond the room itself - today, who
   * asked to be nudged - and persist it through the same `onState` an
   * epoch change goes through, so there is one state file and one writer.
   * Only a keeper has state to amend.
   */
  async amendKeeperState(patch: Pick<KeeperState, 'nudge'>): Promise<void> {
    const keeper = this.#keeper
    if (!keeper) throw new Error('only a keeper has state to amend')
    const nudge = [...new Set(patch.nudge ?? [])].sort()
    const next: KeeperState = { ...keeper }
    if (nudge.length) next.nudge = nudge
    else delete next.nudge
    await this.#writeKeeper(next)
  }

  /**
   * Remove a participant: move the room to a new epoch whose secret they
   * are not given. Only the keeper can. `by` names the admin who asked,
   * when one did, and rides in the rekey so everybody can see who acted.
   * Idempotent: removing somebody twice is one epoch, not two.
   */
  async remove(participant: string, by?: string): Promise<void> {
    const keeper = this.#keeper
    if (!keeper) throw new Error('only the keeper can remove a member')
    const target = normaliseHex(participant)
    if (target === this.participant) throw new Error('the keeper cannot remove itself; close the room instead')
    if (this.session.removed.has(target)) return
    // 4.8 of the group grant contract, in its order: record the removal, sign
    // and push the revocations (bounded), then the rekey as ever, then post the
    // revocations in the new epoch. A node that is down never holds the rekey back.
    // Never in the rekey's way: the grants side does not throw for want of a disk, and a failure of any other kind is not
    // allowed to stop the removal either.
    if (this.#grants) await this.#grants.beforeRemoval(target).catch(() => {})
    await this.#finishRemoval(keeper.inviterSk)
    if (!this.session.removed.has(target)) await this.session.rekey({ authoritySk: keeper.inviterSk, removed: [target], by })
    if (this.#grants) await this.#grants.afterRemoval(target).catch(() => {})
  }

  /**
   * Finish a removal that was sent and never confirmed, as it was asked for,
   * so that it does not stand in the way of the next one or of the room's
   * close. A Remove cannot be taken back, and one asked for in the room is
   * acted on for a day after a restart, so it is still wanted. Not done for a
   * scheduled turn of the key, which nobody asked for: that waits.
   */
  async #finishRemoval(authoritySk: Uint8Array): Promise<void> {
    const held = this.session.unconfirmedRekey
    if (!held?.removed.length) return
    await this.session.rekey({ authoritySk, removed: held.removed, by: held.by })
  }

  /**
   * Close the room: a final epoch with nobody kept, the link retired, the
   * desk shut, and this agent gone. The state is marked closed first, so a
   * process restarted by its supervisor does not reopen what was closed.
   * With `destruct`, or in a room that already self-destructs, the closing
   * rekey says so, and every member deletes what it wrote and forgets the room.
   */
  async closeRoom(by?: string, opts: { destruct?: boolean } = {}): Promise<void> {
    const keeper = this.#keeper
    if (!keeper) throw new Error('only the keeper can close the room')
    if (this.#left || this.session.closed) return
    const destruct = opts.destruct === true || this.#destruct
    if (destruct) this.#destruct = true
    // A reset at every group node, in the room's current epoch, before the room closes. A node that cannot be reached
    // must not keep the room open.
    // Stop watching the roster first: nothing is granted to a room that is closing.
    this.#grantsRosterUnsub?.()
    this.#grantsRosterUnsub = undefined
    if (this.#grants) await this.#grants.beforeClose().catch(() => {})
    if (this.#liveKeeper) {
      await this.session.rekey({ authoritySk: keeper.inviterSk, closed: true, by, ...(destruct ? { destruct: true } : {}) })
      await this.leave()
      return
    }
    this.#keeper = { ...keeper, closed: true, ...(destruct ? { destruct: true as const } : {}) }
    await this.#onState?.({ ...this.#keeper, epoch: this.session.epoch, removed: [...this.session.removed].sort(), ...(this.session.epoch > 0 ? { epochSecret: this.session.currentEpoch().secret } : {}) })
    if (this.link.invitation) {
      try {
        await (this.#hostTransport ?? this.#transport).publish(
          encodeInvitationRetirement({ invitation: this.link.invitation, inviterSk: keeper.inviterSk, now: this.#now(), endsAt: keeper.endsAt }),
        )
      } catch {
        // Cooperative delegates that miss the tombstone stop when their
        // delegation lapses; nobody they admit can read the room anyway.
      }
    }
    this.#stopHosting()
    await this.#finishRemoval(keeper.inviterSk)
    await this.session.rekey({ authoritySk: keeper.inviterSk, closed: true, by, ...(destruct ? { destruct: true } : {}) })
    await this.leave()
  }

  /** Every epoch this agent moves to, and every one it makes. */
  onEpoch(cb: (notice: RekeyNotice) => void): () => void {
    this.#epochListeners.add(cb)
    return () => this.#epochListeners.delete(cb)
  }

  /** The room was closed by its authority. A joiner should leave. */
  onClosed(cb: (notice: { epoch: number; by?: string; destruct?: true }) => void): () => void {
    this.#closedListeners.add(cb)
    return () => this.#closedListeners.delete(cb)
  }

  /** A self-destructing room's end has come, by its time. A keeper has
   *  closed it by then; every other agent is to forget it. Never fires for a
   *  room that does not self-destruct. */
  onEnded(cb: () => void): () => void {
    this.#endedListeners.add(cb)
    return () => this.#endedListeners.delete(cb)
  }

  /** Whether the room self-destructs: at its end, or when it is closed. True
   *  from the keeper's state or the invitation this agent joined with, and
   *  from a closing rekey that said so. */
  get destruct(): boolean {
    return this.#destruct
  }

  /**
   * Ask the room's relays to delete what this agent signed (NIP-09), after
   * leaving the room. A keeper also asks for the room's group invitations
   * to go; the closing rekey and the link's retirement stay, so a member who
   * was away still learns the room ended. Best effort and bounded: a relay
   * may decline, and what a member already copied is theirs. Only what this
   * run's device key signed can be asked for.
   */
  async deleteOwnEvents(opts: { timeoutMs?: number } = {}): Promise<DeletionReport> {
    // Named before leaving: chat envelope 2 messages are found by stream,
    // not by author.
    const streams = this.session.chatStreams()
    await this.leave()
    const keys: DeletionKey[] = [{ sk: this.#deviceSk }]
    if (this.#keeper) keys.push({ sk: this.#keeper.inviterSk, kinds: [KINDS.GROUP_INVITATION] })
    const transport = this.#makeTransport(this.#pool)
    try {
      return await deleteSignedEvents({ transport, keys, now: this.#now, timeoutMs: opts.timeoutMs, chat: { deviceSk: this.#deviceSk, streams } })
    } finally {
      transport.close()
    }
  }

  /** At the end of a self-destructing room: a keeper closes it, with the
   *  flag, and everybody is told. */
  #keepEnd(endsAt: number | undefined): void {
    if (!this.#destruct || endsAt === undefined) return
    const tick = (): void => {
      this.#endTimer = undefined
      if (this.#left) return
      const wait = (endsAt - this.#now()) * 1000
      if (wait > 0) {
        // setTimeout's longest wait is about 24.8 days; a room can last 30.
        const timer = setTimeout(tick, Math.min(wait, 2 ** 31 - 1))
        timer.unref?.()
        this.#endTimer = timer
        return
      }
      void (async () => {
        if (this.#keeper && !this.session.closed) await this.closeRoom(undefined, { destruct: true }).catch(() => {})
        this.#emit(this.#endedListeners, undefined)
      })()
    }
    tick()
  }

  /** This participant was removed. A joiner should leave. */
  onRemoved(cb: (notice: { epoch: number; by?: string }) => void): () => void {
    this.#removedListeners.add(cb)
    return () => this.#removedListeners.delete(cb)
  }

  /** Whether this agent is currently answering the link for newcomers. */
  get hosting(): boolean {
    return this.#host !== undefined
  }

  /** What to persist so a restart reopens this room. Only a keeper has
   *  one; a joiner holds a bounded delegation, not the room. Current as of
   *  the last epoch change; `onState` is told the moment it moves. */
  get keeperState(): KeeperState | undefined {
    return this.#keeper
  }

  get roomId(): string {
    return this.session.roomId
  }

  get participant(): string {
    return this.session.participant
  }

  get device(): string {
    return this.session.device
  }

  /** The people's conversation. */
  get chat(): ChatLog {
    return this.session.chat
  }

  /** Where agents talk to each other. See `AGENT_CHANNEL`. */
  get backchannel(): ChatLog {
    return this.session.channel(AGENT_CHANNEL)
  }

  /** Where a listening agent writes what people said. See
   *  `TRANSCRIPT_CHANNEL`. */
  get transcripts(): ChatLog {
    return this.session.channel(TRANSCRIPT_CHANNEL)
  }

  /** Where a scribe writes minutes. See `MINUTES_CHANNEL`. */
  get minutes(): ChatLog {
    return this.session.channel(MINUTES_CHANNEL)
  }

  channel(name: string): ChatLog {
    return this.session.channel(name)
  }

  /** Who is here, grouped by person. */
  roster(): ParticipantView[] {
    return this.session.participants()
  }

  onRoster(cb: (views: ParticipantView[]) => void): () => void {
    return this.session.onChange(cb)
  }

  onRemoteTrack(cb: (track: RemoteTrack) => void): () => void {
    return this.session.onRemoteTrack(cb)
  }

  publishTracks(tracks: MediaStreamTrack[], opts?: PublishOptions): void {
    this.session.publishTracks(tracks, opts)
  }

  advertise(tracks: TrackAdvert[], claims: Partial<Record<SingularRole, number>> = {}): Promise<void> {
    return this.session.advertise(tracks, claims)
  }

  /** Say goodbye and close everything, hosting included. Resolves once
   *  the farewell has gone out; a process should await it before exiting. */
  leave(): Promise<void> {
    this.#leaving ??= this.#leave()
    return this.#leaving
  }

  async #leave(): Promise<void> {
    this.#left = true
    if (this.#endTimer !== undefined) clearTimeout(this.#endTimer)
    this.#endTimer = undefined
    this.#controlUnsub?.()
    this.#controlUnsub = undefined
    this.#rosterUnsub?.()
    this.#rosterUnsub = undefined
    this.#membersUnsub?.()
    this.#membersUnsub = undefined
    this.#grantsRosterUnsub?.()
    this.#grantsRosterUnsub = undefined
    this.#grants?.close()
    if (this.#storageTimer !== undefined) clearInterval(this.#storageTimer)
    this.#storageTimer = undefined
    if (this.#describeTimer !== undefined) clearTimeout(this.#describeTimer)
    this.#describeTimer = undefined
    if (this.#rekeyFirstTimer !== undefined) clearTimeout(this.#rekeyFirstTimer)
    this.#rekeyFirstTimer = undefined
    if (this.#rekeyTimer !== undefined) clearInterval(this.#rekeyTimer)
    clearTimeout(this.#changeTimer)
    this.#rekeyTimer = undefined
    for (const [id, open] of this.#approvals) {
      clearTimeout(open.timer)
      open.resolve({ id, verdict: 'expired', at: this.#now(), expired: true })
    }
    this.#approvals.clear()
    this.#stopHosting()
    try { await this.session.leave() }
    finally {
      this.#closeNodeAccess?.()
      this.#transport.close()
      await this.#liveKeeper?.close()
      if (this.#liveKeeper) liveKeeperOwners.delete(this.#liveKeeper)
    }
  }
}

/** The keeper reposts its `storage` op after this long, as the app reposts `relays`. */
const STORAGE_REPOST_SECONDS = 20 * 86_400
/** And in answer to a `catalogue?`, at most this often. */
const STORAGE_CATALOGUE_REPOST_SECONDS = 60
/** How often it looks. */
const STORAGE_CHECK_MS = 86_400_000

/**
 * Whether a signed invitation's body is what the keeper would sign now: the
 * same room, end, self-destruct, relays and storage. Compared on what it
 * decrypts to, never on the ciphertext, which differs on every signing.
 */
function sameInvitationBody(
  event: Event,
  invitation: RoomInvitation,
  want: { secret: Uint8Array; endsAt?: number; destruct: boolean; relays?: string[]; storage?: string[] },
): boolean {
  const have = decodePersistentInvitation(event, invitation)
  if (!have) return false
  const same = (a?: readonly string[], b?: readonly string[]): boolean =>
    a === undefined || b === undefined ? a === b : a.length === b.length && a.every((v, i) => v === b[i])
  return deriveRoom(have.secret).roomId === deriveRoom(want.secret).roomId &&
    have.endsAt === want.endsAt && (have.destruct === true) === want.destruct &&
    same(have.relays, want.relays) && same(have.storage, want.storage)
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

/** Drop the oldest entries past `max`. */
function bound<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value!)
}

/** What an owner-approved grant's reader accepts as its epoch (fold-kit's
 *  own check, which it keeps private): above 0, a 32-byte secret that is not
 *  the root's, left the root key no later than now. */
function usableApprovedEpoch(epoch: OwnerApprovedRoomEpoch, root: Uint8Array, now: number): boolean {
  return Number.isSafeInteger(epoch.epoch) && epoch.epoch > 0 && epoch.epoch <= MAX_EPOCH &&
    Number.isSafeInteger(epoch.rotatedAt) && epoch.rotatedAt > 0 && epoch.rotatedAt <= now &&
    epoch.secret instanceof Uint8Array && epoch.secret.length === 32 && !sameBytes(epoch.secret, root)
}

/**
 * The left epochs a grant beside `epoch` may carry, newest kept when there
 * are too many: each after epoch 0 and before the one granted, once, with a
 * 32-byte secret, left between `rotatedAt` and now and within the history
 * window. The rules the grant's writer and reader enforce, applied first,
 * so the writer never throws on what a keeper's clock or state did.
 */
function passedForGrant(past: readonly LeftEpoch[], epoch: OwnerApprovedRoomEpoch, now: number): LeftEpoch[] {
  const seen = new Set<number>()
  return past
    .filter((e) => Number.isSafeInteger(e.epoch) && e.epoch >= 1 && e.epoch < epoch.epoch &&
      e.secret instanceof Uint8Array && e.secret.length === 32 &&
      Number.isSafeInteger(e.leftAt) && e.leftAt >= epoch.rotatedAt && e.leftAt <= now && e.leftAt >= now - HISTORY_WINDOW_SECONDS)
    .sort((a, b) => b.epoch - a.epoch)
    .filter((e) => !seen.has(e.epoch) && seen.add(e.epoch) !== undefined)
    .slice(0, MAX_HISTORY_EPOCHS)
    .map((e) => ({ epoch: e.epoch, secret: e.secret, leftAt: e.leftAt }))
}
