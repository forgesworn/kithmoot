// Disposable loopback audience for the ordinary moderated meeting test.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { prepareProgrammeLoad } from './programme-load.mjs'
import { sceneFailure } from './scene-failure.mjs'
import { withSapflow } from './sapflow-rehearsal.mjs'

// Inspect the active decoder rather than inferring it from the browser
// binary. Discard all other CDP properties, including URLs and player IDs.
export async function observeDecoder(page, link) {
  const session = await page.context().newCDPSession(page)
  // Only shape programme media and playlists. Keep chat, controller
  // traffic and the stage itself off the artificial link.
  if (link?.name === 'limited') {
    const { ruleIds } = await session.send('Network.emulateNetworkConditionsByRule', {
      offline: false,
      matchedNetworkConditions: [{
        urlPattern: new URL('/programme/*', page.url()).href,
        latency: link.latencyMs, downloadThroughput: link.downloadKbps * 1000 / 8, uploadThroughput: -1,
      }],
    })
    assert.equal(ruleIds.length, 1)
  }
  const seen = new Set()
  session.on('Media.playerPropertiesChanged', ({ properties }) => {
    for (const { name, value } of properties) {
      if (name !== 'kIsPlatformVideoDecoder') continue
      if (value === 'true') seen.add('platform')
      if (value === 'false') seen.add('software')
    }
  })
  await session.send('Media.enable')
  // The page owns the session and closes with the other viewers.
  return () => seen.size > 1 ? 'mixed' : seen.values().next().value ?? 'unknown'
}

