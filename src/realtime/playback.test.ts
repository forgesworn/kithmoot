import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createRealtimeAudioMixer, REALTIME_AUDIO_MIXER_UNAVAILABLE, REALTIME_AUDIO_SOURCE_INVALID } from './playback.js'

class Track {
  readyState = 'live'
  stop = vi.fn(() => { this.readyState = 'ended' })
}
class Stream {
  constructor(readonly tracks: Track[] = []) {}
  getTracks() { return this.tracks }
  getAudioTracks() { return this.tracks }
}
function stream(track = new Track()): MediaStream { return new Stream([track]) as unknown as MediaStream }
interface TestNode { connect: Mock; disconnect: Mock }
interface TestParameter { value: number; setTargetAtTime: Mock }
interface TestGain extends TestNode { gain: TestParameter }
interface TestAnalyser extends TestNode {
  fftSize: number
  samples: number
  getFloatTimeDomainData: Mock<(array: Float32Array) => void>
}
function setup() {
  const nodes: TestNode[] = [], gains: TestGain[]= [], analysers: TestAnalyser[] = []
  const contexts: Context[] = [], output = new Track(), constructions: (AudioContextOptions & { sinkId?: unknown })[] = []
  let rejectNullSink = false, running = true, failSource = false
  function node(): TestNode {
    const value = { connect: vi.fn(), disconnect: vi.fn() }; nodes.push(value); return value
  }
  function parameter(value: number): TestParameter { return { value, setTargetAtTime: vi.fn() } }
  function gain(): TestGain { const value = { ...node(), gain: parameter(1) }; gains.push(value); return value }
  function analyser(): TestAnalyser {
    const value: TestAnalyser = { ...node(), fftSize: 2048, samples: .125,
      getFloatTimeDomainData: vi.fn((array: Float32Array): void => { array.fill(value.samples) }) }
    analysers.push(value); return value
  }
  class Context {
    currentTime = 42
    sampleRate = 48_000
    audioWorklet = { addModule: vi.fn(async () => {}) }
    state = running ? 'running' : 'suspended'
    close = vi.fn(async () => { this.state = 'closed' })
    resume = vi.fn(async () => {})
    createGain = gain
    createAnalyser = analyser
    sourceStreams: MediaStream[] = []
    createMediaStreamSource = vi.fn((stream: MediaStream) => {
      if (failSource) throw new Error('private source device detail')
      this.sourceStreams.push(stream); return node()
    })
    outputs: Track[] = []
    createMediaStreamDestination = vi.fn(() => {
      const track = this.outputs.length ? new Track() : output
      this.outputs.push(track)
      return { ...node(), stream: new Stream([track]) }
    })
    limiter = { ...node(), threshold: parameter(0), knee: parameter(0), ratio: parameter(1), attack: parameter(1), release: parameter(1) }
    createDynamicsCompressor = vi.fn(() => this.limiter)
    constructor(options: AudioContextOptions & { sinkId?: unknown }) {
      constructions.push(options)
      if (rejectNullSink && options.sinkId) throw new TypeError('Unsupported sink')
      contexts.push(this)
    }
  }
  const worklets: Worklet[] = []
  class Worklet {
    connect = vi.fn()
    disconnect = vi.fn()
    port = { close: vi.fn(), postMessage: vi.fn(), onmessage: (() => {}) as (event: { data: number[] }) => void }
    constructor(_context: unknown, _name: string, readonly options: AudioWorkletNodeOptions) { worklets.push(this) }
  }
  vi.stubGlobal('AudioWorkletNode', Worklet)
  vi.stubGlobal('AudioContext', Context)
  vi.stubGlobal('MediaStream', Stream)
  return { contexts, worklets, nodes, gains, analysers, output, constructions,
    rejectNullSink: () => { rejectNullSink = true }, failResume: () => { running = false }, failSource: () => { failSource = true } }
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('conference audio mixer', () => {
  it('uses one processing context and one exported stream for independently controlled sources', async () => {
    const b = setup(), first = new Track(), second = new Track(), mixer = await createRealtimeAudioMixer()
    mixer.attach('first', stream(first)); mixer.attach('second', stream(second), .5)
    expect(b.contexts).toHaveLength(1)
    expect(b.constructions).toEqual([{ sampleRate: 48000, latencyHint: 'interactive', sinkId: { type: 'none' } }])
    expect(mixer.stream.getAudioTracks()).toEqual([b.output])
    expect(b.contexts[0].sourceStreams.map(s => s.getAudioTracks())).toEqual([[first], [second]])
    expect(mixer.stats()).toEqual({ sources: 2, maxSources: 32, masterGain: 1 / Math.sqrt(1.25), closed: false })
    expect(b.gains[0].gain.setTargetAtTime).toHaveBeenLastCalledWith(1 / Math.sqrt(1.25), 42, .02)
    expect(b.contexts[0].limiter.ratio.value).toBe(20)
    expect(b.contexts[0].limiter.threshold.value).toBe(-3)
    mixer.close(); expect(first.stop).not.toHaveBeenCalled(); expect(second.stop).not.toHaveBeenCalled()
  })

  it('routes only selected inputs and ends their tracks on revocation, detach and close', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer()
    const caller = new Track(), lease = new AbortController(), next = new AbortController()
    mixer.attach('private', stream(caller))
    const decoded = await mixer.attachPcm('public')
    expect(() => mixer.programmeTrack('unknown', lease.signal)).toThrow()
    const allowed = mixer.programmeTrack('public', lease.signal)
    expect(allowed).not.toBe(b.output)
    expect(b.gains[1].connect).toHaveBeenCalledTimes(1)
    expect(b.gains[2].connect).toHaveBeenCalledTimes(2)
    expect(() => mixer.programmeTrack('public', next.signal)).toThrow()
    lease.abort()
    expect(allowed.readyState).toBe('ended')
    expect(() => mixer.programmeTrack('public', lease.signal)).toThrow()
    expect(b.gains[2].disconnect).toHaveBeenCalledWith(b.contexts[0].createMediaStreamDestination.mock.results[1].value)
    const second = mixer.programmeTrack('public', next.signal)
    decoded.close()
    expect(second.readyState).toBe('ended')
    mixer.attach('public', stream())
    expect(b.contexts[0].outputs).toHaveLength(3)
    const last = mixer.programmeTrack('public', next.signal)
    expect(b.output.readyState).toBe('live')
    mixer.close()
    next.abort()
    expect(last.readyState).toBe('ended')
    expect(caller.readyState).toBe('live')
  })

  it('bounds source admission and refuses duplicate IDs, invalid gains and empty or ended sources', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 2 }), ended = new Track(); ended.readyState = 'ended'
    expect(() => mixer.attach('', stream())).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(() => mixer.attach(' ', stream())).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(() => mixer.attach('x'.repeat(129), stream())).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    for (const gain of [-1, NaN, Infinity, 1.01]) expect(() => mixer.attach('bad', stream(), gain)).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(() => mixer.attach('empty', new Stream() as unknown as MediaStream)).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(() => mixer.attach('ended', stream(ended))).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(b.contexts[0].createMediaStreamSource).not.toHaveBeenCalled()
    mixer.attach('first', stream())
    expect(() => mixer.attach('first', stream())).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    mixer.attach('second', stream())
    expect(() => mixer.attach('third', stream())).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(mixer.stats().sources).toBe(2)
    mixer.close()
  })

  it('updates participant gain smoothly and recalculates headroom without counting muted inputs', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer()
    mixer.attach('first', stream()); mixer.attach('second', stream())
    expect(mixer.stats().masterGain).toBe(1 / Math.sqrt(2))
    mixer.setGain('first', 0)
    expect(b.gains[1].gain.setTargetAtTime).toHaveBeenCalledWith(0, 42, .02)
    expect(mixer.stats().masterGain).toBe(1)
    expect(() => mixer.setGain('unknown', .5)).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(() => mixer.setGain('first', Infinity)).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    mixer.setGain('first', 1)
    expect(mixer.stats().masterGain).toBe(1 / Math.sqrt(2))
    mixer.detach('second'); expect(mixer.stats().masterGain).toBe(1)
    mixer.close()
  })

  it('reports individual post-gain PCM levels without storing recordings', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer()
    mixer.attach('quiet', stream()); mixer.attach('speaking', stream())
    b.analysers[0].samples = 0; b.analysers[1].samples = .25
    expect(mixer.sampleRms('quiet')).toBe(0)
    expect(mixer.sampleRms('speaking')).toBe(.25)
    expect(b.analysers.map(a => a.fftSize)).toEqual([512, 512])
    expect(mixer.sampleRms('unknown')).toBe(0)
    mixer.detach('speaking'); expect(mixer.sampleRms('speaking')).toBe(0)
    mixer.close(); expect(mixer.sampleRms('quiet')).toBe(0)
  })

  it('detaches graphs once, reuses freed capacity and stops only the owned output on close', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 1 }), caller = new Track()
    mixer.attach('first', stream(caller)); const source = b.nodes.at(-1)!, level = b.gains[1], analyser = b.analysers[0]
    mixer.detach('first'); mixer.detach('first')
    expect(source.disconnect).toHaveBeenCalledOnce(); expect(level.disconnect).toHaveBeenCalledOnce(); expect(analyser.disconnect).toHaveBeenCalledOnce()
    expect(caller.stop).not.toHaveBeenCalled()
    mixer.attach('replacement', stream(caller)); mixer.close(); mixer.close()
    expect(mixer.stats()).toEqual({ sources: 0, maxSources: 1, masterGain: 1, closed: true })
    expect(b.output.stop).toHaveBeenCalledOnce(); expect(b.contexts[0].close).toHaveBeenCalledOnce()
    expect(caller.stop).not.toHaveBeenCalled()
    expect(() => mixer.attach('later', stream())).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
  })

  it('falls back to an ordinary processing context where null sinks are unsupported', async () => {
    const b = setup(); b.rejectNullSink()
    const mixer = await createRealtimeAudioMixer()
    expect(b.constructions).toHaveLength(2)
    expect(b.constructions[1]).toEqual({ sampleRate: 48000, latencyHint: 'interactive' })
    mixer.attach('first', stream()); expect(mixer.stats().sources).toBe(1)
    mixer.close()
  })

  it('can opt into 31 microphones and two presentation audio inputs', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 33 })
    try {
      for (let i = 0; i < 33; i++) await mixer.attachPcm(String(i), 1, i < 31 ? 'speech' : 'unchanged')
      expect(mixer.stats().sources).toBe(33)
      expect(b.worklets[0].options.outputChannelCount).toHaveLength(33)
      await expect(mixer.attachPcm('extra')).rejects.toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    } finally { mixer.close() }
  })

  it('rejects invalid capacity before allocating a context and closes failed startup resources', async () => {
    const b = setup()
    for (const maxSources of [0, 34, 1.5, NaN]) await expect(createRealtimeAudioMixer({ maxSources })).rejects.toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(b.contexts).toHaveLength(0)
    b.failResume()
    await expect(createRealtimeAudioMixer()).rejects.toThrow(REALTIME_AUDIO_MIXER_UNAVAILABLE)
    expect(b.output.stop).toHaveBeenCalledOnce(); expect(b.contexts[0].close).toHaveBeenCalledOnce()
  })

  it('does not retain failed source creation or leak private exception details', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer(); b.failSource()
    expect(() => mixer.attach('source', stream())).toThrow(REALTIME_AUDIO_SOURCE_INVALID)
    expect(mixer.stats().sources).toBe(0)
    mixer.close()
  })

  it('shares one PCM processor, keeps volume and meters independent and releases only the selected input', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 2 })
    const [first, second] = await Promise.all([mixer.attachPcm('first'), mixer.attachPcm('second', .5)])
    expect(b.contexts[0].audioWorklet.addModule).toHaveBeenCalledOnce()
    expect(b.contexts[0].sourceStreams).toEqual([])
    expect(b.worklets).toHaveLength(1)
    const [worklet] = b.worklets
    expect(worklet.options.outputChannelCount).toEqual([1, 1])
    expect(worklet.connect.mock.calls).toEqual([[b.gains[1], 0], [b.gains[2], 1]])
    mixer.setGain('first', 0)
    b.analysers[0].samples = 0
    expect(mixer.sampleRms('first')).toBe(0)
    expect(mixer.sampleRms('second')).toBe(.125)
    const copy = (samples: Float32Array) => { samples.fill(.2) }
    expect(second.push(960, copy)).toBe(true)
    first.close()
    const replacement = await mixer.attachPcm('first')
    first.close()
    expect(mixer.stats().sources).toBe(2)
    expect(worklet.disconnect.mock.calls).toEqual([[b.gains[1], 0]])
    expect(replacement.push(960, copy)).toBe(true)
    mixer.close()
    expect(worklet.port.close).toHaveBeenCalledOnce()
  })

  it('reports only current scheduled audio for an attached PCM input', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 1 })
    try {
      const input = await mixer.attachPcm('voice')
      expect(input.leadMs!()).toBe(0)
      expect(input.push(960, samples => samples.fill(.1))).toBe(true)
      const first = input.leadMs!()
      expect(first).toBeGreaterThanOrEqual(40)
      b.contexts[0].currentTime += .01
      expect(input.leadMs!()).toBeCloseTo(first - 10, 1)
      input.reset()
      expect(input.leadMs!()).toBe(0)
      input.push(960, () => {})
      input.close()
      expect(input.leadMs!()).toBe(0)
    } finally { mixer.close() }
  })

  it('retains per-slot queue credits across resets and resumes when the processor releases them', async () => {
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 1 })
    const first = await mixer.attachPcm('first'), [worklet] = b.worklets
    const copy = vi.fn()
    for (let i = 0; i < 8; i++) {
      expect(first.push(960, copy)).toBe(true)
      first.reset()
    }
    first.close()
    const replacement = await mixer.attachPcm('replacement')
    expect(replacement.push(960, copy)).toBe(false)
    expect(copy).toHaveBeenCalledTimes(8)
    worklet.port.onmessage({ data: [0, 8, 0, 123, 4, 5, 1, 0, 0] })
    expect(replacement.push(960, copy)).toBe(true)
    expect(replacement.renderStats?.().renderedSamples).toBe(0)
    worklet.port.onmessage({ data: [0, 1, 9, 959, 1, 2, 1, 0, 0] })
    expect(replacement.renderStats?.()).toEqual({ renderedSamples: 959, missedSamples: 1,
      gapSamples: 2, gaps: 1, gapsOver20ms: 0, gapsOver150ms: 0 })
    mixer.close()
  })

  it('batches transfers from different sources and orders staged audio before a slot reset', async () => {
    vi.useFakeTimers()
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 2 })
    const [first, second] = await Promise.all([mixer.attachPcm('first'), mixer.attachPcm('second')])
    const { port } = b.worklets[0]
    const copy = (sample: number) => (audio: Float32Array) => { audio.fill(sample) }
    expect(first.push(2, copy(.25))).toBe(true)
    expect(second.push(4, copy(.5))).toBe(true)
    expect(port.postMessage).not.toHaveBeenCalled()
    await vi.runOnlyPendingTimersAsync()
    expect(port.postMessage).toHaveBeenCalledOnce()
    const [blocks, transfer] = port.postMessage.mock.calls[0]
    expect(blocks).toEqual([
      expect.objectContaining({ slot: 0, epoch: 0, samples: new Float32Array([.25, .25]) }),
      expect.objectContaining({ slot: 1, epoch: 0, samples: new Float32Array([.5, .5, .5, .5]) }),
    ])
    expect(transfer).toEqual(blocks.map((block: { samples: Float32Array }) => block.samples.buffer))

    expect(first.push(2, copy(.75))).toBe(true)
    first.reset()
    expect(port.postMessage.mock.calls[1][0]).toEqual([expect.objectContaining({ slot: 0, epoch: 0 })])
    expect(port.postMessage.mock.calls[2][0]).toEqual([{ slot: 0, epoch: 1, clear: true }])
    expect(second.push(2, copy(1))).toBe(true)
    port.postMessage.mockClear()
    mixer.close()
    await vi.runOnlyPendingTimersAsync()
    expect(port.postMessage).not.toHaveBeenCalled()
  })

  it('lets a producer absorb a 60 ms scheduling delay without a hole or a change to the sound', async () => {
    vi.useFakeTimers()
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 2, playout: 'programme' })
    const speech = await mixer.attachPcm('mic', 1, 'speech')
    const share = await mixer.attachPcm('share')
    const { port } = b.worklets[0]
    const send = async (stamp: number) => {
      for (const input of [speech, share]) expect(input.push(960, data => data.fill(stamp))).toBe(true)
      await vi.advanceTimersByTimeAsync(8)
      return port.postMessage.mock.calls.at(-1)![0] as { start: number; samples: Float32Array }[]
    }
    const first = await send(.25)
    const start = 42 * 48_000 + 88 * 48
    expect(first.map(block => block.start)).toEqual([start, start])
    // The second block is due after 20 ms but only arrives at 80 ms.
    b.contexts[0].currentTime += .080
    const second = await send(.5)
    expect(second.map(block => block.start)).toEqual([start + 960, start + 960])
    for (const block of second) expect(block.samples).toEqual(new Float32Array(960).fill(.5))
    // Keep the existing 150 ms ceiling even when more blocks arrive together.
    for (let i = 0; i < 6; i++) await send(.75)
    // Return the first credit on each slot. The next block is now 168 ms
    // ahead, so the time limit alone must refuse it.
    for (const index of [0, 1]) port.onmessage({ data: [index, 1, 0, 960, 0, 0, 0, 0, 0] })
    expect(speech.push(960, vi.fn())).toBe(false)
    expect(share.push(960, vi.fn())).toBe(false)
    mixer.close()
  })

  it('only takes the extra producer reserve at startup and reset, never again during an underrun', async () => {
    vi.useFakeTimers()
    const b = setup(), mixer = await createRealtimeAudioMixer({ playout: 'programme' })
    const input = await mixer.attachPcm('voice', 1, 'speech')
    const { port } = b.worklets[0]
    const push = async () => {
      expect(input.push(960, samples => samples.fill(.25))).toBe(true)
      await vi.advanceTimersByTimeAsync(8)
      return port.postMessage.mock.calls.at(-1)![0][0].start as number
    }
    const first = await push()
    const now = first + 960 + 48 * 50
    b.contexts[0].currentTime = (now - .1) / 48_000
    expect(await push()).toBe(now + 20 * 48)
    input.reset()
    expect(await push()).toBe(now + 88 * 48)
    mixer.close()
  })

  it('hands off a near-deadline block in time, flushing the other slots exactly once', async () => {
    vi.useFakeTimers()
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 2 })
    const first = await mixer.attachPcm('voice', 1, 'speech'), second = await mixer.attachPcm('share')
    const { port } = b.worklets[0]
    const copy = (samples: Float32Array) => { samples.fill(.25) }
    expect(first.push(960, copy)).toBe(true)
    await vi.advanceTimersByTimeAsync(8)
    const start = port.postMessage.mock.calls[0][0][0].start
    const next = start + 960
    // Only 4 ms left. The ordinary 8 ms handoff would lose the attack.
    b.contexts[0].currentTime = (next - 192) / 48_000
    expect(second.push(960, copy)).toBe(true)
    expect(port.postMessage).toHaveBeenCalledTimes(1)
    expect(first.push(960, copy)).toBe(true)
    expect(port.postMessage.mock.calls[1][0]).toEqual([
      expect.objectContaining({ slot: 1 }),
      expect.objectContaining({ slot: 0, start: next }),
    ])
    await vi.runOnlyPendingTimersAsync()
    expect(port.postMessage).toHaveBeenCalledTimes(2)
    mixer.close()
  })

  it.each([[0, 20], [4, 20], [8, 20], [9, 20], [12, 20], [13, 33], [79, 99], [80, 92], [119, 131], [120, 128], [130, 138], [180, 188]])(
    'resumes after a %i ms underrun without replaying or clipping the next block', async (late, expected) => {
      vi.useFakeTimers()
      const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 1 })
      const input = await mixer.attachPcm('speech', 1, 'speech')
      const { port } = b.worklets[0]
      expect(input.push(960, samples => samples.fill(.25))).toBe(true)
      await vi.advanceTimersByTimeAsync(8)
      const end = port.postMessage.mock.calls[0][0][0].start + 960
      b.contexts[0].currentTime = (end + late * 48 - .1) / 48_000
      expect(input.push(960, samples => samples.fill(.5))).toBe(true)
      if ((late >= 8 && late <= 12) || late >= 80) expect(port.postMessage).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(8)
      const [block] = port.postMessage.mock.calls[1][0]
      expect(block.start - end).toBe(expected * 48)
      expect(block.samples).toEqual(new Float32Array(960).fill(.5))
      mixer.close()
    },
  )

  it.each(['speech', 'unchanged'] as const)('fits a full returning %s burst without extending the queue', async mode => {
    vi.useFakeTimers()
    const b = setup(), mixer = await createRealtimeAudioMixer({ playout: 'programme' })
    const input = await mixer.attachPcm('voice', 1, mode)
    const { port } = b.worklets[0]
    const push = (value: number) => input.push(960, samples => samples.fill(value))
    expect(push(0)).toBe(true)
    await vi.advanceTimersByTimeAsync(8)
    const end = port.postMessage.mock.calls[0][0][0].start + 960
    port.onmessage({ data: [0, 1, 0, 960, 0, 0, 0, 0, 0] })
    port.postMessage.mockClear()

    const now = end + 130 * 48
    b.contexts[0].currentTime = (now - .1) / 48_000
    for (let i = 0; i < 8; i++) expect(push(i / 8)).toBe(true)
    // Transfer the first block immediately. Even when the ninth
    // would fit in time, it still needs the first block's credit.
    expect(port.postMessage).toHaveBeenCalledTimes(1)
    expect(port.postMessage.mock.calls[0][0]).toHaveLength(1)
    b.contexts[0].currentTime += .020
    expect(push(1)).toBe(false)
    await vi.advanceTimersByTimeAsync(8)
    const blocks = port.postMessage.mock.calls.flatMap(([batch]) => batch)
    expect(blocks).toHaveLength(8)
    blocks.forEach((block, i) => {
      expect(block.start).toBe(now + 8 * 48 + i * 960)
      expect(block.samples[0]).toBe(i / 8)
    })
    b.contexts[0].currentTime += .008
    port.onmessage({ data: [0, 1, 0, 960, 0, 0, 0, 0, 0] })
    expect(push(1)).toBe(true)
    mixer.close()
  })

  it('transfers audio immediately while the page is hidden', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('document', { hidden: true })
    const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 1 })
    const input = await mixer.attachPcm('first'), { port } = b.worklets[0]
    expect(input.push(960, samples => { samples.fill(.25) })).toBe(true)
    expect(port.postMessage).toHaveBeenCalledOnce()
    expect(port.postMessage.mock.calls[0][0]).toEqual([expect.objectContaining({ start: 42 * 48_000 + 960 })])
    expect(vi.getTimerCount()).toBe(0)
    mixer.close()
  })
})

