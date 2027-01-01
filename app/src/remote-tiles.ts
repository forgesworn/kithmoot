import type { TrackAdvert, TrackRole } from '../../src/types.js'

/**
 * Which remote receiver belongs on which tile, and when a tile is over.
 *
 * The old answer was the sender's track id: a tile was `device|trackId`, and
 * a receiver went wherever an advert named the same id. That is not an
 * identity at all. Chromium takes the receiver's id from the remote `a=msid`
 * appdata, so it usually matches and sometimes does not; Firefox mints its
 * own id that never matches; `replaceTrack` does not update the msid either
 * way. Worse, a sender the far end removed leaves a receiver that stays
 * `live` and muted for ever, and the id-matching fallback would drop that
 * dead receiver into whichever advert slot was free and keep it there - so
 * the genuinely live receiver found the slot taken, fell back to its own
 * browser id, matched no advert, and was taken down as an orphan while its
 * packets were still arriving.
 *
 * The role is the identity instead. A device has at most one camera, one
 * microphone, one screen and one screen sound, the roster already says so,
 * and a role survives `replaceTrack`, a renegotiation, a rebuild and a move
 * to TURN without anybody publishing a new field. `trackId` stays on the
 * wire, but only as the annotation `shareId` and as a hint when matching a
 * receiver here.
 *
 * Nothing in here touches the DOM or the clock, so the whole mapping can be
 * tested without a browser.
 */

export type MediaKind = 'audio' | 'video'

/**
 * The roles a device may send of each kind, best guess first.
 *
 * The order is the tiebreak for a receiver with nothing to go on - a track
 * that arrived ahead of its own advert, which is ordinary on a slow relay.
 * A lone picture is somebody's face far more often than it is their screen.
 */
export const ROLES_BY_KIND: Record<MediaKind, readonly TrackRole[]> = {
  video: ['camera', 'screen'],
  audio: ['mic', 'screen-audio'],
}

export function kindOfRole(role: TrackRole): MediaKind {
  return role === 'mic' || role === 'screen-audio' ? 'audio' : 'video'
}

export function kindOf(kind: string): MediaKind {
  return kind === 'audio' ? 'audio' : 'video'
}

/** The name a tile is held under: the device, and what it is showing. */
export function tileKey(device: string, role: TrackRole): string {
  return `${device}|${role}`
}

export function tileDevice(key: string): string {
  const bar = key.indexOf('|')
  return bar < 0 ? key : key.slice(0, bar)
}

export function tileRole(key: string): TrackRole | undefined {
  const role = key.slice(key.indexOf('|') + 1)
  return role === 'camera' || role === 'mic' || role === 'screen' || role === 'screen-audio' ? role : undefined
}

/**
 * Whether this transceiver is one we are actually receiving on.
 *
 * `sendonly` and `inactive` are precisely the stale receiver above: the far
 * end removed its sender, so the direction it negotiated no longer carries
 * media towards us, but the receiver object and its track live on. `null`
 * means the transceiver has never been negotiated at all. Supported since
 * Chromium 69, Firefox 59 and Safari 12.1, which is every browser this app
 * runs in.
 */
export function isReceiving(direction: string | null | undefined): boolean {
  return direction === 'sendrecv' || direction === 'recvonly'
}

/** The little of a `MediaStreamTrack` this module needs, so tests need no DOM. */
export interface TrackLike {
  readonly id: string
  readonly kind: string
  readonly readyState: string
}

/** One receiver of one remote device, as the page currently sees it. */
export interface ReceiverFacts {
  readonly track: TrackLike
  /** Fixed profile-2 slot, when the mesh supplied one with ontrack. */
  readonly role?: TrackRole
  /** `RTCRtpTransceiver.currentDirection` for the transceiver this receiver sits on. */
  readonly direction: string | null | undefined
  /** Whether inbound RTP for this receiver has moved recently. */
  readonly progressing?: boolean
}

export interface BindInput {
  kind: MediaKind
  /** Every advert this device is publishing; roles of other kinds are ignored. */
  adverts: readonly TrackAdvert[]
  /** Every receiver this page holds for the device, of any kind. */
  receivers: readonly ReceiverFacts[]
  /** What each tile of this kind is showing now, so a working binding holds. */
  bound?: ReadonlyMap<TrackRole, TrackLike>
  /**
   * A track that must be given a role if any is free, whatever its
   * transceiver says. This is the `ontrack` case: the browser has just
   * handed the track over, so it is receiving by definition, and the
   * transceiver may not be findable from the app's side yet.
   */
  prefer?: TrackLike
}

