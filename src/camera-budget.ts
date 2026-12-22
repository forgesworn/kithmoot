/**
 * What the camera sends in a group call.
 *
 * A call is a full mesh: every connection runs its own encoder, and each
 * one, left to the browser's defaults, climbs towards a ceiling sized for a
 * one-to-one call (about 1.7 Mbit/s for a 640x480 webcam in Chromium). Five
 * other people on camera is then five of those, and what a home uplink can
 * carry runs out well before the call does: every connection's congestion
 * control backs off on its own, nothing shares the link, and the audio on
 * the same uplink queues behind the video. Five full-rate encoders are also
 * the heat on a laptop.
 *
 * So the camera steps down as the call grows, on the same rungs the Android
 * app uses (`VideoLadder` there): two or three recipients get 800 kbit/s at
 * up to 24 frames a second and 540 lines; four to seven get 500 kbit/s.
 * Larger calls step down again to keep the aggregate camera ceiling
 * under 4 Mbit/s through 31 recipients, even on a common first page.
 * One recipient keeps the browser's own defaults. A connection can still
 * back off below these ceilings. Each sender takes the new parameters
 * without renegotiation as people join and leave.
 *
 * Screen shares are not camera video and keep their own budget (see
 * `tuneShareSender`): a track hinted `detail` is never touched here.
 */

export interface CameraRung {
  /** Bits per second, per connection. */
  maxBitrate: number
  maxFramerate: number
  /** Encoded height ceiling; the camera is scaled down to it, never up. */
  maxHeight: number
}

export type SpeechLimit = 'low' | 'medium'
export type CameraControl = (paused: boolean, limit?: SpeechLimit) => void

// Stable identities let deferred changes detect a newer budget.
const speechRungs = {
  low: Object.freeze({ maxBitrate: 120_000, maxFramerate: 10, maxHeight: 180 }),
  medium: Object.freeze({ maxBitrate: 300_000, maxFramerate: 15, maxHeight: 270 }),
}

/** Pressure is local to a connection. A camera paused to leave room for
 * speech (`reduced`) stops sending on this connection's sender and nothing
 * else: the group rung stays what it was, so that membership changes while
 * paused still land on the latest budget when the camera resumes. */
export class CameraBudget {
  group: Readonly<CameraRung> | undefined
  reduced = false
  limit?: SpeechLimit

  get current(): Readonly<CameraRung> | undefined {
    const speech = this.limit && speechRungs[this.limit]
    return speech && (!this.group || speech.maxBitrate < this.group.maxBitrate) ? speech : this.group
  }

  /** Whether any sender change is needed for a camera that is sent. */
  get applies(): boolean {
    return this.reduced || this.current !== undefined
  }
}

const conferenceRung = Object.freeze({ maxBitrate: 240_000, maxFramerate: 12, maxHeight: 270 })

/** Two or three recipients. */
export const CAMERA_RUNG_MEDIUM: Readonly<CameraRung> = Object.freeze({ maxBitrate: 800_000, maxFramerate: 24, maxHeight: 540 })

/** Four to seven recipients. */
export const CAMERA_RUNG_SMALL: Readonly<CameraRung> = Object.freeze({ maxBitrate: 500_000, maxFramerate: 15, maxHeight: 360 })

/**
 * The rung for a camera sent on `recipients` connections, or `undefined`
 * for "leave the browser's defaults alone": zero or one recipient is a
 * one-to-one call, or a single connection to a forwarder that fans out on
 * this device's behalf, which uploads one copy and needs no step down.
 */
export function cameraRungFor(recipients: number): Readonly<CameraRung> | undefined {
  if (!Number.isFinite(recipients) || recipients < 2) return undefined
  if (recipients >= 16) return speechRungs.low
  if (recipients >= 8) return conferenceRung
  return recipients <= 3 ? CAMERA_RUNG_MEDIUM : CAMERA_RUNG_SMALL
}

interface ParameterisedSender {
  track?: MediaStreamTrack | null
  getParameters?: () => RTCRtpSendParameters
  setParameters?: (parameters: RTCRtpSendParameters) => Promise<void>
}

// Chromium can publish a camera before its first frame has a size. Cap
// bitrate and frame rate straight away, then allow a short startup window
// for the dimensions. Some tracks never expose them.
const SIZE_RECHECK_MS = [100, 400, 1_500]
const pausedHere = new WeakSet<ParameterisedSender>()
const sizeChecks = new WeakMap<ParameterisedSender, ReturnType<typeof setTimeout>>()

/** A replaceTrack(null) keeps the sender's old encodings. */
export function hasCameraPause(sender: object | undefined): boolean {
  return sender !== undefined && pausedHere.has(sender)
}

