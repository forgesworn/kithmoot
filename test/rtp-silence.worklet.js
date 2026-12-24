// Synthetic continuous tones only. Count sustained quiet at the output of
// the decoded audio track in the Web Audio graph, before the muted sink.
class ToneContinuity extends AudioWorkletProcessor {
  constructor() {
    super()
    this.reset()
    this.port.onmessage = ({ data }) => {
      this.port.postMessage({ samples: this.samples, quiet: this.quiet, endMs: Math.round(this.end * 1000 / sampleRate),
        longestMs: Math.round(this.longest * 1000 / sampleRate) })
      if (data === 'reset') this.reset()
    }
  }
  reset() {
    this.end = this.samples = this.quiet = this.run = this.longest = 0
  }
  process(inputs, outputs) {
    const block = inputs[0][0], frames = outputs[0][0].length
    this.samples += frames
    let present = false
    if (block) for (const v of block) if (Math.abs(v) > .002) { present = true; break }
    if (present) this.run = 0
    else {
      this.quiet += frames
      this.run += frames
      if (this.run > this.longest) { this.longest = this.run; this.end = this.samples }
    }
    return true
  }
}
registerProcessor('tone-continuity', ToneContinuity)