/**
 * Decide which receiver holds each role for one device and one kind.
 *
 * Scored rather than sequential, because every hint is a hint and none of
 * them is proof: an advert whose id matches is the strongest, the binding a
 * tile already has is next - a picture that is playing must not be moved -
 * then a receiver whose packets are moving beats one whose are not, which is
 * the rule that keeps a dead receiver out of a live slot, and finally an
 * advertised role beats an unadvertised one.
 */
export function bindRoles({ kind, adverts, receivers, bound, prefer }: BindInput): Map<TrackRole, TrackLike> {
  const roles = ROLES_BY_KIND[kind]
  // At most one advert per role, first wins: the decode rule of the spec,
  // applied here so a device publishing two cameras cannot open two slots.
  const advertFor = new Map<TrackRole, TrackAdvert>()
  for (const advert of adverts) {
    if (!roles.includes(advert.role)) continue
    if (!advertFor.has(advert.role)) advertFor.set(advert.role, advert)
  }

  /**
   * The direction decides, and packets are the last resort.
   *
   * Two failures, a day apart, and the rule has to answer both. A pair can
   * settle with one end at `sendonly` while the other goes on sending: then
   * the only receiver of its kind says it is not receiving, its packets
   * arrive anyway, and a tile that believed the direction gave that person's
   * microphone no element at all - never decoded, never heard, no way back.
   * But a far end that toggles its camera leaves a receiver behind, and for
   * the grace window after the toggle that stale receiver still reports RTP
   * moving; admitted beside the live one it took the second video slot, and
   * Firefox - whose receiver ids match no advert, ever - put two elements on
   * that person's tile, both showing nothing.
   *
   * So a receiver whose direction does not say it is receiving is admitted
   * ONLY when no receiver of its kind says it is. Not scored against the
   * live one, not ranked below it: rejected outright while a live one
   * exists, because a stale receiver has no business holding any slot. The
   * lying-direction case is exactly the case where there is nothing else.
   */
  const receiving: TrackLike[] = []
  const arrivingOnly: TrackLike[] = []
  // The track event confirms reception before currentDirection catches up.
  // Count it here so a stopped receiver cannot take the camera slot and
  // push the returning camera into the screen-share slot.
  if (prefer && kindOf(prefer.kind) === kind && prefer.readyState !== 'ended') receiving.push(prefer)
  for (const facts of receivers) {
    if (kindOf(facts.track.kind) !== kind) continue
    if (facts.track === prefer) continue
    if (facts.track.readyState === 'ended') continue
    // Firefox can deliver ontrack and bind the new camera before it sets
    // currentDirection. Keep that binding during a recovery pass in this
    // window, or the old muted receiver can take the tile back.
    const attachedBeforeDirection = kind === 'video' && facts.direction === null
      && roles.some(role => bound?.get(role) === facts.track)
    if (isReceiving(facts.direction) || attachedBeforeDirection) receiving.push(facts.track)
    else if (facts.progressing === true) arrivingOnly.push(facts.track)
  }
  const eligible = receiving.length > 0 ? receiving : arrivingOnly

  const progressing = new Set<TrackLike>()
  for (const facts of receivers) if (facts.progressing) progressing.add(facts.track)

  const pairs: { role: TrackRole; roleAt: number; trackAt: number; track: TrackLike; score: number }[] = []
  roles.forEach((role, roleAt) => {
    eligible.forEach((track, trackAt) => {
      const fixed = receivers.find((facts) => facts.track === track)?.role
      if (fixed !== undefined && fixed !== role) return
      if (fixed === undefined && role === 'screen-audio') {
        // A connection handover can leave two receivers carrying the same
        // microphone. Guessing screen sound would play both copies at once.
        if (advertFor.get('mic')?.trackId === track.id) return
        if (!advertFor.has(role) && bound?.get(role) !== track) return
      }
      let score = 0
      if (fixed === role) score += 32
      if (advertFor.get(role)?.trackId === track.id) score += 8
      if (bound?.get(role) === track) score += 4
      if (progressing.has(track)) score += 2
      if (advertFor.has(role)) score += 1
      pairs.push({ role, roleAt, trackAt, track, score })
    })
  })
  pairs.sort((a, b) => b.score - a.score || a.roleAt - b.roleAt || a.trackAt - b.trackAt)

  const binding = new Map<TrackRole, TrackLike>()
  const placed = new Set<TrackLike>()
  for (const pair of pairs) {
    if (binding.has(pair.role) || placed.has(pair.track)) continue
    binding.set(pair.role, pair.track)
    placed.add(pair.track)
  }
  return binding
}

