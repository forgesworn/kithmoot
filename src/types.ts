import type { AgentFileCapabilities } from './agent-file-capabilities.js'
import type { Reachability } from './reachability.js'
import type { LiveRecordingState } from './live-recording.js'
import type { RoomProfile } from './room-profile.js'
import type { SpryOffer } from './spry.js'
// `DeviceCredential`, `AccessTier`, `AgentRule`, `RoomPolicy` and `KindredProof`
// moved to @forgesworn/fold-kit (see the T2.1 codec cutover). Imported as types
// rather than redeclared, so there is exactly one definition of each. Everything
// else below - the roster, media and descriptor types, which need `Reachability`
// and did not move - stays here.
import type { DeviceCredential, AccessTier, AgentRule, RoomPolicy, KindredProof } from '@forgesworn/fold-kit'

export type { DeviceCredential, AccessTier, AgentRule, RoomPolicy, KindredProof }

/** What a device may do with a track. */
export type TrackRole = 'camera' | 'mic' | 'screen' | 'screen-audio'

/** Roles that are singular per participant, because two of them break the call. */
export type SingularRole = 'mic' | 'monitor'

export interface TrackAdvert {
  trackId: string
  role: TrackRole
  /** The device muted this track itself - `track.enabled = false` at the
   *  source, not a listener's own volume choice. Absent means not muted,
   *  which keeps the wire byte-identical for a client that has never heard
   *  of the field. Only the literal `true` counts - see `dedupeTrackAdverts`. */
  muted?: true
}

/**
 * A principal's signed statement that an agent is theirs.
 *
 * Signed by the principal over the agent's key, its own, when it was
 * issued, until when, and what the principal calls the agent. Room
 * independent: it is a fact about two keys, renewed at most every 30 days and carried into
 * every room. What a client shows as "agent of" comes only from a proof it
 * verified itself; the codecs drop one that fails before anybody sees it.
 * See `ownership.ts`.
 */
export interface AgentOwnership {
  /** The agent's participant pubkey. */
  agent: string
  /** Who it acts for. */
  principal: string
  /** Unix seconds. */
  issuedAt: number
  /** Unix seconds. Absent on legacy proofs, which are display-only. */
  expiresAt?: number
  /** What the principal calls the agent, sanitised like a display name. */
  label?: string
  /** Schnorr by the principal. */
  sig: string
}

/**
 * A local, measured view of what this device is being asked to send.
 *
 * `peers` is the number of OTHER devices being sent to, so mesh cost is
 * `peers x perPeerBps` directly - the `(N-1)` is already applied by the
 * caller counting the room minus itself.
 *
 * This rides the wire inside an `AssistOffer`, which is why it lives here
 * rather than in `forwarder.ts` where it is used. Putting the estimate on the
 * wire rather than a derived "spare bandwidth" figure is deliberate: every
 * client then computes spare capacity with the same function from the same
 * numbers, so a deterministic selection stays deterministic even when two
 * clients disagree about what headroom to leave.
 */
export interface CapacityEstimate {
  /** Measured upload capacity, bits per second. */
  uplinkBps: number
  /** How many other devices this one is sending to. */
  peers: number
  /** Measured or configured send bitrate per peer, bits per second. */
  perPeerBps: number
}

/**
 * An offer to carry other people's media.
 *
 * This is what turns the room from something we host into something the
 * people in it host. A member that is publicly reachable can absorb the pairs
 * who cannot reach each other, using plain WebRTC and nobody's TURN server -
 * and unlike a fixed relay, there are more of these the more people arrive.
 *
 * **It is a claim, exactly as a display name is.** Nothing here is checked,
 * and nothing here can be: a device can advertise a gigabit uplink it does
 * not have, or `public` reachability from behind a NAT. The mitigation is not
 * a trust system, it is that a relay which cannot do the job shows up as a
 * connection that will not come up, and gets replaced - see
 * `selectAssistant`'s `exclude`. What a lie can cost is one failed attempt
 * and a fallback, which is the same thing an honest volunteer closing their
 * laptop costs.
 *
 * Note what a volunteer is not: it is not a forwarder. A forwarder is given
 * the room id and never the room key, so it cannot read what it carries. A
 * volunteer is a member of the room and holds the key - and has to be
 * directly connected to both ends of a pair to carry them, which is how it
 * receives their media as an ordinary participant anyway. **Relaying gives it
 * nothing it did not already have.** What it still cannot do is present one
 * member's media as another's, because `deriveMediaKey(roomKey, sender)`
 * binds a frame to whoever sent it. See `peer-relay.ts`.
 */
