import { CameraBudget, capCameraSender, type CameraControl, type CameraRung } from './camera-budget.js'
import { gatheredNothing, noteLocalCandidate } from './ice-gathering.js'
import { normaliseHex } from './hex.js'
import { hideLocalAddressesInSignal, HIDE_HOST_CANDIDATES } from './local-address-filter.js'
import { isSessionMismatch, replacesSession, sameShape, sdpSession, sdpShape, type SdpSession } from './sdp-shape.js'
import { preferEfficientShareEncoding, shareBitrate } from './share-encoding.js'
import type { SignalBody } from './signal.js'
import type { TrackRole } from './types.js'

/** Compare section kinds and mids, preserving order. Incomplete descriptions
 * stay with the RTC stack rather than being classified as stale here. */
function mediaSectionOrder(sdp: string | undefined): string | undefined {
  if (sdp === undefined) return undefined
  const sections: Array<{ kind: string; mid?: string }> = []
  for (const raw of sdp.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('m=')) sections.push({ kind: line.slice(2).split(/\s+/)[0]! })
    else if (line.startsWith('a=mid:') && sections.length) sections.at(-1)!.mid = line.slice(6)
  }
  if (!sections.length || sections.some(section => !section.kind || !section.mid)) return undefined
  return JSON.stringify(sections.map(section => [section.kind, section.mid]))
}

// Chromium can keep extension IDs from a rolled-back first offer when it
// adds the missing media to the established BUNDLE group. These extensions
// are optional and can be omitted from the new media section on that pair.
const OPTIONAL_RTP_EXTENSIONS = new Set([
  'urn:ietf:params:rtp-hdrext:ssrc-audio-level',
  'urn:ietf:params:rtp-hdrext:toffset',
  'urn:3gpp:video-orientation',
])

function mediaSections(sdp: string) {
  return sdp.split(/(?=^m=)/m).slice(1).map(section => ({
    mid: /^a=mid:(\S+)/m.exec(section)?.[1] ?? '',
    kind: /^m=(audio|video) /m.exec(section)?.[1],
    extensions: [...section.matchAll(/^a=extmap:(\d+)(?:\/\S+)?[ \t]+(\S+)/gm)],
  }))
}

function bundledExtensionConflicts(sdp: string, establishedMids: ReadonlySet<string>): Map<string, Set<string>> {
  const conflicts = new Map<string, Set<string>>()
  const sections = mediaSections(sdp)
  for (const [, members] of sdp.matchAll(/^a=group:BUNDLE ([^\r\n]+)/gm)) {
    const mids = new Set(members.trim().split(/\s+/))
    const bundled = sections.filter(section => mids.has(section.mid))
    const negotiated = new Map(bundled
      .filter(section => establishedMids.has(section.mid))
      .flatMap(section => section.extensions.map(([, id, uri]) => [id, uri] as const)))
    for (const { mid, kind, extensions } of bundled) {
      if (!kind || establishedMids.has(mid)) continue
      for (const [, id, uri] of extensions) {
        const bound = negotiated.get(id)
        if (bound === undefined || bound === uri || !OPTIONAL_RTP_EXTENSIONS.has(uri)) continue
        const blocked = conflicts.get(kind) ?? new Set<string>()
        blocked.add(uri)
        conflicts.set(kind, blocked)
      }
    }
  }
  return conflicts
}

function firstOffersNeedFreshConnection(
  local: string | undefined,
  incoming: string | undefined,
  pending: readonly RtpTransceiverLike[],
): boolean {
  if (!pending.length || !local || !incoming || !/^a=group:BUNDLE /m.test(local) || !/^a=group:BUNDLE /m.test(incoming)) return false
  const localSections = mediaSections(local)
  const remoteSections = mediaSections(incoming)
  const remoteKinds = new Set(remoteSections.map(section => section.kind))
  const remoteExtensions = new Map(remoteSections.flatMap(section => section.extensions.map(([, id, uri]) => [id, uri] as const)))
  return pending.some(transceiver => {
    if (transceiver.setHeaderExtensionsToNegotiate && transceiver.getHeaderExtensionsToNegotiate) return false
    const section = localSections.find(section => section.mid === transceiver.mid)
    if (!section?.kind || remoteKinds.has(section.kind)) return false
    return section.extensions.some(([, id, uri]) => remoteExtensions.has(id) && remoteExtensions.get(id) !== uri)
  })
}

/** The half of an `RTCRtpSender` a fixed slot uses, and nothing else:
 *  swapping what a slot carries without renegotiating it. */
export interface RtpSenderLike {
  readonly track?: MediaStreamTrack | null
  replaceTrack(track: MediaStreamTrack | null): Promise<void>
  /** A report scoped to this sender, for the engines that leave `mid` off
   *  `outbound-rtp`. The mirror of the receiver's, and needed for the same
   *  reason: without it a slot's RTCP can never be read at all, and "never
   *  read" must not be mistaken for "not being received". Optional, so a
   *  double written before any of this existed stays valid. */
  getStats?(): Promise<StatsReportLike>
}

interface HeaderExtensionPreference {
  readonly uri: string
  readonly direction: RTCRtpTransceiverDirection
}

/**
 * The half of an `RTCRtpTransceiver` the fixed slots of profile 2 use.
 *
 * `mid` is the load-bearing field and the only identity in the design that
 * both ends agree on: measured in Chromium and Firefox, a receiver's track id
 * never matches the sender's in a slot, and `muted` never becomes true when
 * the far end stops sending. See section 4 of the spec, and
 * `test/rtc-probe.spec.ts`, which keeps that a measurement rather than a
 * memory.
 */
export interface RtpTransceiverLike {
  readonly mid: string | null
  direction: RTCRtpTransceiverDirection
  readonly currentDirection?: RTCRtpTransceiverDirection | null
  readonly sender: RtpSenderLike
  getHeaderExtensionsToNegotiate?(): HeaderExtensionPreference[]
  setHeaderExtensionsToNegotiate?(extensions: HeaderExtensionPreference[]): void
  /** The receiving half, and the one thing the health sampler wants from it:
   *  a report scoped to this m-line, for the browsers that omit `mid` from
   *  `inbound-rtp`. Optional, because a double written before any of this
   *  existed has neither. */
  readonly receiver?: { getStats?(): Promise<StatsReportLike> }
}

/**
 * A stats report, structurally.
 *
 * A browser's `RTCStatsReport` and a plain `Map<string, …>` both satisfy it,
 * which is the whole requirement: the health sampler walks a report and reads
 * named fields off each entry, and has no business knowing which of the two
 * it was handed.
 */
export interface StatsReportLike {
  forEach(callback: (value: Record<string, unknown>, key: string) => void): void
}

interface UnsentAudio {
  track: MediaStreamTrack
  samples: number
  energy: number
}

/**
 * The subset of `RTCPeerConnection` that `Peer` actually touches. A real
 * `RTCPeerConnection` satisfies this structurally, so a browser factory
 * needs no adapter; a test factory can hand out a double that implements
 * nothing else.
 */
export interface RTCPeerConnectionLike {
  createOffer(): Promise<RTCSessionDescriptionInit>
  createAnswer(): Promise<RTCSessionDescriptionInit>
  setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void>
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>
  addIceCandidate(candidate: RTCIceCandidateInit): Promise<void>
  /** Open an m-line with nothing in it. Optional only because a Node adapter
   *  or a test double written before fixed slots existed has no need of one;
   *  every browser has it, and `supportsSlots` is what checks. */
  addTransceiver?(kind: 'audio' | 'video', init?: { direction?: RTCRtpTransceiverDirection }): RtpTransceiverLike
  /** The connection's m-lines, in order. Optional for the same reason. */
  getTransceivers?(): readonly RtpTransceiverLike[]
  /**
   * What this connection is actually carrying, per slot and per direction.
   *
   * The pair-health sampler of §3.4 reads `inbound-rtp` and
   * `remote-inbound-rtp` off it every two seconds, which is the only honest
   * answer to "is this direction alive" that any browser gives - see
   * `src/pair-health.ts`. Optional, so a Node adapter or an existing test
   * double stays valid and is simply never sampled.
   */
  getStats?(): Promise<StatsReportLike>
  /** A browser returns the sender it created. Older test and Node adapters
   * may return nothing, in which case callers can find it through
   * `getSenders()` after the call. */
  addTrack(track: MediaStreamTrack): { readonly track: MediaStreamTrack | null } | void
  /** What this connection is currently sending. Optional alongside
   *  `removeTrack`: a device that never turns anything off never needs
   *  either, and a test double is free to model neither. */
  getSenders?(): readonly {
    readonly track: MediaStreamTrack | null
    getStats?(): Promise<StatsReportLike>
    replaceTrack?(track: MediaStreamTrack | null): Promise<void>
  }[]
  removeTrack?(sender: { readonly track: MediaStreamTrack | null }): void
  /** Gather fresh candidates on the connection that exists, rather than
   *  building a new one. Optional: a double that never models a network
   *  blip need not have it, and `Peer` then fails the way it always did. */
  restartIce?(): void
  close(): void
  readonly signalingState: RTCSignalingState
  readonly localDescription: RTCSessionDescriptionInit | null
  /** The last negotiated description, even while a new offer is pending. */
  readonly currentLocalDescription?: RTCSessionDescriptionInit | null
  /** Whether candidates are still being gathered. Optional: a double without
   *  it is treated as having nothing to wait for. See `CANDIDATE_GATHER_MS`. */
  readonly iceGatheringState?: RTCIceGatheringState
  readonly connectionState: RTCPeerConnectionState
  /** `transceiver` is how a profile-2 receiver learns which slot a track
   *  arrived in: `event.transceiver.mid` against the generation-opening
   *  offer's `slots` map. Optional, so an older double stays valid. */
  ontrack: ((event: { track: MediaStreamTrack; receiver?: unknown; transceiver?: RtpTransceiverLike }) => void) | null
  onicecandidate: ((event: { candidate: RTCIceCandidateInit | null }) => void) | null
  onconnectionstatechange: (() => void) | null
  onnegotiationneeded: (() => void) | null
}

/**
 * A screen share carries text, and text needs bits a camera-sized budget
 * never gives it: under the default parameters Chromium smears exactly the
 * small type a shared window is made of. The app marks share tracks
 * `contentHint = 'detail'`; anything carrying that hint gets a bitrate sized
 * to its own resolution, no resolution downscaling, and thirty frames a
 * second - faces keep the encoder defaults. Werift senders have no
 * `setParameters` and are skipped; a browser may refuse changes mid-negotiation,
 * which is fine to ignore because the track hint alone already steers it.
 */
