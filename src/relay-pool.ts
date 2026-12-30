import type { AbstractRelay } from 'nostr-tools/abstract-relay'
import { AbstractSimplePool, SimplePool } from 'nostr-tools/pool'
import { boundedEventVerifier } from './verify.js'
import { normalizeURL } from 'nostr-tools/utils'
import type { Event } from 'nostr-tools/pure'
import { matchFilters, type Filter } from 'nostr-tools/filter'
import { bytesToHex, randomBytes } from '@noble/hashes/utils'
import { isSafeRelayUrl, MAX_RELAY_HINTS } from './network-hints.js'
import { AUTH_TIMEOUT_MS, authenticatedWebSocket, type AuthenticationGrant, type RelayAuthentication, type RelayPoolOptions } from './relay-auth.js'
import { normaliseTorRelayUrl, type NetworkProfile } from './anonymous.js'
import type { SharedRelaySockets } from './shared-relay-sockets.js'
import { doublingBackoff, noticeSocketSubscriptionLimit, noticeThrottles, relayDials, relayReason, type RelayDialGate, type RelayDialLease } from './relay-dial-gate.js'
import { markNothingKept, refusesOutright } from './publish-outcome.js'
import { guardedWebSocket, handshakeObservedWebSocket } from './guarded-websocket.js'
export type { RelayAuthentication, RelayPoolOptions } from './relay-auth.js'

/** Extra policy chosen by a caller that owns the complete network route. */
export interface NostrRelayPoolOptions extends RelayPoolOptions {
  profile?: NetworkProfile
  /** Shared dial backoff; every pool in the process shares one by default. */
  dialGate?: RelayDialGate
  /** Ownership only: register an entire background/dial body before its
   * first await. The supplied socket still owns all execution permission. */
  ownBackground?: (body: () => Promise<void>) => Promise<void>
  /** The longest random wait before redialling a relay found dead, so pools
   *  that wake together do not all dial at once. 5 s unless set. */
  reconnectJitterMs?: number
  /** How long a socket must have been quiet before a liveness probe is sent
   *  on it. `PROBE_QUIET_MS` unless set. */
  probeQuietMs?: number
  /** Uniform in [0, 1), for the jitter above and the resend backoff. */
  random?: () => number
  /** Real sockets shared with other pools (shared-relay-sockets.ts). Used
   *  only while this pool holds no relay authentication, outside Tor-only
   *  mode, and never by a `publishGuarded` carrier. */
  sharedSockets?: SharedRelaySockets
  /** Checked before every frame any socket of this pool, or of its guarded
   *  carriers, writes. Applied above a shared socket, so it gates this
   *  pool's frames only. */
  sendGuard?: () => boolean
  /** A per-frame publication fence, checked at the actual socket send,
   * including queued retries and guarded carriers. Reads may stay open. */
  frameGuard?: (data: string | ArrayBufferLike | Blob | ArrayBufferView) => boolean
  /** Each relay that confirms a write, as it does. */
  onConfirmed?: (url: string) => void
}

/** Options for one publication meant for every relay. */
export interface HandoverPublishOptions {
  /** Wait for every write relay's answer, not the first one's. */
  allRelays?: boolean
  /** With `allRelays`: told each relay that confirms, as it does, while the
   *  others are still being asked. */
  onConfirmed?: (url: string) => void
}

/** Options for one guarded publication. */
export interface GuardedPublishOptions extends HandoverPublishOptions {
  /** Identities this one carrier alone answers NIP-42 challenges with, added
   *  to the pool's own grants. Never stored on the pool, so a throwaway key
   *  cannot outlive the publication or reach a shared socket. */
  authentication?: readonly RelayAuthentication[]
  /** Overrides how long the carrier waits for a relay to finish authenticating. */
  authenticationTimeoutMs?: number
}

export type SubscriptionRelayPhase = 'checking' | 'complete' | 'capped' | 'timeout' | 'refused' | 'disconnected'

export interface SubscriptionRelayUpdate {
  url: string
  phase: SubscriptionRelayPhase
  eventsSeen: number
  reason?: string
  permanent?: boolean
}

export interface SubscriptionMonitor {
  onRelay?(update: SubscriptionRelayUpdate): void
}

export interface MonitoredSubscription {
  unsubscribe(): void
  /** Retry only the named unfinished read relays without disturbing healthy relays. */
  retry(urls: readonly string[], options?: { force?: boolean }): void
}

/** The transport seam shared by real relays and the in-process simulator. */
export interface RelayTransport {
  /** Rejects when the event is not known to have been kept. A transport that
   *  is certain nobody kept it says so with `markNothingKept`; an unmarked
   *  error leaves it in doubt, and a rekey then holds on to what it sent. */
  publish(event: Event, options?: HandoverPublishOptions): Promise<void>
  /** Optional guarded carrier; a sensitive decision must fail closed if absent. */
  publishGuarded?(event: Event, current: () => boolean, options?: GuardedPublishOptions): Promise<void>
  /** `via` is the relay URL that delivered the event, when the transport
   *  knows it. A consumer works out a message's lane from it and from
   *  nothing on the wire; see `lane.ts`. */
  subscribe(filters: Filter[], onEvent: (event: Event, via?: string) => void, onEose?: () => void): () => void
  /** Optional per-relay monitored subscription for honest catch-up status and targeted retries. */
  subscribeMonitored?(
    filters: Filter[],
    onEvent: (event: Event, via?: string) => void,
    monitor: SubscriptionMonitor,
    onEose?: () => void,
  ): MonitoredSubscription
  close(): void
  /** The relays this transport reads from and writes to, when it has any.
   *  Absent on transports that are not relays at all. */
  describe?(): RelayConfig[]
  /** Moves the relays this transport dials, keeping its subscriptions.
   *  Only a relay pool has relays to move. */
  setRelays?(entries: readonly (string | RelayConfig)[]): void
  /** Told the room's epoch key when a session opens on this transport and
   *  on every epoch it moves to. A transport that derives anything from
   *  the key, such as a quiet room's drop keys, implements it; a relay
   *  pool has no use for the key and leaves it out. See `quiet.ts`. */
  rekey?(key: Uint8Array): void
}

/** `circle` marks a relay the client knows to be a box of the person's own
 *  circle, from verified current box status or an explicit keeper-confirmed mark. Only such a relay is
 *  ever shown as sheltered; see `lane.ts`. */
export interface RelayConfig { url: string; read: boolean; write: boolean; circle?: boolean }
/** Logical history state for recreating an owned subscription resource. It
 * only shortens a timer; it creates no membership or relay provenance. */
export interface RelaySubscriptionHistory { readonly deadlineAt: number; readonly loaded: boolean }
export const SUBSCRIBE_EOSE_DEADLINE_MS = 8_000
export interface RelayHealth extends RelayConfig {
  state: 'idle' | 'connecting' | 'connected' | 'disconnected' | 'closed'
  lastConnectedAt?: number
  lastPublishedAt?: number
  publishLatencyMs?: number
  lastError?: string
  authentication?: 'allowed' | 'authenticated' | 'failed' | 'withdrawn'
  /** Kinds this relay said OK to and then did not return when asked for by
   *  id a few seconds later: a relay that accepts a kind and keeps none of
   *  it. Only what was observed, once per kind per connection setup; a read
   *  that timed out or was refused leaves this unchanged. */
  unreturned?: number[]
  /** What this relay last said to a read, worst first across the pool's
   *  subscriptions: one subscription's history coming back must not hide
   *  another's being refused. Only a relay's own `EOSE` or `CLOSED` counts;
   *  a timeout, a dropped socket or a local close leaves it unknown. */
  readEvidence?: ReadEvidence
}

/** A decision meant for every relay reached only some: which did not answer,
 *  and which did, for a caller that can say what that means. */
export class RelayHandoverError extends Error {
  constructor(readonly missing: string[], readonly confirmed: string[]) {
    super(`Room relay handover was not acknowledged by ${missing.join(', ')}`)
    this.name = 'RelayHandoverError'
  }
}

export type ReadEvidence = 'confirmed' | 'refused' | 'authentication-required'

/** What the pool knows about one relay that acknowledged one event. */
export interface RelayAckEvidence {
  url: string
  /** This relay can be asked for the event back. A write-only relay never can. */
  readable: boolean
  /** This event was asked for back from this relay after its write: true when
   *  the relay returned it, false when the relay ended the request without it.
   *  Absent while that has not been asked or has not been answered. */
  found?: boolean
  /** This relay said OK to the event. A relay that did not (its answer was cut off when a one-shot carrier closed at the first acknowledgement, or it is slow) may still hold it: it is asked by name. */
  acked: boolean
  /** When this relay last acknowledged the event, in milliseconds; 0 when it has not. */
  at: number
  /** Since the last setup this relay has returned an event of the same kind. */
  keeps: boolean
  /** This relay has accepted an event of the same kind and not returned it. */
  lost: boolean
}

/** Which relays acknowledged an event, and what each was seen to do with it
 *  afterwards. Evidence only: the verdict belongs to the caller. */
export interface PublishEvidence {
  kind: number
  relays: RelayAckEvidence[]
  /** Write relays still working on this event: neither acknowledged nor given up on. */
  pending: number
}

/** Worst read evidence first, so a merge can keep the one that matters. */
export const READ_EVIDENCE_RANK: Record<ReadEvidence, number> = { refused: 0, 'authentication-required': 1, confirmed: 2 }

/** The read evidence a relay's own `CLOSED` reason carries, by its NIP-01
 *  prefix, or undefined when the close was not the relay answering: our own
 *  close, a dropped socket, a dial held back. */
export function closedReadEvidence(reason: string): ReadEvidence | undefined {
  const prefix = relayReason(reason)
  if (prefix === 'auth-required') return 'authentication-required'
  // `error:` is the relay failing, not a decision about this reader.
  return prefix && ['blocked', 'banned', 'restricted', 'rate-limited', 'invalid', 'unsupported', 'pow'].includes(prefix) ? 'refused' : undefined
}

/** A relay's refusal of a subscription that means "do not ask again": the
 *  relay will not serve this filter to this client, whatever the timing. */
export function refusalStops(reason: string, granted: boolean): boolean {
  const prefix = relayReason(reason)
  return prefix === 'blocked' || prefix === 'banned' || prefix === 'restricted' || prefix === 'pow' || (prefix === 'auth-required' && !granted)
}

/** A fixed description of a relay's `OK false`, by its NIP-01 prefix. The
 *  relay's own words stay out of health, which a settings screen shows. */
export function writeRefusal(reason: string): string {
  if (reason === WRITE_HELD) return WRITE_HELD_HEALTH
  const prefix = relayReason(reason)
  if (prefix === 'auth-required') return 'Write refused: authentication required'
  if (prefix === 'rate-limited') return 'Write refused: rate limited'
  if (prefix === 'pow') return 'Write refused: proof of work required'
  if (prefix === 'blocked' || prefix === 'banned' || prefix === 'restricted') return 'Write refused: not accepted from this account or kind'
  if (prefix === 'invalid') return 'Write refused as invalid'
  return 'Write refused'
}

/** Why a write was not offered to a relay that asked this client to slow
 *  down (see `RelayDialGate.throttled`). Not the relay's own words. */
export const WRITE_HELD = 'held: this relay asked this device to slow down'
const WRITE_HELD_HEALTH = 'Writes paused: the relay asked this device to slow down'

/** Ephemeral kinds (NIP-01): presence heartbeats, call signals. A relay keeps
 *  none of them, so one that cannot be written now is dropped, not queued. */
export function isEphemeralKind(kind: number): boolean {
  return kind >= 20_000 && kind < 30_000
}

/** The most relays one pool connects to: a room's own relays (at most
 *  `MAX_RELAY_HINTS` it was made on, and as many again its authority added)
 *  ahead of a person's own. What a link, a saved list, an invitation or a
 *  `relays` op may name stays at `MAX_RELAY_HINTS`. */
export const MAX_POOL_RELAYS = 2 * MAX_RELAY_HINTS

