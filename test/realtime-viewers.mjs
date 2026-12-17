// Private generated-media rehearsal. Never persist browser control URLs.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

export function audienceProfile(env, source = 'stage') {
  assert(source === 'stage' || source === 'capture')
  // Only the generated stage can publish tracks directly. The separate
  // MediaRecorder exercise must continue to test the RTMPS receiver.
  const ingest = env.KITHMOOT_AUDIENCE_INGEST ?? (source === 'stage' ? 'whip' : 'rtmps')
  assert(ingest === 'rtmps' || ingest === 'whip', 'Choose rtmps or whip for local audience ingest')
  assert(source !== 'capture' || ingest === 'rtmps', 'MediaRecorder capture requires RTMPS')
  assert(ingest !== 'whip' || !env.KITHMOOT_AUDIENCE_VIDEO_ENCODER,
    'WHIP uses browser H.264 encoding. Set KITHMOOT_AUDIENCE_INGEST=rtmps to compare FFmpeg encoders')
  const localBrowser = env.KITHMOOT_AUDIENCE_LOCAL_BROWSER ?? (ingest === 'whip' ? 'chromium' : 'shell')
  assert(localBrowser === 'shell' || localBrowser === 'chromium', 'Choose shell or chromium for the local audience browser')
  const name = env.KITHMOOT_AUDIENCE_LINK
  if (name !== undefined) assert(source === 'stage' && ['control', 'limited'].includes(name),
    'Choose control or limited only for the generated stage audience link')
  const link = name === 'limited' ? { name, latencyMs: 80, downloadKbps: 2000 } : name && { name }
  const total = Number(env.KITHMOOT_AUDIENCE_PLAYERS ?? 10)
  const saveData = Number(env.KITHMOOT_AUDIENCE_SAVE_DATA ?? 0)
  assert(Number.isInteger(saveData) && saveData >= 0 && saveData <= total,
    'Choose a Save data player count within the audience')
  const full = env.KITHMOOT_AUDIENCE_FULL_KBPS
  if (full !== undefined) assert(ingest === 'whip' && saveData < total && full === '1000',
    'Choose 1000 kbit/s only for a WHIP rehearsal with Full detail viewers')
  const cap = env.KITHMOOT_AUDIENCE_SAVE_DATA_FPS
  if (cap !== undefined) assert(ingest === 'whip' && saveData > 0 && cap === '15',
    'Choose 15 fps only for a WHIP rehearsal with Save data viewers')
  const port = Number(env.KITHMOOT_AUDIENCE_PORT ?? 0)
  const warmupMs = Number(env.KITHMOOT_AUDIENCE_WARMUP_MS ?? 0)
  const keyframeSeconds = Number(env.KITHMOOT_AUDIENCE_KEYFRAME_SECONDS ?? (ingest === 'whip' ? 1 : 2))
  assert(Number.isInteger(warmupMs) && warmupMs >= 0 && warmupMs <= 15000, 'Choose 0 to 15,000 ms before the first join')
  assert(keyframeSeconds === 1 || keyframeSeconds === 2, 'Choose a one or two second keyframe interval')
  const sampleSeconds = Number(env.KITHMOOT_AUDIENCE_SAMPLE_SECONDS ?? 0)
  assert(Number.isInteger(sampleSeconds) && sampleSeconds >= 0 && sampleSeconds <= 3600,
    'Choose 0 to 3600 audience sample seconds')
  if (sampleSeconds > 120) {
    assert(!['1', 'presenters'].includes(env.REALTIME_TRACE_AUDIO), 'The short packet trace cannot cover a sustained run')
    assert(!env.KITHMOOT_AUDIENCE_HTTP_READERS, 'Run the fixed-segment HTTP readers separately from sustained playback')
  }
  const joinMs = Number(env.KITHMOOT_AUDIENCE_JOIN_INTERVAL_MS ?? 0)
  const batch = Number(env.KITHMOOT_AUDIENCE_JOIN_BATCH ?? 10)
  let remote
  try { remote = JSON.parse(env.KITHMOOT_AUDIENCE_BROWSERS ?? '[]') }
  catch { throw new Error('Expected a JSON list of private audience browsers') }
  assert(Number.isInteger(total) && total >= 10 && total <= 2000, 'Choose 10 to 2,000 audience players')
  assert(Number.isInteger(batch) && batch >= 1 && batch <= total, 'Choose a join group within the player count')
  assert(Number.isInteger(joinMs) && joinMs >= 0 && joinMs <= 5000 && joinMs * Math.floor((total - 1) / batch) <= 60_000,
    'Choose a join interval of 0 to 5,000 ms and at most 60 seconds of total delay')
  assert(Array.isArray(remote) && remote.length <= total, 'Invalid audience browser list')
  assert(remote.length ? Number.isInteger(port) && port >= 1024 && port <= 65535 : port === 0,
    'Choose a loopback meeting port with the remote audience browsers')
  const seen = new Set()
  let local = total
  for (const { endpoint, players } of remote) {
    assert(Number.isInteger(players) && players >= 1 && players <= 50, 'Choose 1 to 50 players per remote browser')
    assert(typeof endpoint === 'string' && URL.canParse(endpoint), 'Invalid audience browser endpoint')
    const url = new URL(endpoint)
    assert(url.protocol === 'ws:' && url.hostname === '127.0.0.1' && !url.username && !url.password
      && url.port && !url.hash && !seen.has(url.href), 'Use distinct private loopback browser connections')
    seen.add(url.href)
    local -= players
  }
  assert(local >= 0 && local <= 50, 'Assign all but 0 to 50 players to remote browsers')
  return { ingest, link, local, localBrowser, total, saveData, ...(full && { fullKbps: Number(full) }), ...(cap && { saveDataFps: Number(cap) }), port, remote, joinMs, batch, warmupMs, keyframeSeconds, sampleSeconds }
}

