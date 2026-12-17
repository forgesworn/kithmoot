import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { connect as connectSocket, createServer as createSocketServer, type AddressInfo, type Socket } from 'node:net'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import { createServer as createTlsServer } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { disposableCertificate } from './programme-certificate.js'
import { expect, test as base, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { BROADCAST_CHANNEL, broadcastPreparation, type BroadcastEnvelope, type BroadcastMessage } from '../src/broadcast-consent.js'
import { BROADCAST_LEASE_SECONDS, BROADCAST_LIVE_CHANNEL, type BroadcastLiveInput, type BroadcastLiveMessage, type BroadcastLiveNotice, type BroadcastPermission } from '../src/broadcast-live.js'
import { decodeChatEvent, encodeChatEvent } from '../src/chat.js'
import { createDeviceCredential } from '../src/credential.js'
import { localIdentity } from '../src/identity.js'
import { sapflowPublisher } from '../src/programme-rtmps.js'
import type { ProgrammeSamples } from '../src/programme-samples.js'
import type { ProgrammeCapture } from '../src/programme-capture.js'
import type { ProgrammeAudio } from '../src/programme-audio.js'
import { createProgrammeIngress, type ProgrammeIngressOptions } from '../src/programme-ingress.js'
import { encodeProgramme, publishProgramme } from '../src/programme-publisher.js'
import { deriveRoom } from '../src/room.js'

interface Feed {
  audio: MediaStreamTrack
  video?: MediaStreamTrack
  capture: ProgrammeCapture | ProgrammeSamples
  abort: AbortController
  stop: () => void
}

declare global {
  interface Window {
    programmeFeed?: Feed
    pumpProgramme?: Promise<void>
    fixturePermission?: BroadcastPermission
    updateFixturePermission?: (messages: BroadcastEnvelope[], nowMs: number, refresh: boolean) => void
    writeProgrammeBytes: (values: number[]) => Promise<void>
  }
}

const test = base.extend<{ fixtureUrl: string }>({
  fixtureUrl: async ({}, use) => {
    const scripts = new Map<string, Buffer>(await Promise.all([
      'programme-capture', 'programme-samples', 'programme-audio', 'programme-audio-strip', 'voice-effects', 'noise-gate', 'programme-output', 'programme-wire',
    ]
      .map(async name => [`/${name}.js`, await readFile(new URL(`../dist/src/${name}.js`, import.meta.url))] as const)))
    const consent = await build({ entryPoints: [fileURLToPath(new URL('../dist/src/broadcast-live.js', import.meta.url))],
      bundle: true, format: 'esm', write: false,
    })
    scripts.set('/broadcast-live.js', Buffer.from(consent.outputFiles[0]!.contents))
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

async function openFeed(page: Page, url: string, options: { withVideo?: boolean; maxBufferedBytes?: number; audioMarkers?: boolean; sapflow?: boolean; low?: boolean; keyframeSeconds?: 1 | 2 } = {}) {
  await page.goto(url)
  await page.evaluate(async ({ captureUrl, audioUrl, sapflow, low, keyframeSeconds, withVideo, maxBufferedBytes, audioMarkers }) => {
    const samplesUrl = new URL('programme-samples.js', captureUrl).href
    const { ProgrammeSamples }: typeof import('../src/programme-samples.js') = await import(samplesUrl)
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
        if (audioMarkers) {
          for (let second = 1; second <= 100; second++) {
            oscillator.frequency.setValueAtTime(second % 2 ? frequency * 1.5 : frequency, context.currentTime + second)
          }
        }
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
        // The direct path preserves source cadence. Provide 25 fps
        // instead of depending on the transcoder to duplicate frames.
        draw = setInterval(paint, sapflow ? 40 : 80)
        video = canvas.captureStream(25).getVideoTracks()[0]!
      }
      const abort = new AbortController()
      const capture = sapflow
        ? new ProgrammeSamples({ audio, video: video!, signal: abort.signal, low: !!low, keyframeSeconds })
        : new ProgrammeCapture({ audio, video, signal: abort.signal, maxBufferedBytes })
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

async function pumpTo(page: Page, sink: Writable): Promise<void> {
  await page.exposeFunction('writeProgrammeBytes', (values: number[]) => new Promise<void>((resolve, reject) => {
    sink.write(Buffer.from(values), error => error ? reject(error) : resolve())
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
}

async function endFeed(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { capture, audio, video } = window.programmeFeed!
    capture.stop()
    await window.pumpProgramme
    if (audio.readyState !== 'live' || (video && video.readyState !== 'live')) throw new Error('Capture stopped a caller-owned track.')
  })
}

function expectStereoAudio(audio: Buffer[]): void {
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
      await pumpTo(page, stdin)
      await expect.poll(() => {
        if (ffmpeg.exitCode !== null) throw new Error(diagnostics)
        return audioBytes >= 48_000 && (!withVideo || videoBytes >= 24)
      }, { timeout: 22_000 }).toBe(true)
      await endFeed(page)
      stdin.end()
      expect(await exit, diagnostics).toBe(0)
      const inputStreams = diagnostics.split('Stream mapping:')[0]!
      expect(inputStreams).toMatch(mp4 ? /Audio: aac.*stereo/ : /Audio: opus.*stereo/)
      expectStereoAudio(audio)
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

test('revoking Sapflow stops pending output and leaves both caller tracks live', async ({ page, fixtureUrl }, info) => {
  test.skip(info.project.name !== 'chromium' || process.env.KITHMOOT_TEST_SAPFLOW_RTMPS !== '1', 'Needs browser AAC/AVC.')
  await openFeed(page, fixtureUrl, { withVideo: true, sapflow: true, low: true })
  const result = await page.evaluate(async () => {
    const feed = window.programmeFeed!
    try {
      const reader = feed.capture.stream.getReader()
      const kinds = new Set<number>()
      while (![1, 3, 6].every(k => kinds.has(k))) kinds.add((await reader.read()).value![0]!)
      const revoked = new Error('Permission revoked')
      feed.abort.abort(revoked)
      return { revoked: await reader.read().then(() => false, reason => reason === revoked),
        tracks: [feed.audio.readyState, feed.video!.readyState] }
    } finally { feed.stop() }
  })
  expect(result).toEqual({ revoked: true, tracks: ['live', 'live'] })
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

function closeServer(server: ReturnType<typeof createSocketServer>): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()))
}

async function openIngress(fixtureUrl: string, publish: ProgrammeIngressOptions['publish'], mode?: ProgrammeIngressOptions['mode']) {
  const destination = 'UC' + 'w'.repeat(22)
  const ingress = createProgrammeIngress({ origin: new URL(fixtureUrl).origin, destination, publish, mode })
  const server = createServer((_, response) => response.writeHead(404).end())
  server.on('upgrade', ingress.upgrade)
  await once(server.listen(0, '127.0.0.1'), 'listening')
  return {
    ...ingress, destination, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/programme`,
    async close() { await ingress.close(); await closeServer(server) },
  }
}

async function connectFeed(page: Page, fixtureUrl: string, ingress: Awaited<ReturnType<typeof openIngress>>) {
  await page.evaluate(async ({ moduleUrl, url, destination, ticket }) => {
    const { sendProgramme }: typeof import('../src/programme-output.js') = await import(moduleUrl)
    const { capture, abort } = window.programmeFeed!
    window.pumpProgramme = sendProgramme({ url, destination, ticket, stream: capture.stream, mimeType: capture.mimeType, signal: abort.signal,
      checkPermission: () => window.fixturePermission?.assert(),
    })
    void window.pumpProgramme.catch(() => {})
  }, { moduleUrl: new URL('programme-output.js', fixtureUrl).href, url: ingress.url, destination: ingress.destination, ticket: ingress.issueTicket() })
}

test('tickets are bound to the origin and destination, single-use, and preserve ordered bytes', async ({ page, fixtureUrl }) => {
  const received: Buffer[] = []
  let publishers = 0
  const ingest = async (input: Readable) => {
    publishers++
    for await (const bytes of input) received.push(bytes)
  }
  const ingress = await openIngress(fixtureUrl, ingest)
  const otherOrigin = await openIngress(fixtureUrl.replace('127.0.0.1', 'localhost'), ingest)
  try {
    await page.goto(fixtureUrl)
    const attempts = await page.evaluate(async ({ moduleUrl, url, destination, ticket, wrongOriginUrl, wrongOriginTicket }) => {
      const { sendProgramme }: typeof import('../src/programme-output.js') = await import(moduleUrl)
      async function attempt(receiver: string, target: string, token: string) {
        let pulls = 0
        const stages: string[] = []
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++
            if (pulls === 1) controller.enqueue(new Uint8Array(700_000).map((_, index) => index % 251))
            else controller.close()
          },
        }, { highWaterMark: 0 })
        const failure = await sendProgramme({ url: receiver, destination: target, ticket: token, stream,
          mimeType: 'audio/webm', signal: AbortSignal.timeout(6000),
          onReady: () => stages.push('ready'), onSending: () => stages.push('sending'),
        }).then(() => null, (error: Error) => error.message)
        return { failure, pulls, stages }
      }
      return [await attempt(wrongOriginUrl, destination, wrongOriginTicket), await attempt(url, 'wrong', ticket),
        await attempt(url, destination, ticket), await attempt(url, destination, ticket)]
    }, { moduleUrl: new URL('programme-output.js', fixtureUrl).href, url: ingress.url, destination: ingress.destination,
      ticket: ingress.issueTicket(), wrongOriginUrl: otherOrigin.url, wrongOriginTicket: otherOrigin.issueTicket(),
    })
    const declined = 'The programme receiver declined the feed. Check its destination and ticket.'
    expect(attempts).toEqual([
      { failure: 'The programme receiver disconnected.', pulls: 0, stages: [] },
      { failure: declined, pulls: 0, stages: [] },
      { failure: null, pulls: 2, stages: ['ready', 'sending'] },
      { failure: declined, pulls: 0, stages: [] },
    ])
    expect(publishers).toBe(1)
    expect(Buffer.concat(received)).toEqual(Buffer.alloc(700_000).map((_, index) => index % 251))
  } finally {
    await Promise.all([ingress.close(), otherOrigin.close()])
  }
})

test('a stalled publisher cannot pull an unbounded browser backlog', async ({ page, fixtureUrl }) => {
  let opened = false
  let disconnected = false
  const ingress = await openIngress(fixtureUrl, async (input, _mimeType, signal) => {
    opened = true
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    disconnected = signal.aborted && input.destroyed
  })
  try {
    await page.goto(fixtureUrl)
    const result = await page.evaluate(async ({ moduleUrl, wireUrl, destination, ticket }) => {
      const { sendProgramme }: typeof import('../src/programme-output.js') = await import(moduleUrl)
      const abort = new AbortController()
      const stopped = new Error('Stop publishing')
      let pulls = 0
      let cancelled = false
      let sending = false
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++
          controller.enqueue(new Uint8Array(256 * 1024))
        },
        cancel() { cancelled = true },
      }, { highWaterMark: 0 })
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const permission = AbortSignal.any([abort.signal, AbortSignal.timeout(6000)])
        const aborted = await sendProgramme({ url: wireUrl, destination, ticket, stream, mimeType: 'audio/webm', signal: permission,
          onReady: () => { timer = setTimeout(() => abort.abort(stopped), 500) },
          onSending: () => { sending = true },
        }).then(() => false, error => error === stopped)
        return { aborted, pulls, cancelled, sending }
      } finally { clearTimeout(timer) }
    }, { moduleUrl: new URL('programme-output.js', fixtureUrl).href, wireUrl: ingress.url, destination: ingress.destination,
      ticket: ingress.issueTicket(),
    })
    expect(result).toMatchObject({ aborted: true, cancelled: true, sending: false })
    expect(result.pulls).toBeGreaterThan(0)
    expect(result.pulls).toBeLessThanOrEqual(2)
    expect(opened).toBe(true)
    await expect.poll(() => disconnected).toBe(true)
  } finally {
    await ingress.close()
  }
})

test('a publisher error after ticket acceptance keeps operator details private', async ({ page, fixtureUrl }) => {
  const ingress = await openIngress(fixtureUrl, async () => { throw new Error('Synthetic private publisher detail') })
  try {
    await page.goto(fixtureUrl)
    const result = await page.evaluate(async ({ moduleUrl, url, destination, ticket }) => {
      const { sendProgramme }: typeof import('../src/programme-output.js') = await import(moduleUrl)
      const stages: string[] = []
      const failure = await sendProgramme({ url, destination, ticket, stream: new ReadableStream(),
        mimeType: 'audio/webm', signal: AbortSignal.timeout(6000),
        onReady: () => stages.push('ready'), onSending: () => stages.push('sending'),
      }).then(() => null, (error: Error) => error.message)
      return { failure, stages }
    }, { moduleUrl: new URL('programme-output.js', fixtureUrl).href, url: ingress.url,
      destination: ingress.destination, ticket: ingress.issueTicket(),
    })
    expect(result).toEqual({ failure: 'The programme receiver could not continue the feed.', stages: ['ready'] })
  } finally {
    await ingress.close()
  }
})

for (const sapflow of [false, true]) test('publishes live H.264 and stereo AAC to an RTMPS receiver' + (sapflow ? ' with Sapflow' : ''), async ({ page, fixtureUrl }, info) => {
  test.skip(sapflow && (info.project.name !== 'chromium' || process.env.KITHMOOT_TEST_SAPFLOW_RTMPS !== '1'), 'Requires the built Sapflow client and browser AAC/AVC.')
  test.skip(process.platform === 'win32', 'The RTMPS publisher runs on a POSIX host.')
  const credentials = await disposableCertificate()
  const heldPort = createSocketServer().listen(0, '127.0.0.1')
  await once(heldPort, 'listening')
  const receiverPort = (heldPort.address() as AddressInfo).port
  await closeServer(heldPort)
  const localUrl = `rtmp://127.0.0.1:${receiverPort}/live/programme`
  const receiver = spawn('ffmpeg', [
    // WebCodecs sends the first audio and video configurations independently.
    // Let this independent decoder probe both before selecting its outputs.
    '-hide_banner', '-nostdin', '-loglevel', 'info', '-probesize', sapflow ? '65536' : '4096',
    '-analyzeduration', sapflow ? '1000000' : '200000',
    '-listen', '1', '-f', 'flv', '-i', localUrl,
    '-map', '0:v:0', '-vf', 'scale=2:2,format=gray', '-fps_mode', 'passthrough',
    '-c:v', 'rawvideo', '-threads:v', '1', '-flush_packets', '1', '-f', 'rawvideo', 'pipe:1',
    '-map', '0:a:0', '-c:a', 'pcm_f32le', '-flush_packets', '1', '-f', 'f32le', 'pipe:3',
  ], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })
  let diagnostics = ''
  receiver.stderr!.setEncoding('utf8').on('data', chunk => { diagnostics += chunk })
  const frames: Buffer[] = []
  const audio: Buffer[] = []
  let audioBytes = 0
  receiver.stdout!.on('data', (chunk: Buffer) => frames.push(chunk))
  const decodedAudio = receiver.stdio[3] as Readable
  decodedAudio.on('data', (chunk: Buffer) => { audio.push(chunk); audioBytes += chunk.length })
  const receiverClosed = once(receiver, 'close')
  void receiverClosed.catch(() => {})
  const sockets = new Set<Socket>()
  let handshake = Buffer.alloc(0)
  const streamKey = 'disposable-fixture-key'
  const peer = createTlsServer(credentials, encrypted => {
    sockets.add(encrypted)
    const raw = connectSocket(receiverPort, '127.0.0.1')
    sockets.add(raw)
    raw.on('error', () => encrypted.destroy())
    encrypted.on('error', () => raw.destroy())
    encrypted.on('data', (chunk: Buffer) => {
      if (handshake.length < 8192) handshake = Buffer.concat([handshake, chunk.subarray(0, 8192 - handshake.length)])
    })
    encrypted.pipe(raw).pipe(encrypted)
  }).listen(0, '127.0.0.1')
  let ingress: Awaited<ReturnType<typeof openIngress>> | undefined
  try {
    await once(peer, 'listening')
    let publishFailure: unknown
    const options = { destination: `rtmps://localhost:${(peer.address() as AddressInfo).port}/live`, streamKey, ca: credentials.cert }
    const deliver: ProgrammeIngressOptions['publish'] = sapflow
      ? sapflowPublisher(createRequire(import.meta.url)('../dist/sapflow-rtmp/kithmoot_rtmp.js').Output, options)
      : (input, mimeType, signal) => publishProgramme(input, { ...options, mimeType, signal })
    ingress = await openIngress(fixtureUrl, (input, mimeType, signal) =>
      deliver(input, mimeType, signal).catch(error => { publishFailure = error; throw error }), sapflow ? 'single' : 'container')
    await openFeed(page, fixtureUrl, { withVideo: true, sapflow })
    await connectFeed(page, fixtureUrl, ingress)
    await expect.poll(() => {
      if (publishFailure) throw publishFailure
      if (receiver.exitCode !== null) throw new Error(diagnostics)
      const received = Buffer.concat(frames)
      return audioBytes >= 48_000 && received.some(pixel => pixel < 85) && received.some(pixel => pixel > 170)
    }, { timeout: 22_000 }).toBe(true)
    expectStereoAudio(audio)
    const streams = diagnostics.split('Stream mapping:')[0]!
    expect(streams).toMatch(sapflow ? /Video: h264.*1280x720/ : /Video: h264.*1280x720.*30 fps/)
    expect(streams).toMatch(sapflow ? /Audio: aac.*(44100|48000) Hz, stereo/ : /Audio: aac.*44100 Hz, stereo/)
    expect(handshake.includes(streamKey)).toBe(true)
    expect(handshake.includes('rtmps://localhost:')).toBe(true)
    await endFeed(page)
  } finally {
    await ingress?.close()
    for (const socket of sockets) socket.destroy()
    await closeServer(peer)
    receiver.kill('SIGKILL')
    await receiverClosed.catch(() => {})
    await page.evaluate(() => window.programmeFeed?.stop())
  }
})

test('rejects untrusted and wrong-host RTMPS before sending any application bytes', async () => {
  test.skip(process.platform === 'win32', 'The RTMPS publisher runs on a POSIX host.')
  const credentials = await disposableCertificate()
  let wireBytes = 0
  const peer = createTlsServer(credentials, encrypted => {
    encrypted.on('data', chunk => { wireBytes += chunk.length })
  }).listen(0, '127.0.0.1')
  try {
    await once(peer, 'listening')
    const port = (peer.address() as AddressInfo).port
    const options = { mimeType: 'audio/webm', streamKey: 'disposable-fixture-key', signal: AbortSignal.timeout(6000) }
    await expect(publishProgramme(new PassThrough(), { ...options, destination: `rtmps://localhost:${port}/live` }))
      .rejects.toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
    await expect(publishProgramme(new PassThrough(), { ...options, ca: credentials.cert, destination: `rtmps://127.0.0.1:${port}/live` }))
      .rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    expect(wireBytes).toBe(0)
  } finally {
    await closeServer(peer)
  }
})

test('a second receiver disconnect during startup releases both outputs and the input', async () => {
  test.skip(process.platform === 'win32', 'The RTMPS publisher runs on a POSIX host.')
  const credentials = await disposableCertificate()
  const sockets: Socket[] = []
  const peer = createTlsServer(credentials, socket => {
    sockets.push(socket)
    socket.on('error', () => {})
    socket.resume()
    if (sockets.length === 2) socket.destroy()
  }).listen(0, '127.0.0.1')
  try {
    await once(peer, 'listening')
    const port = (peer.address() as AddressInfo).port
    const signal = AbortSignal.timeout(6000)
    const input = new PassThrough()
    await expect(publishProgramme(input, {
      mimeType: 'video/webm', streamKey: 'fixture-full', lowStreamKey: 'fixture-small',
      destination: `rtmps://localhost:${port}/live`, signal, ca: credentials.cert,
    })).rejects.toThrow()
    expect(signal.aborted).toBe(false)
    expect(input.destroyed).toBe(true)
    expect(sockets).toHaveLength(2)
    await expect.poll(() => sockets.every(socket => socket.destroyed)).toBe(true)
  } finally {
    for (const socket of sockets) socket.destroy()
    await closeServer(peer)
  }
})

for (const reason of ['signed withdrawal', 'lease expiry', 'dual withdrawal'] as const) {
  const dual = reason === 'dual withdrawal'
  test(`${reason} closes ${dual ? 'both RTMPS connections' : 'an authorised RTMPS connection'}`, async ({ page, fixtureUrl }) => {
    test.skip(process.platform === 'win32', 'The RTMPS publisher runs on a POSIX host.')
    const credentials = await disposableCertificate()
    const sockets = new Set<Socket>()
    const peer = createTlsServer(credentials, socket => {
      sockets.add(socket)
      socket.on('error', () => {})
    }).listen(0, '127.0.0.1')
    let ingress: Awaited<ReturnType<typeof openIngress>> | undefined
    try {
      await once(peer, 'listening')
      let released = false
      ingress = await openIngress(fixtureUrl, async (input, mimeType, signal) => {
        try {
          await publishProgramme(input, { mimeType, signal, streamKey: 'disposable-fixture-key',
            ...(dual && { lowStreamKey: 'disposable-low-key' }),
            destination: `rtmps://localhost:${(peer.address() as AddressInfo).port}/live`, ca: credentials.cert,
          })
        } finally { released = signal.aborted && input.destroyed }
      })
      const { roomId, roomKey } = deriveRoom(generateSecretKey())
      const scope = { call: 'a'.repeat(32), epoch: 1 }
      const nowMs = Date.now()
      const now = Math.floor(nowMs / 1000)
      const roleRevision = 1
      const meetingVersion = 1
      async function attendee(join: string) {
        const identity = localIdentity(generateSecretKey())
        const deviceSk = generateSecretKey()
        const device = getPublicKey(deviceSk)
        const credential = await createDeviceCredential({ identity, devicePubkey: device, roomId, expiresAt: now + 3600 })
        const endpoint = { participant: credential.pubkey, device, join }
        return { endpoint, send(id: string, payload: BroadcastMessage | BroadcastLiveMessage, channel = BROADCAST_CHANNEL) {
          const event = encodeChatEvent({ ...endpoint, id, credential, sentAt: now, sentAtMs: nowMs, text: JSON.stringify(payload) },
            { roomId, roomKey, deviceSk, channel })
          const message = decodeChatEvent(event, { roomId, roomKey, now, channel })
          if (!message) throw new Error('The signed broadcast message was rejected.')
          return message
        } }
      }
      const host = await attendee('1'.repeat(32))
      const guest = await attendee('2'.repeat(32))
      const offer = host.send('3'.repeat(32), { ...scope, op: 'offer', join: host.endpoint.join,
        youtubeChannel: ingress.destination, roleRevision, meetingVersion,
      })
      const answer = { ...scope, join: guest.endpoint.join, offer: offer.id }
      const allow = guest.send('4'.repeat(32), { ...answer, op: 'allow' })
      const preparation = {
        scope, now, roleRevision, meetingVersion, endpoints: [host.endpoint, guest.endpoint],
        role: (participant: string) => participant === host.endpoint.participant ? 'host' as const : undefined,
      }
      expect(broadcastPreparation({ ...preparation, messages: [offer, allow] })?.decision(guest.endpoint)).toBe('allow')
      const expected: BroadcastLiveNotice = { ...scope, op: 'live', join: host.endpoint.join, youtubeChannel: ingress.destination,
        offer: offer.id, run: '6'.repeat(32), roleRevision, meetingVersion,
      }
      const live = host.send('7'.repeat(32), expected, BROADCAST_LIVE_CHANNEL)
      const response = { ...answer, run: expected.run }
      const renew = guest.send('8'.repeat(32), { ...response, op: 'renew' }, BROADCAST_LIVE_CHANNEL)
      await openFeed(page, fixtureUrl, { withVideo: dual })
      await page.evaluate(async ({ moduleUrl, input, producer, guest, expected }) => {
        const { BroadcastPermission, broadcastLive }: typeof import('../src/broadcast-live.js') = await import(moduleUrl)
      const fixed: BroadcastLiveInput = { ...input, endpoints: [producer, guest], role: participant => participant === producer.participant ? 'host' : undefined }
        const guard = window.fixturePermission = new BroadcastPermission({ expected, producer, admitted: [guest],
          read: () => broadcastLive(fixed, expected.run), now: () => fixed.nowMs,
        })
        const feed = window.programmeFeed!
        guard.signal.addEventListener('abort', () => feed.abort.abort(guard.signal.reason), { once: true })
        feed.abort.signal.addEventListener('abort', () => guard.stop(), { once: true })
        guard.assert()
        window.updateFixturePermission = (messages, nowMs, refresh) => {
          fixed.messages = messages
          fixed.nowMs = nowMs
          if (refresh) guard.refresh()
        }
      }, { moduleUrl: new URL('broadcast-live.js', fixtureUrl).href, expected, producer: host.endpoint, guest: guest.endpoint,
        input: { scope, nowMs, roleRevision, meetingVersion, messages: [live, renew] },
      })
      const connected = once(peer, 'secureConnection', { signal: AbortSignal.timeout(6000) })
      void connected.catch(() => {})
      await connectFeed(page, fixtureUrl, ingress)
      const [socket] = await connected
      await expect.poll(() => sockets.size).toBe(dual ? 2 : 1)
      const closed = Promise.all([...sockets].map(peer => new Promise<void>(resolve => peer.once('close', resolve))))
      await once(socket, 'data', { signal: AbortSignal.timeout(6000) })
      for (const connection of sockets) connection.resume()
      const withdrawal = guest.send('5'.repeat(32), { ...response, op: 'withdraw' }, BROADCAST_LIVE_CHANNEL)
      const messages = reason !== 'lease expiry' ? [live, renew, withdrawal] : [live, renew]
      const result = await page.evaluate(async ({ messages, nowMs, refresh }) => {
        window.updateFixturePermission!(messages, nowMs, refresh)
        const { audio } = window.programmeFeed!
        return { error: await window.pumpProgramme!.then(() => null, error => error.message), source: audio.readyState }
      }, { messages, nowMs: reason === 'lease expiry' ? nowMs + BROADCAST_LEASE_SECONDS * 1000 : nowMs, refresh: reason !== 'lease expiry' })
      expect(result).toEqual({ error: 'Broadcast permission ended. The feed was stopped.', source: 'live' })
      await closed
      await expect.poll(() => released).toBe(true)
    } finally {
      await ingress?.close()
      for (const socket of sockets) socket.destroy()
      await closeServer(peer)
      await page.evaluate(() => window.programmeFeed?.stop())
    }
  })
}

test('encodes an audio-only FLV and aborts a blocked destination', async ({ page, fixtureUrl }) => {
  const mimeType = await openFeed(page, fixtureUrl)
  const input = new PassThrough()
  const output = new PassThrough({ highWaterMark: 1 })
  const abort = new AbortController()
  const encoding = encodeProgramme(input, output, { mimeType, signal: abort.signal })
  void encoding.catch(() => {})
  try {
    await pumpTo(page, input)
    await expect.poll(() => output.readableLength, { timeout: 12_000 }).toBeGreaterThan(0)
    const header = output.read() as Buffer
    expect(header.subarray(0, 3).toString()).toBe('FLV')
    expect(header[4]).toBe(4)
    const revoked = new Error('Programme permission revoked.')
    abort.abort(revoked)
    await expect(encoding).rejects.toBe(revoked)
    expect(input.destroyed && output.destroyed).toBe(true)
  } finally {
    abort.abort()
    await encoding.catch(() => {})
    await page.evaluate(() => window.programmeFeed?.stop())
  }
})

// The audience prototype has its own dependencies. Load it only in the
// explicit loopback Sapflow rehearsal, outside the normal capture matrix.
if (process.env.KITHMOOT_SAPFLOW_BIN) {
  test('delivers one programme through Sapflow to ten audience players', async ({ browser, page, fixtureUrl }, info) => {
    test.setTimeout(100_000)
    const sapflow = process.env.KITHMOOT_TEST_SAPFLOW_RTMPS === '1'
    const { rehearse } = await import(new URL('../experiments/meeting-audience/sapflow-rehearsal.mjs', import.meta.url).href)
    try {
      await rehearse(browser, await disposableCertificate(), async (options: { destination: string; streamKey: string; lowStreamKey?: string; ca: Buffer; keyframeSeconds: 1 | 2 }) => {
        const low = !!options.lowStreamKey
        const ingress = sapflow
          ? await openIngress(fixtureUrl, sapflowPublisher(createRequire(import.meta.url)('../dist/sapflow-rtmp/kithmoot_rtmp.js').Output, options), low ? 'dual' : 'single')
          : await openIngress(fixtureUrl, (input, mimeType, signal) => publishProgramme(input, { ...options, mimeType, signal }))
        try {
          await openFeed(page, fixtureUrl, { withVideo: true, audioMarkers: true, sapflow, low, keyframeSeconds: options.keyframeSeconds })
          await connectFeed(page, fixtureUrl, ingress)
          return ingress
        } catch (error) {
          await ingress.close()
          throw error
        }
      }, () => endFeed(page), info.outputDir)
    } finally {
      await page.evaluate(() => window.programmeFeed?.stop())
    }
  })
}
