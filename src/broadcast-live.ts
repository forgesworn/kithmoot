import { broadcastDestinationId, readBroadcastDestination, sameBroadcastEndpoint,
  type BroadcastDestination, type BroadcastEndpoint, type BroadcastEnvelope, type BroadcastScope } from './broadcast-consent.js'
import { mayMix, type StudioRole } from './call-studio.js'
import { compareMessages, sentAtMillis } from './message-order.js'

export const BROADCAST_LIVE_CHANNEL = 'broadcast-live'
export const BROADCAST_RENEW_MS = 5_000
export const BROADCAST_LEASE_SECONDS = 16
const LEASE_MS = BROADCAST_LEASE_SECONDS * 1000
const CLOCK_SKEW_MS = 3_000
const token = /^[0-9a-f]{32}$/

interface RunMessage extends BroadcastScope { offer: string; run: string; join: string }
export type BroadcastLiveNotice = RunMessage & BroadcastDestination & {
  op: 'live'
  roleRevision: number
  meetingVersion: number
}
export interface BroadcastLiveResponse extends RunMessage { op: 'renew' | 'withdraw' | 'end' }
export type BroadcastLiveMessage = BroadcastLiveNotice | BroadcastLiveResponse

export interface BroadcastLiveState {
  notice: BroadcastLiveNotice
  producer: BroadcastEndpoint
  expiresAt: number
  permissionUntil(endpoint: BroadcastEndpoint): number | undefined
}

export interface BroadcastLiveInput {
  messages: readonly BroadcastEnvelope[]
  endpoints: readonly BroadcastEndpoint[]
  scope: BroadcastScope
  nowMs: number
  roleRevision: number
  meetingVersion: number
  role(participant: string): StudioRole | 'owner' | undefined
}

function readMessage(text: string, scope: BroadcastScope): BroadcastLiveMessage | undefined {
  if (text.length > 512) return
  let value: unknown
  try { value = JSON.parse(text) } catch { return }
  if (!value || typeof value !== 'object') return
  const m = value as Record<string, unknown>
  if (m.call !== scope.call || m.epoch !== scope.epoch || typeof m.join !== 'string' || !token.test(m.join) ||
      typeof m.offer !== 'string' || !token.test(m.offer) || typeof m.run !== 'string' || !token.test(m.run)) return
  const base = { ...scope, join: m.join, offer: m.offer, run: m.run }
  const destination = m.op === 'live' ? readBroadcastDestination(m) : undefined
  if (m.op === 'live' && destination && Object.keys(m).length === 9 &&
      typeof m.roleRevision === 'number' && Number.isSafeInteger(m.roleRevision) && m.roleRevision > 0 &&
      typeof m.meetingVersion === 'number' && Number.isSafeInteger(m.meetingVersion) && m.meetingVersion > 0) {
    return { ...base, ...destination, op: m.op, roleRevision: m.roleRevision, meetingVersion: m.meetingVersion }
  }
  if ((m.op === 'renew' || m.op === 'withdraw' || m.op === 'end') && Object.keys(m).length === 6) {
    return { ...base, op: m.op }
  }
}

/** Only pass authenticated messages from the current encrypted live channel.
 * A renewal is specific to a live run and to the device's current attendance. */
