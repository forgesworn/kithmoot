import type { RtpEndpoint } from '../../src/realtime/rtp-admission.js'
import type { TrackRole } from '../../src/types.js'

export interface RtpEndpointSlot {
  readonly sender: string
  readonly role: TrackRole
  readonly id: string
  readonly local: boolean
  readonly sibling: boolean
  readonly video: boolean
  readonly screen: boolean
}

/** The signed private decision orders devices. Within each device the
 * transport pairs audio then video for the camera and the presentation.
 * This differs from the canonical order used to calculate a permit. */
export function rtpEndpointSlots(ordered: readonly RtpEndpoint[], local: string): readonly RtpEndpointSlot[] {
  const slots: RtpEndpointSlot[] = []
  const owner = ordered.find(m => m.device === local)?.participant
  for (const { device: sender, participant, tracks } of ordered) {
    for (const role of ['mic', 'camera', 'screen-audio', 'screen'] as const) {
      const id = tracks[role]
      if (id) slots.push(Object.freeze({ sender, role, id, local: sender === local,
        sibling: local !== sender && participant === owner,
        video: role === 'camera' || role === 'screen', screen: role === 'screen' || role === 'screen-audio' }))
    }
  }
  if (!slots.some(s => s.local) || !slots.some(s => !s.local) || slots.length > 68)
    throw Error('Missing approved RTP endpoints')
  return Object.freeze(slots)
}

export { matchesRtpLayout } from '../../src/realtime/rtp-layout.js'
