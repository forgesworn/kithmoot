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

/** Sample cumulative decoder counters once per second. Use late audio, not
 * silence, to identify sustained pressure. The first cut keeps the leading
 * camera. Further pressure can release that last tile too. */
export function monitorAudio(priority: AudioPriority, cameras: readonly string[],
  send: (sequence: number, paused: string[]) => void): () => void {
  let previous: { frames: number; late: number } | undefined
  const recovery: { frames: number; late: number }[] = []
  let bad = 0, idle = 0, visible = cameras.length, sequence = 0, refresh = 0
  const tick = () => {
    const before = previous
    const total = { frames: 0, late: 0 }
    try {
      for (const decoder of priority.sample().decoders) {
        total.frames += decoder.audioFrames
        total.late += decoder.audioDecodeDrops?.late ?? 0
      }
    } catch {
      // No observation. Let any outstanding pause expire at the operator.
      previous = undefined
      visible = cameras.length
      bad = idle = recovery.length = 0
      return
    }
    previous = total
    if (!before) return
    const frames = total.frames - before.frames, late = total.late - before.late
    // Stopped capture and a stalled link can both leave counters flat.
    // Neither justifies extending a pause indefinitely without evidence.
    idle = frames === 0 && late === 0 ? idle + 1 : 0
    if (idle >= VIDEO_PAUSE_LEASE_MS / 1000) visible = cameras.length
    const pressure = frames >= 0 && late >= 3 && late * 20 >= frames + late
    bad = pressure ? bad + 1 : 0
    // Requiring perfect delivery for five seconds strands cameras when
    // an otherwise usable path occasionally misses a deadline.
    if (visible < cameras.length && frames > 0 && late >= 0) {
      recovery.push({ frames, late })
      if (recovery.length > 5) recovery.shift()
    } else recovery.length = 0
    const old = visible
    if (bad >= 2) visible = visible > 1 ? 1 : 0
    if (!pressure && recovery.length === 5) {
      const missed = recovery.reduce((n, tick) => n + tick.late, 0)
      const played = recovery.reduce((n, tick) => n + tick.frames, 0)
      if (missed * 50 <= played + missed) visible++
    }
    if (old !== visible) bad = recovery.length = 0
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
