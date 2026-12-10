export interface ProgrammeCaptureOptions {
  /** One authorised, live programme mix track. The caller owns it. */
  audio: MediaStreamTrack
  /** Optional, authorised composed video track. The caller owns it. */
  video?: MediaStreamTrack
  /** Abort on revocation, consumer failure or application teardown. */
  signal?: AbortSignal
  /** Fail capture if unread media exceeds this many bytes. Defaults to 8 MiB. */
  maxBufferedBytes?: number
}

const AUDIO_TYPES = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2']
const VIDEO_TYPES = ['video/webm;codecs=vp8,opus', 'video/mp4;codecs=avc1,mp4a.40.2']

/** An ordered, single-use container stream from the browser to a live encoder. */
export class ProgrammeCapture {
  readonly mimeType: string
  readonly stream: ReadableStream<Uint8Array>
  readonly #recorder: MediaRecorder
  readonly #controller: ReadableStreamDefaultController<Uint8Array>
  readonly #tracks: readonly MediaStreamTrack[]
  readonly #signal?: AbortSignal
  readonly #maxBufferedBytes: number
  readonly #queue: Blob[] = []
  #bufferedBytes = 0
  #wake?: () => void
  #stopping = false
  #stopped = false
  #finished = false

  constructor(options: ProgrammeCaptureOptions) {
    const { audio, video, signal, maxBufferedBytes = 8 * 1024 * 1024 } = options
    signal?.throwIfAborted()
    if (audio.kind !== 'audio' || audio.readyState !== 'live') {
      throw new TypeError('Programme capture requires a live audio track.')
    }
    if (video && (video.kind !== 'video' || video.readyState !== 'live')) {
      throw new TypeError('Programme capture requires a live video track when video is supplied.')
    }
    if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes <= 0) {
      throw new RangeError('Programme capture requires a positive buffer limit in bytes.')
    }
    const mimeType = typeof MediaRecorder !== 'undefined'
      ? (video ? VIDEO_TYPES : AUDIO_TYPES).find(type => MediaRecorder.isTypeSupported(type))
      : undefined
    if (!mimeType) throw new Error('This browser cannot encode the requested programme feed.')

    this.#signal = signal
    this.#maxBufferedBytes = maxBufferedBytes
    this.#tracks = video ? [audio, video] : [audio]
    this.#recorder = new MediaRecorder(new MediaStream([...this.#tracks]), {
      mimeType,
      audioBitsPerSecond: 192_000,
      ...(video ? { videoBitsPerSecond: 3_000_000 } : {}),
    })
    let controller!: ReadableStreamDefaultController<Uint8Array>
    this.stream = new ReadableStream<Uint8Array>({
      start: value => { controller = value },
      pull: () => this.#read(),
      cancel: () => this.#finish(),
    }, { highWaterMark: 0 })
    this.#controller = controller
    this.#recorder.addEventListener('dataavailable', this.#onData)
    this.#recorder.addEventListener('stop', this.#onStop)
    this.#recorder.addEventListener('error', this.#onError)
    this.#tracks.forEach(track => track.addEventListener('ended', this.#onTrackEnded))
    signal?.addEventListener('abort', this.#onAbort, { once: true })
    try {
      this.#recorder.start(250)
      this.mimeType = this.#recorder.mimeType || mimeType
    } catch (error) {
      this.#fail(error)
      throw error
    }
  }

  /** Finish encoding. The consumer must read through EOF to receive final bytes. */
  stop(): void {
    if (this.#finished || this.#stopping) return
    this.#stopping = true
    if (this.#recorder.state === 'inactive') return
    try {
      this.#recorder.stop()
    } catch (error) {
      this.#fail(error)
    }
  }

  readonly #onData = ({ data }: BlobEvent): void => {
    // Calling stop() on a source track does not dispatch its ended event.
    if (this.#tracks.some(track => track.readyState === 'ended')) {
      this.#onTrackEnded()
      return
    }
    if (!data.size) return
    // Pausing a recorder for a slow consumer would discard live programme time.
    if (data.size + this.#bufferedBytes > this.#maxBufferedBytes) {
      this.#fail(new Error('The programme consumer fell behind. Capture stopped.'))
      return
    }
    this.#queue.push(data)
    this.#bufferedBytes += data.size
    this.#notifyReader()
  }

  readonly #onStop = (): void => {
    if (!this.#stopping) {
      this.#fail(new Error('The browser stopped programme capture unexpectedly.'))
      return
    }
    this.#stopped = true
    this.#notifyReader()
  }

  readonly #onError = (event: Event): void => {
    this.#fail((event as ErrorEvent).error ?? new Error('The browser could not encode the programme feed.'))
  }

  readonly #onTrackEnded = (): void => {
    if (!this.#stopped) this.#fail(new Error('A programme media track ended. Capture stopped.'))
  }

  readonly #onAbort = (): void => { this.#fail(this.#signal?.reason) }

  async #read(): Promise<void> {
    if (this.#queue.length === 0 && !this.#stopped) {
      await new Promise<void>(resolve => { this.#wake = resolve })
    }
    if (this.#finished) return
    const blob = this.#queue.shift()
    if (!blob) {
      this.#finish()
      this.#controller.close()
      return
    }
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (this.#finished) return
      this.#bufferedBytes -= blob.size
      this.#controller.enqueue(bytes)
    } catch (error) {
      this.#fail(error)
    }
  }

  #notifyReader(): void {
    this.#wake?.()
    this.#wake = undefined
  }

  #fail(error: unknown): void {
    this.#finish()
    this.#controller.error(error)
  }

  #finish(): void {
    this.#finished = true
    this.#signal?.removeEventListener('abort', this.#onAbort)
    this.#tracks.forEach(track => track.removeEventListener('ended', this.#onTrackEnded))
    this.#recorder.removeEventListener('dataavailable', this.#onData)
    this.#recorder.removeEventListener('stop', this.#onStop)
    this.#recorder.removeEventListener('error', this.#onError)
    this.#queue.length = 0
    this.#bufferedBytes = 0
    this.#notifyReader()
    if (this.#recorder.state !== 'inactive') this.#recorder.stop()
  }
}