/**
 * Checks a tile may go without the roster naming its role before the advert
 * half of the liveness rule is satisfied. Three, at the one-second poll: a
 * track that lands ahead of its own advert gets a slow relay's worth of time
 * for the advert to arrive.
 */
export const ORPHAN_CHECKS = 3

/**
 * How long a tile with no advert is kept while its packets keep arriving.
 *
 * The roster stopped being the sole truth about whether media is on. It can
 * be wrong in both directions: a second tab of the same device key publishes
 * presence with no tracks and overwrites the entry, and a heartbeat can be
 * twenty seconds stale. Packets arriving are not an opinion, so a tile is
 * taken down only when the advert has gone AND nothing has arrived for this
 * long.
 */
export const RTP_GRACE_MS = 6000

/**
 * How many one-second checks a picture may go without a new frame before it
 * is taken off screen.
 */
export const STALLED_CHECKS = 2

/**
 * How long a picture may sit frozen while its packets keep arriving before
 * its element is handed the track again.
 *
 * Long enough that an ordinary freeze - a keyframe interval, a burst of
 * loss, a machine catching up - is over well before it; short enough that a
 * decoder which has genuinely wedged is not what somebody looks at for the
 * rest of a call.
 */
export const FROZEN_REBIND_MS = 15_000

/** What the poller knows about one picture, and what it may change. */
export interface PictureState {
  /** Consecutive checks with no new frame. */
  stalled: number
  /** Whether this picture has ever moved. */
  played: boolean
  /** Whether its element is in its own device's tile. */
  onScreen: boolean
  /** When it was first seen frozen with its packets still arriving. */
  frozenSince?: number
  /** Two successive checks with fresh camera packets permit one early retry per track. */
  startupRetry?: 'watching' | 'tried'
}

/** One second's worth of facts about a picture. */
export interface PictureLook {
  /** Its presented frame count or fallback clock moved since the last check. */
  moving: boolean
  /** PACKETS have arrived inside the liveness window - read off the
   *  receiver, not off the element, because a parked element's clock stops
   *  and a wedged decoder's does too while the packets keep coming. */
  arriving: boolean
  /** Missing packets are a transient gap while the sender still advertises
   *  this role. Undefined presence is not an instruction to hide it either. */
  advertised?: boolean
  /** The camera has yet to play steadily and its RTP advanced in this check. */
  startingCamera?: boolean
  /** Whether the call is on screen at all. */
  visible: boolean
  at: number
}

export type PictureAction =
  /** Leave it be. */
  | 'none'
  /** Put it back in its tile, playing. */
  | 'restore'
  /** Take it off screen: the far end stopped. */
  | 'park'
  /** Frozen too long with its packets still arriving - give the element the
   *  track again, which builds a new decoder. */
  | 'rebind'

/** The playback clock only establishes progress once a picture exists. */
export function pictureAdvanced(
  previous: number, current: number, hasFrame: boolean, previousFrames?: number, frames?: number, useClock = true, role?: TrackRole,
): boolean {
  // -1 marks a new/rebound sink. Its initial zero clock is not a decoded
  // frame: calling it played lets recovery park it before decoding starts.
  if (!hasFrame) return false
  // A MediaStream clock can run throughout a frozen camera picture.
  // Screen shares can legitimately hold one frame while a slide is still.
  // Preserve the clock fallback there and whenever the counter resets.
  if (previousFrames !== undefined && frames !== undefined) {
    if (frames > previousFrames) return true
    if (role === 'camera' && frames > 0 && frames === previousFrames) return false
  }
  return useClock && current > Math.max(0, previous) + 0.001
}

/**
 * What to do about one picture this second.
 *
 * Pure, so the rules that used to be tangled in the poller can be
 * asked directly. They are:
 *
 * - a picture whose PACKETS are arriving is not parked, and a parked one is
 *   restored the moment they arrive again. A parked element's clock stops -
 *   see `parkPicture` - so the clock cannot be the way back.
 * - missing packets do not mean a camera stopped: keep its last picture
 *   while the role is advertised or its presence is temporarily unknown.
 * - a picture that comes back on screen starts its stall count again, or a
 *   still one - a shared slide, a paused camera - is parked and restored and
 *   parked again every three seconds for the rest of the call.
 * - a picture frozen with its packets still arriving is not parked, because
 *   that would be a lie and would flap against the first rule, but it is not
 *   waited out for ever either: a decoder wedged on a missed keyframe stays
 *   wedged, and nothing here can ask for another keyframe.
 */
