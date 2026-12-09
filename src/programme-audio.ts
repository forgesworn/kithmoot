import { loadProgrammeWorklet, StudioStrip, type StudioAudioSettings } from './programme-audio-strip.js'

export type { StudioAudioSettings } from './programme-audio-strip.js'

export interface ProgrammeAudioOptions {
  /** Same-origin URL of the matching bundled voice worklet. Omit for a plain sum. */
  processing?: { workletUrl: string; onFailure: (reason: string) => void }
  /** Hold the mix silent until a renewable permission deadline reaches the audio thread. */
  permission?: { workletUrl: string; onFailure: (reason: string) => void }
  /** The graph owns the context returned by this factory. */
  createContext?: () => AudioContext
}

/** A live stereo mix of audio tracks already authorised by the caller. */
export class ProgrammeAudio {
  readonly stream: MediaStream
  readonly #context: AudioContext
  readonly #destination: MediaStreamAudioDestinationNode
  readonly #output: AudioNode
  readonly #sources = new Map<MediaStreamTrack, { source: MediaStreamAudioSourceNode; strip?: StudioStrip }>()
  readonly #processing?: ProgrammeAudioOptions['processing']
  readonly #master?: StudioStrip
  readonly #peakCeiling?: WaveShaperNode
  readonly #permissionReady?: Promise<void>
  #permissionGate?: AudioWorkletNode
  #closed = false

  constructor(options: ProgrammeAudioOptions = {}) {
    this.#processing = options.processing
    this.#context = options.createContext?.() ?? new AudioContext()
    let destination: MediaStreamAudioDestinationNode | undefined
    try {
      this.#destination = destination = this.#context.createMediaStreamDestination()
      this.stream = destination.stream
      const output = options.permission ? this.#context.createGain() : destination
      this.#output = output
      if (options.permission) {
        const { workletUrl, onFailure } = options.permission
        this.#permissionReady = Promise.resolve().then(() => loadProgrammeWorklet(this.#context, workletUrl)).then(() => {
          if (this.#closed) return
          const gate = this.#permissionGate = new AudioWorkletNode(this.#context, 'kithmoot-programme-permission', { outputChannelCount: [2] })
          gate.onprocessorerror = () => onFailure('the programme permission processor stopped')
          gate.port.onmessage = () => onFailure('the programme audio permission ended')
          output.connect(gate).connect(this.#destination)
        })
        void this.#permissionReady.catch(() => {})
      }
      if (this.#processing) {
        const { workletUrl, onFailure } = this.#processing
        this.#master = new StudioStrip(this.#context, workletUrl, () => onFailure('the programme audio processor stopped'))
        this.#peakCeiling = this.#context.createWaveShaper()
        this.#peakCeiling.curve = Float32Array.from({ length: 1025 }, (_, i) => {
          const input = (i - 512) / 512
          const magnitude = Math.abs(input)
          // A soft knee from -3 dBFS to a sample peak ceiling of -1 dBFS.
          const knee = 0.708, ceiling = 10 ** (-1 / 20)
          return magnitude <= knee ? input : Math.sign(input) *
            (knee + (ceiling - knee) * Math.tanh((magnitude - knee) / (ceiling - knee)))
        })
        this.#master.output.connect(this.#peakCeiling).connect(output)
      }
      // Keep the output clock running even when there are no input tracks.
      const silence = this.#context.createConstantSource()
      silence.offset.value = 0
      silence.connect(destination)
      silence.start()
    } catch (error) {
      destination?.stream.getTracks().forEach(track => track.stop())
      void this.#context.close().catch(() => {})
      throw error
    }
  }

  get processed(): boolean { return this.#master !== undefined }

  /** Resume from the owning application's user gesture. */
  async resume(): Promise<void> {
    if (!this.#closed && this.#context.state !== 'running') await this.#context.resume()
    await this.#permissionReady
  }

  permitOutputUntil(deadline: number): void {
    this.#permissionGate?.port.postMessage(deadline)
  }

  /** Replace the authorised input set, keeping the same output track. Settings
   * apply when processing is enabled. Removing a track leaves its owner intact. */
  setTracks(tracks: ReadonlyMap<MediaStreamTrack, StudioAudioSettings | undefined>, master?: StudioAudioSettings): void {
    if (this.#closed) return
    const want = new Map([...tracks].filter(([track]) => track.kind === 'audio' && track.readyState === 'live'))
    this.#master?.configure(master)
    for (const [track, route] of this.#sources) {
      if (want.has(track)) continue
      route.source.disconnect()
      route.strip?.close()
      this.#sources.delete(track)
    }
    for (const [track, settings] of want) {
      const held = this.#sources.get(track)
      if (held) { held.strip?.configure(settings); continue }
      let source: MediaStreamAudioSourceNode | undefined
      let strip: StudioStrip | undefined
      try {
        source = this.#context.createMediaStreamSource(new MediaStream([track]))
        if (this.#master && this.#processing) {
          const { workletUrl, onFailure } = this.#processing
          strip = new StudioStrip(this.#context, workletUrl, () => onFailure('a programme channel processor stopped'))
          strip.configure(settings)
          source.connect(strip.input)
          strip.output.connect(this.#master.input)
        } else source.connect(this.#output)
        this.#sources.set(track, { source, strip })
      } catch {
        source?.disconnect()
        strip?.close()
        this.#processing?.onFailure('a programme channel could not open')
        if (this.#closed) return
      }
    }
  }

  /** Stop the owned output immediately and release this graph's audio context. */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.stream.getTracks().forEach(track => track.stop())
    for (const route of this.#sources.values()) {
      route.source.disconnect()
      route.strip?.close()
    }
    this.#sources.clear()
    this.#master?.close()
    this.#peakCeiling?.disconnect()
    this.#permissionGate?.disconnect()
    this.#permissionGate?.port.close()
    void this.#context.close().catch(() => {})
  }
}
