import { ed25519 } from '@noble/curves/ed25519.js'
import type { TrackRole } from '../../src/types.js'
import type { FrameKey, FrameKeys } from './forwarded-fleetwing.js'
import type { RtpEndpointSlot } from './forwarded-rtp-layout.js'

/** One approved audience's keys, away from the thread that admits it. */
export interface RtpKeyStore extends FrameKeys {
  /** Every key handed over so far is in use, and there is one for each slot. */
  ready(): boolean
  /** The forwarder's answer is verified, or the approval renewed. Frames may
   * pass for this long and no longer, whatever this thread is doing. */
  permit(ms: number): void
  /** Repeat safely. Nothing passes afterwards. */
  close(): void
}
export type OpenRtpKeys = (audience: { digest: string; slots: readonly RtpEndpointSlot[] }) => RtpKeyStore

export type KeySlot = Pick<RtpEndpointSlot, 'id' | 'sender' | 'role' | 'local'>
export type ToFrameWorker =
  | { type: 'module'; module: WebAssembly.Module }
  | { type: 'open'; digest: string; slots: readonly KeySlot[] }
  | { type: 'key'; digest: string; id: string; role: TrackRole; key: FrameKey; other: Uint8Array }
  | { type: 'permit'; digest: string; ms: number }
  | { type: 'close'; digest: string }
export type FromFrameWorker =
  | { type: 'ready' }
  | { type: 'keyed' | 'installed'; digest: string; index: number }
  | { type: 'failed'; digest?: string }
  | { type: 'frames'; digest: string; counts: readonly (readonly [accepted: number, rejected: number])[] }

type Audience = { slots: readonly KeySlot[]; keyed: Set<number>; installed: Set<number>; counts: readonly (readonly [number, number])[] }

/** The page's end of the worker that seals and opens every frame. Any fault
 * in it ends all media here. There is no unprotected path to fall back to. */
export class RtpFrameWorker {
  readonly #audiences = new Map<string, Audience>()
  readonly ready: Promise<void>
  #closed = false
  #fail!: (error: Error) => void

  constructor(readonly worker: Worker, module: WebAssembly.Module, private readonly failed: () => void) {
    let done!: () => void
    this.ready = new Promise((resolve, reject) => { done = resolve; this.#fail = reject })
    this.ready.catch(() => {})
    const stop = () => { const ended = this.#closed; this.close(); if (!ended) this.failed() }
    worker.onerror = worker.onmessageerror = stop
    worker.onmessage = ({ data }: MessageEvent<FromFrameWorker>) => {
      if (data.type === 'ready') return done()
      if (data.type === 'failed' && (!data.digest || this.#audiences.has(data.digest))) return stop()
      const audience = data.digest && this.#audiences.get(data.digest)
      if (!audience) return
      if (data.type === 'keyed') audience.keyed.add(data.index)
      if (data.type === 'installed') audience.installed.add(data.index)
      if (data.type === 'frames') audience.counts = data.counts
    }
    this.#send({ type: 'module', module })
  }
  #send(message: ToFrameWorker): void {
    if (this.#closed) throw Error('Frame protection stopped')
    this.worker.postMessage(message)
  }
  installed(digest: string): readonly boolean[] {
    const audience = this.#audiences.get(digest)
    return audience ? audience.slots.map((_, i) => audience.installed.has(i)) : []
  }
  /** Frames that passed and frames refused, by slot, as last reported. */
  counts(digest: string): Audience['counts'] { return this.#audiences.get(digest)?.counts ?? [] }

  readonly open: OpenRtpKeys = ({ digest, slots }) => {
    if (this.#audiences.has(digest)) throw Error('Audience already open')
    const rows = slots.map(({ id, sender, role, local }) => ({ id, sender, role, local }))
    this.#send({ type: 'open', digest, slots: rows })
    const audience: Audience = { slots: rows, keyed: new Set(), installed: new Set(), counts: [] }
    this.#audiences.set(digest, audience)
    const store = (id: string, role: TrackRole, key: FrameKey, other: Uint8Array) => {
      if (this.#audiences.get(digest) !== audience) throw Error('Retired frame keys')
      this.#send({ type: 'key', digest, id, role, key, other })
    }
    // The worker drops keys only with their whole audience. A partly accepted
    // grant leaves a slot unready, and the audience then never starts.
    const free = () => {}
    return {
      sender: (pub, role, key, seed) => {
        const verificationKey = ed25519.getPublicKey(seed)
        store(pub.id, role, key, seed)
        return { verificationKey, free }
      },
      receiver: (pub, role, key, verificationKey) => { store(pub.id, role, key, verificationKey); return { free } },
      ready: () => !this.#closed && this.#audiences.get(digest) === audience && audience.keyed.size === rows.length,
      permit: ms => { if (this.#audiences.get(digest) === audience) this.#send({ type: 'permit', digest, ms }) },
      close: () => {
        if (this.#audiences.get(digest) !== audience) return
        this.#audiences.delete(digest)
        if (!this.#closed) this.#send({ type: 'close', digest })
      },
    }
  }
  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#audiences.clear()
    this.#fail(Error('Frame protection stopped'))
    this.worker.terminate()
  }
}
