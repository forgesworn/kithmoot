import { getPublicKey } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'
import { base64urlnopad } from '@scure/base'
import { readNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { assertNodeRoomTransport, assertNodeCallFactory } from './kithmoot-node.js'
import type { ExpirationDeadline } from './expiration.js'
import { expiryForEvent, nodeEpochTiming, rollingNodeExpiry } from './node-event-expiry.js'
import type { SpryOffer } from './spry.js'
import type { ProtocolExecution } from './protocol-execution.js'
import { captureProtocolData, protocolTask } from './protocol-execution.js'
import { ProtocolTimers } from './protocol-timers.js'
import { consumeNativeSessionBinding, nativeChatView, type NativeSessionBinding, type NativeSessionCandidate,
  type NativeSessionPlan, type NativeSessionView } from './session-native-binding.js'
import type { Event } from 'nostr-tools/pure'
import { deriveRoom } from './room.js'
import { smallEnvelopeNearbyTransports } from './nearby-room.js'
import { requestFreshRootEpoch } from './fresh-epoch.js'
import { randomFraction } from './random.js'
import { createDeviceCredential, verifyDeviceCredential } from './credential.js'
import {
  credentialPqSeal,
  credentialSeal,
  generatePqSealKey,
  generateSealKey,
  newerCredential,
  pqBackend,
  pqSealFromSeed,
  verifiedPqSealEk,
  type PqSealDecryptKey,
} from './seal.js'
import { hexEquals, normaliseHex } from './hex.js'
import { nothingKept } from './publish-outcome.js'
import type { ParticipantIdentity } from './identity.js'
import { AssignmentLog, type AssignmentStorage } from './assignment-log.js'
import type { RoomBoardLog, RoomBoardLogOptions, RoomBoardStorage } from './room-board-log.js'
import { sanitiseDisplayName } from './display-name.js'
import { newerProfile, readRoomProfile, type RoomProfile } from './room-profile.js'
import { isQuietPolicy } from './quiet.js'
import { encodeRosterEvent, decodeRosterEvent, newSid, presenceKey, sanitiseSid, MAX_FUTURE_SKEW_SECONDS } from './roster.js'
import { sanitiseLightningAddress } from './donations.js'
import { resolveSingularRoles } from './roles.js'
import { KINDS } from './kinds.js'
import { recordingProfile, readLiveRecordingState, verifyLiveRecordingState, type LiveRecordingState } from './live-recording.js'
import { BROADCAST_CHANNEL, BROADCAST_PREPARATION_SECONDS } from './broadcast-consent.js'
import { BROADCAST_LEASE_SECONDS, BROADCAST_LIVE_CHANNEL } from './broadcast-live.js'
import { STATS_CHANNEL, STATS_CHANNEL_SECONDS } from './stats-sharing.js'
import { CALL_STUDIO_CHANNEL } from './call-studio.js'
import { roomStreamName } from './channel-names.js'
import { evaluateAccess, evaluateAgentAccess } from './access.js'
import { inspectAgentOwnershipSignature, normaliseAgentOwnership, verifyAgentOwnership } from './ownership.js'
import { Mesh } from './mesh.js'
import { pairBinding, type FleetwingFactory } from './fleetwing.js'
import type { PeerFactory } from './peer.js'
import type { RoleResolver } from './peer-slots.js'
import type { ForwardingState, MeshDiagnostic, RemoteAnnotation, RemoteRelayTest, RemoteTrack, RouteView } from './mesh.js'
import type { RelayTestRequest, RelayTestResult } from './relay-test.js'
import type { ForwarderMediaPipeline } from './mesh.js'
import type { PairDiagnostics } from './pair-controller.js'
import type { ScreenAnnotation } from './signal.js'
import type { PeerRelay, RelayPair } from './peer-relay.js'
import { encodeDescriptorEvent, decodeDescriptorEvent } from './descriptor.js'
import { CALL_BELL_TTL_SECONDS, callBellListenTags, decodeCallBellEvent, encodeCallBellEvent, type CallBellState } from './call-bell.js'
import { sanitiseAgentFileCapabilities, type AgentFileCapabilities } from './agent-file-capabilities.js'
import { ChatLog, MAX_PAST_EPOCHS, chatStreamsOf, deriveChannel } from './chat.js'
import { RESERVED_CHANNELS } from './epoch.js'
import type { RoomMessageTimers } from './room-message-timer.js'
import { ROOM_BOARD_CHANNEL } from './room-board-wire.js'
import { verifyEventUncached } from './verify.js'
import type { ChatAttachment, ChatMessage, ChatStream, DeliveryReceiptHooks, EpochRoot, PastEpoch } from './chat.js'
import { CONTROL_CHANNEL } from './control.js'
import { ASSIGNMENT_CHANNEL } from './assignments.js'
import type { EventArchive } from './archive.js'
import {
  EpochRefusedError,
  decodeRekeyEvent,
  decodeRekeyShardEvent,
  deriveEpoch,
  encodeRekeyEvent,
  encodeRekeyEvents,
  epochsInWindow,
  generateEpochSecret,
  HISTORY_WINDOW_SECONDS,
  peekRekeyEvent,
  readRekeyCommit,
  requestRoomEpoch,
} from './epoch.js'
import type { EpochKeys, EpochRefusal, LeftEpoch, RekeyNotice, RoomEpoch } from './epoch.js'
import { MAX_MEMBER_EPOCH_CHAIN, hostMemberEpochDesk, memberEpochSource, readRekeyEvidence } from './member-epoch.js'
import type { MemberEpochSource } from './member-epoch.js'
import type { RelayTransport } from './relay-pool.js'
import { verificationWords } from './verification.js'
import { orderRecipients } from './rekey-schedule.js'
import { spryDevicePublicKey } from './spry-key.js'
import type {
  AgentOwnership,
  AssistOffer,
  DeviceCredential,
  ForwarderRef,
  IceServerRef,
  KindredProof,
  PqProtectionStatus,
  RoomDescriptor,
  RoomPolicy,
  RosterEntry,
  SingularRole,
  TrackAdvert, CallMembership } from './types.js'

/** One person, however many devices they brought. */
/** One present device as a Spry registrar or voucher sees it. See `RoomSession.spryRoster`. */
export interface SpryRosterEntry {
  device: string
  participant: string
  /** Absent for a client that predates the field, or a malformed claim. */
  spryKey?: string
  agent: boolean
  /** The call this device says it is on, if any. */
  call?: string
}

export interface ParticipantView {
  participant: string
  /**
   * What this person calls themselves, sanitised - see
   * `sanitiseDisplayName`. Undefined when they never typed one, which is a
   * perfectly ordinary way to be in a room.
   *
   * Self-asserted and unverified, whatever it says. Render it beside
   * `participant`, never instead of it: two people are free to call
   * themselves the same thing, and one of them may have picked the name on
   * purpose.
   */
  name?: string
  devices: string[]
  /**
   * The page session each of those devices is currently to be dealt with
   * as, for the devices that said - see `RosterEntry.sid`. A connection is
   * to a page session, not to a device key: when this changes for a device,
   * the far end is a physically different endpoint and whatever was open to
   * the old one is finished, whatever the roster still says about the
   * device itself.
   *
   * Absent for a device that publishes no `sid`, which is every client from
   * before the field existed.
   */
  sids?: Record<string, string>
  /**
   * The call signalling profile each of this person's devices claims - see
   * `RosterEntry.callProfile`. Only the exact number `2` means the device
   * speaks fixed media slots, reliable signalling and pair generations.
   *
   * Absent for a device that says nothing, which is every client from before
   * the field existed and is read as profile 1.
   */
  callProfiles?: Record<string, number>
  /** Devices whose UI understands signed audio/video capture details. */
  recordingProfiles?: Record<string, 2 | 3 | 4>
  /** Join tokens for the current page sessions of devices on this call. */
  callJoins?: Record<string, string>
  /** Current devices requiring Fleetwing for this call. */
  fleetwingDevices?: string[]
  /** Devices that can meet a requirement without imposing it on other pairs. */
  fleetwingReadyDevices?: string[]
  callAway?: boolean
  declinedCalls?: string[]
  tracks: Array<TrackAdvert & { device: string }>
  /**
   * Offers this person's devices have made to relay for the room.
   *
   * Absent when none of them is offering, which is the ordinary case and
   * which keeps `ParticipantView` the shape it has always been for callers
   * that do not care. Self-asserted like everything else a device publishes:
   * see `AssistOffer`.
   */
  assist?: Array<AssistOffer & { device: string }>
  /** True when any of this participant's devices declares itself an
   *  automated participant - see `RosterEntry.agent`. */
  agent?: boolean
  /** At least one current agent device supports request-received markers. */
  requestReceipts?: boolean
  /** Self-declared file types and byte ceiling this agent can process (G9). */
  fileCapabilities?: AgentFileCapabilities
  /** The Lightning address whoever runs this agent declared on its roster
   *  entry. Self-asserted and unverified, like `name`: show it in full. */
  zap?: string
  /** Whose agent this is, from a proof this session verified on one of its
   *  devices' entries. Absent for a person, and for an agent nobody has
   *  claimed. See `AgentOwnership`. */
  owner?: { principal: string; label?: string }
  /** Signed historical claim, displayed separately from current authority. */
  ownerClaim?: { principal: string; label?: string }
  /** The single device holding the microphone, if any. */
  mic?: string
  /** The single device playing the room's audio, if any. */
  monitor?: string
  /**
   * The call this person is on, when any of their devices says so. Where
   * devices disagree - a phone still on the old call, a laptop on a new one
   * - the most recently restated entry decides, the same way a name does.
   * `since` is the earliest of their devices' join times on that call and
   * `devices` the ones on it. See `RosterEntry.call`.
   */
  call?: CallMembership & { devices: string[] }
}

/** A call in progress in the room, read off presence. */
export interface CallView {
  id: string
  /** When the earliest device still on it joined. */
  since: number
  /** Everybody with at least one device on it. */
  participants: string[]
}

/**
 * Epochs a session jumped over. The authority's answer to an epoch request
 * put it straight at `to` from `from`, so nothing said in the epochs between
 * can be read on this device: it never held their keys. From epoch 0 this
 * is also what every newcomer to a rekeyed room sees, and says nothing was
 * missed; from a later epoch it is a device that was here and fell behind.
 */
export interface EpochGap {
  from: number
  to: number
  /** When this session made the jump, in unix seconds. */
  at: number
}

/**
 * Two different rekeys for one epoch, both signed by the room's authority.
 * Its key is in use in two places at once - two tabs, or a browser and a
 * keeper - and members who followed different ones are in different rooms
 * that share a name. Nothing this session does resolves it; the authority
 * has to rekey from one place.
 */
export interface EpochConflict {
  epoch: number
  /** The rekey this session heard or followed first, by event id. */
  kept: string
  /** The one that disagrees with it. */
  other: string
}

export interface RoomSessionBaseOptions {
  /** Keeper-signed node policy. Requires its scoped transport and call factory. */
  node?: NodeRoomRecord
  /** Optional file route independent of the relay and TURN node. The client
   * must check each URL against the current authority-signed room list. */
  allowNodeAttachment?: (file: ChatAttachment) => boolean
  /** Fresh local safety decision. Does not remove a participant from anybody
   * else's room or revoke their room key. Exceptions refuse the remote peer. */
  isBlocked?: (participant: string) => boolean
  transport: RelayTransport
  /** This device's own copy of the room's events: every chat log keeps and
   *  reads through it, and the authority's rekeys are kept and replayed at
   *  join, so a room a relay forgot still opens where this device left it.
   *  Everything read back is checked by the same rules as a relay's events.
   *  See `archive.ts`. */
  archive?: EventArchive
  /** Delivery receipts on every chat log this session opens: see
   *  `ChatLogOptions.receipts`. */
  receipts?: DeliveryReceiptHooks
  /** Told of every message any of this session's chat logs accepts: see
   *  `ChatLogOptions.onAccepted`. */
  onChatAccepted?: (message: ChatMessage, d: string, log: ChatLog) => void
  secret: Uint8Array
  /** This endpoint's own key. Never the participant's. */
  deviceSk: Uint8Array
  /** Injectable clock, in unix seconds. Defaults to the real one. */
  now?: () => number
  /** `false` never publishes a call bell (kind 1464) when this device is
   *  the first on a call or the last off it. Defaults to on. */
  callBell?: boolean
  /**
   * This page session's id, published on every entry - see `RosterEntry.sid`.
   *
   * One is minted per session if none is given, which is the right default:
   * a session object is a page session, and two of them for one device key
   * are two endpoints whatever made them. Injectable so tests can name it,
   * and so a host that already has a stable per-process id can use that.
   */
  sid?: string
  /** Fresh execution at private protocol preparation, separate from relay
   * writes. Construction and synchronous channel access require an active
   * boundary too. The embedding supplies current native custody/proof checks. */
  protocol?: ProtocolExecution
  /** Builds an `RTCPeerConnectionLike` for each remote device. Omit to run
   *  the session with no media - roster, access and chat still work, but
   *  `publishTracks`/`onRemoteTrack` become no-ops. */
  factory?: PeerFactory
  /** The room's admission rule. Omit for an open room. */
  policy?: RoomPolicy
  /** This participant's kindred proof, checked against `policy` at join. */
  proof?: KindredProof
  /**
   * What to call this participant in the room. Sanitised here, so a caller
   * can pass a field straight off a form without laundering it first, and
   * sanitised again by every reader - see `sanitiseDisplayName`.
   *
   * Omit it and the entry carries no name at all, which is exactly what the
   * wire looked like before names existed.
   */
  name?: string
  /** The signed-in participant's own metadata, shared only in this room. */
  roomProfile?: RoomProfile
  /**
   * Which call signalling profile this device speaks, published on every
   * roster entry it writes and honoured per pair.
   *
   * Defaults to profile 1 - every client from before today - and the default
   * is the point: profile 2's fixed slots, reliable channel and pair health
   * are turned on by an embedding that has shipped the rest of it, and a bad
   * day is one reload away from today's behaviour. See `MeshOptions.callProfile`.
   */
  callProfile?: 1 | 2
  /** Require signed frames on every media path for this room session. */
  fleetwing?: FleetwingFactory
  /** Load the signed frame implementation when a device in my call requires it. */
  prepareFleetwing?: (join: string) => Promise<FleetwingFactory>
  /** Defer creating idle profile-1 connections. See `MeshOptions.deferIdleLegacyPeers`. */
  deferIdleLegacyPeers?: boolean
  recordingProfile?: 2 | 3 | 4
  /** Maps this app's local tracks into profile-2 fixed media slots. */
  trackRole?: RoleResolver
  /** Declare this device an automated participant on every entry it
   *  publishes. See `RosterEntry.agent`. */
  agent?: boolean
  /** Optional owner-signed disappearing-message timer state shared across conversation logs. */
  messageTimers?: RoomMessageTimers
  /** Called immediately when disappearing messages expire in any conversation log. */
  onChatExpired?: (messages: ChatMessage[]) => void
  /** Advertise only while a driver that issues request receipts is attached. */
  requestReceipts?: boolean
  /** Optional file-processing capabilities declared by this agent on presence. */
  fileCapabilities?: AgentFileCapabilities
  /** A Lightning address (`name@host`) for whoever runs this agent, published
   *  on its roster entry like the name. Self-declared, not verified. */
  zap?: string
  /** This agent's ownership proof, carried on every roster entry and chat
   *  message. Checked here against the participant; a proof that names
   *  somebody else is a setup mistake and is refused at construction. */
  owner?: AgentOwnership
  /** Upper bound on the random delay before answering a new arrival, in
   *  milliseconds. Jitter is what stops twenty devices answering the
   *  twenty-first in the same instant. Zero makes it deterministic, which
   *  is what tests want. */
  announceJitterMs?: number
  /** Presence timings. Omit for the defaults. */
  timing?: SessionTiming
  /**
   * This device's measured uplink and per-peer send bitrate, passed straight
   * to the mesh. Omit it and the room never promotes to a forwarder - see
   * `MeshOptions.uplink` for why that is the right default.
   */
  uplink?: () => { uplinkBps: number; perPeerBps: number } | null
  /**
   * Forwarders to start with, before any descriptor has been heard.
   *
   * The room's own descriptor supersedes this the moment one arrives. It
   * exists because the descriptor is an ephemeral kind, exactly like the
   * roster: a device joining later is never sent what it missed, so a room
   * that has gone quiet has no forwarder list until somebody restates one.
   */
  forwarders?: ForwarderRef[]
  /**
   * Permit a server-forwarder route only after the embedding app has installed
   * and verified its sender-attributed encoded-frame media pipeline. Omitted
   * is deliberately false: a forwarder otherwise terminates hop-by-hop WebRTC
   * encryption and can read the media it relays.
   */
  forwarderMedia?: () => boolean
  /** The concrete encoded-frame implementation that backs the capability. */
  forwarderMediaPipeline?: ForwarderMediaPipeline
  /** A forwarder pubkey or url to prefer over the deterministic ordering. */
  preferForwarder?: string
  /** How long a forwarder has to connect before the room falls back to a
   *  direct mesh. */
  forwarderTimeoutMs?: number
  /** How long one rung of the route ladder gets. See
   *  `DEFAULT_ROUTE_TIMEOUT_MS`. */
  routeTimeoutMs?: number
  /** How long the TURN rung gets. See `DEFAULT_TURN_ROUTE_TIMEOUT_MS`. */
  turnRouteTimeoutMs?: number
  /**
   * This device's standing offer to relay for the room, consulted on every
   * publish.
   *
   * A function rather than a value because the offer moves: the load figure
   * changes as pairs come and go, and the whole thing becomes null the
   * instant somebody revokes. Consulted on every heartbeat, so a stale offer
   * is at most one heartbeat old; `setAssist` shortens that to nothing when
   * it matters.
   *
   * Omit it and this device never offers, which is the right default: nothing
   * should spend a person's bandwidth because a library thought it a good
   * idea. See `assistDecision`.
   *
   * Ignored unless `relay` is also given. An offer is a promise to carry
   * somebody else's pair, and a session with no relay registry has nothing to
   * carry them with, so it never advertises one. See `RoomSession.canCarry`.
   */
  assist?: () => AssistOffer | null
  /** This device's relay registry, when it is volunteering. Handed straight
   *  to the mesh - see `MeshOptions.relay`. Without it the session cannot
   *  carry anybody, whatever `assist` says: a text-only room is built this
   *  way, and so is any room that has no call. */
  relay?: PeerRelay
  /**
   * Whether a failing pair may be routed through a member who volunteered.
   * Defaults to on. Passed to the mesh as `MeshOptions.assist`. An app that
   * cannot carry relayed media itself should turn this off, so its pairs go
   * on to a forwarder or TURN instead of waiting on a volunteer.
   */
  peerAssist?: boolean
  /** Called when this device takes on, or stops carrying, a pair. */
  onRelayStart?: (pair: RelayPair) => void
  onRelayStop?: (pair: RelayPair) => void
  /** Called when a remote device's route changes rung. */
  onRoute?: (device: string, route: RouteView) => void
  /** Something in signalling worth a line in a call's timeline, failure or
   *  not. Handed straight to the mesh - see `MeshOptions.onDiagnostic`. */
  onDiagnostic?: (event: MeshDiagnostic) => void
  /**
   * The epoch to join in. Omit for epoch 0: the room as the link gives it.
   * A keeper reopening a room it has rekeyed passes the epoch it holds; a
   * joiner never passes one, because it is told by the authority. See
   * `epoch.ts`.
   */
  epoch?: RoomEpoch
  /**
   * The epochs the room has left that this device goes on reading, with
   * their secrets and when the room left each: what it kept from its last
   * visit (`pastSecrets`), so it reads the last month of the room without
   * replaying every rekey from epoch 0, and without stalling on one sealed
   * to a seal key it has since dropped. Read only with `epoch`; anything
   * at or above it, or outside the history window (`epochsInWindow`), is
   * dropped. Epoch 0's entry stands for the room as the link gives it: its
   * secret is the room secret, whatever the entry says.
   */
  pastEpochs?: readonly LeftEpoch[]
  /**
   * The room's authority: `invitationAuthority(link.invitation)`, the root
   * inviter pinned in the link, or the authority a member's own link (version
   * 5) names beside its inviter. A rekey signed by it is followed, and a request for the current epoch is
   * addressed to it. Omit it - a legacy secret link has none - and the
   * session stays in the epoch it joined in for its whole life.
   */
  authority?: string
  /**
   * The epoch the responder that admitted this device said the room is at
   * (`RoomAdmission.epoch`). Above the epoch this session holds, it asks
   * the authority before it says anything; at or below, it announces at
   * once. Omit when nobody said, and the session waits `epochSettleMs` for
   * the rekey events a relay replays before deciding.
   */
  expectedEpoch?: number
  /** Live persistent admission requires a fresh pinned-root desk answer even
   * at epoch zero. No member grant or replay completion can release this gate. */
  requireFreshEpoch?: boolean
  admissionSignal?: AbortSignal
  /** How long to wait for replayed rekeys when `expectedEpoch` is unknown,
   *  in milliseconds. Zero in tests. */
  epochSettleMs?: number
  /** How long to wait for the authority to answer an epoch request. */
  epochRequestTimeoutMs?: number
  /**
   * Answer other members' epoch catch-up requests (kinds 20471/20472) while
   * this device is in step at an epoch above 0. Default true. A grant is
   * signed by a one-time key and tagged only with the room id and the
   * asking device, so answering ties nothing on the wire to this device.
   * See `member-epoch.ts`.
   */
  memberEpochDesk?: boolean
  /** Defaults to enabled. An embedding with no safe catch-up execution path
   * can disable it: a missing epoch then terminates the joined session.
   * `'authority'` asks the room's authority alone, never another member: for
   * a room whose root key may be held by people who were never let in, such
   * as an ask-first keeper's room, where a member's desk could hand the key
   * to any of them. The grant that admitted the device says the authority
   * answers (`OwnerApprovedRoomEpoch.desk`). */
  epochCatchUp?: boolean | 'authority'
  /** Upper bound, in milliseconds, of the random wait before this device's
   *  member desk answers, so several members do not all answer at once.
   *  Default 1500; zero in tests. */
  memberEpochJitterMs?: number
  /**
   * Called when this live session falls behind the room's epoch and nobody
   * (authority or member) answered its catch-up request (`true`), and again
   * when it is back in step or gone (`false`). While it is `true` the
   * session keeps asking on its own; what it says is under a key the room
   * has left. See `awaitingEpoch`.
   */
  onEpochWaiting?: (waiting: boolean, why: EpochWaitReason) => void
  /**
   * Somebody the room does not know asked this device's member desk for
   * the current epoch, after the room removed somebody (#207): a newcomer
   * on a group link, a member whose device the room never saw, or a
   * removed person back under a new key. They are not answered unless
   * `letIn(participant)` is called. Called again every minute while they
   * keep asking.
   */
  onUnknownAsking?: (asker: { participant: string; device: string }) => void
  /** An exclusive authority owner persists and hands off this exact transition
   * before the session moves. Failure terminates this session: reopen durable
   * state rather than minting another secret for the same epoch. The parts of
   * a split rekey are published before this is called; a part that cannot be
   * sent fails the rekey, not the session, since nothing was handed over. */
  commitRekey?: (event: Event, next: RoomEpoch, notice: RekeyNotice) => Promise<void>
  /** Called on every epoch this session moves to, with what the rekey said:
   *  the number, who was removed and by whom. Also on this session's own
   *  rekeys, when it is the authority. A current-state grant is marked
   *  `catchUp`: its cumulative removed list is not a new removal event. */
  onEpoch?: (notice: RekeyNotice) => void
  /** Called when this session jumps epochs; see `EpochGap`. */
  onEpochGap?: (gap: EpochGap) => void
  /** Called when the authority signed two different rekeys for one epoch;
   *  see `EpochConflict`. Once for each disagreeing event. */
  onEpochConflict?: (conflict: EpochConflict) => void
  /** Called when this participant was removed: a rekey named it, or the
   *  authority refused it the current epoch. The session stays where it
   *  is, which is an epoch nobody else is in any more; the caller should
   *  leave. */
  onRemoved?: (notice: { epoch: number; by?: string }) => void
  /** The room was closed by its authority. `destruct` is set when the
   *  closing rekey said the room self-destructs (fold-kit 0.9.0): every
   *  device deletes what it wrote and forgets the room. A close learned
   *  from the authority's refusal rather than the rekey says `refused` and
   *  carries the flag only when a closing rekey already held says so; a
   *  caller may look for that rekey on the relays itself. */
  onClosed?: (notice: { epoch: number; by?: string; destruct?: true; refused?: true }) => void
  /**
   * A conference room's end, in unix seconds: the `ends` its group
   * invitation carries (`PersistentRoomAdmission.endsAt`). Every event this
   * session signs for the room - roster and farewell, chat and its
   * channels, signals, descriptors, call bells, assignments, rekeys and
   * epoch requests - carries it as a NIP-40 expiration, so relays drop the
   * room's traffic once it has ended. At or after it, `join` refuses and no
   * bell is rung. Omit for a room with no end: every event is then
   * byte-identical to one from before conference rooms existed.
   */
  /** Paired ML-KEM-768 + classical seal keys kept for this room, oldest first. */
  pqSealKeys?: readonly PqSealDecryptKey[]
  endsAt?: number
}

/**
 * The primary device: the one endpoint that can sign for the participant. It
 * mints its own credential at join and can issue credentials for the
 * participant's other devices via `issueDeviceCredential`.
 *
 * "Can sign for" rather than "holds the key", because both are primary: a
 * key generated and held here (`localIdentity`), or an external signer -
 * an extension, a bunker, a phone - where this app never sees the secret at
 * all. See `ParticipantIdentity`.
 */
export interface PrimaryRoomSessionOptions extends RoomSessionBaseOptions {
  identity: ParticipantIdentity
  credential?: never
  /**
   * A credential this device minted for itself in this room on an earlier
   * join, offered so that joining again does not wait on the signer. A
   * bunker reached over a relay can take seconds or not answer at all, and
   * a room this device was in this morning should not be lost to that. It
   * is used only when it names this room, this device and this participant
   * and has at least `RESUME_MIN_REMAINING_SECONDS` left; anything else is
   * ignored and a fresh one is minted, exactly as with none. Renewal then
   * runs from its real expiry, in the background.
   */
  resume?: DeviceCredential
  /**
   * The seal key secrets this device kept from earlier sessions in this
   * room, oldest first, as `onCredential` handed them over (see `seal.ts`).
   * Rekeys and epoch grants for this device are sealed to its seal keys,
   * not its device key, so a device reading the room again from its first
   * rekey needs every one it has used here. Keep them as the device key is
   * kept. A `resume` naming a seal key is used only when its secret is
   * among them: without it, nothing sealed to that credential would open.
   */
  sealKeys?: readonly Uint8Array[]
  /** Called with every credential this device mints for itself, at join and
   *  at each renewal, and the secrets of the classical + PQ seal keys it names. */
  onCredential?: (credential: DeviceCredential, sealSk?: Uint8Array, pqSeed?: Uint8Array) => void
  /** Required retention before a newly minted own credential can be used.
   * Resolve only after atomically retaining the exact credential and seals. */
  retainCredential?: (credential: DeviceCredential, sealSk?: Uint8Array, pqSeed?: Uint8Array) => Promise<void>
}

/**
 * A secondary device: its own key plus a room-scoped, expiring credential
 * issued elsewhere. The participant key is never present, which is what the
 * design means by "a device never holds the participant key" - a device
 * compromised here loses one room until the credential expires, not the
 * person's whole Nostr identity for ever.
 */
export interface SecondaryRoomSessionOptions extends RoomSessionBaseOptions {
  credential: DeviceCredential
  identity?: never
  resume?: never
  sealKeys?: never
  onCredential?: never
  retainCredential?: never
}

export type RoomSessionOptions = PrimaryRoomSessionOptions | SecondaryRoomSessionOptions

/** A rekey as this authority signed it, kept whole so that sending it again
 *  is sending the same thing. */
interface SignedRekey {
  readonly event: Event
  /** The events carrying the sealed copies that did not fit in `event`. */
  readonly shards: readonly Event[]
  readonly next: RoomEpoch
  readonly notice: RekeyNotice
  /** A send is out, and will decide what becomes of it. */
  sending?: boolean
  /** A relay handed it back while it was being sent. */
  heard?: boolean
}

export interface PublishOptions {
  /** Which remote participants receive the tracks. Omit for everybody.
   *  See `RoomSession.publishTracks`. */
  audience?: (participant: ParticipantView) => boolean
}

const CREDENTIAL_TTL_SECONDS = 12 * 60 * 60

/** What `join` refuses with once a conference room's end has passed. */
export const CONFERENCE_ENDED_MESSAGE = 'this conference room has ended'
const DEFAULT_ANNOUNCE_JITTER_MS = 500

/**
 * How far through its credential's life a primary device mints the next one.
 *
 * A credential is minted once, at join, and lasts twelve hours. A room that
 * stays open longer than that - a standing room with people and their agents
 * in it for days - used to lose every member at the twelve-hour mark: their
 * heartbeats still arrived, and were refused, because the credential inside
 * them had expired. So a device that can sign for its participant re-mints
 * halfway through, well before anybody's clock could disagree about whether
 * the old one is still good, and restates itself under the new one. A
 * secondary device cannot: its credential was issued by the primary, and a
 * new one is a new pairing.
 */
export const CREDENTIAL_RENEWAL_FRACTION = 0.5

/** How long to wait before trying a renewal again after a signer refused or
 *  a relay was down. Short, because the clock is running on the old one. */
const CREDENTIAL_RENEWAL_RETRY_MS = 60_000

/*
 * Renewal is due by the wall clock, and a timer alone cannot be trusted to
 * say when. Chromium, Electron and Node schedule timers on a monotonic clock
 * that can stand still while the computer is suspended (Chromium's
 * base/time/time.h: "TimeTicks may 'stand still' (e.g., if the computer is
 * suspended)"), while a credential's expiry is wall-clock time. A laptop
 * closed overnight woke with an expired credential and a renewal timer with
 * hours of awake time still to run, and every message it tried to send was
 * refused until the person rejoined. So the deadline is checked again on
 * every heartbeat, which runs within one interval of waking, and whenever
 * the embedding says the device may have slept (`checkCredential`), and a
 * send renews first when it has to (`ensureCredential`).
 */

/** How many devices' newest credentials a session holds for sealing to. */
const MAX_NEWEST_CREDENTIALS = 1_024
/** How many seal key secrets a session holds: a renewal every six hours
 *  for a little over a month. Past that, an old rekey sealed to a dropped
 *  key is asked for again. */
const MAX_SEAL_KEYS = 128

/** The least life a resumed credential must have left to be used at join.
 *  Enough that a member whose clock runs a few minutes ahead does not refuse
 *  it on arrival, and that the background renewal has room for retries. */
export const RESUME_MIN_REMAINING_SECONDS = 10 * 60

function credentialExpiresAt(credential: DeviceCredential): number {
  return Number(credential.tags.find(tag => tag[0] === 'expiration')?.[1])
}

/**
 * How long a device stays in the roster after its last announcement.
 *
 * The roster is an ephemeral kind published as it happens, so presence is
 * only ever as current as the last thing a device said. Without a lapse an
 * entry is kept for ever: a laptop closed an hour ago is still listed, still
 * rendered, and still holds a `Mesh` peer connection that will never connect.
 * Comfortably more than three heartbeats, so one dropped relay message does
 * not evict a device that is plainly still here.
 *
 * 100 seconds, up from 75, so that heartbeats can later slow to one every
 * 30 seconds and still leave room for two to be lost. The lapse is the
 * reader's half and the interval the sender's: every client already out
 * there evicts at 75, so the interval only changes once readers have moved.
 * The Android client keeps the same number in `SessionTiming`.
 */
export const PRESENCE_TTL_SECONDS = 100

/** How often a device restates that it is still here. Stays at 20 seconds
 *  while clients that lapse presence at 75 are still in use; see
 *  `PRESENCE_TTL_SECONDS`. Every heartbeat is a roster event to every write
 *  relay, so this is the largest steady cost a room puts on its relays. */
export const HEARTBEAT_INTERVAL_MS = 20_000

/** How often lapsed entries are swept. */
export const SWEEP_INTERVAL_MS = 5_000

/**
 * How recently another endpoint must have been heard from for its say-so
 * about a call to count, in seconds: two heartbeats and five seconds over,
 * so one lost or late heartbeat never makes a live call look dead. A live
 * call that looked dead would be offered to nobody, and the next person to
 * press Call would start a second call beside it. Kept above two
 * `HEARTBEAT_INTERVAL_MS` (a test holds it there): if heartbeats slow, as
 * `PRESENCE_TTL_SECONDS` allows, this must grow with them.
 *
 * Presence lives for `PRESENCE_TTL_SECONDS`, and a device that vanishes
 * without a farewell (a crashed page, a phone that lost its signal) goes on
 * saying it is on its call for that long. Pressing Call in that window used
 * to join the dead call: the device sent an `answer` bell rather than a
 * `start`, the call's `since` was already old, and nobody rang. A call
 * nobody has been heard on for this long is not offered, not joined and not
 * counted when deciding which bell to ring. A device whose media connection
 * to this one is up is heard by that fact, as it is for presence.
 */
export const CALL_HEARD_SECONDS = 45

/** How long `leave()` waits for its farewell to be acknowledged. */
export const FAREWELL_BOUND_MS = 3_000

/** How long a joiner that was told nothing about the room's epoch waits for
 *  a relay to replay the rekey events before announcing. Long enough for a
 *  relay round trip; short enough not to be the slow part of joining. */
export const DEFAULT_EPOCH_SETTLE_MS = 1_500

/** How long a joiner waits for the authority to answer an epoch request. A
 *  keeper is always on; a creator's browser that is not open cannot answer,
 *  and the join fails with a reason rather than hanging. */
export const DEFAULT_EPOCH_REQUEST_TIMEOUT_MS = 20_000

/** How long a session that is behind waits before asking again, after a
 *  request nobody answered. The request itself already waited
 *  `epochRequestTimeoutMs`, so this only spaces the attempts out. */
export const EPOCH_RETRY_MS = 5_000

/**
 * Thrown by `join()` when the room has moved to an epoch this device does not
 * hold and neither the authority nor any current member answered inside
 * `epochRequestTimeoutMs`. Not a refusal: nobody said no, so trying again
 * later, once a member is online, is the remedy.
 */
/** Why a session is waiting for the room's current epoch: nobody holding
 *  it has answered, or the room answered that it does not know this
 *  participant yet and is waiting for a member to let them in (#207). */
export type EpochWaitReason = 'unanswered' | 'unknown'

export class EpochUnreachableError extends Error {
  /** True when the room answered, and the answer was that it does not know
   *  this participant yet: it has removed somebody, so a newcomer waits for
   *  a member to let them in (#207). Not a refusal; asking again is right. */
  readonly unknown: boolean
  constructor(cause?: unknown) {
    const unknown = cause instanceof EpochRefusedError && cause.refused === 'unknown'
    super(
      unknown
        ? 'this room has not let this device in yet: waiting for a member to let it in'
        : 'this room has moved to a new key, and no member could bring this device up to date',
      cause === undefined ? undefined : { cause },
    )
    this.name = 'EpochUnreachableError'
    this.unknown = unknown
  }
}

/** A pre-effect handoff may be retried in the same session. */
class CredentialRetentionError extends Error {}

/**
 * Why `RoomSession.ensureCredential` could not hand back a credential that
 * is good now. Each reason is something different for the person to do:
 *
 * - `signer-slow`: the signer has not answered yet. The request is still
 *   open, and the credential is renewed the moment it does answer.
 * - `signer`: the signer refused or failed. `cause` holds what it said.
 * - `storage`: the new credential could not be kept on this device.
 * - `cannot-renew`: this device cannot sign for its participant (a paired
 *   device, or one whose renewal belongs to another owner), so only a new
 *   credential from elsewhere lets it send again.
 * - `left`: the session has left or closed.
 */
export class CredentialRenewalError extends Error {
  readonly reason: 'signer-slow' | 'signer' | 'storage' | 'cannot-renew' | 'left'
  constructor(reason: CredentialRenewalError['reason'], message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'CredentialRenewalError'
    this.reason = reason
  }
}

/** The timings that govern presence. All of them are tunable guesses; none of
 *  them changes what is correct. Matches the Android client's `SessionTiming`. */
export interface SessionTiming {
  heartbeatIntervalMs?: number
  /** Bring just the first restatement after join or resume forward by
   * up to half an interval. Zero by default. Lapse times are unchanged. */
  heartbeatAdvanceMs?: number
  presenceTtlSeconds?: number
  sweepIntervalMs?: number
  /** How long the credential a primary device mints for itself lasts, and
   *  therefore how often it is renewed. Defaults to twelve hours. */
  credentialTtlSeconds?: number
  /** See `CALL_HEARD_SECONDS`. */
  callHeardSeconds?: number
}

/**
 * A device's presence in one room, grouped with the other devices its
 * participant has joined from.
 *
 * The whole claim of the product lives in `participants()`: a phone and a
 * laptop that belong to the same person appear as one view with the union of
 * their tracks, never as two strangers.
 */
export class RoomSession {
  readonly roomId: string
  /** This endpoint's pubkey. */
  readonly device: string
  /** The person this endpoint speaks for. On a primary device this is the
   *  identity's pubkey; on a secondary it is read off the credential,
   *  which is the only thing that could have told us. */
  readonly participant: string
  /** This page session's id, published on every entry and the second half
   *  of this session's presence identity. See `RosterEntry.sid`. */
  readonly sid: string
  /** The key this session's own entry is held under - see `presenceKey`.
   *  Another page session of the same device is a different key, and is
   *  swept, answered and remembered like any other endpoint. */
  #selfKey(): string {
    return `${this.device}|${this.sid}`
  }
  #roomKey: Uint8Array
  #opts: RoomSessionOptions
  #now: () => number
  /** The real clock in milliseconds, for chat's `sentAtMs`; none when a test fixes `now`. */
  #nowMs: (() => number) | undefined
  /** Set only on a secondary device: the credential it was handed. A primary
   *  mints a fresh one at join. */
  #credential?: DeviceCredential
  /**
   * The seal key secrets this device holds, by public key, oldest first:
   * those it was given (`sealKeys`) and those it mints. Rekeys and epoch
   * grants are sealed to them rather than to the device key, so a copy of
   * this device taken once stops reading the room once the credential it
   * caught has lapsed and the room has rekeyed. See `seal.ts`.
   */
  #sealKeys = new Map<string, Uint8Array>()
  #pqSealKeys = new Map<string, { pqSeed: Uint8Array; pqEk: Uint8Array; sealSk?: Uint8Array }>()
  #peerPqSeals = new Map<string, string>()
  #pendingCredential?: { credential: DeviceCredential; sealSk?: Uint8Array; pqSeed?: Uint8Array }
  #credentialWork?: Promise<DeviceCredential>
  #retentionWork?: Promise<void>
  #joinWork?: Promise<void>
  /**
   * The newest credential seen for each device, from the roster. Only ever
   * moves forward: a roster entry is signed by the device key, so a thief
   * holding that key can publish an entry carrying the device's older,
   * still-live credential, and must not move what rekeys and grants are
   * sealed to back onto the seal key they copied.
   */
  #newestCredentials = new Map<string, DeviceCredential>()
  /** When each device in `#newestCredentials` was last seen, in unix
   *  seconds: the newest stamp on a roster entry heard from it, never later
   *  than now. What a scheduled rekey's window is measured by. */
  #deviceSeen = new Map<string, number>()
  #entries = new Map<string, RosterEntry>()
  #spryKey?: string
  /** Spry claims of admitted devices whose participant this device blocked.
   *  A block stays on this device and is never told to anyone, so a paired
   *  owner's app registers them like anybody else (see `spryRoster`). */
  #blockedSpry = new Map<string, { row: SpryRosterEntry; seen: number }>()
  #listeners = new Set<(views: ParticipantView[]) => void>()
  #pendingRosterNotification = false
  #descriptorListeners = new Set<(descriptor: RoomDescriptor) => void>()
  #peerDescriptorListeners = new Set<() => void>()
  #peerDescriptors = new Map<string, { descriptor: RoomDescriptor; id: string }>()
  /**
   * Remote-track subscribers, held HERE rather than on the mesh.
   *
   * The mesh does not exist until `join()` builds it, so forwarding a
   * subscription straight through meant a caller who subscribed first got a
   * no-op and never heard a track again. Wiring up handlers before going on
   * the network is the natural order and the only one with no window for a
   * track to arrive unheard, so it is the session that has to remember them.
   * See the regression test in session.test.ts.
   */
  readonly #trackListeners = new Set<(t: RemoteTrack) => void>()
  readonly #annotationListeners = new Set<(annotation: RemoteAnnotation) => void>()
  readonly #relayTestListeners = new Set<(message: RemoteRelayTest) => void>()
  #unsub?: () => void
  #mesh?: Mesh
  #chat?: ChatLog
  /** Side channels opened on demand - see `channel()`. */
  readonly #channels = new Map<string, ChatLog>()
  #assignments?: AssignmentLog
  #assignmentsOpening?: Promise<AssignmentLog>
  #board?: RoomBoardLog
  #boardOpening?: Promise<RoomBoardLog>
  /** Who asked to be told when the room's board is first written to. */
  readonly #boardWatches = new Set<{ told: boolean; onActive: () => void; stop?: () => void }>()
  /** What this device is currently advertising, so an answer to a new
   *  arrival carries the same state as the announcement did. */
  #callAway = false
  #callDeclined?: CallMembership
  #declineWatch?: () => void
  readonly #ringDeclines = new Set<string>()
  #self?: { credential: DeviceCredential; tracks: TrackAdvert[]; claims: Partial<Record<SingularRole, number>>; call?: CallMembership; callJoin?: string }
  #name?: string
  #nameAt?: number
  #profile?: RoomProfile
  #profileAt = 0
  #profileSentAt = -Infinity
  readonly #roomProfiles = new Map<string, { profile: RoomProfile; at: number }>()
  /** This agent's verified ownership proof, when it has one. */
  readonly #owner?: AgentOwnership
  /** Where the current assist offer comes from. Starts as whatever the
   *  caller passed, and is replaced wholesale by `setAssist`. Always
   *  undefined when the session has no relay registry, so nothing that reads
   *  it can advertise an offer this device has no means to honour. */
  #assist?: () => AssistOffer | null
  /** At most one answer in flight: twenty devices arriving at once must
   *  produce one re-announce from us, not twenty. */
  #replyTimer?: ReturnType<typeof setTimeout>
  #heartbeatTimer?: ReturnType<typeof setInterval>
  #sweepTimer?: ReturnType<typeof setInterval>
  #renewalTimer?: ReturnType<typeof setTimeout>
  /** The renewal in flight, shared by the timer, a wake and a waiting send,
   *  so they mint and restate once between them. */
  #renewalWork?: Promise<DeviceCredential>
  /** When the last background renewal failed, in unix seconds. A heartbeat
   *  then leaves the next attempt to the retry timer rather than asking the
   *  signer again every twenty seconds. */
  #renewalFailedAt?: number
  readonly #protocolTimers?: ProtocolTimers
  #left = false
  #rekeying = false
  readonly #admissionAbort = new AbortController()
  readonly #admissionTransport: RelayTransport
  #freshEpochConfirmed = false
  /**
   * When each remote device was last HEARD from, by this device's own clock.
   *
   * Presence used to lapse on the sender's `updatedAt`, which is the
   * sender's clock. A phone whose clock ran a couple of minutes slow was
   * therefore lapsed the moment it arrived, evicted at the next sweep, its
   * peer connection closed and its tile torn down - and then re-admitted as
   * a fresh arrival on its next heartbeat, twenty seconds later, to go
   * through the whole thing again. Video that "kept dropping", on a clock
   * that was merely wrong. `updatedAt` still orders two entries from one
   * device, which is a comparison between that device's own stamps; how
   * long ago it was last heard is a question about our clock, and is
   * answered here.
   */
  readonly #seenAt = new Map<string, number>()
  /**
   * When each endpoint last said something new, on our clock, for deciding
   * whether a call it says it is on is still going - see
   * `CALL_HEARD_SECONDS`. Unlike `#seenAt`, a first sighting counts from
   * when the entry was stamped, not when it arrived: a relay replays the
   * last heartbeat of a device that died without a farewell to every new
   * subscriber, and that heartbeat is not news. A device whose clock runs
   * behind ours is judged a little early until its next heartbeat, which
   * is counted on our clock.
   */
  readonly #heardAt = new Map<string, number>()
  /** `credentialLapsed` as subscribers were last told it. */
  #lapseNoted = false
  /** Devices that said goodbye, and when. An entry stamped at or before a
   *  device's farewell is one a slower relay delivered late, and is not a
   *  return; one stamped after it is a genuine rejoin, and is an arrival
   *  again. Forgotten once the presence timeout has passed, by which point
   *  the late entry would have lapsed anyway. */
  readonly #departed = new Map<string, number>()
  #unsubDescriptor?: () => void
  /** The newest valid descriptor heard for this room. Last writer wins,
   *  ordered on `updatedAt` - see `RoomDescriptor`. */
  #descriptor?: RoomDescriptor
  /** The epoch this session is in: its secret, and the id and key
   *  everything rides under. Epoch 0 is the room itself. */
  #epochSecret: RoomEpoch
  #epoch: EpochKeys
  /** Participants removed at any epoch this session has seen. Their entries
   *  are refused whatever key they arrive under, which is belt and braces:
   *  they cannot produce one under the current key at all. */
  readonly #removed = new Set<string>()
  /** The authority's member list, from the newest rekey or grant that
   *  carried one (#207). Undefined until one has. */
  #members: ReadonlySet<string> | undefined
  /** Every participant this session has seen in the roster, at whichever
   *  epoch it was at: what the authority adds to the member list it writes,
   *  so somebody offline as it rekeys stays a member. */
  readonly #seen = new Set<string>()
  /** The epoch each device was last heard in, from a roster entry decoded under
   *  that epoch's key. Only entries of the current epoch are ever decoded, so
   *  this is the epoch the session was in when it heard the device. */
  readonly #credentialEpoch = new Map<string, number>()
  /** Participants let in from this device while the room did not know them. */
  readonly #letIn = new Set<string>()
  /** True while the room's answer is that it does not know this participant. */
  #unknownHere = false
  /** Rekeys heard for epochs ahead of this one, by epoch, until this session
   *  reaches the epoch each is sealed to. */
  readonly #pendingRekeys = new Map<number, Event>()
  readonly #rekeyShardsByPrimary = new Map<string, Event[]>()
  /** The rekey that moved this session into each recent epoch, by event
   *  id, so a different one for the same epoch is noticed whenever it
   *  arrives. */
  readonly #followed = new Map<number, string>()
  /** A rekey this authority signed for the next epoch that a relay may hold,
   *  though none said so. Until it is confirmed, or the room moves some other
   *  way, nothing else is signed for that epoch: devices that opened this one
   *  would be left behind by a second. In memory only. */
  #held?: SignedRekey
  /** The epochs this session has left, most recent last, which its logs
   *  go on reading for a while. See `ChatLog.rekey`. */
  #pastEpochs: PastEpoch[] = []
  /** When the room left each epoch this session has left, as heard, handed
   *  over or kept from a last visit: what `pastSecrets` says where no
   *  rekey out of the epoch is held to say it. */
  readonly #leftAt = new Map<number, number>()
  readonly #gaps: EpochGap[] = []
  readonly #conflicts: EpochConflict[] = []
  #unsubRekey?: () => void
  /** One epoch request in flight at a time. */
  #catchingUp?: Promise<void>
  /** The secret of every epoch this session has held, newest
   *  `MAX_MEMBER_EPOCH_CHAIN` kept, so its member desk can hand a device
   *  several epochs behind the whole chain. In memory only. */
  readonly #secrets = new Map<number, Uint8Array>()
  /** The authority's rekey into each epoch, as heard or published, for the
   *  member desk's proof chain. Kept after it is applied. */
  readonly #rekeyEvents = new Map<number, Event>()
  /** Answering other members' catch-up requests, while this device is in
   *  step at an epoch above 0. */
  #memberDesk?: { close(): void }
  /** Set by `stopMemberEpochDesk`: this device answers no member's catch-up again. */
  #memberDeskOff = false
  /** Set while this live session is behind and its last catch-up went
   *  unanswered. */
  #awaitingEpoch = false
  #awaitingWhy: EpochWaitReason = 'unanswered'
  #epochRetryTimer?: ReturnType<typeof setTimeout>
  #closed = false
  /** Set while joining when a rekey said this participant is out, or the
   *  room is closed, so `join()` can say so rather than carry on. */
  #refusedWhileJoining?: EpochRefusal
  readonly #nativeBinding: Readonly<NativeSessionBinding> | undefined
  #nativeRevoked = false
  #nativeDiscard?: () => void

  constructor(opts: RoomSessionOptions) {
    const native = consumeNativeSessionBinding(opts)
    this.#nativeBinding = native
    let allocatedRoomKey: Uint8Array | undefined, allocatedEpochKey: Uint8Array | undefined
    try {
    if (native && new.target !== RoomSession) throw new Error('native Session cannot be subclassed')
    opts.protocol?.check('session-construction')
    if (opts.requireFreshEpoch && !opts.authority) throw new Error('fresh epoch admission needs a pinned authority')
    this.#admissionTransport = opts.transport
    if (opts.requireFreshEpoch) {
      const raw = opts.transport
      opts = { ...opts, transport: {
        publish: event => {
          if (!this.#freshEpochConfirmed || this.#left) return Promise.reject(new Error('room authority has not confirmed admission'))
          return raw.publish(event)
        },
        subscribe: (filters, onEvent, onEose) => raw.subscribe(filters, onEvent, onEose),
        close: () => raw.close(),
        ...(raw.rekey ? { rekey: (key: Uint8Array) => raw.rekey!(key) } : {}),
        ...(raw.describe ? { describe: () => raw.describe!() } : {}),
        ...(raw.setRelays ? { setRelays: (entries: Parameters<NonNullable<RelayTransport['setRelays']>>[0]) => raw.setRelays!(entries) } : {}),
      } }
    }
    const { roomId, roomKey } = deriveRoom(opts.secret)
    allocatedRoomKey = roomKey
    if (opts.node) {
      const node = readNodeRoom(opts.node.event, (opts.now ?? (() => Math.floor(Date.now() / 1000)))(), opts.authority)
      if (!node || node.room !== roomId || opts.authority !== node.authority || opts.endsAt !== undefined && opts.endsAt !== node.endsAt) throw new Error('Node room policy does not match this room')
      assertNodeRoomTransport(this.#admissionTransport, node, getPublicKey(opts.deviceSk))
      if (opts.factory) assertNodeCallFactory(opts.factory, node, getPublicKey(opts.deviceSk))
      if (opts.relay || opts.assist || opts.forwarders?.length || opts.forwarderMedia || opts.forwarderMediaPipeline || opts.preferForwarder || opts.uplink || opts.peerAssist === true) throw new Error('Node rooms use only their own call relay')
      opts = { ...opts, node, endsAt: node.endsAt, peerAssist: false }
    }
    this.roomId = roomId
    this.#roomKey = roomKey
    this.#opts = opts
    for (const sk of opts.identity ? opts.sealKeys ?? [] : []) this.#keepSealKey(sk)
    for (const entry of opts.pqSealKeys ?? []) this.#keepPqSealKey(entry)
    this.#epochSecret = opts.epoch && opts.epoch.epoch > 0 ? opts.epoch : { epoch: 0, secret: opts.secret }
    this.#epoch = deriveEpoch(this.#epochSecret)
    allocatedEpochKey = this.#epoch.key
    if (this.#epochSecret.epoch > 0) this.#keepSecret(this.#epochSecret)
    if (opts.forwarderMediaPipeline && !opts.forwarderMediaPipeline.rekey(this.#epoch.key.slice())) {
      throw new Error('forwarder media pipeline could not install the room epoch key')
    }
    // A transport that derives from the epoch key is told it before
    // anything is subscribed or published through it. See `quiet.ts`.
    opts.transport.rekey?.(this.#epoch.key.slice())
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    this.#nowMs = opts.now ? undefined : Date.now
    if (this.#epochSecret.epoch > 0) this.#seedPast(opts.pastEpochs ?? [])
    this.device = getPublicKey(opts.deviceSk)
    this.sid = sanitiseSid(opts.sid) ?? newSid()
    this.#name = sanitiseDisplayName(opts.name)
    this.#nameAt = this.#name ? this.#nameClock() : undefined
    this.#assist = opts.relay ? opts.assist : undefined

    const participant = opts.identity ? normaliseHex(opts.identity.pubkey) : undefined
    if (opts.owner) {
      const proof = normaliseAgentOwnership(opts.owner)
      const agent = participant ?? verifyDeviceCredential(opts.credential!, { roomId, now: this.#now() })
      const named = typeof agent === 'string' ? agent : agent.ok ? agent.participant : ''
      const verdict = proof ? inspectAgentOwnershipSignature(proof, { agent: named, now: this.#now() }) : { ok: false as const, reason: 'malformed' }
      if (!proof || !verdict.ok) throw new Error(`ownership proof rejected: ${verdict.ok ? 'malformed' : verdict.reason}`)
      this.#owner = proof
    }

    if (opts.identity) {
      // A pubkey handed over by an external signer is a hex string off a
      // boundary like any other - canonicalise it here so every later
      // comparison against a roster entry or a credential is correct by
      // construction. See `hex.ts`'s `normaliseHex`.
      this.participant = normaliseHex(opts.identity.pubkey)
      this.#initialRoomProfile(opts.roomProfile)
      if (opts.protocol?.onSuspend && opts.protocol.task) this.#protocolTimers = new ProtocolTimers(opts.protocol)
      if (native) native.attach(this.#nativeView())
      return
    }

    // Fail here rather than at join: a credential for the wrong room, the
    // wrong device or a lapsed window is a setup mistake, and the session has
    // no identity to operate under until it is fixed.
    const verdict = verifyDeviceCredential(opts.credential, { roomId, now: this.#now() })
    if (!verdict.ok) throw new Error(`device credential rejected: ${verdict.reason}`)
    if (verdict.device !== this.device) throw new Error('device credential names a different device')
    this.participant = verdict.participant
    this.#initialRoomProfile(opts.roomProfile)
    this.#credential = opts.credential
    if (opts.protocol?.onSuspend && opts.protocol.task) this.#protocolTimers = new ProtocolTimers(opts.protocol)
    if (native) throw new Error('native Session requires retained participant custody')
    } catch (error) {
      if (native) {
        this.#nativeRevoked = true; this.#nativeDiscard?.(); this.#protocolTimers?.close()
        for (const key of this.#sealKeys.values()) key.fill(0)
        this.#sealKeys.clear(); this.#wipePqSealKeys(); allocatedRoomKey?.fill(0); allocatedEpochKey?.fill(0)
        native.revoke()
      }
      throw error
    }
  }

  /** Only the exact one-shot native construction cell receives these closures.
   * The returned plans are opaque and have no public Session entry point. */
  #nativeView(): NativeSessionView {
    type Self = { credential: DeviceCredential; tracks: TrackAdvert[]; claims: Partial<Record<SingularRole, number>>; call?: CallMembership; callJoin?: string }
    type Prepared = {
      readonly candidate: NativeSessionCandidate
      readonly credential: DeviceCredential
      readonly self: Self
      readonly oldSelf: Self
      readonly epoch: EpochKeys
      readonly opts: RoomSessionOptions
      readonly nextOpts: RoomSessionOptions
      readonly chats: readonly [ChatLog, ReturnType<typeof nativeChatView>][]
      readonly channels: readonly [string, ChatLog][]
      readonly oldSeals: readonly [string, Uint8Array][]
      readonly seals: Map<string, Uint8Array>
      readonly newest: Map<string, DeviceCredential>
      readonly seen: Map<string, number>
      readonly oldNewest: readonly [string, DeviceCredential][]
      readonly oldSeen: readonly [string, number][]
      used: boolean
    }
    const plans = new WeakMap<object, Prepared>()
    let pending: Prepared | undefined
    const checkLive = () => {
      if (this.#nativeRevoked || this.#left || this.#closed || this.#ended() || this.#admissionAbort.signal.aborted ||
          !this.#self || !this.#chat || this.#credentialWork || this.#retentionWork || this.#pendingCredential) throw new Error('native Session is unavailable')
      this.#opts.protocol!.check('credential-lifecycle-transition')
    }
    const wipe = (data: Prepared) => { for (const key of data.seals.values()) key.fill(0); data.seals.clear() }
    this.#nativeDiscard = () => { if (pending) { pending.used = true; wipe(pending); pending = undefined } }
    const dataFor = (plan: NativeSessionPlan) => {
      const data = plans.get(plan)
      if (!data || data.used || pending !== data) throw new Error('native Session plan is spent or foreign')
      return data
    }
    const check = (data: Prepared, native = true) => {
      if (native) checkLive()
      else if (this.#nativeRevoked || this.#left || this.#closed || this.#admissionAbort.signal.aborted) throw new Error('native Session revoked')
      if (this.#self !== data.oldSelf || this.#epoch !== data.epoch || this.#opts !== data.opts ||
          this.#self.credential.id !== data.candidate.predecessor || this.#channels.size !== data.channels.length ||
          data.channels.some(([name, log]) => this.#channels.get(name) !== log) || this.#sealKeys.size !== data.oldSeals.length ||
          data.oldSeals.some(([name, key]) => this.#sealKeys.get(name) !== key) || this.#newestCredentials.size !== data.oldNewest.length ||
          data.oldNewest.some(([name, value]) => this.#newestCredentials.get(name) !== value) || this.#deviceSeen.size !== data.oldSeen.length ||
          data.oldSeen.some(([name, value]) => this.#deviceSeen.get(name) !== value)) throw new Error('native Session changed after preparation')
      for (const [log, view] of data.chats) { if (log !== this.#chat && !data.channels.some(([, value]) => value === log)) throw new Error('native conversation changed'); view.check(data.candidate.predecessor) }
    }
    return Object.freeze({
      snapshot: () => {
        checkLive()
        return Object.freeze({ credential: structuredClone(this.#self!.credential), epoch: this.#epochSecret.epoch,
          epochId: this.#epoch.id, seals: Object.freeze([...this.#sealKeys.keys()]) })
      },
      prepare: (candidate: NativeSessionCandidate): NativeSessionPlan => {
        checkLive(); candidate.checkPreparation()
        if (pending || !/^[0-9a-f]{64}$/.test(candidate.operation) || !candidate.root ||
            candidate.predecessor !== this.#self!.credential.id || candidate.sealKeys.length < 1 || candidate.sealKeys.length > MAX_SEAL_KEYS) throw new Error('invalid native Session candidate')
        const credential = structuredClone(candidate.credential), verdict = verifyDeviceCredential(credential, { roomId: this.roomId, now: this.#now() })
        if (!verdict.ok || verdict.device !== this.device || verdict.participant !== this.participant || credential.id === candidate.predecessor ||
            credentialExpiresAt(credential) <= credentialExpiresAt(this.#self!.credential) || credential.created_at <= this.#self!.credential.created_at) throw new Error('invalid native successor credential')
        Object.freeze(credential.tags.map(tag => Object.freeze(tag))); Object.freeze(credential.tags); Object.freeze(credential)
        const seals = new Map<string, Uint8Array>()
        try {
          for (const key of candidate.sealKeys) {
            const copy = Uint8Array.prototype.slice.call(key), name = getPublicKey(copy)
            if (seals.has(name)) { copy.fill(0); throw new Error('duplicate native seal') }
            seals.set(name, copy)
          }
          if (!seals.has(credentialSeal(credential)!)) throw new Error('missing native current seal')
          const channels = [...this.#channels], logs = [this.#chat!, ...channels.map(([, log]) => log)]
          const chats = logs.map(log => [log, nativeChatView(log)] as [ChatLog, ReturnType<typeof nativeChatView>])
          for (const [, view] of chats) view.check(candidate.predecessor)
          const newest = new Map(this.#newestCredentials), seen = new Map(this.#deviceSeen)
          newest.delete(this.device); newest.set(this.device, credential)
          if (newest.size > MAX_NEWEST_CREDENTIALS) { const first = newest.keys().next().value!; newest.delete(first); seen.delete(first) }
          const data: Prepared = { candidate: Object.freeze({ ...candidate }), credential, self: { ...this.#self!, credential },
            oldSelf: this.#self!, epoch: this.#epoch, opts: this.#opts,
            nextOpts: { ...this.#opts, resume: credential, sealKeys: [...seals.values()] } as RoomSessionOptions,
            channels, chats, oldSeals: [...this.#sealKeys], seals, newest, seen,
            oldNewest: [...this.#newestCredentials], oldSeen: [...this.#deviceSeen], used: false }
          const plan = Object.freeze({}) as NativeSessionPlan
          plans.set(plan, data); pending = data; return plan
        } catch (error) { for (const key of seals.values()) key.fill(0); seals.clear(); throw error }
      },
      check: (plan: NativeSessionPlan) => { const data = dataFor(plan); data.candidate.checkPreparation(); check(data) },
      apply: (plan: NativeSessionPlan) => {
        const data = dataFor(plan); data.candidate.checkApplication(); check(data, false)
        data.used = true; pending = undefined
        try {
          // Every validation precedes the first assignment. No callback,
          // entropy, prototype setter or await occurs across these writes.
          this.#sealKeys = data.seals
          this.#self = data.self
          this.#opts = data.nextOpts
          for (const [, view] of data.chats) view.apply(data.credential)
          this.#newestCredentials = data.newest
          this.#deviceSeen = data.seen
          for (const [, key] of data.oldSeals) key.fill(0)
          plans.delete(plan)
        } catch (error) { wipe(data); this.#nativeRevoked = true; throw error }
      },
      discard: (plan: NativeSessionPlan) => { const data = plans.get(plan); if (data && !data.used) { data.used = true; wipe(data); if (pending === data) pending = undefined }; plans.delete(plan) },
      restate: async (scope: ProtocolExecution) => {
        checkLive(); scope.check('credential-restatement'); this.#announceCredential(this.#self!.credential)
        await this.#publishEntry(true, false, this.#currentOutgoingLiveRecording(), undefined, scope)
        this.#scheduleRenewal(this.#renewalDelayMs(this.#self!.credential))
      },
      revoke: () => { this.#nativeRevoked = true; this.#nativeDiscard?.() },
    })
  }

  /**
   * Mint a room-scoped, expiring credential authorising another of this
   * participant's devices. Only a primary device can: minting needs a
   * signature from the participant, and a secondary deliberately cannot
   * produce one.
   *
   * Asynchronous because the signer may be somewhere else entirely - see
   * `ParticipantIdentity`.
   *
   * This is what a pairing flow transfers - never the participant key
   * itself. See `pairing.ts`.
   */
  async issueDeviceCredential(
    devicePubkey: string,
    ttlSeconds = CREDENTIAL_TTL_SECONDS,
  ): Promise<DeviceCredential> {
    if (normaliseHex(devicePubkey) === this.device && this.#opts.retainCredential) {
      return this.#ownCredential(ttlSeconds)
    }
    const candidate = await this.#mintCredential(devicePubkey, ttlSeconds)
    if (candidate.sealSk) {
      this.#keepSealKey(candidate.sealSk)
      candidate.sealSk.fill(0)
    }
    candidate.pqSeed?.fill(0)
    return candidate.credential
  }

  #mintCredential(devicePubkey: string, ttlSeconds: number, execution = this.#opts.protocol): Promise<{ credential: DeviceCredential; sealSk?: Uint8Array; pqSeed?: Uint8Array }> {
    let candidate: { credential: DeviceCredential; sealSk?: Uint8Array; pqSeed?: Uint8Array } | undefined
    return protocolTask(execution, 'credential-mint', async owned => {
      candidate = await this.#mintOwnedCredential(devicePubkey, ttlSeconds, owned)
      return candidate
    }).catch(error => { candidate?.sealSk?.fill(0); candidate?.pqSeed?.fill(0); throw error })
  }

  async #mintOwnedCredential(devicePubkey: string, ttlSeconds: number, execution: ProtocolExecution | undefined): Promise<{ credential: DeviceCredential; sealSk?: Uint8Array; pqSeed?: Uint8Array }> {
    const identity = this.#opts.identity
    if (!identity) throw new Error('this device cannot sign for the participant, so it cannot issue credentials')
    let seal: ReturnType<typeof generateSealKey> | undefined
    let pq: ReturnType<typeof generatePqSealKey> | undefined
    try {
      const prepare = () => {
      execution?.check('credential-preparation')
      if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted) throw new Error('room admission cancelled')
      const isOwnDevice = normaliseHex(devicePubkey) === this.device
      seal = isOwnDevice ? generateSealKey() : undefined
      pq = isOwnDevice && !smallEnvelopeNearbyTransports.has(this.#admissionTransport) ? generatePqSealKey() : undefined
      const pending = createDeviceCredential({
        identity,
        devicePubkey,
        roomId: this.roomId,
        expiresAt: this.#now() + ttlSeconds,
        ...(seal ? { seal: seal.pubkey } : {}),
        ...(pq ? { pqSeal: pq.commitment } : {}),
        now: this.#now,
      })
      void pending.catch(() => {})
      execution?.retain(pending)
      return { pending }
      }
      const prepared = execution ? await execution.run('credential-preparation', prepare) : prepare()
      const credential = await prepared.pending
      const handoff = () => {
        execution?.check('credential-handoff')
        if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted) throw new Error('room admission cancelled')
        return { credential, ...(seal ? { sealSk: seal.secretKey } : {}), ...(pq ? { pqSeed: pq.seed } : {}) }
      }
      return execution ? await execution.run('credential-handoff', handoff) : handoff()
    } catch (error) {
      seal?.secretKey.fill(0)
      pq?.seed.fill(0)
      throw error
    }
  }

  #discardPendingCredential(): void {
    this.#pendingCredential?.sealSk?.fill(0)
    this.#pendingCredential?.pqSeed?.fill(0)
    this.#pendingCredential = undefined
  }

  /** One exact candidate and one retention attempt at a time. Uncertain
   * outcomes stay private, including after expiry, until acknowledged. */
  #ownCredential(ttlSeconds = this.#credentialTtl(), execution = this.#opts.protocol): Promise<DeviceCredential> {
    if (this.#credentialWork) return this.#credentialWork
    const work = protocolTask(execution, 'credential-retention', owned => this.#retainOwnCredential(ttlSeconds, owned))
    this.#credentialWork = work
    void work.finally(() => {
      if (this.#credentialWork === work) this.#credentialWork = undefined
    }).catch(() => {})
    return work
  }

  async #retainOwnCredential(ttlSeconds: number, execution: ProtocolExecution | undefined): Promise<DeviceCredential> {
    if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted) throw new Error('room admission cancelled')
    if (!this.#pendingCredential) {
      const candidate = await this.#mintCredential(this.device, ttlSeconds, execution)
      this.#pendingCredential = candidate
    }
    const candidate = this.#pendingCredential
    // A signer may have completed after leave. Do not invoke storage or expose
    // its seal. A late signer result is never handed to storage.
    if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted) {
      this.#discardPendingCredential()
      throw new Error('room admission cancelled')
    }
    const hook = this.#opts.retainCredential
    if (hook) {
      const sealCopy = candidate.sealSk?.slice()
      const pqCopy = candidate.pqSeed?.slice()
      const credentialCopy = { ...candidate.credential, tags: candidate.credential.tags.map(tag => [...tag]) }
      // Register the handoff before invoking embedding code: even a callback
      // that closes synchronously must see the work orderly close waits for.
      const retention = Promise.resolve().then(() => {
        if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted) throw new Error('room admission cancelled')
        return hook(credentialCopy, sealCopy, pqCopy)
      })
      this.#retentionWork = retention
      try {
        await retention
      } catch (error) {
        throw new CredentialRetentionError(error instanceof Error ? error.message : 'device credential retention failed', { cause: error })
      } finally {
        sealCopy?.fill(0)
        pqCopy?.fill(0)
        if (this.#retentionWork === retention) this.#retentionWork = undefined
      }
    }
    // Acknowledgement reconciles even an expired candidate. Never check expiry
    // first and mint a replacement for a write whose outcome is still unknown.
    const credential = candidate.credential
    if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted || this.#ended()) {
      this.#discardPendingCredential()
      throw new Error('room admission cancelled')
    }
    if (credentialExpiresAt(credential) <= this.#now()) {
      this.#discardPendingCredential()
      throw new CredentialRetentionError('retained device credential expired before use')
    }
    if (candidate.sealSk) this.#keepSealKey(candidate.sealSk)
    if (candidate.pqSeed) this.#keepPqSealKey({ pqSeed: candidate.pqSeed, sealSk: candidate.sealSk })
    this.#discardPendingCredential()
    return credential
  }

  /** Hold a seal key secret, newest last, up to `MAX_SEAL_KEYS`. */
  #keepSealKey(sk: Uint8Array): void {
    let pubkey: string
    try {
      pubkey = getPublicKey(sk)
    } catch {
      return
    }
    this.#sealKeys.delete(pubkey)
    this.#sealKeys.set(pubkey, sk.slice())
    if (this.#sealKeys.size > MAX_SEAL_KEYS) {
      const [oldest, key] = this.#sealKeys.entries().next().value!
      key.fill(0)
      this.#sealKeys.delete(oldest)
    }
  }

  /** The seal key secrets this device holds, newest first: the order a
   *  reader tries them in. */
  #sealSks(): Uint8Array[] {
    this.#opts.protocol?.check('seal-key-access')
    return [...this.#sealKeys.values()].reverse()
  }

  #keepPqSealKey(entry: { pqSeed: Uint8Array; sealSk?: Uint8Array; pqEk?: Uint8Array }): void {
    if (entry.pqSeed.length !== 64) return
    let key: { ek: Uint8Array; commitment: string }
    try {
      key = pqSealFromSeed(entry.pqSeed)
    } catch {
      return
    }
    this.#pqSealKeys.delete(key.commitment)
    this.#pqSealKeys.set(key.commitment, {
      pqSeed: entry.pqSeed.slice(),
      pqEk: key.ek,
      ...(entry.sealSk && entry.sealSk.length === 32 ? { sealSk: entry.sealSk.slice() } : {}),
    })
    if (this.#pqSealKeys.size > MAX_SEAL_KEYS) {
      const [oldest, old] = this.#pqSealKeys.entries().next().value!
      old.pqSeed.fill(0)
      old.sealSk?.fill(0)
      this.#pqSealKeys.delete(oldest)
    }
  }

  #wipePqSealKeys(): void {
    for (const entry of this.#pqSealKeys.values()) {
      entry.pqSeed.fill(0)
      entry.sealSk?.fill(0)
    }
    this.#pqSealKeys.clear()
  }

  #pqSealDecryptKeys(): PqSealDecryptKey[] {
    this.#opts.protocol?.check('seal-key-access')
    return [...this.#pqSealKeys.values()].reverse().map(entry => ({
      pqSeed: entry.pqSeed,
      pqEk: entry.pqEk,
      ...(entry.sealSk ? { sealSk: entry.sealSk } : {}),
    }))
  }

  #activePqKey(): { ek: Uint8Array; ekBase64: string; commitment: string } | undefined {
    if (smallEnvelopeNearbyTransports.has(this.#admissionTransport)) return undefined
    const cred = this.#self?.credential
    if (!cred) return undefined
    const commitment = credentialPqSeal(cred)
    if (typeof commitment !== 'string') return undefined
    const stored = this.#pqSealKeys.get(commitment)
    if (!stored) return undefined
    return { ek: stored.pqEk, ekBase64: base64urlnopad.encode(stored.pqEk), commitment }
  }

  /** Remember a device's credential if it is newer than the one held. */
  #noteCredential(raw: string, credential: DeviceCredential): void {
    const device = normaliseHex(raw)
    const held = this.#newestCredentials.get(device)
    const newest = held ? newerCredential(held, credential) : credential
    if (newest === held) return
    this.#newestCredentials.delete(device)
    this.#newestCredentials.set(device, newest)
    if (this.#newestCredentials.size > MAX_NEWEST_CREDENTIALS) {
      const oldest = this.#newestCredentials.keys().next().value!
      this.#newestCredentials.delete(oldest)
      this.#deviceSeen.delete(oldest)
      this.#credentialEpoch.delete(oldest)
    }
  }

  /** Remember when a device was last seen, if later than what is held.
   *  Only for a device whose credential is held. */
  #noteSeen(raw: string, at: number): void {
    const device = normaliseHex(raw)
    if (!this.#newestCredentials.has(device) || !Number.isFinite(at)) return
    const seen = Math.min(Math.floor(at), this.#now())
    const held = this.#deviceSeen.get(device)
    if (held === undefined || seen > held) this.#deviceSeen.set(device, seen)
  }

  /**
   * Every other device seen within the history window
   * (`HISTORY_WINDOW_SECONDS`), with the newest credential held for it, who
   * it speaks for and when it was last seen, most recently seen first.
   * Online or not, removed or not: a keeper persists this so a restart
   * still knows the devices a scheduled rekey is sealed to, and filters the
   * removed itself.
   */
  recentCredentials(now: number = this.#now()): { device: string; participant: string; credential: DeviceCredential; seen: number }[] {
    const out: { device: string; participant: string; credential: DeviceCredential; seen: number }[] = []
    for (const [device, credential] of this.#newestCredentials) {
      if (device === this.device) continue
      const seen = this.#deviceSeen.get(device)
      if (seen === undefined || seen < now - HISTORY_WINDOW_SECONDS) continue
      out.push({ device, participant: normaliseHex(credential.pubkey), credential, seen })
    }
    return out.sort((a, b) => b.seen - a.seen)
  }

  /**
   * The devices of `recentCredentials` this session has heard in its CURRENT
   * epoch: a roster entry decoded under the current epoch's key, after the last
   * rekey. A device only remembered (restored from a keeper's state, or heard
   * before the room moved on) is not here until it speaks again in this epoch.
   *
   * What a keeper may act on when it hands out anything for a device (group
   * storage grants). It covers one thing: a device heard only in an earlier
   * epoch, or only remembered, is left out. A device of a current member that
   * was offline across a rekey follows it and is here once it announces.
   */
  devicesHeardThisEpoch(now: number = this.#now()): { device: string; participant: string; credential: DeviceCredential; seen: number }[] {
    return this.recentCredentials(now).filter((d) => this.#credentialEpoch.get(d.device) === this.#epoch.epoch)
  }

  /**
   * Take up the devices a keeper kept (`recentCredentials`) from before a
   * restart. Each credential is checked as it was when issued - signed,
   * for this room, naming the device - and not for having lapsed since,
   * which a device away for a fortnight's has. Anything that fails is
   * dropped. Only ever moves a device's credential forward.
   */
  rememberCredentials(devices: readonly { device: string; credential: DeviceCredential; seen: number }[]): void {
    for (const d of devices) {
      try {
        const verdict = verifyDeviceCredential(d.credential, { roomId: this.roomId, now: d.credential.created_at, acceptPerson: true })
        if (!verdict.ok || verdict.device !== normaliseHex(d.device)) continue
        this.#noteCredential(d.device, d.credential)
        this.#noteSeen(d.device, d.seen)
      } catch {
        // A malformed entry is not a device.
      }
    }
  }

  /**
   * The newest credential this session has seen for a device, from the
   * roster: what rekeys and epoch grants for it are sealed by. A keeper's
   * epoch desk takes it as `credentialFor`.
   */
  credentialFor(device: string): DeviceCredential | undefined {
    return this.#newestCredentials.get(normaliseHex(device))
  }

  /** Verified canonical ML-KEM-768 encapsulation key for `device` (bound to its
   *  newest credential's `pqseal` tag), or undefined when absent/uncommitted. */
  pqSealFor(device: string): string | undefined {
    const key = normaliseHex(device)
    const raw = this.#peerPqSeals.get(key)
    if (!raw) return undefined
    const cred = this.#newestCredentials.get(key)
    const ek = verifiedPqSealEk(raw, cred)
    return ek ? raw : undefined
  }

  /** Post-quantum hybrid protection status for the current ordinary room session. */
  pqProtection(): PqProtectionStatus {
    const seen = new Map<string, boolean>()
    if (this.#self && !this.#left) seen.set(this.device, this.#activePqKey() !== undefined)
    for (const entry of this.#entries.values()) {
      if (entry.left) continue
      const pq = typeof entry.pqSeal === 'string' && verifiedPqSealEk(entry.pqSeal, entry.credential) !== undefined
      const prev = seen.get(entry.device)
      seen.set(entry.device, (prev ?? false) || pq)
    }
    let pqDevices = 0
    for (const ok of seen.values()) if (ok) pqDevices++
    return {
      active: pqDevices > 0 && this.#activePqKey() !== undefined,
      pqDevices,
      totalDevices: seen.size,
      backend: pqBackend(),
    }
  }

  join(tracks: TrackAdvert[], claims: Partial<Record<SingularRole, number>>): Promise<void> {
    if (this.#joinWork) return this.#joinWork
    if (this.#self) return Promise.reject(new Error('room already joined'))
    const work = protocolTask(this.#opts.protocol, 'session-join', execution => this.#joinWithAdmission(tracks, claims, execution))
    this.#joinWork = work
    this.#opts.protocol?.retain(work)
    void work.finally(() => {
      if (this.#joinWork === work) this.#joinWork = undefined
    }).catch(() => {})
    return work
  }

  async #joinWithAdmission(tracks: TrackAdvert[], claims: Partial<Record<SingularRole, number>>, execution = this.#opts.protocol): Promise<void> {
    if (!this.#opts.requireFreshEpoch) return this.#join(tracks, claims, execution)
    const signal = this.#opts.admissionSignal
    const cancel = () => { void this.leave() }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      await this.#join(tracks, claims, execution)
      if (this.#left || signal?.aborted) throw new Error('room admission cancelled')
    } catch (error) {
      // No room effects have started: keep an uncertain exact candidate for
      // retry, or allow a replacement after acknowledged expiry. Authority
      // failures after adoption still close everything as before.
      if (!(error instanceof CredentialRetentionError) || this.#self || this.#left || signal?.aborted) await this.leave()
      throw error
    }
    finally { signal?.removeEventListener('abort', cancel) }
  }

  async #join(tracks: TrackAdvert[], claims: Partial<Record<SingularRole, number>>, execution = this.#opts.protocol): Promise<void> {
    if (this.#left || this.#opts.admissionSignal?.aborted) throw new Error('room admission cancelled')
    if (this.#ended()) throw new Error(CONFERENCE_ENDED_MESSAGE)
    if (this.#opts.policy) {
      const verdict = evaluateAccess(this.#opts.policy, this.participant, this.#opts.proof, this.#now(), this.roomId)
      if (!verdict.admitted) throw new Error(verdict.reason)
      // The same courtesy for the agent rule: an agent with no proof will
      // be refused by everybody, so it is told now. Whether its principal
      // is here cannot be known before the roster is read.
      if (this.#opts.policy.agents === 'owned-by-members' && this.#opts.agent === true && !this.#ownerToCarry()) {
        throw new Error('this room admits only agents whose principal is a member, and this agent carries no ownership proof')
      }
    }

    const device = this.device
    // A secondary device uses the credential it was issued; only a primary,
    // which is the only endpoint holding the participant key, can mint one,
    // and it reuses the one it minted last time while that is still good.
    const resumed = this.#resumable()
    const credential = this.#credential ?? resumed ?? (await this.#ownCredential(undefined, execution))
    if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted || this.#ended()) throw new Error('room admission cancelled')
    if (!this.#credential && !resumed) this.#announceCredential(credential)
    if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted) throw new Error('room admission cancelled')

    this.#self = { credential, tracks, claims }

    // Before anything is said: which epoch is the room in? A rekey is a
    // durable event by the public room id, so a relay replays every one
    // the moment this subscription opens, and the responder that admitted
    // this device may have said which epoch it is at. Announcing under a
    // key the room has left would show this device - its participant, its
    // name, its tracks - to exactly the people the room removed, and let
    // them connect, until the rekey was noticed. So the roster is not
    // subscribed, and nothing is published, until this has settled.
    if (this.#opts.authority) {
      let replayComplete!: () => void
      const replayed = new Promise<void>(resolve => { replayComplete = resolve })
      this.#unsubRekey = this.#opts.transport.subscribe(
        [{ kinds: [KINDS.ROOM_REKEY, KINDS.ROOM_REKEY_SHARD], '#d': [this.roomId], authors: [this.#opts.authority] }],
        (event) => this.#ingestRekey(event),
        replayComplete,
      )
      try {
        // The rekeys this device kept, through the same door as a relay's:
        // a relay that forgot them cannot put this device back in epoch 0.
        const [kept, keptShards] = await Promise.all([
          this.#opts.archive?.read({ kind: KINDS.ROOM_REKEY, d: this.roomId, limit: 1_000 }).catch(() => []),
          this.#opts.archive?.read({ kind: KINDS.ROOM_REKEY_SHARD, d: this.roomId, limit: 1_000 }).catch(() => []),
        ])
        for (const event of kept ?? []) this.#ingestRekey(event)
        for (const event of keptShards ?? []) this.#ingestRekey(event)
        await this.#settleEpoch(replayed, execution)
        if (this.#left || this.#opts.admissionSignal?.aborted) throw new Error('room admission cancelled')
        this.#freshEpochConfirmed = true
      } catch (err) {
        this.#unsubRekey?.()
        this.#unsubRekey = undefined
        this.#self = undefined
        throw err
      }
    }

    this.#unsub = this.#opts.transport.subscribe(
      [{ kinds: [KINDS.ROSTER], '#d': [this.#epoch.id] }],
      (event) => this.#ingest(event),
    )

    // Listening BEFORE announcing, and the order is load-bearing.
    //
    // Everybody already in the room answers an arrival by opening a
    // connection to it and offering - at once, the instant the announcement
    // reaches them. The mesh is what hears that offer, and a signal is an
    // ephemeral event: a relay delivers it to whoever is subscribed when it
    // arrives and keeps it for nobody. Building the mesh after `#publishEntry`
    // resolved meant building it after every relay had acknowledged the
    // announcement, which is a full round trip after the announcement was
    // already broadcast - and on real relays, comfortably after the first
    // offer had come and gone. On a real call over public relays the person
    // who started the room could see and hear whoever joined, and the joiner
    // saw and heard nothing, because the offer carrying the host's media had
    // been sent to a subscription that did not yet exist. The CI relay, with
    // its sub-millisecond round trip, never shows it; the regression test in
    // session.test.ts acknowledges late the way a real relay pool does.
    if (this.#opts.factory) {
      const session = this
      this.#mesh = new Mesh({
        session: this,
        // Read the same capability that is on our current roster entry.
        // Loading the signed media implementation can change it mid-call.
        get callProfile() { return session.#mediaProfile() },
        requireFleetwing: () => this.requiresFleetwing,
        fleetwing: (this.#opts.fleetwing || this.#opts.prepareFleetwing) && ((device, view) => {
          const call = this.call
          const own = this.callJoin, other = view.callJoins?.[device]
          const factory = this.#opts.fleetwing ?? this.#autoFleetwing?.factory
          if (!factory || !call || !own || !other || view.call?.id !== call.id) return
          if (!view.fleetwingDevices?.includes(device) && !(this.requiresFleetwing && view.fleetwingReadyDevices?.includes(device))) return
          if (!this.requiresFleetwing && !view.fleetwingReadyDevices?.includes(device)) return
          const epoch = this.epoch
          const binding = pairBinding(call.id, epoch, this.device, own, device, other)
          return { binding, create: stop => factory({ binding, epoch, local: this.device, remote: device, stop }) }
        }),
        deferIdleLegacyPeers: this.#opts.deferIdleLegacyPeers,
        trackRole: this.#opts.trackRole,
        factory: this.#opts.factory,
        ...(this.#opts.node ? {
          initialTier: 'turn' as const,
          callDevices: (views: readonly ParticipantView[]) => {
            const call = this.#self?.call?.id
            if (!call) return new Set<string>()
            const sids = new Map(views.flatMap(view => Object.entries(view.sids ?? {})))
            return new Set(this.#presentEntries()
              .filter(entry => entry.call?.id === call && entry.sid === sids.get(entry.device))
              .map(entry => entry.device))
          },
        } : {}),
        localDevice: device,
        localParticipant: this.participant,
        deviceSk: this.#opts.deviceSk,
        transport: this.#opts.transport,
        roomId: this.roomId,
        now: this.#now,
        uplink: this.#opts.uplink,
        forwarders: this.#opts.forwarders,
        forwarderMedia: this.#opts.forwarderMedia,
        forwarderMediaPipeline: this.#opts.forwarderMediaPipeline,
        preferForwarder: this.#opts.preferForwarder,
        forwarderTimeoutMs: this.#opts.forwarderTimeoutMs,
        routeTimeoutMs: this.#opts.routeTimeoutMs,
        turnRouteTimeoutMs: this.#opts.turnRouteTimeoutMs,
        relay: this.#opts.relay,
        assist: () => this.#opts.peerAssist !== false,
        expiresAt: this.#eventExpiration(),
        // Consent, checked at the moment of the request rather than at
        // construction: a person who has revoked stops carrying people at
        // once, and one who never opted in is never asked to start.
        offering: () => {
          try {
            return this.#assist?.() != null
          } catch {
            return false
          }
        },
        onRelayStart: this.#opts.onRelayStart,
        onRelayStop: this.#opts.onRelayStop,
        onRoute: this.#opts.onRoute,
        onDiagnostic: this.#opts.onDiagnostic,
      })

      // One subscription on the mesh, fanned out to whoever asked - including
      // everyone who asked before this mesh existed. Snapshotted so a
      // listener that unsubscribes while being called cannot disturb the
      // iteration, and a throwing listener cannot swallow the track for the
      // ones after it: a tile that fails to render must not silence the room.
      this.#mesh.onRemoteTrack((t) => {
        for (const cb of [...this.#trackListeners]) {
          try {
            cb(t)
          } catch {
            // A subscriber's problem, not the room's.
          }
        }
      })
      this.#mesh.onAnnotation((annotation) => {
        for (const cb of [...this.#annotationListeners]) {
          try {
            cb(annotation)
          } catch {
            // A drawing surface cannot disturb the room.
          }
        }
      })
      this.#mesh.onRelayTest((message) => {
        if (this.#opts.node) return
        for (const cb of [...this.#relayTestListeners]) {
          try {
            cb(message)
          } catch {
            // A relay test cannot disturb the room.
          }
        }
      })
    }

    // Subscribed after the mesh exists, so a descriptor that arrives in the
    // same tick has somewhere to go. Ephemeral, like the roster: nothing is
    // replayed to a device that subscribes later, so a room that has gone
    // quiet has no forwarder list until somebody restates one.
    this.#unsubDescriptor = this.#opts.transport.subscribe(
      [{ kinds: [KINDS.DESCRIPTOR], '#d': [this.#epoch.id] }],
      (event) => this.#ingestDescriptor(event),
    )

    try {
      await this.#publishEntry(false, false, this.#currentOutgoingLiveRecording(), undefined, execution, true)
    } catch (err) {
      // Nobody heard us, so nothing of ours may stay on the network: a mesh
      // that never joined must not answer offers, and a subscription with no
      // session behind it is a leak.
      this.#unsub?.()
      this.#unsub = undefined
      this.#unsubDescriptor?.()
      this.#unsubDescriptor = undefined
      this.#unsubRekey?.()
      this.#unsubRekey = undefined
      this.#mesh?.close()
      this.#mesh = undefined
      this.#self = undefined
      throw err
    }

    const makeChat = () => {
    this.#opts.protocol?.check('chat-construction')
    if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted) throw new Error('room admission cancelled')
    return new ChatLog({
      isBlocked: participant => this.#blocked(participant),
      transport: this.#opts.transport,
      roomId: this.roomId,
      roomKey: this.#roomKey,
      credential,
      deviceSk: this.#opts.deviceSk,
      renewCredential: () => this.ensureCredential(),
      name: this.#name,
      policy: this.#opts.policy,
      proof: this.#opts.proof,
      now: this.#now,
      ...(this.#nowMs ? { nowMs: this.#nowMs } : {}),
      ...(this.#epochRoot() ? { epoch: this.#epochRoot() } : {}),
      pastEpochs: this.#pastEpochs,
      isRemoved: participant => this.#removed.has(participant),
      isKnownDevice: pubkey => this.#entries.has(pubkey),
      ...(this.#ownerToCarry() ? { owner: this.#ownerToCarry() } : {}),
      ...(this.#ownerClaimToCarry() ? { ownerClaim: this.#ownerClaimToCarry() } : {}),
      ...(this.#opts.archive ? { archive: this.#opts.archive } : {}),
      ...(this.#opts.receipts ? { receipts: this.#opts.receipts } : {}),
      ...(this.#opts.onChatAccepted ? { onAccepted: this.#opts.onChatAccepted } : {}),
      ...(this.#opts.messageTimers ? { messageTimers: this.#opts.messageTimers } : {}),
      ...(this.#opts.onChatExpired ? { onExpired: this.#opts.onChatExpired } : {}),
      expiresAt: this.#eventExpiration(),
      ...(this.#opts.node && !this.#opts.node.existing ? { files: this.#opts.allowNodeAttachment ?? 'off' as const } : {}),
      protocol: this.#opts.protocol,
    })
    }
    this.#chat = execution ? await execution.run('chat-construction', makeChat) : makeChat()

    // Presence is live state, so it has to be restated and it has to lapse -
    // see `PRESENCE_TTL_SECONDS`. Both timers are unreferenced where the
    // runtime allows it, because a library keeping a Node process alive after
    // its caller has finished is a bug in the library.
    this.#startHeartbeat()
    if (this.#protocolTimers) {
      const interval = this.#opts.timing?.sweepIntervalMs ?? SWEEP_INTERVAL_MS
      this.#protocolTimers.schedule('sweep', interval, () => {
        if (this.#left) return
        const evicted = this.#evictLapsed()
        if (this.#noteLapse() || evicted) this.#notify()
      }, interval)
    } else {
      this.#sweepTimer = this.#every(this.#opts.timing?.sweepIntervalMs ?? SWEEP_INTERVAL_MS, () => {
        const evicted = this.#evictLapsed()
        if (this.#noteLapse() || evicted) this.#notify()
      })
    }
    if (this.#opts.identity) this.#scheduleRenewal(this.#renewalDelayMs(credential))
    this.#openMemberDesk()
  }

  /** A conference room whose end has come. Never true for a room with no
   *  end. */
  #ended(): boolean {
    return this.#opts.endsAt !== undefined && this.#now() >= this.#opts.endsAt
  }

  /** An admitted device must stop when its own room grant ends too. */
  #ensureLocalAccess(now: number): boolean {
    if (!this.#self || !this.#opts.policy ||
      evaluateAccess(this.#opts.policy, this.participant, this.#opts.proof, now, this.roomId).admitted) return true
    // Nothing further may be published on this grant, including a farewell
    // or call bell. Leave through the ordinary teardown without either.
    this.#self = undefined
    void this.leave()
    return false
  }

  /** The conference room's end, in unix seconds, or undefined for a room
   *  that runs until somebody ends it. */
  get endsAt(): number | undefined {
    return this.#opts.endsAt
  }

  #eventExpiration(createdAt?: number): ExpirationDeadline | undefined {
    if (!this.#opts.node || this.#opts.node.existing) return this.#opts.endsAt
    const deadline = rollingNodeExpiry(this.#now, this.#opts.endsAt)
    return createdAt === undefined ? deadline : expiryForEvent(deadline, createdAt)
  }

  #credentialTtl(): number {
    return this.#opts.timing?.credentialTtlSeconds ?? CREDENTIAL_TTL_SECONDS
  }

  /** The offered `resume` credential, if it is one this device may present
   *  here and now. Never throws: a stale or foreign one just means minting. */
  #resumable(): DeviceCredential | undefined {
    const resume = this.#opts.identity ? this.#opts.resume : undefined
    if (!resume) return undefined
    try {
      const now = this.#now()
      const verdict = verifyDeviceCredential(resume, { roomId: this.roomId, now })
      if (!verdict.ok || verdict.device !== this.device || normaliseHex(verdict.participant) !== this.participant) return undefined
      // A seal key with no secret to go with it: everything sealed to this
      // credential would be unreadable here until the next renewal.
      const seal = credentialSeal(resume)
      if (typeof seal === 'string' && !this.#sealKeys.has(seal)) return undefined
      const pq = credentialPqSeal(resume)
      if (typeof pq === 'string' && !this.#pqSealKeys.has(pq)) return undefined
      const expiresAt = credentialExpiresAt(resume)
      return Number.isFinite(expiresAt) && expiresAt - now >= RESUME_MIN_REMAINING_SECONDS ? resume : undefined
    } catch {
      return undefined
    }
  }

  /** When to mint the next credential: at the same point in its life a
   *  fresh one would be renewed, which for a resumed one may be now. */
  #renewalDelayMs(credential: DeviceCredential): number {
    const ttl = this.#credentialTtl()
    const renewAt = this.#renewAt(credential)
    if (!Number.isFinite(renewAt)) return ttl * CREDENTIAL_RENEWAL_FRACTION * 1000
    return Math.max(0, (renewAt - this.#now()) * 1000)
  }

  /** The wall-clock second at which `credential` is due to be renewed. */
  #renewAt(credential: DeviceCredential): number {
    return credentialExpiresAt(credential) - this.#credentialTtl() * (1 - CREDENTIAL_RENEWAL_FRACTION)
  }

  /** Whether this session renews its own credential here, rather than an
   *  issuing device or a native owner doing it elsewhere. */
  #renewsHere(): boolean {
    return !!this.#opts.identity && !this.#nativeBinding
  }

  #announceCredential(credential: DeviceCredential): void {
    const seal = credentialSeal(credential)
    const sk = typeof seal === 'string' ? this.#sealKeys.get(seal)?.slice() : undefined
    const pqCommit = credentialPqSeal(credential)
    const pqSeed = typeof pqCommit === 'string' ? this.#pqSealKeys.get(pqCommit)?.pqSeed.slice() : undefined
    try {
      this.#opts.onCredential?.(credential, sk, pqSeed)
    } catch {
      // Keeping it is the embedding's convenience; the room does not wait on it.
    }
  }

  /** The proof this device puts on what it publishes: only when it says it
   *  is an agent, because a proof is a statement about one. */
  #ownerToCarry(): AgentOwnership | undefined {
    return this.#opts.agent === true && this.#owner && verifyAgentOwnership(this.#owner, { agent: this.participant, now: this.#now() }).ok ? this.#owner : undefined
  }

  #ownerClaimToCarry(): AgentOwnership | undefined {
    return this.#opts.agent === true && this.#owner && !this.#ownerToCarry()
      && inspectAgentOwnershipSignature(this.#owner, { agent: this.participant, now: this.#now() }).ok ? this.#owner : undefined
  }

  /** Whether a participant is in this session's roster, as the agent rule
   *  asks. This session's own participant is, whatever the roster says. */
  #isMember(participant: string): boolean {
    if (participant === this.participant) return true
    if (this.#blocked(participant)) return false
    for (const entry of this.#entries.values()) if (entry.participant === participant) return true
    return false
  }

  // -------------------------------------------------------------------------
  // Epochs. See `epoch.ts` for what one is and why.
  // -------------------------------------------------------------------------

  /** The epoch this session is in. */
  get epoch(): number {
    return this.#epoch.epoch
  }

  /**
   * The words this device and `participant` say to each other to check they
   * are looking at the same pair of keys. See `verification.ts` for what
   * this does and does not prove.
   *
   * A method rather than a `roomKey` getter on purpose: the room key is the
   * room, and handing it out so a caller can derive three words would be a
   * poor trade. The session already holds it and already knows which epoch
   * it is in, so it derives them here and the key stays put.
   */
  verificationWords(participant: string): { mine: string; theirs: string } {
    const words = verificationWords(this.#roomKey, this.participant, participant)
    return { mine: words[this.participant.toLowerCase()]!, theirs: words[participant.toLowerCase()]! }
  }

  /** Participants removed from this room, at any epoch this session saw. */
  get removed(): ReadonlySet<string> {
    return this.#removed
  }

  /**
   * When the authority rekeyed the room into `epoch`, in unix seconds: the
   * signed `created_at` of the rekey this session heard or published, or
   * undefined when it holds none for that epoch (it was admitted later, or
   * the epoch is too far back to keep). What a reader uses to discount
   * anything stamped after the room had left the epoch before it; see
   * `room-name.ts`.
   */
  rekeyedAt(epoch: number): number | undefined {
    return this.#rekeyEvents.get(epoch)?.created_at
  }

  /**
   * The epochs this session has left and still reads, with their secrets
   * and when the room left each: those inside the history window
   * (`epochsInWindow`), newest first, at most `MAX_HISTORY_EPOCHS`. When
   * the room left an epoch is the rekey out of it this session holds,
   * else what a grant or `pastEpochs` said. Epoch 0 is among them while it
   * is in the window, with the room secret, which an authority's grant
   * never carries (`hostRoomEpoch` leaves it out). What a keeper's desk
   * hands every device it brings up to date, and what a device keeps to
   * open the room again as `pastEpochs`.
   */
  pastSecrets(): LeftEpoch[] {
    this.#opts.protocol?.check('epoch-key-access')
    const current = this.#epoch.epoch
    const left: LeftEpoch[] = []
    const leftAt = (epoch: number) => this.rekeyedAt(epoch + 1) ?? this.#leftAt.get(epoch)
    const zero = leftAt(0)
    if (current > 0 && zero !== undefined) left.push({ epoch: 0, secret: this.#opts.secret.slice(), leftAt: zero })
    for (const [epoch, secret] of this.#secrets) {
      const at = epoch < current ? leftAt(epoch) : undefined
      if (at !== undefined) left.push({ epoch, secret: secret.slice(), leftAt: at })
    }
    return epochsInWindow(left, this.#now())
  }

  /**
   * Every chat stream this device may have written in: the main chat, the
   * control and assignment channels and each channel this session opened,
   * in epoch 0, the current epoch and each left epoch it still reads. What a
   * device reads back to take its own chat envelope 2 messages back (see
   * `deleteSignedEvents`'s `chat`), since no `authors` query finds them.
   */
  chatStreams(): ChatStream[] {
    this.#opts.protocol?.check('epoch-key-access')
    const room = deriveRoom(this.#opts.secret)
    const roots: EpochRoot[] = [{ id: room.roomId, key: room.roomKey }, { id: this.#epoch.id, key: this.#epoch.key }]
    for (const left of this.pastSecrets()) {
      const keys = deriveEpoch(left)
      roots.push({ id: keys.id, key: keys.key })
    }
    return chatStreamsOf(roots, [undefined, CONTROL_CHANNEL, ASSIGNMENT_CHANNEL, ...this.#channels.keys()])
  }

  /** True once the room's authority closed it. */
  get closed(): boolean {
    return this.#closed
  }

  /** True while this session knows the room has moved past its epoch and
   *  nobody has yet answered its request for the new one. It keeps asking;
   *  see `onEpochWaiting`. */
  get awaitingEpoch(): boolean {
    return this.#awaitingEpoch
  }

  /**
   * Whether the room knows this participant, once it has removed somebody
   * (#207): on the authority's latest member list, in this room's roster,
   * or let in from this device. What this device's member desk asks before
   * handing the room's key to anybody, and what a keeper's desk asks too.
   */
  knows(participant: string): boolean {
    const p = normaliseHex(participant)
    if (this.#removed.has(p)) return false
    if (p === this.participant || this.#members?.has(p) || this.#letIn.has(p)) return true
    for (const entry of this.#entries.values()) if (entry.participant === p) return true
    return false
  }

  /** Seed who the room knows from what was kept: a keeper reopening a
   *  room from its state, so the members it had seen before a restart are
   *  still on the list its next rekey writes, and still known to its desk. */
  rememberMembers(participants: readonly string[]): void {
    const merged = new Set(this.#members ?? [])
    for (const raw of participants) {
      const p = normaliseHex(raw)
      if (!this.#removed.has(p)) merged.add(p)
    }
    this.#members = merged
  }

  /** Let a participant the room does not know in from this device: its
   *  member desk answers their next ask. Not for a removed participant. */
  letIn(participant: string): void {
    const p = normaliseHex(participant)
    if (this.#removed.has(p)) return
    this.#letIn.add(p)
  }

  /**
   * The member list this session would write into a rekey: the authority's
   * last list, everybody seen in the roster, everybody let in, and this
   * participant, less the removed. Cumulative on purpose: a member who is
   * offline as the room rekeys is still a member.
   */
  memberList(): string[] {
    const out = new Set<string>([...(this.#members ?? []), ...this.#seen, ...this.#letIn, this.participant])
    for (const p of this.#removed) out.delete(p)
    return [...out].sort()
  }

  /**
   * Mark participants removed without a rekey: what a keeper reopening a
   * room from its state does, so the people it removed last week are
   * refused before the roster has said a word. Entries already held for
   * them go now.
   */
  forgetParticipants(participants: readonly string[]): void {
    let changed = false
    for (const raw of participants) {
      const p = normaliseHex(raw)
      this.#removed.add(p)
      for (const [device, entry] of this.#entries) {
        if (entry.participant !== p) continue
        this.#entries.delete(device)
        this.#seenAt.delete(device)
        this.#heardAt.delete(device)
        changed = true
      }
    }
    if (changed) this.#notify()
  }

  /** The current epoch's secret. What a keeper persists and hands to a
   *  member that asks; nothing else should want it. */
  currentEpoch(): RoomEpoch {
    this.#opts.protocol?.check('epoch-key-access')
    return { epoch: this.#epochSecret.epoch, secret: this.#epochSecret.secret.slice() }
  }

  /** The id and key the roster and chat ride under now. */
  epochKeys(): EpochKeys {
    this.#opts.protocol?.check('epoch-key-access')
    return { epoch: this.#epoch.epoch, id: this.#epoch.id, key: this.#epoch.key.slice() }
  }

  /** What the codecs are told: nothing in epoch 0, so the wire stays byte
   *  for byte what it was before epochs existed. */
  #epochRoot(): EpochRoot | undefined {
    return this.#epoch.epoch === 0 ? undefined : { id: this.#epoch.id, key: this.#epoch.key }
  }

  /**
   * Decide which epoch to announce in, before announcing. Told the room is
   * ahead, ask the authority now. Told nothing, wait for what the relay
   * replays; a rekey this device cannot read from where it stands is the
   * same instruction to ask. Told the room is where this device is, or
   * behind it, say nothing and get on.
   */
  async #settleEpoch(replayed: Promise<void>, execution = this.#opts.protocol): Promise<void> {
    if (this.#opts.requireFreshEpoch) {
      if (execution) await execution.run('epoch-replay', () => this.#drainRekeys()); else this.#drainRekeys()
      if (this.#refusedWhileJoining) throw new EpochRefusedError(this.#refusedWhileJoining)
      const floor = () => Math.max(this.#epoch.epoch, this.#opts.expectedEpoch ?? 0, ...this.#pendingRekeys.keys())
      try {
        const request = () => {
        const pending = requestFreshRootEpoch({ transport: this.#admissionTransport, roomId: this.roomId,
          authority: this.#opts.authority!, deviceSk: this.#opts.deviceSk, roomKey: this.#roomKey,
          credential: this.#self!.credential, proof: this.#opts.proof, now: this.#now, floor,
          timeoutMs: this.#opts.epochRequestTimeoutMs ?? DEFAULT_EPOCH_REQUEST_TIMEOUT_MS,
          expiresAt: this.#eventExpiration(), sealSks: () => this.#sealSks(), pqSealKeys: () => this.#pqSealDecryptKeys(),
          ...(this.#activePqKey() ? { pqSeal: this.#activePqKey()!.ek } : {}),
          signals: [this.#admissionAbort.signal, ...(this.#opts.admissionSignal ? [this.#opts.admissionSignal] : [])], protocol: execution })
        execution?.retain(pending); void pending.catch(() => {})
        return { pending }
        }
        const requested = execution ? await execution.run('epoch-request-start', request) : request()
        void requested.pending.catch(() => {})
        const grant = await (execution?.retain(requested.pending) ?? requested.pending)
        const adopt = () => {
        execution?.check('epoch-adoption')
        if (this.#left || this.#opts.admissionSignal?.aborted || grant.epoch.epoch < floor()) throw new Error('room admission changed while awaiting authority')
        if (grant.removed.includes(this.participant)) throw new EpochRefusedError('removed')
        if (grant.epoch.epoch === this.#epoch.epoch && grant.epoch.epoch > 0 &&
            deriveEpoch(grant.epoch as RoomEpoch).id !== this.#epoch.id) throw new Error('room authority returned a conflicting epoch key')
        for (const p of grant.removed) this.#removed.add(p)
        if (grant.members) this.#members = new Set(grant.members)
        if (grant.epoch.epoch > this.#epoch.epoch) this.#moveToEpoch(grant.epoch as RoomEpoch,
          { epoch: grant.epoch.epoch, removed: grant.removed, closed: false, catchUp: true, at: this.#now() }, grant.passed ?? [])
        for (const n of this.#pendingRekeys.keys()) if (n <= this.#epoch.epoch) this.#pendingRekeys.delete(n)
        }
        if (execution) await execution.run('epoch-adoption', adopt); else adopt()
      } catch (error) {
        if (error instanceof EpochRefusedError && error.refused !== 'unknown') throw error
        throw new EpochUnreachableError(error)
      }
      return
    }
    const expected = this.#opts.expectedEpoch
    if (expected === undefined) {
      const settle = this.#opts.epochSettleMs ?? DEFAULT_EPOCH_SETTLE_MS
      if (settle > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, settle)
          // The transport reports completion after all read relays replay.
          // Missing or silent relays retain the existing bounded wait.
          void replayed.then(() => { clearTimeout(timer); resolve() })
          ;(timer as unknown as { unref?: () => void }).unref?.()
        })
      }
    }
    const ask = this.#drainRekeys()
    if (this.#refusedWhileJoining) throw new EpochRefusedError(this.#refusedWhileJoining)
    if (ask || (expected !== undefined && expected > this.#epoch.epoch)) {
      try {
        await this.#catchUp()
      } catch (err) {
        if (err instanceof EpochRefusedError && err.refused !== 'unknown') throw err
        throw new EpochUnreachableError(err)
      }
    }
    if (this.#refusedWhileJoining) throw new EpochRefusedError(this.#refusedWhileJoining)
  }

  /** Whether a rekey has been heard for an epoch past this one, which this
   *  session has not yet followed. An authority does not rekey while it is:
   *  it would be signing a second rekey for an epoch already taken. */
  get behind(): boolean {
    return this.#behind()
  }

  /** Whether a rekey has been heard for an epoch past this one. */
  #behind(): boolean {
    for (const epoch of this.#pendingRekeys.keys()) if (epoch > this.#epoch.epoch) return true
    return false
  }

  #ingestRekeyShard(event: Event): void {
    if (!this.#opts.authority || !hexEquals(event.pubkey, this.#opts.authority)) return
    if (event.tags.find(t => t[0] === 'd')?.[1]?.toLowerCase() !== this.roomId) return
    const epochTag = event.tags.find(t => t[0] === 'epoch')?.[1]
    if (!epochTag || !/^[1-9][0-9]{0,6}$/.test(epochTag)) return
    const epoch = Number(epochTag)
    if (epoch <= this.#epoch.epoch) return
    const primaryId = event.tags.find(t => t[0] === 'e')?.[1]?.toLowerCase()
    const partTag = event.tags.find(t => t[0] === 'part')?.[1]
    if (!primaryId || !/^[0-9a-f]{64}$/.test(primaryId) || !partTag || !/^[1-9][0-9]{0,6}$/.test(partTag)) return
    if (!verifyEventUncached(event)) return
    this.#opts.archive?.keep(event)
    let list = this.#rekeyShardsByPrimary.get(primaryId)
    if (!list) {
      if (this.#rekeyShardsByPrimary.size >= 64) {
        const oldest = this.#rekeyShardsByPrimary.keys().next().value!
        this.#rekeyShardsByPrimary.delete(oldest)
      }
      list = []
      this.#rekeyShardsByPrimary.set(primaryId, list)
    }
    if (list.some(existing => existing.id === event.id) || list.length >= 64) return
    list.push(event)
    if (this.#unsub && this.#drainRekeys()) this.#catchUp().catch(() => {})
  }

  /** Never throws: a relay subscription handler. */
  #ingestRekey(event: Event): void {
    this.#opts.protocol?.check('rekey-ingress')
    if (!this.#opts.authority) return
    if (event.kind === KINDS.ROOM_REKEY_SHARD) {
      this.#ingestRekeyShard(event)
      return
    }
    const epoch = peekRekeyEvent(event, { roomId: this.roomId, authority: this.#opts.authority })
    if (epoch === null) return
    this.#opts.archive?.keep(event)
    // This device's own rekey, back from a relay that never said it had it.
    // Nothing is sealed to the device that signed it, so it is followed from
    // what was held, never read. While it is being sent, the send finishes it.
    const held = this.#held
    if (held && held.event.id === event.id && !this.#closed) {
      if (held.sending) held.heard = true
      else this.#adoptRekey(held)
      return
    }
    // Compared by event id, never by arrival: the authority's own copy
    // coming back from a relay is the same event and says nothing new.
    const known = this.#followed.get(epoch) ?? this.#pendingRekeys.get(epoch)?.id ?? this.#rekeyEvents.get(epoch)?.id
    if (known !== undefined && known !== event.id) {
      this.#conflict({ epoch, kept: known, other: event.id })
      return
    }
    // Kept whatever epoch it is for, applied or not: this device's member
    // desk hands these on as the proof of each secret it grants. One this
    // device applied (see `#drainRekeys`) replaces a stranger copy.
    if (!this.#rekeyEvents.has(epoch)) this.#keepRekey(epoch, event)
    if (epoch <= this.#epoch.epoch || this.#followed.get(epoch) === event.id) return
    this.#pendingRekeys.set(epoch, event)
    // During join the settle step drains; after it, every rekey is acted on
    // the moment it arrives.
    if (this.#unsub && this.#drainRekeys()) this.#catchUp().catch(() => {})
  }

  /**
   * Apply every pending rekey this device can read, in order. Returns true
   * when the authority has to be asked about what is left: a rekey sealed
   * to an epoch this device is not at, or one it can read that carries no
   * copy for it. A rekey is sealed to the epoch it leaves, so a device that
   * missed one cannot read the next either, and the authority's answer is
   * what gets it back in step.
   */
  #drainRekeys(): boolean {
    this.#opts.protocol?.check('rekey-ingress')
    if (this.#closed || this.#left) return false
    for (;;) {
      const at = this.#epoch.epoch + 1
      const next = this.#pendingRekeys.get(at)
      if (!next) return this.#behind()
      const notice = decodeRekeyEvent(next, {
        roomId: this.roomId,
        authority: this.#opts.authority!,
        current: this.#epoch,
        deviceSk: this.#opts.deviceSk,
        sealSks: this.#sealSks(),
        pqSealKeys: this.#pqSealDecryptKeys(),
      })
      // Left pending when it cannot be acted on, so the session still knows
      // it is behind (and keeps asking) until a grant moves it past it.
      if (!notice) return true
      if (!notice.closed && !notice.secret && !notice.removed.includes(this.participant)) {
        const expectedCommit = readRekeyCommit(next, {
          roomId: this.roomId,
          authority: this.#opts.authority!,
          current: this.#epoch,
        })
        const shards = this.#rekeyShardsByPrimary.get(next.id)
        if (expectedCommit && shards) {
          const pqKeys = this.#pqSealDecryptKeys()
          const sealSks = this.#sealSks()
          for (const shard of shards) {
            const opened = decodeRekeyShardEvent(shard, {
              roomId: this.roomId,
              authority: this.#opts.authority!,
              current: this.#epoch,
              deviceSk: this.#opts.deviceSk,
              sealSks,
              pqSealKeys: pqKeys,
              primaryId: next.id,
              expectedCommit,
            })
            if (opened?.secret) {
              notice.secret = opened.secret
              if (opened.sealedMode === 'pq-hybrid') notice.sealedMode = 'pq-hybrid'
              break
            }
          }
        }
      }
      if (notice.closed) {
        this.#pendingRekeys.delete(at)
        this.#closed = true
        this.#dropHeldRekey()
        this.#closeMemberDesk()
        this.#setAwaitingEpoch(false)
        if (!this.#unsub) this.#refusedWhileJoining = 'closed'
        this.#opts.onClosed?.({ epoch: notice.epoch, by: notice.by, ...(notice.destruct ? { destruct: true as const } : {}) })
        return false
      }
      if (!notice.secret) {
        if (notice.removed.includes(this.participant)) {
          this.#pendingRekeys.delete(at)
          for (const p of notice.removed) this.#removed.add(p)
          this.#closeMemberDesk()
          this.#setAwaitingEpoch(false)
          if (!this.#unsub) this.#refusedWhileJoining = 'removed'
          this.#opts.onRemoved?.({ epoch: notice.epoch, by: notice.by })
          // Whatever this device was sending must stop now, not at a heartbeat.
          this.#notify()
          return false
        }
        // Not removed, but not in the room when the authority rekeyed: a
        // device that joined between the roster it read and the event, or
        // one arriving now.
        return true
      }
      this.#pendingRekeys.delete(at)
      this.#rekeyShardsByPrimary.delete(next.id)
      this.#keepRekey(notice.epoch, next)
      this.#followed.set(notice.epoch, next.id)
      this.#moveToEpoch({ epoch: notice.epoch, secret: notice.secret }, notice)
    }
  }

  #conflict(conflict: EpochConflict): void {
    if (this.#conflicts.some((c) => c.epoch === conflict.epoch && c.other === conflict.other)) return
    this.#conflicts.push(conflict)
    try {
      this.#opts.onEpochConflict?.(conflict)
    } catch {
      // A caller's problem, not the room's.
    }
  }

  /** Every jump over epochs this session has made; see `EpochGap`. */
  epochGaps(): EpochGap[] {
    return this.#gaps.map((gap) => ({ ...gap }))
  }

  /** Every pair of disagreeing rekeys this session has heard; see
   *  `EpochConflict`. */
  epochConflicts(): EpochConflict[] {
    return this.#conflicts.map((conflict) => ({ ...conflict }))
  }

  /** Ask the authority, and the room's current members, for the current
   *  epoch. Single flight; rejects on a refusal, which `join()` surfaces and
   *  a live session reports through `onRemoved`/`onClosed`. A member's
   *  answer is checked against the authority's own signed rekeys (see
   *  `member-epoch.ts`), so it is taken on the same terms as the
   *  authority's. With `epochCatchUp: 'authority'` no member is asked. */
  #catchUp(): Promise<void> {
    if (this.#opts.epochCatchUp === false) {
      this.#setAwaitingEpoch(true)
      void this.leave().catch(() => {})
      return Promise.reject(new Error('epoch catch-up is unavailable for this session'))
    }
    if (this.#catchingUp) return this.#catchingUp
    if (this.#epochRetryTimer !== undefined) clearTimeout(this.#epochRetryTimer)
    this.#epochRetryTimer = undefined
    const from = this.#epoch.epoch
    let failed = false
    const run = async (): Promise<void> => {
      const self = this.#self
      const authority = this.#opts.authority
      if (!self || !authority || this.#closed || this.#left) return
      try {
        const members = this.#opts.epochCatchUp === 'authority' ? undefined : this.#memberSource(self.credential, authority)
        const grant = await requestRoomEpoch({
          ...(members ? { members } : {}),
          transport: this.#opts.transport,
          roomId: this.roomId,
          authority,
          deviceSk: this.#opts.deviceSk,
          roomKey: this.#roomKey,
          credential: self.credential,
          proof: this.#opts.proof,
          ...(this.#opts.node && !this.#opts.node.existing
            ? nodeEpochTiming(this.#now, this.#opts.endsAt)
            : { now: this.#now, expiresAt: this.#opts.endsAt }),
          timeoutMs: this.#opts.epochRequestTimeoutMs ?? DEFAULT_EPOCH_REQUEST_TIMEOUT_MS,
          onUnknown: () => {
            this.#unknownHere = true
          },
          sealSks: () => this.#sealSks(),
          pqSealKeys: () => this.#pqSealDecryptKeys(),
          ...(this.#activePqKey() ? { pqSeal: this.#activePqKey()!.ek } : smallEnvelopeNearbyTransports.has(this.#admissionTransport) ? {} : { pq: true }),
        })
        this.#unknownHere = false
        if (this.#left || this.#closed) return
        for (const p of grant.removed) this.#removed.add(p)
        if (grant.members) this.#members = new Set(grant.members)
        if (grant.epoch.epoch > this.#epoch.epoch) {
          const epoch = grant.epoch as RoomEpoch
          this.#moveToEpoch(epoch, { epoch: epoch.epoch, removed: grant.removed, closed: false, catchUp: true, at: this.#now() }, grant.passed ?? [])
        }
        // Anything past what the authority handed over is readable now.
        for (const epoch of [...this.#pendingRekeys.keys()]) if (epoch <= this.#epoch.epoch) this.#pendingRekeys.delete(epoch)
      } catch (err) {
        // `unknown` is the room saying it has not let this participant in
        // yet: keep asking, as when nobody answered, not a refusal.
        if (err instanceof EpochRefusedError && err.refused !== 'unknown') this.#refused(err.refused)
        else failed = true
        throw err
      }
    }
    this.#catchingUp = run().finally(() => {
      this.#catchingUp = undefined
      if (!this.#unsub || this.#left || this.#closed) return
      if (!this.#behind() || !this.#drainRekeys()) {
        this.#setAwaitingEpoch(false)
        return
      }
      // Still behind. Progress made: carry straight on. Nobody answered, or
      // the answer moved nothing: say so, and ask again in a moment.
      if (!failed && this.#epoch.epoch > from) {
        this.#catchUp().catch(() => {})
        return
      }
      this.#setAwaitingEpoch(true)
      const timer = setTimeout(() => {
        this.#epochRetryTimer = undefined
        if (this.#left || this.#closed || !this.#behind()) return
        if (this.#drainRekeys()) this.#catchUp().catch(() => {})
      }, EPOCH_RETRY_MS)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.#epochRetryTimer = timer
    })
    return this.#catchingUp
  }

  /** The member half of a catch-up: a fresh request each round, floored
   *  at the newest rekey this session has heard of. Undefined when it
   *  cannot be built (a credential that no longer verifies), which leaves
   *  the authority's answer as the only one. */
  #memberSource(credential: DeviceCredential, authority: string): MemberEpochSource | undefined {
    if (this.#opts.node && !this.#opts.node.existing) return undefined
    try {
      return memberEpochSource({
        transport: this.#opts.transport,
        roomId: this.roomId,
        authority,
        deviceSk: this.#opts.deviceSk,
        roomKey: this.#roomKey,
        credential,
        proof: this.#opts.proof,
        current: () => this.#epoch,
        removed: () => this.#removed,
        expected: () => this.#highestKnownEpoch(),
        sealSks: () => this.#sealSks(),
        pqSealKeys: () => this.#pqSealDecryptKeys(),
        ...(this.#activePqKey() ? { pqSeal: this.#activePqKey()!.ek } : smallEnvelopeNearbyTransports.has(this.#admissionTransport) ? {} : { pq: true }),
        now: this.#now,
        expiresAt: this.#eventExpiration(),
      })
    } catch {
      return undefined
    }
  }

  /** The newest epoch this session has evidence the room reached, when it
   *  is past this one. */
  #highestKnownEpoch(): number | undefined {
    const top = Math.max(this.#opts.expectedEpoch ?? 0, ...this.#pendingRekeys.keys())
    return top > this.#epoch.epoch ? top : undefined
  }

  #setAwaitingEpoch(waiting: boolean): void {
    const why: EpochWaitReason = waiting && this.#unknownHere ? 'unknown' : 'unanswered'
    if (this.#awaitingEpoch === waiting && this.#awaitingWhy === why) return
    this.#awaitingEpoch = waiting
    this.#awaitingWhy = why
    try {
      this.#opts.onEpochWaiting?.(waiting, why)
    } catch {
      // A caller's problem, not the room's.
    }
  }

  /** Take up what was kept from a last visit (`pastEpochs`): the window's
   *  secrets for the member desk and `pastSecrets`, and its streams for
   *  the logs to go on reading. */
  #seedPast(past: readonly LeftEpoch[]): void {
    const usable = past.filter((e) =>
      typeof e === 'object' && e !== null && e.epoch < this.#epochSecret.epoch &&
      (e.epoch === 0 || (e.secret instanceof Uint8Array && e.secret.length === 32)))
    const kept = epochsInWindow(usable, this.#now())
    for (const e of kept) {
      if (e.epoch > 0) this.#keepSecret(e)
      this.#leftAt.set(e.epoch, e.leftAt)
    }
    this.#pastEpochs = kept
      .slice(0, MAX_PAST_EPOCHS)
      .sort((a, b) => a.leftAt - b.leftAt)
      .map((e) => ({ ...(e.epoch > 0 ? { root: this.#rootOf(e) } : {}), leftAt: e.leftAt }))
  }

  #rootOf(epoch: RoomEpoch): EpochRoot {
    const keys = deriveEpoch(epoch)
    return { id: keys.id, key: keys.key }
  }

  #keepSecret(epoch: RoomEpoch): void {
    this.#secrets.set(epoch.epoch, epoch.secret.slice())
    for (const n of [...this.#secrets.keys()]) if (n <= epoch.epoch - MAX_MEMBER_EPOCH_CHAIN) this.#secrets.delete(n)
  }

  #keepRekey(epoch: number, event: Event): void {
    this.#rekeyEvents.set(epoch, event)
    const top = Math.max(...this.#rekeyEvents.keys())
    for (const n of [...this.#rekeyEvents.keys()]) if (n <= top - MAX_MEMBER_EPOCH_CHAIN) this.#rekeyEvents.delete(n)
  }

  /**
   * Answer other members' catch-up requests: once joined, at an epoch
   * above 0, with an authority to check rekeys against. Opened once and
   * left open while the session moves on; `current` declines to answer
   * whenever this device is not itself in step.
   */
  #openMemberDesk(): void {
    if (this.#opts.node && !this.#opts.node.existing) return
    if (this.#memberDesk || this.#opts.memberEpochDesk === false || this.#memberDeskOff) return
    if (!this.#unsub || this.#left || this.#closed || this.#epoch.epoch === 0) return
    const authority = this.#opts.authority
    if (!authority) return
    try {
      this.#memberDesk = hostMemberEpochDesk({
        transport: this.#opts.transport,
        roomId: this.roomId,
        authority,
        deviceSk: this.#opts.deviceSk,
        roomKey: this.#roomKey,
        current: () => {
          if (this.#left || this.#closed || this.#removed.has(this.participant) || this.#epoch.epoch === 0 || this.#behind()) return undefined
          return { epoch: this.#epochSecret.epoch, secret: this.#epochSecret.secret }
        },
        secretAt: (epoch) => this.#secrets.get(epoch),
        rekeyAt: (epoch) => this.#rekeyEvents.get(epoch),
        removed: () => this.#removed,
        // Once the room has removed somebody, its key goes only to people it
        // knows; anybody else is the caller's to let in (#207).
        known: (participant) => this.knows(participant),
        credentialFor: (device) => this.credentialFor(device),
        pqSealFor: (device) => this.pqSealFor(device),
        onUnknown: (request) => {
          try {
            this.#opts.onUnknownAsking?.({ participant: request.participant, device: request.device })
          } catch {
            // A caller's problem, not the room's.
          }
        },
        closed: () => this.#closed || this.#left,
        policy: this.#opts.policy,
        now: this.#now,
        ...(this.#opts.memberEpochJitterMs !== undefined ? { jitterMs: this.#opts.memberEpochJitterMs } : {}),
        expiresAt: this.#eventExpiration(),
      })
    } catch {
      // A malformed authority or key: this device simply does not answer.
    }
  }

  #closeMemberDesk(): void {
    this.#memberDesk?.close()
    this.#memberDesk = undefined
  }

  /**
   * Stop answering other members' catch-up requests, now and for the rest
   * of this session: what `memberEpochDesk: false` does from the start. For
   * a room that has changed to asking first, whose epoch-0 key went to
   * everybody who ever held its old link: a member's desk hands the key to
   * anybody holding that until somebody is removed, so only the authority's
   * desk, which asks who is known, may answer from then on.
   */
  stopMemberEpochDesk(): void {
    this.#memberDeskOff = true
    this.#closeMemberDesk()
  }

  #refused(why: EpochRefusal): void {
    if (!this.#unsub) this.#refusedWhileJoining = why
    this.#closeMemberDesk()
    this.#setAwaitingEpoch(false)
    if (why === 'closed') {
      this.#closed = true
      this.#dropHeldRekey()
      // The authority's refusal carries no self-destruct flag. The closing
      // rekey does, and a relay may already have handed it over sealed to
      // this epoch (with no copy for this device, so it was left pending):
      // read the flag off that when it is here.
      const closing = this.#pendingRekeys.get(this.#epoch.epoch + 1)
      const evidence = closing ? readRekeyEvidence(closing, { roomId: this.roomId, authority: this.#opts.authority!, previous: this.#epoch }) : null
      this.#opts.onClosed?.({ epoch: this.#epoch.epoch, refused: true, ...(evidence?.destruct ? { destruct: true as const } : {}) })
    } else {
      this.#removed.add(this.participant)
      this.#opts.onRemoved?.({ epoch: this.#epoch.epoch })
      this.#notify()
    }
  }

  /**
   * Enter an epoch: derive its id and key, drop the removed, move every
   * subscription and every log over, and restate this device under the new
   * key so everybody who followed the same rekey hears it there. Entries of
   * members who were kept are kept too, and their media with them; one that
   * never restates itself under the new key lapses on the ordinary timeout.
   */
  #moveToEpoch(next: RoomEpoch, notice: RekeyNotice, passed: readonly (RoomEpoch & { leftAt?: number })[] = []): void {
    this.#opts.protocol?.check('epoch-adoption')
    if (notice.members) this.#members = new Set(notice.members)
    const from = this.#epoch.epoch
    const left = this.#epochRoot()
    // When the room left each epoch: the authority's rekey out of it when
    // this session holds it, else what the grant said, else the notice's
    // time. A catch-up's notice is stamped when it was answered, which can
    // be days after the room moved on.
    const leftAt = (epoch: number, said?: number) => this.rekeyedAt(epoch + 1) ?? said ?? notice.at
    const fromLeftAt = leftAt(from, passed.find((e) => e.epoch === from)?.leftAt)
    this.#leftAt.set(from, fromLeftAt)
    // The epochs a grant carried between this one and `next`: a member's,
    // each proven by the authority's rekey after it, or the authority's
    // own window. Read from now on like any epoch this session left, and
    // kept so this device's member desk can hand them on in turn.
    const between = passed.filter((e) => e.epoch > from && e.epoch < next.epoch).sort((a, b) => a.epoch - b.epoch)
    const crossed = between.map((e) => {
      this.#keepSecret(e)
      const at = leftAt(e.epoch, e.leftAt)
      this.#leftAt.set(e.epoch, at)
      return { root: this.#rootOf(e), leftAt: at }
    })
    for (const n of [...this.#leftAt.keys()]) if (n <= next.epoch - MAX_MEMBER_EPOCH_CHAIN) this.#leftAt.delete(n)
    // No time bound here: the logs drop whatever was left before the
    // retention window (`ChatLog.rekey`), as `pastSecrets` does by the
    // history window.
    this.#pastEpochs = [
      ...this.#pastEpochs,
      { ...(left ? { root: left } : {}), leftAt: fromLeftAt },
      ...crossed,
    ].slice(-MAX_PAST_EPOCHS)
    for (const epoch of this.#followed.keys()) if (epoch < next.epoch - 64) this.#followed.delete(epoch)
    // Held for an epoch the room has now reached without it.
    if (this.#held && this.#held.next.epoch <= next.epoch) this.#dropHeldRekey()
    this.#epochSecret = next
    this.#epoch = deriveEpoch(next)
    // A confirmed warning belongs to the call under the original room key.
    // Its recorder must stop before explicitly confirming any successor.
    this.#clearOutgoingLiveRecording()
    this.#keepSecret(next)
    // A forwarder has no room key. Its media transform does, so it changes
    // with the epoch before this session publishes or accepts any new work.
    // If the browser pipeline cannot rotate, tear the mesh down rather than
    // leave the old key carrying media for someone just removed.
    if (this.#opts.forwarderMediaPipeline && !this.#opts.forwarderMediaPipeline.rekey(this.#epoch.key.slice())) {
      this.#mesh?.close()
    }
    // Before the logs resubscribe, so a quiet transport matches the new
    // key's drops from the first one.
    this.#opts.transport.rekey?.(this.#epoch.key.slice())
    for (const p of notice.removed) this.#removed.add(p)
    for (const [device, entry] of this.#entries) {
      if (!this.#removed.has(entry.participant)) continue
      this.#entries.delete(device)
      this.#seenAt.delete(device)
      this.#heardAt.delete(device)
    }
    if (this.#unsub) {
      this.#unsub()
      this.#unsub = this.#opts.transport.subscribe(
        [{ kinds: [KINDS.ROSTER], '#d': [this.#epoch.id] }],
        (event) => this.#ingest(event),
      )
    }
    if (this.#unsubDescriptor) {
      this.#unsubDescriptor()
      this.#unsubDescriptor = this.#opts.transport.subscribe(
        [{ kinds: [KINDS.DESCRIPTOR], '#d': [this.#epoch.id] }],
        (event) => this.#ingestDescriptor(event),
      )
    }
    this.#watchCallDeclines()
    const root = this.#epochRoot()!
    this.#chat?.rekey(root, { leftAt: fromLeftAt, crossed })
    for (const log of this.#channels.values()) log.rekey(root, { leftAt: fromLeftAt, crossed })
    this.#assignments?.rekey(root)
    this.#board?.rekey(root)
    for (const watch of this.#boardWatches) this.#listenForBoard(watch)
    const gap = next.epoch > from + 1 + between.length ? { from, to: next.epoch, at: this.#now() } : undefined
    if (gap) this.#gaps.push(gap)
    try {
      this.#opts.onEpoch?.(notice)
    } catch {
      // A caller's problem, not the room's.
    }
    try {
      if (gap) this.#opts.onEpochGap?.({ ...gap })
    } catch {
      // As above.
    }
    if (this.#unsub) {
      this.#publishEntry(true).catch(() => {})
      this.#notify()
      this.#openMemberDesk()
      if (!this.#behind()) this.#setAwaitingEpoch(false)
    }
  }

  /**
   * Move the room to its next epoch. Only the authority can: the event is
   * signed by the root inviter key, and every other member checks that.
   *
   * The new secret is sealed to every device in this session's roster
   * except the removed participants' and this device's own; whoever is not
   * in the roster now - offline, or arriving later - asks the authority for
   * it and is answered on proof of who they are, see `hostRoomEpoch`.
   * `closed` seals it to nobody: the room ends here.
   *
   * `scheduled` is a turn of the key that removes nobody (phase 2a): it
   * says so in the body, so clients let it pass quietly, and it is also
   * sealed to every device seen within the history window that is not in
   * the roster now, so a room nobody has open still follows it from its
   * watches and background listeners. Online devices first, then the most
   * recently seen, cut to what fits in one event (`capRecipients`).
   * Refused with a removal or a close.
   *
   * A failure is not always a rekey that did not happen: a relay can keep it
   * and lose the answer, and the devices that read it have moved. So one that
   * may have been kept is held, and followed if a relay hands it back. Asking
   * for the same thing again sends the same event again, naming whoever asked
   * first. A held turn that removes nobody is finished before anything else
   * is done. A held removal or close is never completed for a different
   * request; that request is refused until the first is asked for again,
   * except that a close that destroys the room may take the place of one
   * that only ends it. See `unconfirmedRekey`.
   */
  async rekey(opts: { authoritySk: Uint8Array; removed?: string[]; by?: string; closed?: boolean; destruct?: boolean; scheduled?: boolean }): Promise<RekeyNotice> {
    if (this.#left || this.#rekeying) throw new Error('room authority is unavailable or changing epoch')
    this.#rekeying = true
    try {
      return await this.#makeRekey(opts)
    } finally { this.#rekeying = false }
  }

  /** A rekey this authority sent that may have taken effect, though no relay
   *  has said so. It is not cancelled by leaving it: it can still arrive. Ask
   *  `rekey` for the same thing to finish it. */
  get unconfirmedRekey(): { epoch: number; removed: string[]; by?: string; closed: boolean; destruct?: true; scheduled?: true } | undefined {
    if (!this.#held) return undefined
    const { epoch, removed, by, closed, destruct, scheduled } = this.#held.notice
    return { epoch, removed: [...removed], ...(by !== undefined ? { by } : {}), closed, ...(destruct ? { destruct } : {}), ...(scheduled ? { scheduled } : {}) }
  }

  async #makeRekey(opts: { authoritySk: Uint8Array; removed?: string[]; by?: string; closed?: boolean; destruct?: boolean; scheduled?: boolean }): Promise<RekeyNotice> {
    this.#opts.protocol?.check('rekey-preparation')
    if (!this.#self) throw new Error('join the room before rekeying it')
    if (this.#closed) throw new Error('this room has been closed')
    const authority = getPublicKey(opts.authoritySk)
    if (this.#opts.authority && !hexEquals(authority, this.#opts.authority)) throw new Error('only the room authority can rekey it')
    const removed = [...new Set((opts.removed ?? []).map(normaliseHex))].sort()
    const scheduled = opts.scheduled === true
    if (scheduled && (removed.length > 0 || opts.closed)) throw new Error('a scheduled rekey removes nobody and does not close the room')
    if (opts.destruct && !opts.closed) throw new Error('only a closing rekey can self-destruct the room')
    const destruct = opts.closed === true && opts.destruct === true
    const held = this.#held
    let replaced: SignedRekey | undefined
    if (held) {
      const was = held.notice
      const same = was.closed === (opts.closed === true) && (was.destruct === true) === destruct && (was.scheduled === true) === scheduled &&
        was.removed.length === removed.length && was.removed.every((p, i) => p === removed[i])
      // Finishing somebody's removal, or the room's end, on the strength of
      // some other request could carry out what is no longer wanted.
      // A close that destroys the room, in place of one that only ends it, is
      // neither: the room ends whichever is heard, and no key is handed out.
      if (was.closed && !was.destruct && destruct) replaced = held
      else if (!same && (was.closed || was.removed.length > 0)) {
        throw new Error(`an earlier ${was.closed ? 'close' : 'removal'} is not confirmed and may still take effect; ask for it again first`)
      }
      if (!replaced) await this.#sendRekey(held)
      if (same) return was
    }
    const next: RoomEpoch = { epoch: this.#epoch.epoch + 1, secret: generateEpochSecret() }
    // Deduplicated: a device with two tabs of this room open is two roster
    // entries and still exactly one copy, sealed by the newest credential
    // seen for that device (see `seal.ts`).
    const online = [...new Set(
      [...this.#entries.values()]
        .filter((e) => e.device !== this.device && !removed.includes(e.participant) && !this.#removed.has(e.participant))
        .map((e) => e.device),
    )].map((device) => ({ device, credential: this.credentialFor(device) }))
    const now = this.#now()
    // A removed participant's devices are never among the window's, however
    // recently they were seen.
    const recipients = (scheduled
      ? orderRecipients(online, this.recentCredentials(now)
        .filter((d) => d.device !== this.device && !this.#removed.has(d.participant))
        .map((d) => ({ device: d.device, credential: d.credential, seen: d.seen })))
      : online
    ).map((r) => {
      const pq = this.pqSealFor(r.device)
      return pq !== undefined ? { ...r, pqSeal: pq } : r
    })
    const members = this.memberList().filter((p) => !removed.includes(p))
    const events = encodeRekeyEvents({
      roomId: this.roomId,
      authoritySk: opts.authoritySk,
      current: this.#epoch,
      next,
      recipients,
      removed,
      by: opts.by,
      closed: opts.closed,
      ...(destruct ? { destruct: true } : {}),
      ...(scheduled ? { scheduled: true } : {}),
      // The epoch commitment: lets any current member hand this epoch on to
      // a device that missed the rekey, and that device check it, while
      // this authority is offline. See `member-epoch.ts`.
      commit: true,
      // Who the room knows, so every member's desk can tell a member who was
      // offline through this rekey from a removed person back under a new
      // key (#207).
      members,
      now,
      expiresAt: this.#eventExpiration(now),
    })
    const event = events[0]!
    const shards = events.slice(1)
    const notice: RekeyNotice = {
      epoch: next.epoch,
      removed,
      members,
      ...(opts.by !== undefined ? { by: normaliseHex(opts.by) } : {}),
      closed: opts.closed === true,
      ...(destruct ? { destruct: true as const } : {}),
      ...(scheduled ? { scheduled: true as const } : {}),
      secret: next.secret,
      at: now,
    }
    try {
      await this.#sendRekey({ event, shards, next, notice })
    } catch (err) {
      // Turned away outright, this one is forgotten, but the close it was to
      // replace may still be out.
      if (replaced && !this.#held && !this.#left && !this.#closed) {
        this.#held = replaced
        replaced = undefined
      }
      throw err
    } finally {
      replaced?.next.secret.fill(0)
    }
    return notice
  }

  /**
   * Publish a signed rekey and move to it, or fail and stay. Whether it is
   * held afterwards depends on what the failure says: one no relay kept is
   * forgotten, and anything less certain is held for a retry to send again.
   */
  async #sendRekey(rekey: SignedRekey): Promise<void> {
    const { event, shards, next, notice } = rekey
    // One held from before stays held, however plainly it is refused now.
    const again = this.#held === rekey
    let committing = false
    rekey.sending = true
    // Known before it is published, so a relay's copy coming back while the
    // publish is still out is recognised as this device's own rekey and not
    // taken for one sealed to somebody else.
    this.#followed.set(next.epoch, event.id)
    try {
      // The parts go first. Nothing acts on a part until the event that names
      // it arrives, so a send that stops here has moved nobody.
      for (const shard of shards) await this.#opts.transport.publish(shard)
      if (this.#left) throw new Error('left the room before its key change was sent')
      if (this.#opts.commitRekey) {
        committing = true
        await this.#opts.commitRekey(event, next, notice)
        if (this.#left) throw new Error('room left during durable rekey')
      } else {
        this.#held = rekey
        await this.#opts.transport.publish(event)
      }
    } catch (err) {
      rekey.sending = false
      if (committing) {
        await this.leave()
        throw err
      }
      // Back from a relay already, or handed over by a member who has it, so
      // it is out, whatever the answer was.
      if (!rekey.heard && !this.#reached(next)) {
        if (this.#followed.get(next.epoch) === event.id) this.#followed.delete(next.epoch)
        if (this.#held === rekey && (this.#left || (!again && nothingKept(err)))) this.#held = undefined
        if (this.#held !== rekey) next.secret.fill(0)
        throw err
      }
    }
    rekey.sending = false
    // A grant can move this session while the send is out.
    if (this.#epoch.epoch >= next.epoch) {
      if (this.#reached(next)) return
      next.secret.fill(0)
      throw new Error('the room moved to another key while this one was being sent')
    }
    this.#adoptRekey(rekey)
  }

  /** Whether this session is already at exactly this epoch. */
  #reached(next: RoomEpoch): boolean {
    return this.#epoch.epoch === next.epoch && next.secret.every((byte, i) => byte === this.#epochSecret.secret[i])
  }

  /** Follow this authority's own rekey, once it is known to be out. */
  #adoptRekey({ event, next, notice }: SignedRekey): void {
    this.#held = undefined
    this.#followed.set(next.epoch, event.id)
    this.#keepRekey(next.epoch, event)
    if (!notice.closed) {
      this.#moveToEpoch(next, notice)
      return
    }
    this.#closed = true
    this.#closeMemberDesk()
    try {
      this.#opts.onEpoch?.(notice)
      this.#opts.onClosed?.({ epoch: next.epoch, by: notice.by, ...(notice.destruct ? { destruct: true as const } : {}) })
    } catch {
      // A caller's problem, not the room's.
    }
  }

  /** Forget a held rekey and its secret. One still being sent is wiped by
   *  the send, which may yet succeed. */
  #dropHeldRekey(): void {
    const held = this.#held
    this.#held = undefined
    if (held && !held.sending) held.next.secret.fill(0)
  }

  #scheduleRenewal(afterMs: number): void {
    if (this.#nativeBinding) { if (!this.#nativeRevoked) this.#nativeBinding.schedule(afterMs); return }
    if (this.#protocolTimers) {
      this.#protocolTimers.schedule('renewal', afterMs, execution => this.#renewCredential(execution))
      return
    }
    if (this.#renewalTimer !== undefined) clearTimeout(this.#renewalTimer)
    const timer = setTimeout(() => {
      this.#renewalTimer = undefined
      this.#renewCredential().catch(() => {})
    }, afterMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.#renewalTimer = timer
  }

  /**
   * Mint the next credential and restate this device under it.
   *
   * See `CREDENTIAL_RENEWAL_FRACTION`. Restated as an answer rather than an
   * arrival, because nothing has arrived: everybody already knows this
   * device, and the entry is only carrying a fresher proof of the same
   * fact. A signer that refuses, or a relay that is down, costs a retry
   * rather than the room - the old credential is still good for a while.
   */
  #renewCredential(execution = this.#opts.protocol): Promise<void> {
    return protocolTask(execution, 'credential-renewal', async owned => {
      if (this.#left || !this.#self || !this.#opts.identity) return
      try {
        await this.#renewNow(owned)
      } catch {
        this.#renewalFailed()
      }
    })
  }

  /** A renewal failed: try again in a minute, on the timer. */
  #renewalFailed(): void {
    if (this.#left || this.#closed) return
    this.#renewalFailedAt = this.#now()
    this.#scheduleRenewal(Math.min(CREDENTIAL_RENEWAL_RETRY_MS, this.#credentialTtl() * 1000))
  }

  /** The one renewal in flight, started if there is none. */
  #renewNow(execution: ProtocolExecution | undefined): Promise<DeviceCredential> {
    if (this.#renewalWork) return this.#renewalWork
    const work = this.#renewOwnedCredential(execution)
    this.#renewalWork = work
    void work.finally(() => {
      if (this.#renewalWork === work) this.#renewalWork = undefined
    }).catch(() => {})
    return work
  }

  async #renewOwnedCredential(execution: ProtocolExecution | undefined): Promise<DeviceCredential> {
    if (this.#left || this.#closed || !this.#self) throw new Error('room admission cancelled')
    const credential = await this.#ownCredential(undefined, execution)
    if (this.#left || this.#closed || this.#opts.admissionSignal?.aborted || !this.#self) throw new Error('room admission cancelled')
    this.#self = { ...this.#self, credential }
    this.#chat?.setCredential(credential)
    for (const log of this.#channels.values()) log.setCredential(credential)
    this.#announceCredential(credential)
    this.#renewalFailedAt = undefined
    if (this.#noteLapse()) this.#notify()
    // Scheduled before restating: a relay that is down costs the restatement,
    // which the next heartbeat makes, not a second signature.
    this.#scheduleRenewal(this.#renewalDelayMs(credential))
    try {
      await this.#publishEntry(true, false, this.#currentOutgoingLiveRecording(), undefined, execution)
    } catch {
      // The next heartbeat carries the new credential.
    }
    // A catch-up that went unanswered while the old credential had lapsed
    // was refused for it, and is worth asking again under the new one.
    if (this.#awaitingEpoch && this.#behind()) this.#catchUp().catch(() => {})
    return credential
  }

  /**
   * Check the wall clock against this device's credential, and renew it now
   * if it is past its renewal point. Cheap, and safe to call as often as
   * the embedding likes: when a page becomes visible again, regains focus
   * or comes back online, or when the computer resumes, which is when a
   * renewal timer may have stood still through a sleep. Does nothing while
   * a renewal is in flight, or within a minute of one failing, when the
   * retry timer already has it. The heartbeat calls it too.
   */
  checkCredential(): void {
    const credential = this.#self?.credential
    if (!credential || this.#left || this.#closed || !this.#renewsHere() || this.#renewalWork) return
    const now = this.#now()
    if (!(now >= this.#renewAt(credential))) return
    if (this.#renewalFailedAt !== undefined && (now - this.#renewalFailedAt) * 1000 < CREDENTIAL_RENEWAL_RETRY_MS) return
    this.#renewCredential().catch(() => {})
  }

  /**
   * A credential this device may sign under now, renewing first when the
   * current one has expired.
   *
   * What a sender calls when `ChatLog.prepare` throws
   * `CredentialExpiredError`, so a message written after the computer slept
   * waits for a renewal rather than being refused. One merely past its
   * renewal point is handed back at once, with a renewal started behind it:
   * a message signed under it stays readable, because readers check the
   * credential at the moment the message was sent. Joins any renewal
   * already in flight, and ignores the background retry's pause, because
   * the person is asking now.
   *
   * `timeoutMs` bounds only the wait. The signer's request stays open, and
   * an answer after it renews the credential as usual.
   *
   * Throws `CredentialRenewalError`, whose `reason` says what went wrong.
   */
  async ensureCredential(opts: { timeoutMs?: number } = {}): Promise<DeviceCredential> {
    if (this.#left || this.#closed) throw new CredentialRenewalError('left', 'this session has left the room')
    const credential = this.#self?.credential
    if (!credential) throw new Error('Join the room before sending')
    const now = this.#now()
    if (now < this.#renewAt(credential)) return credential
    const expired = credentialExpiresAt(credential) <= now
    if (!this.#renewsHere()) {
      if (expired) throw new CredentialRenewalError('cannot-renew', 'this device cannot renew its own credential')
      return credential
    }
    if (!expired) {
      this.checkCredential()
      return credential
    }
    const work = protocolTask(this.#opts.protocol, 'credential-renewal', owned => this.#renewNow(owned))
    // A failed explicit renewal leaves the next attempt to the retry timer,
    // as a failed background one does.
    void work.catch(() => this.#renewalFailed())
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const waits: Promise<DeviceCredential>[] = [work]
      if (opts.timeoutMs !== undefined) {
        waits.push(new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new CredentialRenewalError('signer-slow', 'the signer has not answered yet')), opts.timeoutMs)
        }))
      }
      return await Promise.race(waits)
    } catch (error) {
      if (error instanceof CredentialRenewalError) throw error
      if (this.#left || this.#closed) throw new CredentialRenewalError('left', 'this session has left the room', { cause: error })
      if (error instanceof CredentialRetentionError) {
        throw new CredentialRenewalError('storage', 'the renewed credential could not be kept on this device', { cause: error })
      }
      throw new CredentialRenewalError('signer', error instanceof Error ? error.message : 'the signer did not renew this device', { cause: error })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** The credential this device is currently presenting. Fresh from join,
   *  and renewed on a primary device before it lapses. */
  get credential(): DeviceCredential | undefined {
    return this.#self?.credential
  }

  /**
   * Whether this device's own pass (its credential) has run out and has not
   * been renewed. Every other member refuses an entry under it and sweeps
   * this device, media connection or not, so this device is no longer in
   * the room as anybody else sees it, and nothing is published until a
   * renewal lands: no presence, no call bell. Subscribers are told when it
   * lapses and again when a renewal brings it back. `ensureCredential` is
   * how to ask the signer again.
   */
  get credentialLapsed(): boolean {
    const credential = this.#self?.credential
    return !!credential && !this.#left && !this.#closed && credentialExpiresAt(credential) <= this.#now()
  }

  /** Whether this device can renew its own pass, rather than a paired one
   *  whose pass only the device holding its identity can renew. */
  get renewsOwnCredential(): boolean {
    return this.#renewsHere()
  }

  /** Whether `credentialLapsed` has changed since it was last noted. */
  #noteLapse(): boolean {
    const lapsed = this.credentialLapsed
    if (lapsed === this.#lapseNoted) return false
    this.#lapseNoted = lapsed
    return true
  }

  /**
   * Whether this session can carry other people's calls at all: true when it
   * was built with a relay registry (`RoomSessionOptions.relay`), false
   * otherwise. Read-only for the life of the session.
   *
   * A session that cannot carry never advertises an assist offer, whatever it
   * is handed, and `setAssist` does nothing on it. Callers that show a control
   * for offering to help should hide it for a session where this is false,
   * rather than present a switch that would promise something the device has
   * no way to give.
   */
  get canCarry(): boolean {
    return this.#opts.relay !== undefined
  }

  /**
   * Turn this device's offer to relay on, off, or over to a new source, and
   * say so at once.
   *
   * Revocation is the case that matters and the reason this republishes
   * immediately rather than waiting for the next heartbeat: somebody who
   * has decided to stop giving their bandwidth away should stop giving it
   * away now. It takes nothing else with it - their own call carries on, the
   * room carries on, and the pairs that were being carried fall to the next
   * rung the same way they would if the laptop had been closed.
   *
   * Passing an offer pins it; passing a function lets the load figure move on
   * its own; passing null withdraws.
   *
   * Turning it back on is symmetrical, and has to be: somebody who revokes
   * and changes their mind later would otherwise advertise an offer their own
   * relay would refuse, which is the one thing worse than not offering.
   *
   * On a session that cannot carry (`canCarry` is false) this does nothing:
   * there is no relay registry to open or close, and nothing was ever
   * advertised that would need withdrawing, so it neither stores the offer nor
   * republishes.
   */
  async setAssist(next: (() => AssistOffer | null) | AssistOffer | null): Promise<void> {
    if (this.#opts.node && next !== null) throw new Error('Node rooms do not offer peer assistance')
    if (!this.canCarry) return
    this.#assist = typeof next === 'function' ? next : () => next
    // Stops carrying anybody before announcing that we no longer will, so
    // there is no window in which the room believes an offer this device has
    // already withdrawn.
    if (this.#assist() === null) this.#opts.relay?.close()
    else this.#opts.relay?.reopen()
    if (this.#self && !this.#left) await this.#publishEntry(true)
  }

  /** Pause only the camera from each off-page device on capable pairs. */
  setOffPageCameras(devices: readonly string[]): void {
    this.#mesh?.setOffPageCameras(devices)
  }

  /** How each remote device is currently being reached. Empty when media was
   *  never set up. */
  get routes(): Map<string, RouteView> {
    return this.#mesh?.routes ?? new Map()
  }

  /** Guard the isolated native RTP trial. A live mesh cannot run beside
   * the trial. Keep the session's existing authenticated node partition.
   * A keeper may decide who is on a call without being on it. */
  assertNodeRtpTrial(node: NodeRoomRecord, carrier?: RelayTransport, onCall = true): void {
    if (this.#opts.node?.event.id !== node.event.id || this.#opts.node.authority !== node.authority ||
      (carrier !== undefined && carrier !== this.#admissionTransport) ||
      this.#opts.agent || this.#opts.policy?.quiet || this.#opts.node.existing?.policy?.quiet ||
      (this.#opts.requireFreshEpoch && !this.#freshEpochConfirmed) ||
      this.#opts.factory || this.#mesh || !this.#opts.fleetwing || onCall && !this.callJoin ||
      this.#left || this.#closed || this.awaitingEpoch || this.credentialLapsed)
      throw Error('Exclusive node call admission required')
    assertNodeRoomTransport(this.#admissionTransport, this.#opts.node, this.device)
  }

  /** Stop using a call-scoped relay, including the current allocations.
   *  Chat and room presence stay up. The next local join can open fresh
   *  connections once its own relay policy has been checked. */
  releaseCallConnections(): void {
    this.#mesh?.standDown('call')
  }

  /** A relay login arrived mid-call: pairs resting after running out of
   * routes start again now. See `Mesh.retryExhausted`. */
  retryExhaustedCallRoutes(): boolean {
    return this.#mesh?.retryExhausted() ?? false
  }

  /** A login for a relay not held before is now on the connection to this
   * device. A pair already trying TURN gets its whole timeout again, once in
   * each attempt. See `Mesh.extendTurnAttempt`. */
  extendTurnCallAttempt(device: string): boolean {
    return this.#mesh?.extendTurnAttempt(device) ?? false
  }

  /** Renew node allocations, or repair only the named participant. Node
   * rooms have endpoint pairs and no forwarding routes. */
  refreshNodeCallConnections(remoteDevice?: string, recovery?: { rearmExhausted: true }, keep?: ReadonlySet<string>): boolean {
    if (!this.#opts.node || this.#left || this.#closed) return false
    return this.#mesh?.rebuildConnections(remoteDevice, recovery, keep) ?? false
  }

  /**
   * What each profile-2 pair's own controller says about itself: generation,
   * where it is on the health ladder, per-slot verdicts and how much
   * signalling is still unacknowledged.
   *
   * Empty on a build or a room where no pair speaks profile 2, which is the
   * default. Meant for the bug report - see `collectDiagnostics` in the app.
   */
  get pairs(): PairDiagnostics[] {
    return this.#mesh?.pairDiagnostics() ?? []
  }

  /** How many pairs this device is carrying for other people. */
  get relaying(): number {
    return this.#mesh?.relaying ?? 0
  }

  /** Whether this room is routing through a forwarder. `off` when media was
   *  never set up. See `ForwardingState`. */
  get forwarding(): ForwardingState {
    return this.#mesh?.forwarding ?? 'off'
  }

  /** The forwarder currently being used or attempted, if any. */
  get forwarderDevice(): string | undefined {
    return this.#mesh?.forwarderDevice
  }

  /** The room's current configuration, as the newest valid descriptor states
   *  it. Undefined until one has been heard. */
  get descriptor(): RoomDescriptor | undefined {
    return this.#descriptor
  }

  /**
   * Publish the room's forwarder and ICE configuration.
   *
   * Any member may: the descriptor is signed by a credentialled device and
   * ordered on `updatedAt`, so the worst a member can do by winning that race
   * is choose whose bandwidth pays. It cannot cost the room its privacy,
   * because a forwarder is named by url and pubkey and is never given the
   * room key - see `RoomDescriptor`.
   */
  publishDescriptor(config: {
    forwarders?: ForwarderRef[]
    iceServers?: IceServerRef[]
    spry?: SpryOffer
    /** Unix seconds. Defaults to now; exposed so a caller can supersede a
     *  descriptor whose publisher's clock ran ahead. */
    updatedAt?: number
  }): Promise<void> {
    return protocolTask(this.#opts.protocol, 'descriptor-publication', execution => this.#publishOwnedDescriptor(config, execution))
  }
  async #publishOwnedDescriptor(config: { forwarders?: ForwarderRef[]; iceServers?: IceServerRef[]; spry?: SpryOffer; updatedAt?: number },
    execution: ProtocolExecution | undefined): Promise<void> {
    if (this.#opts.node && (config.forwarders?.length || config.iceServers?.length || config.spry)) throw new Error('Node rooms use only their own call relay')
    if (this.#opts.protocol) config = captureProtocolData(config)
    const prepare = () => {
    this.#opts.protocol?.check('descriptor-preparation')
    const self = this.#self
    if (!self) throw new Error('join the room before publishing its descriptor')
    if (this.#left || this.#closed) throw new Error('room admission cancelled')

    const updatedAt = config.updatedAt ?? this.#now()
    const event = encodeDescriptorEvent(
      {
        device: this.device,
        participant: this.participant,
        credential: self.credential,
        ...(this.#opts.proof ? { proof: this.#opts.proof } : {}),
        forwarders: config.forwarders ?? [],
        iceServers: config.iceServers ?? [],
        ...(config.spry ? { spry: config.spry } : {}),
        updatedAt,
      },
      { roomId: this.roomId, roomKey: this.#roomKey, deviceSk: this.#opts.deviceSk, ...(this.#epochRoot() ? { epoch: this.#epochRoot() } : {}), expiresAt: this.#eventExpiration(updatedAt) },
    )
    return event
    }
    if (execution) {
      const prepared = await execution.run('descriptor-preparation', () => {
        const event = prepare(), pending = this.#opts.transport.publish(event)
        execution.retain(pending); void pending.catch(() => {}); return { pending }
      })
      await prepared.pending
    } else await this.#opts.transport.publish(prepare())
  }

  /** Never throws - this runs inside a relay subscription handler.
   *  `decodeDescriptorEvent` returns null for anything that does not check
   *  out: wrong room, wrong key, bad signature, an uncredentialled publisher,
   *  a timestamp past clock skew. */
  #ingestDescriptor(event: Event): void {
    this.#opts.protocol?.check('descriptor-ingress')
    if (this.#opts.node) return
    const descriptor = decodeDescriptorEvent(event, {
      roomId: this.roomId,
      roomKey: this.#roomKey,
      now: this.#now(),
      policy: this.#opts.policy,
      ...(this.#epochRoot() ? { epoch: this.#epochRoot() } : {}),
    })
    if (!descriptor) return
    if (this.#removed.has(descriptor.participant)) return
    // Each credentialled device owns its own advert. A newer advert from one
    // node must not suppress another room member's peer card.
    const previous = this.#peerDescriptors.get(descriptor.device)
    if ((!previous || descriptor.updatedAt > previous.descriptor.updatedAt ||
      descriptor.updatedAt === previous.descriptor.updatedAt && event.id > previous.id) &&
      (previous || this.#peerDescriptors.size < 256)) {
      this.#peerDescriptors.set(descriptor.device, { descriptor, id: event.id })
      for (const listener of this.#peerDescriptorListeners) {
        try { listener() } catch { /* An adapter cannot take down room signalling. */ }
      }
    }
    // Ordered on `updatedAt`, not on arrival: relays deliver out of order,
    // and a stale descriptor turning up late must not repoint a room that has
    // already moved on.
    if (this.#descriptor && this.#descriptor.updatedAt > descriptor.updatedAt) return

    const forwardersChanged = JSON.stringify(this.#descriptor?.forwarders ?? []) !== JSON.stringify(descriptor.forwarders)
    this.#descriptor = descriptor
    // Access adapters must see the descriptor before media reconciliation:
    // a relay-only peer factory may still be waiting for those credentials.
    for (const listener of this.#descriptorListeners) {
      try { listener(descriptor) } catch { /* An adapter cannot take down room signalling. */ }
    }
    if (forwardersChanged) this.#mesh?.setForwarders(descriptor.forwarders)
  }

  /**
   * Re-publish this device's roster entry.
   *
   * The roster is an ephemeral kind, so nothing a relay holds is replayed to
   * a device that subscribes later: the only way a newcomer learns who is
   * already here is for those devices to say so again. `join()` announces;
   * this is how a device answers, and callers can use it to advertise a
   * changed track list too.
   */
  async announce(): Promise<void> {
    await this.#publishEntry(false, false, this.#currentOutgoingLiveRecording(), undefined, this.#opts.protocol, true)
  }

  #nameClock(): number { return this.#nowMs?.() ?? this.#now() * 1000 }

  /** Keep the device and its call in place while restating its guest name. */
  async setDisplayName(value: string): Promise<void> {
    const name = sanitiseDisplayName(value)
    if (!name || !this.#self || this.#left || this.#closed) throw new Error('Enter a name in an open room.')
    if (name !== this.#name) {
      this.#name = name
      this.#nameAt = Math.max(this.#nameClock(), (this.#nameAt ?? 0) + 1)
      this.#chat?.setDisplayName(name)
      for (const log of this.#channels.values()) log.setDisplayName(name)
      this.#notify()
    }
    await this.#publishEntry(true)
  }

  #initialRoomProfile(value?: RoomProfile): void {
    if (isQuietPolicy(this.#opts.policy)) return
    this.#profile = value && readRoomProfile(value, this.participant, this.#now())
    if (this.#profile) this.#profileAt = this.#nameClock()
  }

  roomProfile(participant: string): RoomProfile | undefined {
    if (this.#left || this.#closed || this.#removed.has(participant) || this.#blocked(participant)) return
    return participant === this.participant ? this.#profile : this.#roomProfiles.get(participant)?.profile
  }

  async setRoomProfile(value: RoomProfile): Promise<void> {
    if (!this.#self || this.#left || this.#closed || isQuietPolicy(this.#opts.policy)) throw new Error('Profile sharing is unavailable in this room.')
    const profile = readRoomProfile(value, this.participant, this.#now())
    if (!profile || this.#profile && newerProfile(this.#profile.event, profile.event)) throw new Error('Use your current signed kind 0.')
    this.#profile = profile
    this.#profileAt = Math.max(this.#nameClock(), this.#profileAt + 1)
    this.#notify()
    await this.#publishEntry(true, false, this.#currentOutgoingLiveRecording(), undefined, this.#opts.protocol, true)
  }

  #outgoingLiveRecording?: LiveRecordingState
  #outgoingLiveRecordingAllowed?: () => boolean
  #recordingPublicationGeneration = 0
  #liveRecordings = new Map<string, { state: LiveRecordingState; sentAt: number }>()

  #clearOutgoingLiveRecording(): void {
    this.#outgoingLiveRecording = undefined
    this.#outgoingLiveRecordingAllowed = undefined
    this.#recordingPublicationGeneration++
  }

  #liveRecordingStillCurrent(state: LiveRecordingState): boolean {
    const previous = this.#liveRecordings.get(this.#selfKey())?.state
    return !previous || previous.recording.version < state.recording.version ||
      JSON.stringify(previous) === JSON.stringify(state)
  }

  #currentOutgoingLiveRecording(): LiveRecordingState | undefined {
    if (!this.#outgoingLiveRecording) return undefined
    let allowed = false
    try { allowed = this.#outgoingLiveRecordingAllowed?.() === true } catch { /* unreadable ownership revokes refresh */ }
    if (!allowed) this.#clearOutgoingLiveRecording()
    return this.#outgoingLiveRecording
  }

  /** Only devices which explain participant recording warnings qualify. */
  liveRecordingCompatible(callId: string): boolean {
    return this.participants().filter(view => view.call?.id === callId).every(view =>
      view.call!.devices.every(device => view.recordingProfiles?.[device] === 4))
  }

  /** Already authenticated by the roster codec and this room's admission. */
  liveRecordings(): Array<{ state: LiveRecordingState; sentAt: number }> {
    return [...this.#liveRecordings.values()]
  }

  /** A live warning uses the roster carrier, including in quiet rooms. An
   * exact relay acknowledgement and a still-current call precede capture. */
  async publishLiveRecording(state: LiveRecordingState, stillAllowed: () => boolean = () => true): Promise<void> {
    // The caller must not be able to mutate an authorised request while its
    // relay acknowledgement is outstanding.
    const parsed = readLiveRecordingState(state)
    if (!parsed) throw new Error('The recording warning does not belong to this call device.')
    state = parsed
    const call = this.#self?.call, epoch = this.#epoch.id
    if (!this.#liveRecordingStillCurrent(state)) throw new Error('A newer recording notice has already been received.')
    if (!this.#self || this.#left || (state.recording.on && !call) || this.#opts.recordingProfile !== 4 || !verifyLiveRecordingState({
      roomId: this.roomId, state, participant: this.participant, device: this.device, call: call?.id, profile: 4,
    })) throw new Error('The recording warning does not belong to this call device.')
    this.#currentOutgoingLiveRecording()
    // Capture has ended before Off is attempted. Failed delivery must not
    // let ordinary heartbeats keep refreshing the previous On.
    if (!state.recording.on && this.#outgoingLiveRecording?.recording.id === state.recording.id)
      this.#clearOutgoingLiveRecording()
    const generation = this.#recordingPublicationGeneration
    const lifetimeAllowed = () => {
      try {
        const now = this.#now()
        return !this.#left && !this.#closed && !this.#ended() && !this.#opts.admissionSignal?.aborted &&
          !!this.#self && verifyDeviceCredential(this.#self.credential, { roomId: this.roomId, now }).ok &&
          (!this.#opts.policy || evaluateAccess(this.#opts.policy, this.participant, this.#opts.proof, now, this.roomId).admitted) &&
          this.#epoch.id === epoch && this.#recordingPublicationGeneration === generation && stillAllowed() && this.#liveRecordingStillCurrent(state) &&
          (!state.recording.on || (!!call && this.#self?.call?.id === call.id && this.liveRecordingCompatible(call.id)))
      } catch { return false }
    }
    let retired = false
    const allowed = () => !retired && lifetimeAllowed()
    if (!allowed()) throw new Error('Everyone on this call needs a current KithMoot version before it can be recorded.')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([this.#publishEntry(true, false, state, allowed), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { retired = true; reject(new Error('The recording warning was not confirmed.')) }, 15_000)
      })])
      if (!allowed()) throw new Error('The original call changed before recording could start.')
      this.#outgoingLiveRecording = state
      this.#outgoingLiveRecordingAllowed = lifetimeAllowed
      this.#notify()
    } finally {
      retired = true
      clearTimeout(timer)
    }
  }

  #publishEntry(reply: boolean, left = false, live = this.#currentOutgoingLiveRecording(), allowed?: () => boolean,
    execution = this.#opts.protocol, shareProfile = false): Promise<void> {
    return protocolTask(execution, 'roster-publication', owned => this.#publishOwnedEntry(reply, left, live, allowed, owned, shareProfile))
  }
  async #publishOwnedEntry(reply: boolean, left: boolean, live: LiveRecordingState | undefined, allowed: (() => boolean) | undefined,
    execution: ProtocolExecution | undefined, shareProfile: boolean): Promise<void> {
    const prepare = () => {
    this.#opts.protocol?.check('roster-preparation')
    if (!this.#ensureLocalAccess(this.#now())) return
    const self = this.#self
    if (!self || this.#left) return
    // Every reader refuses an entry under an expired pass, so none leaves
    // this device: a renewal restates it, under the new pass.
    if (credentialExpiresAt(self.credential) <= this.#now()) return

    // Asked fresh every time. The load figure moves as pairs come and go, and
    // a revoked offer must stop being published on the very next thing this
    // device says rather than at some later refresh. A caller whose source
    // throws is treated as not offering, because the safe reading of "I do
    // not know" is "do not spend their bandwidth".
    let assist: AssistOffer | null = null
    try {
      assist = this.#assist?.() ?? null
    } catch {
      assist = null
    }

    // Sanitised once here and once more by the encoder; the second pass is
    // the boundary every entry crosses, this one keeps the option honest.
    const zap = this.#opts.agent === true ? sanitiseLightningAddress(this.#opts.zap) : undefined
    const now = this.#now()
    // Arrivals and their replies normally exchange the profile. Restate it
    // occasionally to recover from a missed packet without growing every heartbeat.
    const ownProfile = !left && this.#profile && (shareProfile || !reply && now - this.#profileSentAt >= 120) ? this.#profile : undefined
    const pqKey = !left ? this.#activePqKey() : undefined
    const entry: RosterEntry = {
      participant: this.participant,
      device: this.device,
      sid: this.sid,
      credential: self.credential,
      ...(pqKey ? { pqSeal: pqKey.ekBase64 } : {}),
      tracks: self.tracks,
      claims: self.claims,
      updatedAt: now,
      ...(this.#name !== undefined ? { name: this.#name, nameAt: this.#nameAt } : {}),
      ...(ownProfile ? { profile: ownProfile, profileAt: this.#profileAt } : {}),
      ...(this.#mediaProfile() === 2 ? { callProfile: 2 as const } : {}),
      ...(this.requiresFleetwing && self.call && !left ? { fleetwing: 1 as const } : {}),
      ...((this.#opts.fleetwing || this.#autoFleetwing?.factory) && self.call && !left ? { fleetwingReady: 1 as const } : {}),
      // Announced in every room, used there or not, so that an admitted
      // device without one reliably means an older client: the seal rule
      // in app/src/spry-room.ts depends on it.
      spryKey: this.#spryKey ??= spryDevicePublicKey(this.#opts.deviceSk),
      ...(recordingProfile(this.#opts.recordingProfile) ? { recordingProfile: this.#opts.recordingProfile } : {}),
      ...(!left && live && (!live.recording.on || self.call?.id === live.call) ? { liveRecording: live } : {}),
      ...(this.#opts.agent === true ? { agent: true } : {}),
      ...(this.#opts.agent === true && this.#opts.requestReceipts === true ? { requestReceipts: true } : {}),
      ...(this.#opts.agent === true && this.#opts.fileCapabilities ? { fileCapabilities: sanitiseAgentFileCapabilities(this.#opts.fileCapabilities) } : {}),
      ...(zap ? { zap } : {}),
      ...(this.#ownerToCarry() ? { owner: this.#ownerToCarry() } : {}),
      ...(this.#ownerClaimToCarry() ? { ownerClaim: this.#ownerClaimToCarry() } : {}),
      ...(assist ? { assist } : {}),
      ...(this.#opts.proof ? { proof: this.#opts.proof } : {}),
      ...(reply ? { reply: true } : {}),
      ...(left ? { left: true } : {}),
      ...(self.call && !left ? { call: self.call, callJoin: self.callJoin } : {}),
      ...(!left && self.call && this.#callAway ? { callAway: true as const } : {}),
      ...(!left && this.#callDeclined && now - this.#callDeclined.since < 60 ? { callDeclined: this.#callDeclined.id } : {}),
    }
    const event = encodeRosterEvent(entry, {
      roomId: this.roomId,
      roomKey: this.#roomKey,
      deviceSk: this.#opts.deviceSk,
      ...(this.#epochRoot() ? { epoch: this.#epochRoot() } : {}),
      expiresAt: this.#eventExpiration(entry.updatedAt),
    })
    let pending: Promise<void> | undefined
    if (execution && !allowed) {
      pending = this.#opts.transport.publish(event); execution.retain(pending); void pending.catch(() => {})
    }
    return { entry, event, pending }
    }
    const prepared = execution ? await execution.run('roster-preparation', prepare) : prepare()
    if (!prepared) return
    const { entry, event } = prepared
    if (allowed) {
      if (!this.#opts.transport.publishGuarded) throw new Error('This connection cannot confirm a recording warning safely.')
      const publicationAllowed = () => allowed() &&
        verifyDeviceCredential(entry.credential, { roomId: this.roomId, now: this.#now() }).ok
      if (!publicationAllowed()) throw new Error('The recording device needs a current room credential.')
      await this.#opts.transport.publishGuarded(event, publicationAllowed)
      if (!publicationAllowed()) throw new Error('The original call changed before the warning was confirmed.')
      if (execution) await execution.run('roster-acknowledgement', () => this.#ingest(event)); else this.#ingest(event)
    } else await (prepared.pending ?? this.#opts.transport.publish(event))
    if (entry.profile) this.#profileSentAt = Math.max(this.#profileSentAt, entry.updatedAt)
  }

  #every(intervalMs: number, run: () => void): ReturnType<typeof setInterval> {
    const timer = setInterval(run, intervalMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    return timer
  }

  #startHeartbeat(): void {
    if (this.#heartbeatTimer !== undefined || this.#protocolTimers?.has('heartbeat')) return
    const interval = this.#opts.timing?.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS
    const advance = this.#opts.timing?.heartbeatAdvanceMs ?? 0
    const first = Number.isSafeInteger(advance) && advance > 0 && advance <= interval / 2
      ? interval - advance : interval
    if (this.#protocolTimers) {
      this.#protocolTimers.schedule('heartbeat', first, execution => this.#heartbeat(execution), interval)
      return
    }
    const run = () => { this.#heartbeat().catch(() => {}) }
    if (first === interval) {
      this.#heartbeatTimer = this.#every(interval, run)
      return
    }
    // Keep a single cancellable handle through pause, resume and leave.
    const initial = this.#every(first, () => {
      if (this.#heartbeatTimer !== initial) return
      clearInterval(initial)
      this.#heartbeatTimer = this.#every(interval, run)
      run()
    })
    this.#heartbeatTimer = initial
  }

  /**
   * Restate this device, after checking the wall clock against its
   * credential: the first tick after the computer wakes is where an overdue
   * renewal is noticed. An entry under an expired credential is refused by
   * every reader, so none is published; the renewal restates this device
   * once it has a credential that is good.
   */
  #heartbeat(execution = this.#opts.protocol): Promise<void> {
    this.checkCredential()
    const credential = this.#self?.credential
    if (credential && credentialExpiresAt(credential) <= this.#now()) {
      if (this.#noteLapse()) this.#notify()
      return Promise.resolve()
    }
    return this.#publishEntry(false, false, this.#currentOutgoingLiveRecording(), undefined, execution)
  }

  /**
   * Drop every entry that has lapsed: one that has not been restated inside
   * the presence window, and one whose credential has expired since it was
   * ingested - a credential is checked at ingest, and ingest was hours ago.
   *
   * Our own presence is never swept: we know that we are here. Its access
   * grant is checked separately, before considering remote entries.
   */
  #evictLapsed(): boolean {
    const now = this.#now()
    if (!this.#ensureLocalAccess(now)) return false
    const cutoff = now - (this.#opts.timing?.presenceTtlSeconds ?? PRESENCE_TTL_SECONDS)
    let changed = false

    for (const [key, entry] of this.#entries) {
      if (key === this.#selfKey()) continue
      let lapsed = (this.#seenAt.get(key) ?? entry.updatedAt) < cutoff
      // Media still flowing from a device is stronger evidence that it is
      // here than a heartbeat carried by a third party's relay. A tab in the
      // background has its timers throttled; a relay drops a socket and
      // takes a while to come back; a phone's radio hands over between
      // cells. Through every one of those the peer connection carries on,
      // and closing it because the relay went quiet was the room tearing
      // down a working call to chase a rumour. So a device whose connection
      // reports itself up is heard from by that fact. The connection is the
      // authority on its own health: when it really goes, ICE says so within
      // a few tens of seconds, the route stops reading connected, and the
      // ordinary timeout takes over from there.
      // The reprieve belongs to the page session the connection is actually
      // with, which is the freshest entry that device has published. A tab
      // that was closed without a farewell would otherwise be held here for
      // ever by the media its successor tab is sending.
      if (lapsed && this.#isCurrentSession(entry) && this.#mesh?.routes.get(entry.device)?.connected) {
        this.#seenAt.set(key, now)
        lapsed = false
      }
      const credentialExpired = !verifyDeviceCredential(entry.credential, { roomId: this.roomId, now }).ok
      // Presence and a working media connection cannot extend the room's
      // admission grant. Recheck it when time passes, not only when another
      // heartbeat arrives: that heartbeat is refused once its proof expires.
      const accessExpired = this.#opts.policy !== undefined &&
        !evaluateAccess(this.#opts.policy, entry.participant, entry.proof, now, this.roomId).admitted
      if (!lapsed && !credentialExpired && !accessExpired) continue
      this.#entries.delete(key)
      this.#seenAt.delete(key)
      this.#heardAt.delete(key)
      // Forgetting a departed device is what lets a genuine rejoin be
      // answered again later without reopening the announce loop: they are
      // gone, so the next thing we hear from them really is an arrival.
      changed = true
    }
    // Under the agent rule, an agent goes with its principal: the proof
    // said whose it was, and that person is not here any more.
    if (this.#opts.policy?.agents === 'owned-by-members') {
      for (const [key, entry] of this.#entries) {
        if (key === this.#selfKey()) continue
        if (evaluateAgentAccess(this.#opts.policy, entry, (p) => this.#isMember(p), this.#now()).admitted) continue
        this.#entries.delete(key)
        this.#seenAt.delete(key)
        this.#heardAt.delete(key)
        changed = true
      }
    }
    // A farewell only needs remembering for as long as an entry from before
    // it could still be delivered and still be fresh.
    for (const [key, leftAt] of this.#departed) {
      if (leftAt < cutoff) this.#departed.delete(key)
    }

    // A getter can discover expiry before the sweep. Its caller receives a
    // fresh snapshot, but Mesh must hear about the eviction as well. Queue
    // the notification to avoid re-entering the getter; a synchronous
    // notification from the sweep or another update fulfils it first.
    if (changed && !this.#pendingRosterNotification) {
      this.#pendingRosterNotification = true
      queueMicrotask(() => {
        if (!this.#pendingRosterNotification) return
        this.#pendingRosterNotification = false
        if (!this.#left && !this.#closed) this.#notify()
      })
    }
    return changed
  }

  /** Whether this entry is the freshest one its device has published: the
   *  page session another member is currently dealing with. Trivially true
   *  for a device with one tab open, which is nearly all of them. */
  #isCurrentSession(entry: RosterEntry): boolean {
    for (const other of this.#entries.values()) {
      if (other === entry || other.device !== entry.device) continue
      if (other.updatedAt > entry.updatedAt) return false
    }
    return true
  }

  /** Schedule one answer to a new arrival, jittered. Coalesced: an answer
   *  already pending covers every device that arrives before it fires. */
  #scheduleReply(): void {
    if (this.#protocolTimers) {
      if (this.#protocolTimers.has('reply') || this.#left || !this.#self) return
      const jitter = this.#opts.announceJitterMs ?? DEFAULT_ANNOUNCE_JITTER_MS
      this.#protocolTimers.schedule('reply', Math.floor(randomFraction() * jitter), execution =>
        this.#publishEntry(true, false, this.#currentOutgoingLiveRecording(), undefined, execution, true))
      return
    }
    if (this.#replyTimer !== undefined || this.#left || !this.#self) return
    const jitter = this.#opts.announceJitterMs ?? DEFAULT_ANNOUNCE_JITTER_MS
    this.#replyTimer = setTimeout(
      () => {
        this.#replyTimer = undefined
        this.#publishEntry(true, false, this.#currentOutgoingLiveRecording(), undefined, this.#opts.protocol, true).catch(() => {})
      },
      Math.floor(randomFraction() * jitter),
    )
  }

  /**
   * Restate what this device is publishing and claiming, and say so at once.
   *
   * The adverts handed to `join()` used to be the adverts for the whole
   * session: a camera turned on ten minutes in was sent to every peer but
   * never appeared in the roster, so everybody else's view of this device
   * said it published nothing, and a volunteer carrying it had no track id
   * to attribute what it forwarded. Restated as an answer, because nothing
   * has arrived - everybody already knows this device.
   */
  async advertise(tracks: TrackAdvert[], claims: Partial<Record<SingularRole, number>>): Promise<void> {
    if (!this.#self || this.#left) return
    this.#self = { ...this.#self, tracks, claims }
    await this.#publishEntry(true)
  }

  /** A deliberate role handover must beat an observed claim even when both
   * clicks happen within one protocol-clock second. Keep the value inside
   * the same skew limit receivers enforce. */
  nextRoleClaim(role: SingularRole): number {
    this.#evictLapsed()
    const now = this.#now()
    let latest = this.#self?.claims[role] ?? 0
    for (const entry of this.#entries.values()) {
      if (entry.participant === this.participant) latest = Math.max(latest, entry.claims[role] ?? 0)
    }
    if (latest >= now + MAX_FUTURE_SKEW_SECONDS) throw new Error('Device clocks disagree. Wait a moment and try the handover again.')
    return Math.max(now, Math.floor(latest) + 1)
  }

  get requestReceipts(): boolean { return this.#opts.agent === true && this.#opts.requestReceipts === true }

  /** Restate receipt support when an agent's driver starts or stops. */
  async setRequestReceipts(enabled: boolean): Promise<void> {
    if (this.#opts.requestReceipts === enabled) return
    this.#opts.requestReceipts = enabled
    if (this.#self && !this.#left) await this.#publishEntry(true)
  }

  get fileCapabilities(): AgentFileCapabilities | undefined {
    return this.#opts.agent === true ? sanitiseAgentFileCapabilities(this.#opts.fileCapabilities) : undefined
  }

  /** Restate an agent's declared file capabilities when its runtime or model changes. */
  async setFileCapabilities(capabilities: AgentFileCapabilities | undefined): Promise<void> {
    const clean = capabilities ? sanitiseAgentFileCapabilities(capabilities) : undefined
    this.#opts.fileCapabilities = clean
    if (this.#self && !this.#left) await this.#publishEntry(true)
  }

  /**
   * Go on a call, or off it.
   *
   * Starting and joining are the same act: say which call this device is
   * on. A fresh id starts one; somebody else's id joins theirs. `null`
   * drops off it, which is also what `leave()` says. Restated as an answer,
   * like a changed track list, because nothing has arrived. Tracks are a
   * separate matter: a device can be on a call with everything switched
   * off, which is how somebody listens in from a train.
   * An interactive join can roll back its provisional membership when the
   * relay does not confirm it, so the person can try again.
   */
  async setCall(call: CallMembership | null, { rollbackOnFailure = false } = {}): Promise<void> {
    if (!this.#self || this.#left) return
    const { call: previous, callJoin, ...rest } = this.#self
    if (call) {
      const id = call.id.toLowerCase()
      this.#self = {
        ...rest, call: { id, since: Math.floor(call.since) },
        callJoin: (previous?.id === id && callJoin) || bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
      }
    } else this.#self = rest
    const next = this.#self.call
    if (previous?.id !== next?.id) {
      this.#clearOutgoingLiveRecording()
      this.#ringDeclines.clear()
      this.#watchCallDeclines()
    }
    // Decided before the entry goes out, on the presence as it stood: the
    // bell is for the first device on a call and the last one off it, and an
    // `answer` for a device joining a call young enough to be ringing, so
    // this person's other devices stop ringing for it.
    const bells: Array<[CallBellState, CallMembership]> = []
    if (previous && previous.id !== next?.id && !this.#othersOnCall(previous.id)) bells.push(['end', previous])
    if (next && next.id !== previous?.id) {
      if (!this.#othersOnCall(next.id)) bells.push(['start', next])
      else if (this.#callMayBeRinging(next.id)) bells.push(['answer', next])
    }
    // Local call membership takes effect before a slow relay echoes it.
    if (next) this.#mesh?.standUp('call')
    if (this.#opts.node || this.#opts.fleetwing || this.#opts.prepareFleetwing) this.#notify()
    try {
      await this.#publishEntry(true)
    } catch (error) {
      // Compare the membership object so a late failure cannot undo a newer
      // join or leave. Keep track and credential changes made while publishing.
      const self = this.#self
      if (rollbackOnFailure && next && self?.call === next) {
        const { call: _failed, callJoin: _failedJoin, ...current } = self
        this.#self = previous ? { ...current, call: previous, callJoin } : current
        this.#watchCallDeclines()
        this.#notify()
      }
      throw error
    }
    for (const [state, on] of bells) void this.#ringBell(state, on)
  }

  /** Report this endpoint's visibility independently of its media tracks. */
  async setCallAway(away: boolean): Promise<void> {
    if (this.#callAway === away) return
    this.#callAway = away
    if (this.call && !this.#left) await this.#publishEntry(true)
  }

  /** Acknowledge a fresh ring independently of the call this device is on. */
  async declineCall(id: string): Promise<void> {
    const call = this.calls().find(call => call.id === id)
    if (!this.#self || this.#left || !call || this.call?.id === id || this.#now() - call.since >= 60) return
    this.#callDeclined = call
    await this.#publishEntry(true)
  }

  /** Verified declines from devices that answered the notification without joining the room. */
  callDeclines(): readonly string[] {
    return [...this.#ringDeclines].filter(participant => !this.#removed.has(participant) && !this.#blocked(participant))
  }

  #watchCallDeclines(): void {
    this.#declineWatch?.()
    this.#declineWatch = undefined
    const call = this.call
    const now = this.#now()
    if (!call || this.#left || this.#opts.callBell === false || this.#ended() || !this.#unsub ||
        now - call.since >= 60) return
    const epoch = this.#epoch
    try {
      const stop = this.#opts.transport.subscribe(
        [{ kinds: [KINDS.CALL_BELL], '#d': callBellListenTags(epoch.key, now), since: now - CALL_BELL_TTL_SECONDS }],
        event => {
          const at = this.#now()
          if (this.#left || this.#ended() || this.#epoch !== epoch || this.call?.id !== call.id || at - call.since >= 60) return
          const bell = decodeCallBellEvent(event, { roomId: this.roomId, key: epoch.key, now: at })
          const participant = bell?.participant
          if (bell?.state !== 'decline' || bell.call.id !== call.id || !participant || participant === this.participant ||
              this.#removed.has(participant) || this.#blocked(participant) || this.#ringDeclines.has(participant)) return
          this.#ringDeclines.add(participant)
          this.#notify()
        },
      )
      const timeout = setTimeout(stop, Math.max(1, call.since + 60 - now) * 1000)
      ;(timeout as unknown as { unref?: () => void }).unref?.()
      this.#declineWatch = () => { clearTimeout(timeout); stop() }
    } catch {
      // Some transports carry live roster presence only.
    }
  }

  /** Whether any other present endpoint - another device, or another page
   *  session of this one - says it is on `id`. */
  #othersOnCall(id: string): boolean {
    const now = this.#now()
    for (const [key, entry] of this.#entries) {
      if (key === this.#selfKey() || entry.left) continue
      if (entry.call?.id === id && this.#heardRecently(key, entry, now)) return true
    }
    return false
  }

  /** Whether what another endpoint says about a call is current: it has
   *  been heard from within `CALL_HEARD_SECONDS`, or its media connection
   *  to this device is up. See `CALL_HEARD_SECONDS`. */
  #heardRecently(key: string, entry: RosterEntry, now: number): boolean {
    if (key === this.#selfKey()) return true
    const window = this.#opts.timing?.callHeardSeconds ?? CALL_HEARD_SECONDS
    if ((this.#heardAt.get(key) ?? entry.updatedAt) >= now - window) return true
    return this.#isCurrentSession(entry) && this.#mesh?.routes.get(entry.device)?.connected === true
  }

  /** The calls some present endpoint is still heard on, this device's own
   *  included. */
  #heardCalls(): Set<string> {
    const now = this.#now()
    const ids = new Set<string>()
    if (this.#self?.call && !this.#left) ids.add(this.#self.call.id)
    for (const [key, entry] of this.#entries) {
      // This page session's own echo may be older than `#self`, above.
      if (key === this.#selfKey() || entry.left || !entry.call) continue
      if (this.#heardRecently(key, entry, now)) ids.add(entry.call.id)
    }
    return ids
  }

  /** Whether a call another endpoint carries began recently enough that a
   *  phone could still be ringing for it: its start bell is accepted for
   *  `CALL_BELL_TTL_SECONDS`, and no ring outlasts that. */
  #callMayBeRinging(id: string): boolean {
    let began: number | undefined
    const now = this.#now()
    for (const [key, entry] of this.#entries) {
      if (key === this.#selfKey() || entry.left || entry.call?.id !== id || !this.#heardRecently(key, entry, now)) continue
      began = Math.min(began ?? entry.call.since, entry.call.since)
    }
    return began !== undefined && this.#now() - began <= CALL_BELL_TTL_SECONDS
  }

  /**
   * Publish one call bell (kind 1464) for a phone waiting with the app
   * closed - see `call-bell.ts`. Fire and forget: it never holds up going on
   * or off a call, and a failure costs only the ring, so it is swallowed.
   */
  async #ringBell(state: CallBellState, call: CallMembership): Promise<void> {
    if (this.#opts.protocol) call = captureProtocolData(call)
    // A conference room that has ended rings nobody.
    if (this.#opts.callBell === false || this.#ended()) return Promise.resolve()
    try {
      const prepare = () => {
        this.#opts.protocol?.check('call-bell-preparation')
        if (this.#ended() || this.#left) return undefined
        const credential = this.#self?.credential
        // A device whose pass has run out is not in the room as anybody else
        // sees it, and rings nobody.
        if (credential && credentialExpiresAt(credential) <= this.#now()) return undefined
        return encodeCallBellEvent({ roomId: this.roomId, key: this.#epoch.key, deviceSk: this.#opts.deviceSk, state, call, createdAt: this.#now(), expiresAt: this.#eventExpiration(), ...(credential ? { credential } : {}) })
      }
      const event = this.#opts.protocol ? await this.#opts.protocol.run('call-bell-preparation', prepare) : prepare()
      if (!event) return
      return this.#opts.transport.publish(event).catch(() => {})
    } catch {
      return Promise.resolve()
    }
  }

  /** The call this device says it is on, if any. */
  get call(): CallMembership | undefined {
    return this.#self?.call
  }

  get callJoin(): string | undefined {
    return this.#self?.call ? this.#self.callJoin : undefined
  }

  #autoFleetwing?: { join: string; factory?: FleetwingFactory; legacy: boolean; failed: boolean }

  #mediaProfile(): 1 | 2 {
    return this.#opts.fleetwing || this.#autoFleetwing?.factory || this.#opts.callProfile === 2 ? 2 : 1
  }

  get requiresFleetwing(): boolean {
    return !!this.#opts.fleetwing || !!this.#autoFleetwing?.legacy
  }

  get fleetwingPreparation(): 'preparing' | 'failed' | 'ready' | undefined {
    const state = this.#autoFleetwing
    return !state ? undefined : state.failed ? 'failed' : state.factory ? 'ready' : 'preparing'
  }

  /** Only a verified requirement for this very call starts preparation. Old
   * required clients recognise only the requirement bit. We can commit to
   * that stronger mode for the rest of this join if it would displace no
   * ordinary caller. A late worker can never opt a new join into either mode. */
  #matchFleetwing(views: ParticipantView[]): void {
    const join = this.callJoin, prepare = this.#opts.prepareFleetwing
    if (this.#autoFleetwing?.join !== join) this.#autoFleetwing = undefined
    if (!join || !prepare || this.#opts.fleetwing || this.#left) return
    const current = this.#autoFleetwing
    if (current) {
      if (!current.factory || current.legacy) return
      // A legacy caller can arrive after preparation, or the last ordinary
      // caller can leave. Reconsider only while we have made no commitment.
      const others = views.filter(v => v.call?.id === this.call?.id)
      if (others.some(v => v.fleetwingDevices?.some(d => d !== this.device && !v.fleetwingReadyDevices?.includes(d))) &&
          others.every(v => v.call?.devices.every(d => d === this.device || v.fleetwingDevices?.includes(d)))) {
        current.legacy = true
        void this.#publishEntry(true).catch(() => { /* The next presence carries the requirement too. */ })
      }
      return
    }
    if (!views.some(v => v.call?.id === this.call?.id && v.fleetwingDevices?.some(d => d !== this.device))) return
    this.#autoFleetwing = { join, legacy: false, failed: false }
    const state = this.#autoFleetwing
    void prepare(join).then(factory => {
      if (this.#left || this.#autoFleetwing !== state || this.callJoin !== join) return
      state.factory = factory
      this.#notify()
      if (!state.legacy) void this.#publishEntry(true).catch(() => { /* The next presence carries readiness too. */ })
    }, () => {
      if (this.#left || this.#autoFleetwing !== state || this.callJoin !== join) return
      state.failed = true
      this.#notify()
    })
  }

  /**
   * Stop restating presence on the heartbeat, without leaving the room or
   * its chat.
   *
   * Two tabs of the same browser sign with the same device key, so two
   * `Session`s can exist for one device at once. Ordinary presence merge
   * keeps whichever entry was stamped later, which works when a second
   * device is a genuinely different one - see the mic and monitor
   * arbitration in the app. It does not work for two `Session`s of the
   * *same* device: both go on heartbeating their own view forever, and
   * whichever one last happened to land is "the truth" until the other's
   * next tick overwrites it. One tab correctly saying it carries no tracks
   * is enough to make every listener believe the device's real, live call
   * media has gone, and orphan it - see `advertised` in the app. Pausing
   * here is how the app keeps a second tab open on the same room without
   * that tab's silence contradicting the tab that is actually on the call.
   *
   * The device's last-published entry is left standing; nothing here says
   * it has gone. Safe to call repeatedly.
   *
   * Signalling goes quiet with the heartbeat, and for the same reason. Two
   * tabs share a device key on the wire as well as in the roster: both
   * unwrap every offer addressed to it and both can answer, and the far end
   * has one connection per device key to give. A quiet tab that wins that
   * race answers with a connection carrying nothing, and the person talking
   * in the other tab is audible to nobody until somebody rejoins. So a
   * session that has stopped speaking for this device stops speaking for it
   * altogether - see `Mesh.standDown`.
   */
  pausePresence(): void {
    this.#mesh?.standDown()
    if (this.#protocolTimers) { this.#protocolTimers.cancel('heartbeat'); return }
    if (this.#heartbeatTimer === undefined) return
    clearInterval(this.#heartbeatTimer)
    this.#heartbeatTimer = undefined
  }

  /** Restart the heartbeat `pausePresence` stopped, and take the device's
   *  signalling back with it. A no-op once the session has left. Safe to
   *  call repeatedly. */
  resumePresence(): void {
    this.#mesh?.standUp()
    if (!this.#left && this.#self) this.#startHeartbeat()
  }

  /**
   * A temporary goodbye for this device's call footprint - the room and its
   * chat stay open, unlike `leave()`, which this borrows its shape from.
   *
   * Every peer's mesh keeps exactly one connection per remote device for as
   * long as that device is on the roster at all, camera and microphone
   * aside - see `Mesh#reconcile`. Handing an active call from one tab to
   * another of the same device is not that: it is a second, physically
   * different endpoint that needs the FIRST one's connection gone, not
   * renegotiated, because it has no way to take over a transport it was
   * never party to. This is the same signal a real departure sends -
   * `left`, tracks cleared - so every peer drops its connection to this
   * device cleanly through its own reconciliation, the way it already does
   * for a device that actually left. The device then looks freshly
   * arrived the moment any tab of it - this one taking the call back, or
   * the one that just claimed it - next publishes, which is what makes the
   * peer open a new connection rather than reuse the one just dropped.
   *
   * Unlike `leave()`, nothing here is torn down: the heartbeat this call
   * leaves paused is the caller's to resume, and `#self` is left set so
   * `setCall`, `advertise` and the rest keep working normally.
   */
  async farewellCall(): Promise<void> {
    if (!this.#self || this.#left) return
    const { call: _off, callJoin: _join, ...rest } = this.#self
    this.#self = { ...rest, tracks: [], claims: {} }
    if (this.#opts.node) this.#notify()
    await this.#publishEntry(true, true)
  }

  /**
   * The calls in progress, read off presence: one entry per call id, with
   * everybody who has a device on it. Usually zero or one. Two means two
   * people pressed Start at once, and a client should offer the bigger or
   * the older one and let the other wither.
   *
   * Ordering: participant count descending, then `since` ascending, then
   * call `id` ascending as a plain lower-case hex string comparison. The
   * first two keys can still tie - two calls started by the same number of
   * people at the same second - and insertion order is not the same across
   * two devices reading the same presence, so the id is the final,
   * deterministic tiebreak. Android's roster reader orders calls the same
   * way, key for key, so two clients looking at one room's presence always
   * agree on which call is "the" current one.
   *
   * Only calls some endpoint has been heard on within `CALL_HEARD_SECONDS`
   * (or this device is on) are listed. A call whose every device died
   * without a farewell would otherwise sort first for as long as presence
   * lasts, by its old `since`, and draw everybody who pressed Call into it.
   */
  calls(): CallView[] {
    const byId = new Map<string, CallView>()
    // A call nobody has been heard on lately is one whose devices died
    // without saying so: not offered, so Call starts a fresh one that rings.
    const heard = this.#heardCalls()
    for (const view of this.participants()) {
      if (!view.call || !heard.has(view.call.id)) continue
      let call = byId.get(view.call.id)
      if (!call) byId.set(view.call.id, call = { id: view.call.id, since: view.call.since, participants: [] })
      call.since = Math.min(call.since, view.call.since)
      call.participants.push(view.participant)
    }
    return [...byId.values()].sort(
      (a, b) => b.participants.length - a.participants.length || a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  }

  /**
   * Publish live media tracks to every remote device's peer connection.
   *
   * Own other devices never receive them, because they never get a peer
   * connection in the first place - see `Mesh`. A no-op until `join()` has
   * set up media, and if no `factory` was supplied at all.
   *
   * `audience` is who gets them. Left out, everybody does. Given, it is
   * asked about every remote participant - now, and again for anybody who
   * arrives later - and a participant it refuses is sent nothing, which on
   * that connection means the tracks are removed, not muted: the media
   * never leaves this device for them. That is what lets a person keep an
   * agent in the room and still have a conversation it cannot hear. It
   * holds for media this device sends directly; a forwarder fans out to
   * everybody it carries for, and this cannot narrow that.
   */
  publishTracks(tracks: MediaStreamTrack[], opts: PublishOptions = {}): void {
    this.#mesh?.publish(tracks, opts.audience)
  }

  /** Remote media tracks, attributed to the participant they came from -
   *  never the device - which is the whole point of grouping devices into
   *  one view.
   *
   *  Safe to call at any point in a session's life, and the sensible moment
   *  is BEFORE `join()`: the subscription is held here rather than on the
   *  mesh `join()` builds, so there is no window in which a track can arrive
   *  with nobody listening. Never fires if no `factory` was supplied, which
   *  is a session that was never going to carry media. */
  onRemoteTrack(cb: (t: RemoteTrack) => void): () => void {
    this.#trackListeners.add(cb)
    return () => {
      this.#trackListeners.delete(cb)
    }
  }

  /** Temporary screen-share markup, carried through encrypted signalling and
   * never written to chat history. */
  publishAnnotation(annotation: ScreenAnnotation): void {
    this.#mesh?.publishAnnotation(annotation)
  }

  onAnnotation(cb: (annotation: RemoteAnnotation) => void): () => void {
    this.#annotationListeners.add(cb)
    return () => this.#annotationListeners.delete(cb)
  }

  /** A relay outside test message to exactly one other admitted device,
   *  through encrypted signalling (see `relay-test.ts`). False, and nothing
   *  sent, when there is no call layer or that device is not in the roster. */
  sendRelayTest(device: string, message: { type: 'relay-test'; relayTest: RelayTestRequest } | { type: 'relay-test-result'; relayTest: RelayTestResult }): boolean {
    if (this.#opts.node) return false
    return this.#mesh?.sendRelayTest(device, message) ?? false
  }

  onRelayTest(cb: (message: RemoteRelayTest) => void): () => void {
    this.#relayTestListeners.add(cb)
    return () => this.#relayTestListeners.delete(cb)
  }

  #canUseMessageTimers(channel: string): boolean {
    const clean = channel.trim().toLowerCase()
    return !roomStreamName(clean)
      && !RESERVED_CHANNELS.includes(clean)
      && !clean.startsWith('kithmoot.')
      && clean !== STATS_CHANNEL
      && clean !== BROADCAST_CHANNEL
      && clean !== BROADCAST_LIVE_CHANNEL
      && clean !== CALL_STUDIO_CHANNEL
      && clean !== 'signet-checks-v1'
  }

  /** Attach verified room message timers to this live session and its conversation logs. */
  setMessageTimers(timers: RoomMessageTimers): void {
    this.#opts.messageTimers = timers
    this.#chat?.setMessageTimers(timers)
    for (const [name, log] of this.#channels) {
      if (this.#canUseMessageTimers(name)) log.setMessageTimers(timers)
    }
  }

  /** Purge expired disappearing messages across every conversation log in this session. */
  purgeExpiredMessages(): boolean {
    let purged = this.#chat?.purgeExpired() ?? false
    for (const [name, log] of this.#channels) {
      if (this.#canUseMessageTimers(name) && log.purgeExpired()) purged = true
    }
    return purged
  }

  /** The room's chat log. Only available after a successful `join()` - chat
   *  is a room capability, gated by the same access check as everything
   *  else. */
  get chat(): ChatLog {
    if (!this.#chat) throw new Error('join the room before using chat')
    return this.#chat
  }

  /**
   * A named side channel of this room: the same durable, room-key-rooted
   * chat, under an id and a key derived from the room key for that name,
   * so it rides beside the main conversation rather than in it.
   *
   * Every member can open every channel - a channel is a place to talk,
   * not a secret from the room. What it is for is agents co-ordinating
   * among themselves without filling the people's chat, and a transcript
   * that the people can open when they want it and close when they do not.
   * The people who hold the room key can always read what their agents say
   * to each other, by design: an agent acting for somebody is not owed a
   * conversation its principal cannot see. See `deriveChannel`.
   */
  async assignments(storage: AssignmentStorage): Promise<AssignmentLog> {
    this.#opts.protocol?.check('assignment-construction')
    if (!this.#chat || this.#left) throw new Error('Join the room before opening assignments')
    if (this.#assignmentsOpening) return this.#assignmentsOpening
    if (this.#assignments) return this.#assignments
    const log = new AssignmentLog({
      roomId: this.roomId, roomKey: this.#roomKey, transport: this.#opts.transport,
      deviceSk: this.#opts.deviceSk, identity: this.#opts.identity,
      credential: () => this.#self?.credential, name: this.#name,
      policy: this.#opts.policy, proof: this.#opts.proof, owner: this.#ownerToCarry(),
      now: this.#now, epoch: this.#epochRoot(), storage, expiresAt: this.#eventExpiration(),
    })
    this.#assignments = log
    this.#assignmentsOpening = log.open().then(() => log).catch(e => {
      log.close(); this.#assignments = undefined; throw e
    }).finally(() => { this.#assignmentsOpening = undefined })
    return this.#assignmentsOpening
  }

  /**
   * Told, once, when anything has been written to the room's board: one
   * stored event of its stream is asked for, and the first to arrive is
   * listened for, in whichever epoch the room is in. Nothing is decrypted
   * and no board is loaded, so a client can show that the room's board is
   * in use without opening it. Returns its stop.
   */
  watchBoard(onActive: () => void): () => void {
    if (!this.#chat || this.#left) throw new Error('Join the room before watching its board')
    const watch: { told: boolean; onActive: () => void; stop?: () => void } = { told: false, onActive }
    this.#boardWatches.add(watch)
    this.#listenForBoard(watch)
    return () => { this.#boardWatches.delete(watch); try { watch.stop?.() } catch { /* Already closed. */ } }
  }

  #listenForBoard(watch: { told: boolean; onActive: () => void; stop?: () => void }): void {
    try { watch.stop?.() } catch { /* Already closed. */ }
    watch.stop = undefined
    if (watch.told) return
    const root = this.#epochRoot() ?? { id: this.roomId, key: this.#roomKey }
    const { id } = deriveChannel(root.id, root.key, ROOM_BOARD_CHANNEL)
    watch.stop = this.#opts.transport.subscribe([{ kinds: [KINDS.CHAT], '#d': [id], limit: 1 }], event => {
      if (watch.told || !this.#boardWatches.has(watch) || !verifyEventUncached(event)) return
      watch.told = true
      try { watch.stop?.() } catch { /* Already closed. */ }
      watch.stop = undefined
      try { watch.onActive() } catch { /* A caller's problem, not the room's. */ }
    })
  }

  /**
   * The room's own board: one per room, shared by everybody in it, carried
   * on the room's key and epoch like chat. There is nothing to create, share
   * or join; being in the room is having the board. See `RoomBoardLog`.
   *
   * Loaded on first use, so a room that never opens its board never loads
   * the document library behind it.
   */
  async board(storage: RoomBoardStorage, options: Pick<RoomBoardLogOptions, 'timing'> = {}): Promise<RoomBoardLog> {
    this.#opts.protocol?.check('board-construction')
    if (!this.#chat || this.#left) throw new Error('Join the room before opening its board')
    if (this.#boardOpening) return this.#boardOpening
    // A board its caller closed is opened afresh from this device's copy.
    if (this.#board && !this.#board.closed) return this.#board
    const opening = (async () => {
      const { RoomBoardLog } = await import('./room-board-log.js')
      if (!this.#chat || this.#left) throw new Error('Join the room before opening its board')
      const log = new RoomBoardLog({
        roomId: this.roomId, roomKey: this.#roomKey, transport: this.#opts.transport,
        deviceSk: this.#opts.deviceSk, credential: () => this.#self?.credential,
        renewCredential: () => this.ensureCredential(), name: this.#name,
        policy: this.#opts.policy, proof: this.#opts.proof, owner: this.#ownerToCarry(),
        now: this.#now, epoch: this.#epochRoot(), storage, expiresAt: this.#eventExpiration(),
        ...(options.timing ? { timing: options.timing } : {}),
      })
      // Held before it opens, so a rekey that lands meanwhile reaches it.
      this.#board = log
      try {
        await log.open()
      } catch (e) {
        void log.close()
        if (this.#board === log) this.#board = undefined
        throw e
      }
      if (this.#left) { void log.close(); throw new Error('Join the room before opening its board') }
      return log
    })()
    this.#boardOpening = opening
    void opening.catch(() => {}).finally(() => { if (this.#boardOpening === opening) this.#boardOpening = undefined })
    return opening
  }

  channel(name: string): ChatLog {
    this.#opts.protocol?.check('channel-construction')
    if (!this.#chat) throw new Error('join the room before using a channel')
    const existing = this.#channels.get(name)
    if (existing) return existing
    const broadcastLifetime = name === BROADCAST_CHANNEL ? BROADCAST_PREPARATION_SECONDS
      : name === BROADCAST_LIVE_CHANNEL ? BROADCAST_LEASE_SECONDS
        // Diagnostics asks and reports: minutes, never archived or counted.
        : name === STATS_CHANNEL ? STATS_CHANNEL_SECONDS : undefined
    const expiresAt = broadcastLifetime !== undefined
      ? () => Math.min(this.#now() + broadcastLifetime, this.endsAt ?? Infinity)
      : this.#eventExpiration()
    const conversationChannel = this.#canUseMessageTimers(name)
    const log = new ChatLog({
      isBlocked: participant => this.#blocked(participant),
      transport: this.#opts.transport,
      roomId: this.roomId,
      roomKey: this.#roomKey,
      channel: name,
      credential: this.#self!.credential,
      deviceSk: this.#opts.deviceSk,
      renewCredential: () => this.ensureCredential(),
      name: this.#name,
      policy: this.#opts.policy,
      proof: this.#opts.proof,
      now: this.#now,
      ...(this.#nowMs ? { nowMs: this.#nowMs } : {}),
      ...(this.#epochRoot() ? { epoch: this.#epochRoot() } : {}),
      ...(broadcastLifetime === undefined ? { pastEpochs: this.#pastEpochs } : {}),
      isRemoved: participant => this.#removed.has(participant),
      isKnownDevice: pubkey => this.#entries.has(pubkey),
      ...(this.#ownerToCarry() ? { owner: this.#ownerToCarry() } : {}),
      ...(this.#ownerClaimToCarry() ? { ownerClaim: this.#ownerClaimToCarry() } : {}),
      ...(broadcastLifetime === undefined && this.#opts.archive ? { archive: this.#opts.archive } : {}),
      ...(broadcastLifetime === undefined && this.#opts.receipts ? { receipts: this.#opts.receipts } : {}),
      ...(broadcastLifetime === undefined && this.#opts.onChatAccepted ? { onAccepted: this.#opts.onChatAccepted } : {}),
      ...(conversationChannel && this.#opts.messageTimers ? { messageTimers: this.#opts.messageTimers } : {}),
      ...(conversationChannel && this.#opts.onChatExpired ? { onExpired: this.#opts.onChatExpired } : {}),
      expiresAt,
      ...(this.#opts.node && !this.#opts.node.existing ? { files: this.#opts.allowNodeAttachment ?? 'off' as const } : {}),
      protocol: this.#opts.protocol,
    })
    this.#channels.set(name, log)
    return log
  }

  #ingest(event: Event): void {
    this.#opts.protocol?.check('roster-ingress')
    const entry = decodeRosterEvent(event, {
      roomId: this.roomId,
      roomKey: this.#roomKey,
      now: this.#now(),
      ...(this.#epochRoot() ? { epoch: this.#epochRoot() } : {}),
    })
    if (!entry) return
    // Removed is removed, whatever key an entry arrived under.
    if (this.#removed.has(entry.participant)) return
    if (this.#blocked(entry.participant)) { this.#noteBlockedSpry(entry); return }

    // Every member evaluates every other member's tier for itself. The
    // joiner's own self-check at join() is a courtesy that fails fast; it
    // proves nothing to anybody else, because a modified client - or one
    // simply constructed without a policy - skips it entirely. This is where
    // the gate is actually enforced.
    if (this.#opts.policy) {
      const verdict = evaluateAccess(this.#opts.policy, entry.participant, entry.proof, this.#now(), this.roomId)
      if (!verdict.admitted) return
      // The agent rule, enforced where every rule is: at every reader.
      // `entry.owner` is here only if `decodeRosterEvent` verified it.
      // Our own entry echoing back is exempt: we know we are here.
      if (entry.device !== this.device && !evaluateAgentAccess(this.#opts.policy, entry, (p) => this.#isMember(p), this.#now()).admitted) return
    }

    // Before the presence checks: a stale entry is not presence, but the
    // credential it carries is still a signed fact about its device, and
    // only a newer one is kept.
    this.#noteCredential(entry.device, entry.credential)
    this.#noteSeen(entry.device, entry.updatedAt)
    const devKey = normaliseHex(entry.device)
    const latestCred = this.#newestCredentials.get(devKey)
    if (typeof entry.pqSeal === 'string' && verifiedPqSealEk(entry.pqSeal, latestCred ?? entry.credential)) {
      this.#peerPqSeals.delete(devKey)
      this.#peerPqSeals.set(devKey, entry.pqSeal)
      if (this.#peerPqSeals.size > MAX_NEWEST_CREDENTIALS) {
        this.#peerPqSeals.delete(this.#peerPqSeals.keys().next().value!)
      }
    } else if (latestCred && this.#peerPqSeals.has(devKey) && !verifiedPqSealEk(this.#peerPqSeals.get(devKey), latestCred)) {
      this.#peerPqSeals.delete(devKey)
    }
    if (this.#newestCredentials.has(devKey)) this.#credentialEpoch.set(devKey, this.#epoch.epoch)

    // The presence identity, which is the device key only for an entry that
    // names no page session - see `presenceKey`. Two tabs of one browser
    // sign as one device, and holding them under one key is what let the
    // tab that is only looking overwrite the tab that is on the call.
    const key = presenceKey(entry)
    const existing = this.#entries.get(key)
    if (existing && existing.updatedAt > entry.updatedAt) return

    // Stamped before the presence window opened: not presence, whoever
    // sent it. The roster rides an ephemeral kind that relays are not meant
    // to keep, and in practice every relay this project has been pointed
    // at keeps it and replays the last few dozen entries to a new
    // subscriber - the final heartbeat of every device that ever died
    // without saying goodbye, minutes or hours old. Judged by when it was
    // heard, such an entry would be a live device for the whole timeout,
    // with a peer connection opened to it and a tile on screen. So an
    // entry is admitted only if the device that stamped it did so inside
    // the window; from then on it lives by when it is heard (`#seenAt`)
    // and by whether its media is flowing. The price is stated: a device
    // whose clock runs more than the window behind ours is never admitted,
    // where it used to be admitted and evicted five seconds later, for
    // ever. Refused is honest; flickering was not.
    if (entry.updatedAt < this.#now() - (this.#opts.timing?.presenceTtlSeconds ?? PRESENCE_TTL_SECONDS)) return

    if (entry.left) {
      // A farewell. The device goes now, not when its presence lapses, and
      // the moment it left is kept so a slower relay delivering something it
      // said earlier cannot put it back in the room. Per page session, not
      // per device: one tab handing a live call to another tab says goodbye
      // for itself, and that must not suppress the entries the tab taking
      // the call is publishing in the same second under the same device key.
      if (key === this.#selfKey()) return
      this.#departed.set(key, entry.updatedAt)
      if (!existing) return
      this.#entries.delete(key)
      this.#seenAt.delete(key)
      this.#heardAt.delete(key)
      this.#notify()
      return
    }

    const leftAt = this.#departed.get(key)
    if (leftAt !== undefined) {
      // Stamped at or before the farewell: delivered late, not come back.
      if (entry.updatedAt <= leftAt) return
      // Stamped after it: they really are back, and this is an arrival.
      this.#departed.delete(key)
    }

    if (existing?.nameAt !== undefined && (entry.nameAt ?? 0) < existing.nameAt) {
      entry.name = existing.name
      entry.nameAt = existing.nameAt
    }
    this.#entries.set(key, entry)
    const profile = entry.profile, at = entry.profileAt
    if (profile && at !== undefined && entry.participant !== this.participant && !this.#blocked(entry.participant) && !isQuietPolicy(this.#opts.policy)) {
      const previous = this.#roomProfiles.get(entry.participant)
      if (!previous || newerProfile(profile.event, previous.profile.event) || profile.event.id === previous.profile.event.id && at > previous.at) {
        this.#roomProfiles.set(entry.participant, { profile, at })
        if (this.#roomProfiles.size > 256) this.#roomProfiles.delete(this.#roomProfiles.keys().next().value!)
      }
    }
    const live = entry.liveRecording
    if (live && verifyLiveRecordingState({ roomId: this.roomId, state: live, authority: this.#opts.authority,
      participant: entry.participant, device: entry.device, call: entry.call?.id, profile: entry.recordingProfile })) {
      const held = this.#liveRecordings.get(key)
      if (!held || live.recording.version > held.state.recording.version ||
          (live.recording.version === held.state.recording.version && JSON.stringify(live) === JSON.stringify(held.state))) {
        this.#liveRecordings.set(key, { state: live, sentAt: Math.max(entry.updatedAt, held?.sentAt ?? 0) })
      }
    }
    this.#seen.add(entry.participant)
    if (key !== this.#selfKey()) {
      const now = this.#now()
      this.#seenAt.set(key, now)
      // Only a newer restatement is news: the same event again, from a
      // second relay or a replay on reconnect, says nothing new.
      if (!existing || entry.updatedAt > existing.updatedAt) this.#heardAt.set(key, existing ? now : Math.min(now, entry.updatedAt))
    }

    // A device we had not seen before has arrived, so tell it we are here.
    // Never for our own entry echoing back, never for a device we already
    // knew, and never in answer to somebody else's answer - each of those
    // would be an answer to something that was not an arrival, and the last
    // of them would not terminate.
    if (!existing && !entry.reply && entry.device !== this.device) this.#scheduleReply()

    this.#notify()
  }

  /** decodeRosterEvent is written never to throw because this runs inside a
   *  relay subscription handler; a throwing caller callback would undo all of
   *  that, so listeners are guarded here too. */
  #notify(): void {
    const views = this.participants()
    this.#matchFleetwing(views)
    this.#pendingRosterNotification = false
    for (const listener of this.#listeners) {
      try {
        listener(views)
      } catch {
        // A caller's render() is not allowed to close the room.
      }
    }
  }

  #blocked(participant: string): boolean {
    if (participant === this.participant) return false
    try { return this.#opts.isBlocked?.(participant) === true } catch { return true }
  }

  /** Re-evaluate live media peers and retained chat after a local block change.
   * The mesh subscribes to this same roster notification and closes the peer. */
  refreshContactPolicy(): void {
    if (this.#left) return
    this.#chat?.refreshPolicy()
    for (const log of this.#channels.values()) log.refreshPolicy()
    this.#notify()
  }

  /** The verified proof carried by an agent, for explicit context grants. */
  agentOwnership(participant: string): AgentOwnership | undefined {
    if (this.#blocked(participant)) return undefined
    const proof = [...this.#entries.values()].find(e => e.participant === participant && e.agent && e.owner && verifyAgentOwnership(e.owner, { agent: participant, now: this.#now() }).ok)?.owner
    return proof ? structuredClone(proof) : undefined
  }

  /** Keep only what the Spry registrar needs from a blocked participant's
   *  entry, after the same admission and presence checks as anybody else. */
  #noteBlockedSpry(entry: RosterEntry): void {
    if (this.#opts.policy) {
      if (!evaluateAccess(this.#opts.policy, entry.participant, entry.proof, this.#now(), this.roomId).admitted) return
      if (!evaluateAgentAccess(this.#opts.policy, entry, (p) => this.#isMember(p), this.#now()).admitted) return
    }
    if (entry.updatedAt < this.#now() - (this.#opts.timing?.presenceTtlSeconds ?? PRESENCE_TTL_SECONDS)) return
    if (entry.left) { this.#blockedSpry.delete(entry.device); return }
    const fresh = !this.#blockedSpry.has(entry.device)
    this.#blockedSpry.set(entry.device, { seen: this.#now(), row: { device: entry.device, participant: entry.participant, agent: entry.agent === true,
      ...(entry.spryKey ? { spryKey: entry.spryKey } : {}), ...(entry.call ? { call: entry.call.id } : {}) } })
    if (this.#blockedSpry.size > 256) this.#blockedSpry.delete(this.#blockedSpry.keys().next().value!)
    // Only a registrar listens for this; nothing on screen changes.
    if (fresh) this.#notify()
  }

  /** The entries `participants()` reads: lapsed devices swept, blocked and
   *  participants out, the room's agent policy applied. */
  #presentEntries(includeBlocked = false): RosterEntry[] {
    // Swept on read as well as on a timer, so a caller reading the roster
    // never sees a device that lapsed since the last sweep. Eviction queues
    // a notification so media peers receive the same fresh answer too.
    this.#evictLapsed()
    const fresh = [...this.#entries.values()].filter(entry => includeBlocked || !this.#blocked(entry.participant))
    const present = new Set(fresh.map((entry) => entry.participant))
    // A proof can expire while its roster entry is still fresh. In rooms
    // requiring an owned agent, expiry must end admission on this read.
    return this.#opts.policy?.agents === 'owned-by-members'
      ? fresh.filter((entry) => evaluateAgentAccess(this.#opts.policy, entry, (principal) => present.has(principal), this.#now()).admitted)
      : fresh
  }

  /**
   * Each present device's Spry key claim, one row per device, from the same
   * entries `participants()` uses, plus admitted devices of participants
   * this device blocked: a block is never revealed, so it must not cost them
   * the room's relay. What a paired owner's app registers with its node and
   * what decides whether a room's grant may be sealed. This device is
   * included once its own entry has echoed back.
   */
  spryRoster(): SpryRosterEntry[] {
    if (this.#opts.node) return []
    const rows = new Map<string, SpryRosterEntry>()
    for (const entry of this.#presentEntries(true)) {
      if (this.#removed.has(entry.participant)) continue
      const old = rows.get(entry.device)
      const row: SpryRosterEntry = {
        device: entry.device, participant: entry.participant, agent: entry.agent === true,
        ...(entry.spryKey ? { spryKey: entry.spryKey } : {}), ...(entry.call ? { call: entry.call.id } : {}),
      }
      // Two tabs of one device share its key; keep whichever says more.
      if (!old || (!old.call && row.call) || (!old.spryKey && row.spryKey)) rows.set(entry.device, { ...old, ...row })
    }
    const cutoff = this.#now() - (this.#opts.timing?.presenceTtlSeconds ?? PRESENCE_TTL_SECONDS)
    for (const [device, held] of this.#blockedSpry) {
      if (held.seen < cutoff || this.#removed.has(held.row.participant)) { this.#blockedSpry.delete(device); continue }
      if (!rows.has(device)) rows.set(device, { ...held.row })
    }
    return [...rows.values()]
  }

  /** Every admitted page/app session, without participant or device-key
   * collapsing. Migration must cover all of them, including blocked people
   * (a local block must not remove their room access). Older sessions without
   * a session ID cannot participate safely and require an app update. */
  /** Provision current source devices without requiring a coordinated
   * session-id readiness barrier. Invalid or expired remote passes receive no
   * grant; their original members can renew and ask the keeper later. */
  nodeMigrationDevices(): { device: string; participant: string; credential: DeviceCredential }[] {
    if (this.#left || this.#closed || !this.#self) throw Error('Open this room before moving it')
    const entries = [...this.#presentEntries(true), { ...this.#self, device: this.device, participant: this.participant }]
    const devices = new Map<string, { device: string; participant: string; credential: DeviceCredential }>()
    for (const entry of entries) {
      if (this.#removed.has(entry.participant)) continue
      const proof = verifyDeviceCredential(entry.credential, { roomId: this.roomId, now: this.#now() })
      if (!proof.ok || proof.device !== entry.device || proof.participant !== entry.participant) continue
      devices.set(entry.device, { device: entry.device, participant: entry.participant, credential: JSON.parse(JSON.stringify(entry.credential)) as DeviceCredential })
    }
    if (!devices.has(this.device)) throw Error('This device must renew its room pass before moving')
    return [...devices.values()]
  }

  nodeMigrationRoster(): { device: string; sid: string; participant: string; credential: DeviceCredential; call?: string }[] {
    if (this.#left || this.#closed || !this.#self) throw Error('Open this room before migrating it')
    const entries = [...this.#presentEntries(true).filter(entry => !this.#removed.has(entry.participant)), { ...this.#self, device: this.device, sid: this.sid, participant: this.participant }]
    const rows = new Map<string, { device: string; sid: string; participant: string; credential: DeviceCredential; call?: string }>()
    for (const entry of entries) {
      if (!entry.sid || !/^[A-Za-z0-9_-]{8,128}$/.test(entry.sid)) throw Error('Every active client needs an update before this room can migrate')
      const proof = verifyDeviceCredential(entry.credential, { roomId: this.roomId, now: this.#now() })
      if (!proof.ok || proof.device !== entry.device || proof.participant !== entry.participant) throw Error('An active device must renew its room credential before migrating')
      rows.set(`${entry.device}:${entry.sid}`, { device: entry.device, sid: entry.sid, participant: entry.participant,
        credential: JSON.parse(JSON.stringify(entry.credential)) as DeviceCredential, ...(entry.call ? { call: entry.call.id } : {}) })
    }
    return [...rows.values()]
  }

  participants(): ParticipantView[] {
    const entries = this.#presentEntries()
    // Our own claims as they stand now, not as the relay last echoed them.
    // A claim is published and comes back a round trip later - longer on a
    // slow relay - and a client enforcing the answer in between would see
    // its other device still holding the microphone and mute the one the
    // person has just unmuted, for good: the echo that follows says this
    // device holds it, muted.
    const self = this.#self && !this.#left ? this.#self : undefined
    const mine = (entry: RosterEntry) => entry.device === this.device && entry.sid === this.sid
    const roleEntries = self
      ? [...entries.filter((entry) => !mine(entry)), { ...(entries.find(mine) ?? { participant: this.participant, device: this.device }), claims: self.claims } as RosterEntry]
      : entries
    const roles = resolveSingularRoles(roleEntries)
    const byParticipant = new Map<string, ParticipantView>()
    /** When the name currently held for a participant was last restated. */
    const nameStamp = new Map<string, number>()
    const zapStamp = new Map<string, number>()
    /** Which call a participant is held to be on, and when that was last restated. */
    const callStamp = new Map<string, { id: string; at: number }>()
    /** The page session each device is currently to be dealt with as, and
     *  how good a claim the entry that named it had - see `#sessionOf`. */
    const sessions = new Map<string, { sid: string; rank: number; at: number }>()
    // Capability belongs to the actual endpoint carrying media. An idle,
    // updated tab must not qualify an older call tab sharing its device key.
    const recordingPresence = new Map<string, RosterEntry>()

    for (const entry of entries) {
      let view = byParticipant.get(entry.participant)
      if (!view) {
        view = { participant: entry.participant, devices: [], tracks: [] }
        byParticipant.set(entry.participant, view)
      }
      // One name per person, not one per device. A participant's devices
      // normally agree; when they do not - a name changed on the phone and
      // not yet on the laptop - the most recently restated entry wins, so
      // every member of the room settles on the same answer rather than on
      // whichever entry happened to arrive first.
      const own = self && mine(entry)
      const name = own ? this.#name : entry.name
      const namedAt = (own ? this.#nameAt : entry.nameAt) ?? entry.updatedAt * 1000
      if (name !== undefined && (view.name === undefined || namedAt >= (nameStamp.get(entry.participant) ?? 0))) {
        view.name = name
        nameStamp.set(entry.participant, namedAt)
      }
      // One entry per device until two tabs of one browser are in the same
      // room; the device is still one device, so it appears once.
      if (!view.devices.includes(entry.device)) view.devices.push(entry.device)
      if (entry.sid !== undefined) {
        // Which of a device's page sessions a peer connection belongs to.
        // The one on the call, ahead of the one that is only looking: the
        // second tab publishes an entry simply to be in the room, and a
        // connection rebuilt onto that tab would be rebuilt onto a tab with
        // nothing to send. Between two of equal standing, the fresher.
        const rank = entry.call ? 2 : entry.tracks.length > 0 ? 1 : 0
        const held = sessions.get(entry.device)
        if (!held || rank > held.rank || (rank === held.rank && entry.updatedAt >= held.at)) {
          sessions.set(entry.device, { sid: entry.sid, rank, at: entry.updatedAt })
        }
      }
      // Per device: a person's laptop can speak the new call profile while
      // their phone, on an older build, cannot, and a pair is negotiated
      // device to device.
      if (entry.callProfile !== undefined) {
        view.callProfiles = view.callProfiles ?? {}
        view.callProfiles[entry.device] = entry.callProfile
      }
      const previousRecordingPresence = recordingPresence.get(entry.device)
      const recordingRank = entry.call ? 2 : entry.tracks.length > 0 ? 1 : 0
      const previousRecordingRank = previousRecordingPresence?.call ? 2 : previousRecordingPresence?.tracks.length ? 1 : 0
      if (!previousRecordingPresence || recordingRank > previousRecordingRank ||
          (recordingRank === previousRecordingRank && entry.updatedAt >= previousRecordingPresence.updatedAt)) recordingPresence.set(entry.device, entry)
      if (entry.agent === true) view.agent = true
      if (entry.agent === true && entry.requestReceipts === true) view.requestReceipts = true
      if (entry.agent === true && entry.fileCapabilities !== undefined &&
          (view.fileCapabilities === undefined || entry.fileCapabilities.updatedAt >= view.fileCapabilities.updatedAt)) {
        view.fileCapabilities = entry.fileCapabilities
      }
      // The address follows the name's rule: the most recently restated one
      // wins, so an agent restarted with a new address is not shown the old
      // one off a device entry that has yet to lapse.
      if (entry.agent === true && entry.zap !== undefined && (view.zap === undefined || entry.updatedAt >= (zapStamp.get(entry.participant) ?? 0))) {
        view.zap = entry.zap
        zapStamp.set(entry.participant, entry.updatedAt)
      }
      // Verified at decode, or not here at all. One proof per person is
      // enough: every device of one agent names the same principal.
      if (entry.owner && !view.owner) {
        if (verifyAgentOwnership(entry.owner, { agent: entry.participant, now: this.#now() }).ok) {
          view.owner = { principal: entry.owner.principal, ...(entry.owner.label !== undefined ? { label: entry.owner.label } : {}) }
        } else if (inspectAgentOwnershipSignature(entry.owner, { agent: entry.participant, now: this.#now() }).ok && !view.ownerClaim) {
          view.ownerClaim = { principal: entry.owner.principal, ...(entry.owner.label !== undefined ? { label: entry.owner.label } : {}) }
        }
      }
      if (entry.ownerClaim && !view.ownerClaim) {
        view.ownerClaim = { principal: entry.ownerClaim.principal, ...(entry.ownerClaim.label !== undefined ? { label: entry.ownerClaim.label } : {}) }
      }
      if (entry.callDeclined) {
        view.declinedCalls ??= []
        view.declinedCalls.push(entry.callDeclined)
      }
      for (const track of entry.tracks) view.tracks.push({ ...track, device: entry.device })
      // Per device, not per person: two of somebody's devices can be in the
      // same room and only one of them publicly reachable, and it is that one
      // a pair would be carried by.
      if (entry.assist) {
        view.assist = view.assist ?? []
        view.assist.push({ ...entry.assist, device: entry.device })
      }
      // Off a call is off at once, here: a device that has stepped off is
      // not shown on it while its echo is on the way, or for good when its
      // pass has run out and nothing can be published to echo.
      const entryCall = self && mine(entry) && !self.call ? undefined : entry.call
      if (entryCall) {
        const held = callStamp.get(entry.participant)
        if (!view.call || held === undefined || entry.updatedAt > held.at && entryCall.id !== held.id) {
          // A newer entry on a different call replaces the old answer.
          view.call = { id: entryCall.id, since: entryCall.since, devices: [entry.device] }
          callStamp.set(entry.participant, { id: entryCall.id, at: entry.updatedAt })
        } else if (entryCall.id === view.call.id) {
          view.call.since = Math.min(view.call.since, entryCall.since)
          if (!view.call.devices.includes(entry.device)) view.call.devices.push(entry.device)
          if (entry.updatedAt > held.at) callStamp.set(entry.participant, { id: held.id, at: entry.updatedAt })
        }
      }
    }

    for (const [participant, assigned] of roles) {
      const view = byParticipant.get(participant)
      if (!view) continue
      view.mic = assigned.mic
      view.monitor = assigned.monitor
    }

    for (const view of byParticipant.values()) {
      if (view.call?.devices.every(device => {
        const endpoint = recordingPresence.get(device)
        return endpoint?.call?.id === view.call?.id && endpoint?.callAway === true
      })) view.callAway = true
      for (const device of view.devices) {
        const profile = recordingProfile(recordingPresence.get(device)?.recordingProfile)
        if (profile) {
          view.recordingProfiles ??= {}
          view.recordingProfiles[device] = profile
        }
        const session = sessions.get(device)
        if (!session) continue
        view.sids = view.sids ?? {}
        view.sids[device] = session.sid
        const endpoint = recordingPresence.get(device)
        if (endpoint?.sid === session.sid && endpoint.call && endpoint.call.id === view.call?.id &&
            view.call.devices.includes(device) && endpoint.callJoin) {
          view.callJoins ??= {}
          view.callJoins[device] = endpoint.callJoin
          if (endpoint.fleetwing === 1) (view.fleetwingDevices ??= []).push(device)
          if (endpoint.fleetwingReady === 1) (view.fleetwingReadyDevices ??= []).push(device)
        }
      }
    }

    return [...byParticipant.values()]
  }

  onChange(cb: (views: ParticipantView[]) => void): () => void {
    this.#listeners.add(cb)
    return () => this.#listeners.delete(cb)
  }

  onDescriptor(cb: (descriptor: RoomDescriptor) => void): () => void {
    this.#descriptorListeners.add(cb)
    if (this.#descriptor) cb(this.#descriptor)
    return () => this.#descriptorListeners.delete(cb)
  }

  /** Bounded per-device adverts, after admission, epoch and removal checks. */
  peerDescriptors(): RoomDescriptor[] {
    return [...this.#peerDescriptors.values()].map(value => value.descriptor)
      .filter(descriptor => !this.#removed.has(descriptor.participant))
  }
  onPeerDescriptors(cb: () => void): () => void {
    this.#peerDescriptorListeners.add(cb)
    cb()
    return () => this.#peerDescriptorListeners.delete(cb)
  }

  /**
   * Say goodbye and close everything.
   *
   * Resolves once the farewell has been accepted by a relay or refused by
   * every one of them, and never rejects. A process that exits the instant
   * `leave()` returns has not said goodbye: the publish is a socket write
   * that has not happened yet, and the room waits out the presence timeout
   * for a device that meant to leave politely. Await it before exiting.
   * A required credential-retention handoff is also awaited before releasing
   * its private candidate. It has no timeout: uncertainty cannot prove absence.
   * Everything else here is immediate.
   */
  leave(): Promise<void> {
    if (this.#nativeBinding) { this.#nativeRevoked = true; this.#nativeDiscard?.(); this.#nativeBinding.revoke() }
    this.#admissionAbort.abort()
    this.#protocolTimers?.close()
    // The last thing this device says is an entry claiming nothing,
    // publishing nothing, and marked `left`. That releases a singular role
    // and takes the tile off everybody's screen at once, rather than making
    // the room wait out the presence timeout - and, more expensively, making
    // every other device escalate its route ladder chasing a peer that has
    // gone. A device that is simply switched off is removed by that timeout
    // anyway - so there is only one path to test.
    let farewell: Promise<void> = Promise.resolve()
    if (this.#self && !this.#left) {
      const { call: off, callJoin: _join, ...rest } = this.#self
      this.#self = { ...rest, tracks: [], claims: {} }
      // The last one off a call rings it closed, inside the same bound as
      // the farewell, because the transport may be closed the moment this
      // resolves.
      const bell = off && !this.#othersOnCall(off.id) ? this.#ringBell('end', off) : Promise.resolve()
      // Flagged the same way an answer is, because a farewell is not an
      // arrival either: without it, the last thing a leaving device does is
      // provoke every remaining device into re-announcing at it. And flagged
      // `left`, so everybody else drops this device now rather than when its
      // presence lapses - see `RosterEntry.left`.
      //
      // Bounded, because a relay that never acknowledges must not hold a
      // caller that is trying to go: measured, a farewell to a relay that
      // was mid-reconnect kept a test process alive for a quarter of an
      // hour. Past the bound the goodbye is simply lost, and the room evicts
      // this device on the timeout as it always did.
      const publish = Promise.all([this.#publishEntry(true, true).catch(() => {}), bell]).then(() => {})
      const bound = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, FAREWELL_BOUND_MS)
        ;(timer as unknown as { unref?: () => void }).unref?.()
      })
      farewell = Promise.race([publish, bound])
    }

    this.#left = true
    for (const sk of this.#sealKeys.values()) sk.fill(0)
    this.#sealKeys.clear()
    this.#wipePqSealKeys()
    this.#peerPqSeals.clear()
    this.#rekeyShardsByPrimary.clear()
    if (this.#replyTimer !== undefined) clearTimeout(this.#replyTimer)
    this.#replyTimer = undefined
    if (this.#heartbeatTimer !== undefined) clearInterval(this.#heartbeatTimer)
    this.#heartbeatTimer = undefined
    if (this.#sweepTimer !== undefined) clearInterval(this.#sweepTimer)
    this.#sweepTimer = undefined
    if (this.#renewalTimer !== undefined) clearTimeout(this.#renewalTimer)
    this.#renewalTimer = undefined
    this.#unsub?.()
    this.#declineWatch?.()
    this.#declineWatch = undefined
    this.#unsubDescriptor?.()
    this.#unsubDescriptor = undefined
    this.#unsubRekey?.()
    this.#unsubRekey = undefined
    this.#pendingRekeys.clear()
    this.#dropHeldRekey()
    this.#closeMemberDesk()
    if (this.#epochRetryTimer !== undefined) clearTimeout(this.#epochRetryTimer)
    this.#epochRetryTimer = undefined
    this.#setAwaitingEpoch(false)
    this.#mesh?.close()
    this.#chat?.close()
    this.#assignments?.close()
    void this.#board?.close()
    this.#board = undefined
    for (const watch of this.#boardWatches) { try { watch.stop?.() } catch { /* The transport has gone. */ } }
    this.#boardWatches.clear()
    for (const log of this.#channels.values()) log.close()
    this.#channels.clear()
    this.#listeners.clear()
    this.#descriptorListeners.clear()
    this.#peerDescriptorListeners.clear()
    this.#peerDescriptors.clear()
    this.#entries.clear()
    this.#roomProfiles.clear()
    this.#seenAt.clear()
    this.#heardAt.clear()
    const retention = this.#retentionWork?.catch(() => {}).then(() => {
      this.#discardPendingCredential()
    }) ?? Promise.resolve().then(() => { this.#discardPendingCredential() })
    return Promise.all([farewell, retention]).then(() => {})
  }
  /** A native embedding calls this only after revocation and joined work,
   * with owned input buffers. No permission check is needed to erase data. */
  disposeProtocolSecrets(): void {
    if (!this.#opts.protocol || !this.#left || this.#joinWork || this.#credentialWork || this.#retentionWork) throw new Error('join native session cleanup before erasing secrets')
    this.#roomKey.fill(0); this.#epoch.key.fill(0); this.#epochSecret.secret.fill(0)
    for (const key of this.#sealKeys.values()) key.fill(0)
    this.#sealKeys.clear()
    this.#wipePqSealKeys()
    this.#peerPqSeals.clear()
    this.#rekeyShardsByPrimary.clear()
    this.#dropHeldRekey()
    for (const secret of this.#secrets.values()) secret.fill(0)
    this.#secrets.clear()
    for (const past of this.#pastEpochs) past.root?.key.fill(0)
    this.#pastEpochs = []; this.#discardPendingCredential()
  }
}