export function rehearseStage(browser, credentials, run, options = {}) {
  const { cohorts = [{ browser, players: 10 }], port: meetingPort = 0, joinMs = 0, saveData = 0 } = options
  return withSapflow(credentials, async ({ meeting, publisher, url, config, port, event }) => {
    const pages = [], decoders = []
    let load, listener
    let unexpectedMedia = 0
    const fragments = new Map()
    try {
      for (const { browser: host, players } of cohorts) {
        for (let i = 0; i < players; i++) {
          const page = await host.newPage({ viewport: { width: pages.length ? 960 : 320, height: 740 } })
          pages.push(page)
        }
      }
      const [phone, paused] = pages
      // Collect a known fragment per active rendition. Avoid forwarding
      // network events from every page to the controller.
      const paths = ['/programme/']
      if (saveData) paths.push('/programme/low/')
      function track(page, path) {
        page.on('response', response => {
          if (response.ok() && response.url().endsWith('.mp4')) fragments.set(path, response.url())
        })
      }
      if (saveData) track(phone, paths[1])
      if (saveData < pages.length) track(pages[Math.max(1, saveData)], paths[0])
      // Bound simultaneous navigation and instrumentation on a live
      // stage. Watch clicks below still use the requested join pattern.
      for (let start = 0; start < pages.length; start += 4) {
        await Promise.all(pages.slice(start, start + 4).map(async (page, offset) => {
          const i = start + offset
          await page.goto(i ? url : url + '&chat=' + config.writerPasses[0].pass)
          await page.getByText('Connected', { exact: true }).waitFor()
          if (i < saveData) await page.getByRole('radio', { name: 'Save data' }).check()
          await page.evaluate(installMeter, { low: i < saveData, measureLink: !!options.link })
          if (options.measureDecoder) decoders[i] = await observeDecoder(page, options.link)
        }))
      }
      if (options.withAudio) {
        listener = await browser.newPage({ viewport: { width: 320, height: 740 } })
        listener.on('request', request => {
          const path = new URL(request.url()).pathname
          if (path.startsWith('/programme/') && !path.startsWith('/programme/audio/')) unexpectedMedia++
        })
        track(listener, '/programme/audio/')
        paths.push('/programme/audio/')
        await listener.goto(url)
        await listener.getByText('Connected', { exact: true }).waitFor()
        await listener.evaluate(installMeter, { audioOnly: true })
      }
      const audience = {
        end: meeting.endProgramme,
        startStats: meeting.startStats,
        traffic: meeting.programmeTraffic,
        async watch(points) {
          if (listener) await listener.getByRole('button', { name: 'Listen only' }).click()
          if (points) await Promise.all(pages.map(page => page.evaluate(p => window.armGallery(p), points)))
          // A burst is the default. During a ramp keep the stage checks live
          // and retain every player for both screen changes.
          const batch = joinMs ? options.batch : pages.length
          for (let i = 0; i < pages.length; i += batch) {
            if (i) await delay(joinMs)
            await Promise.all(pages.slice(i, i + batch).map(page =>
              page.getByRole('button', { name: 'Watch with sound' }).click()))
          }
        },
        async observe({ colour, screenTone }) {
          const observers = listener ? [...pages, listener] : pages
          const samples = await Promise.all(observers.map(async page => {
            const result = await page.waitForFunction(({ colour, screenTone }) => {
              const status = document.getElementById('playback').textContent
              if (status.includes('unavailable')) throw new Error(status)
              return window.readStage(colour, screenTone)
            }, { colour, screenTone }, { timeout: 25_000, polling: 100 })
            return result.jsonValue()
          }))
          console.log(JSON.stringify({ scene: colour, samples }))
          return samples
        },
        async forwarded(points, screen, requested) {
          const samples = await Promise.all(pages.map(async page => {
            const result = await page.waitForFunction(({ points, screen }) => {
              const status = document.getElementById('playback').textContent
              if (status.includes('unavailable') || status.includes('ended') || status.includes('Try again')) {
                throw new Error(status)
              }
              return window.readForwarded(points, screen)
            }, { points, screen }, { timeout: 30_000, polling: 100 })
            try {
              const sample = await result.jsonValue()
              if (screen !== -1) sample.confirmedMs = Math.ceil(performance.now() - requested)
              return sample
            } finally { await result.dispose() }
          })).catch(async error => {
            const failure = await sceneFailure(pages, screen)
            if (meeting.startStats) failure.starts = meeting.startStats()
            options.onSceneFailure?.(failure)
            console.log(JSON.stringify({ screen, observations: failure.players.map(p => p?.observation) }))
            throw error
          })
          console.log(JSON.stringify({ screen, samples }))
          return samples
        },
        joins: () => Promise.all(pages.map(p => p.evaluate(() => window.joinStats()))),
        sample: () => Promise.all(pages.map(p => p.evaluate(() => window.progress()))),
        async stopSampling() {
          const results = await Promise.all(pages.map(p => p.evaluate(() => window.stopSampling())))
          decoders.forEach((read, i) => { results[i].videoDecoder = read() })
          if (options.link) for (const { transfers } of results) {
            assert(transfers.samples > 0, 'No audience media transfer timings')
            if (options.link.name === 'limited') assert(transfers.elapsedP50Ms >= options.link.latencyMs - 1,
              'Audience link delay missing from media transfers')
          }
          console.log(JSON.stringify({ playback: results }))
          return results
        },
        async load(change, segments = 7) {
          if (!process.env.KITHMOOT_AUDIENCE_HTTP_READERS) return change()
          load = await prepareProgrammeLoad(meeting.origin, { port, event }, Number(process.env.KITHMOOT_AUDIENCE_HTTP_READERS), segments)
          try { await Promise.all([load.run(), change()]) } finally { await load.close() }
        },
        async pause() {
          assert.equal(meeting.readers(), pages.length + Number(!!listener))
          if (listener) assert(await listener.evaluate(() => {
            const audio = document.querySelector('audio')
            audio.pause()
            return audio.paused && audio.buffered.length > 0
          }))
          assert(await paused.evaluate(() => {
            const video = document.querySelector('video')
            video.pause()
            return video.paused && video.buffered.length > 0
          }))
        },
        async checkEnd() {
          const observers = listener ? [...pages, listener] : pages
          await Promise.all(observers.map(page => page.waitForFunction(() => {
            const cleared = media => media.paused && !media.hasAttribute('src') && media.hidden && !media.srcObject &&
              !media.buffered.length && media.readyState === media.HAVE_NOTHING && media.networkState === media.NETWORK_EMPTY
            return document.getElementById('watch').disabled && cleared(document.querySelector('video')) &&
              cleared(document.querySelector('audio')) && document.querySelector('#welcome h2').textContent === 'Programme ended'
          }, null, { timeout: 6000 })))
          const clearedAt = performance.now()
          assert.equal(unexpectedMedia, 0)
          assert.equal(fragments.size, (saveData && saveData < pages.length ? 2 : 1) + Number(!!listener))
          for (const [path, fragment] of fragments) {
            assert.equal(new URL(fragment).origin, meeting.origin)
            assert.equal(new URL(fragment).pathname.split('/').slice(0, -1).join('/') + '/', path)
          }
          for (const path of [...fragments.values(), ...paths.map(p => meeting.origin + p + 'stream.m3u8')]) {
            const response = await fetch(path)
            assert.equal(response.status, 410)
            assert.equal((await response.arrayBuffer()).byteLength, 0)
          }
          await paused.reload()
          await paused.getByRole('heading', { name: 'Programme ended' }).waitFor()
          await phone.getByLabel('Message', { exact: true }).fill('Still here')
          await phone.getByRole('button', { name: 'Send', exact: true }).click()
          await paused.locator('#chat li', { hasText: 'Still here' }).waitFor({ timeout: 5000 })
          return clearedAt
        },
      }
      await run(publisher, audience)
    } finally {
      await load?.close()
      await Promise.allSettled([...pages, ...(listener ? [listener] : [])].map(page => page.close()))
    }
  }, { meetingPort, withAudio: options.withAudio, withLow: saveData > 0, fullKbps: options.fullKbps,
    whipSeconds: options.ingest === 'whip' ? options.keyframeSeconds : 0 })
}

