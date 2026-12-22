/**
 * Local-only 4-stage send latency tracer (enqueue -> publish -> ack -> display).
 *
 * Traces slow or 30-second sender-pending symptoms without storing message text,
 * display names or full room identifiers. Stages that have not been observed
 * remain undefined rather than zero.
 */

export type SendTraceOutcome = 'pending' | 'acked' | 'displayed' | 'refused' | 'unknown' | 'moved' | 'cancelled'

export type SendBottleneck = 'enqueue-to-publish' | 'publish-to-ack' | 'ack-to-display' | 'still-pending' | 'unknown'

export interface SendTraceEntry {
  readonly id: string
  readonly idPrefix: string
  readonly roomPrefix: string
  readonly hasFiles: boolean
  readonly enqueuedAt: number
  readonly publishStartedAt?: number
  readonly ackedAt?: number
  readonly displayedAt?: number
  readonly settledAt?: number
  readonly attempts: number
  readonly outcome: SendTraceOutcome
  readonly enqueueToPublishMs?: number
  readonly publishToAckMs?: number
  readonly ackToDisplayMs?: number
  readonly totalMs?: number
  readonly bottleneck?: SendBottleneck
}

export interface StagePercentiles {
  readonly count: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly maxMs: number
}

export interface SendTraceSummary {
  readonly recorded: number
  readonly displayed: number
  readonly pending: number
  readonly failed: number
  readonly slowOver5s: number
  readonly slowOver25s: number
  readonly enqueueToPublish?: StagePercentiles
  readonly publishToAck?: StagePercentiles
  readonly ackToDisplay?: StagePercentiles
  readonly total?: StagePercentiles
  readonly recentSlow: readonly {
    readonly id: string
    readonly hasFiles: boolean
    readonly outcome: SendTraceOutcome
    readonly attempts: number
    readonly enqueueToPublishMs?: number
    readonly publishToAckMs?: number
    readonly ackToDisplayMs?: number
    readonly totalMs?: number
    readonly bottleneck: SendBottleneck
  }[]
}

export const MAX_SEND_TRACES = 60
const SLOW_5S_MS = 5_000
const SLOW_25S_MS = 25_000

function delta(start?: number, end?: number): number | undefined {
  if (start === undefined || end === undefined || !Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, Math.round(end - start))
}

function percentiles(values: readonly number[]): StagePercentiles | undefined {
  if (!values.length) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]!
  return {
    count: sorted.length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: sorted[sorted.length - 1]!,
  }
}

export function classifySendBottleneck(entry: {
  outcome: SendTraceOutcome
  enqueueToPublishMs?: number
  publishToAckMs?: number
  ackToDisplayMs?: number
}): SendBottleneck {
  const candidates: Array<[SendBottleneck, number]> = []
  if (entry.enqueueToPublishMs !== undefined) candidates.push(['enqueue-to-publish', entry.enqueueToPublishMs])
  if (entry.publishToAckMs !== undefined) candidates.push(['publish-to-ack', entry.publishToAckMs])
  if (entry.ackToDisplayMs !== undefined) candidates.push(['ack-to-display', entry.ackToDisplayMs])
  if (!candidates.length) return entry.outcome === 'pending' ? 'still-pending' : 'unknown'
  candidates.sort((a, b) => b[1] - a[1])
  if (entry.outcome === 'pending' && candidates[0]![1] < SLOW_5S_MS) return 'still-pending'
  return candidates[0]![0]
}

interface MutableTrace {
  id: string
  roomId: string
  hasFiles: boolean
  enqueuedAt: number
  publishStartedAt?: number
  ackedAt?: number
  displayedAt?: number
  settledAt?: number
  attempts: number
  outcome: SendTraceOutcome
}

export class SendTracer {
  readonly #entries = new Map<string, MutableTrace>()
  readonly #now: () => number
  readonly #limit: number

  constructor(opts: { now?: () => number; limit?: number } = {}) {
    this.#now = opts.now ?? (() => Date.now())
    this.#limit = opts.limit ?? MAX_SEND_TRACES
  }