export function tuneShareSender(track: MediaStreamTrack, sender: unknown): void {
  if (track.kind !== 'video' || track.contentHint !== 'detail') return
  let pixels = 0
  try {
    const settings = track.getSettings()
    pixels = (settings.width ?? 0) * (settings.height ?? 0)
  } catch { /* a track that hides its size still gets the 1080p budget */ }
  const maxBitrate = shareBitrate(pixels)
  const setParameters = (sender as { setParameters?: (parameters: RTCRtpSendParameters) => Promise<void> }).setParameters
  if (typeof setParameters !== 'function') return
  try {
    const getParameters = (sender as { getParameters?: () => RTCRtpSendParameters }).getParameters
    const parameters: RTCRtpSendParameters = getParameters?.call(sender) ?? ({ encodings: [{}] } as RTCRtpSendParameters)
    const encoding = { ...(parameters.encodings?.[0] ?? {}), maxBitrate, maxFramerate: 30, scaleResolutionDownBy: 1 }
    parameters.encodings = [encoding]
    void setParameters.call(sender, parameters).catch(() => {})
  } catch { /* mid-negotiation: the content hint still applies */ }
}

/**
 * How a connection is being routed, worst case first in cost to everybody
 * else.
 *
 * The order is the order the mesh tries them in, and it is the whole point of
 * stage 6: most pairs connect directly and cost nobody anything, so a room
 * that starts at TURN has put a server it pays for in the path of a
 * connection that never needed one.
 */
export type RouteTier =
  /** Peer to peer. Always tried first. */
  | 'direct'
  /** Through a member of the room who volunteered to carry it. */
  | 'assist'
  /** Through a forwarder the room descriptor names. */
  | 'forwarder'
  /** Through a TURN server. The floor, not the default. */
  | 'turn'

/** What the mesh is about to open a connection for. */
export interface PeerContext {
  tier: RouteTier
  /** The endpoint being connected to. Not necessarily the device whose media
   *  will arrive on it - at `assist` that is a volunteer carrying somebody
   *  else's. */
  remoteDevice: string
}

/**
 * Builds a connection.
 *
 * The context is what lets an app give a `direct` connection STUN only and a
 * `turn` connection the TURN credentials, which is how the selection order is
 * actually enforced: ICE will happily relay through a TURN server that is in
 * the list, so keeping it out of the list until the last rung is the only way
 * to make the earlier rungs mean anything.
 *
 * Optional, so a factory written before any of this existed still satisfies
 * the type and simply ignores it - at the cost of every rung looking the
 * same to ICE.
 */
export interface PeerFactory {
  (context?: PeerContext): RTCPeerConnectionLike
  /** Opt in to bounded media overlap during replacement. The signalling
   * owner still closes the old connection; suppress its connectivity repairs. */
  onRetiring?: (peer: RTCPeerConnectionLike) => void
  /** A relay-only call can answer crossed first audio offers on a new
   * connection on the same route before any media is established. */
  freshRelayAnswer?: boolean
  /** Whether switching from direct to TURN now would give a stalled pair
   * a usable, authorised relay. Checked at the time of the switch. */
  relayAvailable?: () => boolean
  /** Direct checks stalled without a usable relay. The caller can
   * explain the problem without starting discovery during a call. */
  onRelayUnavailable?: () => void
  /** Override the disconnection grace for a connection with a known recovery path. */
  iceRestartGraceMs?: (peer: RTCPeerConnectionLike) => number | undefined
  /** Own ICE recovery when credentials must be refreshed first. Either
   * replace/close this connection or call restart once it is ready. The
   * continuation ignores a connection already closed or replaced. A
   * mesh endpoint can also replace just this transport if an ICE restart
   * restores connectivity but the sender remains silent. */
  onIceRestart?: (peer: RTCPeerConnectionLike, restart: () => void, rebuild?: () => void) => void
  /** Let the app reduce only this connection's camera budget while
   * microphone packets are being lost. */
  onCameraBudgetReady?: (peer: RTCPeerConnectionLike, reduce: CameraControl) => void
  /** Register the protocol's restart after its handlers are installed. A
   * credential owner can then initiate recovery without bypassing signalling.
   * `settled` ends a restart episode the owner has proven complete on a
   * connection that never left `connected`, so the next disconnection gets
   * its usual grace restart. Mesh endpoints pass the same optional
   * silent-sender repair callback as for a browser-triggered restart.
   * `fixedSlots` marks a connection that ignores `negotiationneeded`, so
   * calling `restartIce()` on it directly never reaches the other end. */
  onIceRestartReady?: (peer: RTCPeerConnectionLike, restart: () => void, settled?: () => void, rebuild?: () => void, fixedSlots?: boolean) => void
}

/**
 * How many candidates may be held while waiting for the description they
 * belong to.
 *
 * A remote device that trickles candidates and never sends a description -
 * hostile, or simply broken - would otherwise grow this array for as long as
 * the room is open. Generous enough that a real negotiation never touches it:
 * a dual-stack host with a handful of interfaces gathers a few dozen.
 */
export const MAX_PENDING_CANDIDATES = 64

/**
 * How many answer shapes one connection remembers as accounted for.
 *
 * Enough that a far end cycling stale copies runs out of new ones long
 * before this does, and small enough that a connection fed nonsense from the
 * network grows by nothing that matters. Forgetting one costs a single
 * renegotiation that changes nothing.
 */
export const MAX_KNOWN_ANSWERS = 8

/**
 * How long a connected peer is given to heal a `disconnected` on its own
 * before ICE is restarted on it.
 *
 * Most disconnections are a router hiccup or a phone changing cell and heal
 * inside a couple of seconds; a restart during that window only adds a
 * negotiation to a path that was about to come back.
 */
export const ICE_RESTART_GRACE_MS = 3_000

/**
 * How long a restarted connection is given to reach `connected` again before
 * the peer gives up on it and lets the route ladder take over.
 *
 * The restart's offer and answer each cross a public relay, a second or two
 * apiece on a slow one, before ICE can begin, and a connection that was up
 * through TURN needs a fresh allocation on top. Ten seconds was the budget
 * and was tight on real relays; fifteen leaves the ladder its say.
 */
export const ICE_RESTART_TIMEOUT_MS = 15_000

/**
 * The first step of the offer retransmission backoff.
 *
 * Perfect negotiation assumes the signalling channel delivers. This one does
 * not promise to: a signal is an ephemeral event on a public relay, delivered
 * to whoever is subscribed at the instant it arrives and kept for nobody. An
 * offer that lands a moment before the far end is listening is gone, and the
 * far end has no way to know it was ever sent - so nothing on that side can
 * ask for it again. The offerer is the only one who knows, and it knows only
 * by the silence.
 *
 * Short, because the common case is a single lost signal and the pair is
 * blind until it is replaced.
 */
export const OFFER_RETRY_MS = 1_000

/**
 * The longest an unanswered offer waits between re-sends.
 *
 * The schedule is 1s, 2s, 4s, 8s and then 8s for ever, each with +/-20%
 * jitter so two sides that lost the same window do not retransmit in lockstep
 * on every attempt.
 *
 * Unbounded, and deliberately: a two-retry budget is what left a pair wedged
 * for the rest of the call when signalling was lost for longer than six
 * seconds. Whether a peer has gone is the roster's call - the mesh closes the
 * peer, and a closed peer sends nothing - not a retry counter's.
 *
 * The cost is bounded by the cap. Steady state is one signal per pair per
 * 8 seconds, so 2.5 per pair in the 20 second window that
 * `MAX_SIGNALS_PER_WINDOW` (120 per sender) is measured over: roughly 48
 * simultaneously wedged pairs before a device could trip its own budget, an
 * order of magnitude more than a room this mesh will open.
 */
export const MAX_OFFER_RETRY_MS = 8_000

/** How much each backoff step is spread by, either way. */
export const OFFER_RETRY_JITTER = 0.2

/**
 * How long a first offer or answer waits for candidates before it is sent.
 *
 * Every trickled candidate is its own signal, and every signal is a gift
 * wrap published to each of the room's relays. A fresh connection gathers
 * its candidates within a few milliseconds of `setLocalDescription` (host
 * candidates at once, a configured TURN server's within a round trip), so
 * holding the description back that long lets it carry them in its own
 * `a=candidate` lines and saves a signal per candidate per relay. Every
 * client already applies candidates written into a description: an offer
 * re-sent from `localDescription` has always carried them.
 *
 * Short, because the wait is call set-up time and widens the window in
 * which two first offers can cross. Candidates that arrive later trickle as
 * they always did. Only paid while the connection is gathering: a
 * renegotiation on a connection whose ICE is done sends at once.
 */
export const CANDIDATE_GATHER_MS = 200

/**
 * How long the impolite side sits in `have-local-offer` with no answer before
 * it rolls its own offer back.
 *
 * The impolite side ignores an incoming offer while its own is outstanding.
 * That is correct during glare and fatal once its own offer has been lost:
 * every later offer from the far end looks like a collision, so the far end
 * can never repair the pair by asking, and the only side that can is the one
 * holding the offer nobody has. Rolling back returns this side to `stable`,
 * which lets the far end's next offer land and lets our own tracks be
 * re-offered from scratch.
 *
 * On a live pair a newly offered media section may already have been
 * accepted. Keep retrying that offer with its original media identifiers.
 *
 * Longer than three retransmissions, so a merely slow relay is never mistaken
 * for a wedge.
 */
export const WEDGE_BREAK_MS = 10_000

/**
 * What `Mesh` needs from a connection to one remote device, whichever profile
 * that pair speaks.
 *
 * Two implementations: `Peer`, which negotiates track by track and is what
 * every far end from before today speaks, and `SlotPeer`, which has four
 * fixed slots and a generation on every signal. The mesh chooses per pair and
 * otherwise cannot tell them apart - which is the point, because the profile
 * of one pair must never be able to change how another pair is treated.
 */
export interface NegotiatingPeer {
  /** Politeness, decided by pubkey order. Opposite on the two sides. */
  readonly polite: boolean
  start(tracks: MediaStreamTrack[]): Promise<void>
  handleSignal(body: SignalBody): Promise<void>
  /** Send what this side is owed an answer for, now: a relay rejected the
   *  publish, so the attempt never happened. */
  retransmitNow(): void
  /** A negotiation has gone unanswered for long enough that the caller wants
   *  it unstuck. */
  healStalledNegotiation(): void
  /** Step this connection's camera video down to `rung`, or back to the
   *  browser's defaults with `undefined`. See `cameraRungFor`. Optional, so a
   *  double written before it existed stays valid. */
  setCameraRung?(rung: Readonly<CameraRung> | undefined): void
  close(): void
}

