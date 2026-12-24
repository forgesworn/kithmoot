import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import type { TrackRole } from '../../src/types.js'
import { ForwardedFleetwing } from './forwarded-fleetwing.js'
import { RtpFrameKeys } from './forwarded-rtp-frames.js'
import { RtpFrameWorker, type KeySlot, type RtpKeyStore, type ToFrameWorker } from './forwarded-rtp-keys.js'
import { initSync } from './vendor/fleetwing/forgesworn_sframe.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })
afterEach(() => { vi.useRealTimers() })
const id = (n: number) => n.toString(16).padStart(32, '0')
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

/** Two devices, each with its own worker, joined by copied messages. */
function pair() {
  const sks = [generateSecretKey(), generateSecretKey()], devices = sks.map(getPublicKey), digest = 'd'.repeat(64)
  const audience = { room: 'a'.repeat(64), call: id(1), epoch: 3, generation: id(2), members: devices.map((device, i) => ({ device, join: id(10 + i) })) }
  const tracks = devices.map((sender, i) => ({ mic: { sender, id: id(20 + i) }, camera: { sender, id: id(30 + i) } }))
  return devices.map((device, me) => {
    const failed = vi.fn(), sent: ToFrameWorker[] = []
    const inner = new RtpFrameKeys(message => { queueMicrotask(() => port.onmessage?.({ data: structuredClone(message) } as MessageEvent)) })
    const port = { postMessage(message: ToFrameWorker) {
      const copy = structuredClone(message)
      sent.push(copy)
      if (copy.type === 'module') queueMicrotask(() => port.onmessage?.({ data: { type: 'ready' } } as MessageEvent))
      else inner.receive(structuredClone(copy))
    }, terminate: vi.fn(), onmessage: undefined as ((event: MessageEvent) => void) | undefined }
    const worker = new RtpFrameWorker(port as unknown as Worker, {} as WebAssembly.Module, failed)
    const slots: KeySlot[] = devices.flatMap((sender, i) => (['mic', 'camera'] as const).map(role => ({ id: tracks[i][role].id, sender, role, local: i === me })))
    const keys: RtpKeyStore = worker.open({ digest, slots: slots as never })
    const group = new ForwardedFleetwing(audience, device, 'rtp', keys)
    /** Send frames through one slot as the browser would. */
    const through = (role: TrackRole, sender: string, frames: Uint8Array[]) => {
      const index = slots.findIndex(s => s.role === role && s.sender === sender), out: Uint8Array[] = []
      let feed!: ReadableStreamDefaultController
      const readable = new ReadableStream({ start(controller) { feed = controller } })
      const writable = new WritableStream({ write(frame: { data: ArrayBuffer }) { out.push(new Uint8Array(frame.data)) } })
      const done = inner.connect({ readable, writable, options: { index, digest, publication: slots[index].id, sending: slots[index].local } })
      return { out, done, async send(list = frames) { for (const data of list) feed.enqueue({ data: data.slice().buffer }); await settle(); await settle() } }
    }
    return { device, sk: sks[me], keys, group, worker, inner, failed, sent, through, slots, port, tracks: tracks[me], expected: tracks[1 - me], digest }
  })
}
const speech = (n: number) => new Uint8Array(40).fill(n)
async function granted() {
  const people = pair()
  const wraps = people.map(p => p.group.wrapGrants(p.tracks, p.sk))
  expect(people[0].keys.ready()).toBe(false)
  for (const [i, p] of people.entries()) expect(p.group.acceptWrapped(wraps[1 - i].get(p.device)!, p.sk, p.expected)).toBe(true)
  await settle()
  for (const p of people) expect(p.keys.ready()).toBe(true)
  return people
}

it('carries sealed speech and pictures between two workers, and only after approval', async () => {
  const [a, b] = await granted()
  const early = a.through('camera', a.device, [])
  // A sender without approval ends its audience rather than send anything.
  await early.send([speech(1)])
  expect(early.out).toEqual([])
  expect(a.keys.signal.aborted).toBe(true)
  expect(a.keys.ready()).toBe(false)
  // The next audience still needs this worker.
  expect(a.failed).not.toHaveBeenCalled()
  expect(a.port.terminate).not.toHaveBeenCalled()
  expect(b.keys.signal.aborted).toBe(false)
  const [c, d] = await granted()
  for (const p of [c, d]) p.keys.permit(60_000, Date.now() + 60_000)
  const out = c.through('mic', c.device, [speech(7), speech(8)])
  await settle()
  expect(c.worker.installed(c.digest)).toEqual([true, false, false, false])
  await out.send()
  expect(out.out).toHaveLength(2)
  expect(out.out[0]).not.toEqual(speech(7))
  const heard = d.through('mic', c.device, [])
  await heard.send(out.out)
  expect(heard.out).toEqual([speech(7), speech(8)])
  // A repeat, damage and somebody else's slot are all refused, and counted.
  await heard.send([out.out[0], out.out[1].map((v, i) => i === 30 ? v ^ 1 : v)])
  d.inner.report()
  await settle()
  const index = d.slots.findIndex(s => s.sender === c.device && s.role === 'mic')
  expect(d.worker.counts(d.digest)[index]).toEqual([2, 2])
  expect(heard.out).toHaveLength(2)
})