/** A decoder supplies 20 ms per tick. Release worklet credits only when
 * the simulated playback clock reaches the last sample of each block. */
async function replay(clockRate: number, speech: boolean, burst: 'none' | 'initial' | 'periodic' = 'none') {
  vi.stubGlobal('document', { hidden: true })
  const b = setup(), mixer = await createRealtimeAudioMixer({ maxSources: 1 })
  const input = await mixer.attachPcm('speaker', 1, speech ? 'speech' : 'unchanged')
  const { port } = b.worklets[0]
  const ends: number[] = [], markers: number[] = []
  let refused = 0, maxLead = 0, shortened = 0, rendered = 0, gap = 0
  let lastEnd = 0, lastSample = 0, maxStep = 0, voicedFrames = 0, positive = 0, sounding = false
  const block = new Float32Array(960)
  for (let n = 0; n < 1500; n++) {
    // A five-block initial burst establishes a stable 100 ms lead.
    // Catch up after one second, when the burst has drained.
    // Periodic stalls hold four blocks every 520 ms and then release
    // them together. The decoder supplies the same number of samples.
    const tick = burst === 'periodic' ? n + Math.max(0, 4 - n % 26)
      : burst === 'initial' && n < 50 ? Math.max(0, n - 4) : n
    const now = Math.round(tick * 960 * clockRate)
    b.contexts[0].currentTime = now / 48_000
    while (ends.length && ends[0] <= now) {
      ends.shift()
      port.onmessage({ data: [0, 1, 0, 960, 0, 0, 0, 0, 0] })
    }
    // One 500 ms voiced marker per second. Fundamental plus a harmonic.
    for (let i = 0; i < block.length; i++) {
      const t = ((n % 50) * 960 + i) / 48_000
      const phase = 2 * Math.PI * 160 * t
      block[i] = t < .5 ? .7 * Math.sin(phase) + .2 * Math.sin(phase * 3) : 0
    }
    if (!input.push(960, samples => samples.set(block))) { refused++; continue }
    const [{ start, samples }] = port.postMessage.mock.calls.at(-1)![0] as { start: number; samples: Float32Array }[]
    const voiced = samples.some(x => x > .3)
    if (voiced && !sounding) markers.push(rendered)
    if (voiced) voicedFrames += samples.length
    sounding = voiced
    for (const sample of samples) {
      if (sample > .01 && lastSample <= .01) positive++
      maxStep = Math.max(maxStep, Math.abs(sample - lastSample))
      lastSample = sample
    }
    if (lastEnd) gap = Math.max(gap, start - lastEnd)
    lastEnd = start + samples.length
    ends.push(lastEnd)
    maxLead = Math.max(maxLead, start - now)
    shortened += 960 - samples.length
    rendered += samples.length
  }
  mixer.close()
  return { refused, gap, maxLead, shortened, markers, voicedFrames, positive, maxStep }
}

