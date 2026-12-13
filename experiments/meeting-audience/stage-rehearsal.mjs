// Disposable loopback audience for the ordinary moderated meeting test.
import assert from 'node:assert/strict'
import { prepareProgrammeLoad } from './programme-load.mjs'
import { withSapflow } from './sapflow-rehearsal.mjs'

export function rehearseStage(browser, credentials, run) {
  return withSapflow(credentials, async ({ meeting, publisher, url, config, port, event }) => {
    const pages = []
    let load, lastFragment
    try {
      for (let i = 0; i < 10; i++) {
        const page = await browser.newPage({ viewport: { width: i ? 960 : 320, height: 740 } })
        pages.push(page)
        page.on('response', response => {
          if (response.ok() && response.url().endsWith('.mp4')) lastFragment = response.url()
        })
      }
      await Promise.all(pages.map(async (page, i) => {
        await page.goto(i ? url : url + '&chat=' + config.writerPasses[0].pass)
        await page.getByText('Connected', { exact: true }).waitFor()
        await page.evaluate(installMeter)
      }))
      const [phone, paused] = pages
      const audience = {
        end: meeting.endProgramme,
        async watch() {
          await Promise.all(pages.map(page => page.getByRole('button', { name: 'Watch with sound' }).click()))
        },
        async observe({ colour, screenTone }) {
          const samples = await Promise.all(pages.map(async page => {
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
        async load(change) {
          if (!process.env.KITHMOOT_AUDIENCE_HTTP_READERS) return change()
          load = await prepareProgrammeLoad(meeting.origin, { port, event }, Number(process.env.KITHMOOT_AUDIENCE_HTTP_READERS), 7)
          try { await Promise.all([load.run(), change()]) } finally { load.close() }
        },
        async pause() {
          assert.equal(meeting.readers(), pages.length)
          assert(await paused.evaluate(() => {
            const video = document.querySelector('video')
            video.pause()
            return video.paused && video.buffered.length > 0
          }))
        },
        async checkEnd() {
          await Promise.all(pages.map(page => page.waitForFunction(() => {
            const video = document.querySelector('video')
            return document.getElementById('watch').disabled && video.paused && !video.hasAttribute('src') &&
              video.hidden && !video.srcObject && !video.buffered.length && video.readyState === video.HAVE_NOTHING &&
              video.networkState === video.NETWORK_EMPTY && document.querySelector('#welcome h2').textContent === 'Programme ended'
          }, null, { timeout: 6000 })))
          const clearedAt = performance.now()
          assert(lastFragment?.startsWith(meeting.origin + '/programme/'))
          for (const path of [lastFragment, meeting.origin + '/programme/stream.m3u8']) {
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
      load?.close()
      await Promise.allSettled(pages.map(page => page.close()))
    }
  })
}

function installMeter() {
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
  audio.createMediaElementSource(video).connect(analyser).connect(sink).connect(audio.destination)
  document.getElementById('watch').addEventListener('click', () => audio.resume(), { once: true })
  const bins = new Float32Array(analyser.frequencyBinCount)
  function level(hz) {
    const bin = Math.round(hz * analyser.fftSize / audio.sampleRate)
    return Math.max(...bins.subarray(bin - 1, bin + 2))
  }
  window.readStage = (colour, tone) => {
    if (video.paused || !video.currentTime || video.readyState < video.HAVE_CURRENT_DATA) return false
    ctx.drawImage(video, 0, 0, 12, 8)
    const pixels = ctx.getImageData(0, 0, 12, 8).data
    let red = 0, green = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 110 && pixels[i + 1] < 90 && pixels[i + 2] < 90) red++
      if (pixels[i + 1] > 110 && pixels[i] < 90 && pixels[i + 2] < 90) green++
    }
    if (!(colour === 'red' ? red > 40 && !green : green > 40 && !red)) return false
    analyser.getFloatFrequencyData(bins)
    const weakest = Math.min(level(440), level(660), level(tone))
    const other = level(tone === 970 ? 1370 : 970)
    if (weakest < -46 || other > weakest - 18) return false
    return { time: video.currentTime, weakest, other }
  }
}
