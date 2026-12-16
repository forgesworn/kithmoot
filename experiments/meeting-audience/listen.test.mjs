import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { openMeeting, prepareMeeting } from './meeting.mjs'

const host = '127.0.0.1'
const event = 'event-screen'
const audioEvent = 'event-sound'
const lowEvent = 'event-small'

async function ports(lower) {
  const tcp = createServer()
  const udp = Array.from({ length: lower ? 4 : 3 }, () => createSocket('udp4'))
  const sockets = [tcp, ...udp]
  try {
    tcp.listen(0, host)
    for (const s of udp) s.bind(0, host)
    await Promise.all(sockets.map(s => once(s, 'listening')))
    return sockets.map(s => s.address().port)
  } finally {
    for (const s of sockets) s.close()
  }
}

// One generated AAC track is sent with and without the picture.
// No camera, microphone, output device or existing event is involved.
async function publish(t, mode, { duration = 55, tones = 1, lower = false } = {}) {
  const [port, ingest, picture, sound, small] = await ports(lower)
  const pass = randomBytes(16).toString('hex')
  const children = []
  function run(command, args, env) {
    const child = spawn(command, args, { env, stdio: 'ignore' })
    children.push(child)
    return once(child, 'spawn')
  }
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return
      const closed = once(child, 'close')
      child.kill('SIGKILL')
      await closed
    }))
  })
  await run(process.env.KITHMOOT_SAPFLOW_BIN, [], {
    SAPFLOW_HTTP_ADDR: host + ':' + port, SAPFLOW_SRT_ADDR: host + ':' + ingest,
    SAPFLOW_RTMP_ADDR: 'off', SAPFLOW_HLS_MODE: mode,
    SAPFLOW_PUBLISH_USER: 'producer', SAPFLOW_PUBLISH_PASS: pass,
  })
  const origin = 'http://' + host + ':' + port
  const deadline = performance.now() + 5000
  while (true) {
    const ready = await fetch(origin).catch(() => null)
    if (ready) {
      await ready.body.cancel()
      break
    }
    assert(performance.now() < deadline, 'Sapflow startup timed out')
    assert.equal(children[0].exitCode, null, 'Sapflow exited during startup')
    await delay(50)
  }
  const feeds = [[picture, event], [sound, audioEvent]]
  if (lower) feeds.push([small, lowEvent])
  for (const [input, name] of feeds) {
    await run('srt-live-transmit', ['-q', '-a:no', '-c:1316', 'udp://' + host + ':' + input,
      'srt://' + host + ':' + ingest + '?streamid=publish:live/' + name + ':producer:' + pass + '&latency=200'])
  }
  await delay(500)
  // Match the 0.1 gain and 80 Hz spacing in test/realtime.browser.ts.
  const signal = tones === 1 ? 'sine=frequency=440:sample_rate=48000'
    : 'aevalsrc=' + Array.from({ length: tones }, (_, i) => '0.1*sin(2*PI*' + (440 + i * 80) + '*t)').join('+') + ':s=48000'
  const output = (select, input) => '[select=' + select + ':f=mpegts]udp://' + host + ':' + input + '?pkt_size=1316'
  const sinks = [output('0,a', picture), output('a', sound)]
  if (lower) sinks.push(output('1,a', small))
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-re',
    '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30', '-f', 'lavfi', '-i', signal,
    '-t', String(duration), '-map', '0:v', ...(lower ? ['-map', '0:v'] : []), '-map', '1:a', '-pix_fmt', 'yuv420p', '-c:v', 'libx264',
    '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '30', '-sc_threshold', '0', '-b:v:0', '2500k',
    ...(lower ? ['-filter:v:1', 'scale=640:360', '-b:v:1', '500k', '-maxrate:v:1', '600k', '-bufsize:v:1', '600k'] : []),
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-f', 'tee',
    sinks.join('|')])
  return { port, event, audioEvent, lowEvent: lower ? lowEvent : undefined, lowLatency: mode === 'low-latency', startsPerSecond: 40 }
}

for (const mode of ['low-latency', 'whole']) {
  test(mode + ' – listen, watch, listen and withdraw the same live programme', t => rehearse(t, mode))
}

