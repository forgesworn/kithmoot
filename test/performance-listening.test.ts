import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { listeningWorklet, markerBands, markerDurationMs, markerOffsetMs, markerPeriodMs } from './performance-listening.js'

// Feed the actual detector an overlapping digital mix. For each listener,
// exclude just their own source so a cross-detection cannot hide in the sum.
it.each([44_100, 48_000])('distinguishes all 240 stage paths at %i Hz', sampleRate => {
  const bands = [...markerBands, [1_350, 2_550]]
  expect(markerBands).toHaveLength(16)
  expect(new Set(bands.flat()).size).toBe(34)
  const step = markerOffsetMs(16)
  expect(15 * step).toBeLessThan(markerPeriodMs)
  const frames = (ms: number) => Math.round(ms * sampleRate / 1000)
  const sources = markerBands.map(pair => Float32Array.from({ length: frames(markerDurationMs) }, (_, frame) =>
    pair.reduce((sum, frequency) => sum + 0.085 * Math.sin(2 * Math.PI * frequency * frame / sampleRate), 0)))
  type Detection = { source: number; onsetMs: number }
  type Processor = { process(input: Float32Array[][], output: Float32Array[][]): void }
  let Detector!: new (options: { processorOptions: { bands: number[][] } }) => Processor
  const detected: Detection[] = []
  const scope = {
    currentFrame: 0, sampleRate,
    AudioWorkletProcessor: class {
      port = { postMessage: (message: Detection | { throughMs: number }) => {
        if ('source' in message) detected.push(message)
      } }
    },
    registerProcessor: (_: string, constructor: typeof Detector) => { Detector = constructor },
  }
  runInNewContext(listeningWorklet, scope)
  const block = new Float32Array(128)
  for (let listener = 0; listener < sources.length; listener++) {
    const processor = new Detector({ processorOptions: { bands } })
    detected.length = 0
    const mix = new Float32Array(frames(markerPeriodMs + markerDurationMs + 100))
    sources.forEach((source, index) => {
      if (index === listener) return
      const start = frames(index * step)
      for (let i = 0; i < source.length; i++) mix[start + i] += source[i]!
    })
    for (let frame = 0; frame < mix.length; frame += block.length) {
      scope.currentFrame = frame
      processor.process([[mix.subarray(frame, frame + block.length)]], [[block]])
    }
    expect(detected.map(marker => marker.source)).toEqual(sources.flatMap((_, i) => i === listener ? [] : [i + 1]))
    for (const marker of detected) expect(Math.abs(marker.onsetMs - (marker.source - 1) * step)).toBeLessThan(25)
  }
})
