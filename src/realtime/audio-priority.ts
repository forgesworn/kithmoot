import { AudioPressure } from '../audio-pressure.js'
import type { RealtimeCallAdapter, SourceBinding } from './adapter.js'
import { planRealtimeSubscriptions } from './subscriptions.js'

export const VIDEO_PAUSE_VERSION = 1
export const VIDEO_PAUSE_LEASE_MS = 12_000

export interface AudioPriority {
  /** The adapter's approved remote bindings, most important cameras first. */
  remote: readonly SourceBinding[]
  sample: () => Pick<ReturnType<RealtimeCallAdapter['snapshot']>, 'decoders'>
}

/** Take a private copy before binding. Never send the source roles or audio
 * measurements to the operator. Off-page video cannot be brought back. */
export function eligibleCameras(remote: readonly SourceBinding[], subscriptions: string[]): string[] {
  const plan = planRealtimeSubscriptions(remote, new Set(subscriptions))
  return plan.remote.flatMap(source => source.role === 'camera' && source.video ? [source.video.id] : [])
}

/** Sample decoder and output progress once per second. Digital silence
 * still counts as playback. The first cut keeps the leading
 * camera. Further pressure can release that last tile too. */
export function monitorAudio(priority: AudioPriority, cameras: readonly string[],
  send: (sequence: number, paused: string[]) => void): () => void {
  let previous: { played: number; refused: number; gaps: number } | undefined
  const pressure = new AudioPressure()
  let idle = 0, visible = cameras.length, sequence = 0, refresh = 0
  const tick = () => {
    const before = previous
    const total = { played: 0, refused: 0, gaps: 0 }
    try {
      for (const decoder of priority.sample().decoders) {
        const drops = decoder.audioDecodeDrops, render = decoder.pcmRender
        if (drops) total.refused += drops.late + drops.decoderQueue + drops.playoutQueue
        // The PCM worklet reports 48 kHz samples. Compare them in the
        // same 20 ms units as the Opus frames on the track path.
        total.played += render ? render.renderedSamples / 960 : decoder.audioFrames
        if (render) total.gaps += render.gapSamples / 960
      }
    } catch {
      // No observation. Let any outstanding pause expire at the operator.
      previous = undefined
      visible = cameras.length
      idle = 0
      pressure.reset()
      return
    }
    previous = total
    if (!before) return
    const frames = total.played - before.played
    const refused = total.refused - before.refused, gaps = total.gaps - before.gaps
    if (frames < 0 || refused < 0 || gaps < 0) {
      // A replaced output has a new clock and counters.
      pressure.reset()
      return
    }
    // A dropped block can also leave a hole in the rendered stream.
    // Missed worklet samples can overlap that same hole too.
    const missed = Math.max(refused, gaps)
    // Stopped capture and a stalled link can both leave counters flat.
    // Neither justifies extending a pause indefinitely without evidence.
    idle = frames === 0 && missed === 0 ? idle + 1 : 0
    if (idle >= VIDEO_PAUSE_LEASE_MS / 1000) visible = cameras.length
    const old = visible
    const change = pressure.sample(frames, missed, visible < cameras.length)
    if (change === 'reduce') visible = visible > 1 ? 1 : 0
    if (change === 'restore') visible++
    if (old !== visible) pressure.reset()
    if (old === visible && (visible === cameras.length || idle || --refresh > 0)) return
    refresh = 4
    // Best effort. Each refresh is a complete replacement. A lost resume
    // cannot strand a frozen tile beyond the operator's finite lease.
    try { send(++sequence, cameras.slice(visible)) } catch { /* lease expires */ }
  }
  tick()
  const timer = setInterval(tick, 1000)
  return () => clearInterval(timer)
}
