/**
 * Skips in the microphone's audio on its way into the voice graph.
 *
 * On web and desktop the published microphone track is the end of a Web Audio
 * graph (`app/src/voice-pipeline.ts`), with masking on or off. Chromium feeds
 * the microphone into that graph through a buffer between the microphone's
 * clock and the output device's (`WebAudioMediaStreamAudioSink`, read at
 * Chromium 151). When the graph asks for audio the buffer does not yet hold,
 * the whole request comes out as exact zeros, about 10 ms of the microphone's
 * audio. The audio that arrives late is then kept: nothing trims the buffer
 * back down, so the person is heard about 10 ms later from then on, up to the
 * buffer's cap. In the call bench every such step was a run of exact zeros in
 * the sent audio, and the listener's latency rose by 10 ms and stayed there.
 *
 * Milliseconds of exact digital silence between live samples are rare from a
 * microphone itself, so a skip is counted when:
 * - a run of exact zeros lasts from 5 to 100 ms (longer is a stopped device or
 *   a disconnected source, not a skip),
 * - audio above -80 dBFS comes within 5 ms before and after it, and
 * - it ends after the first 3 seconds of audio. The call bench found a skip as
 *   nearly every call started, while the page was busy joining; those are left
 *   out so the count says what happened during the call.
 *
 * Not every exact-zero run is the buffer, though. A headset's or the system's
 * own gate, or voice isolation, may also emit them; those have not been
 * measured. In the call bench each skip held about 9-10 ms of silence (one
 * request); a longer stall in the microphone's delivery gives a longer run,
 * so length alone does not tell a skip from a gate.
 *
 * Feed it one channel of the graph's input, block by block, on the audio
 * thread, and call `gap()` when there is no input at all (a source being
 * swapped): audio before a gap says nothing about the zeros after it. It
 * allocates nothing after construction.
 */

const MIN_RUN_S = 0.005
const MAX_RUN_S = 0.1
const FLANK_S = 0.005
/** -80 dBFS. */
const FLANK_PEAK = 1e-4
const SETTLE_S = 3

export class InputSkips {
  readonly #minRun: number
  readonly #maxRun: number
  readonly #flank: number
  readonly #settle: number
  readonly #rate: number
  /** Samples pushed so far. */
  #pos = 0
  /** Position of the first non-zero sample, or -1 before any. */
  #firstAudio = -1
  /** Position of the most recent sample above the flank level. */
  #lastLoud = -Infinity
  /** Where the current run of zeros began, or -1 outside one. */
  #zeroStart = -1
  /** A run that qualified on length and on the audio before it, waiting for audio after it. */
  #pendingStart = -1
  #pendingLength = 0
  #count = 0
  #silentSamples = 0

  constructor(sampleRate: number) {
    this.#rate = sampleRate
    this.#minRun = Math.round(sampleRate * MIN_RUN_S)
    this.#maxRun = Math.round(sampleRate * MAX_RUN_S)
    this.#flank = Math.round(sampleRate * FLANK_S)
    this.#settle = Math.round(sampleRate * SETTLE_S)
  }

  /** Skips counted so far. */
  get count(): number { return this.#count }

  /** Milliseconds of silence the counted skips put into the audio. */
  get silentMs(): number { return (this.#silentSamples / this.#rate) * 1000 }

  /** The input went away. Forget the audio before it, so the zeros a new
   *  source starts with are not taken for a skip. */
  gap(): void {
    this.#lastLoud = -Infinity
    this.#zeroStart = -1
    this.#pendingStart = -1
  }

  push(block: Float32Array): void {
    for (let i = 0; i < block.length; i++) {
      const p = this.#pos + i
      const x = block[i]!
      if (x === 0) {
        if (this.#zeroStart < 0) this.#zeroStart = p
      } else {
        if (this.#zeroStart >= 0) {
          const length = p - this.#zeroStart
          if (length >= this.#minRun && length <= this.#maxRun && this.#firstAudio >= 0 && this.#zeroStart - this.#lastLoud <= this.#flank) {
            this.#pendingStart = this.#zeroStart
            this.#pendingLength = length
          }
          this.#zeroStart = -1
        }
        if (this.#firstAudio < 0) this.#firstAudio = p
        if (x > FLANK_PEAK || x < -FLANK_PEAK) {
          this.#lastLoud = p
          if (this.#pendingStart >= 0) {
            if (this.#pendingStart + this.#pendingLength - this.#firstAudio >= this.#settle) {
              this.#count++
              this.#silentSamples += this.#pendingLength
            }
            this.#pendingStart = -1
          }
        }
      }
      if (this.#pendingStart >= 0 && p - (this.#pendingStart + this.#pendingLength) >= this.#flank) this.#pendingStart = -1
    }
    this.#pos += block.length
  }
}
