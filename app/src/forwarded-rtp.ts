import type { Publication } from '../../src/realtime/wire.js'
import { SLOT_KINDS } from '../../src/peer-slots.js'
import type { TrackRole } from '../../src/types.js'
import type { ForwardedFleetwing } from './forwarded-fleetwing.js'
import { transformCodecFrame } from './fleetwing-frames.js'

/** Bound to every frame along with the header that the forwarder can see. */
export const rtpFrameMetadata = (role: TrackRole) => new TextEncoder().encode('kithmoot/forwarded/rtp/v1/' + role + '/')

/** A single approved publication. Never infer the publisher from a forwarded
 * SSRC, track name or the operator's signalling. The group owns its lifetime. */
export function forwardedRtp(group: ForwardedFleetwing, pub: Publication, role: TrackRole, sending: boolean) {
  if (group.transport !== 'rtp') throw Error('RTP grant required')
  const cipher = sending ? group.sender(pub, role) : group.receiver(pub, role)
  const video = SLOT_KINDS[role] === 'video'
  const metadata = rtpFrameMetadata(role)
  return (frame: ArrayBuffer): ArrayBuffer => {
    if (group.signal.aborted) throw Error('RTP grant withdrawn')
    return transformCodecFrame(frame, video, metadata, cipher)
  }
}
