// 48 kHz mono. Keep only a pacing allowance between speech blocks.
// Never keep microphone samples or wait for a future block.
const BLOCK = 960
// Start observing queue pressure at six blocks, but don't shorten any
// speech until the next block is at least 125 ms ahead of playback.
const HIGH_WATER = 6 * BLOCK
const HIGH_LEAD = 125 * 48
// A brief stall can empty the queue every half second, then refill it
// in a burst. Remember a low queue for up to 600 ms of input so the next
// dip can use the allowance. Only expand below the normal startup lead.
const LOW_MEMORY_BLOCKS = 30
const LOW_LEAD = 16 * 48
const OVERLAP = BLOCK / 2
const MIN_LAG = 120
const MAX_LAG = 480
const STEP = 4

function mismatch(samples: Float32Array, lag: number, stride: number) {
  const start = Math.floor((BLOCK - OVERLAP - lag) / 2)
  let energy = 0, error = 0
  for (let i = start; i < start + OVERLAP; i += stride) {
    const a = samples[i], b = samples[i + lag]
    energy += a * a + b * b
    error += (a - b) ** 2
  }
  return energy === 0 ? 0 : error / energy
}

// Find two similar stretches of waveform, then refine to sample precision.
// Prefer a longer match on ties so silence needs fewer edits.
function matchingLag(samples: Float32Array, limit: number) {
  let best = Infinity, coarse = MAX_LAG
  for (let lag = MAX_LAG; lag >= MIN_LAG; lag -= STEP) {
    const score = mismatch(samples, lag, STEP)
    if (score < best) { best = score; coarse = lag }
  }
  let match = 0
  best = limit
  for (let lag = Math.min(MAX_LAG, coarse + STEP - 1); lag >= Math.max(MIN_LAG, coarse - STEP + 1); lag--) {
    const score = mismatch(samples, lag, 1)
    if (score < best) { best = score; match = lag }
  }
  return match
}

export class SpeechPacer {
  private credit = 0
  private expanding = false
  private lowBlocksLeft = 0

  reset() {
    this.credit = 0
    this.lowBlocksLeft = 0
  }

  process(samples: Float32Array<ArrayBuffer>, lead: number) {
    if (samples.length !== BLOCK) {
      this.reset()
      return samples
    }
    const expand = lead < HIGH_WATER
    if (expand !== this.expanding) {
      this.reset()
      this.expanding = expand
    }
    if (expand) {
      if (lead <= 2 * BLOCK) this.lowBlocksLeft = LOW_MEMORY_BLOCKS
      else if (this.lowBlocksLeft > 0) this.lowBlocksLeft--
      else {
        this.reset()
        return samples
      }
    }
    // Earn at most 1 ms per 20 ms of input. Never bank more than 10 ms.
    this.credit = Math.min(MAX_LAG, this.credit + BLOCK / 20)
    if (this.credit < MAX_LAG || (expand ? lead > LOW_LEAD : lead < HIGH_LEAD)) return samples
    // Repeating a poor match can turn a consonant into a second attack.
    const lag = matchingLag(samples, expand ? .05 : .2)
    // Avoid searching every block of uncorrelated sound.
    if (!lag) {
      this.reset()
      return samples
    }
    this.credit -= lag
    const start = Math.floor((BLOCK - OVERLAP - lag) / 2)
    if (expand) {
      // Crossfade back one matching period within this block. The
      // suffix still ends on the original sample before the next block.
      const output = new Float32Array(BLOCK + lag)
      output.set(samples.subarray(0, start + lag))
      for (let i = start; i < start + OVERLAP; i++) {
        const weight = (i - start) / (OVERLAP - 1)
        output[i + lag] = samples[i + lag] + weight * (samples[i] - samples[i + lag])
      }
      output.set(samples.subarray(start + OVERLAP), start + OVERLAP + lag)
      return output
    }
    for (let i = start; i < start + OVERLAP; i++) {
      const weight = (i - start) / (OVERLAP - 1)
      samples[i] += weight * (samples[i + lag] - samples[i])
    }
    samples.copyWithin(start + OVERLAP, start + OVERLAP + lag)
    return samples.subarray(0, BLOCK - lag)
  }
}
