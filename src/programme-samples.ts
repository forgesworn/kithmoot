import { SAMPLE_HEADER, SAMPLE_LIMIT, SAPFLOW_SAMPLES } from './programme-wire.js'

// Chromium exposes these processors on the window. Fail before connecting
// if the browser only supports them inside a worker.
type Processor = new <T>(init: { track: MediaStreamTrack; maxBufferSize: number }) => { readable: ReadableStream<T> }

/** Encode the authorised mix once, even when sending two pictures. Each
 * record is kind, timestamp in ms and length (two big-endian u32s), then
 * an AAC or AVC configuration or access unit. No provider data enters here. */
export class ProgrammeSamples {
  readonly mimeType = SAPFLOW_SAMPLES
  readonly stream: ReadableStream<Uint8Array>
  readonly #audio: AudioEncoder
  readonly #pictures: VideoEncoder[] = []
  readonly #sound: ReadableStreamDefaultReader<AudioData>
  readonly #frames: ReadableStreamDefaultReader<VideoFrame>
  readonly #signal: AbortSignal
  readonly #controller: ReadableStreamDefaultController<Uint8Array>
  readonly #tracks: MediaStreamTrack[]
  readonly #start = performance.now()
  #audioOffset = 0
  readonly #keyframeUs: number
  #stopped = false
  #closed = false

