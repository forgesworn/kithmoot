import { describe, expect, it, vi } from 'vitest'
import { TransferCancelledError, TransferScheduler } from './transfer-scheduler.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('transfer scheduler', () => {
  it('bounds simultaneous transfers and promotes queued work as slots clear', async () => {
    const scheduler = new TransferScheduler(2)
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()]
    const started: string[] = []

    const h0 = scheduler.schedule({ id: 't0', roomId: 'r1', kind: 'download', run: () => { started.push('t0'); return gates[0]!.promise } })
    const h1 = scheduler.schedule({ id: 't1', roomId: 'r1', kind: 'download', run: () => { started.push('t1'); return gates[1]!.promise } })
    const h2 = scheduler.schedule({ id: 't2', roomId: 'r1', kind: 'download', run: () => { started.push('t2'); return gates[2]!.promise } })

    await vi.waitFor(() => expect(started).toEqual(['t0', 't1']))
    expect(scheduler.activeCount).toBe(2)
    expect(scheduler.queuedCount).toBe(1)
    expect(scheduler.stateOf('t2')).toBe('queued')

    gates[0]!.resolve('ok0')
    expect(await h0.promise).toBe('ok0')
    await vi.waitFor(() => expect(started).toEqual(['t0', 't1', 't2']))
    expect(scheduler.stateOf('t0')).toBe('done')

    gates[1]!.resolve('ok1')
    gates[2]!.resolve('ok2')
    expect(await Promise.all([h1.promise, h2.promise])).toEqual(['ok1', 'ok2'])
    expect(scheduler.activeCount).toBe(0)
    expect(scheduler.queuedCount).toBe(0)
  })

  it('aborts stalled transfers immediately on room change or account switch without losing retryability', async () => {
    const scheduler = new TransferScheduler(2)
    const aborted: string[] = []
    const runStalled = (id: string) => (signal: AbortSignal) => new Promise<string>((_res, rej) => {
      signal.addEventListener('abort', () => { aborted.push(id); rej(new Error('aborted')) }, { once: true })
    })

    const r1 = scheduler.schedule({ id: 'dl-1', roomId: 'room-a', kind: 'download', run: runStalled('dl-1') })
    const r2 = scheduler.schedule({ id: 'dl-2', roomId: 'room-b', kind: 'download', run: runStalled('dl-2') })
    const r3 = scheduler.schedule({ id: 'dl-3', roomId: 'room-a', kind: 'download', run: runStalled('dl-3') })

    await vi.waitFor(() => expect(scheduler.activeCount).toBe(2))
    expect(scheduler.cancelRoom('room-a')).toBe(2)
    await expect(r1.promise).rejects.toBeInstanceOf(TransferCancelledError)
    await expect(r3.promise).rejects.toBeInstanceOf(TransferCancelledError)
    expect(aborted).toEqual(['dl-1'])
    expect(scheduler.stateOf('dl-2')).toBe('running')

    // Account switch cancels remaining active transfers everywhere.
    expect(scheduler.cancelAll()).toBe(1)
    await expect(r2.promise).rejects.toBeInstanceOf(TransferCancelledError)
    expect(aborted).toEqual(['dl-1', 'dl-2'])
    expect(scheduler.activeCount).toBe(0)

    // Retry after cancellation works cleanly.
    const retried = scheduler.schedule({ id: 'dl-1', roomId: 'room-a', kind: 'download', run: async () => 'recovered' })
    expect(await retried.promise).toBe('recovered')
    expect(scheduler.stateOf('dl-1')).toBe('done')
  })

  it('deduplicates concurrent requests for the same transfer id', async () => {
    const scheduler = new TransferScheduler(2)
    const gate = deferred<number>()
    const run = vi.fn(() => gate.promise)
    const a = scheduler.schedule({ id: 'same', kind: 'download', run })
    const b = scheduler.schedule({ id: 'same', kind: 'download', run })
    gate.resolve(42)
    expect(await Promise.all([a.promise, b.promise])).toEqual([42, 42])
    expect(run).toHaveBeenCalledTimes(1)
  })
})
