// Local integration fixture. No recording, external callbacks or hardware capture.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer as createTlsServer } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { whipPublisher } from './whip.mjs'
import { configuredStartRate } from './starts.mjs'
import { openMeeting, prepareMeeting } from './meeting.mjs'
import { prepareProgrammeLoad } from './programme-load.mjs'

const host = '127.0.0.1'
async function listen(server) {
  await once(server.listen(0, host), 'listening')
  return server.address().port
}

export async function withSapflow(credentials, run, { meetingPort = 0, withLow = false, withAudio = false, whipSeconds = 0, fullKbps } = {}) {
  const event = 'event-rehearsal'
  const lowEvent = withLow ? 'event-rehearsal-low' : undefined
  const audioEvent = withAudio ? 'event-rehearsal-sound' : undefined
  const question = 'Which topic next?'
  const pass = randomBytes(16).toString('hex')
  const state = await mkdtemp(join(tmpdir(), 'km-sapflow-'))
  const sockets = new Set()
  let meeting, origin, closed, tls
  const http = createServer(), rtmp = createServer(), whip = createServer()
  try {
    const port = await listen(http)
    const ingest = await listen(rtmp)
    const signalling = whipSeconds && await listen(whip)
    await Promise.all([http, rtmp, ...(signalling ? [whip] : [])].map(server => new Promise(resolve => server.close(resolve))))
    const mode = process.env.KITHMOOT_AUDIENCE_HLS_MODE ?? 'low-latency'
    origin = spawn(process.env.KITHMOOT_SAPFLOW_BIN, [], { stdio: 'ignore', env: {
      SAPFLOW_HLS_MODE: mode,
      ...(signalling && {
        SAPFLOW_WHIP_ADDR: host + ':' + signalling, SAPFLOW_WHIP_PUBLIC_URL: 'http://' + host + ':' + signalling,
        SAPFLOW_WHIP_UDP_ADDR: host + ':' + signalling, SAPFLOW_WHIP_CANDIDATES: 'udp ' + host + ':' + signalling,
        SAPFLOW_WHIP_KEYFRAME_INTERVAL: String(whipSeconds),
      }),
      SAPFLOW_HTTP_ADDR: host + ':' + port, SAPFLOW_RTMP_ADDR: host + ':' + ingest, SAPFLOW_SRT_ADDR: host + ':0',
      SAPFLOW_PUBLISH_USER: 'producer', SAPFLOW_PUBLISH_PASS: pass,
    } })
    closed = new Promise(resolve => origin.once('close', resolve))
    await once(origin, 'spawn')
    const before = Date.now()
    while (!await fetch('http://' + host + ':' + port + '/', { method: 'HEAD', signal: AbortSignal.timeout(1000) }).catch(() => null)) {
      assert(origin.exitCode === null && Date.now() - before < 5000, 'Sapflow failed to listen')
      await delay(50)
    }
    let destination
    if (!signalling) {
      // Terminate RTMPS locally, as an operator's TLS proxy would.
      tls = createTlsServer(credentials, encrypted => {
        const raw = connect(ingest, host)
        sockets.add(encrypted)
        sockets.add(raw)
        encrypted.on('error', () => raw.destroy())
        raw.on('error', () => encrypted.destroy())
        encrypted.pipe(raw).pipe(encrypted)
      })
      destination = 'rtmps://localhost:' + await listen(tls) + '/live'
    }
    const now = Date.now()
    const config = await prepareMeeting({ question, labels: ['Audio', 'Screen sharing'],
      opens: now - 1000, closes: now + 120_000, voters: 1, writers: ['Presenter'] })
    meeting = await openMeeting(config, { state, port: meetingPort, assets: fileURLToPath(new URL('.', import.meta.url)),
      programme: { port, event, lowEvent, audioEvent, fullKbps, whipIngest: !!signalling, lowLatency: mode === 'low-latency',
        startsPerSecond: configuredStartRate(process.env) } })
    const url = meeting.origin + '/#host=' + config.host
    const publisher = signalling ? { whip: whipPublisher(signalling, pass, event, lowEvent) } : {
      destination, streamKey: event + '?user=producer&pass=' + pass, ca: credentials.cert,
      ...(audioEvent && { audioStreamKey: audioEvent + '?user=producer&pass=' + pass }),
      ...(lowEvent && { lowStreamKey: lowEvent + '?user=producer&pass=' + pass }),
      videoEncoder: process.env.KITHMOOT_AUDIENCE_VIDEO_ENCODER ?? 'x264' }
    return await run({ meeting, config, question, port, event, url, publisher })
  } finally {
    for (const socket of sockets) socket.destroy()
    tls?.close()
    http.close()
    rtmp.close()
    whip.close()
    if (origin) {
      origin.kill('SIGTERM')
      const timer = setTimeout(() => origin.kill('SIGKILL'), 4000)
      await closed
      clearTimeout(timer)
    }
    try { await meeting?.close() } finally { await rm(state, { recursive: true, force: true }) }
  }
}

