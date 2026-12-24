import { hasAudioPressure } from '../../src/audio-pressure.js'
import type { CameraControl, SpeechLimit } from '../../src/camera-budget.js'
import type { StatLike } from '../../src/uplink.js'

// Chromium can take over seven seconds between fresh audio reports even
// on loopback. Accept them up to the same limit as the camera pause.
const EXPIRY_MS = 12_000

// Opus in a call is packetised at 20 ms unless the negotiated format says
// otherwise. A minimum packet duration alone does not specify the rate.
const DEFAULT_PTIME_MS = 20
// A sender that cannot keep up sends well under its expected packet rate
// (measured: 4 to 13 percent while CPU-starved, 100 percent unimpaired).
// Two consecutive polls below 60 percent pause the camera; five consecutive
// polls at 80 percent or better, a clear gap above the trigger so a device
// hovering near the line does not flap, let it back.
const BUSY_BELOW = 0.6
const BUSY_RECOVERED = 0.8
const BUSY_POLLS = 2
const RECOVERY_POLLS = 5
// A busy device can recover, so its pause is lifted after a clean run. If it
// has to be applied again within three minutes it is held longer each time
// (30 s, 60 s, ... up to four minutes) rather than cycling.
const REPEAT_WITHIN_MS = 180_000
const FIRST_HOLD_MS = 30_000
const MAX_HOLD_MS = 240_000
// The camera encoder's floor is 30 kbit/s, and the lowest ceiling the app sets
// is 120 kbit/s during recovery, so a target at or under 40 kbit/s comes only from the
// bandwidth estimate. Sitting there is not enough on its own: at a 500 or
// 750 kbit/s cap the camera often does, then settles at the floor with speech
// clear. At a 300 kbit/s cap it went on sending two to six times its target,
// keyframes and resends the link could not carry, and speech was lost behind
// them until the camera stopped. Most of it was resends, about three quarters
// of what the camera sent. Measured with seven devices, polled every two seconds:
// two polls in a row of at least twice the target, on every connection at the
// floor, came 4 to 9 s after a 300 kbit/s cap in every run, in most runs at
// 400, in a few at 500 (where the loss rule had already paused the camera on
// most connections) and in none at 750 and above.
// Two polls rather than four, because the camera goes on resending for about
// five seconds after it is paused, and speech is lost until that stops.
const CAMERA_FLOOR_BPS = 40_000
const OVERSHOOT = 2
const OVERSHOOT_POLLS = 2

/** What the person is told: the camera is paused on some connections because
 * the path is losing audio, on all of them because this device is too busy to
 * send the microphone at full rate, or on all of them because the connection
 * cannot carry the camera to anyone. */
export type SpeechPause = 'connection' | 'device' | 'uplink'

type Loss = { id: string; timestamp: number; sent: number; lost: number }
type Rate = { id: string; timestamp: number; sent: number; ptime: number }
type Camera = { id: string; timestamp: number; bytes: number }
/** One poll of the camera: at the floor or not, what it sent and what its target allowed. */
type Interval = { floored: boolean; bits: number; budget: number }
const STEP_MS = 10_000
const MAX_RETRY_MS = 80_000

/** Keep the decision across a mute or replacement, never the measurements.
 * Only fresh microphone feedback can earn a step up. A failed trial gives
 * speech the link back immediately and doubles the next clean window. */
class Recovery {
  pause?: 'connection' | 'uplink'
  limit?: SpeechLimit
  #bad = false
  #trial = false
  #clean = 0
  #elapsed = 0
  #retry = STEP_MS

  resetSamples(): void {
    this.#bad = false
    this.#clean = this.#elapsed = 0
  }