async function rehearse(t, mode) {
  assert(process.env.KITHMOOT_SAPFLOW_BIN, 'Set KITHMOOT_SAPFLOW_BIN to the Sapflow executable')
  const state = await mkdtemp(join(tmpdir(), 'meeting-listen-'))
  t.after(() => rm(state, { recursive: true, force: true }))
  const programme = await publish(t, mode)
  const now = Date.now()
  const config = await prepareMeeting({ question: 'Next topic?', labels: ['A', 'B'],
    opens: now - 1000, closes: now + 60_000, voters: 1, writers: ['Audience member'] })
  const meeting = await openMeeting(config, { state, assets: fileURLToPath(new URL('.', import.meta.url)), programme })
  t.after(() => meeting.close())
  const browser = await chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 720 } })
  page.setDefaultTimeout(15_000)
  const paths = []
  let bytes = 0
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/programme/')) paths.push(path)
  })
  page.on('response', res => {
    if (res.url().includes('/programme/audio/') && res.url().endsWith('.mp4')) bytes += Number(res.headers()['content-length'])
  })
  await page.goto(meeting.origin + '/#host=' + config.host + '&chat=' + config.writerPasses[0].pass)
  await page.locator('#listen:enabled').waitFor()
  assert.deepEqual(paths, [])
  await page.evaluate(() => {
    const context = new AudioContext()
    const analyser = context.createAnalyser()
    const silent = context.createGain()
    silent.gain.value = 0
    context.createMediaElementSource(document.querySelector('audio')).connect(analyser).connect(silent).connect(context.destination)
    const bins = new Float32Array(analyser.frequencyBinCount)
    window.tone = () => {
      analyser.getFloatFrequencyData(bins)
      const peak = Math.max(...bins)
      const hz = bins.indexOf(peak) * context.sampleRate / analyser.fftSize
      return peak > -48 && Math.abs(hz - 440) < 25 && hz
    }
  })
  await page.locator('#listen').click()
  await page.waitForFunction(() => document.querySelector('audio').currentTime > 0 && window.tone())
  const start = await page.locator('audio').evaluate(audio => audio.currentTime)
  await delay(3000)
  await page.waitForFunction(time => document.querySelector('audio').currentTime >= time + 3 && window.tone(), start)
  assert(paths.every(path => path.startsWith('/programme/audio/')))
  assert(bytes > 0)
  t.diagnostic('Audio MP4 bytes before switching ' + bytes + ', peak Hz ' + await page.evaluate(() => window.tone()))
  // Chromium can retain the last currentSrc URL even with NETWORK_EMPTY.
  const released = media => media.paused && media.hidden && !media.hasAttribute('src') && !media.srcObject
    && media.networkState === media.NETWORK_EMPTY && media.readyState === media.HAVE_NOTHING && !media.buffered.length
  assert(await page.locator('video').evaluate(released))
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.locator('audio').evaluate(audio => {
    audio.muted = true
    audio.volume = 0.25
  })
  await page.getByRole('button', { name: 'Watch video' }).click()
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video.videoWidth === 1280 && video.currentTime > 0 && !video.paused
  })
  assert(await page.locator('video').evaluate(video => video.muted && video.volume === 0.25))
  assert(await page.locator('audio').evaluate(released))
  await page.getByRole('button', { name: 'Listen only' }).click()
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio')
    return !audio.paused && audio.currentTime > 0 && audio.readyState >= audio.HAVE_CURRENT_DATA
  })
  assert(await page.locator('video').evaluate(released))
  assert(await page.locator('audio').evaluate(audio => audio.muted && audio.volume === 0.25))
  await page.locator('audio').evaluate(audio => { audio.muted = false })
  await page.waitForFunction(() => window.tone())
  meeting.endProgramme()
  await page.getByRole('heading', { name: 'Programme ended' }).waitFor()
  assert(await page.locator('audio').evaluate(released))
  assert.equal(meeting.startStats().accepted, 3)
  for (const path of ['/programme/index.m3u8', '/programme/audio/index.m3u8']) {
    assert.equal((await page.request.get(meeting.origin + path)).status(), 410)
  }
  await page.getByLabel('Message', { exact: true }).fill('Still here')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('Message sent.', { exact: true }).waitFor()
}

test('a viewer behind live catches up without seeking or losing any of 16 audio tones', t => follow(t, false))
test('a viewer recovers the original live target after a network stall', t => follow(t, true))

