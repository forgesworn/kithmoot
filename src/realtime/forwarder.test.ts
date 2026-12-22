import { afterEach, describe, expect, it, vi } from 'vitest'
import { AUDIO_BATCH_WAIT_MS, MAX_AUDIO_BATCH_BYTES, unpackAudioBatch } from './audio-batch.js'
import { RealtimeForwarder, type DatagramSender } from './forwarder.js'
import { FrameOpener, FrameSealer, fragmentPacket, datagramPublication, type Publication } from './wire.js'

const ROOM = new Uint8Array(32).fill(17)
const PUBLICATION: Publication = { id: '12'.repeat(16), sender: 'ab'.repeat(32) }
function sender(accept = true) {
  return { send: vi.fn((_bytes: Uint8Array, _options?: { deadlineMs?: number }) => accept), close: vi.fn() } satisfies DatagramSender
}
function datagram(kind: 'audio' | 'video' = 'video', data = new Uint8Array([7, 11, 29, 41]), publication = PUBLICATION) {
  const sealer = new FrameSealer(publication, ROOM)
  const sealed = fragmentPacket(sealer.seal({ kind, type: 'key', timestampUs: 1234567,
    durationUs: 20000, data }).packet)[0]
  sealer.close(); return sealed
}
afterEach(() => { vi.useRealTimers() })