export async function rehearse(browser, credentials, begin, finish, output) {
  const publishDelayMs = Number(process.env.KITHMOOT_AUDIENCE_PUBLISH_DELAY_MS ?? 0)
  assert(Number.isInteger(publishDelayMs) && publishDelayMs >= 0 && publishDelayMs <= 20_000,
    'Choose 0 to 20,000 ms between waiting and publication')
  // Reuse the same loopback-only browser checks as the full stage.
  const { audienceProfile, withViewers } = await import('../../test/realtime-viewers.mjs')
  const profile = audienceProfile(process.env.KITHMOOT_TEST_SAPFLOW_RTMPS === '1'
    ? { KITHMOOT_AUDIENCE_KEYFRAME_SECONDS: '1', ...process.env } : process.env, 'capture')
  const { saveData, keyframeSeconds } = profile
  assert(saveData <= 10, 'The capture rehearsal has ten viewers')
  const run = (viewers, port = 0) => withSapflow(credentials,
    origin => watchProgramme(viewers, origin, begin, finish, output, publishDelayMs, keyframeSeconds, saveData),
    { meetingPort: port, withLow: saveData > 0 })
  if (!profile.remote.length) return run(browser)
  assert(profile.total === 10 && !profile.local && profile.remote.length === 1,
    'Use one remote browser with ten viewers for the capture rehearsal')
  return withViewers(browser.browserType(), browser, profile, ({ cohorts, port }) => run(cohorts[0].browser, port))
}

async function watchProgramme(browser, { meeting, config, question, port, event, url, publisher }, begin, finish, output, publishDelayMs, keyframeSeconds, saveData) {
  const pages = []
  let ingress, load, watching, publishing
  const startup = { publishDelayMs, keyframeSeconds, saveData, missingManifests: 0, manifestsMs: [], playingMs: [] }
  try {
    const requests = new Map()
    const unexpected = new Set()
    for (let i = 0; i < 10; i++) {
      const viewer = await browser.newPage({ viewport: { width: i ? 960 : 320, height: 740 } })
      pages.push(viewer)
      requests.set(viewer, 0)
      const path = i < saveData ? '/programme/low/' : '/programme/'
      let ready = false
      viewer.on('response', response => {
        if (ready || !response.url().endsWith(path + 'index.m3u8')) return
        if (response.status() === 404) startup.missingManifests++
        if (response.ok()) {
          ready = true
          startup.manifestsMs.push(Math.ceil(performance.now() - publishing))
        }
      })
      viewer.on('request', request => {
        const target = new URL(request.url())
        if (target.pathname.startsWith('/programme/') && target.pathname.slice(0, target.pathname.lastIndexOf('/') + 1) !== path) {
          unexpected.add('wrong rendition')
        }
        if (target.origin !== meeting.origin) unexpected.add(target.protocol)
        if (target.pathname.startsWith('/programme/') || target.pathname === '/hls.js') requests.set(viewer, requests.get(viewer) + 1)
      })
    }
    await Promise.all(pages.map(async (viewer, i) => {
      await viewer.goto(i === 1 ? url + '&chat=' + config.writerPasses[0].pass : url)
      await viewer.getByRole('heading', { name: question }).waitFor()
      if (i < saveData) await viewer.getByRole('radio', { name: 'Save data' }).check()
      assert.equal(requests.get(viewer), 0)
      assert(await viewer.evaluate(() => ['camera', 'microphone', 'display-capture'].every(f => !document.featurePolicy.allowsFeature(f))))
      await viewer.evaluate(installMeters)
    }))
    const phone = pages[0]
    await phone.screenshot({ path: join(output, 'before.png') })
    watching = performance.now()
    await Promise.all(pages.map(page => page.getByRole('button', { name: 'Watch with sound' }).click()))
    await phone.getByText('Waiting for the programme…', { exact: true }).waitFor({ timeout: 5000 })
    if (publishDelayMs) await delay(publishDelayMs)
    publishing = performance.now()
    startup.beforePublishMs = Math.ceil(publishing - watching)
    ingress = await begin({ ...publisher, keyframeSeconds })
    startup.captureReadyMs = Math.ceil(performance.now() - publishing)
    const playing = i => i < saveData ? 'Playing · Data saver' : 'Playing'
    await Promise.all(pages.map(async (viewer, i) => {
      await viewer.waitForFunction(expected => {
        const status = document.getElementById('playback').textContent
        if (status.includes('unavailable')) throw new Error(status)
        return document.querySelector('video').currentTime > 0 && status === expected
      }, playing(i), { timeout: 25_000 })
      startup.playingMs.push(Math.ceil(performance.now() - publishing))
    }))
    assert.equal(startup.manifestsMs.length, pages.length)
    if (process.env.KITHMOOT_AUDIENCE_HTTP_READERS) {
      load = await prepareProgrammeLoad(meeting.origin, { port, event }, Number(process.env.KITHMOOT_AUDIENCE_HTTP_READERS), 7)
    }
    const first = await Promise.all(pages.map(page => page.evaluate(() => window.measurePlayback(true))))
    await phone.screenshot({ path: join(output, 'playing.png') })
    const writer = pages[1]
    await writer.getByLabel('Message', { exact: true }).fill('Picture and sound check')
    await writer.getByRole('button', { name: 'Send', exact: true }).click()
    await phone.getByText('Picture and sound check').waitFor()
    const previous = first.map(v => v.time)
    const minimum = first.map(() => Infinity)
    async function sample() {
      for (let tick = 0; tick < 15; tick++) {
        await delay(1000)
        await Promise.all(pages.map(async (page, i) => {
          const time = await page.evaluate(() => document.querySelector('video').currentTime)
          minimum[i] = Math.min(minimum[i], time - previous[i])
          previous[i] = time
        }))
      }
    }
    await Promise.all([sample(), load?.run()])
    const last = await Promise.all(pages.map(page => page.evaluate(() => window.measurePlayback(false))))
    const stats = last.map((v, i) => ({ ...v, seconds: v.time - first[i].time, requests: requests.get(pages[i]), minimum: minimum[i] }))
    console.log(JSON.stringify({ browser: browser.version(), viewers: stats }))
    for (const [i, v] of stats.entries()) {
      assert(v.seconds >= 14 && v.minimum > 0.35 && v.frames >= 200 && v.changes >= 80)
      assert.deepEqual([v.width, v.height], i < saveData ? [640, 360] : [1280, 720])
      assert(v.left >= 10 && v.right >= 10 && v.requests > 3 && v.fits)
    }
    assert.equal(meeting.readers(), 10)
    await phone.evaluate(() => document.querySelector('video').pause())
    await delay(3500)
    await phone.getByRole('button', { name: 'Back to live' }).click()
    await phone.waitForFunction(() => {
      const v = document.querySelector('video')
      return !v.paused && v.seekable.length && v.seekable.end(v.seekable.length - 1) - v.currentTime < 5
    }, null, { timeout: 8000 })
    await Promise.all(pages.map(async viewer => {
      await viewer.getByRole('button', { name: 'Stop watching' }).click()
      await viewer.waitForFunction(() => {
        const video = document.querySelector('video')
        return video.hidden && video.paused && !video.hasAttribute('src') && !video.srcObject
          && video.readyState === video.HAVE_NOTHING && video.networkState === video.NETWORK_EMPTY
      }, null, { timeout: 4000 })
    }))
    const stopped = [...requests.values()]
    await delay(2000)
    assert.deepEqual([...requests.values()], stopped)
    await phone.getByRole('button', { name: 'Watch with sound' }).click()
    await phone.waitForFunction(expected => document.querySelector('video').currentTime > 0
      && document.getElementById('playback').textContent === expected, playing(0), { timeout: 12_000 })
    await phone.getByRole('button', { name: 'Stop watching' }).click()
    assert.equal(unexpected.size, 0)
    await finish()
  } finally {
    if (publishing) console.log(JSON.stringify({ startup }))
    await load?.close()
    await Promise.allSettled(pages.map(page => page.close()))
    const ingressError = await ingress?.close().then(() => null, error => error)
    if (ingressError) throw ingressError
  }
}

