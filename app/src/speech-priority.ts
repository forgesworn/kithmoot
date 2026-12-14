import { AudioPressure } from '../../src/audio-pressure.js'
import type { StatLike } from '../../src/uplink.js'

// Chromium can take over seven seconds between fresh audio reports even
// on loopback. Accept them up to the same limit as the camera pause.
const EXPIRY_MS = 12_000

// Opus in a call is packetised at 20 ms unless the negotiated format says
// otherwise (`ptime=` or `minptime=`): fifty packets a second.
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
// The camera itself can be what starves the audio: a capped uplink holds
// until the camera climbs back to it, and a busy device until the encoder
// runs again. A pause that is lifted and has to be applied again within three
// minutes is held longer each time (30 s, 60 s, ... up to four minutes)
// rather than cycling every fifteen seconds.
const REPEAT_WITHIN_MS = 180_000
const FIRST_HOLD_MS = 30_000
const MAX_HOLD_MS = 240_000

/** What the person is told: the camera is paused on some connections because
 * the path is losing audio, or on all of them because this device is too busy
 * to send the microphone at full rate. */
export type SpeechPause = 'connection' | 'device'

type Loss = { id: string; timestamp: number; sent: number; lost: number }
type Rate = { id: string; timestamp: number; sent: number; ptime: number }
type Reduce = (on: boolean) => void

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
  reduce: Reduce
  mic: string
  applied: boolean
  loss?: Loss
  pressure: AudioPressure
  lossPaused: boolean
  recovered: boolean
  lossExpiry?: ReturnType<typeof setTimeout>
  lossHold: Hold
  rate?: Rate
  lowPolls: number
  goodPolls: number
  rated: boolean
  busy: boolean
  busyExpiry?: ReturnType<typeof setTimeout>
  busyHold: Hold
}