export async function withViewers(chromium, browser, profile, run) {
  const connected = []
  const cohorts = []
  try {
    // Keep audience contexts out of the Chromium process running the stage.
    if (profile.local) {
      const local = await chromium.launch({ headless: true,
        ...(profile.localBrowser === 'chromium' && { channel: 'chromium' }),
        args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
      connected.push(local)
      cohorts.push({ browser: local, players: profile.local })
    }
    for (const { endpoint, players } of profile.remote) {
      // Playwright connection errors may include a private endpoint.
      const peer = await chromium.connect(endpoint, { timeout: 10_000 }).catch(() => {
        throw new Error('Cannot reach the private audience browser')
      })
      connected.push(peer)
      const session = await peer.newBrowserCDPSession()
      try {
        const flags = (await session.send('Browser.getBrowserCommandLine')).arguments
        assert(flags.includes('--disable-audio-output') && flags.some(f => f.startsWith('--headless')),
          'Audience browsers must be headless with hardware playback disabled')
        assert.equal(peer.version(), browser.version(), 'Match the stage Chromium build')
      } finally { await session.detach() }
      cohorts.push({ browser: peer, players })
    }
    return await run({ cohorts, link: profile.link, fullKbps: profile.fullKbps, ingest: profile.ingest, saveData: profile.saveData, saveDataFps: profile.saveDataFps, port: profile.port, joinMs: profile.joinMs, batch: profile.batch,
      sampleSeconds: profile.sampleSeconds, warmupMs: profile.warmupMs, keyframeSeconds: profile.keyframeSeconds, measureDecoder: true })
  } finally {
    await Promise.allSettled(connected.map(peer => peer.close()))
  }
}

const p95 = values => values.sort((a, b) => a - b)[Math.ceil(.95 * values.length) - 1]

// A 720p canvas can contain an enlarged thumbnail. Require a majority
// of the original light/dark separation on every Full detail cut.
export function assertShareDetail(scenes, players, saveData) {
  for (const samples of scenes.slice(1)) {
    assert.equal(samples.length, players)
    for (const s of samples.slice(saveData)) {
      assert(s.width === 1280 && s.height === 720 && Number.isInteger(s.bandContrast)
        && s.bandContrast >= 128 && s.bandContrast <= 255, 'Full detail lost protected share contrast')
    }
  }
}

// Keep cuts separate. A slow second share can disappear in a pooled
// percentile. Each confirmation includes the decoded mask and sound.
export function screenChangeTiming(samples, players) {
  assert(players > 0 && samples.length === players)
  const delays = samples.map(s => {
    assert(s.masked === true && Number.isSafeInteger(s.confirmedMs) && s.confirmedMs > 0,
      'Missing protected share confirmation')
    return s.confirmedMs
  })
  return { p95Ms: p95(delays), maxMs: Math.max(...delays), overFiveSeconds: delays.filter(ms => ms > 5000).length }
}

// Duration fractions are per viewer. A long-running early arrival
// must not dilute buffering experienced by later arrivals.
export function audienceQuality(joins, playback) {
  assert(joins.length && joins.length === playback.length)
  for (const p of playback) {
    assert(Number.isFinite(p.wallMs) && p.wallMs > 0 && p.waitingMs >= 0 && p.waitingMs <= p.wallMs,
      'Invalid viewer buffering interval')
    assert(Number.isInteger(p.totalVideoFrames) && p.totalVideoFrames > 0 &&
      Number.isInteger(p.droppedVideoFrames) && p.droppedVideoFrames >= 0 && p.droppedVideoFrames <= p.totalVideoFrames,
      'Invalid viewer frame counters')
  }
  return {
    galleryP95Ms: p95(joins.map(p => p.firstGalleryMs)),
    bufferingP95Percent: p95(playback.map(p => 100 * p.waitingMs / p.wallMs)),
    minimumPresentedFps: Math.min(...playback.map(p => 1000 * p.frames / p.wallMs)),
    maximumFrameGapMs: Math.max(...playback.map(p => p.maxFrameGapMs)),
    droppedFramesP95Percent: p95(playback.map(p => 100 * p.droppedVideoFrames / p.totalVideoFrames)),
  }
}

// Preserve the original two cuts for short comparisons. Longer runs
// exercise both shares at the start of each complete minute.
export function screenRounds(sampleSeconds) {
  const count = sampleSeconds > 120 ? Math.floor(sampleSeconds / 60) : 1
  return Array.from({ length: count }, (_, i) => i * 60)
}

// Continuous playback alone can still be too far behind the stage.
// Evaluate these after the other checks so a slow cut never skips teardown.
export function assertAudienceTiming({ quality, screenChanges, windows, sampleSeconds = 0 }) {
  const within = (n, limit) => Number.isFinite(n) && n >= 0 && n <= limit
  assert(within(quality.galleryP95Ms, 3000), 'Audience gallery p95 must be within three seconds')
  assert(within(quality.bufferingP95Percent, .5), 'Audience buffering p95 must be at most 0.5%')
  if (sampleSeconds > 0) {
    assert(windows.at(-1)?.elapsedMs >= sampleSeconds * 1000, 'Playback must cover the requested duration')
  }
  assert(screenChanges.length === 2 * screenRounds(sampleSeconds).length && screenChanges.every(change =>
    Number.isSafeInteger(change.p95Ms) && change.p95Ms > 0 && change.p95Ms <= 5000),
  'Each protected screen change p95 must be within five seconds')
}

// All entries use the same player order through the run. Compare deltas
// within each page, without assuming that the host clocks agree.
export function progressWindow(before, after) {
  assert.equal(after.length, before.length)
  const failed = []
  after.forEach((p, i) => {
    const old = before[i]
    if (!(p.time - old.time > .35 && p.frames > old.frames && p.ticks > old.ticks &&
      p.audio - old.audio > .35 && p.missing === old.missing && !p.paused)) failed.push(i)
  })
  return { advancing: after.length - failed.length, failed }
}

// Keep only counts by browser, in the original page order. A failed
// interval contributes no time to the next uninterrupted run, even if
// all players have recovered by the following observation.
export function playbackContinuity(cohorts, windows) {
  assert(cohorts.length && cohorts.every(n => Number.isSafeInteger(n) && n > 0))
  const total = cohorts.reduce((sum, n) => sum + n, 0)
  const group = players => ({ players, minimum: null, drops: 0, firstDropMs: null, longestMs: 0, currentMs: 0 })
  const result = { windows: windows.length, elapsedMs: 0, maxIntervalMs: 0, maxSampleMs: 0,
    all: group(total), cohorts: cohorts.map(group) }
  function record(row, advancing, elapsedMs, interval) {
    row.minimum = Math.min(row.minimum ?? row.players, advancing)
    if (advancing < row.players) {
      row.firstDropMs ??= elapsedMs
      row.drops++
      row.currentMs = 0
    } else {
      row.currentMs += interval
      row.longestMs = Math.max(row.longestMs, row.currentMs)
    }
  }
  for (const { elapsedMs, sampleMs, advancing, failed } of windows) {
    const interval = elapsedMs - result.elapsedMs
    assert(Number.isSafeInteger(interval) && interval > 0)
    assert(advancing === total - failed.length)
    result.maxIntervalMs = Math.max(result.maxIntervalMs, interval)
    result.maxSampleMs = Math.max(result.maxSampleMs, sampleMs)
    result.elapsedMs = elapsedMs
    record(result.all, advancing, elapsedMs, interval)
    // progressWindow lists failed page indices in ascending order.
    let start = 0, i = 0
    for (const row of result.cohorts) {
      const end = start + row.players
      const from = i
      while (i < failed.length && failed[i] < end) {
        assert(Number.isInteger(failed[i]) && failed[i] >= start && (!i || failed[i] > failed[i - 1]))
        i++
      }
      record(row, row.players - (i - from), elapsedMs, interval)
      start = end
    }
    assert.equal(i, failed.length)
  }
  return result
}

export async function measureViewers(sample, run, minimumMs = 0, onFinish) {
  let before = await sample()
  const start = performance.now()
  const windows = []
  const done = new AbortController()
  const task = run().finally(() => done.abort())
  async function observe() {
    const requested = performance.now()
    const after = await sample()
    windows.push({ elapsedMs: Math.round(performance.now() - start), sampleMs: Math.ceil(performance.now() - requested),
      ...progressWindow(before, after) })
    before = after
  }
  async function monitor() {
    while (!done.signal.aborted) {
      try { await delay(1000, undefined, { signal: done.signal }) }
      catch (error) { if (error.name === 'AbortError') return; throw error }
      await observe()
    }
  }
  try {
    // Finish all in-flight observations before tearing down the pages.
    const results = await Promise.allSettled([task, monitor()])
    for (const result of results) if (result.status === 'rejected') throw result.reason
    // Screen changes and the fixed HTTP waves can finish well before
    // the requested watch interval. Keep sampling the same players until
    // a complete observation covers it, including on short runs.
    while ((windows.at(-1)?.elapsedMs ?? 0) < minimumMs) {
      const lastMs = windows.at(-1)?.elapsedMs ?? 0
      await delay(Math.max(0, start + lastMs + 1000 - performance.now()))
      await observe()
    }
    return windows
  } finally {
    // A later screen timeout must not erase earlier observations.
    onFinish?.(windows)
  }
}
