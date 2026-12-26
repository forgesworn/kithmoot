import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listeningWorklet, markerBands, markerDurationMs, markerOffsetMs, markerPeriodMs, readListening } from './performance-listening.js'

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

describe('scoring around a link that has just been cut', () => {
  const startMs = 1_800_000_000_400, seconds = 38, offsetMs = 100
  afterEach(() => vi.unstubAllGlobals())

  /** Every marker of three sources heard 150 ms after it was due, except the ones `lose` picks by source and ms from the start. */
  function read(lose: (source: number, dueMs: number) => boolean, settling?: { sources: number[]; untilMs: number }) {
    const base = startMs - 1_000
    const anchors = Array.from({ length: seconds * 5 + 15 }, (_, i) => ({ renderMs: i * 200, wallMs: base + i * 200, ageMs: 1 }))
    const markers = [1, 2, 3].flatMap(source => Array.from({ length: 40 }, (_, i) =>
      (Math.floor(base / markerPeriodMs) + i) * markerPeriodMs + (source - 1) * offsetMs)
      .filter(dueMs => dueMs > base && !lose(source, dueMs - startMs))
      .map(dueMs => ({ source, onsetMs: dueMs + 150 - base, durationMs: 280 })))
    vi.stubGlobal('window', { __performanceListeningOutput: {
      context: { state: 'running' }, stream: { getAudioTracks: () => [{ readyState: 'live' }] }, anchors, markers, markerLimit: 12_000,
      firstFrameMs: 0, processedThroughMs: anchors.at(-1)!.renderMs, signalWindows: 1, peakRms: 0.2, referenceMarkerMs: 300,
    } })
    const reading = readListening({ startMs, endMs: startMs + seconds * 1000, devices: [2, 3], sourceCount: 3, periodMs: markerPeriodMs, offsetMs, settling })
    expect(reading.captureValid).toBe(true)
    return reading.sources.slice(1)
  }
  const cut = { sources: [2], untilMs: startMs + 8_000 }

  it('scores every marker when nothing settles', () => {
    expect(read(() => false)).toMatchObject([2, 3].map(source => ({ source, scored: 24, missing: 0, settlingScored: 0, settlingMissing: 0, missedAtMs: [] })))
    const [second] = read((source, dueMs) => source === 2 && dueMs < 1_500)
    expect(second).toMatchObject({ missing: 1, settlingMissing: 0 })
  })

  it('counts what a cut device loses early apart, and what it loses later as missing', () => {
    const [early] = read((source, dueMs) => source === 2 && dueMs < 1_500, cut)
    expect(early).toMatchObject({ missing: 0, settlingMissing: 1 })
    expect(early!.scored! + early!.settlingScored!).toBe(24)
    expect(early!.scored).toBeGreaterThanOrEqual(19)
    const [late] = read((source, dueMs) => source === 2 && dueMs >= 9_500 && dueMs < 11_000, cut)
    expect(late).toMatchObject({ missing: 1, settlingMissing: 0 })
    expect(late!.missedAtMs![0]).toBeGreaterThanOrEqual(9_500)
  })

  it('gives a device whose link was not cut no allowance at all', () => {
    const [, third] = read((source, dueMs) => source === 3 && dueMs < 1_500, cut)
    expect(third).toMatchObject({ scored: 24, missing: 1, settlingScored: 0, settlingMissing: 0 })
  })
})