export interface PeerOptions {
  factory: PeerFactory
  localDevice: string
  remoteDevice: string
  /** Allocate offer identifiers across replacement connections to this
   * endpoint. Standalone peers use their own increasing sequence. */
  nextOfferSequence?: () => number
  /** Every signal for the far end. Its SDP and candidates have already been
   *  through `hideLocalAddressesInSignal`, so no local network address
   *  reaches it; a candidate that would reveal one is never handed over -
   *  unless `revealLocalAddresses` is set. */
  onSignal: (body: SignalBody) => void
  /**
   * Send host candidates and addresses as gathered. Only for an endpoint that
   * is infrastructure rather than a person's device: the reference forwarder
   * (`server/forwarder.mjs`), which is documented to work on a box with a
   * public address and no STUN server, where its host candidate is the only
   * address it has to offer. Every client leaves this unset.
   */
  revealLocalAddresses?: boolean
  /** `receiver` is the browser receiver when the factory exposes it. It is
   * deliberately optional so Node and existing test factories stay valid. */
  onTrack: (track: MediaStreamTrack, receiver?: unknown, role?: TrackRole) => void
  /**
   * Called immediately after a local track is added and before this peer can
   * offer it. A browser embedding can install an encoded-frame sender
   * transform at this point; the receiver counterpart arrives through
   * `onTrack`.
   */
  onSender?: (track: MediaStreamTrack, sender: unknown) => boolean | void
  /**
   * Whether this side has to open the conversation even with nothing to
   * send.
   *
   * False for an ordinary peer: two devices in a room both offer when they
   * have media, so a device with its camera and microphone off can simply
   * answer and receive. True for a forwarder, which is a server that only
   * ever answers - "only an offer is an arrival" (server/forwarder.mjs) -
   * so a device that stays quiet is a device it never admits.
   */
  mustOfferFirst?: boolean
  /** Passed to the factory, so a caller can vary the ICE configuration by
   *  rung. Omitted for a plain direct connection. */
  context?: PeerContext
  /**
   * Every connection state the underlying connection reports, as it reports
   * it - including the `failed`/`closed` that makes this peer close itself.
   *
   * `Peer` owns `onconnectionstatechange` on the connection, so without this
   * a caller has no way to hear about it. The mesh needs to: promoting a
   * room to a forwarder means keeping the direct peers open until the
   * forwarder is *actually* connected, and `connected` is the only honest
   * signal for that. Optional, because most callers never care.
   */
  onConnectionState?: (state: RTCPeerConnectionState) => void
  /** The descriptions crossed, or ICE finished with no local path at all.
   * In the latter case even a timely answer cannot connect this offer. */
  onDirectCheck?: (empty: boolean) => void
  /** Replace this endpoint on the current route after an unsuccessful media recovery. */
  onRebuild?: () => void
  /**
   * How a connection that was up is given the chance to come back before it
   * is reported failed. Defaults to `ICE_RESTART_GRACE_MS` and
   * `ICE_RESTART_TIMEOUT_MS`; tests shorten them.
   */
  iceRestart?: { graceMs?: number; timeoutMs?: number }
  /**
   * How long an offer waits for its answer before it is sent again.
   *
   * `intervalMs` is the first backoff step and `maxIntervalMs` its cap; the
   * schedule doubles between them and then repeats the cap for as long as the
   * peer is open. `wedgeMs` is the impolite side's rollback deadline. Defaults
   * are `OFFER_RETRY_MS`, `MAX_OFFER_RETRY_MS`, `OFFER_RETRY_JITTER` and
   * `WEDGE_BREAK_MS`; tests shorten them.
   */
  offerRetry?: { intervalMs?: number; maxIntervalMs?: number; jitter?: number; wedgeMs?: number }
  /**
   * How long a first offer or answer waits for candidates to write into it.
   * Defaults to `CANDIDATE_GATHER_MS`; 0 sends at once and trickles every
   * candidate.
   */
  candidateGatherMs?: number
  /**
   * Where the retransmission jitter comes from. Defaults to `Math.random`.
   * A test pins it so a backoff schedule can be asserted exactly rather than
   * within a window.
   */
  random?: () => number
  /**
   * The far end has thrown its connection away and is offering from a new
   * one. No offer from that connection can be applied to this one - a fresh
   * session's m-lines need not line up with the old, and where they happen to
   * the answer is written by senders that believe their tracks are already
   * negotiated - so only the caller, which owns the factory, can give the
   * pair a connection the offer fits. It is handed the offer, any candidates
   * for it that overtook it, and the far-end session id this connection was
   * negotiated with, which can never speak again.
   *
   * For incompatible first offers, `answerFirst` asks the owner to apply
   * the offer on the fresh connection before publishing its own tracks.
   * Raised at most once in this peer's life; the peer is finished with once
   * it has. Absent, the peer behaves as it always did - which is right for a
   * forwarder, whose sessions are its own business.
   */
  onRemoteRestart?: (offer: SignalBody, candidates: SignalBody[], retiredSession?: string, answerFirst?: boolean) => void
  /**
   * Far-end session ids already given up on for a newer one. An offer still
   * carrying one is a late copy from a connection the far end has closed, and
   * is dropped rather than read as yet another new session - which is what
   * keeps the handover to once per new session however the relays reorder
   * things.
   */
  retiredRemoteSessions?: ReadonlySet<string>
}

/**
 * One `RTCPeerConnection` to one remote device, negotiated with the
 * "perfect negotiation" pattern.
 *
 * In a mesh, every pair of devices can offer at the same instant. Without a
 * tie-break the two offers collide ("glare") and the connection wedges for
 * good. Politeness resolves the tie: it is decided purely by comparing
 * device pubkeys, so both sides reach an answer - and reach OPPOSITE answers
 * - without exchanging a single message about it. The polite side backs off
 * (rolls back its own pending offer and answers the incoming one instead);
 * the impolite side ignores the incoming offer and expects its own to win.
 *
 * Room id and wire delivery are deliberately not this class's job: `onSignal`
 * emits bare bodies, and the caller (the mesh) is what knows which room and
 * how to address and encrypt them.
 */
export class Peer implements NegotiatingPeer {
  readonly polite: boolean
  readonly #pc: RTCPeerConnectionLike
  readonly #onSignal: (body: SignalBody) => void
  readonly #onTrack: (track: MediaStreamTrack, receiver?: unknown, role?: TrackRole) => void
  readonly #mustOfferFirst: boolean
  #makingOffer = false
  #hasRemoteDescription = false
  #pendingCandidates: RTCIceCandidateInit[] = []
  #closed = false
  #retiring = false
  #retiringTimer: ReturnType<typeof setTimeout> | undefined
  /** The operations queue.
   *
   *  Every negotiation step - our own offer as much as an inbound signal -
   *  reads and writes `#makingOffer`, `#ignoreOffer` and
   *  `#hasRemoteDescription` across `await` points. Signals arrive from a
   *  relay subscription, which happily delivers an offer and a candidate in
   *  the same tick, so without a queue two chains interleave and each judges
   *  collision, politeness and rollback from a state the other is still
   *  writing. Chaining them makes every step atomic with respect to the
   *  others, which is what every perfect-negotiation reference implementation
   *  does and for exactly this reason. */
  #operations: Promise<unknown> = Promise.resolve()
  /** Tracks already handed to this connection's `addTrack`, so a repeat
   *  `start()` call - the mesh re-publishes the participant's whole current
   *  set on every toggle, not just what changed - never re-adds one. A real
   *  `RTCPeerConnection` throws if the same track is added twice. */
  #addedTracks = new Set<MediaStreamTrack>()
  readonly #opts: PeerOptions
  readonly #graceMs: number
  readonly #timeoutMs: number
  /** Whether this connection has ever reached `connected`. A restart is
   *  only ever for a path that existed; one that never came up belongs to
   *  the route ladder. */
  #everConnected = false
  /** One restart per episode, an episode ending at the next `connected`. */
  #restarted = false
  #graceTimer?: ReturnType<typeof setTimeout>
  #giveUpTimer?: ReturnType<typeof setTimeout>
  #audioSenderStartTimer?: ReturnType<typeof setTimeout>
  #audioSenderConfirmTimer?: ReturnType<typeof setTimeout>
  readonly #reboundAudioSenders = new WeakSet<object>()
  /** Owed by a rollback on a connection whose microphone or camera was
   *  already negotiated, and paid once the next exchange completes. See
   *  `#rebindAfterRollback`. */
  readonly #rebindOwed = new Set<string>()
  /** The group-call camera rung, if any. See `setCameraRung`. */
  readonly #cameraBudget = new CameraBudget()
  readonly #retryMs: number
  readonly #maxRetryMs: number
  readonly #jitter: number
  readonly #wedgeMs: number
  readonly #random: () => number
  readonly #gatherMs: number
  /** Candidates held while a description waits to carry them. Defined only
   *  inside `#gather`. */
  #heldCandidates?: RTCIceCandidateInit[]
  /** Ends the wait in `#gather` early: gathering finished, or the peer closed. */
  #gatherDone?: () => void
  /** Armed whenever an offer goes out, and cleared by the answer to it. See
   *  `OFFER_RETRY_MS`. */
  #retryTimer?: ReturnType<typeof setTimeout>
  /** How many times the offer currently outstanding has already been
   *  re-sent, which is what the backoff schedule is indexed by. */
  #retryAttempt = 0
  /** The impolite side's rollback deadline. See `WEDGE_BREAK_MS`. */
  #wedgeTimer?: ReturnType<typeof setTimeout>
  /** After a wedge rollback, the one chance the far end gets to offer before
   *  this side offers again itself. */
  #wedgeRetryTimer?: ReturnType<typeof setTimeout>
  /** How many remote offers this connection has applied. Only ever compared
   *  with itself, to tell "the far end has spoken since" from "still
   *  silent". */
  #remoteOffersApplied = 0
  /** The last remote offer answered, and the answer that was sent for it.
   *
   *  An answer crosses the same lossy relay an offer does and, unlike an
   *  offer, nothing on this side is waiting for anything afterwards - so
   *  nothing here would ever notice it had gone. The far end notices, and
   *  says so by asking again with the same offer. These two fields are what
   *  makes that ask answerable without touching the connection at all. */
  #lastRemoteOfferSdp?: string
  #lastAnswerSdp?: string
  #lastAnswerReplyTo?: number
  // Android already correlates profile-1 answers with the offer's seq. Keep
  // the same optional wire fields here so a delayed answer cannot settle a
  // newer camera offer. Older peers without re retain the legacy handling.
  #offerSeq = 0
  #outstandingOfferSeq?: number
  /**
   * Every answer shape this connection has accounted for - applied, or
   * already repaired against. See `#answerDisagrees`.
   *
   * A set rather than the two slots this started as, for three reasons, all
   * of them measured. It is not cleared when a remote offer is applied, so a
   * legitimate replay of the answer we are negotiated with is still
   * recognised after the far end has offered something in between. It holds
   * more than one, so a far end alternating two stale copies cannot earn a
   * repair per alternation for ever. And it holds shapes rather than bytes,
   * so the same proposal written twice is one entry - see `sdpShape`.
   *
   * Bounded, because it is fed from the network: the oldest goes, and the
   * cost of forgetting one is a single needless renegotiation.
   */
  readonly #knownAnswerShapes = new Set<string>()
  /** A media-security hook rejected a newly-added sender. This connection
   * must never race ahead and offer an unprotected m-line. */
  #senderRefused = false
  /** Which connection at the far end the last remote description applied
   *  here came from. See `SdpSession`. */
  #remoteSession?: SdpSession
  /** `onRemoteRestart` has been raised. Once is all a peer gets. */
  #remoteRestarted = false