describe('opaque realtime fanout', () => {
  it('turns one publisher upload into seven subscribed deliveries without a media key', () => {
    const forwarder = new RealtimeForwarder(16, () => 1000), publisher = sender(), listeners = Array.from({ length: 7 }, () => sender())
    forwarder.attach('publisher', publisher, [PUBLICATION.id], [PUBLICATION.id])
    listeners.forEach((link, i) => forwarder.attach(`recipient-${i}`, link, [], [PUBLICATION.id]))
    const bytes = datagram()
    forwarder.receive('publisher', bytes)
    expect(publisher.send).not.toHaveBeenCalled()
    for (const link of listeners) {
      expect(link.send).toHaveBeenCalledOnce()
      expect(link.send).toHaveBeenCalledWith(bytes, { deadlineMs: 1200 })
      // The forwarder does not transform or decrypt publication bytes.
      expect(link.send.mock.calls[0][0]).toEqual(bytes)
    }
    expect(forwarder.snapshot()).toMatchObject({ receivedDatagrams: 1, receivedBytes: bytes.length,
      forwardedDatagrams: 7, forwardedBytes: bytes.length * 7, rejected: 0, dropped: 0 })
    // A recipient can decrypt only with the separately held participant key.
    const opener = new FrameOpener(PUBLICATION, ROOM)
    expect(opener.push(listeners[0].send.mock.calls[0][0])?.data).toEqual(new Uint8Array([7, 11, 29, 41]))
    opener.close(); forwarder.close()
  })

  it('narrows only one video downlink without interrupting audio or changing subscriptions', () => {
    const router = new RealtimeForwarder(), listener = sender(), other = sender()
    router.attach('publisher', sender(), [PUBLICATION.id], [])
    router.attach('one', listener, [], [PUBLICATION.id])
    router.attach('two', other, [], [PUBLICATION.id])
    const video = datagram(), audio = datagram('audio')
    expect(router.pauseVideo('missing', [])).toBe(false)
    expect(router.pauseVideo('one', [PUBLICATION.id])).toBe(true)
    expect(router.pauseVideo('one', ['ff'.repeat(16)])).toBe(false)
    router.receive('publisher', video)
    router.receive('publisher', audio)
    expect(listener.send.mock.calls.map(([bytes]) => bytes)).toEqual([audio])
    expect(other.send.mock.calls.map(([bytes]) => bytes)).toEqual([video, audio])
    expect(router.pauseVideo('one', [])).toBe(true)
    router.receive('publisher', video)
    expect(listener.send.mock.calls.map(([bytes]) => bytes)).toEqual([audio, video])
    expect(router.snapshot()).toMatchObject({ forwardedDatagrams: 5, dropped: 0, rejected: 0 })
    router.close()
  })

  it('enforces subscriptions and rejects owner spoofing, unknown peers and malformed input', () => {
    const forwarder = new RealtimeForwarder(), publisher = sender(), subscribed = sender(), other = sender(), impostor = sender()
    forwarder.attach('publisher', publisher, [PUBLICATION.id], [])
    forwarder.attach('recipient', subscribed, [], [PUBLICATION.id])
    forwarder.attach('unsubscribed', other, [], [])
    forwarder.attach('impostor', impostor, ['34'.repeat(16)], [PUBLICATION.id])
    const bytes = datagram()
    forwarder.receive('impostor', bytes); forwarder.receive('unknown', bytes); forwarder.receive('publisher', new Uint8Array([1, 2, 3]))
    expect(subscribed.send).not.toHaveBeenCalled(); expect(impostor.send).not.toHaveBeenCalled()
    forwarder.receive('publisher', bytes)
    expect(subscribed.send).toHaveBeenCalledOnce(); expect(impostor.send).toHaveBeenCalledOnce()
    expect(other.send).not.toHaveBeenCalled()
    expect(forwarder.snapshot()).toMatchObject({ rejected: 3, receivedDatagrams: 1 })
    forwarder.close()
  })

  it('allows an explicitly detached publication to rebind and refuses its previous owner', () => {
    const forwarder = new RealtimeForwarder(), first = sender(), replacement = sender(), listener = sender()
    forwarder.attach('first', first, [PUBLICATION.id], [])
    forwarder.attach('listener', listener, [], [PUBLICATION.id])
    expect(() => forwarder.attach('replacement', replacement, [PUBLICATION.id], [])).toThrow()
    forwarder.detach('first')
    expect(first.close).toHaveBeenCalledOnce()
    forwarder.attach('replacement', replacement, [PUBLICATION.id], [])
    const bytes = datagram()
    forwarder.receive('first', bytes)
    expect(listener.send).not.toHaveBeenCalled()
    forwarder.receive('replacement', bytes)
    expect(listener.send).toHaveBeenCalledOnce()
    expect(forwarder.snapshot()).toMatchObject({ peers: 2, routes: 1, rejected: 1 })
    forwarder.close()
  })

  it('drops a slow recipient without holding back healthy recipients and applies audio deadlines', () => {
    const forwarder = new RealtimeForwarder(16, () => 250), slow = sender(false), healthy = sender()
    forwarder.attach('publisher', sender(), [PUBLICATION.id], [])
    forwarder.attach('slow', slow, [], [PUBLICATION.id])
    forwarder.attach('healthy', healthy, [], [PUBLICATION.id])
    const bytes = datagram('audio')
    forwarder.receive('publisher', bytes)
    expect(slow.send).toHaveBeenCalledWith(bytes, { deadlineMs: 330 })
    expect(healthy.send).toHaveBeenCalledWith(bytes, { deadlineMs: 330 })
    expect(forwarder.snapshot()).toMatchObject({ receivedDatagrams: 1, forwardedDatagrams: 1, dropped: 1 })
    forwarder.close()
  })

  it('batches owned copies of sealed audio for opt-in recipients while sending video and legacy audio immediately', () => {
    vi.useFakeTimers()
    const forwarder = new RealtimeForwarder(16, () => 250), legacy = sender(), negotiated = sender(), slow = sender(false)
    forwarder.attach('publisher', sender(), [PUBLICATION.id], [])
    forwarder.attach('legacy', legacy, [], [PUBLICATION.id])
    forwarder.attach('negotiated', negotiated, [], [PUBLICATION.id], true)
    forwarder.attach('slow', slow, [], [PUBLICATION.id], true)
    const first = datagram('audio'), expected = first.slice(), second = datagram('audio'), video = datagram()
    forwarder.receive('publisher', first)
    forwarder.receive('publisher', second)
    expect(legacy.send.mock.calls.map(([bytes]) => bytes)).toEqual([first, second])
    first.fill(0)
    forwarder.receive('publisher', video)
    expect(negotiated.send).toHaveBeenCalledExactlyOnceWith(video, { deadlineMs: 450 })
    vi.advanceTimersByTime(AUDIO_BATCH_WAIT_MS - 1)
    expect(negotiated.send).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1)
    const [batch, options] = negotiated.send.mock.calls[1]
    expect(unpackAudioBatch(batch)).toEqual([expected, second])
    expect(options).toEqual({ deadlineMs: 330 })
    expect(forwarder.snapshot()).toMatchObject({ forwardedDatagrams: 6, forwardedPackets: 5, dropped: 3 })
    forwarder.close()
  })

  it('flushes before exceeding the envelope size and sends lone or large audio in its original form', () => {
    vi.useFakeTimers()
    const forwarder = new RealtimeForwarder(), listener = sender()
    forwarder.attach('publisher', sender(), [PUBLICATION.id], [])
    forwarder.attach('listener', listener, [], [PUBLICATION.id], true)
    const frames = Array.from({ length: 3 }, () => datagram('audio', new Uint8Array(350)))
    const large = datagram('audio', new Uint8Array(1002))
    for (const bytes of frames) forwarder.receive('publisher', bytes)
    expect(listener.send).toHaveBeenCalledOnce()
    const batch = listener.send.mock.calls[0][0]
    expect(batch.length).toBeLessThanOrEqual(MAX_AUDIO_BATCH_BYTES)
    expect(unpackAudioBatch(batch)).toEqual(frames.slice(0, 2))
    forwarder.receive('publisher', large)
    expect(listener.send.mock.calls[1][0]).toEqual(large)
    vi.advanceTimersByTime(AUDIO_BATCH_WAIT_MS)
    expect(listener.send.mock.calls[2][0]).toEqual(frames[2])
    forwarder.close()
  })

  it('discards expired deliveries and clears a detached connection’s queue before rebinding', () => {
    vi.useFakeTimers()
    let now = 0
    const forwarder = new RealtimeForwarder(16, () => now), detached = sender(), expired = sender(), replacement = sender()
    forwarder.attach('publisher', sender(), [PUBLICATION.id], [])
    forwarder.attach('rebind', detached, [], [PUBLICATION.id], true)
    forwarder.attach('expire', expired, [], [PUBLICATION.id], true)
    forwarder.receive('publisher', datagram('audio'))
    forwarder.detach('rebind')
    forwarder.attach('rebind', replacement, [], [PUBLICATION.id], true)
    now = 80
    vi.advanceTimersByTime(AUDIO_BATCH_WAIT_MS)
    expect(replacement.send).not.toHaveBeenCalled()
    expect(detached.send).not.toHaveBeenCalled()
    expect(expired.send).not.toHaveBeenCalled()
    expect(forwarder.snapshot()).toMatchObject({ dropped: 2, forwardedDatagrams: 0 })
    forwarder.receive('publisher', datagram('audio'))
    forwarder.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('isolates a recipient transport exception so healthy recipients still receive', () => {
    const forwarder = new RealtimeForwarder(), broken = sender(), healthy = sender()
    broken.send.mockImplementation(() => { throw new Error('transport closed during send') })
    forwarder.attach('publisher', sender(), [PUBLICATION.id], [])
    forwarder.attach('broken', broken, [], [PUBLICATION.id])
    forwarder.attach('healthy', healthy, [], [PUBLICATION.id])
    expect(() => forwarder.receive('publisher', datagram())).not.toThrow()
    expect(healthy.send).toHaveBeenCalledOnce()
    expect(forwarder.snapshot()).toMatchObject({ dropped: 1, forwardedDatagrams: 1 })
    forwarder.close()
  })

  it('cleans all attached transports and routes even if one close operation throws', () => {
    const forwarder = new RealtimeForwarder(), broken = sender(), healthy = sender()
    broken.close.mockImplementation(() => { throw new Error('close failed') })
    forwarder.attach('broken', broken, [PUBLICATION.id], [])
    forwarder.attach('healthy', healthy, ['34'.repeat(16)], [PUBLICATION.id])
    expect(() => forwarder.close()).not.toThrow()
    expect(broken.close).toHaveBeenCalledOnce(); expect(healthy.close).toHaveBeenCalledOnce()
    expect(forwarder.snapshot()).toMatchObject({ peers: 0, routes: 0 })
    expect(() => forwarder.attach('later', sender(), [], [])).toThrow()
    forwarder.close(); expect(healthy.close).toHaveBeenCalledOnce()
  })

  it('bounds attachment and ownership state and closes detached transports exactly once', () => {
    const forwarder = new RealtimeForwarder(2), first = sender(), second = sender()
    expect(() => new RealtimeForwarder(1)).toThrow()
    expect(() => forwarder.attach('', sender(), [], [])).toThrow()
    expect(() => forwarder.attach('bad', sender(), ['wrong'], [])).toThrow()
    expect(() => forwarder.attach('duplicate', sender(), [PUBLICATION.id, PUBLICATION.id], [])).toThrow()
    forwarder.attach('first', first, [PUBLICATION.id], [])
    expect(() => forwarder.attach('first', sender(), [], [])).toThrow()
    forwarder.attach('second', second, [], [])
    expect(() => forwarder.attach('third', sender(), [], [])).toThrow()
    forwarder.detach('first'); forwarder.detach('first')
    expect(first.close).toHaveBeenCalledOnce()
    expect(forwarder.snapshot()).toMatchObject({ peers: 1, routes: 0 })
    forwarder.close(); forwarder.close()
    expect(second.close).toHaveBeenCalledOnce()
  })
})

describe('audio during a native callback burst', () => {
  it('retains the four millisecond default at capacity and rejects unmeasured windows', () => {
    vi.useFakeTimers()
    expect(() => new RealtimeForwarder(16, undefined, 80 as 8)).toThrow('Invalid stage audio batch duration')
    const router = new RealtimeForwarder(), listener = sender()
    router.attach('source', sender(), [PUBLICATION.id], [])
    router.attach('listener', listener, ['ff'.repeat(16)], [PUBLICATION.id], true)
    for (let i = 0; i < 14; i++) router.attach(String(i), sender(), [i.toString(16).repeat(32)], [])
    router.receive('source', datagram('audio'))
    vi.advanceTimersByTime(4)
    expect(listener.send).toHaveBeenCalledOnce()
    router.close()
  })

  function timedStage(policy?: 4 | 8 | 'adaptive', publishers = 16) {
    vi.useFakeTimers()
    let now = 0
    const router = new RealtimeForwarder(16, () => now, policy)
    const listener = sender()
    listener.send.mockImplementation(() => { now += 2.5; return true })
    router.attach('source', sender(), [PUBLICATION.id], [])
    router.attach('listener', listener, ['ff'.repeat(16)], [PUBLICATION.id], true)
    for (let i = 0; i < 14; i++) router.attach(String(i), sender(), i < publishers - 2 ? [i.toString(16).repeat(32)] : [], [])
    const audio = datagram('audio')
    return { router, deliver(at: number, wait: number) {
      now = at
      listener.send.mockClear()
      router.receive('source', audio)
      vi.advanceTimersByTime(wait - 1)
      expect(listener.send).not.toHaveBeenCalled()
      now = at + wait
      vi.advanceTimersByTime(1)
      expect(listener.send).toHaveBeenCalledExactlyOnceWith(audio, { deadlineMs: at + 80 })
    } }
  }

  it('requires two slow flushes within one audio period and restores the short window after a quiet second', () => {
    const { router, deliver } = timedStage()
    deliver(0, 4)
    deliver(21, 4) // too far apart
    deliver(41, 4) // this flush ends at 47.5 ms
    deliver(50, 8) // refreshes the recovery period through 1060.5 ms
    deliver(1050, 8)
    deliver(1061, 4)
    expect(router.snapshot()).toMatchObject({ audioWindows: 6, extendedAudioWindows: 2 })
    router.close()
  })

  it('counts publishers separately from listeners under pressure', () => {
    const { router, deliver } = timedStage('adaptive', 11)
    deliver(0, 4)
    deliver(10, 4)
    deliver(20, 4)
    expect(router.snapshot().extendedAudioWindows).toBe(0)
    router.close()
  })

  it('clears pressure when the stage shrinks below twelve publishers and starts fresh after a rejoin', () => {
    const { router, deliver } = timedStage('adaptive', 12)
    deliver(0, 4)
    deliver(10, 4)
    deliver(20, 8)
    router.detach('0')
    deliver(32, 4)
    router.attach('0', sender(), ['0'.repeat(32)], [])
    deliver(40, 4)
    deliver(50, 4)
    expect(router.snapshot().extendedAudioWindows).toBe(1)
    router.close()
  })

  it.each([4, 8] as const)('honours a fixed %i ms window through slow sends', wait => {
    const { router, deliver } = timedStage(wait)
    for (const at of [0, 12, 24, 36]) deliver(at, wait)
    expect(router.snapshot().extendedAudioWindows).toBe(wait === 8 ? 4 : 0)
    router.close()
  })

  it('packs a staggered 16-microphone round into three sends per listener and keeps original deadlines', () => {
    vi.useFakeTimers()
    let now = 0
    const router = new RealtimeForwarder(16, () => now, 8)
    const ids = Array.from({ length: 16 }, (_, i) => i.toString(16).repeat(32))
    const links = ids.map(id => {
      const link = sender()
      router.attach(id, link, [id], ids, true)
      return link
    })
    const packets = ids.map(id => datagram('audio', new Uint8Array(60), { ...PUBLICATION, id }))
    for (const [i, packet] of packets.entries()) {
      now = 20 * i / 16
      router.receive(ids[i], packet)
    }
    vi.advanceTimersByTime(8)
    for (const [i, link] of links.entries()) {
      expect(link.send).toHaveBeenCalledTimes(3)
      const delivered = link.send.mock.calls.flatMap(([bytes, options]) => {
        const inner = unpackAudioBatch(bytes) ?? [bytes]
        expect(bytes.length).toBeLessThanOrEqual(MAX_AUDIO_BATCH_BYTES)
        expect(options?.deadlineMs).toBe(80 + ids.indexOf(datagramPublication(inner[0])!) * 1.25)
        return inner
      })
      expect(delivered).toEqual(packets.filter((_, j) => j !== i))
    }
    expect(router.snapshot()).toMatchObject({ forwardedDatagrams: 240, forwardedPackets: 48, dropped: 0 })
    router.close()
  })

  it('keeps an open batch on its original timer when a publisher joins or leaves', () => {
    vi.useFakeTimers()
    const router = new RealtimeForwarder(16, () => 0, 8), listener = sender()
    router.attach('source', sender(), [PUBLICATION.id], [])
    router.attach('listener', listener, ['ff'.repeat(16)], [PUBLICATION.id], true)
    for (let i = 0; i < 9; i++) router.attach(String(i), sender(), [i.toString(16).repeat(32)], [])
    const speech = datagram('audio')
    router.receive('source', speech)
    router.attach('last', sender(), ['dd'.repeat(16)], [])
    vi.advanceTimersByTime(4)
    expect(listener.send).toHaveBeenCalledOnce()
    router.receive('source', speech)
    router.detach('last')
    router.detach('last')
    vi.advanceTimersByTime(7)
    expect(listener.send).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1)
    expect(listener.send).toHaveBeenCalledTimes(2)
    router.receive('source', speech)
    vi.advanceTimersByTime(4)
    expect(listener.send).toHaveBeenCalledTimes(3)
    router.close()
  })

  it('flushes between video datagrams when the timer cannot run, preserving deadlines and all pictures', () => {
    vi.useFakeTimers()
    let now = 0
    const router = new RealtimeForwarder(16, () => now)
    router.attach('publisher', sender(), [PUBLICATION.id], [])
    const listeners = Array.from({ length: 15 }, (_, index) => {
      const link = sender()
      link.send.mockImplementation(() => { now += 0.1; return true })
      router.attach(String(index), link, [], [PUBLICATION.id], true)
      return link
    })
    const speech = datagram('audio'), video = datagram()
    router.receive('publisher', speech)
    // Move only the operator clock. The timer cannot fire in this turn.
    for (let i = 0; i < 80; i++) router.receive('publisher', video)
    expect(now).toBeGreaterThan(80)
    for (const link of listeners) {
      expect(link.send).toHaveBeenCalledTimes(81)
      expect(link.send).toHaveBeenNthCalledWith(4, speech, { deadlineMs: 80 })
      // The due audio takes 1.5 ms. It must not extend this video's lifetime.
      expect(link.send.mock.calls[4][1]?.deadlineMs).toBeCloseTo(204.5)
    }
    expect(vi.getTimerCount()).toBe(0)
    expect(router.snapshot()).toMatchObject({ forwardedDatagrams: 1215, dropped: 0 })
    router.close()
  })

  it('starts a fresh timer after servicing a due batch and never revives expired audio', () => {
    vi.useFakeTimers()
    let now = 0
    const router = new RealtimeForwarder(16, () => now), listener = sender()
    router.attach('publisher', sender(), [PUBLICATION.id], [])
    router.attach('listener', listener, [], [PUBLICATION.id], true)
    const first = datagram('audio'), second = datagram('audio'), third = datagram('audio')
    router.receive('publisher', first)
    now = AUDIO_BATCH_WAIT_MS
    router.receive('publisher', second)
    expect(listener.send).toHaveBeenCalledExactlyOnceWith(first, { deadlineMs: 80 })
    expect(vi.getTimerCount()).toBe(1)
    now += 80
    router.receive('publisher', third)
    vi.advanceTimersByTime(AUDIO_BATCH_WAIT_MS)
    expect(listener.send.mock.calls.map(([bytes]) => bytes)).toEqual([first, third])
    expect(router.snapshot().dropped).toBe(1)
    router.close()
  })

  it('discards the old publisher’s queued speech when the same route is rebound', () => {
    vi.useFakeTimers()
    const router = new RealtimeForwarder(16, () => 0), listener = sender()
    router.attach('publisher', sender(), [PUBLICATION.id], [])
    router.attach('listener', listener, [], [PUBLICATION.id], true)
    router.receive('publisher', datagram('audio'))
    router.detach('publisher')
    router.attach('publisher', sender(), [PUBLICATION.id], [])
    const fresh = datagram('audio')
    router.receive('publisher', fresh)
    vi.advanceTimersByTime(AUDIO_BATCH_WAIT_MS)
    expect(listener.send).toHaveBeenCalledExactlyOnceWith(fresh, { deadlineMs: 80 })
    expect(router.snapshot().dropped).toBe(1)
    router.close()
  })
})
