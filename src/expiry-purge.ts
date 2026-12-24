/**
 * Honest disappearing-message wording and deletion-request tracking (G32).
 *
 * NIP-40 permits relays to retain events and NIP-09 is a request, not proof
 * of erasure. This module tracks deletion attempts against controlled relays
 * and controlled storage nodes, separating confirmed removals, failed requests
 * and unknowns without ever claiming universal erasure.
 */

import { finalizeEvent, type Event } from 'nostr-tools/pure'
import { withExpiration } from './expiration.js'
import type { MessageTimerSeconds } from './room-message-timer.js'

export type RemovalOutcome = 'confirmed' | 'failed' | 'unknown'

export interface RemovalTargetReport {
  readonly target: string
  readonly kind: 'relay' | 'storage'
  readonly outcome: RemovalOutcome
  readonly reason?: string
}

export interface ExpiryPurgeReport {
  readonly eventIds: readonly string[]
  readonly blobHashes: readonly string[]
  readonly localPurged: boolean
  readonly relays: readonly RemovalTargetReport[]
  readonly storage: readonly RemovalTargetReport[]
  /** Honest reminder that copies outside controlled infrastructure cannot be verified. */
  readonly limitsNote: string
}

export const DISAPPEARING_LIMITS_NOTE =
  'People can keep copies. We cannot verify removal from other devices or services. Members who stay offline past the timer may never receive the message.'

export function formatTimerDuration(seconds: MessageTimerSeconds): string {
  switch (seconds) {
    case 0: return 'Off'
    case 300: return '5 minutes'
    case 3600: return '1 hour'
    case 86400: return '24 hours'
    case 604800: return '7 days'
    case 2592000: return '30 days'
  }
}

export function disappearingRoomNotice(seconds: MessageTimerSeconds): string {
  if (seconds === 0) return 'Disappearing messages are off for new messages.'
  return `New messages disappear after ${formatTimerDuration(seconds)} on supported devices. ${DISAPPEARING_LIMITS_NOTE}`
}

/** Build a signed NIP-09 (kind 5) deletion request for expired own events. */
export function buildNip09DeletionEvent(opts: {
  eventIds: readonly string[]
  deviceSk: Uint8Array
  nowSeconds: number
  reason?: string
  expiresAt?: number
}): Event {
  const ids = [...new Set(opts.eventIds.filter(id => /^[0-9a-f]{64}$/i.test(id)).map(id => id.toLowerCase()))]
  if (!ids.length) throw new Error('At least one valid event id is required for a NIP-09 deletion request.')
  const tags = withExpiration(ids.map(id => ['e', id]), opts.expiresAt)
  return finalizeEvent({
    kind: 5,
    created_at: opts.nowSeconds,
    tags,
    content: opts.reason ?? 'Message expired',
  }, opts.deviceSk)
}

export interface ControlledRelayDeleteTarget {
  url: string
  /** True when this relay is under the room/owner's control; third-party relays stay 'unknown' even after OK. */
  controlled: boolean
  publish: (event: Event) => Promise<'ok' | 'rejected' | 'timeout'>
}

export interface ControlledStorageDeleteTarget {
  origin: string
  controlled: boolean
  remove: (hash: string) => Promise<'deleted' | 'missing' | 'refused' | 'timeout'>
}

/** Issue NIP-09 and controlled storage DELETE requests and report honest per-target outcomes. */
export async function runExpiryPurge(opts: {
  eventIds: readonly string[]
  blobHashes?: readonly string[]
  deviceSk?: Uint8Array
  nowSeconds: number
  relays?: readonly ControlledRelayDeleteTarget[]
  storage?: readonly ControlledStorageDeleteTarget[]
  localPurged: boolean
}): Promise<ExpiryPurgeReport> {
  const eventIds = [...new Set(opts.eventIds.filter(id => /^[0-9a-f]{64}$/i.test(id)).map(id => id.toLowerCase()))]
  const blobHashes = [...new Set((opts.blobHashes ?? []).filter(h => /^[0-9a-f]{64}$/i.test(h)).map(h => h.toLowerCase()))]
  const relayReports: RemovalTargetReport[] = []
  const storageReports: RemovalTargetReport[] = []

  if (eventIds.length && opts.relays?.length) {
    if (!opts.deviceSk) {
      for (const relay of opts.relays) {
        relayReports.push({
          target: relay.url,
          kind: 'relay',
          outcome: 'unknown',
          reason: 'No signing key for this device event; relay retention cannot be changed from here.',
        })
      }
    } else {
      const deletion = buildNip09DeletionEvent({ eventIds, deviceSk: opts.deviceSk, nowSeconds: opts.nowSeconds })
      for (const relay of opts.relays) {
        try {
          const answer = await relay.publish(deletion)
          if (answer === 'ok') {
            relayReports.push({
              target: relay.url,
              kind: 'relay',
              outcome: relay.controlled ? 'confirmed' : 'unknown',
              reason: relay.controlled
                ? 'Controlled relay acknowledged the NIP-09 deletion request.'
                : 'Relay acknowledged the NIP-09 request, but independent retention cannot be verified.',
            })
          } else if (answer === 'rejected') {
            relayReports.push({ target: relay.url, kind: 'relay', outcome: 'failed', reason: 'Relay rejected the deletion request.' })
          } else {
            relayReports.push({ target: relay.url, kind: 'relay', outcome: 'unknown', reason: 'Relay did not answer in time.' })
          }
        } catch (err) {
          relayReports.push({
            target: relay.url,
            kind: 'relay',
            outcome: 'failed',
            reason: err instanceof Error ? err.message : 'Relay deletion failed.',
          })
        }
      }
    }
  }

  for (const store of opts.storage ?? []) {
    for (const hash of blobHashes) {
      try {
        const answer = await store.remove(hash)
        if (answer === 'deleted' || answer === 'missing') {
          storageReports.push({
            target: `${store.origin}/${hash.slice(0, 8)}`,
            kind: 'storage',
            outcome: store.controlled ? 'confirmed' : 'unknown',
            reason: store.controlled
              ? (answer === 'missing' ? 'Already absent on controlled storage.' : 'Removed from controlled storage.')
              : 'Remote store answered, but retention or backups outside your control cannot be verified.',
          })
        } else if (answer === 'refused') {
          storageReports.push({ target: `${store.origin}/${hash.slice(0, 8)}`, kind: 'storage', outcome: 'failed', reason: 'Storage refused the deletion.' })
        } else {
          storageReports.push({ target: `${store.origin}/${hash.slice(0, 8)}`, kind: 'storage', outcome: 'unknown', reason: 'Storage did not answer in time.' })
        }
      } catch (err) {
        storageReports.push({
          target: `${store.origin}/${hash.slice(0, 8)}`,
          kind: 'storage',
          outcome: 'failed',
          reason: err instanceof Error ? err.message : 'Storage deletion failed.',
        })
      }
    }
  }

  return {
    eventIds,
    blobHashes,
    localPurged: opts.localPurged,
    relays: relayReports,
    storage: storageReports,
    limitsNote: DISAPPEARING_LIMITS_NOTE,
  }
}
