import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { muteReport } from './mute-listening.js'
import { listeningWorklet } from './performance-listening.js'

// Send a one-window leak and a one-window replay through the same filter as
// the browser. Neither is long enough to trigger the usual burst detector.
it.each([44_100, 48_000])('catches short muted and stale audio at %i Hz', sampleRate => {
  type Reading = { end: number; signal: boolean; mask: number }
  const readings: Reading[] = []
  type Processor = { process(input: Float32Array[][], output: Float32Array[][]): void }
  let Detector!: new (options: { processorOptions: { bands: number[][]; reportWindows: boolean } }) => Processor
  const scope = {
    currentFrame: 0, sampleRate,
    AudioWorkletProcessor: class {
      port = { postMessage: (message: Reading) => { if ('mask' in message) readings.push(message) } }
    },
    registerProcessor: (_: string, constructor: typeof Detector) => { Detector = constructor },
  }
  runInNewContext(listeningWorklet, scope)
  const detector = new Detector({ processorOptions: { bands: [[440], [1250], [2150], [3250]], reportWindows: true } })
  function render(frequency: number, windows: number) {
    const wave = Float32Array.from({ length: windows * sampleRate / 50 }, (_, i) =>
      0.2 * Math.sin(2 * Math.PI * frequency * i / sampleRate))
    detector.process([[wave]], [[new Float32Array(wave.length)]])
    scope.currentFrame += wave.length
  }
  render(440, 16)
  render(0, 10)
  render(1250, 1)
  render(0, 9)
  render(2150, 15)
  render(440, 1)
  render(3250, 50)
  expect(muteReport(readings, 240, 720)).toEqual({
    before: 12, lastOldMs: 800, silenceMs: 180, mutedWindows: 1, mutedAfterUnmuteMs: [-180], replayedWindows: 1,
    unexpectedSound: 1, firstFreshMs: 20, firstWordWindows: 15, followingWindows: 50,
    heardThroughMs: 1320, gaps: 0,
  })
  readings.splice(30, 1)
  expect(muteReport(readings, 240, 720).gaps).toBe(1)
})