export function normaliseRelayConfig(entries: readonly (string | RelayConfig)[], profile: NetworkProfile = 'direct'): RelayConfig[] {
  if (entries.length === 0) throw new Error('at least one relay is required')
  if (entries.length > MAX_POOL_RELAYS) throw new Error(`use at most ${MAX_POOL_RELAYS} relays`)
  const seen = new Set<string>()
  return entries.map(entry => {
    const value = typeof entry === 'string' ? { url: entry, read: true, write: true } : entry
    if (!value || typeof value.url !== 'string') throw new Error('use a wss:// relay URL (ws:// is allowed only on localhost)')
    const candidate = value.url.trim()
    if (profile === 'direct' && !isSafeRelayUrl(candidate)) throw new Error('use a wss:// relay URL (ws:// is allowed only on localhost)')
    // Check the supplied direct URL before `normalizeURL` removes a password
    // or fragment. The Tor normaliser performs the same check itself.
    const parsed = profile === 'tor' ? new URL(normaliseTorRelayUrl(candidate)) : new URL(candidate)
    if (parsed.username || parsed.password || parsed.hash) throw new Error('relay URLs cannot contain credentials or fragments')
    if (typeof value.read !== 'boolean' || typeof value.write !== 'boolean' || (!value.read && !value.write)) throw new Error('each relay must allow reading or writing')
    const url = profile === 'tor' ? parsed.toString() : normalizeURL(candidate)
    if (seen.has(url)) throw new Error('that relay is already in the list')
    seen.add(url)
    return { url, read: value.read, write: value.write, ...(value.circle === true ? { circle: true } : {}) }
  })
}

type Binding = {
  stop: () => void
  closed: boolean
  readEvidence?: ReadEvidence
  eventsSeen: number
  settledPhase?: Exclude<SubscriptionRelayPhase, 'checking'>
}

type Subscription = {
  filters: Filter[]
  onEvent: (event: Event, via?: string) => void
  onEose?: () => void
  monitor?: SubscriptionMonitor
  seen: Set<string>
  /** Events already seen by id, so duplicate replays on a second relay still count toward per-filter caps. */
  seenEvents: Map<string, Event>
  bindings: Map<string, Binding>
  eosed: Set<string>
  genuineEosed: Set<string>
  eoseSent: boolean
  deadline?: ReturnType<typeof setTimeout>
  deadlineAt?: number
  retryDeadlines: Map<string, ReturnType<typeof setTimeout>>
  /** Relays that refused this subscription for good (`blocked:`,
   *  `restricted:`, `pow:`, or `auth-required:` with no grant). It is not
   *  sent to them again until the relays or grants change or the person
   *  reconnects, all of which start it afresh. */
  stuck: Set<string>
  /** Relay closes in a row for this subscription on each relay, and when it
   *  may be resent there: backoff with jitter, not a flat 15 s. */
  closes: Map<string, number>
  resendAt: Map<string, number>
  /** Per relay, when (unix seconds) the last request it answered in full
   *  was sent: everything it held then has been heard. A rebind there asks
   *  from this point, less `RESUME_OVERLAP_SECONDS`, rather than the whole
   *  window again. Kept across rebinds and `setRelays`; a new subscription
   *  starts with none. */
  caughtUp: Map<string, number>
  /** Per relay, when (ms) the original filters last had a full answer there.
   *  A narrowed binding is widened again once `WIDE_REFRESH_MS` has passed. */
  wideAt: Map<string, number>
}

export class NostrRelayPool implements RelayTransport {
  #pool: AbstractSimplePool
  #relays: RelayConfig[]
  #health = new Map<string, Partial<RelayHealth>>()
  #subscriptions = new Set<Subscription>()
  #generation = 0
  #abort = new AbortController()
  #closed = false
  #paused = false
  #attempted = new Map<string, number>()
  /** Write progress and recoveries on each pooled relay. */
  readonly #writeProgress = new Map<string, { acknowledged: number; recoveries: number }>()
  #recovery?: ReturnType<typeof setInterval>
  #retryAbort = new AbortController()
  readonly #backgroundJobs = new Set<Promise<void>>()
  readonly #backgroundStops = new Set<() => void>()
  readonly #readBackTimers = new Set<ReturnType<typeof setTimeout>>()
  #cancelPendingDials: () => void = () => {}
  #authentication = new Map<string, AuthenticationGrant | null>()
  #authFailures = new Map<string, string>()
  #publishing = 0
  #sendRecoveries = 0
  /** Relays whose last connection attempt failed, and when the next one may
   *  start, shared with every other pool in the process (relay-dial-gate.ts).
   *  Each publish retry, publish-driven rebind and recovery pass would
   *  otherwise dial a refusing relay on its own schedule: about one attempt
   *  a second between them, and that again for every pool. */
  readonly #dials: RelayDialGate
  /** Kinds already read back from each relay since the last setup. */
  #readBack = new Map<string, Set<number>>()
  /** Kinds a relay has returned since the last setup: it was asked for an
   *  event it had accepted and sent it back. */
  #kept = new Map<string, Set<number>>()
  /** Events acknowledged by a relay, newest last, and for each relay the
   *  answer to asking for that event back. Bounded: an open room writes for
   *  as long as it is open. */
  #acknowledged = new Map<string, { kind: number; relays: Map<string, { found?: boolean; acked: boolean; at: number }> }>()
  readonly #askedBack = new Set<string>()
  /** Relays a publish of an event is still waiting on, by event id. */
  readonly #inflight = new Map<string, Set<string>>()
  #whenIdle: (() => void)[] = []
  readonly #authTimeout: number
  readonly #verifyEvent = boundedEventVerifier()
  /** When each socket first opened or its relay last answered with an event,
   *  EOSE, CLOSED, OK or NOTICE. Both start a quiet period before probing. */
  readonly #heardAt = new Map<string, number>()
  readonly #probes = new Map<string, Promise<void>>()
  /** Redials waiting out their jitter, by relay. */
  readonly #reconnects = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #random: () => number
  readonly #reconnectJitterMs: number
  readonly #probeQuietMs: number
  /** Whether the current generation rides shared sockets. */
  #sharing = false

