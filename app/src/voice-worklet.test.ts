import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { VOICE_PRESETS, type VoiceSettings } from '../../src/voice-effects.js'

interface Processor {
  port: { postMessage: ReturnType<typeof vi.fn>; onmessage: (event: { data: unknown }) => void }
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean
}
let Processor: new (options?: { processorOptions?: { settings?: VoiceSettings; muted?: boolean; unmuting?: boolean } }) => Processor
let PermissionProcessor: typeof Processor
beforeEach(async () => {
  vi.resetModules()
  vi.stubGlobal('sampleRate', 48000)
  vi.stubGlobal('AudioWorkletProcessor', class { port = { postMessage: vi.fn(), onmessage: null } })
  vi.stubGlobal('registerProcessor', (name: string, constructor: typeof Processor) => {
    if (name === 'kithmoot-voice-mask') Processor = constructor
    if (name === 'kithmoot-programme-permission') PermissionProcessor = constructor
  })
  await import('./voice-worklet.js')
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('keeps programme audio silent before permission, after expiry and after a late renewal', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const processor = new PermissionProcessor()
  const samples = new Float32Array(128).fill(0.25)
  function render() {
    const channels = [new Float32Array(128), new Float32Array(128)]
    processor.process([[samples]], [channels])
    return channels.map(channel => channel[0])
  }
  expect(render()).toEqual([0, 0])
  processor.port.onmessage({ data: 2000 })
  expect(render()).toEqual([0.25, 0.25])
  now.mockReturnValue(1500)
  processor.port.onmessage({ data: 3000 })
  now.mockReturnValue(2100)
  expect(render()).toEqual([0.25, 0.25])
  now.mockReturnValue(3000)
  processor.port.onmessage({ data: 4000 })
  expect(render()).toEqual([0, 0])
  expect(processor.port.postMessage).toHaveBeenCalledExactlyOnceWith('expired')
})

it('fails closed if the clock goes backwards during a programme', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const processor = new PermissionProcessor()
  processor.port.onmessage({ data: 2000 })
  now.mockReturnValue(900)
  const output = new Float32Array(128)
  processor.process([[new Float32Array(128).fill(1)]], [[output]])
  expect(output[0]).toBe(0)
  expect(processor.port.postMessage).toHaveBeenCalledExactlyOnceWith('expired')
})

it('starts the first block with the selected mask instead of raw identity settings', () => {
  const processor = new Processor({ processorOptions: { settings: VOICE_PRESETS.deep } })
  const input = new Float32Array(128).fill(0.25)
  const output = new Float32Array(128).fill(1)
  processor.process([[input]], [[output]])
  expect([...output]).toEqual(Array(128).fill(0)) // Mask latency, before any raw block can escape.
})

it('permits passthrough only with explicitly supplied Off settings', () => {
  const processor = new Processor({ processorOptions: { settings: VOICE_PRESETS.off } })
  const input = Float32Array.from({ length: 128 }, (_, i) => Math.sin(i / 5) * 0.25)
  const output = new Float32Array(128)
  processor.process([[input]], [[output]])
  expect(output).toEqual(input)
})

it.each([undefined, { semitones: NaN, formantRatio: 1 }, { semitones: 2, formantRatio: Infinity }])(
  'keeps missing or invalid processor settings silent: %s', settings => {
    const processor = new Processor({ processorOptions: { settings } })
    const output = new Float32Array(128).fill(1)
    processor.process([[new Float32Array(128).fill(0.25)]], [[output]])
    expect([...output]).toEqual(Array(128).fill(0))
    expect(processor.port.postMessage).not.toHaveBeenCalled()
  },
)

it('reports actual rendered progress rather than merely trusting the context clock', () => {
  const processor = new Processor({ processorOptions: { settings: VOICE_PRESETS.deep } })
  for (let i = 0; i < 188; i++) processor.process([[new Float32Array(128)]], [[new Float32Array(128)]])
  expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'rendered', frames: 24064, skips: 0, skippedMs: 0 })
})