export function broadcastLive(input: BroadcastLiveInput, run?: string): BroadcastLiveState | undefined {
  const { messages, endpoints, scope, nowMs, roleRevision, meetingVersion, role } = input
  if (!roleRevision || !meetingVersion) return
  const byDevice = new Map(endpoints.map(endpoint => [endpoint.device, endpoint]))
  const entries = messages.flatMap(message => {
    const sentAt = sentAtMillis(message)
    if (sentAt > nowMs + CLOCK_SKEW_MS || sentAt + LEASE_MS <= nowMs) return []
    const payload = readMessage(message.text, scope)
    const endpoint = byDevice.get(message.device)
    if (!payload || (run !== undefined && payload.run !== run) || !endpoint ||
        endpoint.participant !== message.participant || endpoint.join !== payload.join) return []
    return [{ payload, endpoint, message, until: sentAt + LEASE_MS }]
  }).sort((a, b) => compareMessages(b.message, a.message))
  for (const { payload: notice, endpoint: producer, until: expiresAt } of entries) {
    if (notice.op !== 'live' || notice.roleRevision !== roleRevision || notice.meetingVersion !== meetingVersion ||
        !mayMix('moderated', role(producer.participant), 'scene')) continue
    const related = entries.filter(({ payload }) => payload.run === notice.run && payload.offer === notice.offer)
    if (related.some(({ payload, endpoint }) => payload.op === 'end' && sameBroadcastEndpoint(endpoint, producer))) continue
    const withdrawn = new Set<string>()
    const renewed = new Map<string, number>()
    for (const { payload, endpoint, until } of related) {
      if (payload.op === 'withdraw') withdrawn.add(endpoint.device)
      else if (payload.op === 'renew' && !renewed.has(endpoint.device)) renewed.set(endpoint.device, until)
    }
    return {
      notice, producer, expiresAt,
      permissionUntil(endpoint) {
        const current = byDevice.get(endpoint.device)
        const until = renewed.get(endpoint.device)
        return current && sameBroadcastEndpoint(current, endpoint) && !withdrawn.has(endpoint.device) && until !== undefined
          ? Math.min(expiresAt, until) : undefined
      },
    }
  }
}

/** A live output freezes its admitted devices. Any loss cuts off the complete
 * feed, including queued bytes that may already contain the person's media. */
export class BroadcastPermission {
  readonly signal: AbortSignal
  readonly #abort = new AbortController()
  readonly #expected: BroadcastLiveNotice
  readonly #producer: BroadcastEndpoint
  readonly #admitted: readonly BroadcastEndpoint[]
  readonly #read: () => BroadcastLiveState | undefined
  readonly #now: () => number
  #timer?: ReturnType<typeof setTimeout>
  #checkedAt = -Infinity
  #validUntil = Infinity

  constructor(options: {
    expected: BroadcastLiveNotice
    producer: BroadcastEndpoint
    admitted: readonly BroadcastEndpoint[]
    read(): BroadcastLiveState | undefined
    now?: () => number
  }) {
    this.#expected = options.expected
    this.#producer = options.producer
    this.#admitted = [...options.admitted]
    this.#read = options.read
    this.#now = options.now ?? Date.now
    this.signal = this.#abort.signal
    this.refresh()
  }

  refresh(): number | undefined {
    if (this.signal.aborted) return
    clearTimeout(this.#timer)
    const now = this.#now()
    if (now < this.#checkedAt || now >= this.#validUntil) { this.stop(); return }
    let current: BroadcastLiveState | undefined
    try { current = this.#read() } catch { this.stop(); return }
    const expected = this.#expected
    if (!current || !sameBroadcastEndpoint(this.#producer, current.producer) ||
        current.notice.run !== expected.run || current.notice.offer !== expected.offer ||
        broadcastDestinationId(current.notice) !== broadcastDestinationId(expected) ||
        current.notice.call !== expected.call || current.notice.epoch !== expected.epoch ||
        current.notice.roleRevision !== expected.roleRevision || current.notice.meetingVersion !== expected.meetingVersion ||
        !this.#admitted.length) { this.stop(); return }
    const until = Math.min(current.expiresAt, ...this.#admitted.map(endpoint => current.permissionUntil(endpoint) ?? 0))
    const remaining = until - now
    if (!Number.isFinite(remaining) || remaining <= 0) { this.stop(); return }
    this.#checkedAt = now
    this.#validUntil = until
    this.#timer = setTimeout(() => this.refresh(), remaining)
    return until
  }

  assert(): number {
    this.refresh()
    this.signal.throwIfAborted()
    return this.#validUntil
  }

  stop(reason = new Error('Broadcast permission ended. The feed was stopped.')): void {
    clearTimeout(this.#timer)
    this.#abort.abort(reason)
  }
}