async function follow(t, interrupt) {
  const state = await mkdtemp(join(tmpdir(), 'meeting-drift-'))
  t.after(() => rm(state, { recursive: true, force: true }))
  const programme = await publish(t, 'low-latency', { duration: 110, tones: 16 })
  const now = Date.now()
  const config = await prepareMeeting({ question: 'Next topic?', labels: ['A', 'B'],
    opens: now - 1000, closes: now + 120_000, voters: 1, writers: [] })
  const meeting = await openMeeting(config, { state, assets: fileURLToPath(new URL('.', import.meta.url)), programme })
  t.after(() => meeting.close())
  const browser = await chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(meeting.origin + '/#host=' + config.host)
  await page.locator('#watch:enabled').waitFor()
  await page.evaluate(async interrupt => {
    // Either start behind the usual position or delay real segments later.
    // Leave playlist refresh, decoder, media clock and audio unmodified.
    const { default: Hls } = await import('/hls.js')
    const start = Hls.prototype.startLoad
    Hls.prototype.startLoad = function (position, ...args) {
      window.decoder = this
      return start.call(this, !interrupt && position > 1 ? position - 1 : position, ...args)
    }
    const video = document.querySelector('video')
    const audio = new AudioContext()
    const analyser = audio.createAnalyser()
    analyser.fftSize = 4096
    analyser.smoothingTimeConstant = 0
    const silent = audio.createGain()
    silent.gain.value = 0
    audio.createMediaElementSource(video).connect(analyser).connect(silent).connect(audio.destination)
    const bins = new Float32Array(analyser.frequencyBinCount)
    const centres = Array.from({ length: 16 }, (_, i) => Math.round((440 + i * 80) * analyser.fftSize / audio.sampleRate))
    window.read = () => {
      analyser.getFloatFrequencyData(bins)
      const weakest = Math.min(...centres.map(bin => Math.max(...bins.subarray(bin - 1, bin + 2))))
      return { time: video.currentTime, behind: window.decoder.liveSyncPosition - video.currentTime,
        rate: video.playbackRate, weakest, tone: weakest >= -48 }
    }
  }, interrupt)
  let hold
  if (interrupt) {
    await page.route('**/programme/*.mp4', async route => {
      if (hold) await hold.promise
      await route.continue()
    })
  }
  await delay(6500)
  await page.locator('#watch').click()
  await page.waitForFunction(() => window.decoder && window.read().tone, null, { timeout: 12_000 })
  if (interrupt) {
    await delay(3000)
    await page.evaluate(() => {
      document.querySelector('video').addEventListener('waiting', () => { window.stalled = true }, { once: true })
    })
    hold = Promise.withResolvers()
    try {
      await page.waitForFunction(() => window.stalled, null, { timeout: 8000 })
      await delay(1300)
    } finally {
      hold.resolve()
      hold = undefined
    }
    await page.waitForFunction(() => {
      const video = document.querySelector('video')
      return video.readyState >= video.HAVE_FUTURE_DATA && window.read().tone
    }, null, { timeout: 8000 })
    assert.equal(await page.evaluate(() => window.decoder.targetLatency), 2.5)
  }
  const report = await page.evaluate(async () => {
    const video = document.querySelector('video')
    const initial = window.read()
    const result = { initial, seeks: 0, waits: 0, misses: 0, maxRate: 1, samples: 0 }
    video.addEventListener('seeking', () => result.seeks++)
    video.addEventListener('waiting', () => result.waits++)
    const start = performance.now()
    const deadline = start + 75_000
    const last = []
    do {
      await new Promise(resolve => setTimeout(resolve, 100))
      const sample = window.read()
      result.samples++
      if (!sample.tone) result.misses++
      result.maxRate = Math.max(result.maxRate, sample.rate)
      result.final = sample
      if (performance.now() >= deadline - 5000) last.push(sample.behind)
    } while (performance.now() < deadline)
    result.elapsedMs = performance.now() - start
    result.medianBehind = last.sort((a, b) => a - b)[Math.floor(last.length / 2)]
    return result
  })
  t.diagnostic(JSON.stringify(report))
  assert(report.initial.behind > .5)
  assert(report.maxRate > 1 && report.maxRate <= 1.02)
  assert(report.medianBehind <= .5)
  assert(report.final.time - report.initial.time >= report.elapsedMs / 1000 + .4)
  assert.equal(report.misses + report.waits + report.seeks, 0)
}