export interface AssistOffer {
  /**
   * How reachable this device measured itself to be - see
   * `classifyReachability`. Only `public` is any use as a relay, and it is
   * carried rather than assumed so a reader can see why a device was passed
   * over.
   */
  reachability: Reachability
  /** What this device's uplink is, and what it is already spending on its
   *  own call. Spare capacity is derived from this by every client
   *  identically - see `spareUplinkBps`. */
  capacity: CapacityEstimate
  /** How many pairs it is already relaying for. */
  relaying: number
  /** The most pairs it is willing to relay for, whatever its spare uplink
   *  works out to. Clamped to `MAX_ASSISTED_PAIRS` on the way in, so a device
   *  cannot volunteer itself into carrying the whole room. */
  maxRelayed: number
}

export interface RosterEntry {
  /** The person. */
  participant: string
  /**
   * What this person would like to be called.
   *
   * Self-asserted, always: anybody can type anything, and nothing here or
   * anywhere else checks it. It is a label on a pubkey, never a substitute
   * for one - `sanitiseDisplayName` bounds what it can look like, and every
   * renderer is required to show a short pubkey beside it so two people
   * called "Robin" stay apart and an impersonation is visible.
   *
   * Absent when nobody typed one, which keeps the wire byte-identical for
   * anyone who does not use this at all.
   */
  name?: string
  /** When this name was chosen, in Unix milliseconds. Heartbeats keep it. */
  nameAt?: number
  /** The participant's own Nostr metadata, inside the room encryption. */
  profile?: RoomProfile
  profileAt?: number
  /** This endpoint. */
  device: string
  /**
   * This device speaks fixed media slots, reliable signalling and pair
   * health - see `docs/protocol.md` "Profile 2 additions". Only the exact
   * number `2` counts; anything else, including a decode of the wrong
   * type, is treated as absent. Absent means profile 1, which is every
   * client before this field existed and is also the safe fallback for a
   * malformed value - a device that cannot prove it speaks profile 2 is
   * assumed not to, never assumed to regardless.
   *
   * This is why the wire profile tag (`kithmoot: '1'`, `SIGNAL_PROFILE`)
   * is not bumped for any of this: an unknown profile tag must not enable
   * new semantics, so the capability lives here, on the one thing each
   * device already publishes about itself, instead.
   */
  callProfile?: number
  /** Requires signed Fleetwing frames for this call join. */
  fleetwing?: 1
  /** Can use signed frames with a device that requires them, for this join. */
  fleetwingReady?: 1
  /**
   * This device's Spry signing key for this room: the x-only public key of
   * `spryDeviceKey(deviceSk)`, 64 lowercase hex (`spry-key.ts`). A claim like
   * `callProfile`; a malformed value is dropped, never the entry. A paired
   * owner's app registers it with its Spry node so the room's relay grant can
   * be sealed to admitted devices. Absent on clients before this field.
   */
  spryKey?: string
  /** Exact 2 means this device explains signed audio/video capture notices.
   * Absent/unknown devices must not have their video included in an app-made
   * recording. This is a UI capability claim, not proof of identity or consent. */
  recordingProfile?: 2 | 3 | 4
  /** Complete warning carried by this authenticated presence entry. */
  liveRecording?: LiveRecordingState
  /**
   * Which page session of `device` published this, when it said.
   *
   * Eight lower-case hex characters, minted once per page session and never
   * reused. A device key is per browser profile, not per tab: two tabs of
   * one room sign as the same device, so without this they are one identity
   * on the wire and the later heartbeat silently replaces the earlier one -
   * including the one carrying live media. Readers therefore treat
   * `device|sid` as the presence identity: two tabs are two entries, a
   * farewell removes only the tab that sent it, and a peer connection is
   * bound to the page session it was negotiated with rather than to the
   * device key, because a new page session is a physically different
   * endpoint that cannot take over a transport it was never party to.
   *
   * Absent means unknown, and is treated exactly as this field never
   * existed - one entry per device, last writer wins. So the wire stays
   * byte-identical for a client that has never heard of it.
   */
  sid?: string
  /** Proof that `device` speaks for `participant` in this room. */
  credential: DeviceCredential
  /** Canonical base64url ML-KEM-768 encapsulation key bound by `credential`'s `pqseal` tag. */
  pqSeal?: string
  /** This participant's kindred proof, so every other member can evaluate
   *  their tier for itself rather than trusting them to have self-checked.
   *  Inside the room-key ciphertext, so relays never see it. Absent in an
   *  open room, where there is nothing to prove. */
  proof?: KindredProof
  /** Tracks this device is publishing. */
  tracks: TrackAdvert[]
  /** Singular roles this device is claiming, with the time of the claim. */
  claims: Partial<Record<SingularRole, number>>
  /** Unix seconds; used for staleness. */
  updatedAt: number
  /**
   * This device's offer to relay for others, when it is making one.
   *
   * Absent whenever it is not, which is the default and which keeps the wire
   * byte-identical for a client that does not implement peer assist at all.
   * Consent is not optional here: relaying spends somebody else's bandwidth
   * and battery, so this field only ever appears because a person turned it
   * on, and it disappears again the moment they turn it off - see
   * `RoomSession.setAssist`.
   */
  assist?: AssistOffer
  /** True when this entry is not an arrival: an answer to somebody else's
   *  arrival, or the empty entry a device publishes as it leaves. Neither
   *  provokes an answer, which is what stops the room talking to itself for
   *  ever. Absent on a first announcement. */
  reply?: boolean
  /**
   * True when this device is an automated participant: an agent that acts
   * for a person, or for itself, and is in the room to read, write and
   * listen rather than to be looked at.
   *
   * Self-declared, and a claim like everything else here - nothing stops a
   * person's browser saying it and nothing stops an agent not saying it.
   * What it is for is consent: a member can choose not to send media to
   * anything that says it is an agent (see `RoomSession.publishTracks`),
   * and a room can show which of its members are people. An agent that
   * hides the flag gets media it was not meant to have, which is the same
   * betrayal as a person recording a call, and no protocol prevents either.
   * Absent on every entry that is not one, so the wire is byte-identical
   * for a client that has never heard of agents.
   */
  agent?: boolean
  /** This agent's current driver supports signed request-received markers.
   * Absent on drivers that send ordinary replies without those markers. */
  requestReceipts?: boolean
  /** Optional sanitised file types and byte limit this agent can process (G9).
   * Only meaningful with `agent: true`; dropped on any other entry. */
  fileCapabilities?: AgentFileCapabilities
  /**
   * A Lightning address (`name@host`, LUD-16) that whoever runs this agent
   * has put beside its name, so a person who found the agent useful can zap
   * its maker from their own wallet. Self-asserted exactly like `name`:
   * nothing verifies that the address belongs to the person who runs the
   * agent, so a renderer shows it in full and says nobody vouches for it.
   * Only meaningful with `agent: true`; dropped from any other entry. A
   * malformed value costs the claim, never the entry. It is not inside the
   * ownership proof, so it does not change what that proof signs.
   */
  zap?: string
  /**
   * Whose agent this is, said by the principal rather than by the agent.
   * Carried only on an entry that says `agent: true`, and only ever seen
   * by a reader after `decodeRosterEvent` verified it: a proof that does
   * not verify costs the claim, not the entry, exactly as a hostile name
   * costs the name. Absent on every entry that has none, so the wire is
   * byte-identical for a client that has never heard of ownership.
   */
  owner?: AgentOwnership
  /** Signature-valid historical ownership evidence with no current authority.
   * Older clients ignore this optional wire field. */
  ownerClaim?: AgentOwnership
  /**
   * True on the last entry a device publishes: it has left the room.
   *
   * Departure is a fact, not a guess made from an empty track list - a device
   * with everything switched off looks the same as one on its way out, and
   * only one of them should vanish. A receiver drops the device at once
   * rather than waiting out the presence timeout, and remembers when it left
   * so an entry from before the farewell, delivered late by a slower relay,
   * cannot bring it back. A client that does not know the field sees an
   * ordinary answer carrying nothing, and evicts the device on the timeout
   * as it always did. Absent on every entry that is not a farewell.
   */
  left?: boolean
  /**
   * The call this device is on, when it is on one.
   *
   * A call is a thing people start, join, drop out of and rejoin, and until
   * this field existed there was no such thing on the wire: "a call is on"
   * meant "this device has a track", so nobody could start one for others
   * to join, and a device with everything switched off looked exactly like
   * one that was not on the call at all.
   *
   * It rides presence rather than a kind of its own, on purpose. Presence
   * is already ephemeral, encrypted to the room key and refreshed on the
   * heartbeat, which is exactly what a live call needs and nothing a relay
   * should keep: a stored call event would be a durable public record that
   * a room exists. So "a call is on in this room" is "a present device says
   * it is on one", who is on it is read off the roster, and it ends when
   * the last of them stops saying so. `id` is random, chosen by whoever
   * started it and carried by everybody who joins, so two calls started at
   * once in one room are visibly two; `since` is when this device joined.
   * Absent on every entry that is not on a call, so the wire is
   * byte-identical for a client that has never heard of calls.
   */
  call?: CallMembership
  /** Fresh for each attendance on a call, for permissions bound to that endpoint. */
  callJoin?: string
  /** This device's app is in the background while it remains on the call. */
  callAway?: true
  /** Id of a recently declined ring. This does not change call membership. */
  callDeclined?: string
}

