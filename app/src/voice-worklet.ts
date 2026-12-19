import { InputSkips } from '../../src/input-skips.js'
import { NoiseGate, isNoiseGateThreshold } from '../../src/noise-gate.js'
import {
  VoiceMasker,
  clampVoiceSettings,
  type VoiceSettings,
} from '../../src/voice-effects.js'

/**
 * The audio thread half of voice masking.
 *
 * This file is bundled on its own into a single self-contained script (see
 * the `audioWorklet` plugin in `app/vite.config.ts`) because an
 * `AudioWorkletGlobalScope` has no module loader: a bare `import` inside a
 * worklet does not resolve in any shipping browser. Everything it needs is
 * inlined, which is also why `src/voice-effects.ts` has no dependencies.
 *
 * DSP uses preallocated buffers. A small progress message is sent twice a
 * second so a stopped processor cannot hide behind a running context clock.
 * It also carries the skips counted in the input (`src/input-skips.ts`), for
 * the call diagnostics.
 */

// The `AudioWorkletGlobalScope` is not in lib.dom, so its three globals are
// named here rather than pulling in a types package for them.
declare const sampleRate: number
declare const AudioWorkletProcessor: {
  new (): { readonly port: MessagePort }
  prototype: { readonly port: MessagePort }
}
declare function registerProcessor(name: string, processor: unknown): void

export const VOICE_WORKLET_NAME = 'kithmoot-voice-mask'

interface StopMessage {
  type: 'stop'
}

type WorkletMessage = StopMessage | { type: 'mute' } | { type: 'noise-gate'; threshold: number | null } | { type: 'input-meter'; enabled: boolean }

class VoiceMaskProcessor extends AudioWorkletProcessor {
  /** One masker per channel. A conference microphone is mono and this is
   *  almost always an array of one, but a stereo interface would otherwise
   *  get channel 0 duplicated across both ears, which is a different sound
   *  from the one the person previewed. */
  readonly #maskers: VoiceMasker[] = []
  readonly #gate: NoiseGate
  #gains = new Float32Array(0)
  #gated = new Float32Array(0)
  #muted = false
  #discardFrames = 0
  #meter = false
  #peak = 0
  #nextMeter = 0
  #settings: VoiceSettings | undefined
  #alive = true
  #frames = 0
  #lastReport = 0
  /** Counted on the input, before the gate and the mask, on the first channel. */
  readonly #skips = new InputSkips(sampleRate)

  constructor(options?: { processorOptions?: { settings?: VoiceSettings; gate?: number | null; meter?: boolean; muted?: boolean; unmuting?: boolean } }) {
    super()
    const settings = options?.processorOptions?.settings
    this.#gate = new NoiseGate(sampleRate, options?.processorOptions?.gate)
    this.#muted = options?.processorOptions?.muted === true
    // A new MediaStreamSource can still start with an input block
    // spanning the click. Drain one 20 ms audio frame before the gate
    // or mask can retain any of it, only on an explicit unmute.
    if (options?.processorOptions?.unmuting) this.#discardFrames = Math.ceil(sampleRate / 50)
    this.#meter = options?.processorOptions?.meter === true
    if (settings && Number.isFinite(settings.semitones) && Number.isFinite(settings.formantRatio)) {
      this.#settings = clampVoiceSettings(settings)
    }
    this.port.onmessage = (event: MessageEvent<WorkletMessage>) => {
      const message = event.data
      if (message.type === 'mute') this.#muted = true
      if (message.type === 'stop') this.#alive = false
      if (message.type === 'noise-gate' && (message.threshold === null || isNoiseGateThreshold(message.threshold))) {
        this.#gate.setThreshold(message.threshold)
        if (message.threshold === null) this.#gate.envelope(0, this.#gains)
      }
      if (message.type === 'input-meter') {
        this.#meter = message.enabled
        this.#peak = 0
        this.#nextMeter = 0
      }
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0]
    const output = outputs[0]
    if (!output) return this.#alive
    if (!this.#alive || !this.#settings) {
      for (const target of output) target.fill(0)
      return this.#alive
    }
    const first = input?.[0]
    if (first) this.#skips.push(first)
    else this.#skips.gap()
    this.#frames += output[0]?.length ?? 0
    if (this.#frames - this.#lastReport >= sampleRate / 2) {
      this.#lastReport = this.#frames
      this.port.postMessage({ type: 'rendered', frames: this.#frames, skips: this.#skips.count, skippedMs: Math.round(this.#skips.silentMs) })
    }
    const frameCount = output[0]?.length ?? 0
    if (this.#discardFrames > 0) {
      if (first) this.#discardFrames -= first.length
      for (const target of output) target.fill(0)
      return this.#alive
    }
    const gated = this.#gate.enabled
    if (gated || this.#meter) {
      let peak = 0
      for (const channel of input ?? []) {
        for (const sample of channel) peak = Math.max(peak, Math.abs(sample))
      }
      if (this.#gains.length !== frameCount) {
        this.#gains = new Float32Array(frameCount)
        this.#gated = new Float32Array(frameCount)
      }
      this.#gate.envelope(peak, this.#gains)
      if (this.#meter && input?.length) {
        this.#peak = Math.max(peak, this.#peak)
        if (this.#frames >= this.#nextMeter) {
          this.port.postMessage({ type: 'input-meter', db: Math.max(-90, 20 * Math.log10(this.#peak)), open: this.#gate.open })
          this.#nextMeter = this.#frames + Math.round(sampleRate / 12)
          this.#peak = 0
        }
      }
    }
    // A muted processor can still meter locally. Only a new processor,
    // with an empty mask and input queue, may publish again.
    if (this.#muted) {
      for (const target of output) target.fill(0)
      return this.#alive
    }
    for (let channel = 0; channel < output.length; channel += 1) {
      const source = input?.[channel] ?? input?.[0]
      const target = output[channel]
      if (!target) continue
      if (!source) {
        target.fill(0)
        continue
      }
      let masker = this.#maskers[channel]
      if (!masker) {
        masker = new VoiceMasker({ sampleRate, settings: this.#settings })
        this.#maskers[channel] = masker
      }
      if (gated) {
        for (let i = 0; i < frameCount; i++) this.#gated[i] = source[i]! * this.#gains[i]!
      }
      masker.process(gated ? this.#gated : source, target)
    }
    return this.#alive
  }
}

registerProcessor(VOICE_WORKLET_NAME, VoiceMaskProcessor)

/** Check wall time on the render thread so a suspended or blocked UI cannot extend consent. */
class ProgrammePermissionProcessor extends AudioWorkletProcessor {
  #deadline = 0
  #lastTime = 0
  #ended = false

  constructor() {
    super()
    this.port.onmessage = ({ data }) => {
      if (typeof data !== 'number' || !Number.isFinite(data)) return
      const now = this.#readTime()
      if (!this.#ended && data > now) this.#deadline = data
    }
  }

  #readTime(): number {
    const now = Date.now()
    if (!this.#ended && (now < this.#lastTime || (this.#deadline !== 0 && now >= this.#deadline))) {
      this.#ended = true
      this.port.postMessage('expired')
    }
    this.#lastTime = now
    return now
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const now = this.#readTime()
    if (!this.#ended && now < this.#deadline) {
      const input = inputs[0]
      const output = outputs[0]
      if (input && output) for (let channel = 0; channel < output.length; channel++) {
        const samples = input[channel] ?? input[0]
        if (samples) output[channel]!.set(samples)
      }
    }
    return true
  }
}

registerProcessor('kithmoot-programme-permission', ProgrammePermissionProcessor)
