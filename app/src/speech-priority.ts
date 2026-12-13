import { AudioPressure } from '../../src/audio-pressure.js'
import type { StatLike } from '../../src/uplink.js'

// Chromium can take over seven seconds between fresh audio reports even
// on loopback. Accept them up to the same limit as the camera reduction.
const EXPIRY_MS = 12_000

type Reading = { id: string; timestamp: number; sent: number; lost: number }
type Reduce = (on: boolean) => void
type Path = {
  reduce: Reduce
  pressure: AudioPressure
  mic: string
  previous: Reading
  expiry?: ReturnType<typeof setTimeout>
}

// Follow the outgoing microphone all the way to its receiver report.
// Shared sound, forwarded tracks and the other direction cannot substitute.
function reading(stats: readonly StatLike[], mic: string): Reading | undefined {
  const source = stats.find(s => s.type === 'media-source' && s.kind === 'audio' && s.trackIdentifier === mic)
  if (!source?.id) return
  const outgoing = stats.find(s => s.type === 'outbound-rtp' && s.kind === 'audio' && s.mediaSourceId === source.id)
  if (!outgoing?.id) return
  const remote = stats.find(s => s.type === 'remote-inbound-rtp' && s.kind === 'audio' && s.localId === outgoing.id)
  if (!remote || typeof remote.id !== 'string' || typeof remote.timestamp !== 'number' || !Number.isFinite(remote.timestamp)) return
  const sent = outgoing.packetsSent, lost = remote.packetsLost
  if (typeof sent !== 'number' || !Number.isSafeInteger(sent) || sent < 0 ||
      typeof lost !== 'number' || !Number.isSafeInteger(lost) || lost < 0) return
  return { id: remote.id, timestamp: remote.timestamp, sent, lost }
}

/** Use the existing two-second stats poll. Only fresh receiver reports with
 * new microphone packets can extend the lower budget. A stalled poll, missing
 * stats or a mute cannot leave the camera constrained indefinitely. */
export class SpeechPriority {
  readonly #paths = new Map<string, Path>()
  readonly #controls = new WeakMap<object, Reduce>()
  readonly register = (connection: object, reduce: Reduce): void => { this.#controls.set(connection, reduce) }

  constructor(private readonly changed: (reduced: boolean) => void) {}

  update(key: string, connection: object | undefined, stats: readonly StatLike[], mic?: string): void {
    const reduce = connection && this.#controls.get(connection)
    if (!reduce || !mic) return this.forget(key)
    const next = reading(stats, mic)
    if (!next) return
    const path = this.#paths.get(key)
    if (!path || path.reduce !== reduce || path.mic !== mic || next.id !== path.previous.id) {
      this.forget(key)
      this.#paths.set(key, { reduce, mic, previous: next, pressure: new AudioPressure() })
      return
    }
    const before = path.previous
    if (next.timestamp <= before.timestamp) return
    path.previous = next
    const sent = next.sent - before.sent, missed = next.lost - before.lost
    if (next.timestamp - before.timestamp >= EXPIRY_MS || sent <= 0 || missed < 0 || missed > sent) {
      path.pressure.reset()
      return
    }
    const reduced = path.expiry !== undefined
    const action = path.pressure.sample(sent - missed, missed, reduced)
    if (action === 'restore') return this.forget(key)
    if (!reduced && action !== 'reduce') return
    clearTimeout(path.expiry)
    path.expiry = setTimeout(() => this.forget(key), EXPIRY_MS)
    if (!reduced) {
      path.pressure.reset()
      reduce(true)
      this.changed(true)
    }
  }

  forget(key: string): void {
    const path = this.#paths.get(key)
    this.#paths.delete(key)
    if (path?.expiry === undefined) return
    clearTimeout(path.expiry)
    path.reduce(false)
    this.changed([...this.#paths.values()].some(other => other.expiry !== undefined))
  }

  clear(): void {
    for (const key of this.#paths.keys()) this.forget(key)
  }
}