function installMeters() {
  const video = document.querySelector('video')
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const audio = new AudioContext()
  const split = audio.createChannelSplitter(2)
  audio.createMediaElementSource(video).connect(split)
  const silent = audio.createGain()
  silent.gain.value = 0
  silent.connect(audio.destination)
  const analysers = [0, 1].map(channel => {
    const analyser = audio.createAnalyser()
    analyser.smoothingTimeConstant = 0
    split.connect(analyser, channel)
    analyser.connect(silent)
    return analyser
  })
  const bins = new Float32Array(analysers[0].frequencyBinCount)
  function tone(channel, hz) {
    const analyser = analysers[channel]
    analyser.getFloatFrequencyData(bins)
    const peak = bins.indexOf(Math.max(...bins))
    if (bins[peak] <= -42) return
    const actual = peak * audio.sampleRate / analyser.fftSize
    if (Math.abs(actual - hz) < 35) return 1
    if (Math.abs(actual - 1.5 * hz) < 35) return 2
  }
  let stats, previous, left, right
  window.measurePlayback = reset => {
    if (reset) stats = { frames: 0, changes: 0, left: 0, right: 0 }
    return { ...stats, time: video.currentTime, width: video.videoWidth, height: video.videoHeight,
      fits: document.documentElement.scrollWidth <= innerWidth }
  }
  function sample() {
    if (stats) {
      ctx.drawImage(video, 0, 0, 1, 1)
      const value = ctx.getImageData(0, 0, 1, 1).data[0]
      if (Math.abs(previous - value) > 85) stats.changes++
      previous = value
      stats.frames++
      const a = tone(0, 220), b = tone(1, 550)
      if (a && left && a !== left) stats.left++
      if (b && right && b !== right) stats.right++
      left = a ?? left
      right = b ?? right
    }
    video.requestVideoFrameCallback(sample)
  }
  document.getElementById('watch').addEventListener('click', () => audio.resume(), { once: true })
  video.requestVideoFrameCallback(sample)
}