/** See `RosterEntry.call`. */
export interface CallMembership {
  /** 32 hex characters, chosen by whoever started the call. */
  id: string
  /** Unix seconds: when this device joined it. */
  since: number
}

/**
 * A forwarder the room may promote to when the mesh outgrows the uplink.
 *
 * `url` is the signalling endpoint - a `ws:`/`wss:` address the client
 * connects to. `pubkey` is the forwarder's own Nostr key, when it has one,
 * so a client can name a preference that survives the operator moving the
 * host. `label` is for people, never for logic.
 *
 * Note what is NOT here, and cannot be: the room key. A forwarder is given
 * the room *id* and nothing else, so it routes ciphertext it can neither
 * read nor forge attribution for. `decodeDescriptorEvent` projects every
 * entry onto exactly these three fields for that reason - see
 * `descriptor.ts`.
 */
export interface ForwarderRef {
  url: string
  pubkey?: string
  label?: string
}

/**
 * An ICE server offered to every member of the room.
 *
 * Shaped to drop straight into an `RTCPeerConnection`'s `iceServers`.
 * `username`/`credential` are optional and normally absent: TURN credentials
 * are minted per viewer with a TTL (see `turn.ts`), and a single shared pair
 * sitting in a descriptor is exactly the static secret that minting exists to
 * avoid. They are here only for a self-hosted TURN with a static password,
 * and that is a downgrade, stated plainly.
 */
