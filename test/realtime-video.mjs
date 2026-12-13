// Local comparison of picture delivery only. One set of VP8 chunks drives
// a listener's 15 camera and two presentation tracks on both output paths.
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'

function generate() {
  const canvas = document.createElement('canvas')
  canvas.width = 320
  canvas.height = 180
  const ctx = canvas.getContext('2d'), frames = []
  const encoder = new VideoEncoder({
    output(chunk) {
      const bytes = new Uint8Array(chunk.byteLength)
      chunk.copyTo(bytes)
      frames.push({ kind: 'video', type: chunk.type, durationUs: 83_333, data: Array.from(bytes) })
    },
    error(error) { throw error },
  })
  encoder.configure({ codec: 'vp8', width: 320, height: 180, bitrate: 200_000, framerate: 12, latencyMode: 'realtime' })
  return encode().finally(() => encoder.close())

  async function encode() {
    for (let i = 0; i < 48; i++) {
      ctx.fillStyle = 'navy'
      ctx.fillRect(0, 0, 320, 180)
      ctx.fillStyle = 'white'
      ctx.fillRect(i * 5, 5, 50, 40)
      ctx.fillStyle = 'green'
      ctx.fillRect(12, 55, 30, 35)
      ctx.font = '22px sans-serif'
      ctx.fillStyle = 'yellow'
      ctx.fillText(String(i), 100, 90)
      const frame = new VideoFrame(canvas, { timestamp: Math.round(i * 1e6 / 12), duration: 83_333 })
      try { encoder.encode(frame, { keyFrame: i === 0 }) } finally { frame.close() }
      if (i % 4 === 3) await encoder.flush()
    }
    return frames
  }
}

async function prepare(frames) {
  window.chunks = frames.map(frame => ({ ...frame, data: new Uint8Array(frame.data) }))
  window.rows = []
  for (let i = 0; i < 17; i++) {
    const decoder = await window.realtime.createRealtimeDecoder({ audio: false,
      config: { width: 320, height: 180, framerate: 12, videoBitrate: 200_000, audioBitrate: 24_000 } })
    const video = document.createElement('video')
    video.muted = video.autoplay = video.playsInline = true
    video.srcObject = decoder.stream
    video.width = 160
    video.height = 90
    document.body.append(video)
    const row = { video, decoder, shown: 0, gap: 0, previous: 0 }
    window.rows.push(row)
    function shown(now) {
      row.shown++
      if (row.previous) row.gap = Math.max(row.gap, now - row.previous)
      row.previous = now
      video.requestVideoFrameCallback(shown)
    }
    video.requestVideoFrameCallback(shown)
  }
}

async function play() {
  const start = performance.now()
  let refused = 0
  for (let i = 0; i < 96; i++) {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, start + i * 1000 / 12 - performance.now())))
    const frame = { ...window.chunks[i % 48], timestampUs: Math.round(i * 1e6 / 12) }
    for (const row of window.rows) if (!row.decoder.push(frame)) refused++
  }
  await new Promise(resolve => setTimeout(resolve, 300))
  return { refused, elapsedMs: Math.round(performance.now() - start),
    rows: window.rows.map(({ decoder, shown, gap }) => ({ ...decoder.stats(), shown, gapMs: Math.round(gap) })) }
}

// Read actual pixels outside the timed section. A late frame from the
// old stream must not leave a stale picture while waiting for a keyframe.
function pictureIs(visible) {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  return window.rows.every(({ video }) => {
    if (video.readyState < 2) return false
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, 1, 1)
    ctx.drawImage(video, 20, 70, 1, 1, 0, 0, 1, 1)
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
    return r < 40 && b < 40 && (visible ? g > 80 : g < 40)
  })
}

const { outputFiles } = await build({ entryPoints: ['src/realtime/codec.ts'], globalName: 'realtime',
  bundle: true, platform: 'browser', format: 'iife', write: false })
const browser = await chromium.launch({ args: ['--disable-audio-output'] })
try {
  const context = await browser.newContext()
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }))
  const url = 'http://127.0.0.1/'
  const source = await context.newPage()
  await source.goto(url)
  const frames = await source.evaluate(generate)
  assert.equal(frames.length, 48)
  assert.equal(frames[0].type, 'key')
  await source.close()
  for (const mode of ['canvas', 'frames', 'frames', 'canvas', 'frames', 'canvas', 'canvas', 'frames']) {
    const page = await context.newPage()
    await page.goto(url)
    if (mode === 'canvas') await page.evaluate(() => Reflect.deleteProperty(window, 'MediaStreamTrackGenerator'))
    await page.addScriptTag({ content: outputFiles[0].text })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable')
    const threadTime = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'ThreadTime').value
    await page.evaluate(prepare, frames)
    const before = await threadTime()
    const { rows, refused, elapsedMs } = await page.evaluate(play)
    const threadMs = Math.round((await threadTime() - before) * 1000)
    assert(rows.every(row => row.videoOutput === mode && row.shown > 0))
    await page.waitForFunction(pictureIs, true, { timeout: 3000 })
    await page.evaluate(() => window.rows.forEach(row => row.decoder.discontinuity('video')))
    await page.waitForFunction(pictureIs, false, { timeout: 3000 })
    await page.evaluate(() => window.rows.forEach(row => row.decoder.push({ ...window.chunks[0], timestampUs: 0 })))
    await page.waitForFunction(pictureIs, true, { timeout: 3000 })
    await page.evaluate(() => window.rows.forEach(row => row.decoder.close()))
    await page.close()
    console.log(JSON.stringify({ mode, chromium: browser.version(), threadMs, elapsedMs, refused,
      dropped: rows.reduce((sum, row) => sum + row.droppedVideo, 0),
      shown: rows.reduce((sum, row) => sum + row.shown, 0), minimumShown: Math.min(...rows.map(row => row.shown)),
      largestGapMs: Math.max(...rows.map(row => row.gapMs)) }))
  }
} finally { await browser.close() }
