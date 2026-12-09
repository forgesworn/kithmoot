import type { ChatMessage } from './chat.js'
import { compareMessages } from './message-order.js'
import { mayMix, type StudioRole } from './call-studio.js'

export const BROADCAST_CHANNEL = 'broadcast-preparation'
export const BROADCAST_PREPARATION_SECONDS = 300

export interface BroadcastScope { call: string; epoch: number }
export interface BroadcastEndpoint { participant: string; device: string; join: string }
interface BroadcastOffer extends BroadcastScope {
  op: 'offer'
  join: string
  roleRevision: number
  meetingVersion: number
  youtubeChannel: string
}
interface BroadcastResponse extends BroadcastScope { op: 'allow' | 'private' | 'cancel'; join: string; offer: string }
export type BroadcastMessage = BroadcastOffer | BroadcastResponse

export type BroadcastEnvelope = Pick<ChatMessage, 'id' | 'device' | 'participant' | 'sentAt' | 'sentAtMs' | 'text'>
export interface BroadcastPreparation {
  id: string
  producer: BroadcastEndpoint
  youtubeChannel: string
  expiresAt: number
  decision(endpoint: BroadcastEndpoint): 'allow' | 'private' | undefined
}

const token = /^[0-9a-f]{32}$/
const channelId = /^UC[A-Za-z0-9_-]{22}$/

export function youtubeBroadcastChannel(value: string): string | undefined {
  const match = /^(?:https:\/\/(?:www\.)?youtube\.com\/channel\/)?(UC[A-Za-z0-9_-]{22})\/?$/.exec(value.trim())
  return match?.[1]
}

function readMessage(text: string, scope: BroadcastScope): BroadcastMessage | undefined {
  if (text.length > 512) return
  let value: unknown
  try { value = JSON.parse(text) } catch { return }
  if (!value || typeof value !== 'object') return
  const m = value as Record<string, unknown>
  if (m.call !== scope.call || m.epoch !== scope.epoch || typeof m.join !== 'string' || !token.test(m.join)) return
  if (m.op === 'offer' && Object.keys(m).length === 7 && typeof m.youtubeChannel === 'string' &&
      channelId.test(m.youtubeChannel) && typeof m.roleRevision === 'number' && Number.isSafeInteger(m.roleRevision) && m.roleRevision > 0 &&
      typeof m.meetingVersion === 'number' && Number.isSafeInteger(m.meetingVersion) && m.meetingVersion > 0) {
    return { ...scope, op: m.op, join: m.join, roleRevision: m.roleRevision, meetingVersion: m.meetingVersion, youtubeChannel: m.youtubeChannel }
  }
  if ((m.op === 'allow' || m.op === 'private' || m.op === 'cancel') && Object.keys(m).length === 5 &&
      typeof m.offer === 'string' && token.test(m.offer)) {
    return { ...scope, op: m.op, join: m.join, offer: m.offer }
  }
}

export function sameBroadcastEndpoint(a: BroadcastEndpoint, b: BroadcastEndpoint): boolean {
  return a.participant === b.participant && a.device === b.device && a.join === b.join
}

/** Takes only authenticated messages from the room's current encrypted channel.
 * A preparation is a preview of consent. The live publisher needs a renewable
 * permission check of its own before it can consume anybody's media. */
export function broadcastPreparation({
  messages, endpoints, scope, now, roleRevision, meetingVersion, role,
}: {
  messages: readonly BroadcastEnvelope[]
  endpoints: readonly BroadcastEndpoint[]
  scope: BroadcastScope
  now: number
  roleRevision: number
  meetingVersion: number
  role: (participant: string) => StudioRole | 'owner' | undefined
}): BroadcastPreparation | undefined {
  if (!roleRevision) return
  const byDevice = new Map(endpoints.map(endpoint => [endpoint.device, endpoint]))
  const entries = messages.flatMap(message => {
    if (message.sentAt > now + 5 || message.sentAt + BROADCAST_PREPARATION_SECONDS <= now) return []
    const payload = readMessage(message.text, scope)
    const endpoint = byDevice.get(message.device)
    if (!payload || !endpoint || endpoint.participant !== message.participant || endpoint.join !== payload.join) return []
    return [{ message, payload, endpoint }]
  })
  const ordered = entries.sort((a, b) => compareMessages(a.message, b.message))
  for (const { message, payload, endpoint: producer } of ordered) {
    if (payload.op !== 'offer' || payload.roleRevision !== roleRevision || payload.meetingVersion !== meetingVersion ||
        !mayMix('moderated', role(producer.participant), 'scene')) continue
    const decisions = new Map<string, 'allow' | 'private'>()
    let cancelled = false
    for (const { payload: response, endpoint } of ordered) {
      if (response.op === 'offer' || response.offer !== message.id) continue
      if (response.op === 'cancel') {
        if (sameBroadcastEndpoint(producer, endpoint)) { cancelled = true; break }
      } else if (response.op === 'private' || !decisions.has(endpoint.device)) {
        // Withdrawing is final for this offer, including on an out-of-order replay.
        decisions.set(endpoint.device, response.op)
      }
    }
    if (cancelled) continue
    return {
      id: message.id, producer, youtubeChannel: payload.youtubeChannel, expiresAt: message.sentAt + BROADCAST_PREPARATION_SECONDS,
      decision(endpoint) {
        const current = byDevice.get(endpoint.device)
        return current && sameBroadcastEndpoint(current, endpoint) ? decisions.get(endpoint.device) : undefined
      },
    }
  }
}
