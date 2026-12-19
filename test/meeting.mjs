// Run after scripts/build-meeting.mjs. Only synthetic credentials and media.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { chromium, expect } from '@playwright/test'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { meetingServer } from '../server/meeting.mjs'
import { bytesToHex } from '../app/meeting/protocol.mjs'

const size = Number(process.env.DEVICES || 3), speakers = Number(process.env.SPEAKERS || 2)
const seconds = Number(process.env.MEASURE_SECONDS || 4)
const paired = process.env.PAIR === '1'
assert(size >= 2 && size <= 12 && speakers <= Math.min(size, 5))
const file = sk => ({ name: 'test.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ meetingKey: bytesToHex(sk) })) })
const owner = generateSecretKey(), guest = paired ? generateSecretKey() : undefined
const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = probe.address().port
await new Promise(resolve => probe.close(resolve))
const origin = 'http://127.0.0.1:' + port
const url = origin + '/#' + getPublicKey(owner) + (guest ? '.' + getPublicKey(guest) : '')
const app = meetingServer({ origin, owner: getPublicKey(owner), paired: guest && getPublicKey(guest) })
app.server.listen(port, '127.0.0.1')
const pages = [], errors = [], outside = [], wire = []
let browser
const button = (p, name) => p.getByRole('button', { name, exact: true })
async function open(sk, index) {
  const page = await browser.newPage({ viewport: { width: 960, height: 800 } })
  pages.push(page)
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text().slice(0, 130)) })
  page.on('request', request => {
    if (!request.url().startsWith(origin + '/') && !request.url().startsWith('blob:' + origin)) outside.push(request.resourceType())
  })
  page.on('websocket', socket => {
    if (socket.url() !== origin.replace('http:', 'ws:') + '/call') outside.push('socket')
    socket.on('framesent', ({ payload }) => {
      if (typeof payload === 'string' && (payload.includes('never-on-the-wire') || payload.includes('Synthetic person') ||
        payload.includes(bytesToHex(owner)))) wire.push('cleartext')
    })
  })
  await page.goto(url)
  await expect(page.locator('#status')).toHaveText(index ? 'Request to join' : 'Meeting closed')
  await page.locator('#name').fill('Synthetic person ' + index)
  if (sk) await page.locator('#file').setInputFiles(file(sk))
  await page.locator('#join').click()
  await expect(page.locator('#status')).toHaveText(index ? 'Waiting for admission' : 'On stage')
  await expect(page.locator('#error')).toHaveText('')
  return page
}
async function chat(page, text) {
  await page.locator('#message').fill(text)
  await button(page, 'Send').click()
}
async function measure(page) {
  return page.evaluate(async ({ speakers, seconds }) => {
    const videos = [...document.querySelectorAll('video')].filter(v => !v.closest('figure').innerText.startsWith('You'))
    const sounds = [...document.querySelectorAll('audio')]
    const ctx = new AudioContext()
    await ctx.resume()
    const meters = sounds.map(audio => {
      const analyser = ctx.createAnalyser()
      const input = ctx.createMediaStreamSource(audio.srcObject)
      input.connect(analyser)
      return { analyser, input, data: new Float32Array(2048), active: 0 }
    })
    const frames = videos.map(() => 0)
    videos.forEach((video, index) => {
      function count() { frames[index]++; if (ctx.state !== 'closed') video.requestVideoFrameCallback(count) }
      video.requestVideoFrameCallback(count)
    })
    const start = performance.now()
    let samples = 0
    const previous = meters.map(() => performance.now())
    let longestSilence = 0
    while (performance.now() - start < seconds * 1000) {
      await new Promise(resolve => setTimeout(resolve, 50))
      for (const [i, meter] of meters.entries()) {
        meter.analyser.getFloatTimeDomainData(meter.data)
        if (meter.data.some(v => Math.abs(v) > 0.0001)) {
          previous[i] = performance.now()
          meter.active++
        }
        longestSilence = Math.max(longestSilence, performance.now() - previous[i])
      }
      samples++
    }
    await ctx.close()
    return { longestSilence: Math.round(longestSilence), frames, audio: meters.map(m => m.active), samples, speakers }
  }, { speakers, seconds })
}
try {
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] })
  const host = await open(owner, 0)
  for (let i = 1; i < size; i++) {
    const page = await open(guest, i)
    await expect(page.locator('#inside')).toBeHidden()
    await button(host, 'Let in').click()
    await expect(page.locator('#status')).toHaveText(paired ? 'On stage' : 'Listening')
    await expect(host.locator('#people')).toContainText('Synthetic person ' + i)
    if (!paired && i < speakers) {
      await button(page, 'Raise hand').click()
      await expect(host.locator('#people')).toContainText('Hand raised')
      await host.locator('#people>div').filter({ hasText: 'Synthetic person ' + i }).getByText('Make speaker').click()
      await expect(page.locator('#status')).toHaveText('On stage')
    }
    if (i === 1) {
      await chat(host, 'never-on-the-wire · early')
      await expect(page.locator('#messages')).toContainText('early')
    } else await expect(page.locator('#messages')).toBeEmpty()
  }
  const last = pages.at(-1)
  await chat(last, 'never-on-the-wire · present')
  await expect(host.locator('#messages')).toContainText('present')
  for (const page of pages.slice(0, speakers)) {
    await button(page, 'Unmute').click()
    await button(page, 'Start camera').click()
  }
  await button(host, 'Share screen').click()
  const expected = paired ? 1 : speakers
  for (const page of pages) {
    const n = speakers - Number(pages.indexOf(page) < speakers)
    await expect(page.locator('audio')).toHaveCount(n, { timeout: 15000 })
    await expect(page.locator('video')).toHaveCount(speakers + 1, { timeout: 15000 })
  }
  const trials = await Promise.all((paired ? [last] : pages.slice(speakers)).map(measure))
  assert(trials.length)
  const frames = trials.flatMap(t => t.frames), audio = trials.flatMap(t => t.audio)
  console.log(JSON.stringify({ size, speakers, seconds, players: trials.length, videoTracks: frames.length,
    audioTracks: audio.length, minFrames: Math.min(...frames), minToneWindows: Math.min(...audio),
    longestSilentSampleSpanMs: Math.max(...trials.map(t => t.longestSilence)),
    maxWindows: Math.max(...trials.map(t => t.samples)) }))
  assert.equal(audio.length, expected * trials.length)
  assert.equal(frames.length, (expected + 1) * trials.length)
  assert(frames.every(n => n > seconds * 3), 'Video must advance')
  assert(audio.every(n => n > seconds * 6), 'Every synthetic microphone must be audible')
  await button(host, 'Mute').click()
  await expect(last.locator('audio')).toHaveCount(expected - 1)
  await button(host, 'Unmute').click()
  await expect(last.locator('audio')).toHaveCount(expected)
  if (!paired) {
    await button(host, 'Move to audience').first().click()
    await expect(pages[1].locator('#status')).toHaveText('Listening')
    await expect(pages[1].locator('#camera')).toBeHidden()
    await expect(last.locator('audio')).toHaveCount(speakers - 1)
    await button(host, 'Remove').first().click()
    await expect(pages[1].locator('#inside')).toBeHidden()
    await expect(pages[1].locator('#messages')).toBeEmpty()
    await chat(host, 'after-removal')
    await expect(last.locator('#messages')).toContainText('after-removal')
  }
  host.once('dialog', dialog => dialog.accept())
  await button(host, 'End for everyone').click()
  await expect(host.locator('#status')).toHaveText('Meeting ended')
  for (const page of pages) {
    await expect(page.locator('#inside')).toBeHidden()
    await expect(page.locator('#messages')).toBeEmpty()
    await expect(page.locator('#media')).toBeEmpty()
  }
  const next = await open(owner, 0)
  await expect(next.locator('#messages')).toBeEmpty()
  await expect(next.locator('#people>div')).toHaveCount(1)
  assert.deepEqual(errors, [])
  assert.deepEqual(outside, [])
  assert.deepEqual(wire, [])
  console.log('PASS · admission, chat, media, controls, closure, new meeting and origin checks')
} catch (error) {
  console.error(errors.slice(0, 4), await Promise.all(pages.map(p => p.evaluate(() =>
    ['status', 'error'].map(id => document.getElementById(id)?.textContent)).catch(() => []))))
  throw error
} finally {
  await browser?.close()
  app.close()
}
