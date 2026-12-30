import { describe, it, expect, vi, afterEach } from 'vitest'
import { ChatCatchUpController, computeCatchUpView } from './chat-catch-up.js'

describe('ChatCatchUpController', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts in Catching up and withholds empty-chat confirmation until every relay sends genuine uncapped EOSE', () => {
    const views: string[] = []
    let confirmed: number | undefined
    const controller = new ChatCatchUpController({
      relays: ['wss://a.example/', 'wss://b.example/'],
      now: () => 1_800_000_100,
      onRetry: () => {},
      onChange: view => views.push(view.state),
      onConfirmed: at => { confirmed = at },
    })

    expect(controller.view().state).toBe('catching-up')
    expect(controller.view().label).toBe('Catching up')
    expect(controller.view().canShowEmptyChat).toBe(false)

    // One relay finishes: still Catching up while the other is checking.
    controller.onRelayUpdate({ url: 'wss://a.example/', phase: 'complete', eventsSeen: 2 })
    expect(controller.view().state).toBe('catching-up')
    expect(controller.view().canShowEmptyChat).toBe(false)
    expect(confirmed).toBeUndefined()

    // Second relay completes uncapped and loss-free: now Up to date.
    controller.onRelayUpdate({ url: 'wss://b.example/', phase: 'complete', eventsSeen: 0 })
    expect(controller.view().state).toBe('up-to-date')
    expect(controller.view().label).toBe('Up to date')
    expect(controller.view().canShowEmptyChat).toBe(true)
    expect(confirmed).toBe(1_800_000_100)
    controller.dispose()
  })

  it('handles one responsive, one silent and one refusing relay independently with targeted retry only for unfinished relays', () => {
    vi.useFakeTimers()
    const retried: Array<{ urls: readonly string[]; force?: boolean }> = []
    const controller = new ChatCatchUpController({
      relays: ['wss://good.example/', 'wss://silent.example/', 'wss://refusing.example/'],
      retryDelaysMs: [1_000, 2_000],
      onRetry: (urls, options) => retried.push({ urls: [...urls], force: options?.force }),
      onChange: () => {},
    })

    controller.onRelayUpdate({ url: 'wss://good.example/', phase: 'complete', eventsSeen: 3 })
    controller.onRelayUpdate({ url: 'wss://silent.example/', phase: 'timeout', eventsSeen: 0, reason: 'timed out' })
    controller.onRelayUpdate({ url: 'wss://refusing.example/', phase: 'refused', eventsSeen: 0, reason: 'refused', permanent: true })

    const partial = controller.view()
    expect(partial.state).toBe('partially-synchronised')
    expect(partial.label).toBe('Partially synchronised')
    expect(partial.canShowEmptyChat).toBe(false)
    expect(partial.canRetry).toBe(true)
    expect(partial.unfinishedRelays).toEqual(['wss://silent.example/', 'wss://refusing.example/'])
    expect(partial.detail).toBe('1 of 3 relays checked. Some messages may be missing.')
    expect(partial.relayDetail).toContain('silent.example (timed out)')
    expect(partial.relayDetail).toContain('refusing.example (refused)')

    // Automatic retries target only the transient silent relay, never the healthy or permanently refused relay.
    vi.advanceTimersByTime(1_000)
    expect(retried).toEqual([{ urls: ['wss://silent.example/'], force: false }])

    // Silent relay times out again -> second bounded retry fires.
    controller.onRelayUpdate({ url: 'wss://silent.example/', phase: 'timeout', eventsSeen: 0, reason: 'timed out' })
    vi.advanceTimersByTime(2_000)
    expect(retried).toEqual([
      { urls: ['wss://silent.example/'], force: false },
      { urls: ['wss://silent.example/'], force: false },
    ])

    // Third timeout hits the bound: no more automatic retries.
    controller.onRelayUpdate({ url: 'wss://silent.example/', phase: 'timeout', eventsSeen: 0, reason: 'timed out' })
    vi.advanceTimersByTime(60_000)
    expect(retried).toHaveLength(2)

    // Explicit user Retry asks only unfinished relays (with force: true), never disturbing good.example.
    const targeted = controller.retryUnfinished()
    expect(targeted).toEqual(['wss://silent.example/', 'wss://refusing.example/'])
    expect(retried.at(-1)).toEqual({ urls: ['wss://silent.example/', 'wss://refusing.example/'], force: true })
    controller.dispose()
  })

  it('cancels all scheduled retries immediately on route/account change (reset or dispose)', () => {
    vi.useFakeTimers()
    const retried: string[][] = []
    const controller = new ChatCatchUpController({
      relays: ['wss://silent.example/'],
      retryDelaysMs: [1_000, 2_000],
      onRetry: urls => retried.push([...urls]),
      onChange: () => {},
    })

    controller.onRelayUpdate({ url: 'wss://silent.example/', phase: 'timeout', eventsSeen: 0, reason: 'timed out' })
    controller.reset(['wss://other.example/'])
    vi.advanceTimersByTime(10_000)
    expect(retried).toEqual([])

    controller.onRelayUpdate({ url: 'wss://other.example/', phase: 'disconnected', eventsSeen: 0, reason: 'disconnected' })
    controller.dispose()
    vi.advanceTimersByTime(10_000)
    expect(retried).toEqual([])
  })

  it('never marks a capped response up to date', () => {
    const controller = new ChatCatchUpController({
      relays: ['wss://busy.example/'],
      onRetry: () => {},
      onChange: () => {},
    })
    controller.onRelayUpdate({ url: 'wss://busy.example/', phase: 'capped', eventsSeen: 500, reason: 'reached page limit' })
    const view = controller.view()
    expect(view.state).toBe('partially-synchronised')
    expect(view.canShowEmptyChat).toBe(false)
    expect(view.relayDetail).toContain('reached page limit')
    controller.dispose()
  })

  it('shows Offline with last confirmed check when offline or when every relay disconnects', () => {
    const view = computeCatchUpView({
      relays: [{ url: 'wss://a.example/', phase: 'disconnected', reason: 'connection failed', autoRetries: 0, eventsSeen: 0 }],
      online: false,
      archiveReady: true,
      lastConfirmedAt: 1_800_000_000,
      relayBacked: true,
    })
    expect(view.state).toBe('offline')
    expect(view.label).toBe('Offline')
    expect(view.canShowEmptyChat).toBe(false)
    expect(view.canRetry).toBe(false)
    expect(view.detail).toContain('Last confirmed check')
  })

  it('requires fresh checks after returning online and leaves private relay refusals alone', () => {
    const url = 'wss://fast.example/'
    const privateUrl = 'wss://private.example/account-path'
    const onRetry = vi.fn(), onConfirmed = vi.fn()
    const controller = new ChatCatchUpController({
      relays: [url, privateUrl], onRetry, onConfirmed, onChange: () => {},
    })
    controller.onRelayUpdate({ url, phase: 'complete', eventsSeen: 1 })
    controller.onRelayUpdate({ url: privateUrl, phase: 'refused', reason: 'authentication required', permanent: true, eventsSeen: 0 })
    expect(controller.view().relayDetail).toContain('private.example (authentication required)')
    expect(controller.view().relayDetail).not.toContain('account-path')
    controller.setOnline(false)
    controller.onRelayUpdate({ url, phase: 'complete', eventsSeen: 2 })
    controller.setOnline(true)
    expect(onRetry).toHaveBeenCalledWith([url], { force: false })
    expect(controller.view().unfinishedRelays).toEqual([url, privateUrl])
    expect(onConfirmed).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('reports the node route and renews the retry budget after a real recovery', () => {
    vi.useFakeTimers()
    const url = 'wss://node.example/secret'
    const onRetry = vi.fn(), onConfirmed = vi.fn()
    const controller = new ChatCatchUpController({
      relays: [url], nodeBacked: true, onRetry, onConfirmed, onChange: () => {}, retryDelaysMs: [100],
    })
    for (let i = 0; i < 2; i++) {
      controller.onRelayUpdate({ url, phase: 'disconnected', eventsSeen: 0 })
      const offline = controller.view()
      expect(offline.detail).toContain('node')
      expect(offline.detail).not.toContain('relay')
      expect(offline.relayDetail).toBeUndefined()
      vi.advanceTimersByTime(100)
      expect(onRetry).toHaveBeenCalledTimes(i + 1)
      expect(controller.view().state).toBe('catching-up')
      controller.onRelayUpdate({ url, phase: 'complete', eventsSeen: 0 })
    }
    controller.setOnline(false)
    controller.onRelayUpdate({ url, phase: 'complete', eventsSeen: 0 })
    expect(onConfirmed).toHaveBeenCalledTimes(2)
    controller.setOnline(true)
    expect(controller.view().state).toBe('catching-up')
    controller.dispose()
  })

  it('does not transition to Up to date until local archive read is also ready', () => {
    const controller = new ChatCatchUpController({
      relays: ['wss://a.example/'],
      archiveReady: false,
      onRetry: () => {},
      onChange: () => {},
    })
    controller.onRelayUpdate({ url: 'wss://a.example/', phase: 'complete', eventsSeen: 0 })
    expect(controller.view().state).toBe('catching-up')
    expect(controller.view().canShowEmptyChat).toBe(false)
    controller.setArchiveReady(true)
    expect(controller.view().state).toBe('up-to-date')
    expect(controller.view().canShowEmptyChat).toBe(true)
    controller.dispose()
  })
})