it('reports skips in the input with its progress', () => {
  const processor = new Processor({ processorOptions: { settings: VOICE_PRESETS.off } })
  // Five seconds of live input with one 10 ms run of exact zeros at 4 s.
  const gapStart = 4 * 48000, gapEnd = gapStart + 480
  for (let block = 0; block < 1875; block++) {
    const input = new Float32Array(128)
    for (let i = 0; i < 128; i++) {
      const n = block * 128 + i
      input[i] = n >= gapStart && n < gapEnd ? 0 : 0.1 * Math.sin(n / 10)
    }
    processor.process([[input]], [[new Float32Array(128)]])
  }
  expect(processor.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'rendered', skips: 1, skippedMs: 10 }))
})

it('clears every output channel after stopping', () => {
  const processor = new Processor({ processorOptions: { settings: VOICE_PRESETS.off } })
  processor.port.onmessage({ data: { type: 'stop' } })
  const output = [new Float32Array(128).fill(1), new Float32Array(128).fill(1)]
  expect(processor.process([[new Float32Array(128).fill(0.25)]], [output])).toBe(false)
  expect(output.every(channel => channel.every(sample => sample === 0))).toBe(true)
})

it.each([true, false])('keeps the input meter working with both outputs silent (initially muted %s)', muted => {
  const processor = new Processor({ processorOptions: { settings: VOICE_PRESETS.off, muted } })
  if (!muted) processor.port.onmessage({ data: { type: 'mute' } })
  processor.port.onmessage({ data: { type: 'input-meter', enabled: true } })
  const output = [new Float32Array(128).fill(1), new Float32Array(128).fill(1)]
  expect(processor.process([[new Float32Array(128).fill(0.25)]], [output])).toBe(true)
  expect(output.every(channel => channel.every(sample => sample === 0))).toBe(true)
  expect(processor.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'input-meter', db: expect.closeTo(-12.04, 1) }))
})

it.each([44100, 48000, 96000])('discards the first input frame on unmute at %i Hz, even after empty renders', rate => {
  vi.stubGlobal('sampleRate', rate)
  const processor = new Processor({ processorOptions: { settings: VOICE_PRESETS.off, unmuting: true } })
  const output = [new Float32Array(128), new Float32Array(128)]
  const render = (sample?: number) => {
    for (const channel of output) channel.fill(1)
    processor.process([sample === undefined ? [] : [new Float32Array(128).fill(sample)]], [output])
    return output.every(channel => channel.every(value => value === 0))
  }
  for (let i = 0; i < 10; i++) expect(render()).toBe(true)
  for (let i = 0; i < rate / 50; i += 128) expect(render(0.25)).toBe(true)
  expect(render(0.5)).toBe(false)
  expect(output.every(channel => channel.every(sample => sample === 0.5))).toBe(true)
})

it('preserves the first fresh syllable after a short mute across sample-rate changes without leaking muted blocks', () => {
  for (const rate of [44100, 48000, 96000]) {
    vi.stubGlobal('sampleRate', rate)
    const muted = new Processor({ processorOptions: { settings: VOICE_PRESETS.off } })
    muted.port.onmessage({ data: { type: 'mute' } })
    const out = [new Float32Array(128)]
    for (let i = 0; i < 4; i++) {
      muted.process([[new Float32Array(128).fill(0.9)]], [out])
      expect(out[0]!.every(v => v === 0)).toBe(true)
    }
    const unmuted = new Processor({ processorOptions: { settings: VOICE_PRESETS.off, unmuting: true } })
    const guardBlocks = Math.ceil(Math.ceil(rate / 50) / 128)
    for (let i = 0; i < guardBlocks; i++) {
      unmuted.process([[new Float32Array(128).fill(0.9)]], [out])
      expect(out[0]!.every(v => v === 0)).toBe(true)
    }
    // The very next block carries the first fresh syllable untouched.
    unmuted.process([[new Float32Array(128).fill(0.35)]], [out])
    expect(out[0]!.every(v => Math.abs(v - 0.35) < 1e-6)).toBe(true)
  }
})
