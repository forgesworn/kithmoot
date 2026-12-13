import { describe, expect, it } from 'vitest'

const { stageProfile, stageSources, stageMeasurement, stageAudioPaths, stageRender } = await import(new URL('./realtime-stage.mjs', import.meta.url).href)

describe('forwarded stage measurements', () => {
  it('keeps stage controls off the default and mesh runs and bounds the second browser', () => {
    expect(stageProfile({}, [2, 4, 8], true)).toBeUndefined()
    const stage = { REALTIME_STAGE_CAMERAS: '4' }
    expect(() => stageProfile(stage, [16], false)).toThrow()
    expect(() => stageProfile(stage, [4], true)).toThrow()
    expect(() => stageProfile({ ...stage, REALTIME_STAGE_SECONDS: 'Infinity' }, [16], true)).toThrow()
    const split = { ...stage, REALTIME_STAGE_PORT: '62360', REALTIME_SECOND_BROWSER_DEVICES: '2' }
    expect(() => stageProfile(split, [16], true)).toThrow()
    expect(() => stageProfile({ ...split, REALTIME_SECOND_BROWSER_WS: 'ws://test.invalid/' }, [16], true)).toThrow()
    expect(stageProfile({ ...split, REALTIME_SECOND_BROWSER_WS: 'ws://127.0.0.1:62363/test' }, [16], true)).toMatchObject({ second: 2, cameras: 4 })
  })

  it('balances four camera slots across sixteen publishers without hiding either presentation', () => {
    const descriptions = Array.from({ length: 16 }, (_, sender) => (sender === 0 || sender === 15 ? ['camera', 'screen'] : ['camera'])
      .map(role => ({ role, sender, video: true, audio: true })))
    const subscribers = Array<number>(16).fill(0)
    for (let listener = 0; listener < 16; listener++) {
      const plan = stageSources(descriptions, listener, 4)
      expect(plan).toHaveLength(listener === 0 || listener === 15 ? 16 : 17)
      expect(plan.filter((s: { role: string; video?: boolean }) => s.role === 'camera' && s.video)).toHaveLength(4)
      for (const source of plan) {
        expect(source.sender).not.toBe(listener)
        expect(source.audio).toBe(true)
        if (source.role === 'screen') expect(source.video).toBe(true)
        else if (source.video) subscribers[source.sender]++
      }
    }
    expect(subscribers).toEqual(Array(16).fill(4))
  })

  it('separates directional audio stalls and subtracts setup drops without persisting identities', () => {
    const sample = (counts: number[], late = 3) => counts.map(audioFrames => ({
      adapter: { decoders: [{ audioFrames, audioDecodeDrops: { late, playoutQueue: 1 } }] },
    }))
    expect(stageAudioPaths([[{ sender: 'B' }], [{ sender: 'A' }]], ['A', 'B'], (i: number) => i === 1,
      sample([1, 2]), [sample([1, 5]), sample([9, 10], 6)])).toEqual({
      'second-first': { directions: 1, stalledWindows: 1, late: 3, playoutQueue: 0 },
      'first-second': { directions: 1, stalledWindows: 0, late: 3, playoutQueue: 0 },
    })
  })

  it('distinguishes stalled worklet output from healthy decoding and ignores pre-measurement gaps', () => {
    const samples = (rendered: number, missed: number, gaps: number) => ({
      audioFrames: 50 + missed, pcmRender: { renderedSamples: rendered, missedSamples: missed,
        gapSamples: gaps * 1500, gaps, gapsOver20ms: gaps, gapsOver150ms: 0 },
    })
    const row = (n: number) => [{ adapter: { decoders: [
      samples(n === 1 ? 0 : n * 960, n, n + 2), samples(n * 960, 0, 0),
    ] } }]
    const plan = [[{ role: 'camera' }, { role: 'screen' }]]
    expect(stageRender(plan, row(0), [row(1), row(2)])).toEqual({
      microphones: { directions: 1, stalledWindows: 1, renderedSamples: 1920, missedSamples: 2,
        gapSamples: 3000, gaps: 2, gapsOver20ms: 2, gapsOver150ms: 0 },
      shares: { directions: 1, stalledWindows: 0, renderedSamples: 1920, missedSamples: 0,
        gapSamples: 0, gaps: 0, gapsOver20ms: 0, gapsOver150ms: 0 },
    })
    expect(() => stageRender(plan, row(2), [row(1)])).toThrow('Invalid worklet output counter')
  })

  it('catches temporary freezes, off-page video, a red centre and a missing visible edge independently', () => {
    const plan = [[{ role: 'screen', video: true }, { role: 'camera' }]]
    const sample = (n: number, red: number, green: number) => [{
      media: [{ videoTime: n, pixels: [red, 0, 0, 255, 0, green] }, { width: 0 }],
      adapter: { decoders: [{ videoFrames: n }, { videoFrames: 0 }] },
    }]
    const baseline = sample(0, 0, 200)
    const ok = sample(6, 0, 200)
    expect(stageMeasurement(plan, [[6, 0]], baseline, [ok], 500)).toMatchObject({
      frozen: 0, unexpected: 0, redCentre: 0, missingEdge: 0, minFramesPerSecond: 12,
    })
    const fault = [sample(0, 255, 200), sample(3, 0, 0), ok]
    expect(stageMeasurement(plan, [[6, 1]], baseline, fault, 1500)).toMatchObject({
      frozen: 1, unexpected: 1, redCentre: 1, missingEdge: 1,
    })
  })
})