// Follow the outgoing microphone all the way to its receiver report.
// Shared sound, forwarded tracks and the other direction cannot substitute.
function outgoing(stats: readonly StatLike[], mic: string): StatLike | undefined {
  const source = stats.find(s => s.type === 'media-source' && s.kind === 'audio' && s.trackIdentifier === mic)
  if (!source?.id) return
  const out = stats.find(s => s.type === 'outbound-rtp' && s.kind === 'audio' && s.mediaSourceId === source.id)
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

function packetTime(line: string): number {
  const ptime = Number(/(?:^|;)\s*ptime=(\d+)/.exec(line)?.[1])
  return Number.isFinite(ptime) && ptime >= 10 && ptime <= 120 ? ptime : DEFAULT_PTIME_MS
}

function sample(stats: readonly StatLike[], out: StatLike): Rate | undefined {
  const line = format(stats, out)
  // Discontinuous transmission sends next to nothing in silence: the rate
  // says nothing about a busy device then.
  if (/(?:^|;)\s*usedtx=1/.test(line)) return
  const sent = out.packetsSent, at = out.timestamp
  if (typeof sent !== 'number' || !Number.isSafeInteger(sent) || sent < 0 || typeof at !== 'number' || !Number.isFinite(at)) return
  return { id: out.id as string, timestamp: at, sent, ptime: packetTime(line) }
}

/** Speech comes before the camera. Two things stop this device's camera
 * video (the encoder is switched off with `setParameters`, nothing is
 * renegotiated) and both lift again after a clean run:
 *
 * - a connection whose receiver reports sustained loss of our microphone
 *   loses the camera on that connection only (the existing two-poll rule);
 * - a device whose microphone sends well under its expected packet rate is
 *   too busy to keep up, and loses the camera on every connection.
 *
 * Uses the existing two-second stats poll. Only fresh reports with new
 * microphone packets count, a stalled poll, missing stats or a mute cannot
 * leave the camera stopped, and `override` keeps it sending until the call
 * ends. */
export class SpeechPriority {
  readonly #paths = new Map<string, Path>()
  readonly #controls = new WeakMap<object, Reduce>()
  #override = false
  #notice: SpeechPause | undefined
  readonly register = (connection: object, reduce: Reduce): void => { this.#controls.set(connection, reduce) }

  constructor(private readonly changed: (pause: SpeechPause | undefined) => void) {}

  get overridden(): boolean { return this.#override }

  update(key: string, connection: object | undefined, stats: readonly StatLike[], mic?: string): void {
    const reduce = connection && this.#controls.get(connection)
    if (!reduce || !mic) return this.forget(key)
    const out = outgoing(stats, mic)
    if (!out) return
    let path = this.#paths.get(key)
    if (path && (path.reduce !== reduce || path.mic !== mic)) { this.forget(key); path = undefined }
    if (!path) {
      path = {
        reduce, mic, applied: false, pressure: new AudioPressure(), lossPaused: false, recovered: false, lossHold: new Hold(),
        lowPolls: 0, goodPolls: 0, rated: false, busy: false, busyHold: new Hold(),
      }
      this.#paths.set(key, path)
    }
    this.#rate(path, sample(stats, out))
    this.#lossRule(path, reading(stats, out))
    this.#restoreLoss()
    this.#sync()
  }

  /** "Show camera anyway": send the camera until the call ends, whatever the
   * measurements say. Nothing pauses it again, so the person is never
   * surprised by the same notice twice. */
  override(): void {
    this.#override = true
    this.#sync()
  }

  forget(key: string): void {
    const path = this.#paths.get(key)
    if (!path) return
    this.#paths.delete(key)
    clearTimeout(path.lossExpiry)
    clearTimeout(path.busyExpiry)
    if (path.applied) path.reduce(false)
    this.#sync()
  }

  /** The call is over, or the setting was turned off. */
  clear(): void {
    this.#override = false
    for (const key of [...this.#paths.keys()]) this.forget(key)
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
    if (!next) return
    const before = path.loss
    if (!before || next.id !== before.id) {
      path.loss = next
      path.pressure = new AudioPressure()
      this.#endLossPause(path, false)
      return
    }
    if (next.timestamp <= before.timestamp) return
    path.loss = next
    const sent = next.sent - before.sent, missed = next.lost - before.lost
    if (next.timestamp - before.timestamp >= EXPIRY_MS || sent <= 0 || missed < 0 || missed > sent) {
      path.pressure.reset()
      return
    }
    const now = Date.now()
    const action = path.pressure.sample(sent - missed, missed, path.lossPaused)
    // Recovered, not yet restored: the uplink is shared by every connection,
    // so the camera comes back on all of them together (see #restoreLoss).
    path.recovered = path.lossPaused && action === 'restore' && !path.lossHold.holding(now)
    if (!path.lossPaused && action !== 'reduce') return
    clearTimeout(path.lossExpiry)
    path.lossExpiry = setTimeout(() => { this.#endLossPause(path, false); this.#sync() }, EXPIRY_MS)
    if (!path.lossPaused) {
      path.pressure.reset()
      path.lossPaused = true
      path.lossHold.engage(now)
    }
  }

  /** Several connections share one uplink: one that has recovered while
   * another is still losing audio would only start the queue filling again. */
  #restoreLoss(): void {
    const paused = [...this.#paths.values()].filter(p => p.lossPaused)
    if (paused.length && paused.every(p => p.recovered)) for (const path of paused) this.#endLossPause(path, true)
  }

  #endLossPause(path: Path, recovered: boolean): void {
    clearTimeout(path.lossExpiry)
    if (path.lossPaused && recovered) path.lossHold.release(Date.now())
    path.lossPaused = false
    path.recovered = false
    path.pressure.reset()
  }

  /** Apply what each connection should now be doing, and tell the person. */
  #sync(): void {
    const paths = [...this.#paths.values()]
    const rated = paths.filter(p => p.rated)
    const device = !this.#override && rated.some(p => p.busy) && rated.filter(p => p.busy).length * 2 > rated.length
    let any = false
    for (const path of paths) {
      const paused = !this.#override && (device || path.lossPaused)
      any ||= paused
      if (paused === path.applied) continue
      path.applied = paused
      path.reduce(paused)
    }
    const notice = !any ? undefined : device ? 'device' : 'connection'
    if (notice !== this.#notice) {
      this.#notice = notice
      this.changed(notice)
    }
  }
}