  constructor(opts: PeerOptions) {
    this.#opts = opts
    this.#graceMs = opts.iceRestart?.graceMs ?? ICE_RESTART_GRACE_MS
    this.#timeoutMs = opts.iceRestart?.timeoutMs ?? ICE_RESTART_TIMEOUT_MS
    this.#retryMs = opts.offerRetry?.intervalMs ?? OFFER_RETRY_MS
    this.#maxRetryMs = Math.max(this.#retryMs, opts.offerRetry?.maxIntervalMs ?? MAX_OFFER_RETRY_MS)
    this.#jitter = opts.offerRetry?.jitter ?? OFFER_RETRY_JITTER
    this.#wedgeMs = opts.offerRetry?.wedgeMs ?? WEDGE_BREAK_MS
    this.#gatherMs = Math.max(0, opts.candidateGatherMs ?? CANDIDATE_GATHER_MS)
    this.#random = opts.random ?? Math.random
    // Normalised here, once, because this decides politeness and the two
    // sides of a connection MUST land on opposite answers - see the class
    // doc comment. `hexEquals` protects an equality check from a case
    // difference; it does nothing for this `<`, which is why the tiebreak is
    // normalised at the one place a device pubkey enters this class rather
    // than trusted to already be canonical by the time it gets here.
    this.polite = normaliseHex(opts.localDevice) < normaliseHex(opts.remoteDevice)
    // The one way out of this class, so every offer, answer and candidate -
    // including an offer re-sent from `localDescription` and a stored answer
    // replayed - loses this device's local addresses before it is signed.
    // A profile-1 candidate carries no sequence number, so not sending one
    // leaves no gap. See src/local-address-filter.ts.
    this.#onSignal = opts.revealLocalAddresses
      ? opts.onSignal
      : (body) => {
          const safe = hideLocalAddressesInSignal(body, HIDE_HOST_CANDIDATES)
          if (safe) opts.onSignal(safe)
        }
    this.#onTrack = opts.onTrack
    this.#mustOfferFirst = opts.mustOfferFirst ?? false
    this.#pc = opts.factory(opts.context ?? { tier: 'direct', remoteDevice: opts.remoteDevice })

    this.#pc.ontrack = (event) => this.#onTrack(event.track, event.receiver)

    /**
     * The other half of perfect negotiation, and the half this class was
     * missing.
     *
     * `#handleOffer` resolves glare by having the POLITE side roll its own
     * offer back and answer the incoming one instead. Rolling back does not
     * discard what that side wanted to send - its tracks are still attached,
     * still unnegotiated - and the whole design assumes the connection will
     * say so and be re-offered. Without anybody listening, those tracks were
     * simply lost for the life of the call: measured in a browser, a person
     * with a microphone and no camera never saw the other side's video at
     * all, and two people with cameras sometimes saw nothing, depending
     * purely on which offer happened to win.
     *
     * Queued like every other negotiation step, and skipped unless the
     * connection is idle. An event delivered while an offer is outstanding
     * can be stale. After a rollback, `#handleOffer` checks for local
     * senders left out of the completed exchange.
     *
     * "Idle" is judged HERE, in the event handler, and not inside the
     * queued operation. `negotiationneeded` is delivered as a queued task,
     * so it routinely arrives describing a moment that has already passed:
     * the flag was raised while the connection was `stable`, and by delivery
     * the connection is `have-local-offer` because our own `addTrack` offer
     * already went out. Judging that from inside the queue means judging it
     * against a state that has moved on again - by then the whole glare
     * dance has run, the connection is back at `stable`, and a stale event
     * becomes a real, unnecessary offer.
     *
     * That offer is not free. It starts a second negotiation on a connection
     * whose ICE and DTLS are already up, and `connectionState` does not
     * report `connected` while one is outstanding - so the mesh's route
     * timer (`DEFAULT_ROUTE_TIMEOUT_MS`) times out a rung that is *carrying
     * media*, tears the peer down, and escalates towards TURN. Measured in a
     * browser: two people who both had a camera and a microphone on could
     * neither see nor hear each other, for the whole call, because both
     * sides offered at once - and the one-sided case, where only one of them
     * had anything to send and no glare could happen, worked perfectly.
     */
    this.#pc.onnegotiationneeded = () => {
      if (this.#closed || this.#makingOffer || this.#senderRefused) return
      if (this.#pc.signalingState !== 'stable') return
      void this.#enqueue(async () => {
        // `addTrack()` can synchronously queue this event. The sender hook
        // runs immediately afterwards, so check again once the queued task
        // gets its turn; otherwise an encryption refusal can race an offer.
        if (this.#closed || this.#makingOffer || this.#senderRefused) return
        if (this.#pc.signalingState !== 'stable') return
        await this.#offer()
      }).catch(() => {})
    }

    this.#pc.onicecandidate = (event) => {
      if (!event.candidate) {
        this.#gatherDone?.()
        if (gatheredNothing(this.#pc)) opts.onDirectCheck?.(true)
        return
      }
      noteLocalCandidate(this.#pc, event.candidate)
      if (this.#heldCandidates) {
        this.#heldCandidates.push(event.candidate)
        return
      }
      this.#onSignal({ type: 'ice', roomId: '', candidate: JSON.stringify(event.candidate) })
    }

    this.#pc.onconnectionstatechange = () => {
      const state = this.#pc.connectionState
      if (state === 'connected') {
        // Back, or up for the first time. Either way the episode is over:
        // the next blip gets its own restart.
        this.#clearRestartTimers()
        this.#everConnected = true
        this.#restarted = false
        this.#armAudioSenderStartCheck()
        // Some engines expose no encodings before negotiation; now they do.
        if (this.#cameraBudget.applies) this.#applyCameraRung()
        this.#preferShareEncoding(true)
      }
      if (state === 'disconnected') {
        opts.onConnectionState?.(state)
        // A phone crossing from Wi-Fi to mobile, a laptop lid, a router
        // hiccup. Given a moment to heal itself; if it does not, ICE is
        // restarted on the connection that exists rather than the peer torn
        // down and the route ladder walked for a path that would have come
        // back. The route ladder still owns a connection that never came up.
        if (this.#everConnected && !this.#restarted && this.#pc.restartIce) {
          this.#clearGraceTimer()
          const grace = this.#opts.factory.iceRestartGraceMs?.(this.#pc) ?? this.#graceMs
          this.#graceTimer = this.#after(grace, () => {
            this.#graceTimer = undefined
            if (this.#pc.connectionState === 'disconnected') this.#restartIce()
          })
        }
        return
      }
      if (state === 'failed' && this.#everConnected && !this.#restarted && this.#pc.restartIce) {
        // One restart before the failure is believed. Not reported: the
        // caller would escalate on it, and it has not failed yet.
        this.#restartIce()
        return
      }
      // Reported before the close, so a caller watching for a failure hears
      // about it rather than inferring it from a peer that has gone quiet.
      opts.onConnectionState?.(state)
      if (state === 'failed' || state === 'closed') this.close()
    }
    opts.factory.onCameraBudgetReady?.(this.#pc, (on, limit) => {
      if (this.#closed || (on === this.#cameraBudget.reduced && limit === this.#cameraBudget.limit)) return
      this.#cameraBudget.reduced = on
      this.#cameraBudget.limit = limit
      this.#applyCameraRung()
    })
    opts.factory.onIceRestartReady?.(this.#pc, () => { if (!this.#closed && this.#pc.signalingState !== 'closed') this.#restartIce(true) }, () => {
      if (this.#closed || this.#pc.connectionState !== 'connected') return
      this.#clearRestartTimers(); this.#restarted = false
    }, opts.onRebuild)
  }

  #armAudioSenderStartCheck(): void {
    if (this.#closed || !this.#everConnected || this.#audioSenderStartTimer !== undefined) return
    if (!this.#pc.getSenders || !this.#pc.getTransceivers) return
    this.#audioSenderStartTimer = this.#after(6_000, () => {
      this.#audioSenderStartTimer = undefined
      void this.#enqueue(() => this.#checkAudioSenderStart()).catch(() => {})
    })
  }

  /** After startup or ICE recovery a negotiated sender can be stuck at
   * zero packets. A source that never sampled can be rebound immediately.
   * A live source needs a second observation. During standby failover we
   * measured advancing duration and energy with no RTP while video flowed.
   * Confirm both counters on the same track before touching a sampling
   * sender. Silence and missing counters are inconclusive. */
  async #checkAudioSenderStart(previous?: Map<object, UnsentAudio>): Promise<void> {
    const connected = () => !this.#closed && this.#pc.connectionState === 'connected' && this.#pc.signalingState === 'stable'
    if (!connected()) return
    const confirm = new Map<object, UnsentAudio>()
    for (const sender of this.#pc.getSenders?.() ?? []) {
      const track = sender.track
      const before = previous?.get(sender)
      if (previous && before?.track !== track) continue
      if (track?.kind !== 'audio' || !sender.getStats || !sender.replaceTrack || this.#reboundAudioSenders.has(sender)) continue
      const sending = () => {
        const direction = this.#pc.getTransceivers?.().find(t => t.sender === sender)?.currentDirection
        return connected() && sender.track === track && track.enabled && !track.muted && track.readyState === 'live'
          && this.#addedTracks.has(track) && (direction === 'sendrecv' || direction === 'sendonly')
      }
      if (!sending()) continue
      let samples: unknown, energy: unknown, packets: unknown
      let sources = 0, streams = 0
      try {
        ;(await sender.getStats()).forEach(stat => {
          if (stat.kind !== 'audio') return
          if (stat.type === 'media-source') {
            sources++
            samples = stat.totalSamplesDuration
            energy = stat.totalAudioEnergy
          }
          if (stat.type === 'outbound-rtp') {
            streams++
            packets = stat.packetsSent
          }
        })
      } catch { continue }
      if (sources !== 1 || streams !== 1 || packets !== 0 || !sending()) continue
      if (before || samples !== 0) {
        if (typeof samples !== 'number' || !Number.isFinite(samples) || samples <= 0 ||
            typeof energy !== 'number' || !Number.isFinite(energy) || energy < 0) continue
        if (!before) {
          confirm.set(sender, { track, samples, energy })
          continue
        }
        if (samples <= before.samples || energy <= before.energy) continue
      }
      this.#reboundAudioSenders.add(sender)
      if (!await this.#rebindSender(sender, track)) return
    }
    // Release the signalling queue during the observation window. Mute,
    // removal and replacement must take effect before any repair.
    if (confirm.size && !this.#closed && this.#audioSenderConfirmTimer === undefined) {
      this.#audioSenderConfirmTimer = this.#after(500, () => {
        this.#audioSenderConfirmTimer = undefined
        void this.#enqueue(() => this.#checkAudioSenderStart(confirm)).catch(() => {})
      })
    }
  }

