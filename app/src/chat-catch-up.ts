/**
 * Independent per-relay catch-up and honest conversation sync status.
 *
 * Keeps saved messages and working relays usable immediately while unfinished
 * relays retry independently on a bounded schedule. Only genuine EOSE for an
 * uncapped, loss-free window on every required read relay marks the current
 * route and window Up to date. Unrelated live messages or draft edits never
 * clear a Catching up or Partially synchronised warning.
 */
import type { SubscriptionRelayPhase, SubscriptionRelayUpdate } from '../../src/relay-pool.js'

export type CatchUpState = 'offline' | 'catching-up' | 'partially-synchronised' | 'up-to-date'

export interface RelayCheckEntry {
  url: string
  phase: SubscriptionRelayPhase
  reason?: string
  permanent?: boolean
  autoRetries: number
  eventsSeen: number
  checkedAt?: number
}

export interface ConversationCatchUpView {
  state: CatchUpState
  label: 'Offline' | 'Catching up' | 'Partially synchronised' | 'Up to date'
  detail: string
  /** Host names and safe failure reasons shown only when details are opened. */
  relayDetail?: string
  /** True only when all required checks finished (or the conversation has no relays). */
  canShowEmptyChat: boolean
  /** True when the user can retry unfinished relays without disturbing working ones. */
  canRetry: boolean
  unfinishedRelays: string[]
  lastConfirmedAt?: number
  relays: RelayCheckEntry[]
}

export const AUTO_RETRY_DELAYS_MS = [3_000, 8_000, 20_000] as const

export function relayHostLabel(url: string): string {
  try {
    return new URL(url).host || 'Unknown relay'
  } catch {
    return 'Unknown relay'
  }
}

function formatCheckedTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

export interface CatchUpComputeInput {
  relays: readonly RelayCheckEntry[]
  online: boolean
  archiveReady: boolean
  lastConfirmedAt?: number
  /** Non-relay transports (such as nearby Bluetooth) have no relay catch-up window. */
  relayBacked: boolean
  nodeBacked?: boolean
}

export function computeCatchUpView(input: CatchUpComputeInput): ConversationCatchUpView {
  const { relays, online, archiveReady, lastConfirmedAt, relayBacked } = input
  if (!relayBacked || relays.length === 0) {
    return {
      state: 'up-to-date',
      label: 'Up to date',
      detail: '',
      canShowEmptyChat: true,
      canRetry: false,
      unfinishedRelays: [],
      ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
      relays: [],
    }
  }

  const complete = relays.filter(r => r.phase === 'complete')
  const checking = relays.filter(r => r.phase === 'checking')
  const unfinished = relays.filter(r => r.phase !== 'complete')
  const unfinishedRelays = unfinished.map(r => r.url)
  const failedNonChecking = unfinished.filter(r => r.phase !== 'checking')
  const node = input.nodeBacked
  const missing = !node && online && failedNonChecking.length > 0 ? {
    relayDetail: unfinished.map(r => `${relayHostLabel(r.url)} (${r.reason ?? (r.phase === 'checking' ? 'retrying' : r.phase)})`).join(', '),
  } : {}

  if (!online || relays.every(r => r.phase === 'disconnected')) {
    const last = lastConfirmedAt ? ` Last confirmed check at ${formatCheckedTime(lastConfirmedAt)}.` : ''
    const why = !online ? 'Waiting for a network connection.' : node
      ? 'Lost contact with this room’s node.' : 'No relay is connected.'
    return {
      state: 'offline',
      label: 'Offline',
      detail: `${why} Showing saved messages.${last}`,
      ...missing,
      canShowEmptyChat: false,
      canRetry: online,
      unfinishedRelays,
      ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
      relays: relays.map(r => ({ ...r })),
    }
  }

  if (complete.length === relays.length && archiveReady) {
    return {
      state: 'up-to-date',
      label: 'Up to date',
      detail: node ? 'Checked this room’s node for recent messages.' : 'All configured relays checked for this window. Older history can still have gaps.',
      canShowEmptyChat: true,
      canRetry: false,
      unfinishedRelays: [],
      ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
      relays: relays.map(r => ({ ...r })),
    }
  }

  if (failedNonChecking.length === 0) {
    const detail = !checking.length ? 'Loading saved messages.' : node ? 'Checking this room’s node for missed messages.' : complete.length > 0
      ? `Checked ${complete.length} of ${relays.length} relays. Checking remaining relays for missed messages.`
      : 'Checking relays for missed messages.'
    return {
      state: 'catching-up',
      label: 'Catching up',
      detail,
      canShowEmptyChat: false,
      canRetry: false,
      unfinishedRelays,
      ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
      relays: relays.map(r => ({ ...r })),
    }
  }

  const prefix = node ? 'The check on this room’s node is incomplete.'
    : complete.length > 0 ? `${complete.length} of ${relays.length} relays checked.` : 'No relay finished checking.'
  return {
    state: 'partially-synchronised',
    label: 'Partially synchronised',
    detail: `${prefix} Some messages may be missing.`,
    ...missing,
    canShowEmptyChat: false,
    canRetry: unfinishedRelays.length > 0,
    unfinishedRelays,
    ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
    relays: relays.map(r => ({ ...r })),
  }
}

