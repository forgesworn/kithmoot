import { describe, expect, it } from 'vitest'

const { stageProfile, producerPort, stageSources, stageVideo, stageAudioPaths, stageRender, stageMonitor, operatorTimerSummary } = await import(new URL('./realtime-stage.mjs', import.meta.url).href)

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

  it('supports the six-person baseline through the 32-person presentation trial', () => {
    const env = { REALTIME_STAGE_CAMERAS: '4' }
    expect(stageProfile(env, [6, 12, 16, 24, 32], true).cameras).toBe(4)
    expect(() => stageProfile(env, [33], true)).toThrow()
    expect(() => stageProfile(env, [32], false)).toThrow()
  })

  it('only enables a longer batch comparison on the full negotiated stage', () => {
    const env = { REALTIME_STAGE_CAMERAS: '4', REALTIME_STAGE_AUDIO_BATCH_MS: '8' }
    expect(stageProfile({ REALTIME_STAGE_CAMERAS: '4' }, [16], true).stageAudioBatchMs).toBe('adaptive')
    expect(stageProfile({ ...env, REALTIME_STAGE_AUDIO_BATCH_MS: 'adaptive' }, [16], true).stageAudioBatchMs).toBe('adaptive')
    expect(stageProfile({ ...env, REALTIME_STAGE_AUDIO_BATCH_MS: '4' }, [16], true).stageAudioBatchMs).toBe(4)
    expect(stageProfile(env, [16], true).stageAudioBatchMs).toBe(8)
    expect(stageProfile(env, [12, 16, 24, 32], true).stageAudioBatchMs).toBe(8)
    expect(() => stageProfile({ ...env, REALTIME_STAGE_AUDIO_BATCH_MS: '9' }, [16], true)).toThrow()
    expect(() => stageProfile({ ...env, REALTIME_AUDIO_BATCHING: '0' }, [16], true)).toThrow()
    expect(() => stageProfile(env, [8, 16], true)).toThrow()
    expect(() => stageProfile({ REALTIME_STAGE_AUDIO_BATCH_MS: '8' }, [16], true)).toThrow()
  })

  it('can put the entire stage on a private browser while reserving a separate producer port', () => {
    const env = { REALTIME_STAGE_CAMERAS: 'all', REALTIME_STAGE_PORT: '62360', REALTIME_RELAY_PORT: '62361',
      REALTIME_SECOND_BROWSER_DEVICES: '16', REALTIME_SECOND_BROWSER_WS: 'ws://127.0.0.1:62363/stage' }
    const stage = stageProfile(env, [16], true)
    const audience = { port: 62362, remote: [{ endpoint: 'ws://127.0.0.1:62364/audience' }] }
    expect(stage.second).toBe(16)
    expect(() => stageProfile(env, [12, 16], true)).toThrow()
    expect(producerPort(env, [16], stage, false)).toBe(0)
    expect(producerPort(env, [16], { ...stage, second: 14 }, audience)).toBe(0)
    expect(() => producerPort(env, [16], stage, audience)).toThrow()
    expect(producerPort(env, [16], stage, { ...audience, ingest: 'whip' })).toBe(0)
    for (const port of ['1', '1024.5', '65536', '62360', '62361', '62362', 'NaN']) {
      expect(() => producerPort({ ...env, REALTIME_PRODUCER_PORT: port }, [16], stage, audience)).toThrow()
    }
    const configured = { ...env, REALTIME_PRODUCER_PORT: '62365' }
    expect(producerPort(configured, [16], stage, audience)).toBe(62365)
    expect(producerPort(configured, [16], { ...stage, second: 15 }, audience)).toBe(62365)
    expect(() => producerPort(configured, [16], stage, false)).toThrow()
    expect(() => producerPort(configured, [16], stage, { ...audience, remote: [{ endpoint: stage.endpoint }] })).toThrow()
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

  it('keeps the full broadcast gallery while other listeners take only their page', () => {
    const descriptions = Array.from({ length: 16 }, (_, sender) =>
      (sender === 0 || sender === 15 ? ['camera', 'screen'] : ['camera'])
        .map(role => ({ role, sender, video: true, audio: true })))
    for (const cameras of [1, 4, 15]) {
      const plan = descriptions.map((_, i) => stageSources(descriptions, i, cameras, 1))
      for (const [listener, sources] of plan.entries()) {
        const pictures = sources.filter((s: { role: string; video?: boolean }) => s.role === 'camera' && s.video)
        expect(pictures).toHaveLength(listener === 1 ? 15 : cameras)
        expect(sources).toEqual(listener === 1
          ? descriptions.filter((_, sender) => sender !== 1).flat()
          : stageSources(descriptions, listener, cameras))
      }
      expect(plan.flat()).toHaveLength(270)
    }
  })

  it('separates directional audio stalls and subtracts setup drops without persisting identities', () => {
    const sample = (counts: number[], late = 3) => counts.map(audioFrames => ({
      adapter: { decoders: [{ audioFrames, audioDecodeDrops: { late, decoderQueue: 2 * late, playoutQueue: 1 } }] },
    }))
    expect(stageAudioPaths([[{ sender: 'B' }], [{ sender: 'A' }]], ['A', 'B'], (i: number) => i === 1,
      sample([1, 2]), [sample([1, 5]), sample([9, 10], 6)])).toEqual({
      'second-first': { directions: 1, stalledWindows: 1, late: 3, decoderQueue: 6, playoutQueue: 0 },
      'first-second': { directions: 1, stalledWindows: 0, late: 3, decoderQueue: 6, playoutQueue: 0 },
    })
  })

  it('locates real output gaps even when both decoders keep advancing', () => {
    const row = (n: number) => [0, 1].map(i => ({ adapter: { decoders: [{
      audioFrames: 10 + n, audioDecodeDrops: { late: 0, decoderQueue: 0, playoutQueue: 0 },
      pcmRender: { renderedSamples: 960 * n, missedSamples: 0, gapSamples: 2000 * (1 + i * n),
        gaps: 1 + i * n, gapsOver20ms: 1 + i * n, gapsOver150ms: 0 },
    }] } }))
    const paths = stageAudioPaths([[{ sender: 'B' }], [{ sender: 'A' }]], ['A', 'B'], (i: number) => i === 1,
      row(0), [row(1), row(2)])
    expect(paths['first-second']).toMatchObject({ stalledWindows: 0, render: { gapsOver20ms: 2, gapSamples: 4000 } })
    expect(paths['second-first'].render.gapsOver20ms).toBe(0)
    const invalid = row(2)
    invalid[0].adapter.decoders[0].audioDecodeDrops.decoderQueue = -1
    expect(() => stageAudioPaths([[{ sender: 'B' }], [{ sender: 'A' }]], ['A', 'B'], (i: number) => i === 1,
      row(0), [invalid])).toThrow('Invalid audio drop counter')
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

  it('attributes each resumed gap to one sampling interval and tracks producer inputs separately', () => {
    const plan = [[{ sender: 'B', role: 'camera' }], [{ sender: 'A', role: 'camera' }, { sender: 'A', role: 'screen' }]]
    const decoder = (n: number) => ({ audioFrames: n, audioDecodeDrops: { late: 0, decoderQueue: 0, playoutQueue: 0 },
      pcmRender: { renderedSamples: n * 960, missedSamples: 0, gapSamples: n * 8000, gaps: n, gapsOver20ms: n, gapsOver150ms: n } })
    const row = (n: number) => [[decoder(n)], [decoder(2), decoder(n + 1)]].map(decoders => ({
      adapter: { decoders }, media: decoders.map(() => ({ width: 0 })), sourceTracksLive: true, transport: { ready: true }, errors: [],
    }))
    const monitor = stageMonitor(plan, ['A', 'B'], () => false, row(1), 1, true)
    monitor.observe(row(1), 510)
    monitor.observe(row(3), 1060)
    monitor.observe(row(4), 1590)
    const report = monitor.finish([[0], [0, 0]], 1590)
    expect(report.producerInputs).toEqual([
      { sender: 0, role: 'camera', firstGapOver20ms: null, gapsOver20ms: 0, gapsOver150ms: 0,
        gapSamples: 0, missedSamples: 0, late: 0, decoderQueue: 0, playoutQueue: 0 },
      { sender: 0, role: 'screen', firstGapOver20ms: { fromMs: 510, toMs: 1060 }, gapsOver20ms: 3, gapsOver150ms: 3,
        gapSamples: 24000, missedSamples: 0, late: 0, decoderQueue: 0, playoutQueue: 0 },
    ])
    expect(report.gapWindows).toEqual([
      { fromMs: 510, toMs: 1060, over20ms: 4, over150ms: 4, producerOver20ms: 2, producerOver150ms: 2 },
      { fromMs: 1060, toMs: 1590, over20ms: 2, over150ms: 2, producerOver20ms: 1, producerOver150ms: 1 },
    ])
  })

  it('keeps arrival and decoder peaks for each producer input and two intervals around a resumed gap', () => {
    const interval = (longestMs: number) => ({ count: 22, longestMs })
    const row = (n: number, rx: number, output: number) => [{
      producerCadence: [{ received: interval(rx), submitted: interval(50), decoded: interval(output) }],
      adapter: { decoders: [{ audioFrames: n, audioDecodeDrops: { late: n, decoderQueue: 0, playoutQueue: 0 },
        pcmRender: { renderedSamples: n * 960, missedSamples: 0, gapSamples: n * 8000, gaps: n, gapsOver20ms: n, gapsOver150ms: n } }] },
      media: [{ width: 0 }], sourceTracksLive: true, transport: { ready: true }, errors: [],
    }]
    const monitor = stageMonitor([[{ sender: 'B', role: 'camera' }]], ['A', 'B'], () => false, row(1, 500, 501), 0, true)
    monitor.observe(row(1, 250, 100), 500)
    monitor.observe(row(2, 30, 320), 1000)
    for (let n = 3; n <= 20; n++) monitor.observe(row(n, 51, 60), n * 500)
    const { peaks, examples } = monitor.finish([[0]], 10000).producerCadence
    expect(peaks[0].received).toEqual({ longestMs: 250, fromMs: 0, toMs: 500 })
    expect(peaks[0].decoded).toEqual({ longestMs: 320, fromMs: 500, toMs: 1000 })
    expect(examples).toHaveLength(12)
    expect(examples[0].previous[0].received).toEqual(interval(250))
    expect(examples[0].current[0].decoded).toEqual(interval(320))
    const missing = row(21, 22, 23).map(({ producerCadence, ...other }) => other)
    expect(() => monitor.observe(missing, 10500)).toThrow('Missing producer audio timing')
    expect(() => monitor.observe(row(21, NaN, 60), 10500)).toThrow('Missing producer audio timing')
  })

  it.each([1, undefined])('relates affected paths to browser work without exposing identities (producer %s)', producer => {
    const clients = ['private-presenter', 'private-producer', 'private-speaker']
    const plan = clients.map(listener => clients.flatMap((sender, i) => sender === listener ? []
      : [{ sender, role: 'camera' }, ...(i === 0 ? [{ sender, role: 'screen' }] : [])]))
    const rows = (counts: number[][], intervals: number[]) => counts.map((ns, index) => ({
      cameraIntervalMs: intervals[index], sourceTracksLive: true, transport: { ready: true }, errors: [],
      media: ns.map(() => ({ width: 0 })),
      adapter: { decoders: ns.map(n => ({
        audioFrames: n, audioDecodeDrops: { late: n, decoderQueue: 0, playoutQueue: 0 },
        pcmRender: { renderedSamples: n * 960, missedSamples: 0, gapSamples: n * 8000,
          gaps: n, gapsOver20ms: n, gapsOver150ms: n },
      })) },
    }))
    const before = [[1, 1], [1, 1, 1], [1, 1, 1]]
    const monitor = stageMonitor(plan, clients, () => false, rows(before, [800, 50, 50]), producer, true)
    monitor.observe(rows(before, [212, 51, 52]), 500)
    const after = [[1, 1], [3, 2, 2], [2, 1, 1]]
    monitor.observe(rows(after, [50, 305, 60]), 1010)
    monitor.observe(rows(after, [50, 50, 50]), 1510)
    const report = monitor.finish(before, 1510).severeAudio
    expect(report).toEqual({
      windows: 1, examples: [{
        fromMs: 500, toMs: 1010, cameraIntervalMs: [50, 305, 60], previousCameraIntervalMs: [212, 51, 52],
        // Listener, sender, source, resumed gap count and late decoder drops.
        paths: [[1, 0, 'camera', 2, 2], [1, 0, 'screen', 1, 1], [1, 2, 'camera', 1, 1], [2, 0, 'camera', 1, 1]],
      }],
    })
    expect(JSON.stringify(report)).not.toContain('private-')
  })

  it('bounds examples, counts all severe windows and excludes setup timings', () => {
    const plan = [[{ sender: 'B', role: 'camera' }]]
    const row = (n: number) => [{
      cameraIntervalMs: n === 0 ? 900 : undefined,
      sourceTracksLive: true, transport: { ready: true }, errors: [], media: [{ width: 0 }],
      adapter: { decoders: [{
        audioFrames: n, audioDecodeDrops: { late: 0, decoderQueue: 0, playoutQueue: 0 },
        pcmRender: { renderedSamples: n * 960, missedSamples: 0, gapSamples: n * 8000,
          gaps: n, gapsOver20ms: n, gapsOver150ms: n },
      }] },
    }]
    const monitor = stageMonitor(plan, ['A', 'B'], () => false, row(0), 0, true)
    for (let n = 1; n <= 20; n++) monitor.observe(row(n), n * 500)
    const report = monitor.finish([[0]], 10000)
    expect(report.severeAudio.windows).toBe(20)
    expect(report.severeAudio.examples).toHaveLength(12)
    expect(report.severeAudio.examples[0]).toEqual({
      fromMs: 0, toMs: 500, cameraIntervalMs: [null], previousCameraIntervalMs: null, paths: [[0, 1, 'camera', 1, 0]],
    })
    expect(report.gapWindows).toHaveLength(20)
  })

  it('keeps early faults and exact counter deltas across a sustained stage run', () => {
    const plan = [[{ sender: 'B', role: 'camera', video: true }, { sender: 'B', role: 'screen', video: true }]]
    const rows = (n: number) => [{
      sourceTracksLive: true, transport: { ready: true }, errors: n === 1 ? ['error'] : [],
      media: [{ role: 'camera', videoTime: n, markerValid: true, latencyMs: 15 }, {
        role: 'screen', videoTime: n, pixels: [n === 1 ? 255 : 0, 0, 0, 255, 0, 200],
      }],
      adapter: { decoders: [0, 1].map(i => ({
        videoFrames: n < 3 ? 0 : n,
        audioFrames: n === 1 ? 0 : n,
        audioDecodeDrops: { late: n, decoderQueue: 0, playoutQueue: 0 },
        pcmRender: { renderedSamples: 960 * n, missedSamples: 0, gapSamples: 0, gaps: i * Math.min(1, n),
          gapsOver20ms: i * Math.min(1, n), gapsOver150ms: 0 },
      })) },
    }]
    const monitor = stageMonitor(plan, ['A', 'B'], () => false, rows(0), 0, true)
    for (let n = 1; n <= 7200; n++) monitor.observe(rows(n), 500 * n)
    const report = monitor.finish([[7200, 7200]], 3600000)
    expect(report).toMatchObject({
      healthy: false, video: { redCentre: 1, frozen: 2, minFramesPerSecond: 2 },
      audioPaths: { 'first-first': { directions: 2, late: 14400, stalledWindows: 2, render: { directions: 2 } } },
      render: { shares: { directions: 1, gapsOver20ms: 1 }, microphones: { directions: 1, renderedSamples: 6912000 } },
      gapWindows: [{ fromMs: 0, toMs: 500, over20ms: 1, producerOver20ms: 1 }],
    })
    expect(report.producerInputs).toHaveLength(2)
    expect(report.producerInputs[1]).toMatchObject({ firstGapOver20ms: { fromMs: 0, toMs: 500 }, late: 7200 })
    expect(report.stalledDirectionsPerWindow).toHaveLength(7200)
    expect(report.stalledDirectionsPerWindow.slice(0, 2)).toEqual([2, 0])
  })

  it('keeps camera freezes during a requested pause separate from frozen shares without waiving either', () => {
    const video = stageVideo([[{ role: 'camera', video: true }, { role: 'screen', video: true }]])
    const sample = (pauseRequested: boolean) => [{
      media: [{ videoTime: 1, pauseRequested }, { videoTime: 1, pixels: [0, 0, 0, 255, 0, 200] }],
      adapter: { decoders: [{ videoFrames: 4 }, { videoFrames: 4 }] },
    }]
    video.observe(sample(false), sample(true))
    expect(video.finish([[0, 0]], 500)).toMatchObject({ frozen: 2, frozenScreens: 1, pauseRequested: 1, frozenDuringRequest: 0 })
    video.observe(sample(true), sample(true))
    expect(video.finish([[0, 0]], 1000)).toMatchObject({ frozen: 2, frozenScreens: 1, pauseRequested: 1, frozenDuringRequest: 1 })
  })

  it('catches temporary freezes, off-page video, a red centre and a missing visible edge independently', () => {
    const plan = [[{ role: 'screen', video: true }, { role: 'camera' }]]
    const sample = (n: number, red: number, green: number) => [{
      media: [{ videoTime: n, pixels: [red, 0, 0, 255, 0, green] }, { width: 0 }],
      adapter: { decoders: [{ videoFrames: n }, { videoFrames: 0 }] },
    }]
    const baseline = sample(0, 0, 200)
    const ok = sample(6, 0, 200)
    const video = stageVideo(plan)
    video.observe(baseline, ok)
    expect(video.finish([[6, 0]], 500)).toMatchObject({
      frozen: 0, unexpected: 0, redCentre: 0, missingEdge: 0, minFramesPerSecond: 12,
    })
    const fault = [sample(0, 255, 200), sample(3, 0, 0), ok]
    const bad = stageVideo(plan)
    fault.forEach((rows, i) => bad.observe(i ? fault[i - 1] : baseline, rows))
    expect(bad.finish([[6, 1]], 1500)).toMatchObject({
      frozen: 1, unexpected: 1, redCentre: 1, missingEdge: 1,
    })
  })
})

describe('audience decoder qualification', () => {
  const remote = { endpoint: 'ws://127.0.0.1:63201/test', players: 40 }
  const split = { KITHMOOT_AUDIENCE_PLAYERS: '50', KITHMOOT_AUDIENCE_PORT: '63200',
    KITHMOOT_AUDIENCE_BROWSERS: JSON.stringify([remote]) }

  it('checks both shares again throughout a bounded playback hour', async () => {
    const { audienceProfile, screenRounds, assertAudienceTiming } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const hour = { KITHMOOT_AUDIENCE_SAMPLE_SECONDS: '3600' }
    expect(audienceProfile(hour).sampleSeconds).toBe(3600)
    for (const value of ['-1', '1.5', '3601', 'NaN']) {
      expect(() => audienceProfile({ KITHMOOT_AUDIENCE_SAMPLE_SECONDS: value })).toThrow(/seconds/)
    }
    expect(() => audienceProfile({ ...hour, REALTIME_TRACE_AUDIO: 'presenters' })).toThrow(/trace/)
    expect(() => audienceProfile({ ...hour, KITHMOOT_AUDIENCE_HTTP_READERS: '100' })).toThrow(/readers/)
    expect(screenRounds(120)).toEqual([0])
    expect(screenRounds(300)).toEqual([0, 60, 120, 180, 240])
    expect(screenRounds(3600)).toHaveLength(60)
    const screenChanges = Array.from({ length: 10 }, () => ({ p95Ms: 4800 }))
    const report = { sampleSeconds: 300, windows: [{ elapsedMs: 300000 }], quality: { galleryP95Ms: 2000, bufferingP95Percent: 0 }, screenChanges }
    assertAudienceTiming(report)
    expect(() => assertAudienceTiming({ ...report, windows: [{ elapsedMs: 299999 }] })).toThrow(/duration/)
    expect(() => assertAudienceTiming({ ...report, screenChanges: screenChanges.slice(0, 2) })).toThrow(/screen/)
    const short = { ...report, sampleSeconds: 65, screenChanges: screenChanges.slice(0, 2) }
    assertAudienceTiming({ ...short, windows: [{ elapsedMs: 65000 }] })
    expect(() => assertAudienceTiming({ ...short, windows: [{ elapsedMs: 6040 }] })).toThrow(/duration/)
    screenChanges[9].p95Ms = 5001
    expect(() => assertAudienceTiming(report)).toThrow(/screen/)
  })

  it('restarts the shared playback clock on a drop and preserves healthy cohorts', async () => {
    const { playbackContinuity } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const windows = [[], [], [1, 2], [], [3], []].map((failed, i) => ({
      elapsedMs: (i + 1) * 1020, sampleMs: 20, advancing: 4 - failed.length, failed,
    }))
    const report = playbackContinuity([1, 2, 1], windows)
    expect(report).toMatchObject({
      windows: 6, elapsedMs: 6120, maxIntervalMs: 1020, maxSampleMs: 20,
      all: { players: 4, minimum: 2, drops: 2, firstDropMs: 3060, longestMs: 2040, currentMs: 1020 },
      cohorts: [
        { players: 1, minimum: 1, drops: 0, firstDropMs: null, longestMs: 6120, currentMs: 6120 },
        { players: 2, minimum: 0, drops: 1, firstDropMs: 3060, longestMs: 3060, currentMs: 3060 },
        { players: 1, minimum: 0, drops: 1, firstDropMs: 5100, longestMs: 4080, currentMs: 1020 },
      ],
    })
    expect(playbackContinuity([4], [])).toMatchObject({ windows: 0, all: { minimum: null, longestMs: 0 } })
    expect(() => playbackContinuity([3], windows)).toThrow()
    expect(() => playbackContinuity([4], [windows[0], windows[0]])).toThrow()
  })

  it('keeps browser boundaries distinct at the configured 2,000-player limit', async () => {
    const { playbackContinuity } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const cohorts = Array(40).fill(50)
    const sample = { elapsedMs: 1100, sampleMs: 100, advancing: 1996, failed: [0, 49, 50, 1999] }
    const result = playbackContinuity(cohorts, [sample])
    expect(result.all.minimum).toEqual(1996)
    expect(result.cohorts.map((c: { minimum: number }) => c.minimum))
      .toEqual([48, 49, ...Array(37).fill(50), 49])
    for (const failed of [[0, 49, 49, 50], [0, 49, 50, 2000]]) {
      expect(() => playbackContinuity(cohorts, [{ ...sample, failed }])).toThrow()
    }
  })

  it('retains completed viewer windows when a later screen change fails', async () => {
    const { measureViewers } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    let n = 0
    const observed: unknown[] = []
    let fail!: () => void
    const cut = new Promise<void>((_, reject) => { fail = () => reject(new Error('cut timed out')) })
    await expect(measureViewers(async () => {
      ++n
      if (n === 2) fail()
      return [{ time: n, frames: n, ticks: n, audio: n, missing: 0, paused: false }]
    }, () => cut, 0, (windows: unknown[]) => observed.push(...windows))).rejects.toThrow('cut timed out')
    expect(observed).toMatchObject([{ advancing: 1, failed: [] }])
  })

  it('takes a final whole playback window when the timer ends between samples', async () => {
    const { measureViewers } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    let n = 0
    const windows = await measureViewers(async () => {
      ++n
      return [{ time: n, frames: n, ticks: n, audio: n, missing: 0, paused: false }]
    }, async () => {}, 1)
    expect(windows).toHaveLength(1)
    expect(windows[0].advancing).toBe(1)
    expect(windows[0].elapsedMs).toBeGreaterThanOrEqual(950)
  })

  it('continues to sample all players after the last HTTP wave finishes', async () => {
    const { measureViewers } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    let n = 0
    const windows = await measureViewers(async () => {
      ++n
      return [{ time: n, frames: n, ticks: n, audio: n, missing: 0, paused: false }]
    }, async () => {}, 1800)
    expect(windows.at(-1).elapsedMs).toBeGreaterThanOrEqual(1800)
    expect(windows.every((w: { advancing: number }) => w.advancing === 1)).toBe(true)
  })

  it('requires a timely gallery, both protected changes and low buffering even when every viewer kept playing', async () => {
    const { assertAudienceTiming } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const quality = { galleryP95Ms: 3000, bufferingP95Percent: .5 }
    const screenChanges = [{ p95Ms: 5000 }, { p95Ms: 5000 }]
    assertAudienceTiming({ quality, screenChanges })
    expect(() => assertAudienceTiming({ quality: { ...quality, galleryP95Ms: 3001 }, screenChanges })).toThrow(/gallery/)
    expect(() => assertAudienceTiming({ quality: { ...quality, bufferingP95Percent: .501 }, screenChanges })).toThrow(/buffering/)
    for (const times of [[5001, 5000], [5000, 5001], [5000], [5000, NaN], [0, 5000]]) {
      expect(() => assertAudienceTiming({ quality, screenChanges: times.map(p95Ms => ({ p95Ms })) })).toThrow(/screen/)
    }
  })

  it('keeps the lower 720p video ceiling opt-in and independent of the simulated connection', async () => {
    const { audienceProfile } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const cap = { KITHMOOT_AUDIENCE_FULL_KBPS: '1000' }
    expect(audienceProfile({ KITHMOOT_AUDIENCE_LINK: 'limited' }).fullKbps).toBeUndefined()
    expect(audienceProfile(cap).fullKbps).toBe(1000)
    expect(() => audienceProfile(cap, 'capture')).toThrow(/Full detail/)
    expect(() => audienceProfile({ ...cap, KITHMOOT_AUDIENCE_SAVE_DATA: '10' })).toThrow(/Full detail/)
    expect(() => audienceProfile({ KITHMOOT_AUDIENCE_FULL_KBPS: '0' })).toThrow(/Full detail/)
  })

  it('checks fine strokes on every full-size share independently of the gallery and Save data', async () => {
    const { assertShareDetail } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const full = { width: 1280, height: 720, bandContrast: 128 }
    const low = { width: 640, height: 360, bandContrast: 22 }
    const check = (change: object) => assertShareDetail([[], [low, full], [low, { ...full, ...change }]], 2, 1)
    expect(() => check({})).not.toThrow()
    for (const patch of [low, { bandContrast: 127 }, { bandContrast: 256 }, { bandContrast: undefined }]) {
      expect(() => check(patch)).toThrow(/contrast/)
    }
  })

  it('limits only the generated audience and leaves ordinary runs alone', async () => {
    const { audienceProfile } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const limited = { KITHMOOT_AUDIENCE_LINK: 'limited' }
    expect(audienceProfile({}).link).toBeUndefined()
    expect(audienceProfile({ KITHMOOT_AUDIENCE_LINK: 'control' }).link).toEqual({ name: 'control' })
    expect(audienceProfile(limited).link).toEqual({ name: 'limited', latencyMs: 80, downloadKbps: 2000 })
    expect(() => audienceProfile(limited, 'capture')).toThrow(/audience link/)
    expect(() => audienceProfile({ KITHMOOT_AUDIENCE_LINK: 'slow' })).toThrow(/audience link/)
  })

  it('requires low WHIP video to compare a Save data frame limit', async () => {
    const { audienceProfile } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const env = { KITHMOOT_AUDIENCE_INGEST: 'whip', KITHMOOT_AUDIENCE_SAVE_DATA: '5' }
    expect(audienceProfile(env).saveDataFps).toBeUndefined()
    const capped = { ...env, KITHMOOT_AUDIENCE_SAVE_DATA_FPS: '15' }
    expect(audienceProfile(capped).saveDataFps).toBe(15)
    for (const change of [{ KITHMOOT_AUDIENCE_INGEST: 'rtmps' }, { KITHMOOT_AUDIENCE_SAVE_DATA: '0' },
      ...['', '15.5', '0', '60'].map(value => ({ KITHMOOT_AUDIENCE_SAVE_DATA_FPS: value }))]) {
      expect(() => audienceProfile({ ...capped, ...change })).toThrow(/15 fps/)
    }
  })

  it('publishes stage tracks directly and keeps the MediaRecorder receiver explicit', async () => {
    const { audienceProfile } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const rtmps = { ingest: 'rtmps', localBrowser: 'shell', keyframeSeconds: 2 }
    expect(audienceProfile({})).toMatchObject({ ingest: 'whip', localBrowser: 'chromium', keyframeSeconds: 1 })
    expect(audienceProfile({ KITHMOOT_AUDIENCE_INGEST: 'rtmps', KITHMOOT_AUDIENCE_VIDEO_ENCODER: 'x264' })).toMatchObject(rtmps)
    expect(audienceProfile({}, 'capture')).toMatchObject(rtmps)
    expect(() => audienceProfile({ KITHMOOT_AUDIENCE_INGEST: 'whip' }, 'capture')).toThrow(/MediaRecorder/)
    expect(() => audienceProfile({ KITHMOOT_AUDIENCE_VIDEO_ENCODER: 'x264' })).toThrow(/rtmps/)
  })

  it('allocates each player once and keeps browser control on loopback', async () => {
    const { audienceProfile } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    expect(audienceProfile({})).toMatchObject({ local: 10, total: 10, port: 0, remote: [] })
    expect(audienceProfile({ KITHMOOT_AUDIENCE_INGEST: 'whip' }).ingest).toBe('whip')
    expect(() => audienceProfile({ KITHMOOT_AUDIENCE_INGEST: 'other' })).toThrow()
    expect(() => audienceProfile({ KITHMOOT_AUDIENCE_INGEST: 'whip', KITHMOOT_AUDIENCE_VIDEO_ENCODER: 'x264' })).toThrow()
    expect(audienceProfile(split)).toEqual({ ingest: 'whip', local: 10, localBrowser: 'chromium', total: 50, saveData: 0, port: 63200, remote: [remote], joinMs: 0, batch: 10,
      warmupMs: 0, keyframeSeconds: 1, sampleSeconds: 0 })
    expect(audienceProfile({ KITHMOOT_AUDIENCE_WARMUP_MS: '9000', KITHMOOT_AUDIENCE_KEYFRAME_SECONDS: '1' }))
      .toMatchObject({ warmupMs: 9000, keyframeSeconds: 1 })
    expect(audienceProfile({ ...split, KITHMOOT_AUDIENCE_SAVE_DATA: '50' }).saveData).toBe(50)
    expect(audienceProfile({ ...split, KITHMOOT_AUDIENCE_PLAYERS: '40' }).local).toBe(0)
    expect(audienceProfile({ ...split, KITHMOOT_AUDIENCE_JOIN_INTERVAL_MS: '1500' }).joinMs).toBe(1500)
    for (const change of [
      { KITHMOOT_AUDIENCE_SAVE_DATA: '-1' }, { KITHMOOT_AUDIENCE_SAVE_DATA: '51' }, { KITHMOOT_AUDIENCE_SAVE_DATA: '1.5' },
      { KITHMOOT_AUDIENCE_LOCAL_BROWSER: 'chrome' }, { KITHMOOT_AUDIENCE_LOCAL_BROWSER: '' },
      { KITHMOOT_AUDIENCE_WARMUP_MS: '15001' }, { KITHMOOT_AUDIENCE_WARMUP_MS: '-1' },
      { KITHMOOT_AUDIENCE_WARMUP_MS: '1.5' }, { KITHMOOT_AUDIENCE_KEYFRAME_SECONDS: '1.5' },
      { KITHMOOT_AUDIENCE_KEYFRAME_SECONDS: '0' }, { KITHMOOT_AUDIENCE_KEYFRAME_SECONDS: '3' },
      { KITHMOOT_AUDIENCE_JOIN_BATCH: '0' }, { KITHMOOT_AUDIENCE_JOIN_BATCH: '51' },
      { KITHMOOT_AUDIENCE_JOIN_BATCH: '1', KITHMOOT_AUDIENCE_JOIN_INTERVAL_MS: '1500' },
      { KITHMOOT_AUDIENCE_JOIN_INTERVAL_MS: '-1' }, { KITHMOOT_AUDIENCE_JOIN_INTERVAL_MS: '5001' },
      { KITHMOOT_AUDIENCE_PORT: '0' }, { KITHMOOT_AUDIENCE_PORT: '1.1' }, { KITHMOOT_AUDIENCE_PORT: '65536' },
      { KITHMOOT_AUDIENCE_PLAYERS: '39' }, { KITHMOOT_AUDIENCE_PLAYERS: '2001' },
      { KITHMOOT_AUDIENCE_PLAYERS: '51.5' }, { KITHMOOT_AUDIENCE_PLAYERS: '91' },
      { KITHMOOT_AUDIENCE_BROWSERS: JSON.stringify([remote, remote]) },
      ...[{ endpoint: 'ws://example.org/' }, { endpoint: 'ws://name@127.0.0.1:9123/' },
        { players: 0 }, { players: 51 }, { players: '40' }].map(fields => ({
        KITHMOOT_AUDIENCE_BROWSERS: JSON.stringify([{ ...remote, ...fields }]),
      })),
    ]) expect(() => audienceProfile({ ...split, ...change })).toThrow()
  })

  it.each(['shell', 'chromium'])('launches the selected %s audience separately with sound disabled', async localBrowser => {
    const { withViewers, audienceProfile } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const profile = audienceProfile({ KITHMOOT_AUDIENCE_LOCAL_BROWSER: localBrowser })
    const viewer = { close: async () => { stopped = true } }
    let stopped = false
    const chromium = {
      launch: async (options: { headless: boolean; args: string[]; channel?: string }) => {
        expect(options.headless).toBe(true)
        expect(options.args).toContain('--disable-audio-output')
        expect(options.channel).toBe(localBrowser === 'shell' ? undefined : 'chromium')
        return viewer
      },
    }
    const result = await withViewers(chromium, {}, profile, async (settings: unknown) => settings)
    expect(result).toMatchObject({ cohorts: [{ browser: viewer, players: 10 }], measureDecoder: true })
    expect(stopped).toBe(true)
  })

  it('checks browser audio isolation and disconnects every cohort after a failure', async () => {
    const { withViewers, audienceProfile } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const profile = audienceProfile(split)
    const stopped: string[] = []
    const flags = ['--headless']
    const browser = { version: () => 'test' }
    const chromium = {
      launch: async () => ({ close: async () => stopped.push('local') }),
      connect: async () => ({ ...browser, close: async () => stopped.push('remote'),
        newBrowserCDPSession: async () => ({
          send: async () => ({ arguments: flags }), detach: async () => stopped.push('control'),
        }),
      }),
    }
    const run = async () => { throw new Error('Interrupted') }
    await expect(withViewers(chromium, browser, profile, run)).rejects.toThrow(/hardware playback disabled/)
    expect(stopped).toEqual(['control', 'local', 'remote'])
    stopped.length = 0
    flags.push('--disable-audio-output')
    await expect(withViewers(chromium, browser, profile, run)).rejects.toThrow(/Interrupted/)
    expect(stopped).toEqual(['control', 'local', 'remote'])
  })

  it('counts each decoded share confirmation and reports the slow tail without reordering viewers', async () => {
    const { screenChangeTiming } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const readings = Array.from({ length: 20 }, (_, i) => ({ masked: true, confirmedMs: 5100 - i * 100 }))
    expect(screenChangeTiming(readings, 20)).toEqual({ p95Ms: 5000, maxMs: 5100, overFiveSeconds: 1 })
    expect(readings[0].confirmedMs).toBe(5100)
    expect(() => screenChangeTiming(readings, 21)).toThrow()
    expect(() => screenChangeTiming([], 0)).toThrow()
    for (const patch of [{ confirmedMs: undefined }, { confirmedMs: 0 }, { confirmedMs: Infinity }, { masked: false }]) {
      expect(() => screenChangeTiming([{ ...readings[0], ...patch }], 1)).toThrow()
    }
  })

  it('measures buffering and presentation per viewer before comparing the wave', async () => {
    const { audienceQuality } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const joins = Array.from({ length: 20 }, (_, i) => ({ firstGalleryMs: 1000 - 10 * i }))
    const good = { wallMs: 10_000, waitingMs: 0, frames: 300, maxFrameGapMs: 40, totalVideoFrames: 300, droppedVideoFrames: 0 }
    const short = { wallMs: 1000, waitingMs: 5, frames: 24, maxFrameGapMs: 120, totalVideoFrames: 30, droppedVideoFrames: 6 }
    const viewers = [...Array(18).fill(good), short, { ...short, frames: 12, waitingMs: 500, droppedVideoFrames: 18 }]
    expect(audienceQuality(joins, viewers)).toEqual({
      galleryP95Ms: 990, bufferingP95Percent: .5, minimumPresentedFps: 12,
      maximumFrameGapMs: 120, droppedFramesP95Percent: 20,
    })
    expect(() => audienceQuality([], [])).toThrow()
    expect(() => audienceQuality(joins, viewers.slice(1))).toThrow()
    for (const patch of [{ totalVideoFrames: 0 }, { droppedVideoFrames: 301 }, { wallMs: 0 }, { waitingMs: 10_001 }]) {
      expect(() => audienceQuality(joins, [{ ...good, ...patch }, ...viewers.slice(1)])).toThrow()
    }
  })

  it('counts concurrent pictures and sound and never substitutes a different player for a stalled one', async () => {
    const { progressWindow } = await import(new URL('./realtime-viewers.mjs', import.meta.url).href)
    const first = { time: 1, frames: 10, ticks: 9, audio: 2, missing: 0, paused: false }
    const next = { time: 2, frames: 40, ticks: 19, audio: 3, missing: 0, paused: false }
    const results = [next, { ...next, frames: 10 }, { ...next, time: 1.2 }, { ...next, ticks: 9 },
      { ...next, audio: 2 }, { ...next, missing: 1 }, { ...next, paused: true }]
    expect(progressWindow(results.map(() => first), results)).toEqual({ advancing: 1, failed: [1, 2, 3, 4, 5, 6] })
    expect(() => progressWindow([first, first], [next])).toThrow()
  })
})

describe('forwarding operator timer', () => {
  const sample = (since: number, until: number, slip: number) => ({
    timer: { since, until, ticks: 12, over20ms: Number(slip > 20), over80ms: Number(slip > 80),
      over150ms: Number(slip > 150), maxSlipMs: slip, peakAtMs: until - 20 },
  })
  const measurementStart = sample(500, 1000, 300), measurementEnd = sample(1500, 2000, 99)

  it('counts the final partial interval and gives the peak relative to the operator start snapshot', () => {
    const periodic = [sample(0, 500, 280), sample(1000, 1500, 160), sample(2000, 2500, 210)]
    expect(operatorTimerSummary({ measurementStart, measurementEnd, periodic })).toEqual({
      ticks: 24, over20ms: 2, over80ms: 2, over150ms: 1, maxSlipMs: 160, peakAtMs: 480,
    })
  })

  it('isolates synchronous send time within the measured intervals and omits incomplete data', () => {
    const sends = { calls: 4, totalMs: 30, maxMs: 24, over1ms: 2, over20ms: 1 }
    const end = { timer: { ...measurementEnd.timer, sends } }
    const middle = sample(1000, 1500, 10)
    const periodic = [{ timer: { ...middle.timer, sends: { ...sends, totalMs: 41, maxMs: 32 } } }]
    expect(operatorTimerSummary({ measurementStart, measurementEnd: end, periodic }).sends)
      .toEqual({ calls: 8, totalMs: 71, maxMs: 32, over1ms: 4, over20ms: 2 })
    expect(operatorTimerSummary({ measurementStart, measurementEnd: end, periodic: [middle] })).not.toHaveProperty('sends')
  })

  it('takes CPU and send cost from the worst complete tick, including across snapshots', () => {
    const first = sample(1000, 1500, 30)
    const peakTick = { wallMs: 109, threadMs: 20, calls: 45, sendMs: 90 }
    const end = { timer: { ...measurementEnd.timer, peakAtMs: 1560, peakTick } }
    const periodic = [{ timer: { ...first.timer, peakTick: { wallMs: 40, calls: 1, sendMs: 1 } } }]
    expect(operatorTimerSummary({ measurementStart, periodic, measurementEnd: end }).peakTick).toEqual(peakTick)
    expect(operatorTimerSummary({ measurementStart, periodic, measurementEnd })).not.toHaveProperty('peakTick')
    const early = { timer: { ...sample(1000, 1500, 160).timer, peakAtMs: 1100, peakTick: { ...peakTick, wallMs: 170 } } }
    expect(operatorTimerSummary({ measurementStart, periodic: [early], measurementEnd: end })).not.toHaveProperty('peakTick')
  })

  it('counts datagrams dropped only during the worst timer interval and refuses reset counters', () => {
    const first = { ...measurementStart, forwarding: { dropped: 60 } }
    const middle = { ...sample(1000, 1500, 30), forwarding: { dropped: 75 } }
    const last = { ...measurementEnd, forwarding: { dropped: 78 } }
    const summary = (end: typeof last) => operatorTimerSummary({ measurementStart: first, periodic: [middle], measurementEnd: end })
    expect(summary(last).peakInterval).toEqual({ fromMs: 500, toMs: 1000, droppedDatagrams: 3 })
    expect(summary({ ...last, forwarding: { dropped: 50 } })).not.toHaveProperty('peakInterval')
    const slow = { ...middle, timer: { ...middle.timer, maxSlipMs: 200 } }
    expect(operatorTimerSummary({ measurementStart: first, periodic: [slow], measurementEnd: last }).peakInterval)
      .toEqual({ fromMs: 0, toMs: 500, droppedDatagrams: 15 })
  })

  it('handles short runs and reports missing coverage as unknown', () => {
    expect(operatorTimerSummary({ measurementStart, measurementEnd: sample(1000, 1200, 0), periodic: [] }))
      .toMatchObject({ ticks: 12, maxSlipMs: 0, peakAtMs: null })
    expect(operatorTimerSummary({ measurementStart, measurementEnd, periodic: [] })).toBeNull()
    expect(operatorTimerSummary({ measurementStart, periodic: [] })).toBeNull()
  })
})