for (const mode of ['low-latency', 'whole']) {
  test(mode + ' – two video qualities play the same tone and share withdrawal', async t => {
    const state = await mkdtemp(join(tmpdir(), 'meeting-quality-'))
    t.after(() => rm(state, { recursive: true, force: true }))
    const programme = await publish(t, mode, { lower: true, duration: 70 })
    const now = Date.now()
    const config = await prepareMeeting({ question: 'Next topic?', labels: ['A', 'B'],
      opens: now - 1000, closes: now + 90_000, voters: 1, writers: [] })
    const meeting = await openMeeting(config, { state, assets: fileURLToPath(new URL('.', import.meta.url)), programme })
    t.after(() => meeting.close())
    const browser = await chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
    t.after(() => browser.close())
    const pages = await Promise.all([320, 960].map(width => browser.newPage({ viewport: { width, height: 720 } })))
    const [small, full] = pages
    const bytes = [0, 0]
    const reads = [[], []]
    await Promise.all(pages.map(async (page, index) => {
      page.setDefaultTimeout(15_000)
      page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (path.startsWith('/programme/')) reads[index].push(path)
      })
      page.on('response', response => {
        if (response.ok() && new URL(response.url()).pathname.endsWith('.mp4')) {
          bytes[index] += Number(response.headers()['content-length'])
        }
      })
      await page.goto(meeting.origin + '/#host=' + config.host)
      await page.locator('#watch:enabled').waitFor()
      await page.evaluate(() => {
        const video = document.querySelector('video')
        const audio = new AudioContext()
        const analyser = audio.createAnalyser()
        const silent = audio.createGain()
        silent.gain.value = 0
        audio.createMediaElementSource(video).connect(analyser).connect(silent).connect(audio.destination)
        const bins = new Float32Array(analyser.frequencyBinCount)
        window.playing = width => {
          analyser.getFloatFrequencyData(bins)
          const peak = Math.max(...bins)
          const hz = bins.indexOf(peak) * audio.sampleRate / analyser.fftSize
          return peak > -48 && Math.abs(hz - 440) < 25 && video.videoWidth === width
            && video.videoHeight === width * 9 / 16 && video.currentTime > 0 && !video.paused
        }
      })
    }))
    await small.getByRole('radio', { name: 'Save data' }).check()
    assert.deepEqual(reads, [[], []])
    await Promise.all(pages.map(page => page.locator('#watch').click()))
    await Promise.all(pages.map((page, i) => page.waitForFunction(width => window.playing(width), i ? 1280 : 640)))
    // Compare simultaneous windows after both galleries are playing.
    const clock = () => Promise.all(pages.map(page => page.locator('video').evaluate(video => {
      const frames = video.getVideoPlaybackQuality()
      return { time: video.currentTime, presented: frames.totalVideoFrames - frames.droppedVideoFrames }
    })))
    const initial = await clock()
    bytes.fill(0)
    await delay(12_000)
    const final = await clock()
    const [lowBytes, fullBytes] = bytes
    for (const [i, page] of pages.entries()) {
      assert(final[i].time - initial[i].time > 10)
      assert(final[i].presented - initial[i].presented > 240)
      assert(await page.evaluate(width => window.playing(width), i ? 1280 : 640))
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    assert(reads[0].every(path => path.startsWith('/programme/low/')))
    assert(reads[1].every(path => !path.startsWith('/programme/low/') && !path.startsWith('/programme/audio/')))
    t.diagnostic('12 seconds of MP4 responses, 360p ' + lowBytes + ' bytes, 720p ' + fullBytes + ' bytes')
    assert(lowBytes > 0 && lowBytes < fullBytes / 2)
    await small.locator('video').evaluate(video => { video.volume = .5 })
    const beforeSwitch = reads[0].length
    await small.getByRole('button', { name: 'Full detail' }).click()
    await small.waitForFunction(() => window.playing(1280))
    assert(reads[0].slice(beforeSwitch).includes('/programme/index.m3u8'))
    assert.equal(await small.locator('video').evaluate(video => video.volume), .5)
    await small.getByRole('button', { name: 'Save data' }).click()
    await small.waitForFunction(() => window.playing(640))
    await small.getByRole('button', { name: 'Listen only' }).click()
    await small.waitForFunction(() => document.querySelector('audio').currentTime > 0)
    await small.getByRole('button', { name: 'Watch video' }).click()
    await small.waitForFunction(() => window.playing(640))
    await full.locator('video').evaluate(video => video.pause())
    await full.getByRole('button', { name: 'Save data' }).click()
    await full.getByRole('radio', { name: 'Save data' }).waitFor()
    assert(await full.locator('video').evaluate(video => video.paused && !video.hasAttribute('src')))
    assert(await full.getByRole('radio', { name: 'Save data' }).isChecked())
    assert.equal(meeting.startStats().accepted, 6)
    meeting.endProgramme()
    for (const page of pages) {
      await page.getByRole('heading', { name: 'Programme ended' }).waitFor()
      assert(await page.locator('video').evaluate(video => video.paused && !video.hasAttribute('src') && !video.buffered.length))
    }
    for (const path of ['/programme/low/index.m3u8', '/programme/index.m3u8', '/programme/audio/index.m3u8']) {
      assert.equal((await small.request.get(meeting.origin + path)).status(), 410)
    }
  })
}
