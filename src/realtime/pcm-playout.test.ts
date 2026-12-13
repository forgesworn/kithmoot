import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { PCM_PLAYOUT_SOURCE } from './pcm-playout.js'

it('renders sample-aligned slots independently and releases cleared, stale and consumed blocks', () => {
  const port = { onmessage: (_message: { data: unknown }) => {}, postMessage: vi.fn() }
  interface Processor {
    process(inputs: unknown[], outputs: Float32Array[][]): boolean
  }
  type ProcessorConstructor = new (options: { processorOptions: { capacity: number } }) => Processor
  let Worklet: ProcessorConstructor | undefined
  const scope = {
    AudioWorkletProcessor: class { port = port },
    currentFrame: 0,
    registerProcessor(_name: string, processor: ProcessorConstructor) { Worklet = processor },
  }
  runInNewContext(PCM_PLAYOUT_SOURCE, scope)
  const processor = new Worklet!({ processorOptions: { capacity: 32 } })
  const send = (...data: unknown[]) => port.onmessage({ data })
  const block = (slot: number, epoch: number, start: number, samples: number[]) =>
    ({ slot, epoch, start, samples: new Float32Array(samples) })
  const render = (start: number) => {
    const outputs = Array.from({ length: 32 }, () => [new Float32Array(4)])
    scope.currentFrame = start
    expect(processor.process([], outputs)).toBe(true)
    return outputs.map(([samples]) => [...samples])
  }

  send(block(0, 0, 2, [1, 2, 3, 4, 5, 6]), block(31, 0, 0, [7, 8, 9, 10]))
  let outputs = render(0)
  expect(outputs[0]).toEqual([0, 0, 1, 2])
  expect(outputs[31]).toEqual([7, 8, 9, 10])
  expect(outputs[1]).toEqual([0, 0, 0, 0])
  expect(port.postMessage).toHaveBeenLastCalledWith([31, 1, 0, 4, 0, 0, 0, 0, 0])

  send({ slot: 0, epoch: 1, clear: true },
    block(0, 0, 4, [30, 30]), block(0, 1, 0, [40, 40]), block(31, 0, 5, [11, 12, 13, 14]))
  outputs = render(4)
  expect(outputs[0]).toEqual([0, 0, 0, 0])
  expect(outputs[31]).toEqual([0, 11, 12, 13])
  expect(port.postMessage).toHaveBeenLastCalledWith([0, 3, 1, 0, 2, 0, 0, 0, 0])

  outputs = render(8)
  expect(outputs[31]).toEqual([14, 0, 0, 0])
  expect(port.postMessage).toHaveBeenLastCalledWith([31, 1, 0, 4, 0, 1, 1, 0, 0])

  // Already late by two samples. Count the copied suffix and the
  // resumed gap, without counting the missed prefix as rendered.
  send(block(31, 0, 9998, [1, 2, 3, 4]))
  expect(render(10000)[31]).toEqual([3, 4, 0, 0])
  expect(port.postMessage).toHaveBeenLastCalledWith([31, 1, 0, 2, 2, 9991, 1, 1, 1])
  send({ slot: 31, epoch: 1, clear: true }, block(31, 1, 12200, [5, 6]))
  expect(render(12200)[31]).toEqual([5, 6, 0, 0])
  expect(port.postMessage).toHaveBeenLastCalledWith([31, 1, 1, 2, 0, 0, 0, 0, 0])
})
