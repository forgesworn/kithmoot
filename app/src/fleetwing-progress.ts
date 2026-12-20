import { SLOT_ORDER } from '../../src/peer-slots.js'
import type { TrackRole } from '../../src/types.js'

export interface FrameProgress {
  role: TrackRole
  accepted: number
  rejected: number
  sampledAt: number
}

// Use the receiver identity so a retiring connection cannot update a new
// connection's counts. No frame content, track ids or error strings.
const progress = new WeakMap<RTCRtpReceiver, FrameProgress>()

export function recordFrameProgress(receiver: RTCRtpReceiver, role: TrackRole, accepted: number, rejected: number): void {
  if (!SLOT_ORDER.includes(role) || !Number.isSafeInteger(accepted) || accepted < 0 ||
      !Number.isSafeInteger(rejected) || rejected < 0) return
  progress.set(receiver, { role, accepted, rejected, sampledAt: Date.now() })
}

export function fleetwingProgress(pc: RTCPeerConnection): FrameProgress[] | undefined {
  try {
    const samples = pc.getReceivers().flatMap(receiver => {
      const sample = progress.get(receiver)
      return sample ? [sample] : []
    })
    return samples.length ? samples : undefined
  } catch { return undefined }
}