export function judgePicture(state: PictureState, look: PictureLook): { action: PictureAction; state: PictureState } {
  const next: PictureState = { ...state }
  let action: PictureAction = 'none'
  if (next.startupRetry === 'watching') next.startupRetry = undefined

  if (look.moving) {
    next.stalled = 0
    next.played = true
    next.frozenSince = undefined
  }
  if ((look.moving || look.arriving) && !next.onScreen) {
    next.onScreen = true
    next.stalled = 0
    action = 'restore'
  }
  if (look.moving) return { action, state: next }

  // Safari can pause off-screen video while the chat is up. That is not
  // evidence that the sender stopped.
  if (!look.visible) {
    next.frozenSince = undefined
    next.stalled = 0
    return { action, state: next }
  }
  // A receiver can be delivering pictures to a camera element stuck on
  // its first frame or still blank. Retry once on two consecutive sweeps
  // with new packets. The usual arrival grace period alone is too weak
  // here, as it also covers a single burst followed by silence.
  const starting = look.startingCamera && look.arriving && look.advertised !== false && state.onScreen
  if (starting && !next.startupRetry) {
    if (state.startupRetry === 'watching') {
      return { action: 'rebind', state: { onScreen: true, played: false, stalled: 0, startupRetry: 'tried' } }
    }
    next.startupRetry = 'watching'
  }

  // Never park a picture before it starts. If the fresh sink is also
  // blank, keep the normal long retry interval while media advances.
  if (!next.played && (!starting || next.startupRetry !== 'tried')) {
    next.frozenSince = undefined
    return { action, state: next }
  }
  if (next.played) next.stalled += 1
  if (next.stalled >= STALLED_CHECKS && next.onScreen && !look.arriving && look.advertised === false) {
    next.onScreen = false
    return { action: 'park', state: next }
  }
  if (!look.arriving) {
    next.frozenSince = undefined
    return { action, state: next }
  }
  next.frozenSince ??= look.at
  if (look.at - next.frozenSince < FROZEN_REBIND_MS) return { action, state: next }
  next.frozenSince = look.at
  next.startupRetry = 'tried'
  next.stalled = 0
  next.played = false
  return { action: 'rebind', state: next }
}

/**
 * When a tile's element comes down.
 *
 * Holds one counter and one timestamp per tile and no more; the caller owns
 * the clock and the elements. `progressed` is the RTP half of the rule and
 * `gone` is the advert half plus the verdict.
 */
export class TileLiveness {
  readonly #unadvertised = new Map<string, number>()
  readonly #progressedAt = new Map<string, number>()

  /** Inbound RTP for this tile moved at `at`. */
  progressed(key: string, at: number): void {
    this.#progressedAt.set(key, at)
  }

  /** Whether packets for this tile have arrived inside the grace window. */
  progressing(key: string, at: number): boolean {
    const last = this.#progressedAt.get(key)
    return last !== undefined && at - last < RTP_GRACE_MS
  }

  /**
   * Whether this tile should be taken down now. `advertised` is undefined
   * when the roster has nothing to say about the device at all - a device
   * between heartbeats is not a device that has turned everything off.
   */
  gone(key: string, advertised: boolean | undefined, at: number): boolean {
    if (advertised !== false) {
      this.#unadvertised.delete(key)
      return false
    }
    const checks = Math.min((this.#unadvertised.get(key) ?? 0) + 1, ORPHAN_CHECKS)
    this.#unadvertised.set(key, checks)
    if (checks < ORPHAN_CHECKS) return false
    if (this.progressing(key, at)) return false
    this.forget(key)
    return true
  }

  forget(key: string): void {
    this.#unadvertised.delete(key)
    this.#progressedAt.delete(key)
  }

  /** Drop what is remembered about every tile not in `keys`. */
  retain(keys: Iterable<string>): void {
    const live = new Set(keys)
    for (const key of [...this.#unadvertised.keys()]) if (!live.has(key)) this.#unadvertised.delete(key)
    for (const key of [...this.#progressedAt.keys()]) if (!live.has(key)) this.#progressedAt.delete(key)
  }
}
