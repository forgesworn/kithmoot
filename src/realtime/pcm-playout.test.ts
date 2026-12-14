import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { createPcmPlayout, PCM_PLAYOUT_SOURCE } from './pcm-playout.js'

function processorFixture(frames = 4) {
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
    const outputs = Array.from({ length: 32 }, () => [new Float32Array(frames)])
    scope.currentFrame = start
    expect(processor.process([], outputs)).toBe(true)
    return outputs.map(([samples]) => [...samples])
  }

  return { port, send, block, render }
}

it('renders sample-aligned slots independently and releases cleared, stale and consumed blocks', () => {
  const { port, send, block, render } = processorFixture()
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

  // A late handoff can save the first two samples. The gap is still real.
  send(block(31, 0, 9998, [1, 2, 3, 4]))
  expect(render(10000)[31]).toEqual([1, 2, 3, 4])
  expect(port.postMessage).toHaveBeenLastCalledWith([31, 1, 0, 4, 0, 9991, 1, 1, 1])
  send({ slot: 31, epoch: 1, clear: true }, block(31, 1, 12200, [5, 6]))
  expect(render(12200)[31]).toEqual([5, 6, 0, 0])
  expect(port.postMessage).toHaveBeenLastCalledWith([31, 1, 1, 2, 0, 0, 0, 0, 0])
})

it('delivers the onset once when transfer takes two render quanta and only one remains', async () => {
  const { send, render, port } = processorFixture(128)
  const clock = { sampleRate: 48_000, currentTime: 0, audioWorklet: { async addModule() {} } }
  const batches: unknown[][] = []
  vi.useFakeTimers()
  vi.stubGlobal('AudioWorkletNode', class {
    port = { postMessage: (batch: unknown[]) => batches.push(batch), close() {} }
    connect() {}
    disconnect() {}
  })
  try {
    const mixer = await createPcmPlayout(clock as unknown as AudioContext, 1)
    const input = mixer.attach({} as AudioNode, 'speech')
    expect(input.push(960, samples => samples.fill(.25))).toBe(true)
    await vi.advanceTimersByTimeAsync(8)
    send(...batches.shift()!)
    // Startup at 1344, first block ends at 2304. The next one arrives at 2176.
    for (let t = 1280; t < 2176; t += 128) render(t)
    clock.currentTime = 2176 / 48_000
    expect(input.push(960, samples => { samples[0] = .75 })).toBe(true)
    expect(batches).toHaveLength(1)
    expect(render(2176)[0]).toEqual(Array(128).fill(.25))
    expect(render(2304)[0]).toEqual(Array(128).fill(0))
    send(...batches.shift()!)
    const output = Array.from({ length: 8 }, (_, i) => render(2432 + i * 128)[0]).flat()
    expect(output).toEqual([.75, ...Array(1023).fill(0)])
    expect(port.postMessage).toHaveBeenLastCalledWith([0, 1, 0, 960, 0, 128, 1, 0, 0])
    mixer.close()
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it('keeps recovered blocks in order, takes up available gaps and never accumulates delay', () => {
  const { port, send, block, render } = processorFixture(128)
  const one = (start: number, value: number) => block(0, 0, start, Array(320).fill(value))
  // The first block missed 300 frames. The first 44 are beyond the
  // recovery budget. The next two must follow without overlap.
  send(one(0, 1), one(320, 2), one(640, 3), one(1280, 4))
  const output = Array.from({ length: 11 }, (_, i) => render(300 + i * 128)[0]).flat()
  expect(output).toEqual([
    ...Array(276).fill(1), ...Array(320).fill(2), ...Array(320).fill(3),
    ...Array(64).fill(0), ...Array(320).fill(4), ...Array(108).fill(0),
  ])
  // Deltas cover all output in a render quantum, including any part
  // of the next block already copied when a credit goes back.
  const totals = Array<number>(9).fill(0)
  for (const [data] of port.postMessage.mock.calls) {
    data.forEach((count: number, i: number) => { totals[i] += count })
  }
  expect(totals).toEqual([0, 4, 0, 1236, 44, 64, 1, 0, 0])
})

it('protects the recovered tail but releases the next block on schedule under queue pressure', () => {
  const { port, send, block, render } = processorFixture(128)
  const make = (i: number) => block(0, 0, i * 192, Array(192).fill(i + 1))
  send(make(0))
  expect(render(64)[0]).toEqual(Array(128).fill(1))
  // Seven blocks arrive while the first still has 64 samples to play.
  send(...Array.from({ length: 7 }, (_, i) => make(i + 1)))
  expect(render(192)[0]).toEqual([...Array(64).fill(1), ...Array(64).fill(2)])
  expect(render(320)[0]).toEqual([...Array(64).fill(2), ...Array(64).fill(3)])
  expect(port.postMessage).toHaveBeenLastCalledWith([0, 1, 0, 128, 64, 0, 0, 0, 0])
})

it('plays all eight returning blocks once and reports the full interruption', async () => {
  const { send, render, port } = processorFixture(128)
  const clock = { sampleRate: 48_000, currentTime: 0, audioWorklet: { async addModule() {} } }
  const transfer = { postMessage: (batch: unknown[]) => send(...batch), onmessage: (_: { data: number[] }) => {}, close() {} }
  port.postMessage.mockImplementation(data => transfer.onmessage({ data }))
  vi.useFakeTimers()
  vi.stubGlobal('AudioWorkletNode', class {
    port = transfer
    connect() {}
    disconnect() {}
  })
  try {
    const mixer = await createPcmPlayout(clock as unknown as AudioContext, 1)
    const input = mixer.attach({} as AudioNode)
    const push = (marker: number) => input.push(960, samples => samples.fill(marker))
    expect(push(-1)).toBe(true)
    await vi.advanceTimersByTimeAsync(8)
    // The first block ends at 2304. No new audio for 128 ms.
    for (let t = 0; t < 2304; t += 128) render(t)
    const now = 2304 + 128 * 48
    clock.currentTime = now / 48_000
    for (let i = 1; i <= 8; i++) expect(push(i)).toBe(true)
    for (let t = now; t < now + 384; t += 128) expect(render(t)[0]).toEqual(Array(128).fill(0))
    await vi.advanceTimersByTimeAsync(8)
    const output = Array.from({ length: 60 }, (_, i) => render(now + 384 + i * 128)[0]).flat()
    for (let i = 0; i < 8; i++) expect(output.slice(i * 960, (i + 1) * 960)).toEqual(Array(960).fill(i + 1))
    expect(input.renderStats?.()).toEqual({
      renderedSamples: 9 * 960, missedSamples: 0, gapSamples: 136 * 48, gaps: 1, gapsOver20ms: 1, gapsOver150ms: 0,
    })
    mixer.close()
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