  /** Note which kinds of media here are already negotiated to send, which
   *  is when a rollback costs them. Rolling back a connection's first offer
   *  does not. Call just before the rollback. */
  #oweRebinds(): void {
    for (const t of this.#pc.getTransceivers?.() ?? []) {
      const kind = t.sender.track?.kind
      if (kind && (t.currentDirection === 'sendrecv' || t.currentDirection === 'sendonly')) this.#rebindOwed.add(kind)
    }
  }

  /**
   * Chromium stops feeding a microphone to its connection when that
   * connection rolls back an offer after its audio was negotiated. The source
   * stops sampling, the far end hears nothing, and it stays that way: no
   * error, no event, video unaffected. Measured on Chromium 151 over TURN
   * with two bare connections and none of this code. Rebinding the same track
   * starts it again, but only once the exchange that follows the rollback has
   * completed; a rebind at the rollback itself does not take. On a sender
   * that was working, the rebind loses no packets.
   *
   * Two devices joining a call offer at once, so the polite side of every
   * new pair rolls back, and when that happens twice the second one is this.
   * The start check below caught it six seconds late, which is six seconds of
   * someone not being heard; a glare later in a call it could not catch at
   * all, since it rebinds a sender only once and only from a zero count.
   *
   * So every rollback that could have cost a negotiated microphone is paid
   * for here, when signalling is stable again, whether or not this engine
   * has the fault.
   *
   * A camera can go the same way. Two ends given a relay login at the same
   * moment both restart ICE, and the polite one rolls back on a connection
   * that is already carrying its picture. About one such call in ten then
   * sent no camera frames at all for the rest of the call while its sound
   * was fine: the sender still held a live track, the encoder was active,
   * and the source counted no frames. Measured on Chromium over TURN TLS.
   * So a negotiated camera or screen is rebound here on the same terms.
   */
  async #rebindAfterRollback(): Promise<void> {
    if (!this.#rebindOwed.size || this.#closed || this.#pc.signalingState !== 'stable') return
    const owed = new Set(this.#rebindOwed)
    this.#rebindOwed.clear()
    for (const sender of this.#pc.getSenders?.() ?? []) {
      const track = sender.track
      if (!track || !owed.has(track.kind) || track.readyState !== 'live' || !this.#addedTracks.has(track) || !sender.replaceTrack) continue
      const direction = this.#pc.getTransceivers?.().find(t => t.sender === sender)?.currentDirection
      if (direction !== 'sendrecv' && direction !== 'sendonly') continue
      if (!await this.#rebindSender(sender, track)) return
    }
  }

  /** Detach `track` from `sender` and attach it again. False when that left
   *  the sender empty and this pair was closed for the route recovery to
   *  replace. */
  async #rebindSender(
    sender: { readonly track: MediaStreamTrack | null; replaceTrack?(track: MediaStreamTrack | null): Promise<void> },
    track: MediaStreamTrack,
  ): Promise<boolean> {
    try {
      await sender.replaceTrack?.(null)
      if (this.#closed || track.readyState !== 'live' || !this.#addedTracks.has(track)) return true
      await sender.replaceTrack?.(track)
    } catch {
      // A refused detach leaves the original sender intact. A failed
      // reattach has emptied it: let the existing route recovery replace
      // this pair rather than report a permanently silent success.
      if (!this.#closed && sender.track === null && this.#addedTracks.has(track)) {
        this.#opts.onConnectionState?.('failed')
        this.close()
        return false
      }
    }
    return true
  }

  #restartIce(delegated = false): void {
    if (this.#closed) return
    this.#restarted = true
    this.#clearRestartTimers()
    if (!delegated && this.#opts.factory.onIceRestart) {
      this.#opts.factory.onIceRestart(this.#pc, () => {
        if (this.#pc.signalingState !== 'closed') this.#restartIce(true)
      }, this.#opts.onRebuild)
      return
    }
    this.#pc.restartIce?.()
    // The browser raises `negotiationneeded` and the offer that follows
    // carries the restart. If nothing comes of it, the failure is real.
    this.#giveUpTimer = this.#after(this.#timeoutMs, () => {
      this.#giveUpTimer = undefined
      if (this.#closed || this.#pc.connectionState === 'connected') return
      this.#opts.onConnectionState?.('failed')
      this.close()
    })
  }

  /**
   * Apply a local description, give a gathering connection up to
   * `#gatherMs` to find candidates, and send the description with whatever
   * it found written into it. See `CANDIDATE_GATHER_MS`.
   *
   * Candidates raised meanwhile are held, not sent. Once the description is
   * out, any held candidate it does not already carry is trickled after it,
   * so the description always goes first and nothing is lost: a connection
   * whose `localDescription` does not accrue candidates (werift, a test
   * double) ends up sending exactly what it did before. Held candidates are
   * released on every path, including a failure, so a refused description
   * cannot leave the next one holding candidates for ever.
   */
  async #gather(apply: () => Promise<void>, written: string | undefined, send: (sdp: string | undefined) => void): Promise<void> {
    if (this.#gatherMs <= 0) {
      await apply()
      send(this.#pc.localDescription?.sdp ?? written)
      return
    }
    const held: RTCIceCandidateInit[] = []
    this.#heldCandidates = held
    let sent: string | undefined
    try {
      await apply()
      const state = this.#pc.iceGatheringState
      if (!this.#closed && (state === 'new' || state === 'gathering')) {
        await new Promise<void>((resolve) => {
          const timer = this.#after(this.#gatherMs, () => this.#gatherDone?.())
          this.#gatherDone = () => {
            clearTimeout(timer)
            this.#gatherDone = undefined
            resolve()
          }
        })
      }
      const sdp = this.#pc.localDescription?.sdp ?? written
      send(sdp)
      sent = sdp
    } finally {
      this.#gatherDone = undefined
      if (this.#heldCandidates === held) this.#heldCandidates = undefined
      for (const candidate of held) {
        if (sent !== undefined && typeof candidate.candidate === 'string' && candidate.candidate !== ''
          && sent.includes(`a=${candidate.candidate}`)) continue
        this.#onSignal({ type: 'ice', roomId: '', candidate: JSON.stringify(candidate) })
      }
    }
  }

  #after(ms: number, run: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(run, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    return timer
  }

  #clearGraceTimer(): void {
    if (this.#graceTimer !== undefined) clearTimeout(this.#graceTimer)
    this.#graceTimer = undefined
  }

  #clearRestartTimers(): void {
    this.#clearGraceTimer()
    if (this.#giveUpTimer !== undefined) clearTimeout(this.#giveUpTimer)
    this.#giveUpTimer = undefined
  }

  /** Add tracks and make an offer. Either side may call this first - in a mesh
   *  both sides typically do, which is exactly the glare case perfect
   *  negotiation exists to handle. Safe to call again later with an overlapping
   *  or larger track list - to publish a newly toggled-on track - since only
   *  tracks this connection has not already been given are actually added. */
  async start(tracks: MediaStreamTrack[]): Promise<void> {
    if (this.#retiring) {
      // A retiring transport may keep existing media, but publication and
      // audience changes must silence anything no longer authorised.
      const published = new Set(tracks)
      try {
        const changes: Promise<void>[] = []
        for (const sender of this.#pc.getSenders?.() ?? []) {
          if (!sender.track || published.has(sender.track)) continue
          if (!sender.replaceTrack) { this.close(); return }
          changes.push(sender.replaceTrack(null))
        }
        await Promise.all(changes)
      } catch { this.close() }
      return
    }
    return this.#enqueue(() => this.#start(tracks))
  }

  #preferShareEncoding(waitForFrames = false): void {
    const tier = this.#opts.context?.tier ?? 'direct'
    if (this.#pc.connectionState !== 'connected') return
    if (this.#opts.onSender || (tier !== 'direct' && tier !== 'turn')) return
    for (const sender of this.#pc.getSenders?.() ?? []) {
      const track = sender.track
      if (track?.kind !== 'video' || track.contentHint !== 'detail' || !this.#addedTracks.has(track)) continue
      void preferEfficientShareEncoding(sender, () => !this.#closed && !this.#retiring &&
        this.#pc.connectionState === 'connected' && this.#pc.signalingState === 'stable' && this.#addedTracks.has(track), waitForFrames)
    }
  }

  async #start(tracks: MediaStreamTrack[]): Promise<void> {
    if (this.#closed) return
    for (const track of tracks) {
      if (this.#addedTracks.has(track)) continue
      const sender = this.#pc.addTrack(track) ?? this.#pc.getSenders?.().find((candidate) => candidate.track === track)
      if (sender !== undefined && this.#opts.onSender?.(track, sender) === false) {
        this.#senderRefused = true
        this.#pc.removeTrack?.(sender)
        throw new Error('media pipeline refused sender')
      }
      if (sender !== undefined) tuneShareSender(track, sender)
      if (sender !== undefined && this.#cameraBudget.applies) this.#capSender(sender)
      this.#addedTracks.add(track)
      if (track.kind === 'audio') this.#armAudioSenderStartCheck()
    }

    // Anything dropped from the published set stops being sent. Silence is
    // not a message: a sender left in place after its track was stopped
    // tells the far end nothing, so the far end holds the last frame it
    // decoded and shows it for the rest of the call. Removing the sender is
    // what makes turning a camera off look off to everybody else; the
    // re-offer that has to follow comes from `onnegotiationneeded`.
    if (this.#pc.getSenders && this.#pc.removeTrack) {
      const published = new Set(tracks)
      for (const sender of [...this.#pc.getSenders()]) {
        // Forwarders attach mirrored tracks directly to the connection.
        // Updating this peer's own publications must not remove those tracks.
        if (!sender.track || !this.#addedTracks.has(sender.track) || published.has(sender.track)) continue
        // Held before the removal, because `removeTrack` nulls `sender.track`
        // there and then in a real browser. Reading it afterwards forgot
        // `null` instead of the track, so the very same track object coming
        // back - a camera switched off and on again keeps its track - was
        // skipped as already-present and never re-added, and nobody saw that
        // person for the rest of the call.
        const removed = sender.track
        this.#pc.removeTrack(sender)
        // Forgotten, so the same track coming back is added again rather
        // than skipped as already-present.
        this.#addedTracks.delete(removed)
      }
    }

    // Nothing to send, so nothing to propose. `createOffer()` on a
    // connection with no transceivers produces an offer with no m-lines:
    // it negotiates nothing, gathers no candidates, and leaves a connection
    // that never comes up - which the route ladder then escalates all the
    // way to TURN before giving up on a pair that was never going to
    // connect. Somebody with their camera and microphone off is still in the
    // room and still has to see and hear everybody else, and they do: the
    // other side has media, so the other side offers, and this one answers.
    // A forwarder is the exception - it only ever answers, so somebody has
    // to open that conversation. See `mustOfferFirst`.
    // No offer is made from here. Adding or removing a track raises
    // `negotiationneeded`, and that is the single place an offer comes from
    // - two triggers for the same change means two offers racing each other
    // through glare, which is how a camera that had just been turned off
    // stayed on the other person's screen about a third of the time.
    //
    // A forwarder is the exception, and only when there is nothing to send:
    // it never offers and never raises anything, so with no track to add
    // there is nothing to react to and this side has to speak first.
    if (this.#mustOfferFirst && this.#addedTracks.size === 0) await this.#offer()
  }

  /**
   * Make an offer and send it.
   *
   * Shared by `start()` and `onnegotiationneeded`, because the two are the
   * same act for different reasons: one is "I have something new to send",
   * the other is "the connection says what it is carrying no longer matches
   * what it should be".
   */
  async #offer(displaced: readonly RtpTransceiverLike[] = []): Promise<void> {
    if (this.#closed) return
    this.#makingOffer = true
    this.#clearNegotiationTimers()
    try {
      // When first offers cross, the impolite side's offer wins. If it
      // contains only a camera, the answerer immediately has to offer its
      // displaced microphone. A second collision when our microphone starts
      // can freeze both pictures in Chromium despite a healthy connection.
      // Let the answer carry audio immediately. This adds no local source.
      const tier = this.#opts.context?.tier ?? 'direct'
      if (!this.polite && !this.#mustOfferFirst && !this.#remoteSession && this.#offerSeq === 0
        && (tier === 'direct' || tier === 'turn')) {
        const slots = this.#pc.getTransceivers?.()
        const track = slots?.length === 1 ? slots[0].sender.track : undefined
        if (track?.kind === 'video' && track.readyState === 'live' && track.contentHint !== 'detail' && this.#addedTracks.has(track)) {
          this.#pc.addTransceiver?.('audio', { direction: 'recvonly' })
        }
      }
      let offer = await this.#pc.createOffer()
      if (offer.sdp && displaced.length && this.#repairRtpExtensions(offer.sdp, displaced)) {
        offer = await this.#pc.createOffer()
      }
      await this.#gather(() => this.#pc.setLocalDescription(offer), offer.sdp, (sdp) => {
        if (this.#offerSeq === Number.MAX_SAFE_INTEGER) throw new Error('call offer identifiers exhausted')
        const sequence = this.#opts.nextOfferSequence?.() ?? this.#offerSeq + 1
        if (!Number.isSafeInteger(sequence) || sequence <= this.#offerSeq) throw new Error('call offer identifier must increase')
        this.#outstandingOfferSeq = this.#offerSeq = sequence
        this.#onSignal({ type: 'offer', roomId: '', sdp, seq: this.#outstandingOfferSeq })
      })
    } finally {
      this.#makingOffer = false
    }
    this.#retryAttempt = 0
    this.#armOfferRetry()
    this.#armWedgeBreaker()
  }

  #repairRtpExtensions(sdp: string, displaced: readonly RtpTransceiverLike[]): boolean {
    const mids = new Set(this.#pc.getTransceivers?.().flatMap(t => t.mid === null ? [] : [t.mid]))
    const conflicts = bundledExtensionConflicts(sdp, mids)
    let changed = false
    for (const transceiver of displaced) {
      const blocked = conflicts.get(transceiver.sender.track?.kind ?? '')
      if (!blocked || !transceiver.getHeaderExtensionsToNegotiate || !transceiver.setHeaderExtensionsToNegotiate) continue
      const extensions = transceiver.getHeaderExtensionsToNegotiate()
      if (!extensions.some(extension => extension.direction !== 'stopped' && blocked.has(extension.uri))) continue
      transceiver.setHeaderExtensionsToNegotiate(extensions.map(extension =>
        blocked.has(extension.uri) ? { ...extension, direction: 'stopped' } : extension))
      changed = true
    }
    return changed
  }

  /**
   * Send the outstanding offer again if nothing has answered it.
   *
   * The signalling channel is an ephemeral event on a public relay, and it
   * delivers to whoever is subscribed at the instant the event arrives -
   * nobody else, and never later. An offer that lands a moment before the far
   * end is listening is simply gone, and only the offerer can tell, because
   * only the offerer is waiting for something. Left alone, it waits for ever:
   * the far end, when it does have something to send, offers in turn, and if
   * this side is the impolite one it ignores that offer in favour of its own
   * - which nobody has. On a real call over public relays that was two people
   * in a room, one of whom could see and hear the other, and the other of
   * whom could not: whatever the route ladder eventually built carried media
   * one way only.
   *
   * What is re-sent is the connection's own current local description, not
   * a fresh offer: the same session, the same ICE credentials, and by now
   * carrying every candidate gathered so far. To a far end that never heard
   * it, it is the offer. To one that did and whose answer was what went
   * missing, it is a renegotiation that changes nothing and prompts the
   * answer again. To one that has its own offer out, it is the glare that
   * perfect negotiation already resolves. And to one that is polite and
   * waiting on ours, it is what it was waiting for.
   *
   * Unbounded, because the opposite was measured and it was worse: two
   * re-sends three seconds apart cover six seconds of silence, and a relay
   * that goes quiet for longer than that - which the fault-injecting
   * acceptance run does three times out of three - left the offerer in
   * `have-local-offer` for the rest of the call, refusing every later offer
   * from the far end as a collision. See `MAX_OFFER_RETRY_MS` for what the
   * steady state costs against the signal budget.
   */
  #armOfferRetry(): void {
    this.#clearOfferRetry()
    this.#retryTimer = this.#after(this.#backoffMs(), () => {
      this.#retryTimer = undefined
      void this.#enqueue(() => this.#resendOffer()).catch(() => {})
    })
  }

  /** 1s, 2s, 4s, 8s, then 8s for ever, each spread by +/-`#jitter`. */
  #backoffMs(): number {
    const doublings = Math.min(this.#retryAttempt, 30)
    const step = Math.min(this.#retryMs * 2 ** doublings, this.#maxRetryMs)
    const spread = 1 + (this.#random() * 2 - 1) * this.#jitter
    return Math.max(1, Math.round(step * spread))
  }

  async #resendOffer(): Promise<void> {
    if (!this.#sendLocalOfferAgain()) return
    this.#retryAttempt += 1
    this.#armOfferRetry()
  }

  /** Emit the offer the connection is still holding, if it is still holding
   *  one. Returns whether anything went out. */
  #sendLocalOfferAgain(): boolean {
    if (this.#closed || this.#makingOffer) return false
    // Answered, rolled back or superseded since the timer was armed: there
    // is nothing outstanding to ask about again.
    if (this.#pc.signalingState !== 'have-local-offer') return false
    const local = this.#pc.localDescription
    if (!local || local.type !== 'offer') return false
    this.#onSignal({ type: 'offer', roomId: '', sdp: local.sdp, seq: this.#outstandingOfferSeq })
    return true
  }

  #clearOfferRetry(): void {
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
  }

  #clearWedgeTimers(): void {
    if (this.#wedgeTimer !== undefined) clearTimeout(this.#wedgeTimer)
    this.#wedgeTimer = undefined
    if (this.#wedgeRetryTimer !== undefined) clearTimeout(this.#wedgeRetryTimer)
    this.#wedgeRetryTimer = undefined
  }

  #clearNegotiationTimers(): void {
    this.#clearOfferRetry()
    this.#clearWedgeTimers()
  }

  /**
   * Arm the impolite side's rollback deadline. See `WEDGE_BREAK_MS`.
   *
   * The polite side needs none of this: it gives way to an incoming offer
   * already, so a far end that never heard ours can always repair the pair by
   * offering.
   */
  #armWedgeBreaker(): void {
    this.#clearWedgeTimers()
    if (this.polite) return
    this.#wedgeTimer = this.#after(this.#wedgeMs, () => {
      this.#wedgeTimer = undefined
      void this.#enqueue(() => this.#breakWedge()).catch(() => {})
    })
  }

  /** The answer may be missing only here. If the other browser committed
   * a new section, rolling it back locally can renumber its mid on the
   * next offer. The other end then refuses every subsequent proposal.
   * Keep the exact offer and its correlated reply valid while the existing
   * transport is healthy. A removed track can still have a pending mid. */
  #keepPendingSections(): boolean {
    if (this.#pc.connectionState !== 'connected' || this.#pc.signalingState !== 'have-local-offer') return false
    const sections = this.#pc.getTransceivers?.() ?? []
    return sections.some(t => t.currentDirection != null)
      && sections.some(t => t.mid !== null && t.currentDirection === null)
  }

  /**
   * Give up on an offer nobody has answered, so the far end can be heard.
   *
   * Deliberately not a teardown: the connection, its tracks and - on a pair
   * that was carrying media - its ICE and DTLS all survive a rollback, and an
   * old far end applying our fresh m-line order to its existing session is
   * exactly the failure this is meant to avoid. All that is discarded is the
   * proposal.
   *
   * `#hasRemoteDescription` is left alone on purpose. Rolling a local offer
   * back returns the connection to the description it was negotiated with, if
   * it had one; clearing the flag would send candidates for a live connection
   * back into the buffer.
   */
  async #breakWedge(): Promise<void> {
    if (this.#closed || this.#makingOffer) return
    if (this.#pc.signalingState !== 'have-local-offer') return
    if (this.#keepPendingSections()) {
      // The ordinary retry timer still owns retransmission and backoff.
      this.#armWedgeBreaker()
      return
    }
    this.#oweRebinds()
    await this.#pc.setLocalDescription({ type: 'rollback' })
    this.#outstandingOfferSeq = undefined
    this.#clearNegotiationTimers()
    // A browser raises `negotiationneeded` after a rollback that left tracks
    // unnegotiated, and that is the ordinary way back. It is not the only
    // way: the far end may be about to offer, and its offer is now something
    // this side will apply rather than ignore. So the far end gets one
    // backoff step to speak first, and if it does not, this side offers
    // again from `stable` - where a fresh offer is a legitimate proposal
    // rather than a duplicate of one already outstanding.
    const spokenBefore = this.#remoteOffersApplied
    this.#wedgeRetryTimer = this.#after(this.#retryMs, () => {
      this.#wedgeRetryTimer = undefined
      void this.#enqueue(async () => {
        if (this.#closed || this.#makingOffer || this.#senderRefused) return
        if (this.#remoteOffersApplied !== spokenBefore) return
        if (this.#pc.signalingState !== 'stable') return
        await this.#offer()
      }).catch(() => {})
    })
  }

  /**
   * Send whatever this side is currently owed an answer for, now.
   *
   * The mesh calls this when a relay publish was rejected outright: the
   * signal never left this device, so nothing on the far end will ever ask
   * for it and the backoff would simply wait out its step for no reason. It
   * does not advance the backoff - the attempt that failed did not happen.
   */
  retransmitNow(): void {
    void this.#enqueue(async () => {
      if (this.#closed) return
      if (this.#sendLocalOfferAgain()) return
      if (this.#pc.signalingState === 'stable') this.#replayAnswer()
    }).catch(() => {})
  }

  #replayAnswer(): void {
    const cached = this.#lastAnswerSdp
    if (cached === undefined) return
    // The first answer and its following trickle may both have been lost.
    // Use the browser's answer with the candidates it has gathered since,
    // provided it still describes the negotiation that is being retried.
    const local = this.#pc.currentLocalDescription ?? this.#pc.localDescription
    const sdp = local?.type === 'answer' && sameShape(local.sdp, cached) ? local.sdp : cached
    const re = this.#lastAnswerReplyTo
    this.#onSignal({ type: 'answer', roomId: '', sdp, ...(re !== undefined ? { re } : {}) })
  }

  /**
   * A negotiation on this connection has gone unanswered for long enough that
   * the caller wants it unstuck.
   *
   * Retry an unconfirmed new media section on a connected pair. Otherwise
   * ICE is restarted on the connection that exists, and the connection is
   * never replaced. A far end on the old profile would apply a rebuilt
   * connection's m-line order to its existing session, `setRemoteDescription`
   * would reject it, and the pair would be worse off than the wedge. A
   * genuine rebuild waits for `connectionState === 'failed'`, which the far
   * end sees too.
   */
  healStalledNegotiation(): void {
    void this.#enqueue(async () => {
      if (this.#closed) return
      if (this.#keepPendingSections()) {
        this.#sendLocalOfferAgain()
        return
      }
      if (!this.polite && this.#pc.signalingState === 'have-local-offer') await this.#breakWedge()
      if (!this.#pc.restartIce) return
      this.#restartIce()
    }).catch(() => {})
  }

  /** Feed in a signal received from the remote device. Queued behind whatever
   *  this peer is already doing - see `#operations`. */
  async handleSignal(body: SignalBody): Promise<void> {
    return this.#enqueue(() => this.#handleSignal(body))
  }

  /** Run `op` once every operation queued before it has settled. A rejection
   *  is handed to this caller and never poisons the queue for the next one. */
  #enqueue<T>(op: () => Promise<T>): Promise<T> {
    const result = this.#operations.then(op, op)
    this.#operations = result.then(
      () => {},
      () => {},
    )
    return result
  }

  async #handleSignal(body: SignalBody): Promise<void> {
    if (this.#closed) return

    if (body.type === 'offer') {
      await this.#handleOffer(body.sdp, body.seq)
    } else if (body.type === 'answer') {
      // At stable, a changed answer can still expose the one-way-audio
      // disagreement repaired below. While a newer offer is outstanding,
      // only its correlated reply may be applied to that proposal.
      if (this.#pc.signalingState !== 'stable' && body.re !== undefined &&
          body.re !== this.#outstandingOfferSeq) return
      if (this.#pc.signalingState === 'stable') {
        // A duplicate answer, which is what our own offer retransmission
        // prompts from a far end that answered the first copy. There is
        // nothing outstanding for it to answer, and a real connection rejects
        // it; dropping it here keeps that rejection out of the caller's lap.
        this.#clearNegotiationTimers()
        // Unless it is a DIFFERENT answer to that same offer, which is not a
        // duplicate at all but the two sides disagreeing about what was
        // negotiated - see `#answerDisagrees`.
        if (this.#answerDisagrees(body.sdp)) {
          this.#accountForAnswer(body.sdp)
          await this.#offer()
        }
        return
      }
      // Legacy signals do not correlate an answer with its offer. A replay
      // already seen on this connection can arrive after a replacement camera
      // adds a section to a new offer. It cannot answer that offer; leave its
      // retry and pending description intact for the actual answer. Unknown
      // answers and known answers with matching sections still reach the stack.
      const answerShape = sdpShape(body.sdp)
      if (this.#pc.signalingState === 'have-local-offer' && answerShape !== undefined &&
          this.#knownAnswerShapes.has(answerShape)) {
        const answerOrder = mediaSectionOrder(body.sdp)
        const offerOrder = mediaSectionOrder(this.#pc.localDescription?.sdp)
        if (answerOrder !== undefined && offerOrder !== undefined && answerOrder !== offerOrder) return
      }
      await this.#pc.setRemoteDescription({ type: 'answer', sdp: body.sdp })
      this.#outstandingOfferSeq = undefined
      this.#remoteSession = sdpSession(body.sdp)
      this.#accountForAnswer(body.sdp)
      this.#opts.onDirectCheck?.(gatheredNothing(this.#pc))
      // The offer has been answered, so it is no longer anything to re-send.
      this.#clearNegotiationTimers()
      this.#hasRemoteDescription = true
      this.#preferShareEncoding()
      await this.#drainCandidates()
      await this.#rebindAfterRollback()
      this.#armAudioSenderStartCheck()
    } else if (body.type === 'ice') {
      await this.#handleIce(body.candidate)
    }
  }

  /**
   * Whether an answer arriving at a `stable` connection contradicts the one
   * this side already negotiated with.
   *
   * The reproduction, measured four times out of eleven four-person joins on
   * 18 September 2026: A offers, C answers before her microphone has reached
   * that connection, so the audio m-line comes back `a=recvonly` and A's
   * transceiver settles at `sendonly`. A's ordinary offer retry then sends
   * the same offer again; by the time it lands C has her microphone, so C
   * answers it a SECOND time - from a rollback of her own pending offer, so
   * not by the duplicate-offer shortcut below - and that answer says
   * `a=sendrecv`. A is already `stable` and dropped it as a duplicate. The
   * two ends then disagreed for the rest of the call: C sent audio and
   * counted it out, A's counters climbed, and A's receiver track stayed
   * muted with a direction that says it is not receiving - so the tile
   * mapping gave it no `<audio>` element and A could see C but not hear her.
   * Nothing renegotiates afterwards, because nothing on either side has
   * changed: this is the only moment the disagreement is visible.
   *
   * So a second answer whose SDP differs is not noise to be dropped, it is
   * the far end saying our session is not the session it has. It cannot be
   * applied - `setRemoteDescription` of an answer at `stable` throws - and
   * the repair is an ordinary renegotiation from `stable`, which settles
   * both sides on one description without touching ICE or DTLS.
   *
   * The second route into the same state, measured the same day: this side's
   * own offer went unanswered long enough for the wedge breaker to roll it
   * back, and the answer arrived after that. The far end applied its own
   * answer when it made it, so the far end has moved and this side has not -
   * and there is no answer of ours to compare against, because the last
   * exchange this connection completed is one where WE answered. An answer
   * that reaches a `stable` connection and is not the one it is negotiated
   * with is a divergence however this side got here, so that is the whole
   * test: not the duplicate, and not on a connection that has never
   * negotiated anything, where an offer would describe nothing.
   *
   * Compared by shape, not by bytes. `createAnswer()` bumps the `o=` version
   * every time it is called, and a far end with no replay shortcut - Android
   * is one - answers a repeated offer from scratch, so the same proposal
   * arrives twice looking different. Repairing against that is a
   * renegotiation nobody needed, on every pair, for ever. See `sdpShape`.
   *
   * Once per distinct shape, and the set of accounted-for shapes is not
   * cleared when a remote offer is applied: a replay of the answer we are
   * negotiated with is still a replay after the far end has said something
   * else in between.
   */
  #answerDisagrees(sdp: string | undefined): boolean {
    if (sdp === undefined || this.#closed || this.#makingOffer || this.#senderRefused) return false
    // A connection that has never negotiated anything has nothing to offer:
    // see `#start`, where an offer with no m-lines is the thing to avoid.
    if (this.#remoteOffersApplied === 0 && this.#knownAnswerShapes.size === 0) return false
    const shape = sdpShape(sdp)
    return shape !== undefined && !this.#knownAnswerShapes.has(shape)
  }

  /** Remember that this answer needs no repair, now or again. */
  #accountForAnswer(sdp: string | undefined): void {
    const shape = sdpShape(sdp)
    if (shape === undefined) return
    this.#knownAnswerShapes.add(shape)
    while (this.#knownAnswerShapes.size > MAX_KNOWN_ANSWERS) {
      const oldest = this.#knownAnswerShapes.values().next().value
      if (oldest === undefined) break
      this.#knownAnswerShapes.delete(oldest)
    }
  }

  async #handleOffer(sdp: string | undefined, seq?: number): Promise<void> {
    // The same offer, again, on a connection that has already applied it and
    // answered it. That means our answer is what went missing: the far end is
    // the only side waiting for anything, and asking again is the only way it
    // has of saying so.
    //
    // Answered from what was sent last time rather than by renegotiating.
    // Re-applying an offer the connection is already negotiated with buys
    // nothing, and on a real connection it is a second negotiation with all
    // the risk that carries - which is why this used to fall through, throw
    // out of `setRemoteDescription`, and vanish into the mesh's `catch`.
    //
    // The same holds on the polite side while an offer of our own is out. The
    // far end re-sent an offer it made before our answer reached it, and our
    // offer was made after that answer: the copy is not glare. Rolling ours
    // back to answer the copy afresh throws away a negotiation the far end may
    // already have answered and re-applies a stale offer; between a browser
    // and the Android client that ended with no video either way. The answer
    // already sent still answers the copy, and our offer, which carries
    // whatever changed since, stays out and is asked about again until it is
    // answered. A different offer crossing ours is still a collision.
    if (
      sdp !== undefined &&
      sameShape(sdp, this.#lastRemoteOfferSdp) &&
      this.#lastAnswerSdp !== undefined &&
      !this.#makingOffer &&
      (this.#pc.signalingState === 'stable' || (this.polite && this.#pc.signalingState === 'have-local-offer'))
    ) {
      this.#lastAnswerReplyTo = seq
      this.#replayAnswer()
      return
    }

    // Before anything about collisions: an offer from a connection the far
    // end has since replaced is not a glare with ours, because the connection
    // our offer was made to no longer exists. Ignoring it as the impolite
    // side would wait for ever on an answer nobody can send; applying it here
    // either fails on m-line order or, where the orders happen to agree, is
    // answered by senders that think their tracks are already negotiated -
    // every section not sending, and no `negotiationneeded` to put it right.
    const offered = sdpSession(sdp)
    if (offered.id !== undefined && this.#opts.retiredRemoteSessions?.has(offered.id)) return
    if (this.#canHandOn() && replacesSession(offered, this.#remoteSession)) {
      this.#handOnRemoteRestart(sdp, seq)
      return
    }

    const collision = this.#makingOffer || this.#pc.signalingState !== 'stable'
    // A local, not a field: whether we ignored *this* offer governs nothing
    // beyond this call, and holding it across `await` points was one of the
    // three pieces of state two interleaved chains used to tear.
    const ignoreOffer = !this.polite && collision
    if (ignoreOffer) return

    const pending = collision
      ? this.#pc.getTransceivers?.().filter(({ mid, currentDirection, sender }) =>
          mid !== null && currentDirection === null && sender.track?.readyState === 'live' &&
          this.#addedTracks.has(sender.track)) ?? []
      : []
    // WebKit has no RTP extension control. After the first offers cross, it
    // can remember incompatible IDs even after rollback. Its first answer can
    // use a fresh connection on the same route before this pair carries media.
    // Chromium can also report decoded sound while its rolled-back
    // receiver stays muted. A standby can't help a broken receiver.
    const crossedAudio = this.#opts.factory.freshRelayAnswer && !this.#everConnected &&
      pending.some(t => t.sender.track?.kind === 'audio') && /^m=audio /m.test(sdp ?? '')
    if (!this.#remoteSession && this.#opts.onRemoteRestart &&
        (crossedAudio || firstOffersNeedFreshConnection(this.#pc.localDescription?.sdp, sdp, pending))) {
      this.#handOnRemoteRestart(sdp, seq, true)
      return
    }
    if (collision) {
      // Only the polite side reaches here: give up its own pending offer so
      // the incoming one can be answered instead.
      this.#oweRebinds()
      await this.#pc.setLocalDescription({ type: 'rollback' })
      this.#outstandingOfferSeq = undefined
      // The offer we gave up on must not come back from a timer.
      this.#clearNegotiationTimers()
      // We are renegotiating from `stable` now. Candidates still arriving
      // belong to the description that has not landed yet, so they go back to
      // being buffered - applying them against the previous description gets
      // them rejected, and a rejected host candidate is a call that falls
      // back to TURN or does not connect at all.
      this.#hasRemoteDescription = false
    }

    try {
      await this.#pc.setRemoteDescription({ type: 'offer', sdp })
    } catch (error) {
      // If the first answer went missing, the offerer can roll back its
      // unconfirmed m-lines and give them new mids in its next ICE offer.
      // We already committed the original mids. A fresh receiver can answer
      // the newer offer, but a pair that has carried media must keep its
      // established session when a same-session offer is incompatible.
      const previous = this.#remoteSession
      const renumberedStartup = !this.#everConnected && offered.id !== undefined && offered.id === previous?.id &&
        offered.ufrag !== undefined && previous.ufrag !== undefined && offered.ufrag !== previous.ufrag &&
        seq !== undefined && this.#lastAnswerReplyTo !== undefined && seq > this.#lastAnswerReplyTo
      if (this.#canHandOn() && isSessionMismatch(error) && (offered.id !== previous?.id || renumberedStartup)) {
        this.#handOnRemoteRestart(sdp, seq)
        return
      }
      throw error
    }
    this.#remoteSession = sdpSession(sdp)
    this.#outstandingOfferSeq = undefined
    this.#hasRemoteDescription = true
    this.#remoteOffersApplied += 1
    // Whether this is an offer this side has answered before, held now
    // because the field it is read from is about to be overwritten. What it
    // is for is at the foot of this method. By shape, so the copy carrying
    // every candidate gathered since the first one still reads as the same
    // offer - which is the copy that arrives during the race.
    const reanswered = sameShape(sdp, this.#lastRemoteOfferSdp)
    const answeredBefore = this.#lastAnswerSdp
    this.#lastRemoteOfferSdp = sdp

    // The answer comes first, and only then the buffered candidates. Nothing
    // to do with a candidate may stand between an offer and its answer: an
    // answer that is never emitted wedges the connection silently for good,
    // where a candidate that is never applied costs one path.
    const answer = await this.#pc.createAnswer()
    await this.#gather(() => this.#pc.setLocalDescription(answer), answer.sdp, (sdp) => {
      this.#lastAnswerSdp = sdp
      this.#lastAnswerReplyTo = seq
      this.#onSignal({ type: 'answer', roomId: '', sdp,
        ...(seq !== undefined ? { re: seq } : {}) })
    })

    this.#opts.onDirectCheck?.(gatheredNothing(this.#pc))
    this.#preferShareEncoding()
    await this.#drainCandidates()
    await this.#rebindAfterRollback()
    this.#armAudioSenderStartCheck()

    /**
     * The same offer, answered twice, differently.
     *
     * The other half of `#answerDisagrees`, from the answering side. A copy
     * of an offer this side has already answered does not usually reach
     * here - the shortcut at the top of this method replies with the answer
     * it sent last time - but it does when this side had an offer of its own
     * outstanding, because then it is a collision and the polite side rolls
     * its offer back and answers afresh. Anything that changed in between,
     * a microphone arriving being the measured case, makes that second
     * answer a different description from the first.
     *
     * The far end may have applied either. If it applied the first, it is
     * now negotiated with directions this side has already moved on from,
     * and neither end has anything left to say about it. So say something:
     * one offer from `stable` settles both ends on one description.
     */
    // A browser may give no second negotiationneeded event for the
    // track whose section disappeared when its first offer rolled back.
    const displaced = pending.filter(({ mid, sender }) =>
      mid === null && sender.track?.readyState === 'live' && this.#addedTracks.has(sender.track))
    const changedAnswer = reanswered && answeredBefore !== undefined && !sameShape(answeredBefore, answer.sdp)
    if (displaced.length || changedAnswer) {
      if (this.#closed || this.#makingOffer || this.#senderRefused) return
      if (this.#pc.signalingState !== 'stable') return
      await this.#offer(displaced)
    }
  }

  async #handleIce(candidateJson: string | undefined): Promise<void> {
    if (!candidateJson) return
    const candidate = JSON.parse(candidateJson) as RTCIceCandidateInit

    // A candidate naming credentials this connection has not been given
    // belongs to a description still on its way - an ICE restart, or a new
    // far-end session - and overtook it on the relay. Applied now it is
    // refused and lost; held, it is applied once that description lands, or
    // travels with the offer to the connection that replaces this one.
    const applied = this.#remoteSession?.ufrag
    const foreign = candidate.usernameFragment != null && applied !== undefined && candidate.usernameFragment !== applied
    if (!this.#hasRemoteDescription || foreign) {
      // Trickle ICE routinely delivers candidates before the description
      // they belong to. Hold them rather than drop them - but only so many:
      // see `MAX_PENDING_CANDIDATES`. The oldest goes, because the newest
      // candidate is the one most likely still to work.
      this.#pendingCandidates.push(candidate)
      while (this.#pendingCandidates.length > MAX_PENDING_CANDIDATES) this.#pendingCandidates.shift()
      return
    }

    await this.#applyCandidate(candidate)
  }

  async #drainCandidates(): Promise<void> {
    const pending = this.#pendingCandidates
    this.#pendingCandidates = []
    for (const candidate of pending) await this.#applyCandidate(candidate)
  }

  /**
   * Never throws.
   *
   * A candidate is one possible path to the remote device, and a connection
   * negotiates several. Losing one costs a path; letting the rejection escape
   * costs the whole negotiation, because the caller is either the offer
   * handler - which would then never emit its answer - or a relay
   * subscription handler that has nowhere to put the error. A candidate for
   * an offer we deliberately ignored (glare, impolite side) is *expected* to
   * be rejected, and a stale or malformed one buffered before its
   * description is the routine case the buffer exists for.
   */
  async #applyCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await this.#pc.addIceCandidate(candidate)
    } catch {
      // Deliberately swallowed - see above.
    }
  }

  /**
   * Whether a new far-end session can be handed on from here at all: only
   * with somebody to hand it to, only once, and only on a connection that
   * has applied something from the far end - one that has not has no session
   * for an offer to be different from.
   */
  #canHandOn(): boolean {
    return this.#opts.onRemoteRestart !== undefined && !this.#remoteRestarted && !this.#closed && this.#remoteSession !== undefined
  }

  /**
   * Give up this connection to the far end's new one, once.
   *
   * Nothing here is retried and nothing is offered: the replacement answers
   * the offer that caused it, and every later copy of that offer reaches the
   * replacement, which answers it from what it sent the first time.
   * Candidates that overtook the offer were held rather than refused (see
   * `#handleIce`) and go with it.
   */
  #handOnRemoteRestart(sdp: string | undefined, seq: number | undefined, answerFirst = false): void {
    const restart = this.#opts.onRemoteRestart
    if (!restart) return
    this.#remoteRestarted = true
    this.#clearNegotiationTimers()
    const ufrag = sdpSession(sdp).ufrag
    const carried = this.#pendingCandidates.filter((candidate) => candidate.usernameFragment != null && candidate.usernameFragment === ufrag)
    this.#pendingCandidates = []
    const retired = this.#remoteSession?.id
    const offer: SignalBody = { type: 'offer', roomId: '', sdp, ...(seq !== undefined ? { seq } : {}) }
    const candidates: SignalBody[] = carried.map(candidate => ({ type: 'ice', roomId: '', candidate: JSON.stringify(candidate) }))
    if (answerFirst) restart(offer, candidates, undefined, true)
    else restart(offer, candidates, retired !== undefined && retired !== sdpSession(sdp).id ? retired : undefined)
  }

  /** Stop signalling while a node-owned replacement takes over the media.
   * Never retain a disconnected transport, or one without sender controls. */
  retire(): boolean {
    if (this.#closed || this.#pc.connectionState !== 'connected' || !this.#pc.getSenders || !this.#opts.factory.onRetiring) return false
    try { this.#opts.factory.onRetiring(this.#pc) } catch { return false }
    this.#stopNegotiating()
    this.#retiring = true
    this.#retiringTimer = this.#after(20_000, () => this.close())
    return true
  }

  #stopNegotiating(): void {
    this.#closed = true
    if (this.#audioSenderStartTimer !== undefined) clearTimeout(this.#audioSenderStartTimer)
    this.#audioSenderStartTimer = undefined
    if (this.#audioSenderConfirmTimer !== undefined) clearTimeout(this.#audioSenderConfirmTimer)
    this.#audioSenderConfirmTimer = undefined
    this.#clearRestartTimers()
    this.#clearNegotiationTimers()
    this.#gatherDone?.()
    this.#pc.ontrack = null
    this.#pc.onicecandidate = null
    this.#pc.onnegotiationneeded = null
    this.#pc.onconnectionstatechange = null
  }

  /** Step the camera video this connection sends down to a rung (or, with
   *  `undefined`, back to the defaults). Only this peer's own published
   *  tracks are touched - never a forwarded one, never a screen share - and
   *  nothing is renegotiated. */
  setCameraRung(rung: Readonly<CameraRung> | undefined): void {
    if (this.#closed || rung === this.#cameraBudget.group) return
    this.#cameraBudget.group = rung
    this.#applyCameraRung()
  }

  #applyCameraRung(): void {
    for (const sender of this.#pc.getSenders?.() ?? []) {
      if (sender.track && this.#addedTracks.has(sender.track)) this.#capSender(sender)
    }
  }

  #capSender(sender: unknown): void {
    const rung = this.#cameraBudget.current, paused = this.#cameraBudget.reduced
    capCameraSender(sender, rung, () => !this.#closed && this.#cameraBudget.current === rung && this.#cameraBudget.reduced === paused, paused)
  }

  close(): void {
    if (this.#closed && !this.#retiring) return
    this.#retiring = false
    if (this.#retiringTimer !== undefined) clearTimeout(this.#retiringTimer)
    this.#retiringTimer = undefined
    this.#stopNegotiating()
    this.#pc.close()
  }
}
