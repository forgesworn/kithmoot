import { AUDIO_BATCH_HEADER_BYTES, AUDIO_BATCH_LENGTH_BYTES, AUDIO_BATCH_WAIT_MS, MAX_AUDIO_BATCH_BYTES,
  fitsAudioBatch, packAudioBatch } from './audio-batch.js'
import { inspectDatagram } from './wire.js'

export interface DatagramSender { send(bytes: Uint8Array, options?: { deadlineMs?: number }): boolean; close(): void }
interface PendingAudio { from: AttachedPeer; bytes: Uint8Array; deadlineMs: number }
interface AudioQueue { entries: PendingAudio[]; size: number }
interface AttachedPeer { id: string; link: DatagramSender; publications: Set<string>; subscriptions: Set<string>; paused?: Set<string>; hidden?: Set<string>; audio?: AudioQueue }
export type StageAudioBatchMs = 4 | 8 | 'adaptive'
// At twelve publishers a 20 ms microphone round can already require
// 132 deliveries. Measure the flush cost before adding any waiting time.
const MIN_STAGE_PUBLISHERS = 12
// Two slow flushes in one microphone period indicate sustained pressure.
const SLOW_FLUSH_MS = 2.5
const AUDIO_PERIOD_MS = 20
const RECOVERY_MS = 1000
const ID = /^[0-9a-f]{32}$/

/** A transport operator explicitly attaches authenticated links. This object
 * knows opaque routes only, has no room key API and writes no call logs. A
 * subscription is a bandwidth request, never proof of room membership. */