it('keeps each voiced marker continuous when the render clock runs 3% slow', async () => {
  const playback = await replay(.97, true)
  expect(playback.refused).toBe(0)
  expect(playback.gap).toBe(0)
  expect(playback.markers).toHaveLength(30)
  playback.markers.forEach((frame, i) => expect(Math.abs(frame - i * 48_000 * .97)).toBeLessThan(48 * 112))
  expect(playback.positive * 48_000 / playback.voicedFrames).toBeCloseTo(160, 0)
  expect(playback.maxStep).toBeLessThan(.03)
  expect(playback.maxLead).toBeLessThan(48 * 132)
  expect(playback.shortened).toBeLessThanOrEqual(1500 * 960 * .05)
})

it('does not shorten healthy speech or apply speech pacing to shared audio', async () => {
  const normal = await replay(1, true)
  expect(normal.shortened).toBe(0)
  expect(normal.refused).toBe(0)
  const screen = await replay(.97, false)
  expect(screen.shortened).toBe(0)
  expect(screen.refused).toBe(39)
})

it('preserves the buffer during a burst followed by a catch-up gap', async () => {
  const playback = await replay(1, true, 'initial')
  expect(playback.maxLead).toBe(48 * 100)
  expect(playback.shortened).toBe(0)
  expect(playback.refused).toBe(0)
  expect(playback.gap).toBe(0)
})

