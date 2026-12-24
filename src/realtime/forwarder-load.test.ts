import { expect, it, vi } from 'vitest'
import { unpackAudioBatch } from './audio-batch.js'
import { RealtimeForwarder } from './forwarder.js'
import { FrameSealer, fragmentPacket, inspectDatagram } from './wire.js'

// A deterministic service-cost model, independent of test machine speed.
// Microphones and cameras plus two shared screens with audio. The
// producer sees every camera, other listeners see four plus both shares.
function stage(count: number) {
  const frames: { publisher: string; packet: Uint8Array; at: number }[] = []
  const subscriptions = Array.from({ length: count }, () => new Set<string>())
  const publications = subscriptions.map((_, i) => {
    const ids: string[] = []
    for (const kind of ['audio', 'video'] as const) {
      for (const screen of [false, true]) {
        if (screen && i !== 0 && i !== count - 1) continue
        const id = (4 * i + ids.length).toString(16).padStart(32, '0')
        ids.push(id)
        subscriptions.forEach((routes, j) => {
          if (i !== j && (kind === 'audio' || screen || j === 1 || (i - j + count) % count <= 4)) routes.add(id)
        })
        const encoder = new FrameSealer({ id, sender: 'ab'.repeat(32) }, new Uint8Array(32))
        const hz = kind === 'audio' ? 50 : 12
        const data = new Uint8Array(kind === 'audio' ? 60 : 800)
        for (let k = 0; k < hz * 4; k++) {
          const at = (k + (i + Number(screen) / 2) / count) * 1000 / hz
          const { packet } = encoder.seal({ kind, type: 'key', timestampUs: Math.round(at * 1000),
            durationUs: Math.round(1e6 / hz), data })
          frames.push({ publisher: String(i), packet: fragmentPacket(packet)[0], at })
        }
        encoder.close()
      }
    }
    return ids
  })
  return { frames: frames.sort((a, b) => a.at - b.at), publications, subscriptions }
}

function simulate({ frames, publications, subscriptions }: ReturnType<typeof stage>, sendMs: number, policy: 'adaptive' | 4) {
  let now = 0, lag = 0, expiry = Infinity
  let fire: (() => void) | undefined
  const router = new RealtimeForwarder(publications.length, () => now, policy)
  // The timer runs in the next idle gap. Until then only an incoming
  // datagram can service a due batch. No test-runner timers are needed.
  vi.stubGlobal('setTimeout', (callback: () => void, ms: number) => {
    if (fire) throw new Error('Overlapping audio timers')
    fire = callback
    expiry = now + ms
    return 1
  })
  vi.stubGlobal('clearTimeout', () => { fire = undefined; expiry = Infinity })
  const seen = subscriptions.map(() => new Set<string>())
  try {
    publications.forEach((ids, i) => router.attach(String(i), {
      close() {},
      send(bytes, options) {
        if (options?.deadlineMs === undefined || now >= options.deadlineMs) return false
        for (const packet of unpackAudioBatch(bytes) ?? [bytes]) {
          const meta = inspectDatagram(packet)!
          if (!subscriptions[i].has(meta.publication)) return false
          seen[i].add(meta.publication + '/' + meta.sequence)
        }
        now += sendMs
        return true
      },
    }, ids, [...subscriptions[i]], true))
    for (const { at, publisher, packet } of frames) {
      if (expiry <= at && now <= at) { now = Math.max(now, expiry); fire?.() }
      now = Math.max(at, now)
      lag = Math.max(lag, now - at)
      router.receive(publisher, packet)
    }
    if (fire) { now = Math.max(now, expiry); fire() }
  } finally {
    router.close()
    vi.unstubAllGlobals()
  }
  return { ...router.snapshot(), lag, unique: seen.reduce((n, received) => n + received.size, 0) }
}

it.each([
  { count: 12, sendMs: 0.30 },
  { count: 16, sendMs: 0.22 },
  { count: 32, sendMs: 0.08 },
])('keeps up with $count publishers when sends consume $sendMs ms and callbacks delay timers', ({ count, sendMs }) => {
  const fixture = stage(count)
  const result = simulate(fixture, sendMs, 'adaptive')
  // Four seconds at 50 Hz per audio path and 12 Hz per video path.
  // The full gallery adds count - 1 cameras and each other listener has four.
  const deliveries = 4 * (count - 1) * ((count + 2) * 50 + (1 + 4 + 2) * 12)
  expect(result).toMatchObject({ rejected: 0, dropped: 0, forwardedDatagrams: deliveries, unique: deliveries })
  expect(result.lag).toBeLessThan(20)
  const fixed = simulate(fixture, sendMs, 4)
  expect(fixed.unique).toBe(deliveries)
  expect(result.extendedAudioWindows).toBeGreaterThan(0)
  expect(result.forwardedPackets).toBeLessThan(fixed.forwardedPackets)
  expect(result.lag).toBeLessThan(fixed.lag)
}, 30_000)
