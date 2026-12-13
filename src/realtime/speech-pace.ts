// 48 kHz mono. Only spend time looking for a splice under sustained queue
// pressure. No extra buffering and no microphone samples kept across calls.
const BLOCK = 960
// 125 ms of lead leaves room to observe ten blocks at 5% drift before
// the eight-block queue fills. A shorter lead can be ordinary jitter.
const TRIGGER = 125 * 48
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
function matchingLag(samples: Float32Array) {
  let best = Infinity, coarse = MAX_LAG
  for (let lag = MAX_LAG; lag >= MIN_LAG; lag -= STEP) {
    const score = mismatch(samples, lag, STEP)
    if (score < best) { best = score; coarse = lag }
  }
  let match = 0
  best = .2
  for (let lag = Math.min(MAX_LAG, coarse + STEP - 1); lag >= Math.max(MIN_LAG, coarse - STEP + 1); lag--) {
    const score = mismatch(samples, lag, 1)
    if (score < best) { best = score; match = lag }
  }
  return match
}

export class SpeechPacer {
  private credit = 0

  reset() { this.credit = 0 }

  process(samples: Float32Array<ArrayBuffer>, lead: number) {
    if (samples.length !== BLOCK || lead < TRIGGER) {
      this.reset()
      return samples
    }
    // Earn at most 1 ms per 20 ms of input. Never bank more than 10 ms.
    this.credit = Math.min(MAX_LAG, this.credit + BLOCK / 20)
    if (this.credit < MAX_LAG) return samples
    const lag = matchingLag(samples)
    // Avoid searching every block of uncorrelated sound.
    if (!lag) {
      this.reset()
      return samples
    }
    this.credit -= lag
    const start = Math.floor((BLOCK - OVERLAP - lag) / 2)
    for (let i = start; i < start + OVERLAP; i++) {
      const weight = (i - start) / (OVERLAP - 1)
      samples[i] += weight * (samples[i + lag] - samples[i])
    }
    samples.copyWithin(start + OVERLAP, start + OVERLAP + lag)
    return samples.subarray(0, BLOCK - lag)
  }
}