it('keeps each voiced marker continuous when the render clock runs 3% fast', async () => {
  const playback = await replay(1.03, true)
  expect(playback.refused).toBe(0)
  expect(playback.gap).toBe(0)
  expect(playback.markers).toHaveLength(30)
  playback.markers.forEach((frame, i) => expect(Math.abs(frame - i * 48_000 * 1.03)).toBeLessThan(48 * 20))
  expect(playback.positive * 48_000 / playback.voicedFrames).toBeCloseTo(160, 0)
  expect(playback.maxStep).toBeLessThan(.03)
  expect(playback.maxLead).toBeLessThanOrEqual(48 * 26)
  expect(-playback.shortened).toBeLessThanOrEqual(1500 * 960 * .05)
  const screen = await replay(1.03, false)
  expect(screen.shortened).toBe(0)
  expect(screen.gap).toBeGreaterThan(0)
})

it('keeps voiced markers continuous through recurring stalls and a 1% fast render clock', async () => {
  const playback = await replay(1.01, true, 'periodic')
  expect(playback.gap).toBe(0)
  expect(playback.refused).toBe(0)
  expect(playback.markers).toHaveLength(30)
  expect(playback.positive * 48_000 / playback.voicedFrames).toBeCloseTo(160, 0)
  expect(playback.maxStep).toBeLessThan(.03)
  playback.markers.forEach((frame, i) => expect(Math.abs(frame - i * 48_000 * 1.01)).toBeLessThan(48 * 20))
  expect(playback.maxLead).toBeLessThan(48 * 110)
  expect(-playback.shortened).toBeLessThanOrEqual(1500 * 960 * .05)
  const steady = await replay(1, true, 'periodic')
  expect(steady.shortened).toBe(0)
  expect(steady.gap).toBe(0)
  expect(steady.refused).toBe(0)
})