  enqueue(id: string, roomId: string, opts: { hasFiles?: boolean; at?: number } = {}): void {
    if (!id) return
    const at = opts.at ?? this.#now()
    if (!this.#entries.has(id)) {
      this.#entries.set(id, {
        id,
        roomId,
        hasFiles: opts.hasFiles === true,
        enqueuedAt: at,
        attempts: 0,
        outcome: 'pending',
      })
      while (this.#entries.size > this.#limit) {
        const oldest = this.#entries.keys().next().value
        if (oldest === undefined) break
        this.#entries.delete(oldest)
      }
    }
  }

  publishStart(id: string, at = this.#now()): void {
    const entry = this.#entries.get(id)
    if (!entry) return
    entry.attempts++
    entry.publishStartedAt ??= at
  }

  ack(id: string, at = this.#now()): void {
    const entry = this.#entries.get(id)
    if (!entry) return
    entry.ackedAt ??= at
    if (entry.outcome === 'pending' || entry.outcome === 'unknown' || entry.outcome === 'refused') {
      entry.outcome = entry.displayedAt !== undefined ? 'displayed' : 'acked'
    }
  }

  display(id: string, at = this.#now()): void {
    const entry = this.#entries.get(id)
    if (!entry) return
    entry.displayedAt ??= at
    entry.settledAt ??= at
    entry.outcome = 'displayed'
  }

  fail(id: string, outcome: 'refused' | 'unknown' | 'moved' | 'cancelled', at = this.#now()): void {
    const entry = this.#entries.get(id)
    if (!entry || entry.outcome === 'displayed') return
    entry.outcome = outcome
    entry.settledAt = at
  }

  clear(): void {
    this.#entries.clear()
  }

  entry(id: string): SendTraceEntry | undefined {
    const raw = this.#entries.get(id)
    return raw ? this.#view(raw) : undefined
  }

  entries(): SendTraceEntry[] {
    return [...this.#entries.values()].map(raw => this.#view(raw))
  }

  summary(now = this.#now()): SendTraceSummary {
    const all = this.entries()
    const enqueueToPublish: number[] = []
    const publishToAck: number[] = []
    const ackToDisplay: number[] = []
    const total: number[] = []
    let displayed = 0
    let pending = 0
    let failed = 0
    let slowOver5s = 0
    let slowOver25s = 0
    const recentSlow: SendTraceSummary['recentSlow'][number][] = []

    for (const item of all) {
      if (item.outcome === 'displayed') displayed++
      else if (item.outcome === 'pending' || item.outcome === 'acked') pending++
      else failed++
      if (item.enqueueToPublishMs !== undefined) enqueueToPublish.push(item.enqueueToPublishMs)
      if (item.publishToAckMs !== undefined) publishToAck.push(item.publishToAckMs)
      if (item.ackToDisplayMs !== undefined) ackToDisplay.push(item.ackToDisplayMs)
      if (item.totalMs !== undefined) total.push(item.totalMs)
      const observedDuration = item.totalMs ?? (item.outcome === 'pending' || item.outcome === 'acked' ? delta(item.enqueuedAt, now) : delta(item.enqueuedAt, item.settledAt))
      if (observedDuration !== undefined && observedDuration >= SLOW_5S_MS) {
        slowOver5s++
        if (observedDuration >= SLOW_25S_MS) slowOver25s++
        recentSlow.push({
          id: item.idPrefix,
          hasFiles: item.hasFiles,
          outcome: item.outcome,
          attempts: item.attempts,
          ...(item.enqueueToPublishMs !== undefined ? { enqueueToPublishMs: item.enqueueToPublishMs } : {}),
          ...(item.publishToAckMs !== undefined ? { publishToAckMs: item.publishToAckMs } : {}),
          ...(item.ackToDisplayMs !== undefined ? { ackToDisplayMs: item.ackToDisplayMs } : {}),
          ...(observedDuration !== undefined ? { totalMs: observedDuration } : {}),
          bottleneck: item.bottleneck ?? classifySendBottleneck(item),
        })
      }
    }

    return {
      recorded: all.length,
      displayed,
      pending,
      failed,
      slowOver5s,
      slowOver25s,
      ...(enqueueToPublish.length ? { enqueueToPublish: percentiles(enqueueToPublish) } : {}),
      ...(publishToAck.length ? { publishToAck: percentiles(publishToAck) } : {}),
      ...(ackToDisplay.length ? { ackToDisplay: percentiles(ackToDisplay) } : {}),
      ...(total.length ? { total: percentiles(total) } : {}),
      recentSlow: recentSlow.slice(-8),
    }
  }

  #view(raw: MutableTrace): SendTraceEntry {
    const enqueueToPublishMs = delta(raw.enqueuedAt, raw.publishStartedAt)
    const publishToAckMs = delta(raw.publishStartedAt, raw.ackedAt)
    const ackToDisplayMs = delta(raw.ackedAt, raw.displayedAt)
    const totalMs = delta(raw.enqueuedAt, raw.displayedAt)
    const bottleneck = classifySendBottleneck({
      outcome: raw.outcome,
      enqueueToPublishMs,
      publishToAckMs,
      ackToDisplayMs,
    })
    return {
      id: raw.id,
      idPrefix: raw.id.slice(0, 8),
      roomPrefix: raw.roomId.slice(0, 8),
      hasFiles: raw.hasFiles,
      enqueuedAt: raw.enqueuedAt,
      ...(raw.publishStartedAt !== undefined ? { publishStartedAt: raw.publishStartedAt } : {}),
      ...(raw.ackedAt !== undefined ? { ackedAt: raw.ackedAt } : {}),
      ...(raw.displayedAt !== undefined ? { displayedAt: raw.displayedAt } : {}),
      ...(raw.settledAt !== undefined ? { settledAt: raw.settledAt } : {}),
      attempts: raw.attempts,
      outcome: raw.outcome,
      ...(enqueueToPublishMs !== undefined ? { enqueueToPublishMs } : {}),
      ...(publishToAckMs !== undefined ? { publishToAckMs } : {}),
      ...(ackToDisplayMs !== undefined ? { ackToDisplayMs } : {}),
      ...(totalMs !== undefined ? { totalMs } : {}),
      bottleneck,
    }
  }
}