it('stops by its own clock when the page does not', async () => {
  const [a] = await granted()
  let at = 0, wall = 5000
  const inner = new RtpFrameKeys(() => {}, { now: () => wall, monotonic: () => at })
  for (const message of a.sent) if (message.type !== 'module') inner.receive(structuredClone(message))
  const out: unknown[] = []
  let feed!: ReadableStreamDefaultController
  void inner.connect({ readable: new ReadableStream({ start(c) { feed = c } }), writable: new WritableStream({ write(f) { out.push(f) } }),
    options: { index: 0, digest: a.digest, publication: a.slots[0].id, sending: true } })
  inner.receive({ type: 'permit', digest: a.digest, ms: 1000, expires: 6500 })
  feed.enqueue({ data: speech(1).buffer }); await settle()
  expect(out).toHaveLength(1)
  at = 999
  feed.enqueue({ data: speech(2).buffer }); await settle()
  expect(out).toHaveLength(2)
  at = 1000
  feed.enqueue({ data: speech(3).buffer }); await settle()
  expect(out).toHaveLength(2)
})

it.each([['after a sleep', 100, 6500], ['with an approval that waited', 0, 6000]])('stops at the fixed time %s', async (_, elapsed, when) => {
  const [a] = await granted()
  // Elapsed time may stand still while a computer sleeps.
  let at = 0, wall = 5000
  const inner = new RtpFrameKeys(() => {}, { now: () => wall, monotonic: () => at }), out: unknown[] = []
  for (const message of a.sent) if (message.type !== 'module') inner.receive(structuredClone(message))
  let feed!: ReadableStreamDefaultController
  void inner.connect({ readable: new ReadableStream({ start(c) { feed = c } }), writable: new WritableStream({ write(f) { out.push(f) } }),
    options: { index: 0, digest: a.digest, publication: a.slots[0].id, sending: true } })
  if (!elapsed) wall = when
  inner.receive({ type: 'permit', digest: a.digest, ms: 1000, expires: when })
  if (elapsed) { feed.enqueue({ data: speech(1).buffer }); await settle(); expect(out).toHaveLength(1); at = elapsed; wall = when }
  feed.enqueue({ data: speech(2).buffer }); await settle()
  expect(out).toHaveLength(elapsed ? 1 : 0)
})

it('hears each person as their keys arrive, and forgets half of an invalid grant', async () => {
  const [a, b] = pair()
  const wraps = [a, b].map(p => p.group.wrapGrants(p.tracks, p.sk))
  await settle()
  expect(a.keys.ready(true)).toBe(true)
  expect(a.keys.ready()).toBe(false)
  for (const p of [a, b]) p.keys.permit(60_000, Date.now() + 60_000)
  const out = b.through('mic', b.device, [speech(3)]), heard = a.through('mic', b.device, [])
  await out.send()
  await heard.send(out.out)
  expect(heard.out).toEqual([])
  expect(a.group.acceptWrapped(wraps[1].get(a.device)!, a.sk, { ...b.expected, ...a.expected, camera: { ...a.expected.camera, id: id(77) } })).toBe(false)
  await settle()
  await heard.send(out.out)
  expect(heard.out).toEqual([])
  expect(a.group.acceptWrapped(wraps[1].get(a.device)!, a.sk, a.expected)).toBe(true)
  await settle()
  expect(a.keys.ready()).toBe(true)
  expect(a.keys.signal.aborted).toBe(false)
  await heard.send(out.out)
  expect(heard.out).toEqual([speech(3)])
})

it('keeps nothing after an audience closes and never reopens it', async () => {
  const [a, b] = await granted()
  for (const p of [a, b]) p.keys.permit(60_000, Date.now() + 60_000)
  const out = a.through('mic', a.device, [speech(1)])
  await out.send()
  expect(out.out).toHaveLength(1)
  a.keys.close(); a.keys.close()
  expect(a.keys.ready()).toBe(false)
  await out.send([speech(2)]).catch(() => {})
  expect(out.out).toHaveLength(1)
  expect(a.failed).not.toHaveBeenCalled()
  expect(() => a.keys.receiver(b.tracks.mic, 'mic', [4, 1n, speech(1).slice(0, 32), speech(1).slice(0, 32), 3n, speech(1).slice(0, 16)], speech(1).slice(0, 32))).toThrow('Retired')
  // The worker itself refuses the same audience twice.
  a.worker.open({ digest: a.digest, slots: a.slots as never })
  await settle()
  expect(a.keys.ready()).toBe(false)
  b.worker.close()
  expect(b.port.terminate).toHaveBeenCalledOnce()
  expect(b.failed).not.toHaveBeenCalled()
  await expect(b.worker.ready).resolves.toBeUndefined()
})

it('ends one audience for a key it did not expect, and all media if the worker is lost', async () => {
  const [a, b] = pair()
  expect(SLOT_ORDER).toContain('screen')
  a.keys.receiver({ sender: b.device, id: id(99) }, 'screen', [4, 1n, new Uint8Array(32), new Uint8Array(32), 3n, new Uint8Array(16)], new Uint8Array(32))
  await settle()
  expect(a.keys.signal.aborted).toBe(true)
  expect(a.failed).not.toHaveBeenCalled()
  const next = a.worker.open({ digest: 'f'.repeat(64), slots: a.slots as never })
  ;(a.port as unknown as { onerror(): void }).onerror()
  expect(next.signal.aborted).toBe(true)
  expect(a.failed).toHaveBeenCalledOnce()
  expect(a.port.terminate).toHaveBeenCalledOnce()
  expect(() => a.worker.open({ digest: 'e'.repeat(64), slots: a.slots as never })).toThrow('stopped')
})