  constructor({ audio, video, signal, low, keyframeSeconds = 1 }: {
    audio: MediaStreamTrack; video: MediaStreamTrack; signal: AbortSignal; low: boolean; keyframeSeconds?: 1 | 2
  }) {
    signal.throwIfAborted()
    const Processor = (globalThis as typeof globalThis & { MediaStreamTrackProcessor?: Processor }).MediaStreamTrackProcessor
    if (!Processor || typeof AudioEncoder === 'undefined' || typeof VideoEncoder === 'undefined') {
      throw new Error('This receiver needs a browser with H.264 and AAC encoding. Try Chrome on a Mac.')
    }
    this.#tracks = [audio, video]
    if (audio.kind !== 'audio' || video.kind !== 'video' || this.#tracks.some(t => t.readyState !== 'live')) {
      throw new Error('The programme needs live sound and video.')
    }
    this.#signal = signal
    this.#keyframeUs = keyframeSeconds * 1_000_000
    let controller!: ReadableStreamDefaultController<Uint8Array>
    this.stream = new ReadableStream<Uint8Array>({
      start: c => { controller = c },
      cancel: () => this.#close(),
    }, new ByteLengthQueuingStrategy({ highWaterMark: 8 * 1024 * 1024 }))
    this.#controller = controller
    try {
      this.#sound = new Processor<AudioData>({ track: audio, maxBufferSize: 32 }).readable.getReader()
      this.#frames = new Processor<VideoFrame>({ track: video, maxBufferSize: 2 }).readable.getReader()
      this.#audio = new AudioEncoder({ output: this.#output(0), error: this.#codecError })
      for (const small of low ? [false, true] : [false]) {
        const encoder = new VideoEncoder({ output: this.#output(small ? 5 : 2), error: this.#codecError })
        this.#pictures.push(encoder)
        encoder.configure({
          codec: 'avc1.42001f', avc: { format: 'avc' }, latencyMode: 'realtime', framerate: 30,
          width: small ? 640 : 1280, height: small ? 360 : 720, bitrate: small ? 500_000 : 3_000_000,
        })
      }
      signal.addEventListener('abort', this.#aborted, { once: true })
      for (const track of this.#tracks) track.addEventListener('ended', this.#ended)
      void this.#encode().catch(this.#fail)
    } catch (error) {
      this.#close()
      throw error
    }
  }

  #output(kind: 0 | 2 | 5) {
    // Audio and canvas clocks can have different origins. Retain source
    // spacing, with the first capture on each clock aligned at input.
    return (chunk: EncodedAudioChunk | EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata | EncodedAudioChunkMetadata) => {
      if (this.#closed) return
      try {
        const ms = Math.round((chunk.timestamp - (kind === 0 ? this.#audioOffset : 0)) / 1000)
        const description = metadata?.decoderConfig?.description
        if (description) {
          const bytes = ArrayBuffer.isView(description)
            ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
            : new Uint8Array(description)
          this.#write(kind, ms, bytes.length, dest => dest.set(bytes))
        }
        this.#write(kind === 0 ? 1 : kind + (chunk.type === 'key' ? 1 : 2), ms, chunk.byteLength, dest => chunk.copyTo(dest))
      } catch (error) { this.#fail(error) }
    }
  }

  #write(kind: number, ms: number, size: number, copy: (dest: Uint8Array<ArrayBuffer>) => void): void {
    this.#signal.throwIfAborted()
    if (ms < 0 || ms > 0xffffffff || !size || size > SAMPLE_LIMIT ||
        size + SAMPLE_HEADER > (this.#controller.desiredSize ?? 0)) {
      throw new Error('The programme encoder exceeded its live buffer.')
    }
    const record = new Uint8Array(SAMPLE_HEADER + size)
    const header = new DataView(record.buffer)
    header.setUint8(0, kind)
    header.setUint32(1, ms)
    header.setUint32(5, size)
    copy(record.subarray(SAMPLE_HEADER))
    this.#controller.enqueue(record)
  }

  async #encode(): Promise<void> {
    await Promise.all([this.#readAudio(), this.#readVideo()])
    if (this.#closed) return
    await Promise.all([this.#audio.flush(), ...this.#pictures.map(v => v.flush())])
    if (!this.#closed) {
      this.#controller.close()
      this.#close()
    }
  }

  async #readAudio(): Promise<void> {
    while (!this.#stopped && !this.#closed) {
      const { value, done } = await this.#sound.read()
      if (done) { if (!this.#stopped) this.#ended(); return }
      try {
        if (this.#stopped || this.#closed) return
        if (this.#audio.state === 'unconfigured') {
          this.#audioOffset = value.timestamp - Math.round((performance.now() - this.#start) * 1000)
          this.#audio.configure({ codec: 'mp4a.40.2', sampleRate: value.sampleRate,
            numberOfChannels: value.numberOfChannels, bitrate: 192_000 })
        }
        if (this.#audio.encodeQueueSize > 32) throw new Error('Programme audio encoding fell behind.')
        this.#audio.encode(value)
      } finally { value.close() }
    }
  }

  async #readVideo(): Promise<void> {
    let offset: number | undefined
    let lastKey = -Infinity
    while (!this.#stopped && !this.#closed) {
      const { value, done } = await this.#frames.read()
      if (done) { if (!this.#stopped) this.#ended(); return }
      try {
        if (this.#stopped || this.#closed) return
        if (this.#pictures.some(v => v.encodeQueueSize > 3)) continue
        offset ??= value.timestamp - Math.round((performance.now() - this.#start) * 1000)
        const frame = new VideoFrame(value, { timestamp: value.timestamp - offset })
        try {
          const keyFrame = frame.timestamp - lastKey >= this.#keyframeUs
          if (keyFrame) lastKey = frame.timestamp
          for (const encoder of this.#pictures) encoder.encode(frame, { keyFrame })
        } finally { frame.close() }
      } finally { value.close() }
    }
  }

  stop(): void {
    if (this.#closed || this.#stopped) return
    this.#stopped = true
    this.#cancel()
  }

  #cancel(): void {
    void this.#sound?.cancel().catch(() => {})
    void this.#frames?.cancel().catch(() => {})
  }

  #close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#signal.removeEventListener('abort', this.#aborted)
    for (const track of this.#tracks) track.removeEventListener('ended', this.#ended)
    this.#cancel()
    for (const encoder of [this.#audio, ...this.#pictures]) if (encoder && encoder.state !== 'closed') encoder.close()
  }

  readonly #codecError = (error: DOMException) => this.#fail(error.name === 'NotSupportedError'
    ? new Error('This browser cannot encode the Sapflow feed. Try Chrome on a Mac or ask for a standard receiver ticket.')
    : error)
  readonly #aborted = () => this.#fail(this.#signal.reason)
  readonly #ended = () => this.#fail(new Error('A programme track ended.'))
  readonly #fail = (error: unknown) => {
    if (this.#closed) return
    this.#controller.error(error)
    this.#close()
  }
}
