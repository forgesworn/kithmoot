import { MIX_CONTROLS, type CallStudioState, type StudioSource } from '../../src/call-studio.js'
import { VOICE_PRESETS } from '../../src/voice-effects.js'
import { isNoiseGateThreshold } from '../../src/noise-gate.js'

export interface StudioAudioSettings {
  gain: number
  gate: number
  low: number
  mid: number
  high: number
  compressor: number
  mute: number
}

export function studioAudioSettings(state: CallStudioState | undefined, source: StudioSource): StudioAudioSettings | undefined {
  if (!state) return undefined
  const settings = {
    gain: state.get(source, 'gain'), gate: state.get(source, 'gate'),
    low: state.get(source, 'low'), mid: state.get(source, 'mid'), high: state.get(source, 'high'),
    compressor: state.get(source, 'compressor'), mute: state.get(source, 'mute'),
  }
  return Object.entries(settings).some(([key, value]) => value !== MIX_CONTROLS[key as keyof StudioAudioSettings].initial)
    ? settings : undefined
}

const loaded = new WeakMap<AudioContext, Promise<void>>()
function loadWorklet(context: AudioContext): Promise<void> {
  let pending = loaded.get(context)
  if (!pending) {
    pending = context.audioWorklet.addModule(`${import.meta.env.BASE_URL}voice-worklet.js`)
    loaded.set(context, pending)
  }
  return pending
}

export const STUDIO_EQ = {
  low: { type: 'lowshelf', frequency: 150, label: '150 Hz' },
  mid: { type: 'peaking', frequency: 1100, label: '1.1 kHz' },
  high: { type: 'highshelf', frequency: 4500, label: '4.5 kHz' },
} as const
export type StudioEqBand = keyof typeof STUDIO_EQ
export const STUDIO_EQ_BANDS: StudioEqBand[] = ['low', 'mid', 'high']

export function createStudioEqBand(context: BaseAudioContext, band: StudioEqBand): BiquadFilterNode {
  const filter = context.createBiquadFilter()
  const spec = STUDIO_EQ[band]
  filter.type = spec.type
  filter.frequency.value = spec.frequency
  return filter
}

/** DSP routing is local to each output. Local headphone gain stays downstream
 * from this strip and is never used as the programme fader. */
export class StudioStrip {
  readonly input: GainNode
  readonly output: GainNode
  readonly #low: BiquadFilterNode
  readonly #mid: BiquadFilterNode
  readonly #high: BiquadFilterNode
  readonly #compressor: DynamicsCompressorNode
  #gate?: AudioWorkletNode
  #loading = false
  #disposed = false
  #settings?: StudioAudioSettings

  constructor(private readonly context: AudioContext, private readonly gateFailed?: () => void) {
    this.input = context.createGain()
    this.output = context.createGain()
    this.#low = createStudioEqBand(context, 'low')
    this.#mid = createStudioEqBand(context, 'mid')
    this.#high = createStudioEqBand(context, 'high')
    this.#compressor = context.createDynamicsCompressor()
    this.#compressor.ratio.value = 3
    this.#compressor.knee.value = 12
    this.#compressor.attack.value = 0.006
    this.#compressor.release.value = 0.16
    this.input.connect(this.#low)
    this.#low.connect(this.#mid).connect(this.#high)
    this.#high.connect(this.output)
  }

  configure(settings?: StudioAudioSettings): void {
    if (JSON.stringify(settings) === JSON.stringify(this.#settings)) return
    const before = this.#settings
    this.#settings = settings
    const at = this.context.currentTime
    const ramp = (param: AudioParam, value: number): void => {
      param.cancelScheduledValues(at)
      param.setTargetAtTime(value, at, .012)
    }
    if (settings?.mute) {
      this.output.gain.cancelScheduledValues(at)
      this.output.gain.setValueAtTime(0, at)
    } else ramp(this.output.gain, 10 ** ((settings?.gain ?? 0) / 20))
    ramp(this.#low.gain, settings?.low ?? 0)
    ramp(this.#mid.gain, settings?.mid ?? 0)
    ramp(this.#high.gain, settings?.high ?? 0)

    const compression = (settings?.compressor ?? 0) < 0
    if (compression !== ((before?.compressor ?? 0) < 0)) {
      this.#high.disconnect()
      this.#compressor.disconnect()
      if (compression) this.#high.connect(this.#compressor).connect(this.output)
      else this.#high.connect(this.output)
    }
    if (compression) ramp(this.#compressor.threshold, settings!.compressor)
    if (settings?.gate !== before?.gate) this.#configureGate()
  }

  #configureGate(): void {
    const threshold = this.#settings?.gate
    const gate = isNoiseGateThreshold(threshold) ? threshold : null
    if (this.#gate) {
      this.#gate.port.postMessage({ type: 'noise-gate', threshold: gate })
      return
    }
    if (gate === null || this.#loading) return
    this.#loading = true
    // Keep forwarding audio until this browser has loaded the optional gate.
    void Promise.resolve().then(() => loadWorklet(this.context)).then(() => {
      if (this.#disposed || !isNoiseGateThreshold(this.#settings?.gate)) return
      const worklet = new AudioWorkletNode(this.context, 'kithmoot-voice-mask', {
        processorOptions: { settings: VOICE_PRESETS.off, gate: this.#settings.gate },
      })
      worklet.addEventListener('processorerror', () => {
        if (this.#gate !== worklet || this.#disposed) return
        this.input.disconnect()
        worklet.disconnect()
        worklet.port.close()
        this.#gate = undefined
        this.input.connect(this.#low)
        this.gateFailed?.()
      })
      worklet.connect(this.#low)
      this.input.disconnect()
      this.input.connect(worklet)
      this.#gate = worklet
    }).catch(() => this.gateFailed?.()).finally(() => { this.#loading = false })
  }

  close(): void {
    this.#disposed = true
    this.#gate?.port.close()
    for (const node of [this.input, this.#low, this.#mid, this.#high, this.#compressor, this.output, this.#gate]) node?.disconnect()
  }
}