export class RealtimeForwarder {
  #peers = new Map<string, AttachedPeer>()
  #owners = new Map<string, string>()
  #publishers = 0
  #pendingAudio = new Set<AttachedPeer>()
  #audioTimer?: ReturnType<typeof setTimeout>
  #flushAt = Infinity
  #lastSlowFlush = -Infinity
  #busyUntil = -Infinity
  #closed = false
  #counters = { receivedDatagrams: 0, receivedBytes: 0, forwardedDatagrams: 0, forwardedBytes: 0, forwardedPackets: 0, audioWindows: 0, extendedAudioWindows: 0, rejected: 0, dropped: 0 }
  constructor(readonly maxPeers = 16, readonly now = () => performance.now(), readonly stageAudioBatchMs: StageAudioBatchMs = 'adaptive') {
    if (stageAudioBatchMs !== 'adaptive' && stageAudioBatchMs !== 4 && stageAudioBatchMs !== 8) throw new Error('Invalid stage audio batch duration')
    if (!Number.isSafeInteger(maxPeers) || maxPeers < 2 || maxPeers > 64) throw new Error('Invalid forwarding capacity')
  }
  attach(id: string, link: DatagramSender, publications: readonly string[], subscriptions: readonly string[], batchAudio = false): void {
    if (this.#closed || typeof id !== 'string' || id.length > 128 || id.length < 1 || this.#peers.has(id)
      || this.#peers.size >= this.maxPeers || publications.length > 4 || subscriptions.length > this.maxPeers * 4
      || [...publications, ...subscriptions].some(v => !ID.test(v)) || new Set(publications).size !== publications.length
      || publications.some(v => this.#owners.has(v))) throw new Error('Invalid forwarding attachment')
    const peer: AttachedPeer = { id, link, publications: new Set(publications), subscriptions: new Set(subscriptions) }
    if (batchAudio) peer.audio = { entries: [], size: AUDIO_BATCH_HEADER_BYTES }
    this.#peers.set(id, peer)
    if (peer.publications.size) this.#publishers++
    for (const publication of publications) this.#owners.set(publication, id)
  }
  /** Replace only this link's temporary video omissions. Invalid sets
   * leave the previous selection intact. */
  pauseVideo(id: string, publications: readonly string[]): boolean {
    const peer = this.#peers.get(id)
    if (!peer || publications.length > peer.subscriptions.size || publications.some(key => !peer.subscriptions.has(key))) return false
    peer.paused = publications.length ? new Set(publications) : undefined
    return true
  }
  /** A gallery selection persists independently of the short audio-pressure lease. */
  hideVideos(id: string, hidden: readonly string[]): boolean {
    const peer = this.#peers.get(id)
    if (!peer || hidden.length > peer.subscriptions.size || hidden.some(key => !peer.subscriptions.has(key))) return false
    peer.hidden = hidden.length ? new Set(hidden) : undefined
    return true
  }
  receive(id: string, bytes: Uint8Array): void {
    const from = this.#peers.get(id), meta = inspectDatagram(bytes)
    if (this.#closed || !from || !meta || !from.publications.has(meta.publication)) { this.#counters.rejected++; return }
    this.#counters.receivedDatagrams++; this.#counters.receivedBytes += bytes.length
    // Local residence deadline only. Sender clocks are neither trusted nor synchronised.
    const arrived = this.now()
    const deadlineMs = arrived + (meta.kind === 'audio' ? 80 : 200)
    // Native data channel callbacks can keep timers waiting for a whole
    // burst. Service an already due batch before starting another fanout.
    if (arrived >= this.#flushAt) {
      this.#flushPendingAudio()
      if (this.#peers.get(id) !== from) return
    }
    const batchable = meta.kind === 'audio' && meta.count === 1 && fitsAudioBatch(bytes)
    let pending: PendingAudio | undefined
    for (const peer of this.#peers.values()) {
      if (peer.id === id || !peer.subscriptions.has(meta.publication)) continue
      if (meta.kind === 'video' && (peer.paused?.has(meta.publication) || peer.hidden?.has(meta.publication))) continue
      if (peer.audio && batchable) {
        // A single owned copy can be retained by all subscribed queues.
        pending ??= { from, bytes: new Uint8Array(bytes), deadlineMs }
        this.#queueAudio(peer, peer.audio, pending, arrived)
      } else this.#send(peer, bytes, deadlineMs, 1, bytes.length)
    }
  }
  #queueAudio(peer: AttachedPeer, queue: AudioQueue, pending: PendingAudio, arrived: number): void {
    const size = pending.bytes.length + AUDIO_BATCH_LENGTH_BYTES
    if (queue.size + size > MAX_AUDIO_BATCH_BYTES) {
      this.#flushAudio(peer)
      if (this.#peers.get(peer.id) !== peer) { this.#counters.dropped++; return }
    }
    if (queue.entries.length === 0) this.#pendingAudio.add(peer)
    queue.entries.push(pending)
    queue.size += size
    if (this.#audioTimer === undefined) {
      // Give negotiated receivers up to 8 ms to share a channel message.
      // Never extend an open batch or move the expiry of its first datagram.
      const extended = this.#publishers >= MIN_STAGE_PUBLISHERS && (this.stageAudioBatchMs === 8
        || (this.stageAudioBatchMs === 'adaptive' && arrived < this.#busyUntil))
      const wait = extended ? 8 : AUDIO_BATCH_WAIT_MS
      this.#counters.audioWindows++
      if (extended) this.#counters.extendedAudioWindows++
      this.#flushAt = arrived + wait
      this.#audioTimer = setTimeout(() => this.#flushPendingAudio(), wait)
    }
  }
  #flushPendingAudio(): void {
    clearTimeout(this.#audioTimer)
    this.#audioTimer = undefined
    this.#flushAt = Infinity
    const peers = this.#pendingAudio
    this.#pendingAudio = new Set()
    const measure = this.stageAudioBatchMs === 'adaptive' && this.#publishers >= MIN_STAGE_PUBLISHERS
    const started = measure ? this.now() : 0
    for (const recipient of peers) this.#flushAudio(recipient)
    if (!measure || this.#publishers < MIN_STAGE_PUBLISHERS) return
    const end = this.now()
    if (end - started < SLOW_FLUSH_MS) return
    if (end - this.#lastSlowFlush <= AUDIO_PERIOD_MS) this.#busyUntil = end + RECOVERY_MS
    this.#lastSlowFlush = end
  }
  #flushAudio(peer: AttachedPeer): void {
    const queue = peer.audio
    if (!queue?.entries.length) return
    const entries = queue.entries
    queue.entries = []
    queue.size = AUDIO_BATCH_HEADER_BYTES
    const now = this.now()
    let deadline = Infinity, bytes = 0
    const live: Uint8Array[] = []
    for (const entry of entries) {
      if (entry.deadlineMs <= now || this.#peers.get(entry.from.id) !== entry.from) { this.#counters.dropped++; continue }
      deadline = Math.min(deadline, entry.deadlineMs)
      bytes += entry.bytes.length
      live.push(entry.bytes)
    }
    if (live.length) this.#send(peer, live.length === 1 ? live[0] : packAudioBatch(live), deadline, live.length, bytes)
  }
  #send(peer: AttachedPeer, bytes: Uint8Array, deadlineMs: number, datagrams: number, logicalBytes: number): void {
    try {
      if (peer.link.send(bytes, { deadlineMs })) {
        this.#counters.forwardedDatagrams += datagrams
        this.#counters.forwardedBytes += logicalBytes
        this.#counters.forwardedPackets++
      } else this.#counters.dropped += datagrams
    } catch {
      this.#counters.dropped += datagrams
      if (this.#peers.get(peer.id) === peer) this.detach(peer.id)
    }
  }
  detach(id: string): void {
    const peer = this.#peers.get(id)
    if (!peer) return
    this.#peers.delete(id)
    if (peer.publications.size && --this.#publishers < MIN_STAGE_PUBLISHERS) {
      this.#lastSlowFlush = this.#busyUntil = -Infinity
    }
    if (peer.audio) {
      this.#counters.dropped += peer.audio.entries.length
      peer.audio.entries = []
      this.#pendingAudio.delete(peer)
    }
    if (this.#pendingAudio.size === 0) {
      clearTimeout(this.#audioTimer)
      this.#audioTimer = undefined
      this.#flushAt = Infinity
    }
    for (const publication of peer.publications) this.#owners.delete(publication)
    try { peer.link.close() } catch { /* One failed transport cannot retain the other peers. */ }
  }
  snapshot() {
    return { peers: this.#peers.size, routes: this.#owners.size, ...this.#counters }
  }
  close(): void { this.#closed = true; for (const id of [...this.#peers.keys()]) this.detach(id) }
}
