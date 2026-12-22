/**
 * Bounded transfer scheduler for file uploads and downloads.
 *
 * Keeps simultaneous transfers capped so stalled storage sockets never exhaust
 * the browser's per-origin connection limit or starve interactive chat sends,
 * room switches and incoming calls. Supports per-item cancellation, room-scoped
 * cancellation, account-change cancellation and deduplicated retries.
 */

export type TransferKind = 'upload' | 'download'
export type TransferState = 'queued' | 'running' | 'done' | 'cancelled' | 'failed'

export interface TransferHandle<T> {
  readonly id: string
  readonly promise: Promise<T>
  cancel(): void
}

export class TransferCancelledError extends Error {
  constructor(message = 'Transfer cancelled.') {
    super(message)
    this.name = 'TransferCancelledError'
  }
}

interface Entry<T = unknown> {
  id: string
  roomId?: string
  kind: TransferKind
  state: TransferState
  controller: AbortController
  run: (signal: AbortSignal) => Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
  promise: Promise<T>
}

export const DEFAULT_MAX_CONCURRENT_TRANSFERS = 2

export class TransferScheduler {
  readonly #limit: number
  readonly #running = new Map<string, Entry>()
  readonly #queue: Entry[] = []
  readonly #states = new Map<string, TransferState>()
  readonly #listeners = new Set<() => void>()

  constructor(maxConcurrent = DEFAULT_MAX_CONCURRENT_TRANSFERS) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error('maxConcurrent must be a positive integer')
    }
    this.#limit = maxConcurrent
  }

  get activeCount(): number { return this.#running.size }
  get queuedCount(): number { return this.#queue.length }

  stateOf(id: string): TransferState | undefined {
    return this.#states.get(id)
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      try { listener() } catch { /* Observer failure never breaks transfer scheduling. */ }
    }
  }

  /** Schedule a bounded transfer. If an identical `id` is already queued or
   *  running, returns its existing handle rather than duplicating work. */
  schedule<T>(opts: {
    id: string
    roomId?: string
    kind: TransferKind
    signal?: AbortSignal
    run: (signal: AbortSignal) => Promise<T>
  }): TransferHandle<T> {
    const existing = this.#running.get(opts.id) ?? this.#queue.find(entry => entry.id === opts.id)
    if (existing) {
      return {
        id: existing.id,
        promise: existing.promise as Promise<T>,
        cancel: () => this.cancel(existing.id),
      }
    }

    const controller = new AbortController()
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort(opts.signal.reason)
      else opts.signal.addEventListener('abort', () => this.cancel(opts.id), { once: true })
    }

    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    const entry: Entry<T> = {
      id: opts.id,
      roomId: opts.roomId,
      kind: opts.kind,
      state: 'queued',
      controller,
      run: opts.run,
      resolve,
      reject,
      promise,
    }

    if (controller.signal.aborted) {
      entry.state = 'cancelled'
      this.#states.set(entry.id, 'cancelled')
      reject(new TransferCancelledError())
      return { id: entry.id, promise, cancel: () => {} }
    }

    this.#states.set(entry.id, 'queued')
    this.#queue.push(entry as Entry)
    this.#drain()
    this.#notify()
    return {
      id: entry.id,
      promise,
      cancel: () => this.cancel(entry.id),
    }
  }

  cancel(id: string): boolean {
    const queuedIndex = this.#queue.findIndex(entry => entry.id === id)
    if (queuedIndex >= 0) {
      const [entry] = this.#queue.splice(queuedIndex, 1)
      entry!.state = 'cancelled'
      this.#states.set(id, 'cancelled')
      entry!.controller.abort(new TransferCancelledError())
      entry!.reject(new TransferCancelledError())
      this.#notify()
      return true
    }
    const running = this.#running.get(id)
    if (!running) return false
    running.state = 'cancelled'
    this.#states.set(id, 'cancelled')
    running.controller.abort(new TransferCancelledError())
    this.#notify()
    return true
  }

  cancelRoom(roomId: string, kind?: TransferKind): number {
    const ids = [
      ...this.#queue.filter(e => e.roomId === roomId && (!kind || e.kind === kind)).map(e => e.id),
      ...[...this.#running.values()].filter(e => e.roomId === roomId && (!kind || e.kind === kind)).map(e => e.id),
    ]
    let cancelled = 0
    for (const id of ids) if (this.cancel(id)) cancelled++
    return cancelled
  }

  cancelAll(kind?: TransferKind): number {
    const ids = [
      ...this.#queue.filter(e => !kind || e.kind === kind).map(e => e.id),
      ...[...this.#running.values()].filter(e => !kind || e.kind === kind).map(e => e.id),
    ]
    let cancelled = 0
    for (const id of ids) if (this.cancel(id)) cancelled++
    return cancelled
  }

  #drain(): void {
    while (this.#running.size < this.#limit && this.#queue.length > 0) {
      const next = this.#queue.shift()!
      if (next.controller.signal.aborted) {
        next.state = 'cancelled'
        this.#states.set(next.id, 'cancelled')
        next.reject(new TransferCancelledError())
        continue
      }
      next.state = 'running'
      this.#states.set(next.id, 'running')
      this.#running.set(next.id, next)
      this.#notify()
      void Promise.resolve().then(() => next.run(next.controller.signal)).then(
        value => {
          this.#running.delete(next.id)
          if (next.controller.signal.aborted || next.state === 'cancelled') {
            this.#states.set(next.id, 'cancelled')
            next.reject(new TransferCancelledError())
          } else {
            next.state = 'done'
            this.#states.set(next.id, 'done')
            next.resolve(value)
          }
          this.#drain()
          this.#notify()
        },
        error => {
          this.#running.delete(next.id)
          const cancelled = next.controller.signal.aborted || next.state === 'cancelled'
          next.state = cancelled ? 'cancelled' : 'failed'
          this.#states.set(next.id, next.state)
          next.reject(cancelled ? new TransferCancelledError() : error)
          this.#drain()
          this.#notify()
        },
      )
    }
  }
}
