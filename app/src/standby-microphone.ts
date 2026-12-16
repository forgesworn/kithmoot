import type { StatLike } from '../../src/uplink.js'

interface Reading {
  track: MediaStreamTrack
  source: string
  stream: string
  at: number
  duration: number
  energy: number
}

// On a crossed ICE restart Chromium can capture speech without sending a
// single packet on the new transport. Reattaching the track can leave the
// same sender stuck. Use the existing two-second call measurements, and
// only watch a connection that actually switched to an approved standby.
export class StandbyMicrophone {
  readonly #watching = new WeakMap<RTCPeerConnection, { rebuild: () => void; before?: Reading }>()

  watch(pc: RTCPeerConnection, rebuild: () => void): void {
    this.#watching.set(pc, { rebuild })
  }

  update(pc: RTCPeerConnection, mic: MediaStreamTrack | undefined, stats: readonly StatLike[], now: number): void {
    const watch = this.#watching.get(pc)
    if (!watch) return
    const before = watch.before
    watch.before = undefined
    if (!mic?.enabled || mic.muted || mic.readyState !== 'live' ||
        pc.connectionState !== 'connected' || pc.signalingState !== 'stable') return

    const source = stats.find(s => s.type === 'media-source' && s.kind === 'audio' && s.trackIdentifier === mic.id)
    if (!source || typeof source.id !== 'string') return
    const streams = stats.filter(s => s.type === 'outbound-rtp' && s.kind === 'audio' && s.mediaSourceId === source.id)
    const stream = streams[0]
    if (streams.length !== 1 || !stream || typeof stream.id !== 'string' || stream.active !== true || stream.packetsSent !== 0) return
    const { totalSamplesDuration: duration, totalAudioEnergy: energy } = source
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 ||
        typeof energy !== 'number' || !Number.isFinite(energy) || energy < 0) return
    const direction = pc.getTransceivers().find(t => t.sender.track === mic)?.currentDirection
    if (direction !== 'sendrecv' && direction !== 'sendonly') return
    watch.before = { track: mic, source: source.id, stream: stream.id, at: now, duration, energy }
    if (!before || before.track !== mic || before.source !== source.id || before.stream !== stream.id ||
        now - before.at < 1500 || now - before.at > 5000 ||
        duration <= before.duration || energy <= before.energy) return

    // A fresh connection starts on standby and is never armed by this switch.
    this.#watching.delete(pc)
    watch.rebuild()
  }
}