  stop(reason: 'connection' | 'uplink'): void {
    if (this.#trial) this.#retry = Math.min(MAX_RETRY_MS, this.#retry * 2)
    this.pause = reason
    this.limit = undefined
    this.#trial = false
    this.resetSamples()
  }

  observe(sent: number, lost: number, elapsed: number, canStart: boolean): void {
    const bad = hasAudioPressure(sent - lost, lost)
    if (bad && !this.pause) {
      if (this.#bad || this.#trial) return this.stop('connection')
      this.limit = 'low'
    }
    this.#bad = bad
    if ((!this.pause && !this.limit && !this.#trial) || lost * 50 > sent) {
      this.#clean = this.#elapsed = 0
      return
    }
    this.#elapsed += elapsed
    if (++this.#clean < RECOVERY_POLLS || this.#elapsed < (this.pause ? this.#retry : STEP_MS)) return
    if (this.pause) {
      if (!canStart) return
      this.pause = undefined
      this.limit = 'low'
      this.#trial = true
    } else if (this.limit === 'low') {
      this.limit = 'medium'
    } else if (this.limit === 'medium') {
      // Keep monitoring for one window after restoring the group budget.
      this.limit = undefined
    } else {
      this.#trial = false
      this.#retry = STEP_MS
    }
    this.resetSamples()
  }
}

/** Escalating minimum pause for a rule that keeps re-triggering. */
class Hold {
  #until = 0
  #restored = -Infinity
  #length = 0

  engage(now: number): void {
    this.#length = now - this.#restored < REPEAT_WITHIN_MS ? Math.min(Math.max(this.#length * 2, FIRST_HOLD_MS), MAX_HOLD_MS) : 0
    this.#until = now + this.#length
  }

  holding(now: number): boolean { return now < this.#until }

  release(now: number): void { this.#restored = now }
}

type Path = {
  reduce: CameraControl
  mic: string
  applied: boolean
  loss?: Loss
  appliedLimit?: SpeechLimit
  recovery: Recovery
  rate?: Rate
  lowPolls: number
  goodPolls: number
  rated: boolean
  busy: boolean
  busyExpiry?: ReturnType<typeof setTimeout>
  busyHold: Hold
  camera?: Camera
  /** The latest fresh polls in a row in which the camera sent something,
   * newest last. A poll in which it sent nothing empties it. */
  cameraLog: Interval[]
}

// Follow the outgoing microphone all the way to its receiver report.
// Shared sound, forwarded tracks and the other direction cannot substitute.
function outgoing(stats: readonly StatLike[], mic: string): StatLike | undefined {
  const source = stats.find(s => s.type === 'media-source' && s.kind === 'audio' && s.trackIdentifier === mic)
  if (!source?.id) return
  const out = stats.find(s => s.type === 'outbound-rtp' && s.kind === 'audio' && s.mediaSourceId === source.id)
  return out?.id ? out : undefined
}

// The camera's own encoding on this connection, by its track. A screen share
// is a different track and never counts.
function cameraOut(stats: readonly StatLike[], camera: string): StatLike | undefined {
  const source = stats.find(s => s.type === 'media-source' && s.kind === 'video' && s.trackIdentifier === camera)
  if (!source?.id) return
  const out = stats.find(s => s.type === 'outbound-rtp' && s.kind === 'video' && s.mediaSourceId === source.id)
  return out?.id ? out : undefined
}

function reading(stats: readonly StatLike[], out: StatLike): Loss | undefined {
  const remote = stats.find(s => s.type === 'remote-inbound-rtp' && s.kind === 'audio' && s.localId === out.id)
  if (!remote || typeof remote.id !== 'string' || typeof remote.timestamp !== 'number' || !Number.isFinite(remote.timestamp)) return
  const sent = out.packetsSent, lost = remote.packetsLost
  if (typeof sent !== 'number' || !Number.isSafeInteger(sent) || sent < 0 ||
      typeof lost !== 'number' || !Number.isSafeInteger(lost) || lost < 0) return
  return { id: remote.id, timestamp: remote.timestamp, sent, lost }
}

function format(stats: readonly StatLike[], out: StatLike): string {
  const codec = stats.find(s => s.type === 'codec' && s.id === out.codecId)
  return typeof codec?.sdpFmtpLine === 'string' ? codec.sdpFmtpLine : ''
}

function packetTime(line: string, negotiated?: 40 | 60): number {
  const ptime = Number(/(?:^|;)\s*ptime=(\d+)/.exec(line)?.[1])
  return Number.isFinite(ptime) && ptime >= 10 && ptime <= 120 ? ptime : negotiated ?? DEFAULT_PTIME_MS
}

function sample(stats: readonly StatLike[], out: StatLike, negotiated?: 40 | 60): Rate | undefined {
  const line = format(stats, out)
  // Discontinuous transmission sends next to nothing in silence: the rate
  // says nothing about a busy device then.
  if (/(?:^|;)\s*usedtx=1/.test(line)) return
  const sent = out.packetsSent, at = out.timestamp
  if (typeof sent !== 'number' || !Number.isSafeInteger(sent) || sent < 0 || typeof at !== 'number' || !Number.isFinite(at)) return
  return { id: out.id as string, timestamp: at, sent, ptime: packetTime(line, negotiated) }
}

/** The busy-device rule protects every encoder while the microphone cannot
 * keep up. The loss rule acts per recipient. Only measured aggregate camera
 * overshoot may pause the whole uplink. Stagger restarts on that shared link. */
export class SpeechPriority {
  readonly #paths = new Map<string, Path>()
  readonly #controls = new WeakMap<object, CameraControl>()
  readonly #decisions = new Map<string, Recovery>()
  #override = false
  #notice: SpeechPause | undefined
  #pausedKeys: string[] = []
  #uplink = false
  #nextProbe = 0
  readonly register = (connection: object, reduce: CameraControl): void => { this.#controls.set(connection, reduce) }

  constructor(private readonly changed: (pause: SpeechPause | undefined) => void) {}

  get pause(): SpeechPause | undefined { return this.#notice }
  get pausedKeys(): readonly string[] { return this.#pausedKeys }
  get overridden(): boolean { return this.#override }

  update(key: string, connection: object | undefined, stats: readonly StatLike[], mic?: string, camera?: string, micPacketMs?: 40 | 60): void {
    const reduce = connection && this.#controls.get(connection)
    if (!reduce || !mic) return this.#release(key)
    let path = this.#paths.get(key)
    if (path && (path.reduce !== reduce || path.mic !== mic)) { this.#release(key); path = undefined }
    if (!path) {
      const recovery = this.#decisions.get(key) ?? new Recovery()
      recovery.resetSamples()
      if (this.#uplink && !recovery.pause) recovery.stop('uplink')
      this.#decisions.set(key, recovery)
      path = {
        reduce, mic, applied: false, recovery,
        lowPolls: 0, goodPolls: 0, rated: false, busy: false, busyHold: new Hold(), cameraLog: [],
      }
      this.#paths.set(key, path)
    }
    const out = outgoing(stats, mic)
    if (out) this.#rate(path, sample(stats, out, micPacketMs))
    this.#lossRule(path, out && reading(stats, out))
    this.#cameraRule(path, !path.applied && camera ? cameraOut(stats, camera) : undefined)
    this.#sync()
  }

  /** "Show camera anyway": send the camera until the call ends, whatever the
   * measurements say. Nothing pauses it again, so the person is never
   * surprised by the same notice twice. */
  override(): void {
    this.#override = true
    this.#uplink = false
    this.#decisions.clear()
    this.#sync()
  }

  /** The connection has closed. */
  forget(key: string): void {
    this.#decisions.delete(key)
    if (!this.#decisions.size) this.#uplink = false
    this.#release(key)
  }

  /** Stop watching a connection (mic or camera off, a new peer connection)
   * without forgetting that its camera was paused for loss. */
  #release(key: string): void {
    const path = this.#paths.get(key)
    if (!path) return this.#sync()
    this.#paths.delete(key)
    clearTimeout(path.busyExpiry)
    if (path.applied || path.appliedLimit) path.reduce(false)
    this.#sync()
  }

  /** The call is over, or the setting was turned off. */
  clear(): void {
    this.#override = false
    this.#uplink = false
    this.#nextProbe = 0
    this.#decisions.clear()
    // Tear down as a group. Re-evaluating the remaining paths in between
    // can let a single floored sender create an uplink pause in the next call.
    for (const path of this.#paths.values()) {
      clearTimeout(path.busyExpiry)
      if (path.applied || path.appliedLimit) path.reduce(false)
    }
    this.#paths.clear()
    this.#sync()
  }

  #rate(path: Path, next: Rate | undefined): void {
    if (!next) return
    const before = path.rate
    if (!before || before.id !== next.id) { path.rate = next; return }
    if (next.timestamp <= before.timestamp) return
    path.rate = next
    path.rated = true
    const seconds = (next.timestamp - before.timestamp) / 1000
    const expected = 1000 / next.ptime
    const ratio = next.sent >= before.sent ? (next.sent - before.sent) / seconds / expected : 0
    if (path.busy) {
      clearTimeout(path.busyExpiry)
      path.busyExpiry = setTimeout(() => this.#expireBusy(path), EXPIRY_MS)
    }
    path.lowPolls = ratio < BUSY_BELOW ? path.lowPolls + 1 : 0
    path.goodPolls = ratio >= BUSY_RECOVERED ? path.goodPolls + 1 : 0
    const now = Date.now()
    if (!path.busy && path.lowPolls >= BUSY_POLLS) {
      path.busy = true
      path.goodPolls = 0
      path.busyHold.engage(now)
      path.busyExpiry = setTimeout(() => this.#expireBusy(path), EXPIRY_MS)
    } else if (path.busy && path.goodPolls >= RECOVERY_POLLS && !path.busyHold.holding(now)) {
      path.busy = false
      clearTimeout(path.busyExpiry)
      path.busyHold.release(now)
    }
  }

  #expireBusy(path: Path): void {
    path.busy = false
    path.lowPolls = path.goodPolls = 0
    this.#sync()
  }

  #lossRule(path: Path, next: Loss | undefined): void {
    if (this.#override) return
    const recovery = path.recovery
    const before = path.loss
    if (!next || !before || next.id !== before.id) {
      path.loss = next
      recovery.resetSamples()
      return
    }
    if (next.timestamp <= before.timestamp) return
    path.loss = next
    const sent = next.sent - before.sent, missed = next.lost - before.lost
    const elapsed = next.timestamp - before.timestamp
    if (elapsed >= EXPIRY_MS || sent <= 0 || missed < 0 || missed > sent || this.#notice === 'device') {
      recovery.resetSamples()
      return
    }
    const paused = recovery.pause
    const now = performance.now()
    recovery.observe(sent, missed, elapsed, now >= this.#nextProbe)
    if (paused && !recovery.pause) {
      this.#nextProbe = now + STEP_MS
      this.#uplink = false
    }
  }

  #cameraRule(path: Path, out: StatLike | undefined): void {
    const before = path.camera
    const at = out?.timestamp, bytes = out?.bytesSent, target = out?.targetBitrate
    if (!out || typeof at !== 'number' || !Number.isFinite(at) || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
      path.camera = undefined
      path.cameraLog = []
      return
    }
    const next = { id: out.id as string, timestamp: at, bytes }
    path.camera = next
    if (!before || before.id !== next.id || next.bytes < before.bytes || next.timestamp - before.timestamp >= EXPIRY_MS) { path.cameraLog = []; return }
    if (next.timestamp <= before.timestamp) return
    // An encoder switched off, or a camera that sends nothing, uses none of the uplink.
    const bits = (next.bytes - before.bytes) * 8
    if (bits === 0) { path.cameraLog = []; return }
    const known = typeof target === 'number' && Number.isFinite(target) && target > 0
    const poll = known
      ? { floored: target <= CAMERA_FLOOR_BPS, bits, budget: target * (next.timestamp - before.timestamp) / 1000 }
      : { floored: false, bits, budget: 0 }
    path.cameraLog = [...path.cameraLog, poll].slice(-OVERSHOOT_POLLS)
  }

  /** For each of the latest polls, every connection not already paused sent
   * the camera at the floor, and together they sent at least twice what their
   * targets allowed. */
  #uplinkRule(paths: readonly Path[]): void {
    if (this.#override || this.#uplink) return
    const live = paths.filter(p => !p.applied)
    if (!live.length || !live.every(p => p.cameraLog.length >= OVERSHOOT_POLLS)) return
    for (let back = 1; back <= OVERSHOOT_POLLS; back++) {
      let bits = 0, budget = 0
      for (const path of live) {
        const poll = path.cameraLog[path.cameraLog.length - back]!
        if (!poll.floored) return
        bits += poll.bits; budget += poll.budget
      }
      if (bits < OVERSHOOT * budget) return
    }
    this.#uplink = true
    for (const path of live) path.recovery.stop('uplink')
  }

  /** Apply what each connection should now be doing, and tell the person. */
  #sync(): void {
    const paths = [...this.#paths.values()]
    const rated = paths.filter(p => p.rated)
    const device = !this.#override && rated.filter(p => p.busy).length * 2 > rated.length
    if (!device) this.#uplinkRule(paths)
    const keys: string[] = []
    let uplink = false
    for (const [key, path] of this.#paths) {
      const paused = !this.#override && (device || !!path.recovery.pause)
      const limit = !this.#override && !paused ? path.recovery.limit : undefined
      if (paused) keys.push(key)
      uplink ||= path.recovery.pause === 'uplink'
      if (paused === path.applied && limit === path.appliedLimit) continue
      path.applied = paused
      path.appliedLimit = limit
      if (paused) { path.camera = undefined; path.cameraLog = [] }
      if (limit) path.reduce(false, limit)
      else path.reduce(paused)
    }
    const notice = !keys.length ? undefined : device ? 'device' : uplink ? 'uplink' : 'connection'
    if (notice !== this.#notice || keys.length !== this.#pausedKeys.length || keys.some((k, i) => k !== this.#pausedKeys[i])) {
      this.#notice = notice
      this.#pausedKeys = keys
      this.changed(notice)
    }
  }
}