export interface IceServerRef {
  urls: string[]
  username?: string
  credential?: string
}

/**
 * The room's mutable configuration: where to forward, and which ICE servers
 * to use. Encrypted to the room key and published as an ephemeral event, so
 * a relay sees the room id and nothing else.
 *
 * It carries a device credential for the same reason a roster entry does:
 * without one, anybody who ever held the room key - a guest who left, a
 * screenshot of the link - could still repoint the room's forwarder list.
 * With one, that ability expires when the credential does.
 *
 * Last valid writer wins, ordered on `updatedAt`. That is honest rather than
 * ideal: any member can publish a descriptor naming its own forwarder. What
 * stops that mattering is that media through a forwarder is encrypted under
 * a key derived from the room key, which no forwarder is ever given - so the
 * worst a member can do by winning this race is choose whose bandwidth pays.
 */
export interface RoomDescriptor {
  /** The device that published this descriptor. */
  device: string
  /** The participant that device speaks for. */
  participant: string
  /** Proof that `device` speaks for `participant` in this room. */
  credential: DeviceCredential
  /** The publisher's room admission proof. Required by gated readers. */
  proof?: KindredProof
  /** Forwarders this room may promote to. Order is not authoritative -
   *  `selectForwarder` imposes its own total order so every client agrees. */
  forwarders: ForwarderRef[]
  /** STUN/TURN servers offered to every member. */
  iceServers: IceServerRef[]
  /** Short-lived operator access, inside this encrypted descriptor only. */
  spry?: SpryOffer
  /** Unix seconds. */
  updatedAt: number
}

/** Post-quantum hybrid encryption status for an ordinary room session. */
export interface PqProtectionStatus {
  active: boolean
  pqDevices: number
  totalDevices: number
  backend: 'wasm' | 'pure-ts'
}
