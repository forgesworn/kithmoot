import { FrameReceiver, FrameSender } from './vendor/fleetwing/forgesworn_sframe.js'
import { transformCodecFrame } from './fleetwing-frames.js'
import { rtpFrameMetadata } from './forwarded-rtp.js'
import { SLOT_KINDS } from '../../src/peer-slots.js'
import type { FromFrameWorker, KeySlot, ToFrameWorker } from './forwarded-rtp-keys.js'
import { RtpFramePipes, type RtpFrameTransformer } from './forwarded-rtp-transforms.js'

type Audience = {
  controller: AbortController
  slots: readonly KeySlot[]
  ciphers: Map<number, FrameSender | FrameReceiver>
  counts: [number, number][]
  pipes: RtpFramePipes
  until: number
  expires: number
  timer?: ReturnType<typeof setTimeout>
}

/** The worker's side of RtpFrameWorker: which audience may use which key, and
 * until when. It trusts its own page and nobody else, and starts shut. */
export class RtpFrameKeys {
  readonly #audiences = new Map<string, Audience>()
  #seen = new Set<string>()
  constructor(private readonly post: (message: FromFrameWorker) => void, private readonly time = { now: () => Date.now(), monotonic: () => performance.now() }) {}

  receive(message: Exclude<ToFrameWorker, { type: 'module' }>): void {
    const { digest } = message
    if (message.type === 'open') return this.#open(digest, message.slots)
    const audience = this.#audiences.get(digest)
    // A message can cross with this audience's end. Its keys are gone.
    if (!audience) { if (message.type === 'key') wipe(message); return }
    if (message.type === 'close') return this.#close(digest)
    if (message.type === 'drop') {
      const index = audience.slots.findIndex(s => s.id === message.id)
      audience.ciphers.get(index)?.free()
      audience.ciphers.delete(index)
      this.post({ type: 'dropped', digest, index })
      return
    }
    if (message.type === 'permit') {
      // This message may have waited. Only the fixed time shows for how long.
      const ms = Math.min(300_000, message.ms, message.expires - this.time.now())
      if (!(ms > 0)) return this.#close(digest)
      audience.until = this.time.monotonic() + ms
      audience.expires = message.expires
      clearTimeout(audience.timer)
      audience.timer = setTimeout(() => this.#close(digest), ms)
      return
    }
    try {
      const index = audience.slots.findIndex(s => s.id === message.id && s.role === message.role)
      if (index < 0 || audience.ciphers.has(index)) throw Error('Unexpected frame key')
      const slot = audience.slots[index]
      audience.ciphers.set(index, slot.local ? FrameSender.signed(...message.key, message.other) : FrameReceiver.signed(...message.key, message.other))
      this.post({ type: 'keyed', digest, index })
    } catch { this.#fail(digest) } finally { wipe(message) }
  }
  #open(digest: string, slots: readonly KeySlot[]): void {
    if (this.#seen.has(digest)) return this.#fail(digest)
    this.#seen.add(digest)
    const controller = new AbortController(), ciphers: Audience['ciphers'] = new Map()
    const audience: Audience = { controller, slots, ciphers, counts: slots.map(() => [0, 0]), until: 0, expires: 0,
      pipes: new RtpFramePipes({
        signal: controller.signal, digest, slots,
        close: () => this.#fail(digest),
        transform: (sender, role) => {
          const index = slots.findIndex(s => s.sender === sender && s.role === role)
          if (slots[index]?.local !== false && !ciphers.has(index)) throw Error('Missing frame key')
          const video = SLOT_KINDS[role] === 'video', metadata = rtpFrameMetadata(role)
          return frame => {
            if (controller.signal.aborted || this.time.monotonic() >= audience.until || this.time.now() >= audience.expires) throw Error('No current approval')
            // Somebody else's key can still be on its way. Refuse their frames
            // until it arrives, and do not hold up anybody else's.
            const cipher = ciphers.get(index)
            if (!cipher) throw Error('Missing frame key')
            return transformCodecFrame(frame, video, metadata, cipher)
          }
        },
      }) }
    this.#audiences.set(digest, audience)
  }
  async connect(transformer: RtpFrameTransformer): Promise<void> {
    const { digest, index } = transformer.options, audience = this.#audiences.get(digest)
    // An encoder can start as its audience ends. Leave the stream unread.
    if (!audience) { if (!this.#seen.has(digest)) this.post({ type: 'failed' }); return }
    const count = audience.counts[index]
    const running = audience.pipes.connect(transformer, accepted => { count[accepted ? 0 : 1]++ })
    if (audience.pipes.installed(index)) this.post({ type: 'installed', digest, index })
    try { await running } catch { this.#fail(digest) }
  }
  report(): void {
    for (const [digest, { counts }] of this.#audiences) this.post({ type: 'frames', digest, counts: counts.map(([a, b]) => [a, b] as const) })
  }
  #fail(digest: string): void {
    const open = this.#audiences.has(digest)
    this.#close(digest)
    if (open) this.post({ type: 'failed', digest })
  }
  #close(digest: string): void {
    const audience = this.#audiences.get(digest)
    if (!audience) return
    this.#audiences.delete(digest)
    clearTimeout(audience.timer)
    audience.controller.abort()
    for (const cipher of audience.ciphers.values()) { try { cipher.free() } catch { /* Release the rest. */ } }
    audience.ciphers.clear()
  }
}
function wipe({ key, other }: Extract<ToFrameWorker, { type: 'key' }>): void { key[2].fill(0); other.fill(0) }
