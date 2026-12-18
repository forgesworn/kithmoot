import { describe, expect, it, vi } from 'vitest'
import { releaseWorkerSource } from './update-worker-source.js'
import { SOAK_MS } from './auto-update.js'

type Listener = (event: { data: unknown; ports: unknown[]; waitUntil(promise: Promise<unknown>): void }) => void

interface FakeClient { id: string; url: string; frameType?: string; postMessage(message: unknown, ports: Array<{ postMessage(value: unknown): void }>): void }

/** Runs a worker script against a fake worker global and a fake set of windows. */
function load(source: string, clients: FakeClient[]) {
  const listeners: Listener[] = []
  const skipped: number[] = []
  const channels: Array<{ port1: { onmessage?: (event: { data: unknown }) => void; close(): void }; port2: { postMessage(value: unknown): void } }> = []
  class FakeChannel {
    port1: { onmessage?: (event: { data: unknown }) => void; onmessageerror?: () => void; close(): void } = { close() {} }
    port2 = { postMessage: (value: unknown) => { this.port1.onmessage?.({ data: value }) } }
    constructor() { channels.push(this as never) }
  }
  const self = {
    registration: { scope: 'https://kithmoot.example/j/' },
    clients: { matchAll: async () => clients },
    skipWaiting: async () => { skipped.push(1) },
    addEventListener: (_type: string, listener: Listener) => { listeners.push(listener) },
  }
  new Function('self', 'MessageChannel', source)(self, FakeChannel)
  const send = async (data: unknown) => {
    const replies: unknown[] = []
    const port = { postMessage: (value: unknown) => { replies.push(value) }, close() {} }
    const waits: Array<Promise<unknown>> = []
    for (const listener of listeners) listener({ data, ports: [port], waitUntil: promise => { waits.push(promise) } })
    await Promise.all(waits)
    return replies
  }
  return { send, skipped }
}

const answering = (id: string, answer: unknown, extra: Partial<FakeClient> = {}): FakeClient => ({
  id, url: 'https://kithmoot.example/j/', ...extra,
  postMessage: (message, ports) => { if ((message as { type?: string }).type === 'KITHMOOT_UPDATE_IDLE_PROBE') ports[0]!.postMessage(answer) },
})
const idle = { idle: true, snoozed: false }
const builtLongAgo = '2020-01-01T00:00:00Z'
const on = { applyWhenIdle: true, builtAt: builtLongAgo }

describe('the release worker script', () => {
  it('keeps the notes reply first and on one line, which the acceptance test swaps in place', async () => {
    const source = releaseWorkerSource({ id: 'x', title: 'T' }, on)
    // test/updates.spec.ts replaces the first postMessage( ... ) it finds.
    const swapped = source.replace(/postMessage\(.*\)/, () => 'postMessage({"id":"offered"})')
    expect(swapped).not.toBe(source)
    const worker = load(swapped, [])
    expect(await worker.send({ type: 'KITHMOOT_RELEASE_NOTES' })).toEqual([{ id: 'offered' }])
    expect(await worker.send({ type: 'KITHMOOT_UPDATE_POLICY' })).toEqual([{ applyWhenIdle: true, builtAt: builtLongAgo }])
  })

  it('reports the notes and the policy to the page', async () => {
    const worker = load(releaseWorkerSource({ id: 'x' }, on), [])
    expect(await worker.send({ type: 'KITHMOOT_RELEASE_NOTES' })).toEqual([{ id: 'x' }])
    expect(await worker.send({ type: 'KITHMOOT_UPDATE_POLICY' })).toEqual([{ applyWhenIdle: true, builtAt: builtLongAgo }])
  })

  it('is off by default, and records no time when it is off', async () => {
    const worker = load(releaseWorkerSource({ id: 'x' }, { applyWhenIdle: false, builtAt: '2026-12-18T09:30:00Z' }), [answering('a', idle)])
    expect(await worker.send({ type: 'KITHMOOT_UPDATE_POLICY' })).toEqual([{ applyWhenIdle: false, builtAt: null }])
    expect(await worker.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' })).toEqual([{ activated: false }])
    expect(worker.skipped).toEqual([])
  })

  it('an unreadable build time switches it off rather than guessing', async () => {
    const worker = load(releaseWorkerSource({ id: 'x' }, { applyWhenIdle: true, builtAt: '2026-12-18' }), [answering('a', idle)])
    expect(await worker.send({ type: 'KITHMOOT_UPDATE_POLICY' })).toEqual([{ applyWhenIdle: false, builtAt: null }])
  })

  it('activates only when every window says idle and not snoozed', async () => {
    const all = load(releaseWorkerSource({ id: 'x' }, on), [answering('a', idle), answering('b', idle)])
    expect(await all.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' })).toEqual([{ activated: true }])
    expect(all.skipped).toHaveLength(1)
    for (const [name, answer] of [['one tab holds a draft', { idle: false, snoozed: false }], ['one tab is snoozed', { idle: true, snoozed: true }], ['one tab sends rubbish', 'idle'], ['one tab sends nothing usable', undefined]] as const) {
      const refused = load(releaseWorkerSource({ id: 'x' }, on), [answering('a', idle), answering('b', answer)])
      expect(await refused.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' }), name).toEqual([{ activated: false }])
      expect(refused.skipped, name).toEqual([])
    }
  })

  it('does not activate with no windows, a window from another origin counted out, or a nested frame ignored', async () => {
    const none = load(releaseWorkerSource({ id: 'x' }, on), [])
    expect(await none.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' })).toEqual([{ activated: false }])
    const mixed = load(releaseWorkerSource({ id: 'x' }, on), [
      answering('a', idle),
      answering('frame', { idle: false, snoozed: false }, { frameType: 'nested' }),
      answering('other', { idle: false, snoozed: false }, { url: 'https://elsewhere.example/' }),
    ])
    expect(await mixed.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' })).toEqual([{ activated: true }])
  })

  it('the worker enforces the one-day soak itself', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-18T09:30:00Z'))
      const young = new Date(Date.now() - SOAK_MS + 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
      const worker = load(releaseWorkerSource({ id: 'x' }, { applyWhenIdle: true, builtAt: young }), [answering('a', idle)])
      expect(await worker.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' })).toEqual([{ activated: false }])
      const future = load(releaseWorkerSource({ id: 'x' }, { applyWhenIdle: true, builtAt: '2027-01-01T00:00:00Z' }), [answering('a', idle)])
      expect(await future.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' })).toEqual([{ activated: false }])
      vi.setSystemTime(new Date(Date.now() + 2000))
      expect(await worker.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' })).toEqual([{ activated: true }])
    } finally { vi.useRealTimers() }
  })

  it('a window that opens while it is asking has not been asked, so nothing activates', async () => {
    const clients = [answering('a', idle)]
    const late = answering('late', idle)
    clients[0] = { ...clients[0]!, postMessage: (message, ports) => { clients.push(late); ports[0]!.postMessage(idle); void message } }
    const worker = load(releaseWorkerSource({ id: 'x' }, on), clients)
    expect(await worker.send({ type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' })).toEqual([{ activated: false }])
    expect(worker.skipped).toEqual([])
  })
})
