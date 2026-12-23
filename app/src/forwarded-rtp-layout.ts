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

function description(sdp: string, slots: readonly RtpEndpointSlot[], retired: number, answer: boolean) {
  if (typeof sdp !== 'string' || sdp.length > 1_048_576 || /\r(?!\n)|\0/.test(sdp)) return
  const lines = sdp.trimEnd().split(/\r?\n/)
  const media: { kind: string; mid?: string; direction?: string }[] = []
  let bundle: string[] | undefined
  for (const line of lines) {
    if (!/^[a-z]=/.test(line)) return
    const current = media.at(-1)
    if (line.startsWith('m=')) {
      const section = /^m=(audio|video) ([1-9]\d{0,4}) UDP\/TLS\/RTP\/SAVPF(?: \d+)+$/.exec(line)
      if (!section || +section[2] > 65535 || media.length >= slots.length + retired) return
      media.push({ kind: section[1] })
    } else if (/^a=group:/i.test(line)) {
      if (current || bundle || !line.startsWith('a=group:BUNDLE ')) return
      bundle = line.slice('a=group:BUNDLE '.length).trim().split(/\s+/)
    } else if (/^a=mid:/i.test(line)) {
      if (!current || current.mid || !/^a=mid:[A-Za-z0-9_-]+$/.test(line)) return
      current.mid = line.slice(6)
    } else if (/^a=(sendrecv|sendonly|recvonly|inactive)/i.test(line)) {
      if (!current || current.direction) return
      current.direction = line.slice(2)
    }
  }
  if (!bundle || media.length !== slots.length + retired || bundle.length !== media.length ||
      new Set(bundle).size !== bundle.length) return
  for (const [i, section] of media.entries()) {
    if (section.mid !== bundle[i]) return
    if (i < retired) {
      if (section.direction !== 'inactive') return
    } else {
      const slot = slots[i - retired]
      if (section.kind !== (slot.video ? 'video' : 'audio') ||
          section.direction !== (slot.local !== answer ? 'sendonly' : 'recvonly')) return
    }
  }
  return media.map(m => m.kind + ':' + m.mid).join(' ')
}

/** Check both descriptions before applying the answer. Only a locally
 * detached bundle may carry inert sections from a previous audience.
 * The handoff also checks those MIDs against the actual transceivers. */
export function matchesRtpLayout(slots: readonly RtpEndpointSlot[], offer: string, answer: string, retired = 0) {
  if (slots.length < 2 || slots.length > 68 || !Number.isSafeInteger(retired) || retired < 0 || retired > 136) return false
  const expected = description(offer, slots, retired, false)
  return !!expected && description(answer, slots, retired, true) === expected
}
