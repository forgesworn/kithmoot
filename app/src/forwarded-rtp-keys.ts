import { ed25519 } from '@noble/curves/ed25519.js'
import type { TrackRole } from '../../src/types.js'
import type { FrameKey, FrameKeys } from './forwarded-fleetwing.js'
import type { RtpEndpointSlot } from './forwarded-rtp-layout.js'

/** One approved audience's keys, away from the thread that admits it. */
export interface RtpKeyStore extends FrameKeys {
  /** Aborts if these keys can no longer be used. Only this audience ends,
   * unless the whole worker was lost. */
  readonly signal: AbortSignal
  /** Every slot's key is in use, or with `own` every slot this device sends. */
  ready(own?: boolean): boolean
  /** Called each time another key comes into use. */
  watch(changed: () => void): void
  /** The forwarder's answer is verified, or the approval renewed. Frames may
   * pass until then and no longer, whatever this thread is doing. The first
   * clock can stop while a computer sleeps and the second can be changed, so
   * the worker checks both. */
  permit(ms: number, expires: number): void
  /** Repeat safely. Nothing passes afterwards. */
  close(): void
}
export type OpenRtpKeys = (audience: { digest: string; slots: readonly RtpEndpointSlot[] }) => RtpKeyStore

export type KeySlot = Pick<RtpEndpointSlot, 'id' | 'sender' | 'role' | 'local'>
export type ToFrameWorker =
  | { type: 'module'; module: WebAssembly.Module }
  | { type: 'open'; digest: string; slots: readonly KeySlot[] }
  | { type: 'key'; digest: string; id: string; role: TrackRole; key: FrameKey; other: Uint8Array }
  | { type: 'drop'; digest: string; id: string }
  | { type: 'permit'; digest: string; ms: number; expires: number }
  | { type: 'close'; digest: string }
export type FromFrameWorker =
  | { type: 'ready' }
  | { type: 'keyed' | 'dropped' | 'installed'; digest: string; index: number }
  | { type: 'failed'; digest?: string }
  | { type: 'frames'; digest: string; counts: readonly (readonly [accepted: number, rejected: number])[] }

type Audience = { control: AbortController; changed: () => void; slots: readonly KeySlot[]; keyed: Set<number>; installed: Set<number>; counts: readonly (readonly [number, number])[] }

/** The page's end of the worker that seals and opens every frame. A fault in
 * one audience ends that audience, and losing the worker ends them all. There
 * is no unprotected path to fall back to. */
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
      if (data.type === 'failed' && !data.digest) return stop()
      const audience = data.digest && this.#audiences.get(data.digest)
      if (!audience) return
      if (data.type === 'failed') { this.#audiences.delete(data.digest!); audience.control.abort(); return }
      if (data.type === 'keyed') { audience.keyed.add(data.index); audience.changed() }
      if (data.type === 'dropped') audience.keyed.delete(data.index)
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
    const audience: Audience = { control: new AbortController(), changed: () => {}, slots: rows, keyed: new Set(), installed: new Set(), counts: [] }
    this.#audiences.set(digest, audience)
    const store = (id: string, role: TrackRole, key: FrameKey, other: Uint8Array) => {
      if (this.#audiences.get(digest) !== audience) throw Error('Retired frame keys')
      this.#send({ type: 'key', digest, id, role, key, other })
    }
    // Somebody's grant can prove invalid after its first key was handed over.
    const drop = (id: string) => () => {
      if (this.#audiences.get(digest) !== audience) return
      audience.keyed.delete(rows.findIndex(row => row.id === id))
      this.#send({ type: 'drop', digest, id })
    }
    return {
      signal: audience.control.signal,
      watch: changed => { audience.changed = changed },
      sender: (pub, role, key, seed) => {
        const verificationKey = ed25519.getPublicKey(seed)
        store(pub.id, role, key, seed)
        return { verificationKey, free: drop(pub.id) }
      },
      receiver: (pub, role, key, verificationKey) => { store(pub.id, role, key, verificationKey); return { free: drop(pub.id) } },
      ready: own => !this.#closed && this.#audiences.get(digest) === audience && rows.every((slot, i) => audience.keyed.has(i) || own === true && !slot.local),
      permit: (ms, expires) => { if (this.#audiences.get(digest) === audience) this.#send({ type: 'permit', digest, ms, expires }) },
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
    const open = [...this.#audiences.values()]
    this.#audiences.clear()
    for (const { control } of open) control.abort()
    this.#fail(Error('Frame protection stopped'))
    this.worker.terminate()
  }
}
