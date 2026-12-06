export const NOISE_GATE_MIN_DB = -70
export const NOISE_GATE_MAX_DB = -20
export const NOISE_GATE_DEFAULT_DB = -48

export function isNoiseGateThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= NOISE_GATE_MIN_DB && value <= NOISE_GATE_MAX_DB
}

const CLOSED_GAIN = 10 ** (-24 / 20)
const CLOSE_RATIO = 10 ** (-4 / 20)

/** A soft gate with one detector for every channel of a source. */
export class NoiseGate {
  readonly #attack: number
  readonly #release: number
  readonly #holdFrames: number
  #hold = 0
  #threshold = 0
  #gain = 1
  #open = false

  constructor(sampleRate: number, threshold: number | null = null) {
    this.#attack = Math.exp(-1 / (sampleRate * 0.0015))
    this.#release = Math.exp(-1 / (sampleRate * 0.085))
    this.#holdFrames = Math.round(sampleRate * 0.11)
    this.setThreshold(threshold)
    if (this.enabled) this.#gain = CLOSED_GAIN
  }

  get enabled(): boolean { return this.#threshold > 0 }
  get open(): boolean { return this.#open }

  setThreshold(threshold: number | null): void {
    this.#threshold = isNoiseGateThreshold(threshold) ? 10 ** (threshold / 20) : 0
  }

  /** Use the block's peak to protect the start of each phrase. */
  envelope(peak: number, gains: Float32Array): void {
    if (!this.enabled) {
      this.#gain = 1
      this.#hold = 0
      this.#open = false
      gains.fill(1)
      return
    }
    const threshold = this.#open ? this.#threshold * CLOSE_RATIO : this.#threshold
    if (peak >= threshold) this.#hold = this.#holdFrames
    this.#open = this.#hold > 0
    const target = this.#open ? 1 : CLOSED_GAIN
    const smoothing = this.#open ? this.#attack : this.#release
    for (let sample = 0; sample < gains.length; sample++) {
      this.#gain = target + (this.#gain - target) * smoothing
      gains[sample] = this.#gain
    }
    this.#hold = Math.max(0, this.#hold - gains.length)
  }
}