/** Undefined means the camera size is still unknown. */
function scaleFor(track: MediaStreamTrack, maxHeight: number): number | undefined {
  let height = 0
  try {
    const settings = track.getSettings?.()
    // The short side, so a portrait phone camera is judged like a landscape one.
    height = Math.min(settings?.height ?? 0, settings?.width ?? settings?.height ?? 0)
  } catch { /* a track that hides its size is not scaled */ }
  if (!(height > 0)) return undefined
  return Math.max(1, height / maxHeight)
}

/**
 * Apply a rung (or, with `undefined`, lift one) to one sender, if it is
 * carrying camera video. Returns whether a change was asked of the browser.
 *
 * Only the first encoding is touched, because that is the only one this app
 * makes. A sender whose parameters have no encodings yet (not negotiated, in
 * some engines) is left for a later call. A refusal is retried with the
 * bitrate ceiling alone, for an engine that does not take the others; a
 * refusal of that too - a change made during negotiation - is ignored,
 * because the caller applies the rung again once the connection is up.
 * `paused` stops the encoding (`active = false`) instead of renegotiating or
 * replacing the track, and resumes it when false. The rung is still applied,
 * so the camera comes back at the group budget.
 * `isCurrent` says whether `rung` is still the one the caller wants; the
 * retry is skipped once it is not. Senders without `setParameters` (Node's
 * WebRTC) are skipped.
 */
export function capCameraSender(sender: unknown, rung: Readonly<CameraRung> | undefined, isCurrent: () => boolean = () => true, paused = false): boolean {
  return applyRung(sender as ParameterisedSender | null, rung, isCurrent, 0, paused)
}

function applyRung(s: ParameterisedSender | null, rung: Readonly<CameraRung> | undefined, isCurrent: () => boolean, attempt: number, paused: boolean): boolean {
  if (!s) return false
  const pending = sizeChecks.get(s)
  if (pending !== undefined) {
    clearTimeout(pending)
    sizeChecks.delete(s)
  }
  const track = s.track
  if (!track || track.kind !== 'video' || track.contentHint === 'detail') return false
  if (typeof s.getParameters !== 'function' || typeof s.setParameters !== 'function') return false
  try {
    const parameters = s.getParameters()
    const encoding = parameters.encodings?.[0]
    if (!encoding) return false
    const state = () => JSON.stringify([encoding.maxBitrate, encoding.maxFramerate, encoding.scaleResolutionDownBy ?? 1, encoding.active !== false])
    const before = state()
    // Only a pause made here is lifted here: an `active` the sender was given
    // by something else is preserved with the rest of its settings.
    const resume = !paused && pausedHere.has(s)
    if (paused && encoding.active !== false) { encoding.active = false; pausedHere.add(s) }
    else if (resume) encoding.active = true
    if (rung === undefined) {
      delete encoding.maxBitrate
      delete encoding.maxFramerate
      if (encoding.scaleResolutionDownBy !== undefined) encoding.scaleResolutionDownBy = 1
    } else {
      encoding.maxBitrate = rung.maxBitrate
      encoding.maxFramerate = rung.maxFramerate
      const scale = scaleFor(track, rung.maxHeight)
      encoding.scaleResolutionDownBy = scale ?? 1
      const delay = SIZE_RECHECK_MS[attempt]
      if (scale === undefined && delay !== undefined && typeof track.getSettings === 'function') {
        sizeChecks.set(s, setTimeout(() => {
          sizeChecks.delete(s)
          if (s.track !== track || track.readyState === 'ended' || !isCurrent()) return
          applyRung(s, rung, isCurrent, attempt + 1, paused)
        }, delay))
      }
    }
    const applied = () => { if (resume && isCurrent() && s.track === track) pausedHere.delete(s) }
    if (state() === before) { applied(); return false }
    void s.setParameters(parameters).then(applied, () => {
      // An engine that refuses the frame-rate or size ceiling would lose the
      // bitrate ceiling with it: ask again for that alone, which every engine
      // that has `setParameters` takes. Lifting needs no fallback, and nor
      // does a rung the caller has since moved off: the refusal can settle
      // after a newer rung (or a lift) was applied, and must not undo it.
      if (s.track !== track || track.contentHint === 'detail' || track.readyState === 'ended' || !isCurrent()) return
      if (rung === undefined && !paused && !resume) return
      try {
        const retry = s.getParameters!()
        const first = retry.encodings?.[0]
        if (!first) return
        if (paused) first.active = false
        else if (resume) first.active = true
        else if (!rung || first.maxBitrate === rung.maxBitrate) return
        if (rung) first.maxBitrate = rung.maxBitrate
        void s.setParameters!(retry).then(applied, () => {})
      } catch { /* closed meanwhile */ }
    })
    return true
  } catch {
    return false
  }
}