function installMeter({ low, measureLink, audioOnly = false }) {
  // Keep the first 128 completed media transfers in the player. A
  // controller subscribed to network events can distort a loaded run.
  const timings = []
  let observer
  if (measureLink) {
    observer = new PerformanceObserver(list => {
      for (const r of list.getEntries()) {
        if (!/\/programme\/.*_(part|seg)\d+\.mp4$/.test(r.name) || !r.encodedBodySize) continue
        // Chromium may record responseStart before it applies the
        // synthetic delay. Measure through delivery of the last byte.
        timings.push(r.duration)
        if (timings.length === 128) { observer.disconnect(); break }
      }
    })
    observer.observe({ type: 'resource' })
  }
  function transfers() {
    observer.disconnect()
    timings.sort((a, b) => a - b)
    const percentile = p => timings.length ? Math.round(timings[Math.ceil(timings.length * p) - 1]) : null
    return { samples: timings.length, elapsedP50Ms: percentile(.5), elapsedP95Ms: percentile(.95) }
  }
  const video = document.querySelector('video')
  const canvas = document.createElement('canvas')
  canvas.width = 12
  canvas.height = 8
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const audio = new AudioContext()
  const analyser = audio.createAnalyser()
  analyser.fftSize = 4096
  analyser.smoothingTimeConstant = 0
  const sink = audio.createGain()
  sink.gain.value = 0
  const media = audioOnly ? document.querySelector('audio') : video
  audio.createMediaElementSource(media).connect(analyser).connect(sink).connect(audio.destination)
  document.getElementById(audioOnly ? 'listen' : 'watch').addEventListener('click', () => audio.resume(), { once: true })
  const bins = new Float32Array(analyser.frequencyBinCount)
  function level(hz) {
    const bin = Math.round(hz * analyser.fftSize / audio.sampleRate)
    return Math.max(...bins.subarray(bin - 1, bin + 2))
  }
  // Early arrivals can already be hearing the programme during a ramp.
  // Start each meter on that player's first verified gallery. The common
  // sampling period still begins only once the last player is ready.
  let clicked, galleryTimer
  window.armGallery = points => {
    document.getElementById('watch').addEventListener('click', () => {
      clicked = performance.now()
      galleryTimer = setInterval(() => window.readForwarded(points, -1), 100)
    }, { once: true })
  }
  function startSampling(count) {
    clearInterval(galleryTimer)
    const quality = video.getVideoPlaybackQuality()
    const start = performance.now(), first = video.currentTime
    let previous = first, tick = start, lastFrame = start, frames = 0, frame
    const stats = { ticks: 0, quiet: 0, missingTones: 0, windows: 0, stalls: 0, maxFrameGapMs: 0, waits: 0 }
    stats.acceleratedTicks = 0
    stats.rateChanges = 0
    stats.maxRate = 1
    const rateChanged = () => { stats.rateChanges++ }
    video.addEventListener('ratechange', rateChanged)
    stats.maxBehind = 0
    stats.minBehind = Infinity
    stats.interruptions = []
    stats.toneMisses = []
    // Keep counts for every source even after the first eight examples.
    stats.missesByMic = Array(count).fill(0)
    let waitingSince, waitingMs = 0
    const resume = () => {
      if (waitingSince === undefined) return
      waitingMs += performance.now() - waitingSince
      waitingSince = undefined
    }
    const waiting = () => {
      waitingSince ??= performance.now()
      stats.waits++
      if (stats.interruptions.length < 8) stats.interruptions.push({
        elapsedMs: Math.round(performance.now() - start),
        mediaMs: Math.round(video.currentTime * 1000),
        bufferedMs: Array.from({ length: video.buffered.length }, (_, i) =>
          [Math.round(video.buffered.start(i) * 1000), Math.round(video.buffered.end(i) * 1000)]),
      })
    }
    video.addEventListener('waiting', waiting)
    video.addEventListener('playing', resume)
    function shown(now) {
      stats.maxFrameGapMs = Math.max(stats.maxFrameGapMs, Math.round(now - lastFrame))
      lastFrame = now
      frames++
      frame = video.requestVideoFrameCallback(shown)
    }
    frame = video.requestVideoFrameCallback(shown)
    const timer = setInterval(() => {
      analyser.getFloatFrequencyData(bins)
      let present = 0
      for (let i = 0; i < count; i++) {
        const hz = 440 + i * 80, db = level(hz)
        if (db >= -48) { present++; continue }
        stats.missesByMic[i]++
        if (stats.toneMisses.length < 8) stats.toneMisses.push({
          hz, db: Number.isFinite(db) ? Math.round(db) : null,
          mediaMs: Math.round(video.currentTime * 1000), elapsedMs: Math.round(performance.now() - start),
        })
      }
      stats.ticks++
      if (video.playbackRate > 1) stats.acceleratedTicks++
      stats.maxRate = Math.max(stats.maxRate, video.playbackRate)
      stats.missingTones += count - present
      if (!present) stats.quiet++
      const now = performance.now()
      if (now - tick >= 1000) {
        if (video.seekable.length) {
          const behind = video.seekable.end(video.seekable.length - 1) - video.currentTime
          stats.maxBehind = Math.max(stats.maxBehind, behind)
          stats.minBehind = Math.min(stats.minBehind, behind)
        }
        stats.windows++
        if (video.currentTime - previous <= .35 || video.paused) stats.stalls++
        tick = now
        previous = video.currentTime
      }
    }, 100)
    window.joinStats = () => ({
      firstGalleryMs: Math.round(start - clicked), firstMediaMs: Math.round(first * 1000),
      ticks: stats.ticks, missingTones: stats.missingTones, missesByMic: stats.missesByMic.slice(),
      waits: stats.waits, stalls: stats.stalls,
    })
    window.progress = () => ({
      time: video.currentTime, frames, ticks: stats.ticks, audio: audio.currentTime,
      missing: stats.missingTones, paused: video.paused,
    })
    window.stopSampling = () => {
      video.cancelVideoFrameCallback(frame)
      video.removeEventListener('ratechange', rateChanged)
      video.removeEventListener('waiting', waiting)
      video.removeEventListener('playing', resume)
      resume()
      const end = performance.now()
      stats.maxFrameGapMs = Math.max(stats.maxFrameGapMs, Math.round(end - lastFrame))
      clearInterval(timer)
      const final = video.getVideoPlaybackQuality()
      return { ...stats, ...(measureLink && { transfers: transfers() }), frames, seconds: video.currentTime - first, wallMs: Math.round(end - start), waitingMs: Math.round(waitingMs),
        totalVideoFrames: final.totalVideoFrames - quality.totalVideoFrames,
        droppedVideoFrames: final.droppedVideoFrames - quality.droppedVideoFrames }
    }
  }
  // Sample actual decoded pixels and audio in the same player. Each
  // camera has an index and check bits and each microphone its own 80 Hz-spaced tone.
  const picture = document.createElement('canvas')
  picture.width = 1280
  picture.height = 720
  const snapshot = picture.getContext('2d', { willReadFrequently: true })
  const pixel = (x, y) => {
    ctx.drawImage(picture, x - 3, y - 3, 6, 6, 0, 0, 1, 1)
    return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
  }
  // The area picker crops 72 rows from each side of a 720-row
  // source. The 576 remaining rows fill the 614-row picture.
  // Compare the centre of each two-row white band to its black
  // neighbour in the decoded programme. A flat patch scores zero.
  function bandContrast(screen) {
    const strip = snapshot.getImageData(320, 52, 16, 112).data
    let difference = 0
    for (let i = 0; i < 16; i++) {
      const y = Math.floor((65 + i * 2) * 614 / 576)
      const sign = i % 2 === screen ? 1 : -1
      for (let x = 0; x < 16; x++) difference += sign * strip[4 * (16 * y + x) + 1]
    }
    return Math.round(difference / (8 * 16))
  }
  window.readForwarded = (points, screen) => {
    if (video.paused || !video.currentTime || video.readyState < video.HAVE_CURRENT_DATA) return false
    analyser.getFloatFrequencyData(bins)
    const tones = points.map((_, i) => level(440 + i * 80))
    const screens = [level(2050), level(2410)]
    const selected = screen === -1 ? tones : [...tones, screens[screen]]
    const weakest = Math.min(...selected)
    const other = Math.max(...screens.filter((_, i) => i !== screen))
    // The old scene remains in the playback buffer for several seconds.
    // Avoid pulling pixels from every decoder until its sound matches.
    window.lastSample = { tones, screens, time: video.currentTime }
    if (!(weakest >= -48 && other <= weakest - 18)) return false
    // Inspect all camera stripes and both mask points from one decoded frame.
    const width = video.videoWidth, height = video.videoHeight
    if (width !== (low ? 640 : 1280) || height !== (low ? 360 : 720)) return false
    // The compositor reports marker locations in its 1280 by 720 space.
    snapshot.drawImage(video, 0, 0, picture.width, picture.height)
    const codes = []
    if (screen === -1) {
      for (const { x, y, width, height } of points) {
        // Read the eight middle cells in one transfer per camera.
        ctx.drawImage(picture, x + width / 8, y + height / 2 - 2, width * .75, 4, 0, 0, 8, 1)
        const stripe = ctx.getImageData(0, 0, 8, 1).data
        let code = 0
        for (let i = 0; i < 8; i++) {
          if (stripe[i * 4] > 175) code |= 1 << i
          else if (stripe[i * 4] > 80) { code = -1; break }
        }
        codes.push(code)
      }
    }
    const cameras = codes.filter((code, i) => code === (i | ((15 - i) << 4))).length
    const edge = pixel(265, 250), centre = pixel(640, 360)
    const matches = screen === -1 ? cameras === points.length
      : edge[0] < 80 && edge[1] > 130 && (screen === 0 ? edge[2] < 80 : edge[2] > 130) && centre[0] < 80
    window.lastSample = { codes, cameras, tones, screens, edge, centre, time: video.currentTime }
    if (!matches) return false
    if (screen === -1 && !window.joinStats) startSampling(points.length)
    return { cameras, width, height, time: video.currentTime, weakest, other, masked: screen !== -1,
      ...(screen !== -1 && { bandContrast: bandContrast(screen) }) }
  }
  window.readStage = (colour, tone) => {
    if (media.paused || !media.currentTime || media.readyState < media.HAVE_CURRENT_DATA) return false
    if (!audioOnly) {
      if (video.videoWidth !== (low ? 640 : 1280) || video.videoHeight !== (low ? 360 : 720)) return false
      ctx.drawImage(video, 0, 0, 12, 8)
      const pixels = ctx.getImageData(0, 0, 12, 8).data
      let red = 0, green = 0
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] > 110 && pixels[i + 1] < 90 && pixels[i + 2] < 90) red++
        if (pixels[i + 1] > 110 && pixels[i] < 90 && pixels[i + 2] < 90) green++
      }
      if (!(colour === 'red' ? red > 40 && !green : green > 40 && !red)) return false
    }
    analyser.getFloatFrequencyData(bins)
    const weakest = Math.min(level(440), level(660), level(tone))
    const other = level(tone === 970 ? 1370 : 970)
    if (weakest < -46 || other > weakest - 18) return false
    return { time: media.currentTime, weakest, other, audioOnly, width: video.videoWidth }
  }
}