export interface ChatCatchUpControllerOptions {
  relays: readonly string[]
  relayBacked?: boolean
  nodeBacked?: boolean
  online?: boolean
  archiveReady?: boolean
  lastConfirmedAt?: number
  retryDelaysMs?: readonly number[]
  now?: () => number
  onRetry: (urls: readonly string[], options?: { force?: boolean }) => void
  onChange: (view: ConversationCatchUpView) => void
  onConfirmed?: (confirmedAt: number) => void
}

/**
 * Owns per-relay catch-up state and bounded automatic retries for one
 * conversation route/epoch. Dispose or reset cancels every scheduled retry so
 * route, epoch or account changes never fire stale retries.
 */
export class ChatCatchUpController {
  readonly #relays = new Map<string, RelayCheckEntry>()
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #retryDelays: readonly number[]
  readonly #now: () => number
  readonly #onRetry: (urls: readonly string[], options?: { force?: boolean }) => void
  readonly #onChange: (view: ConversationCatchUpView) => void
  readonly #onConfirmed?: (confirmedAt: number) => void
  #relayBacked: boolean
  readonly #nodeBacked: boolean
  #online: boolean
  #archiveReady: boolean
  #lastConfirmedAt?: number
  #disposed = false
  #generation = 0

  constructor(options: ChatCatchUpControllerOptions) {
    this.#relayBacked = options.relayBacked ?? options.relays.length > 0
    this.#nodeBacked = options.nodeBacked ?? false
    this.#online = options.online ?? true
    this.#archiveReady = options.archiveReady ?? true
    this.#lastConfirmedAt = options.lastConfirmedAt
    this.#retryDelays = options.retryDelaysMs ?? AUTO_RETRY_DELAYS_MS
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000))
    this.#onRetry = options.onRetry
    this.#onChange = options.onChange
    this.#onConfirmed = options.onConfirmed
    for (const url of options.relays) {
      this.#relays.set(url, { url, phase: 'checking', autoRetries: 0, eventsSeen: 0 })
    }
  }

  view(): ConversationCatchUpView {
    return computeCatchUpView({
      relays: [...this.#relays.values()],
      online: this.#online,
      archiveReady: this.#archiveReady,
      lastConfirmedAt: this.#lastConfirmedAt,
      relayBacked: this.#relayBacked,
      nodeBacked: this.#nodeBacked,
    })
  }

  /** Reset for a new route, relay set or epoch, cancelling all pending retries. */
  reset(relays: readonly string[], options?: { relayBacked?: boolean; lastConfirmedAt?: number }): void {
    if (this.#disposed) return
    this.#generation++
    this.#clearTimers()
    this.#relays.clear()
    if (options?.relayBacked !== undefined) this.#relayBacked = options.relayBacked
    else this.#relayBacked = relays.length > 0
    if (options?.lastConfirmedAt !== undefined) this.#lastConfirmedAt = options.lastConfirmedAt
    for (const url of relays) {
      this.#relays.set(url, { url, phase: 'checking', autoRetries: 0, eventsSeen: 0 })
    }
    this.#emit()
  }

  setArchiveReady(ready: boolean): void {
    if (this.#disposed || this.#archiveReady === ready) return
    this.#archiveReady = ready
    this.#checkConfirmed()
    this.#emit()
  }

  setOnline(online: boolean): void {
    if (this.#disposed || this.#online === online) return
    this.#online = online
    if (!online) {
      this.#clearTimers()
      for (const entry of this.#relays.values()) {
        if (!entry.permanent && entry.phase !== 'capped') entry.phase = 'disconnected'
      }
    } else {
      const unfinished = this.view().unfinishedRelays.filter(url => {
        const entry = this.#relays.get(url)
        return entry && !entry.permanent && entry.phase !== 'capped'
      })
      if (unfinished.length > 0) {
        for (const url of unfinished) {
          const entry = this.#relays.get(url)
          if (entry) { entry.phase = 'checking'; entry.reason = undefined; entry.autoRetries = 0 }
        }
        this.#onRetry(unfinished, { force: false })
      }
    }
    this.#emit()
  }

  /** Apply one per-relay status update from the monitored relay subscription. */
  onRelayUpdate(update: SubscriptionRelayUpdate): void {
    if (this.#disposed) return
    const existing = this.#relays.get(update.url) ?? {
      url: update.url,
      phase: 'checking' as SubscriptionRelayPhase,
      autoRetries: 0,
      eventsSeen: 0,
    }
    if (!this.#relays.has(update.url)) {
      this.#relays.set(update.url, existing)
      this.#relayBacked = true
    }

    if (update.phase === 'complete') {
      if (!this.#online) return
      this.#clearTimer(update.url)
      existing.phase = 'complete'
      existing.autoRetries = 0
      existing.reason = undefined
      existing.permanent = false
      existing.eventsSeen = update.eventsSeen
      existing.checkedAt = this.#now()
      this.#checkConfirmed()
      this.#emit()
      return
    }

    if (update.phase === 'checking') {
      this.#clearTimer(update.url)
      existing.permanent = false
      existing.phase = 'checking'
      existing.reason = undefined
      this.#emit()
      return
    }

    existing.phase = update.phase
    existing.reason = update.reason
    existing.permanent = update.permanent === true
    existing.eventsSeen = update.eventsSeen
    if (update.phase === 'capped' || existing.permanent) {
      this.#clearTimer(update.url)
    } else {
      this.#scheduleAutoRetry(update.url, existing)
    }
    this.#emit()
  }

  /** Explicit user retry for unfinished relays only; leaves complete relays untouched. */
  retryUnfinished(): string[] {
    if (this.#disposed) return []
    const unfinished = [...this.#relays.values()].filter(r => r.phase !== 'complete').map(r => r.url)
    if (unfinished.length === 0) return []
    for (const url of unfinished) {
      this.#clearTimer(url)
      const entry = this.#relays.get(url)
      if (!entry) continue
      entry.phase = 'checking'
      entry.reason = undefined
      entry.permanent = false
      entry.autoRetries = 0
    }
    this.#emit()
    this.#onRetry(unfinished, { force: true })
    return unfinished
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#generation++
    this.#clearTimers()
  }

  #scheduleAutoRetry(url: string, entry: RelayCheckEntry): void {
    if (!this.#online || this.#disposed || this.#timers.has(url)) return
    if (entry.autoRetries >= this.#retryDelays.length) return
    const delayMs = this.#retryDelays[entry.autoRetries]!
    const generation = this.#generation
    const timer = setTimeout(() => {
      this.#timers.delete(url)
      if (this.#disposed || generation !== this.#generation || !this.#online) return
      const current = this.#relays.get(url)
      if (!current || current.phase === 'complete' || current.phase === 'capped' || current.permanent) return
      current.autoRetries++
      current.phase = 'checking'
      current.reason = undefined
      this.#emit()
      this.#onRetry([url], { force: false })
    }, delayMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.#timers.set(url, timer)
  }

  #checkConfirmed(): void {
    if (!this.#online || !this.#relayBacked || this.#relays.size === 0 || !this.#archiveReady) return
    if ([...this.#relays.values()].every(r => r.phase === 'complete')) {
      const confirmedAt = this.#now()
      this.#lastConfirmedAt = confirmedAt
      this.#onConfirmed?.(confirmedAt)
    }
  }

  #clearTimer(url: string): void {
    const timer = this.#timers.get(url)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.#timers.delete(url)
    }
  }

  #clearTimers(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer)
    this.#timers.clear()
  }

  #emit(): void {
    if (this.#disposed) return
    this.#onChange(this.view())
  }
}
