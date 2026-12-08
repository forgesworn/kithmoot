import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Readable } from 'node:stream'
import { expect, test as base, type Page } from '@playwright/test'
import type { ProgrammeCapture } from '../src/programme-capture.js'
import type { ProgrammeAudio } from '../src/programme-audio.js'

interface Feed {
  audio: MediaStreamTrack
  video?: MediaStreamTrack
  capture: ProgrammeCapture
  abort: AbortController
  stop: () => void
}

declare global {
  interface Window {
    programmeFeed?: Feed
    pumpProgramme?: Promise<void>
    writeProgrammeBytes: (values: number[]) => Promise<void>
  }
}

const test = base.extend<{ fixtureUrl: string }>({
  fixtureUrl: async ({}, use) => {
    const scripts = new Map<string, Buffer>(await Promise.all(['programme-capture', 'programme-audio', 'programme-audio-strip', 'voice-effects', 'noise-gate']
      .map(async name => [`/${name}.js`, await readFile(new URL(`../dist/src/${name}.js`, import.meta.url))] as const)))
    const server = createServer((request, response) => {
      const script = scripts.get(request.url ?? '')
      if (request.url === '/') response.writeHead(200, { 'Content-Type': 'text/html' }).end('<button>Start test feed</button>')
      else if (script) response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script)
      else response.writeHead(404).end()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  },
})

test.beforeEach(async ({ page }, testInfo) => {
  if (!testInfo.project.metadata.requireMp4) return
  // Exercise the real MP4 encoder in a browser which would normally choose WebM.
  await page.addInitScript(() => {
    const supported = MediaRecorder.isTypeSupported.bind(MediaRecorder)
    MediaRecorder.isTypeSupported = mime => !mime.includes('/webm') && supported(mime)
  })
})

async function openFeed(page: Page, url: string, options: { withVideo?: boolean; maxBufferedBytes?: number } = {}) {
  await page.goto(url)
  await page.evaluate(async ({ captureUrl, audioUrl, withVideo, maxBufferedBytes }) => {
    const { ProgrammeCapture }: { ProgrammeCapture: typeof import('../src/programme-capture.js').ProgrammeCapture } = await import(captureUrl)
    const { ProgrammeAudio }: { ProgrammeAudio: typeof import('../src/programme-audio.js').ProgrammeAudio } = await import(audioUrl)
    document.querySelector('button')!.addEventListener('click', () => {
      const context = new AudioContext()
      const source = context.createMediaStreamDestination()
      const stereo = context.createChannelMerger(2)
      const tones = [220, 550].map((frequency, index) => {
        const oscillator = context.createOscillator()
        const gain = context.createGain()
        oscillator.frequency.value = frequency
        gain.gain.value = index === 0 ? 0.4 : 0.15
        oscillator.connect(gain).connect(stereo, 0, index)
        oscillator.start()
        return oscillator
      })
      stereo.connect(source)
      const programme: ProgrammeAudio = new ProgrammeAudio()
      programme.setTracks(new Map([[source.stream.getAudioTracks()[0]!, undefined]]))
      void context.resume()
      void programme.resume()
      const audio = programme.stream.getAudioTracks()[0]!
      let video: MediaStreamTrack | undefined
      let draw: ReturnType<typeof setInterval> | undefined
      if (withVideo) {
        const canvas = document.createElement('canvas')
        canvas.width = 320
        canvas.height = 180
        const pixels = canvas.getContext('2d')!
        let dark = false
        const paint = () => {
          dark = !dark
          pixels.fillStyle = dark ? '#303030' : '#d0d0d0'
          pixels.fillRect(0, 0, canvas.width, canvas.height)
        }
        paint()
        document.body.append(canvas)
        draw = setInterval(paint, 80)
        video = canvas.captureStream(25).getVideoTracks()[0]!
      }
      const abort = new AbortController()
      const capture = new ProgrammeCapture({ audio, video, signal: abort.signal, maxBufferedBytes })
      window.programmeFeed = { audio, video, abort, capture, stop: () => {
        abort.abort()
        clearInterval(draw)
        video?.stop()
        programme.close()
        source.stream.getTracks().forEach(track => track.stop())
        tones.forEach(tone => tone.stop())
        void context.close()
      } }
    }, { once: true })
  }, { captureUrl: new URL('programme-capture.js', url).href, audioUrl: new URL('programme-audio.js', url).href, ...options })
  await page.getByRole('button', { name: 'Start test feed' }).click()
  return page.evaluate(() => window.programmeFeed!.capture.mimeType)
}

for (const withVideo of [false, true]) {
  test(`decodes ${withVideo ? 'moving video and' : 'audio-only'} stereo while capture is live`, async ({ page, fixtureUrl }, testInfo) => {
    const mimeType = await openFeed(page, fixtureUrl, { withVideo })
    if (testInfo.project.metadata.requireMp4) expect(mimeType).toContain('/mp4')
    const mp4 = mimeType.includes('/mp4')
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'info', '-probesize', '4096', '-analyzeduration', '200000',
      '-f', mp4 ? 'mov' : 'matroska', '-i', 'pipe:0',
      '-map', '0:a:0', '-c:a', 'pcm_f32le', '-flush_packets', '1', '-f', 'f32le', 'pipe:1',
      ...(withVideo ? ['-map', '0:v:0', '-vf', 'scale=2:2,format=gray', '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-threads:v', '1', '-flush_packets', '1', '-f', 'rawvideo', 'pipe:3'] : []),
    ], { stdio: ['pipe', 'pipe', 'pipe', withVideo ? 'pipe' : 'ignore'] })
    const exit = new Promise<number | null>((resolve, reject) => {
      ffmpeg.once('error', reject)
      ffmpeg.once('close', resolve)
    })
    void exit.catch(() => {})
    const stdin = ffmpeg.stdin!
    stdin.on('error', () => {})
    let diagnostics = ''
    ffmpeg.stderr!.setEncoding('utf8').on('data', chunk => { diagnostics += chunk })
    const audio: Buffer[] = []
    const video: Buffer[] = []
    let audioBytes = 0
    let videoBytes = 0
    ffmpeg.stdout!.on('data', (chunk: Buffer) => { audio.push(chunk); audioBytes += chunk.length })
    const videoOutput = ffmpeg.stdio[3] as Readable | null
    videoOutput?.on('data', (chunk: Buffer) => { video.push(chunk); videoBytes += chunk.length })
    try {
      await page.exposeFunction('writeProgrammeBytes', (values: number[]) => new Promise<void>((resolve, reject) => {
        stdin.write(Buffer.from(values), error => error ? reject(error) : resolve())
      }))
      await page.evaluate(() => {
        const reader = window.programmeFeed!.capture.stream.getReader()
        window.pumpProgramme = (async () => {
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) return
            await window.writeProgrammeBytes(Array.from(chunk.value))
          }
        })()
        void window.pumpProgramme.catch(() => {})
      })
      await expect.poll(() => {
        if (ffmpeg.exitCode !== null) throw new Error(diagnostics)
        return audioBytes >= 48_000 && (!withVideo || videoBytes >= 24)
      }, { timeout: 22_000 }).toBe(true)
      await page.evaluate(async () => {
        const { capture, audio, video } = window.programmeFeed!
        capture.stop()
        await window.pumpProgramme
        if (audio.readyState !== 'live' || (video && video.readyState !== 'live')) throw new Error('Capture stopped a caller-owned track.')
      })
      stdin.end()
      expect(await exit, diagnostics).toBe(0)
      const inputStreams = diagnostics.split('Stream mapping:')[0]!
      expect(inputStreams).toMatch(mp4 ? /Audio: aac.*stereo/ : /Audio: opus.*stereo/)
      const samples = Buffer.concat(audio)
      const count = samples.length / 8
      let left = 0
      let right = 0
      for (let offset = 0; offset < samples.length; offset += 8) {
        left += samples.readFloatLE(offset) ** 2
        right += samples.readFloatLE(offset + 4) ** 2
      }
      expect(Math.sqrt(left / count)).toBeGreaterThan(0.1)
      expect(Math.sqrt(right / count)).toBeGreaterThan(0.04)
      expect(left / right).toBeGreaterThan(3)
      if (withVideo) {
        expect(inputStreams).toMatch(mp4 ? /Video: h264/ : /Video: vp8/)
        const frames = Buffer.concat(video)
        expect(frames.some(pixel => pixel < 85)).toBe(true)
        expect(frames.some(pixel => pixel > 170)).toBe(true)
      }
    } finally {
      ffmpeg.kill()
      await exit.catch(() => {})
      await page.evaluate(() => window.programmeFeed?.stop())
    }
  })
}

test('revocation errors a pending read and keeps the source track live', async ({ page, fixtureUrl }) => {
  await openFeed(page, fixtureUrl)
  const result = await page.evaluate(async () => {
    const feed = window.programmeFeed!
    try {
      const reader = feed.capture.stream.getReader()
      const revoked = new Error('Permission revoked')
      const pending = reader.read()
      feed.abort.abort(revoked)
      return { revoked: await pending.then(() => false, reason => reason === revoked), source: feed.audio.readyState }
    } finally { feed.stop() }
  })
  expect(result).toEqual({ revoked: true, source: 'live' })
})

test('capture fails when a chunk exceeds the unread media budget', async ({ page, fixtureUrl }) => {
  await openFeed(page, fixtureUrl, { maxBufferedBytes: 1 })
  const result = await page.evaluate(async () => {
    const feed = window.programmeFeed!
    try {
      const reader = feed.capture.stream.getReader()
      const error = await reader.read().then(() => null, (reason: Error) => reason.message)
      return { error, source: feed.audio.readyState }
    } finally { feed.stop() }
  })
  expect(result).toEqual({ error: 'The programme consumer fell behind. Capture stopped.', source: 'live' })
})
