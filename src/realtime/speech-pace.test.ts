import { expect, it } from 'vitest'
import { SpeechPacer } from './speech-pace.js'

function tone(period: number) {
  return Float32Array.from({ length: 960 }, (_, i) => Math.sin(2 * Math.PI * i / period))
}

function prime(pacer: SpeechPacer) {
  for (let i = 0; i < 9; i++) {
    const block = tone(300)
    expect(pacer.process(block, 6000)).toBe(block)
  }
}

it.each([241, 300, 384, 479])('joins matching cycles of length %i in the original buffer', period => {
  const pacer = new SpeechPacer()
  prime(pacer)
  const input = tone(period), original = input.slice()
  const output = pacer.process(input, 6000)
  expect(output.buffer).toBe(input.buffer)
  expect(output.length).toBe(960 - period)
  expect(output.every((sample, i) => Math.abs(sample - original[i]) < 1e-6)).toBe(true)
})

it('leaves an isolated transient intact even with a queue backlog', () => {
  const pacer = new SpeechPacer()
  prime(pacer)
  const click = new Float32Array(960)
  click[480] = 1
  const original = click.slice()
  expect(pacer.process(click, 6000)).toBe(click)
  expect(click).toEqual(original)
})

it('can use silence without introducing sound or retaining credit across a break', () => {
  const pacer = new SpeechPacer()
  prime(pacer)
  const silence = pacer.process(new Float32Array(960), 6000)
  expect(silence).toHaveLength(480)
  expect(silence.every(sample => sample === 0)).toBe(true)
  prime(pacer)
  pacer.reset()
  prime(pacer)
  expect(pacer.process(tone(300), 960)).toHaveLength(960)
  prime(pacer)
  expect(pacer.process(new Float32Array(480), 6000)).toHaveLength(480)
  prime(pacer)
})

it.each([241, 300, 384, 479])('stretches a matching cycle of length %i only after sustained low lead', period => {
  const pacer = new SpeechPacer()
  for (let i = 0; i < 9; i++) {
    const block = tone(period)
    expect(pacer.process(block, 700)).toBe(block)
  }
  const input = tone(period), original = input.slice()
  const output = pacer.process(input, 700)
  expect(output.length).toBe(960 + period)
  expect(output.every((sample, i) => Math.abs(sample - original[i % period]) < 1e-6)).toBe(true)
  expect(input).toEqual(original)
})

it('never repeats a transient or carries pacing credit between directions', () => {
  const pacer = new SpeechPacer()
  prime(pacer)
  const block = tone(300)
  expect(pacer.process(block, 700)).toBe(block)
  for (let i = 0; i < 8; i++) expect(pacer.process(block, 700)).toBe(block)
  const click = new Float32Array(960)
  click[480] = 1
  expect(pacer.process(click, 700)).toBe(click)
  expect(pacer.process(block, 700)).toBe(block)
  for (let i = 0; i < 8; i++) expect(pacer.process(block, 700)).toBe(block)
  expect(pacer.process(block, 6000)).toBe(block)
})

it('can use credit earned near playout but leaves healthy speech and short blocks untouched', () => {
  const pacer = new SpeechPacer()
  const block = tone(300)
  for (let i = 0; i < 10; i++) expect(pacer.process(block, 960)).toBe(block)
  expect(pacer.process(block, 768)).toHaveLength(1260)
  for (let i = 0; i < 10; i++) expect(pacer.process(block, 960)).toBe(block)
  const short = block.slice(0, 480)
  expect(pacer.process(short, 700)).toBe(short)
  expect(pacer.process(block, 700)).toBe(block)
  for (let i = 0; i < 10; i++) expect(pacer.process(block, 960)).toBe(block)
  pacer.reset()
  expect(pacer.process(block, 700)).toBe(block)
})

it('bridges a brief refill between low points but forgets it after a stable queue or reset', () => {
  for (const pause of ['brief', 'stable', 'reset', 'pressure'] as const) {
    const pacer = new SpeechPacer()
    const block = tone(300)
    expect(pacer.process(block, 700)).toBe(block)
    for (let n = 0; n < (pause === 'stable' ? 31 : 25); n++) {
      expect(pacer.process(block, 4800)).toBe(block)
    }
    if (pause === 'reset') pacer.reset()
    if (pause === 'pressure') expect(pacer.process(block, 5760)).toBe(block)
    expect(pacer.process(block, 700)).toHaveLength(pause === 'brief' ? 1260 : 960)
  }
})

it('can prepare to shorten at six queued blocks but only edits speech at 125 ms', () => {
  const pacer = new SpeechPacer()
  const block = tone(300)
  for (let n = 0; n < 10; n++) expect(pacer.process(block, 5760)).toBe(block)
  expect(pacer.process(block, 5999)).toBe(block)
  expect(pacer.process(block, 6000)).toHaveLength(660)
})

it('leaves a single dip after a healthy queue and an unvoiced burst untouched', () => {
  const pacer = new SpeechPacer()
  const block = tone(300)
  for (let n = 0; n < 50; n++) expect(pacer.process(block, 4800)).toBe(block)
  expect(pacer.process(block, 700)).toBe(block)
  for (let n = 0; n < 25; n++) expect(pacer.process(block, 4800)).toBe(block)
  const burst = new Float32Array(960)
  burst[479] = .003
  const original = burst.slice()
  expect(pacer.process(burst, 700)).toBe(burst)
  expect(burst).toEqual(original)
})
