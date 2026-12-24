import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { SourceBinding } from './adapter.js'
import { readRtpPlan, rtpRoutingLabel, type RtpPermit, type RtpPlan } from './rtp-admission.js'
import { RtpSubscriptions } from './rtp-gallery.js'

/** Keeper side. Use the order from the private signed decision. Copy
 * only the approved publications, never the caller's source objects or
 * the private rows. A routing label conveys no right to connect. */
export function projectRtpRoutes(node: NodeRoomRecord, plan: RtpPlan, permit: RtpPermit, now: number) {
  const { digest, ordered, operator, expires } = readRtpPlan(node, plan, permit, now)
  const sources = ordered.map(({ device, join, tracks }) => {
    const sender = rtpRoutingLabel(digest, device, join)
    const list: SourceBinding[] = []
    function add(role: SourceBinding['role'], audio?: string, video?: string) {
      if (audio || video) list.push({ sender, role,
        ...(audio && { audio: { sender, id: audio } }),
        ...(video && { video: { sender, id: video } }) })
    }
    add('camera', tracks.mic, tracks.camera)
    add('screen', tracks['screen-audio'], tracks.screen)
    return list
  })
  return { digest, sources, lease: { digest, operator, expires } }
}

export type RtpRoutes = ReturnType<typeof projectRtpRoutes>
/** Runs once the keeper has signed an approval and before any member hears of
 * it, so that the forwarder is ready when the first of them asks. Nothing is
 * sent if it fails. */
export type RtpAnnounce = (routes: RtpRoutes, devices: readonly string[]) => Promise<void>

/** Which device holds each position of the projected routes. For the node
 * that checks their access, and nobody further along: a forwarder is given
 * the routes without this. */
export function rtpRouteDevices(node: NodeRoomRecord, plan: RtpPlan, permit: RtpPermit, now: number): string[] {
  return readRtpPlan(node, plan, permit, now).ordered.map(({ device }) => device)
}

function requireLayout(ok: boolean): asserts ok {
  if (!ok) throw Error('Invalid forwarding layout')
}

const only = (o: object, keys: string[]) => !!o && typeof o === 'object' &&
  !Array.isArray(o) && Object.keys(o).every(k => keys.includes(k))

/** Operator side of an already authenticated generation. Accept the
 * narrow wire shape only. Slots are in offer order. Each recipient starts
 * with speech and presentations, no camera until a page is selected. */
export function rtpReceiverLayout(sources: readonly (readonly SourceBinding[])[], pageSize = 9) {
  requireLayout(Array.isArray(sources) && sources.length >= 2 && sources.length <= 32)
  requireLayout(Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= 9)
  const labels = new Set<string>(), ids = new Set<string>()
  let screens = 0
  const slots: { owner: number; video: boolean; screen: boolean; id: string }[] = []
  for (const [owner, list] of sources.entries()) {
    requireLayout(Array.isArray(list) && list.length >= 1 && list.length <= 2)
    const label = list[0]?.sender
    requireLayout(typeof label === 'string' && /^[a-f0-9]{64}$/.test(label) && !labels.has(label))
    labels.add(label)
    for (const [i, source] of list.entries()) {
      requireLayout(only(source, ['sender', 'role', 'audio', 'video']) && source.sender === label)
      const screen = source.role === 'screen'
      if (screen) requireLayout(i === list.length - 1 && !!source.video && ++screens <= 2)
      else requireLayout(i === 0 && source.role === 'camera' && !!(source.audio || source.video))
      for (const video of [false, true]) {
        const key = video ? 'video' : 'audio'
        if (!Object.hasOwn(source, key)) continue
        const p = source[key]
        requireLayout(!!p && only(p, ['sender', 'id']) && p.sender === label &&
          typeof p.id === 'string' && /^[a-f0-9]{32}$/.test(p.id) && !ids.has(p.id))
        ids.add(p.id)
        slots.push({ owner, video, screen, id: p.id })
      }
    }
  }
  const subscriptions = sources.map((_, i) => new RtpSubscriptions(
    sources.filter((_, j) => j !== i).flat(), Math.min(pageSize, sources.length - 1)))
  return { slots, subscriptions }
}