  constructor(relays: readonly (string | RelayConfig)[], private readonly circleAtUse?: (url: string) => boolean, private readonly options: NostrRelayPoolOptions = {}) {
    this.#relays = normaliseRelayConfig(relays, this.options.profile)
    if (this.options.profile === 'tor' && (this.options.authentication?.length ?? 0) !== 0) {
      throw new Error('Tor-only mode does not use relay authentication; start with a fresh local persona')
    }
    if (this.options.profile === 'tor' && !this.options.websocketImplementation) {
      throw new Error('Tor-only mode needs an explicit onion WebSocket route')
    }
    this.#dials = options.dialGate ?? relayDials
    this.#random = options.random ?? Math.random
    this.#reconnectJitterMs = options.reconnectJitterMs ?? RECONNECT_JITTER_MS
    this.#probeQuietMs = options.probeQuietMs ?? PROBE_QUIET_MS
    if (!Number.isFinite(this.#reconnectJitterMs) || this.#reconnectJitterMs < 0) throw new Error('Invalid reconnect jitter')
    if (!Number.isFinite(this.#probeQuietMs) || this.#probeQuietMs < 0) throw new Error('Invalid probe quiet period')
    this.#authTimeout = options.authenticationTimeoutMs ?? AUTH_TIMEOUT_MS
    if (!Number.isSafeInteger(this.#authTimeout) || this.#authTimeout < 100 || this.#authTimeout > 120_000) throw new Error('Invalid relay authentication deadline')
    this.#authentication = this.#grants(options.authentication ?? [])
    this.#pool = this.#createPool()
    this.#startRecovery()
  }

  #startRecovery(): void {
    this.#recovery = setInterval(() => {
      if (!this.#paused && !this.#closed) void this.#background(async () => this.#recoverSubscriptions()).catch(() => {})
    }, 5_000)
    ;(this.#recovery as unknown as { unref?: () => void }).unref?.()
  }

  #background(body: () => Promise<void>): Promise<void> {
    if (this.#paused || this.#closed) return Promise.reject(new Error('pool is suspended or closed'))
    const generation = this.#generation
    const start = () => {
      if (this.#paused || this.#closed || generation !== this.#generation) return Promise.reject(new Error('pool is suspended or closed'))
      return body()
    }
    const pending = this.options.ownBackground ? this.options.ownBackground(start) : start()
    this.#backgroundJobs.add(pending)
    void pending.finally(() => this.#backgroundJobs.delete(pending)).catch(() => {})
    return pending
  }

  #ensure<T>(body: (abort: AbortSignal) => Promise<T>, external?: AbortSignal): Promise<T> {
    let result: T
    const controller = new AbortController()
    const cancel = () => controller.abort()
    if (external?.aborted) cancel()
    else external?.addEventListener('abort', cancel, { once: true })
    this.#backgroundStops.add(cancel)
    // Relay.close detaches its socket-close callback before cancelling a
    // handshake. A dedicated abort settles that dial's real promise too;
    // sharing one signal would let the dependency overwrite onabort.
    return this.#background(async () => {
      if (controller.signal.aborted) throw new Error('Connection cancelled')
      result = await body(controller.signal)
    }).then(() => result!).finally(() => {
      external?.removeEventListener('abort', cancel)
      this.#backgroundStops.delete(cancel)
    })
  }

  #createPool(): AbstractSimplePool {
    const generation = this.#generation
    // Own subscription recovery, including failed first connections and
    // stalled reconnect handshakes. Dependency reconnects can wait forever
    // without a timeout and leave a running agent unable to hear the room.
    const owner = this
    const ownedDials = new Map<string, RelayDialLease>()
    let dialsCancelled = false
    const claim = (url: string, pool: AbstractSimplePool): boolean => {
      const key = normalizeURL(url)
      if (dialsCancelled || this.#paused || !current(key)) return false
      if (pool.listConnectionStatus().get(key) === true || ownedDials.has(key)) return true
      const receipt = this.#dials.reserve(key)
      if (!receipt) return false
      ownedDials.set(key, receipt); return true
    }
    const ensure = <T>(url: string, pool: AbstractSimplePool, connect: (abort: AbortSignal) => Promise<T>, external?: AbortSignal): Promise<T> =>
      owner.#ensure(async abort => {
        const key = normalizeURL(url)
        // Direct read-back/lookup ensure calls do not pass through the
        // dependency's allowConnecting hook. They need the same reservation.
        if (!claim(key, pool)) throw DIAL_SKIPPED
        const receipt = ownedDials.get(key)
        const forget = () => { if (receipt && ownedDials.get(key) === receipt) ownedDials.delete(key) }
        try {
          const result = await connect(abort)
          // Only a newly opened socket starts a quiet period. Reusing an
          // open socket to send a request says nothing about its liveness.
          if (receipt && ownedDials.get(key) === receipt && current(key)) this.#heard(key)
          forget(); if (receipt) this.#dials.release(receipt)
          return result
        } catch (error) {
          forget()
          if (dialsCancelled) { if (receipt) this.#dials.release(receipt) }
          else this.#dials.failedDial(key, receipt)
          throw error
        }
      }, external)
    this.#cancelPendingDials = () => {
      if (dialsCancelled) return
      dialsCancelled = true
      // Release only this generation's pending reservations now, before a
      // fresh generation can take them. Preserve previously earned backoff.
      // Late dependency failures must not release another pool's new lease.
      const receipts = [...ownedDials.values()]; ownedDials.clear()
      for (const receipt of receipts) this.#dials.release(receipt)
    }
    const current = (url: string) => !this.#closed && generation === this.#generation && !this.#authError(url)
    const refusedUpgrade = (url: string) => { try { this.#dials.refusedUpgrade(normalizeURL(url)) } catch { /* Not a relay URL. */ } }
    // Innermost the socket itself, shared or not, then this pool's guard,
    // then the observers below. A shared socket watches its own upgrade.
    const raw = this.options.websocketImplementation ?? globalThis.WebSocket
    this.#sharing = !!(this.options.sharedSockets && raw && this.#authentication.size === 0 && this.options.profile !== 'tor')
    const transport = this.#sharing ? this.options.sharedSockets!.socketClass : this.options.websocketImplementation
    const guard = this.options.sendGuard || this.options.frameGuard
      ? (data: string | ArrayBufferLike | Blob | ArrayBufferView) => (this.options.sendGuard?.() ?? true) && (this.options.frameGuard?.(data) ?? true)
      : undefined
    const own = transport && guard ? guardedWebSocket(transport, guard) : transport ?? (guard && raw ? guardedWebSocket(raw, guard) : undefined)
    const configured = own && (this.#sharing ? own : handshakeObservedWebSocket(own, refusedUpgrade))
    const base = configured ?? (globalThis.WebSocket && handshakeObservedWebSocket(globalThis.WebSocket, refusedUpgrade))
    const websocketImplementation = this.#authentication.size
      ? authenticatedWebSocket(base, url => this.#authentication.get(url) ?? undefined, current, (url, reason) => {
          if (generation === this.#generation) {
            this.#authFailures.set(url, reason)
            this.#mark(url, { state: 'disconnected', lastError: reason })
          }
        }, this.#authTimeout)
      : configured
    // `enablePing` stays off. In a browser `AbstractRelay` has no real ping
    // frame to send, so it falls back to `waitForDummyReq`: every 29s it
    // opens a throwaway `REQ` and, if no `EOSE` answers within 20s, closes
    // the socket outright (abstract-relay.js's ping loop, ~line 293-328).
    // With `enableReconnect: false` that call is `closeAllSubscriptions`,
    // not a reconnect - and `#recoverSubscriptions` below only rebinds a
    // closed relay after its own 15s per-relay cooldown, so a relay that
    // was merely slow to answer one dummy REQ could cost up to ~35s of
    // missed events before anything noticed, let alone fixed it. `probe()`
    // is the same idea done right: it reconnects a relay that fails its own
    // round trip instead of just closing on it, and `#probeInterval` below
    // is what runs it on a schedule, so nothing here needs the library's
    // version of the same check.
    const pool = websocketImplementation ? new class extends AbstractSimplePool {
      override ensureRelay(url: string, params?: Parameters<AbstractSimplePool['ensureRelay']>[1]) {
        return ensure(url, this, abort => {
          const connecting = super.ensureRelay(url, owner.#authentication.get(normalizeURL(url))
            ? { ...params, abort, connectionTimeout: owner.#authTimeout + 8_000 } : { ...params, abort })
          owner.#listen(this.relays, normalizeURL(url), generation)
          return closingAbandoned(this.relays.get(normalizeURL(url)), connecting, () => {})
        }, params?.abort)
      }
    }({ enableReconnect: false, enablePing: false, websocketImplementation,
      verifyEvent: this.#verifyEvent, maxWaitForConnection: 3_000 })
      : new class extends SimplePool {
        override ensureRelay(url: string, params?: Parameters<AbstractSimplePool['ensureRelay']>[1]) {
          return ensure(url, this, abort => {
            const connecting = super.ensureRelay(url, { ...params, abort })
            owner.#listen(this.relays, normalizeURL(url), generation)
            return closingAbandoned(this.relays.get(normalizeURL(url)), connecting, () => {})
          }, params?.abort)
        }
      }({ enableReconnect: false, enablePing: false })
    // SimplePool deliberately exposes fewer constructor options than its
    // base class. Set the verifier before ensureRelay creates any sockets.
    pool.verifyEvent = this.#verifyEvent
    // A relay that refused, timed out or went silent on its last try is not dialled
    // again until its backoff passes; one already connected is never held up.
    pool.allowConnectingToRelay = url => claim(url, pool)
    // An open socket does not end the backoff: a relay that accepts the
    // upgrade and then drops it, or never answers on it, would otherwise be
    // redialled at full speed. Only an answer does; see `#answered`.
    pool.onRelayConnectionSuccess = url => {
      // Receipt completion belongs to the exact ensure promise above.
      // This URL-only callback may be duplicated or arrive after another dial.
      if (generation === this.#generation) {
        this.#mark(url, { state: 'connected', lastConnectedAt: Date.now(), lastError: undefined })
      }
    }
    pool.onRelayConnectionFailure = url => {
      if (dialsCancelled) return // deliberate cleanup is not a remote failure
      // The actual ensure rejection has already recorded its owned failure.
      if (generation !== this.#generation) return
      this.#mark(url, { state: 'disconnected', lastError: this.#authError(normalizeURL(url)) ?? 'Connection failed' })
    }
    return pool
  }

  /** Read a relay's `NOTICE`s, which nostr-tools only logs. A rate-limit
   *  notice holds new reads and writes across the process. The relay object
   *  is new after every close, so this runs for each dial. */
  #listen(relays: Map<string, AbstractRelay>, url: string, generation: number): void {
    const target = relays.get(url)
    if (!target) return
    // nostr-tools removes by URL. A hard close removes this relay, then
    // closing its last subscription schedules another close 20s later. The
    // old timer must not remove the replacement and strand its live socket.
    target.onclose = () => { if (relays.get(url) === target) relays.delete(url) }
    target.onnotice = message => {
      if (generation !== this.#generation || this.#closed || typeof message !== 'string') return
      this.#heard(url)
      if (!noticeThrottles(message)) return
      // Shared sockets already adjust placement for a concurrent subscription
      // limit. An explicit rate limit still applies to the whole relay.
      if (!this.#sharing || relayReason(message) === 'rate-limited' || !noticeSocketSubscriptionLimit(message)) {
        this.#dials.readRateLimited(url)
      }
      this.#dials.throttled(url)
      this.#mark(url, { lastError: WRITE_HELD_HEALTH })
    }
  }

  #heard(url: string): void { this.#heardAt.set(url, Date.now()) }

  /** When this pool's socket to `url` last heard the relay. A shared socket
   *  also hears for every other pool on it. */
  #lastHeard(url: string): number {
    const own = this.#heardAt.get(url) ?? 0
    return this.#sharing ? Math.max(own, this.options.sharedSockets!.lastHeard(url)) : own
  }

  /** Closing this pool's connection to a shared socket would only rejoin the
   *  same socket. One that has heard nothing since `since` is closed for
   *  every pool on it, so they all reconnect. */
  #condemn(url: string, since: number): void {
    if (!this.#sharing) return
    // A pool whose own guard dropped its frames heard nothing for its own
    // reasons; that says nothing about the socket.
    const guard = this.options.sendGuard
    try { if (guard && !guard()) return } catch { return }
    this.options.sharedSockets!.condemnQuiet(url, since)
  }

  #grants(entries: readonly RelayAuthentication[]): Map<string, AuthenticationGrant | null> {
    if (this.options.profile === 'tor' && entries.length !== 0) throw new Error('Tor-only mode does not use relay authentication')
    const grants = new Map<string, AuthenticationGrant | null>()
    for (const entry of entries) {
      const url = normaliseRelayConfig([entry.url], this.options.profile)[0]!.url
      if (!this.#relays.some(relay => relay.url === url) || grants.has(url)) {
        throw new Error('Authentication must name one configured relay')
      }
      if (entry.identity === null) { grants.set(url, null); continue }
      if (!/^[a-f0-9]{64}$/.test(entry.identity?.pubkey) || typeof entry.identity?.signEvent !== 'function') {
        throw new Error('Authentication needs an explicit signing identity')
      }
      if (entry.node && (Object.keys(entry.node).length !== 2 || !/^[a-f0-9]{64}$/.test(entry.node.room) || !['room', 'ask'].includes(entry.node.mode))) {
        throw new Error('Node authentication needs an explicit room and door')
      }
      grants.set(url, { pubkey: entry.identity.pubkey, sign: entry.identity.signEvent.bind(entry.identity),
        ...(entry.node ? { node: Object.freeze({ ...entry.node }) } : {}) })
    }
    return grants
  }

  /** Replace session-only permissions. Withdrawing one closes existing sockets
   * and invalidates an outstanding signer response before it can be sent. */
  setAuthentication(entries: readonly RelayAuthentication[]): void {
    if (this.#closed) throw new Error('pool is closed')
    if (this.#paused) throw new Error('pool is suspended')
    const next = this.#grants(entries)
    for (const url of this.#authentication.keys()) if (!next.has(url)) next.set(url, null)
    this.#authentication = next
    this.setRelays(this.#relays)
  }

  #authError(url: string): string | undefined {
    return this.#authFailures.get(url) ?? (this.#authentication.get(url) === null ? 'Relay authentication permission withdrawn' : undefined)
  }

  #mark(url: string, update: Partial<RelayHealth>): void {
    const key = normalizeURL(url)
    this.#health.set(key, { ...this.#health.get(key), ...update })
  }

  get closed(): boolean { return this.#closed }
  configuration(): RelayConfig[] { return this.describe() }

  health(): RelayHealth[] {
    const connections = this.#pool.listConnectionStatus()
    return this.describe().map(relay => {
      const previous = this.#health.get(relay.url)
      const connected = connections.get(relay.url)
      const state = this.#closed ? 'closed' : connected === true ? 'connected'
        : previous?.state === 'connected' ? 'disconnected' : previous?.state ?? 'idle'
      const grant = this.#authentication.get(relay.url)
      const authentication = grant === null ? 'withdrawn' : grant
        ? this.#authFailures.has(relay.url) ? 'failed' : connected ? 'authenticated' : 'allowed'
        : undefined
      const readEvidence = [...this.#subscriptions].map(sub => sub.bindings.get(relay.url)?.readEvidence)
        .filter((value): value is ReadEvidence => value !== undefined)
        .sort((a, b) => READ_EVIDENCE_RANK[a] - READ_EVIDENCE_RANK[b])[0]
      return { ...previous, ...relay, state, authentication, ...(readEvidence ? { readEvidence } : {}) }
    })
  }

  /** Rebind existing consumers without leaving the room or replaying history. */
  setRelays(entries: readonly (string | RelayConfig)[]): void {
    if (this.#closed) throw new Error('pool is closed')
    if (this.#paused) throw new Error('pool is suspended')
    const next = normaliseRelayConfig(entries, this.options.profile)
    this.#generation++
    this.#cancelPendingDials()
    this.#abort.abort()
    this.#retryAbort.abort(); this.#retryAbort = new AbortController()
    this.#stopBackground()
    for (const sub of this.#subscriptions) this.#stop(sub)
    this.#pool.destroy()
    this.#relays = next
    for (const url of this.#authentication.keys()) if (!next.some(relay => relay.url === url)) this.#authentication.delete(url)
    this.#authFailures.clear()
    this.#health.clear()
    for (const [url, grant] of this.#authentication) if (grant === null) this.#mark(url, { state: 'disconnected', lastError: this.#authError(url) })
    this.#attempted.clear()
    // The dial backoff is kept: it belongs to the relay, not to this pool,
    // and a pool rebuilt every few seconds would otherwise redial at will.
    this.#readBack.clear(); this.#kept.clear(); this.#acknowledged.clear(); this.#askedBack.clear(); this.#inflight.clear()
    this.#heardAt.clear()
    this.#writeProgress.clear()
    this.#abort = new AbortController()
    this.#pool = this.#createPool()
    for (const sub of this.#subscriptions) this.#start(sub)
  }

  reconnect(): void { this.setRelays(this.#relays) }

  /** Whether a publish is currently in flight. A scheduled liveness probe
   *  checks this and skips its turn rather than racing a `REQ`/`CLOSE`
   *  round trip against an event the caller is waiting on. */
  get publishing(): boolean { return this.#publishing > 0 }

  /**
   * Resolves once every relay has answered every publish in flight, or after
   * `timeoutMs`, whichever is first. `publish` resolves at the first ack, so
   * a caller about to `close()` the pool must wait for this or the slower
   * relays' writes are aborted and a durable event lands on one relay only.
   */
  settled(timeoutMs = 20_000): Promise<void> {
    if (this.#publishing === 0) return Promise.resolve()
    return new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => { this.#whenIdle = this.#whenIdle.filter(waiter => waiter !== done); resolve() }, timeoutMs)
      this.#whenIdle.push(done)
    })
  }

  #publishDone(): void {
    if (--this.#publishing === 0) for (const waiter of this.#whenIdle.splice(0)) waiter()
  }

  /** Rejects when no relay said it has the event. The error is marked (see
   *  `nothingKept`) only when no relay can have it: none was written to, or
   *  each one turned it away. */
  async publish(event: Event): Promise<void> {
    if (this.#closed) throw markNothingKept(new Error('pool is closed'))
    if (this.#paused) throw markNothingKept(new Error('pool is suspended'))
    const writable = this.#relays.filter(relay => relay.write).map(relay => relay.url)
    if (!writable.length) throw markNothingKept(new Error('no writable relay is configured'))
    // A relay that asked us to slow down is not written to until its hold
    // ends (relay-dial-gate.ts), by this pool or any other.
    const held = writable.filter(url => this.#dials.writeHeld(url))
    for (const url of held) this.#mark(url, { lastError: WRITE_HELD_HEALTH })
    const urls = writable.filter(url => !held.includes(url))
    if (!urls.length) {
      // A heartbeat or a call signal is worth nothing late: dropped, never
      // queued for a relay that has asked for less traffic.
      if (isEphemeralKind(event.kind)) return
      // Nothing left this device; to the caller that is a write that could
      // not be made yet, not a relay looking at it and saying no.
      throw markNothingKept(new Error(`no relay could be reached in time (${held.map(url => `${url}: ${WRITE_HELD}`).join('; ')})`))
    }
    const generation = this.#generation
    const start = Date.now()
    for (const url of urls) if (!this.#pool.listConnectionStatus().get(url) && this.#dialable(url)) this.#mark(url, { state: 'connecting' })
    // A caller only ever needed to know the event reached somewhere, not
    // that it reached everywhere - so this resolves the moment the first
    // relay acks, rather than waiting out a slow or half-open relay's own
    // retries. Those keep going in the background regardless (`.then`'s
    // second argument below is what stops a late rejection from one ever
    // surfacing as unhandled), so a relay that only answers after a
    // reconnect still gets the event. `#publishing` stays up - and a
    // liveness probe skipped - until every one of them, fast or slow, has
    // actually finished.
    this.#publishing++
    const results: (PromiseSettledResult<void> | undefined)[] = urls.map(() => undefined)
    const outcome = { doubt: false }
    let remaining = urls.length
    let settled = false
    const waitingOn = this.#inflight.get(event.id) ?? new Set<string>()
    this.#inflight.set(event.id, waitingOn)
    for (const url of urls) waitingOn.add(url)
    const finished = (url: string) => { waitingOn.delete(url); if (waitingOn.size === 0 && this.#inflight.get(event.id) === waitingOn) this.#inflight.delete(event.id) }
    return new Promise<void>((resolve, reject) => {
      urls.forEach((url, i) => {
        this.#publishToRelay(url, event, generation, start, outcome).then(
          () => {
            finished(url)
            results[i] = { status: 'fulfilled', value: undefined }
            if (!settled) { settled = true; resolve() }
            if (--remaining === 0) this.#publishDone()
          },
          (error: unknown) => {
            finished(url)
            results[i] = { status: 'rejected', reason: error }
            const last = --remaining === 0
            if (last) this.#publishDone()
            // Only the relay that finishes failing last can know whether
            // every relay refused: reporting on the first one to fail would
            // have called a publish that later succeeded elsewhere a total
            // failure.
            if (last && !settled) {
              settled = true
              try { this.#finishPublish(urls, results as PromiseSettledResult<void>[], outcome.doubt); resolve() } catch (err) { reject(err) }
            }
          },
        )
      })
    })
  }

  /** A short-lived carrier for an authority-sensitive decision. Every socket
   * write and retry checks the caller and parent generation. Close after the
   * first acknowledgement by default, so slower relays cannot keep publishing
   * afterwards. A room-relay handover explicitly waits for each configured
   * write relay to acknowledge while the same guard remains current. */
  async publishGuarded(event: Event, allowed: () => boolean, options: GuardedPublishOptions = {}): Promise<void> {
    const generation = this.#generation
    const current = () => {
      try { return !this.#closed && !this.#paused && generation === this.#generation && allowed() }
      catch { return false }
    }
    if (!current()) throw new Error('Publication is no longer authorised.')
    const Base = this.options.websocketImplementation ?? globalThis.WebSocket
    if (!Base) throw new Error('A guarded WebSocket carrier is unavailable.')
    const extra = (options.authentication ?? []).map(entry => ({ ...entry, url: normaliseRelayConfig([entry.url], this.options.profile)[0]!.url }))
    const inherited = [...this.#authentication].filter(([url]) => !extra.some(entry => entry.url === url))
      .map(([url, grant]) => ({ url,
        identity: grant ? { pubkey: grant.pubkey, signEvent: grant.sign } : null, ...(grant?.node ? { node: { ...grant.node } } : {}) }))
    const authentication = [...inherited, ...extra]
    // Its own sockets, never shared ones: closing the carrier after the first
    // acknowledgement has to end its writes everywhere, and the pool's guard
    // still applies on top of the decision's own.
    const parent = this.options.sendGuard
    const carrier = new NostrRelayPool(this.#relays, this.circleAtUse, { ...this.options, sharedSockets: undefined, sendGuard: undefined,
      onConfirmed: options.allRelays && options.onConfirmed ? url => { if (current()) options.onConfirmed!(url) } : undefined,
      authentication, ...(options.authenticationTimeoutMs ? { authenticationTimeoutMs: options.authenticationTimeoutMs } : {}),
      websocketImplementation: guardedWebSocket(Base, parent ? () => parent() && current() : current) })
    // Cancellation closes a stalled handshake as well as preventing its
    // eventual queued write. This carrier publishes an already signed decision.
    const timer = setInterval(() => { if (!current()) carrier.close() }, 25)
    this.#publishing++
    try {
      await carrier.publish(event)
      // A room-relay control op has to reach the relays existing members
      // already read. Keep this one guarded carrier until every write has
      // answered (or its bounded retry window ends); ordinary decisions
      // still close at the first acknowledgement.
      if (options.allRelays) await carrier.settled()
      if (!current()) throw new Error('Publication is no longer authorised.')
      if (options.allRelays) {
        const writable = carrier.health().filter(relay => relay.write)
        const missing = writable.filter(relay => !relay.lastPublishedAt)
        if (missing.length) throw new RelayHandoverError(missing.map(relay => relay.url), writable.filter(relay => relay.lastPublishedAt).map(relay => relay.url))
      }
      // The guarded carrier owns the socket, but the held pool owns the
      // visible relay health. Transfer only its observed OK receipts.
      for (const receipt of carrier.health()) if (receipt.lastPublishedAt) {
        this.#mark(receipt.url, { lastPublishedAt: receipt.lastPublishedAt, publishLatencyMs: receipt.publishLatencyMs, lastError: undefined })
        this.#noteAcknowledged(receipt.url, event)
        this.#scheduleReadBack(receipt.url, event, generation)
      }
      // The carrier closed at the first acknowledgement, which cuts off every
      // other relay's answer though the event was sent to them too. They are
      // asked for it by name: one that returns it holds it, and none that
      // does is how a message is known to be nowhere.
      const rec = this.#acknowledged.get(event.id)
      if (rec) for (const relay of this.#relays) {
        if (!relay.write || rec.relays.has(relay.url)) continue
        rec.relays.set(relay.url, { acked: false, at: 0 })
        this.#scheduleReadBack(relay.url, event, generation, 'again')
      }
    } finally {
      clearInterval(timer)
      carrier.close()
      this.#publishDone()
    }
  }

  #finishPublish(urls: string[], results: PromiseSettledResult<void>[], doubt: boolean): void {
    if (!results.some(result => result.status === 'fulfilled')) {
      // Each relay's own words, because they differ and the difference is
      // the diagnosis: a box's drop tier says it holds kind 1059 only, and
      // a room pinned to that box alone needs to be told that, not that
      // something somewhere said no.
      const reasons = results.map((result, i) => `${urls[i]}: ${result.status === 'rejected' ? errorText(result.reason) : 'ok'}`)
      // A timeout is a socket that never answered - the joiner's own
      // connection or a phone that went half-open in the background - not a
      // relay that looked at the event and said no. Conflating the two sent
      // someone whose relays were simply unreachable a message that read as
      // a hostile refusal.
      const allTimedOut = results.every((result, i) => result.status === 'rejected' && this.#unanswered(urls[i]!, result.reason))
      const failure = new Error(allTimedOut
        ? `no relay could be reached in time (${reasons.join('; ')})`
        : `every relay rejected the event (${reasons.join('; ')})`)
      throw doubt ? failure : markNothingKept(failure)
    }
  }

  /** Publish to one relay and retry if it never acknowledges the write.
   *  Write acknowledgements seen during the attempt let the retry reuse the
   *  connection. A silent connection is reopened with its subscriptions.
   *  An explicit rejection ends the attempt. `outcome.doubt` is set once any
   *  attempt may have left the event here, and a later refusal does not
   *  clear it. */
  async #publishToRelay(url: string, event: Event, generation: number, start: number, outcome: { doubt: boolean }): Promise<void> {
    const progress = this.#writeProgress.get(url) ?? { acknowledged: 0, recoveries: 0 }
    this.#writeProgress.set(url, progress)
    for (let attempt = 0; ; attempt++) {
      const attemptStartedAt = Date.now()
      const { acknowledged, recoveries } = progress
      try {
        if (this.#dials.writeHeld(url)) throw new Error(WRITE_HELD)
        await this.#pool.publish([url], event, { abort: this.#abort.signal })[0]
        if (generation === this.#generation) {
          this.#heard(url)
          this.#answered(url)
          this.#sendRecoveries = 0
          progress.acknowledged++
          this.#mark(url, { state: 'connected', lastPublishedAt: Date.now(), publishLatencyMs: Date.now() - start, lastError: undefined })
          // Writing an event again asks for it back again, whatever this
          // relay was seen to do before: that is what a Retry is for.
          const again = this.#acknowledged.get(event.id)?.relays.has(url) === true
          this.#noteAcknowledged(url, event)
          this.#scheduleReadBack(url, event, generation, again ? 'again' : 'first')
          // The write stands whatever the listener does with the news.
          try { this.options.onConfirmed?.(url) } catch { /* Not this relay's fault. */ }
        }
        return
      } catch (error) {
        if (!leftNothing(error)) outcome.doubt = true
        if (error instanceof Error && error.message === WRITE_HELD) {
          if (generation === this.#generation) this.#mark(url, { lastError: WRITE_HELD_HEALTH })
          throw error
        }
        if (generation === this.#generation) this.#refusedWrite(url, error)
        const timedOut = this.#unanswered(url, error)
        // A relay that could not be dialled did not time out a publish;
        // saying so sent people looking at the wrong thing. One held back by
        // its backoff keeps whatever it last earned.
        const unreachable = typeof error === 'string' && error.startsWith('connection failure:')
        const heldBack = error === DIAL_SKIPPED && timedOut
        const liveAfterTimeout = error instanceof Error && error.message === 'publish timed out'
          && progress.acknowledged !== acknowledged
          && this.#pool.listConnectionStatus().get(url) === true
        const recovering = timedOut && progress.recoveries !== recoveries
        if (generation === this.#generation && !heldBack && !recovering && !this.#closed && !this.#paused) {
          // A connection failure has already counted against the relay; a
          // socket that opened and then said nothing counts here.
          if (!timedOut) this.#answered(url)
          else if (!unreachable && !liveAfterTimeout) this.#dialFailed(url)
          this.#mark(url, { lastError: this.#authError(url) ?? (unreachable ? 'Connection failed' : timedOut ? 'Publish timed out'
            : error instanceof Error ? writeRefusal(error.message) : 'Last publish failed or was rejected') })
        }
        if (!timedOut || Date.now() - start >= PUBLISH_RETRY_BUDGET_MS || generation !== this.#generation || this.#closed || this.#paused) throw error
        // A timeout on a responsive socket belongs to this write. Closing
        // it would interrupt subscriptions and other in-flight writes.
        // Other writes from the same outage must let the first reopen finish.
        // A dial held by the gate may already be opening for subscriptions.
        if (!heldBack && !liveAfterTimeout && !recovering) {
          progress.recoveries++
          this.#mark(url, { state: 'disconnected' })
          this.#condemn(url, attemptStartedAt)
          this.#pool.close([url])
          this.#attempted.set(url, Date.now())
          for (const sub of this.#subscriptions) if (sub.bindings.has(url)) this.#startRelay(sub, url)
        }
        // Wait out the relay's dial backoff too, so the retry is not spent
        // being turned away by it, but never past the retry budget.
        const backoff = Math.min(this.#dials.retryAt(url) - Date.now(), start + PUBLISH_RETRY_BUDGET_MS - Date.now())
        await delay(Math.max(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]!, backoff), this.#retryAbort.signal)
        if (generation !== this.#generation || this.#closed || this.#paused) throw error
      }
    }
  }

  /** One silence is one failure (see `RelayDialGate.failed`). Several
   *  publishes that timed out on the same dead socket would otherwise double
   *  the backoff once each, and a join (which publishes a few events at
   *  once) would spend its whole retry budget waiting on a relay that has
   *  already come back. */
  #dialFailed(url: string): void { this.#dials.failedDial(url) }

  /** An `OK false` is the relay answering; `rate-limited:` in it holds every
   *  pool's writes to that relay for a while. */
  #refusedWrite(url: string, error: unknown): void {
    if (!(error instanceof Error) || isTimeoutError(error)) return
    this.#heard(url)
    if (relayReason(error.message) === 'rate-limited') this.#dials.throttled(url)
  }

  /** The relay said something on its own account: an `OK` either way, or an
   *  event. That, not an open socket, is what clears its backoff. */
  #answered(url: string): void { this.#dials.answered(url) }

  /** Whether `url` is past its dial backoff, so a new connection may start. */
  #dialable(url: string): boolean { return this.#dials.open(url) }

  /** Whether a publish to `url` failed without the relay ever answering:
   *  a timeout, a lost connection, or a dial held back by its backoff. */
  #unanswered(url: string, error: unknown): boolean {
    return isTimeoutError(error) || (error === DIAL_SKIPPED && !this.#authError(url)) || (error instanceof Error && error.message === WRITE_HELD)
  }

  /** Ask a relay that has just said OK to a stored kind for that event back,
   *  once per kind: a relay that accepts chat and keeps none of it looks
   *  healthy by every other measure. Only a real EOSE without the event
   *  counts against it; a timeout, a refusal or a dropped socket proves
   *  nothing, and the kind is tried again on a later write.
   *
   *  A relay that has not said OK to the event (its answer was cut off, or it
   *  refused) is only probed for this one event: what it answers says where
   *  the event is, and nothing about the relay, which never accepted it. */
  #scheduleReadBack(url: string, event: Event, generation: number, mode: 'first' | 'again' | 'now' = 'first'): void {
    const force = mode !== 'first'
    if (this.#paused || this.#closed || !isStoredKind(event.kind) || !this.#relays.some(relay => relay.url === url && relay.read)) return
    const checked = this.#readBack.get(url) ?? new Set<number>()
    // A relay is asked about a kind once; an event written again, or one
    // whose answer was lost, is asked about by name.
    const own = `${url}\n${event.id}`
    const probing = (): boolean => this.#acknowledged.get(event.id)?.relays.get(url)?.acked === false
    if (checked.has(event.kind) && !force) return
    if (this.#askedBack.has(own)) return
    if (!probing()) { checked.add(event.kind); this.#readBack.set(url, checked) }
    this.#askedBack.add(own)
    const stale = () => this.#closed || this.#paused || generation !== this.#generation
    const timer = setTimeout(() => {
      this.#readBackTimers.delete(timer)
      if (stale()) { this.#askedBack.delete(own); return }
      void this.#background(async () => {
        const returned = await this.#readBackOnce(url, event, generation)
        this.#askedBack.delete(own)
        if (stale()) return
        if (returned === undefined) { if (!force) checked.delete(event.kind); return }
        const rec = this.#acknowledged.get(event.id)
        const ours = rec?.relays.get(url)
        if (ours) ours.found = returned
        // Only a relay that said OK is held to account, or credited, for the kind.
        if (ours?.acked === false) return
        const kept = this.#kept.get(url) ?? new Set<number>()
        if (returned) kept.add(event.kind)
        this.#kept.set(url, kept)
        const previous = this.#health.get(url)?.unreturned ?? []
        const unreturned = returned ? previous.filter(kind => kind !== event.kind) : [...new Set([...previous, event.kind])]
        this.#mark(url, { unreturned: unreturned.length ? unreturned : undefined })
      }).catch(() => { this.#askedBack.delete(own); if (!stale() && !force) checked.delete(event.kind) })
    }, mode === 'now' ? 0 : READ_BACK_DELAY_MS)
    this.#readBackTimers.add(timer)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  #noteAcknowledged(url: string, event: Event): void {
    let rec = this.#acknowledged.get(event.id)
    if (!rec) {
      rec = { kind: event.kind, relays: new Map() }
      this.#acknowledged.set(event.id, rec)
      if (this.#acknowledged.size > MAX_ACKNOWLEDGED) this.#acknowledged.delete(this.#acknowledged.keys().next().value!)
    }
    // A fresh write makes any earlier answer about this relay out of date.
    rec.relays.set(url, { acked: true, at: Date.now() })
  }

  /** What is known about the relays that acknowledged `eventId`, or undefined
   *  when none has since the last setup. Cheap and synchronous: a caller that
   *  shows delivery asks again as it redraws. */
  publishEvidence(eventId: string): PublishEvidence | undefined {
    const rec = this.#acknowledged.get(eventId)
    if (!rec) return undefined
    return { kind: rec.kind, pending: this.#inflight.get(eventId)?.size ?? 0, relays: [...rec.relays].map(([url, { found, acked, at }]) => ({
      url,
      readable: isStoredKind(rec.kind) && this.#relays.some(relay => relay.url === url && relay.read),
      ...(found === undefined ? {} : { found }),
      acked,
      at,
      keeps: this.#kept.get(url)?.has(rec.kind) === true,
      lost: this.#health.get(url)?.unreturned?.includes(rec.kind) === true,
    })) }
  }

  /** Ask for `eventId` back, by name, from each relay that acknowledged it and
   *  has not been asked since: for a caller that has waited long enough for
   *  the one check per kind and still has no answer about this event. */
  askBack(eventId: string): void {
    const rec = this.#acknowledged.get(eventId)
    if (!rec || this.#closed || this.#paused) return
    const generation = this.#generation
    for (const [url, { found }] of rec.relays) {
      if (found !== undefined) continue
      // The event itself is needed to ask; it is rebuilt from the id alone.
      this.#scheduleReadBack(url, { id: eventId, kind: rec.kind } as Event, generation, 'now')
    }
  }

  async #readBackOnce(url: string, event: Event, generation: number): Promise<boolean | undefined> {
    if (this.#pool.listConnectionStatus().get(url) !== true || this.#dials.readHeld(url)) return undefined
    const relay = await this.#pool.ensureRelay(url, { abort: this.#abort.signal })
    if (this.#paused || this.#closed || generation !== this.#generation) return undefined
    return new Promise(resolve => {
      let found = false
      let sub: { close(): void } | undefined, timer: ReturnType<typeof setTimeout> | undefined, settled = false
      const finish = (result: boolean | undefined) => {
        if (settled) return
        settled = true; clearTimeout(timer); this.#backgroundStops.delete(cancel)
        sub?.close(); resolve(result)
      }
      const cancel = () => finish(undefined)
      this.#backgroundStops.add(cancel)
      // The pool's own subscriptions fake an EOSE on a close or a timeout;
      // a bare relay subscription with a far deadline only calls `oneose`
      // for the relay's real answer before `timer` gives up.
      timer = setTimeout(cancel, READ_BACK_TIMEOUT_MS)
      sub = relay.subscribe([{ ids: [event.id] }], {
        eoseTimeout: READ_BACK_TIMEOUT_MS * 4,
        onevent: received => { if (received.id === event.id) found = true },
        oneose: () => { this.#heard(url); finish(found) },
        onclose: cancel,
      })
      if (settled) sub.close()
    })
  }

  /** A cheap round trip per connected relay: a filter that can match
   *  nothing, so the only thing being timed is whether the socket still
   *  answers at all. If neither the probe nor other traffic on this pool
   *  shows the connection is alive, reopen it and rebind its subscriptions.
   *  This also recovers a half-open socket that `send()`
   *  still accepts into the void. `enablePing` stays off (see module intro
   *  in relay-auth.ts / CLAUDE.md); this is the without-ping substitute. */
  probe(timeoutMs = 3_000): Promise<void> {
    if (this.#closed || this.#paused) return Promise.resolve()
    return this.#background(() => this.#probeOwned(timeoutMs))
  }

  async #probeOwned(timeoutMs: number): Promise<void> {
    const generation = this.#generation
    const now = Date.now()
    // One probe per socket, and only for a socket that has been quiet for
    // `PROBE_QUIET_MS`: one that delivered anything lately is plainly alive,
    // and every probe is a `REQ` a relay counts against this address.
    const connected = [...this.#pool.listConnectionStatus().entries()].filter(([url, ok]) => ok &&
      now - this.#lastHeard(url) >= this.#probeQuietMs && !this.#dials.readHeld(url)).map(([url]) => url)
    await Promise.all(connected.map(url => {
      const pending = this.#probes.get(url)
      if (pending) return pending
      const probe = this.#probeRelay(url, timeoutMs, generation).finally(() => {
        if (this.#probes.get(url) === probe) this.#probes.delete(url)
      })
      this.#probes.set(url, probe)
      return probe
    }))
  }

  async #probeRelay(url: string, timeoutMs: number, generation: number): Promise<void> {
    const askedAt = Date.now()
    const alive = await new Promise<'alive' | 'dropped' | 'silent'>(resolve => {
      let settled = false
      let handle: { close(): void } | undefined, timer: ReturnType<typeof setTimeout> | undefined
      const finish = (outcome: 'alive' | 'dropped' | 'silent'): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.#backgroundStops.delete(cancel)
        handle?.close()
        resolve(outcome)
      }
      const cancel = () => finish('silent')
      this.#backgroundStops.add(cancel)
      // An id nobody has, so nothing comes back: the round trip is the point,
      // not the answer, and an `ids` filter is one no relay refuses as a scrape.
      handle = this.#pool.subscribeMap([{ url, filter: { ids: [bytesToHex(randomBytes(32))], limit: 1 } }], {
        abort: this.#abort.signal,
        maxWait: timeoutMs * 4,
        // nostr-tools also calls this just before a close; wait a microtask
        // so a close is heard first.
        oneose: () => queueMicrotask(() => finish('alive')),
        onclose: closes => {
          // A `CLOSED` from the relay is the relay answering, so the socket is
          // alive; nostr-tools marks a dropped socket disconnected before it
          // closes its subscriptions, so the two can be told apart here.
          if (this.#pool.listConnectionStatus().get(url) !== true) { finish('dropped'); return }
          const reason = closes[0]?.reason ?? ''
          if (generation === this.#generation && relayReason(reason) === 'rate-limited') { this.#dials.readRateLimited(url); this.#dials.throttled(url) }
          finish('alive')
        },
      })
      if (settled) handle.close()
      else timer = setTimeout(cancel, timeoutMs)
    })
    if (generation !== this.#generation || this.#closed || this.#paused) return
    if (alive === 'alive') { this.#heard(url); return }
    // This pool can stay live even if the relay misses its probe. Activity
    // on another physical socket to the same URL does not count here.
    if (alive === 'silent' && (this.#heardAt.get(url) ?? 0) > askedAt
      && this.#pool.listConnectionStatus().get(url) === true) return
    // A socket that said nothing in time is a failed connection as far as
    // the dial backoff is concerned, or every pool that woke from sleep
    // together would redial a relay at once.
    if (alive === 'silent') this.#dials.failed(url)
    this.#condemn(url, askedAt)
    this.#pool.close([url])
    this.#reconnectSoon(url)
  }

  /** Redial `url` for this pool's subscriptions after a random wait of up to
   *  `reconnectJitterMs`, so the pools of a device that just woke or changed
   *  network spread their dials instead of arriving together. */
  #reconnectSoon(url: string, every = false): void {
    if (this.#reconnects.has(url) || this.#closed || this.#paused) return
    this.#attempted.set(url, Date.now())
    const generation = this.#generation
    const redial = () => {
      this.#reconnects.delete(url)
      if (generation !== this.#generation || this.#closed || this.#paused) return
      // A timer may wake before the wall clock crosses its deadline, or
      // another pool may have extended the shared backoff meanwhile. Keep
      // this redial pending until that deadline rather than losing it to
      // the dial gate and waiting for a later recovery pass.
      const remaining = this.#dials.retryAt(url) - Date.now()
      if (remaining > 0) { schedule(remaining); return }
      this.#attempted.set(url, Date.now())
      for (const sub of this.#subscriptions) if (every || sub.bindings.has(url)) this.#startRelay(sub, url)
    }
    const schedule = (wait: number) => {
      const timer = setTimeout(redial, wait)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.#reconnects.set(url, timer)
    }
    // Never before the relay's dial backoff ends: a dial turned away by it
    // would leave the subscriptions for the next recovery pass.
    const wait = Math.max(Math.floor(this.#random() * this.#reconnectJitterMs), this.#dials.retryAt(url) - Date.now())
    if (wait <= 0) { redial(); return }
    schedule(wait)
  }

  /**
   * Ask one configured, readable relay alone and collect what it returns.
   * A room's shared subscription cannot say which relay holds what, because
   * the first relay to deliver an event hides every later copy; this can.
   * The events are signature-checked like every other.
   *
   * `complete` is true only when the relay itself said it had sent
   * everything. nostr-tools fakes an end-of-stored-events when its own wait
   * runs out, so that wait is set well past `timeoutMs` and this function's
   * own timer decides first: a relay that was slow, closed the request or
   * dropped the socket gives an answer that is unknown, not empty. Nothing
   * is resent and no health is marked.
   *
   * `closed` is set when the relay itself answered with `CLOSED` (a refusal
   * such as `auth-required:` or `restricted:`), so a reader can tell that
   * from a relay that timed out or could not be reached. Either way
   * `complete` is false.
   */
  query(url: string, filters: Filter[], timeoutMs = 8_000, maxEvents?: number): Promise<{ events: Event[]; complete: boolean; closed?: true }> {
    if (maxEvents !== undefined && (!Number.isSafeInteger(maxEvents) || maxEvents < 1)) return Promise.reject(new Error('invalid query event limit'))
    if (this.#closed) return Promise.reject(new Error('pool is closed'))
    if (this.#paused) return Promise.reject(new Error('pool is suspended'))
    const relay = this.#relays.find(r => r.url === normalizeURL(url))
    if (!relay?.read) return Promise.reject(new Error('not a readable relay of this pool'))
    // A relay that refused a read with `rate-limited:` is not asked again
    // until its hold ends; the answer is unknown, not empty.
    if (this.#dials.readHeld(relay.url)) return Promise.resolve({ events: [], complete: false })
    let result: { events: Event[]; complete: boolean; closed?: true }
    return this.#background(async () => { result = await this.#queryOwned(relay.url, filters, timeoutMs, maxEvents) }).then(() => result!)
  }

  #queryOwned(url: string, filters: Filter[], timeoutMs: number, maxEvents?: number): Promise<{ events: Event[]; complete: boolean; closed?: true }> {
    const generation = this.#generation
    return new Promise(resolve => {
      const events = new Map<string, Event>()
      let settled = false
      // A relay waiting out its backoff is refused inside `subscribeMap`
      // itself, so `finish` can run before either of these is set.
      let handle: { close(): void } | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (complete: boolean, closed = false): void => {
        if (settled) return
        settled = true
        this.#backgroundStops.delete(cancel)
        clearTimeout(timer)
        handle?.close()
        resolve({ events: [...events.values()], complete, ...(closed && !complete ? { closed: true as const } : {}) })
      }
      const cancel = () => finish(false)
      this.#backgroundStops.add(cancel)
      handle = this.#pool.subscribeMap(filters.map(filter => ({ url, filter: { ...filter } })), {
        abort: this.#abort.signal,
        maxWait: timeoutMs * 2 + 5_000,
        onevent: event => {
          if (settled || this.#paused || this.#closed || generation !== this.#generation || events.has(event.id)) return
          if (maxEvents !== undefined && events.size >= maxEvents) { finish(false); return }
          events.set(event.id, event)
        },
        // nostr-tools reports an end of stored events for a relay it could
        // not reach, just before it says the relay closed. Wait a microtask
        // so the close is heard first.
        oneose: () => queueMicrotask(() => finish(!this.#paused && !this.#closed && generation === this.#generation)),
        onclose: closes => {
          const reason = closes[0]?.reason ?? ''
          if (generation === this.#generation && this.#pool.listConnectionStatus().get(url) === true && relayReason(reason) === 'rate-limited') {
            this.#dials.readRateLimited(url); this.#dials.throttled(url)
          }
          // The socket still up means the relay sent `CLOSED` itself; a
          // dropped or refused connection is marked down before this runs.
          finish(false, generation === this.#generation && !this.#closed && this.#pool.listConnectionStatus().get(url) === true)
        },
      })
      if (settled) handle.close()
      else timer = setTimeout(() => finish(false), timeoutMs)
    })
  }

  /**
   * Hand one configured, writable relay an event, quietly: one attempt, no
   * reconnect on a timeout, no health marks and not counted as a publish in
   * flight. For background work such as putting back history a relay
   * forgot, whose refusals are not the relay failing the room and whose
   * retries must never disturb the room's own sockets and subscriptions.
   */
  async publishQuietly(url: string, event: Event): Promise<void> {
    if (this.#closed) throw new Error('pool is closed')
    if (this.#paused) throw new Error('pool is suspended')
    const relay = this.#relays.find(r => r.url === normalizeURL(url))
    if (!relay?.write) throw new Error('not a writable relay of this pool')
    if (this.#dials.writeHeld(relay.url)) throw new Error(WRITE_HELD)
    const generation = this.#generation
    await this.#background(async () => {
      try { await this.#pool.publish([relay.url], event, { abort: this.#abort.signal })[0] }
      catch (error) { if (generation === this.#generation) this.#refusedWrite(relay.url, error); throw error }
    })
  }

  describe(): RelayConfig[] {
    return this.#relays.map(relay => {
      if (!this.circleAtUse) return { ...relay }
      const { circle: _previous, ...rest } = relay
      return this.circleAtUse(relay.url) ? { ...rest, circle: true } : rest
    })
  }

  subscribe(filters: Filter[], onEvent: (event: Event, via?: string) => void, onEose?: () => void, history?: RelaySubscriptionHistory): () => void {
    return this.#subscribeInternal(filters, onEvent, undefined, onEose, history).unsubscribe
  }

  subscribeMonitored(
    filters: Filter[],
    onEvent: (event: Event, via?: string) => void,
    monitor: SubscriptionMonitor,
    onEose?: () => void,
    history?: RelaySubscriptionHistory,
  ): MonitoredSubscription {
    return this.#subscribeInternal(filters, onEvent, monitor, onEose, history)
  }

  #subscribeInternal(
    filters: Filter[],
    onEvent: (event: Event, via?: string) => void,
    monitor: SubscriptionMonitor | undefined,
    onEose?: () => void,
    history?: RelaySubscriptionHistory,
  ): MonitoredSubscription {
    if (this.#closed) throw new Error('pool is closed')
    if (this.#paused) throw new Error('pool is suspended')
    if (history && (!Number.isSafeInteger(history.deadlineAt) || history.deadlineAt < 0 || typeof history.loaded !== 'boolean')) throw new Error('invalid subscription history deadline')
    const sub: Subscription = {
      filters, onEvent, onEose, monitor, seen: new Set(), seenEvents: new Map(), bindings: new Map(), eosed: new Set(), genuineEosed: new Set(),
      retryDeadlines: new Map(), stuck: new Set(), closes: new Map(), resendAt: new Map(), caughtUp: new Map(), wideAt: new Map(),
      eoseSent: history?.loaded ?? false,
      ...(history ? { deadlineAt: Math.min(history.deadlineAt, Date.now() + SUBSCRIBE_EOSE_DEADLINE_MS) } : {}),
    }
    this.#subscriptions.add(sub)
    this.#start(sub, history !== undefined)
    return {
      unsubscribe: () => { this.#subscriptions.delete(sub); this.#stop(sub) },
      retry: (urls, options) => this.#retrySubscriptionRelays(sub, urls, options),
    }
  }

  #emitRelay(sub: Subscription, update: SubscriptionRelayUpdate): void {
    try { sub.monitor?.onRelay?.(update) } catch { /* An observer cannot break relay delivery. */ }
  }

  #retrySubscriptionRelays(sub: Subscription, urls: readonly string[], options?: { force?: boolean }): void {
    if (this.#closed || this.#paused || !this.#subscriptions.has(sub)) return
    const wanted = new Set<string>()
    for (const raw of urls) {
      try { wanted.add(normalizeURL(raw)) } catch { /* ignore invalid URL */ }
    }
    for (const relay of this.#relays) {
      if (!relay.read || !wanted.has(relay.url)) continue
      if (options?.force) {
        sub.stuck.delete(relay.url)
        sub.closes.delete(relay.url)
        sub.resendAt.delete(relay.url)
      }
      sub.eosed.delete(relay.url)
      sub.genuineEosed.delete(relay.url)
      this.#armRetryDeadline(sub, relay.url)
      this.#startRelay(sub, relay.url)
    }
  }

  #armRetryDeadline(sub: Subscription, url: string): void {
    clearTimeout(sub.retryDeadlines.get(url))
    const timer = setTimeout(() => {
      sub.retryDeadlines.delete(url)
      if (this.#closed || this.#paused || !this.#subscriptions.has(sub)) return
      const binding = sub.bindings.get(url)
      if (!sub.genuineEosed.has(url) && binding && binding.settledPhase === undefined) {
        binding.settledPhase = 'timeout'
        this.#emitRelay(sub, { url, phase: 'timeout', eventsSeen: binding.eventsSeen, reason: 'timed out' })
      }
    }, SUBSCRIBE_EOSE_DEADLINE_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    sub.retryDeadlines.set(url, timer)
  }

  #stop(sub: Subscription): void {
    clearTimeout(sub.deadline)
    for (const timer of sub.retryDeadlines.values()) clearTimeout(timer)
    sub.retryDeadlines.clear()
    for (const binding of sub.bindings.values()) binding.stop()
    sub.bindings.clear()
  }

  #start(sub: Subscription, preserveDeadline = false): void {
    if (this.#paused || this.#closed) return
    sub.eosed.clear()
    sub.genuineEosed.clear()
    for (const timer of sub.retryDeadlines.values()) clearTimeout(timer)
    sub.retryDeadlines.clear()
    if (!preserveDeadline) { sub.eoseSent = false; sub.deadlineAt = Date.now() + SUBSCRIBE_EOSE_DEADLINE_MS }
    // History is as loaded as it is going to get once nostr-tools' own wait
    // has passed: a relay that accepted the socket and never answers is still
    // resent to below, but a reader is not kept waiting on it.
    clearTimeout(sub.deadline)
    if (!sub.eoseSent) sub.deadline = setTimeout(() => {
      if (this.#closed || this.#paused || !this.#subscriptions.has(sub)) return
      for (const relay of this.#relays) {
        if (!relay.read) continue
        const binding = sub.bindings.get(relay.url)
        if (!sub.genuineEosed.has(relay.url) && (!binding || binding.settledPhase === undefined)) {
          if (binding) binding.settledPhase = 'timeout'
          this.#emitRelay(sub, { url: relay.url, phase: 'timeout', eventsSeen: binding?.eventsSeen ?? 0, reason: 'timed out' })
        }
      }
      if (!sub.eoseSent) { sub.eoseSent = true; sub.onEose?.() }
    }, Math.max(0, (sub.deadlineAt ?? Date.now()) - Date.now()))
    ;(sub.deadline as unknown as { unref?: () => void } | undefined)?.unref?.()
    // A fresh start (new relays, new grants, a reconnect the person asked
    // for, a resume) is the one thing that may ask a relay that refused this
    // subscription for good to serve it again.
    sub.stuck.clear(); sub.closes.clear(); sub.resendAt.clear()
    for (const relay of this.#relays) if (relay.read) this.#startRelay(sub, relay.url)
  }

  #startRelay(sub: Subscription, url: string, since?: number): void {
    if (this.#closed || this.#paused) return
    // Refused for good by this relay: only `#start` clears that.
    if (sub.stuck.has(url)) return
    const previous = sub.bindings.get(url)
    previous?.stop()
    const generation = this.#generation
    // What the relay last said stands until it answers this request.
    const binding: Binding = { stop: () => {}, closed: false, readEvidence: previous?.readEvidence, eventsSeen: 0 }
    sub.bindings.set(url, binding)
    // A relay that refused a read with `rate-limited:` is sent nothing until
    // its hold ends: the binding waits, closed, for `#recoverSubscriptions`.
    if (this.#dials.readHeld(url) || Date.now() < (sub.resendAt.get(url) ?? 0)) {
      binding.closed = true
      binding.settledPhase = 'refused'
      this.#emitRelay(sub, {
        url,
        phase: 'refused',
        eventsSeen: 0,
        reason: this.#dials.readHeld(url) ? 'rate limited' : 'waiting to retry',
        permanent: false,
      })
      return
    }
    if (!sub.genuineEosed.has(url)) {
      // The original aggregate deadline has already fired on a reconnect.
      // A silent new socket still needs its own deadline. Stall resends
      // must not move that deadline further into the future.
      if (sub.monitor && sub.eoseSent && !sub.retryDeadlines.has(url)) this.#armRetryDeadline(sub, url)
      this.#emitRelay(sub, { url, phase: 'checking', eventsSeen: 0 })
    }
    if (!this.#pool.listConnectionStatus().get(url)) {
      if (this.#dialable(url)) this.#mark(url, { state: 'connecting' })
      this.#attempted.set(url, Date.now())
    }
    let stopped = false
    const active = () => !stopped && !this.#closed && !this.#paused && generation === this.#generation && this.#subscriptions.has(sub) && sub.bindings.get(url) === binding
    let stall: ReturnType<typeof setTimeout> | undefined, wide: ReturnType<typeof setTimeout> | undefined, handle: { close(): void } | undefined
    binding.stop = () => {
      if (stopped) return
      stopped = true; clearTimeout(stall); clearTimeout(wide)
      if (!binding.closed) handle?.close()
    }
    // Do not queue REQs, or retry their supposed silence, while connection
    // and authentication are still pending. The dependency's close waits for
    // its pending open, so obsolete retries would all send before closing and
    // overflow the relay's subscription limit when the handshake finishes.
    void this.#pool.ensureRelay(url, { abort: this.#abort.signal, connectionTimeout: SUBSCRIBE_EOSE_DEADLINE_MS - 1000 }).then(relay => {
      if (!active()) return
      this.#pool.onRelayConnectionSuccess?.(url)
      const requestedAt = Date.now(), startedAt = since ?? requestedAt
      // A relay that has already answered this subscription in full is asked
      // only for what it may have gained since, not the whole window again:
      // a chat log's `since` is a month back, and a relay that closes or
      // drops after answering was otherwise asked for that month every few
      // seconds. Once `WIDE_REFRESH_MS` has passed since the last full answer
      // the original filters go out again, so an event signed long ago and
      // published late (an outbox send after a reload) is still found.
      const caughtUp = sub.caughtUp.get(url), wideAt = sub.wideAt.get(url) ?? -Infinity
      const narrowed = caughtUp !== undefined && requestedAt - wideAt < WIDE_REFRESH_MS
      const filters = narrowed ? resumeFilters(sub.filters, caughtUp - RESUME_OVERLAP_SECONDS) : sub.filters.map(filter => ({ ...filter }))
      const filterCaps = filters.map(filter => typeof filter.limit === 'number' && Number.isSafeInteger(filter.limit) && filter.limit > 0 ? filter.limit : undefined)
      const filterCounts = filters.map(() => 0)
      let beforeEose = true
      let closedBy: string | undefined
      const countEventForCaps = (event: Event | undefined) => {
        if (!beforeEose) return
        binding.eventsSeen++
        if (!event) return
        for (let i = 0; i < filters.length; i++) {
          if (filterCaps[i] !== undefined && matchFilters([filters[i]!], event)) filterCounts[i]!++
        }
      }
      // A `REQ` sent the instant a reopened socket connects can land in the
      // gap before a relay that was still recovering actually starts
      // answering again - the socket is open, but the relay drops the frame
      // on the floor the same way it dropped everything else. Nothing else
      // notices: the socket never closes, so `#recoverSubscriptions` sees a
      // healthy connection, and nostr-tools' own `maxWait` below does not
      // resend anything - it only fakes an `EOSE` locally once it gives up
      // waiting. So this watches for that specific silence and resends the
      // `REQ` on the same connection - it does not close it, which would
      // race a publish retry reopening (or finishing on) that same url and
      // turn its in-flight `OK` wait into a hard "connection closed by us"
      // failure instead of a clean, retryable timeout. A connection that is
      // genuinely dead surfaces as a real close on its own, or gets caught by
      // a publish attempt's own retry or the next scheduled `probe()`; `since`
      // carries the original start through each resend so this gives up
      // resending - not listening - once `SUBSCRIBE_STALL_BUDGET_MS` passes,
      // rather than resending into the void forever.
      stall = setTimeout(() => {
        if (!active() || binding.settledPhase !== undefined || this.#authError(url) || this.#dials.readHeld(url) || Date.now() - startedAt >= SUBSCRIBE_STALL_BUDGET_MS) return
        void this.#background(async () => this.#startRelay(sub, url, startedAt)).catch(() => {})
      }, SUBSCRIBE_STALL_MS)
      if (narrowed) {
        wide = setTimeout(() => {
          if (!active() || this.#authError(url) || this.#dials.readHeld(url)) return
          void this.#background(async () => this.#startRelay(sub, url)).catch(() => {})
        }, Math.max(0, wideAt + WIDE_REFRESH_MS - requestedAt))
        ;(wide as unknown as { unref?: () => void }).unref?.()
      }
      const ended = () => {
        clearTimeout(stall)
        const wasBeforeEose = beforeEose
        beforeEose = false
        // History finishes on EOSE, the dependency's timeout, or a close.
        // Only an answer inside that wait, with no close heard after it, is
        // the relay's: the `REQ` went out after `requestedAt`.
        // The relay's own EOSE, however slowly it came: everything it held
        // when the request went out has been sent. True even if it closes the
        // request next. Only nostr-tools' own timeout arrives this late.
        const withinHistoryWait = Date.now() - requestedAt < HISTORY_EOSE_WAIT_MS
        if (wasBeforeEose && withinHistoryWait) {
          const capped = filterCaps.some((cap, i) => cap !== undefined && filterCounts[i]! >= cap)
          // Capture the history cursor synchronously. A subsequent CLOSED
          // ends live delivery but cannot undo an uncapped EOSE. Never
          // narrow the next read past a gap behind the page limit.
          if (!capped && closedBy === undefined && active() && !this.#authError(url)) {
            sub.caughtUp.set(url, Math.floor(requestedAt / 1000))
            if (!narrowed) sub.wideAt.set(url, requestedAt)
          }
          queueMicrotask(() => {
            if (closedBy !== undefined || !active() || this.#authError(url)) return
            if (Date.now() - requestedAt < SUBSCRIBE_EOSE_DEADLINE_MS) {
              binding.readEvidence = 'confirmed'
              this.#heard(url)
              sub.closes.delete(url); sub.resendAt.delete(url)
            }
            const retryTimer = sub.retryDeadlines.get(url)
            if (retryTimer) { clearTimeout(retryTimer); sub.retryDeadlines.delete(url) }
            sub.genuineEosed.add(url)
            binding.settledPhase = capped ? 'capped' : 'complete'
            this.#emitRelay(sub, {
              url,
              phase: binding.settledPhase,
              eventsSeen: binding.eventsSeen,
              ...(capped ? { reason: 'reached page limit' } : {}),
            })
          })
        }
        if (!active() || this.#authError(url)) return
        sub.eosed.add(url)
        if (!sub.eoseSent && this.#relays.filter(relay => relay.read).every(relay => sub.eosed.has(relay.url))) {
          sub.eoseSent = true
          clearTimeout(sub.deadline)
          sub.onEose?.()
        }
      }
      handle = relay.subscribe(filters, {
        // Dependency relay serials restart on fresh sockets. A fresh wire ID
        // prevents an old reader's EOSE identifier satisfying a new binding.
        id: bytesToHex(randomBytes(16)),
        abort: this.#abort.signal,
        // Long enough to hear a relay's real EOSE after a slow replay; set
        // past `HISTORY_EOSE_WAIT_MS` so nostr-tools' own fallback timeout can
        // never be mistaken for a relay's genuine EOSE.
        eoseTimeout: HISTORY_EOSE_WAIT_MS + 5_000,
        oneose: ended,
        // An id this subscription already delivered, from this relay or
        // another, is dropped before nostr-tools parses and verifies it: a
        // relay replaying history sends hundreds. It still shows the relay
        // is answering, so a replay of known events is not taken for silence.
        alreadyHaveEvent: id => {
          if (!sub.seen.has(id)) return false
          clearTimeout(stall)
          countEventForCaps(sub.seenEvents.get(id))
          if (generation === this.#generation) this.#heard(url)
          if (generation === this.#generation && this.#dials.failing(url)) this.#answered(url)
          return true
        },
        onevent: event => {
          clearTimeout(stall)
          countEventForCaps(event)
          if (generation === this.#generation) this.#heard(url)
          if (generation === this.#generation && this.#dials.failing(url)) this.#answered(url)
          if (!active() || sub.seen.has(event.id)) return
          sub.seen.add(event.id)
          sub.seenEvents.set(event.id, event)
          // Every presence heartbeat is a new id, so a long-lived room would
          // otherwise grow this for as long as it stays open.
          if (sub.seen.size > MAX_SEEN_PER_SUBSCRIPTION) {
            const oldest = sub.seen.values().next().value!
            sub.seen.delete(oldest)
            sub.seenEvents.delete(oldest)
          }
          sub.onEvent(event, url)
        },
        onclose: reason => {
          if (binding.closed) return
          binding.closed = true
          clearTimeout(stall); clearTimeout(wide)
          closedBy = reason
          ended()
          if (!active()) return
          const evidence = closedReadEvidence(closedBy)
          if (evidence) binding.readEvidence = evidence
          const retryTimer = sub.retryDeadlines.get(url)
          if (retryTimer) { clearTimeout(retryTimer); sub.retryDeadlines.delete(url) }
          // The cursor still covers past history, but a severed live
          // subscription no longer proves that the current window is whole.
          if (closedBy !== 'relay connection closed by us' && binding.settledPhase === 'complete') {
            sub.genuineEosed.delete(url)
            binding.settledPhase = undefined
          }
          // The socket still up means the relay sent `CLOSED` itself; a dropped
          // socket is marked disconnected before its subscriptions close.
          // A deliberate local close fires before that flag changes.
          if (closedBy !== 'relay connection closed by us' && this.#pool.listConnectionStatus().get(url) === true) {
            this.#relayClosed(sub, url, closedBy)
            if (binding.settledPhase === undefined) {
              const prefix = relayReason(closedBy)
              const safeReason = prefix === 'auth-required' ? 'authentication required'
                : prefix === 'rate-limited' ? 'rate limited'
                : prefix && ['blocked', 'banned', 'restricted', 'pow'].includes(prefix) ? 'refused'
                : 'closed by relay'
              binding.settledPhase = 'refused'
              this.#emitRelay(sub, {
                url,
                phase: 'refused',
                eventsSeen: binding.eventsSeen,
                reason: safeReason,
                permanent: refusalStops(closedBy, !!this.#authentication.get(url)),
              })
            }
          } else if (closedBy !== 'relay connection closed by us' && binding.settledPhase === undefined) {
            binding.settledPhase = 'disconnected'
            this.#emitRelay(sub, {
              url,
              phase: 'disconnected',
              eventsSeen: binding.eventsSeen,
              reason: 'disconnected',
            })
          }
        },
      })
      if (!active()) handle.close()
    }).catch(() => {
      if (!active()) return
      binding.closed = true
      const retryTimer = sub.retryDeadlines.get(url)
      if (retryTimer) { clearTimeout(retryTimer); sub.retryDeadlines.delete(url) }
      if (binding.settledPhase === undefined) {
        binding.settledPhase = 'disconnected'
        this.#emitRelay(sub, {
          url,
          phase: 'disconnected',
          eventsSeen: 0,
          reason: this.#authError(url) ? 'authentication failed' : 'connection failed',
        })
      }
      this.#pool.onRelayConnectionFailure?.(url)
    })
  }

  /** The relay itself closed one subscription. What it said decides what
   *  happens next: `rate-limited:` holds every pool's reads (and writes) to
   *  that relay; a refusal for good stops this subscription there; anything
   *  else is resent after a backoff that grows with each close in a row. */
  #relayClosed(sub: Subscription, url: string, reason: string): void {
    this.#heard(url)
    if (relayReason(reason) === 'rate-limited') {
      this.#dials.readRateLimited(url)
      this.#dials.throttled(url)
      return
    }
    if (refusalStops(reason, !!this.#authentication.get(url))) { sub.stuck.add(url); return }
    const closes = (sub.closes.get(url) ?? 0) + 1
    sub.closes.set(url, closes)
    sub.resendAt.set(url, Date.now() + resendDelay(closes, this.#random))
  }

  /** Pending chat normally waits for an open route. On a single node that
   * can mean two 15s background cycles if the first redial fails. Give all
   * waiting messages together two early attempts per outage. Only a write
   * acknowledgement replenishes them, never another poll or a socket open. */
  recoverForSend(): void {
    if (this.#closed || this.#paused || this.publishing || this.#sendRecoveries >= 2 || this.#relays.length !== 1) return
    const { url, read, write } = this.#relays[0]!
    if (!read || !write || this.#authentication.get(url)?.node?.mode !== 'room' || this.#authError(url) ||
        this.#reconnects.has(url) || this.#dials.readHeld(url) || this.#dials.writeHeld(url) || !this.#dialable(url) ||
        this.#health.get(url)?.state === 'connecting' || this.#pool.listConnectionStatus().get(url)) return
    // Reuse the existing reader path. Never close a socket or interrupt a
    // handshake, and never clear a reader's refusal to get a write through.
    const readers = [...this.#subscriptions].filter(sub => sub.bindings.get(url)?.closed &&
      !sub.stuck.has(url) && Date.now() >= (sub.resendAt.get(url) ?? 0))
    if (!readers.length) return
    this.#sendRecoveries++
    for (const sub of readers) this.#startRelay(sub, url)
  }

  #recoverSubscriptions(): void {
    if (this.#closed || this.#paused || this.#subscriptions.size === 0) return
    const connected = this.#pool.listConnectionStatus()
    const now = Date.now()
    for (const relay of this.#relays) {
      if (!relay.read || this.#authError(relay.url) || this.#dials.readHeld(relay.url) || this.#reconnects.has(relay.url)) continue
      if (connected.get(relay.url)) {
        // A publish can reconnect before this timer, but cannot restore the
        // subscriptions closed with the old socket. Rebind only dead readers;
        // keep healthy readers and in-flight publishes on this socket intact.
        // One the relay refused for good stays closed; one it closed for
        // another reason waits out its own backoff.
        const closed = [...this.#subscriptions].filter(sub => sub.bindings.get(relay.url)?.closed &&
          !sub.stuck.has(relay.url) && now >= (sub.resendAt.get(relay.url) ?? 0))
        if (closed.length) this.#attempted.set(relay.url, now)
        for (const sub of closed) this.#startRelay(sub, relay.url)
        continue
      }
      // The dial cooldown protects a disconnected or authenticating socket.
      // A publish may already have reopened it: closed readers on that live
      // socket must not wait another fifteen seconds to hear call answers.
      if (now - (this.#attempted.get(relay.url) ?? 0) <
          (this.#authentication.get(relay.url) && this.#health.get(relay.url)?.state === 'connecting' ? this.#authTimeout + 8_000 : 15_000)) continue
      // Keep healthy relays and their consumers running. Replaying the
      // original filters catches missed events; each consumer retains its
      // deduplication set across reconnections, including same-second events.
      // The redial waits a random moment, so pools that found the relay gone
      // together (after sleep, or a network change) do not dial it together.
      // An idle socket can close while every reader is waiting out a relay
      // refusal. Opening another socket does not shorten those backoffs.
      const readers = [...this.#subscriptions].filter(sub => sub.bindings.has(relay.url) && !sub.stuck.has(relay.url))
      if (readers.length && readers.every(sub => now < (sub.resendAt.get(relay.url) ?? 0))) continue
      this.#pool.close([relay.url])
      this.#reconnectSoon(relay.url, true)
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    clearInterval(this.#recovery)
    this.#generation++
    this.#cancelPendingDials()
    this.#abort.abort()
    this.#retryAbort.abort()
    this.#stopBackground()
    for (const sub of this.#subscriptions) this.#stop(sub)
    this.#subscriptions.clear()
    this.#pool.destroy()
  }

  #stopBackground(): void {
    for (const timer of this.#readBackTimers) clearTimeout(timer)
    this.#readBackTimers.clear()
    for (const timer of this.#reconnects.values()) clearTimeout(timer)
    this.#reconnects.clear()
    for (const stop of [...this.#backgroundStops]) stop()
    this.#backgroundStops.clear()
    this.#probes.clear()
  }

  /** Latch before cancelling long resources. Existing connected publications
   * keep their finite ACK waits; no retry, background read or new dial starts.
   * An owned native socket additionally fences every post-latch frame. */
  suspend(): void {
    if (this.#closed || this.#paused) return
    this.#paused = true
    this.#cancelPendingDials()
    clearInterval(this.#recovery); this.#recovery = undefined
    this.#retryAbort.abort()
    for (const sub of this.#subscriptions) this.#stop(sub)
    this.#stopBackground()
    const pending = [...this.#pool.listConnectionStatus()].filter(([, connected]) => !connected).map(([url]) => url)
    this.#pool.close(pending)
  }

  /** Resource recreation, not execution permission. Native callers invoke
   * this only inside a fresh authorised read after their graph has drained. */
  resume(): void {
    if (this.#closed || !this.#paused || this.#publishing || this.#backgroundJobs.size) throw new Error('pool has not drained for resume')
    this.#generation++; this.#abort.abort(); this.#pool.destroy()
    this.#abort = new AbortController(); this.#retryAbort = new AbortController()
    this.#authFailures.clear(); this.#attempted.clear(); this.#readBack.clear(); this.#kept.clear(); this.#askedBack.clear(); this.#heardAt.clear()
    this.#writeProgress.clear()
    this.#paused = false; this.#pool = this.#createPool()
    for (const sub of this.#subscriptions) this.#start(sub, true)
    this.#startRecovery()
  }

  get suspended(): boolean { return this.#paused }
  async joinBackground(): Promise<void> {
    while (this.#backgroundJobs.size) await Promise.allSettled([...this.#backgroundJobs])
  }
}

/** Route-facing clients do not acquire private native suspension controls
 * merely because an implementation gains another lifecycle method. */
export type RelayPoolClient = Omit<NostrRelayPool, 'suspend' | 'resume' | 'suspended' | 'joinBackground' | 'recoverForSend'> & { recoverForSend?(): void }

/** nostr-tools gives up on a socket that has not opened by its connection
 *  timeout without closing it: it only stops listening, and forgets the
 *  relay. Against a host that drops packets, each dial then leaves a socket
 *  trying to connect until the operating system gives up, and they pile up:
 *  136 to one host on 5 October 2026. Close it. `ensureRelay` puts the
 *  relay in the pool's map before it first waits, so it can be read there
 *  straight after the call. */
async function closingAbandoned<T>(relay: unknown, connecting: Promise<T>, opened: () => void): Promise<T> {
  const socket = (relay as { ws?: {
    readyState: number
    close(): void
    on?(event: string, listener: () => void): unknown
    once?(event: string, listener: () => void): unknown
    removeListener?(event: string, listener: () => void): unknown
  } } | undefined)?.ws
  let detach = () => {}
  // Own the Node error observer before awaiting the dial: nostr-tools may
  // close a timed-out handshake and detach its observer before rejecting.
  // ws emits that closure's error on nextTick, ahead of our catch handler.
  if (socket?.readyState === 0 && socket.on && socket.once && socket.removeListener) {
    const closingError = () => {}
    detach = () => {
      socket.removeListener!('error', closingError)
      socket.removeListener!('close', detach)
    }
    socket.on('error', closingError)
    socket.once('close', detach)
  }
  try {
    const connected = await connecting
    detach()
    // nostr-tools reports an open socket to `onRelayConnectionSuccess` from
    // its subscriptions only, never from a publish or a direct dial. The
    // shared gate has to hear of every one, or a dial a publish made keeps
    // every other pool off the relay until its lease runs out.
    opened()
    return connected
  } catch (error) {
    if (socket?.readyState === 0) {
      try { socket.close() }
      catch { try { detach() } catch { /* preserve the original connection failure */ } }
    }
    // Keep our observer until close if the dependency already began closing.
    // Existing observers are never removed; successful sockets retain none.
    if (socket?.readyState !== 2) detach()
    throw error
  }
}

function errorText(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  return String(reason)
}

/** Backoff before retrying a relay whose publish timed out: quick first,
 *  then a steady 3s. Cycled (the last value repeats) rather than exhausted
 *  after two goes: a fixed retry COUNT means the last attempt lands wherever
 *  the arithmetic happens to put it, and a socket that comes back mid-window
 *  - a phone that was backgrounded for exactly the wrong number of seconds -
 *  can lose the race against it by a few hundred milliseconds and be judged
 *  unreachable anyway. `PUBLISH_RETRY_BUDGET_MS` below is the real limit. */
const RETRY_DELAYS_MS = [1_000, 3_000]

/** How long a fresh subscription waits for its own `EOSE` before treating
 *  the silence as a dropped `REQ` and reopening. Shorter than nostr-tools'
 *  own 8s `maxWait` (see `#startRelay`), which never resends anything - it
 *  only fabricates an `EOSE` once it gives up, leaving a relay that ignored
 *  the request genuinely unsubscribed. Longer than a relay's ordinary
 *  response time, so an unusually slow but working `REQ` is not mistaken
 *  for a dropped one. */
const SUBSCRIBE_STALL_MS = 5_000

/** How far before a relay's last full answer a rebind there asks from: the
 *  room's senders' clocks may run behind this device's, and a publish can
 *  take a while to land. Twice the chat log's future-skew allowance, and
 *  then some; what it costs is a quarter of an hour of events, once. */
export const RESUME_OVERLAP_SECONDS = 15 * 60

/** How long a rebound subscription may go on asking a relay only for what is
 *  new before the original filters are sent there again. A narrowed `since`
 *  narrows a relay's live stream too, so an event signed earlier than that
 *  and published only now (a message an outbox kept through a reload) would
 *  otherwise not be heard from that relay until the room was reopened. */
export const WIDE_REFRESH_MS = 15 * 60_000

/** How long a relay may take to finish replaying history and still have its
 *  EOSE count as a full answer, for `caughtUp`. A month of a busy room over a
 *  phone's link can take well past `SUBSCRIBE_EOSE_DEADLINE_MS`; a relay that
 *  never says EOSE is never taken as caught up, and is asked in full. */
const HISTORY_EOSE_WAIT_MS = 60_000

/** `filters` asked from `from` (unix seconds) on, where that is later than
 *  what they ask already. Only a filter that names a `since` is narrowed: one
 *  without (rekeys, signals) never asked for a window, and keeps asking for
 *  what it did. */
export function resumeFilters(filters: readonly Filter[], from: number): Filter[] {
  return filters.map(filter => filter.since === undefined || from <= filter.since ? { ...filter } : { ...filter, since: from })
}

/** A liveness probe is only sent on a socket that has been quiet this long. */
export const PROBE_QUIET_MS = 30_000

/** The longest random wait before a pool redials a relay it found dead. */
export const RECONNECT_JITTER_MS = 5_000

/** Resending a subscription a relay closed for no stated reason that means
 *  stop: 15 s after the first close, doubling with each close in a row to at
 *  most 5 minutes, each within 20% either way so pools drift apart. */
export const RESEND_MS = 15_000
export const RESEND_MAX_MS = 5 * 60_000
export function resendDelay(closes: number, random: () => number = Math.random): number {
  return Math.round(doublingBackoff(closes, RESEND_MS, RESEND_MAX_MS) * (0.8 + 0.4 * random()))
}

/** How long a subscription's first `EOSE` may take, across all its relays,
 *  before its reader is told history has loaded: nostr-tools' own `maxWait`
 *  for a relay that never answers at all. */
/** How nostr-tools rejects a publish it would not dial for, whether for a
 *  withdrawn authentication or the dial backoff above. */
const DIAL_SKIPPED = 'connection skipped by allowConnectingToRelay'

/** Delivered-event ids a subscription remembers so a second relay's copy is
 *  not handed on twice. Far above any one replay (chat asks for 500). */
const MAX_SEEN_PER_SUBSCRIPTION = 8_192

/** How long after a relay accepts a stored kind it is asked for it back,
 *  and how long it has to answer before the check proves nothing. */
const READ_BACK_DELAY_MS = 3_000
const READ_BACK_TIMEOUT_MS = 8_000
/** Acknowledged events the pool remembers the relays of. */
const MAX_ACKNOWLEDGED = 1_000

/** Regular kinds (NIP-01), which a relay that keeps anything keeps. */
function isStoredKind(kind: number): boolean {
  return kind === 1 || kind === 2 || (kind >= 4 && kind < 45) || (kind >= 1_000 && kind < 10_000)
}

/** How long the resend-on-stall watchdog keeps resending a `REQ` that never
 *  gets an `EOSE`, before it stops and leaves recovery to `#recoverSubscriptions`,
 *  a publish attempt's own retry, or the next scheduled `probe()` - the same
 *  ceiling philosophy as `PUBLISH_RETRY_BUDGET_MS` below, so a relay that is
 *  really gone is not resent to for ever. */
const SUBSCRIBE_STALL_BUDGET_MS = 20_000

/** How long `#publishToRelay` keeps reopening and retrying a relay that only
 *  ever times out, before it stops being a retry and starts being a real
 *  failure. Matches the join flow's own ~20s auto-retry window in
 *  app/src/main.ts, so one honest attempt covers the whole thing without
 *  needing that outer retry to paper over a per-relay budget that was too
 *  short. */
const PUBLISH_RETRY_BUDGET_MS = 20_000

/** Whether a publish failed without ever being answered - a timeout (no
 *  `OK` before `publishTimeout`), or the connection it was waiting on being
 *  closed out from under it (our own retry reopening that same url for
 *  another reason, `setRelays`, or the far end simply going away). Neither
 *  is the relay saying no; both are exactly what a suspect connection looks
 *  like, so both are retried the same way. An explicit `OK false` rejects
 *  with the relay's own reason instead, and is never mistaken for either. */
function isTimeoutError(error: unknown): boolean {
  // AbstractSimplePool rejects a failed handshake with this string. An OK
  // false from a relay is an Error, even if its reason uses the same words.
  // A send onto a socket that had already closed is the same lost
  // connection, caught a moment earlier: nostr-tools names it rather than
  // timing it out, and it used to read as the relay saying no.
  return error === 'connection failure: connection timed out'
    || error === 'connection failure: connection failed'
    || error instanceof Error && (error.message === 'publish timed out' || error.message.startsWith('relay connection closed') || error.name === 'SendingOnClosedConnection')
}

/** Whether a publish attempt that ended in `error` cannot have left the event
 *  on the relay: the socket never opened, no dial or write was made, or the
 *  relay turned the event away. Everything else is doubt, including any close
 *  or socket error once the connection was open, since the event may have
 *  been read before it. */
function leftNothing(error: unknown): boolean {
  // nostr-tools rejects with a string when it never had a socket to write to.
  if (typeof error === 'string') return error === DIAL_SKIPPED || error.startsWith('connection failure:')
  return error instanceof Error && (error.message === WRITE_HELD || refusesOutright(error.message))
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}
