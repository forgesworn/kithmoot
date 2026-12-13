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
