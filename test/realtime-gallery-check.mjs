// Single-listener SDK check. Generated Opus and VP8, in-memory forwarding,
// no device capture, actual network, room signalling or hardware speaker.
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const signed = process.argv.includes('--signed')
const modulePath = 'app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm'
const wasm = signed && await readFile(modulePath)
if (signed && createHash('sha256').update(wasm).digest('hex') !==
  JSON.parse(await readFile('app/src/vendor/fleetwing/sha256.json', 'utf8'))[modulePath]) throw Error('Unexpected Fleetwing build')

const sdk = await build({ stdin: { contents: `
  export * from './src/realtime/index.ts'
  export { getPublicKey, generateSecretKey } from 'nostr-tools/pure'
  export { initSync } from './app/src/vendor/fleetwing/forgesworn_sframe.js'
  export { ForwardedFleetwing } from './app/src/forwarded-fleetwing.ts'
  export { FrameSealer, fragmentPacket } from './src/realtime/wire.ts'
  export { unpackAudioBatch } from './src/realtime/audio-batch.ts'
`, resolveDir: process.cwd() }, bundle: true, format: 'esm', write: false })
const browser = await chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
try {
  const page = await browser.newPage()
  await page.route('**/*', route => {
    switch (route.request().url()) {
      case 'http://127.0.0.1/': return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
      case 'http://127.0.0.1/sdk.js': return route.fulfill({ contentType: 'text/javascript', body: sdk.outputFiles[0].text })
      case 'http://127.0.0.1/fleetwing.wasm': return wasm ? route.fulfill({ contentType: 'application/wasm', body: wasm }) : route.abort()
      default: return route.abort()
    }
  })
  await page.goto('http://127.0.0.1/')
  const result = await page.evaluate(async signed => {
    const { RealtimeCallAdapter, RealtimeForwarder, newPublication, createRealtimeAudioMixer,
      FrameSealer, fragmentPacket, unpackAudioBatch, planRealtimeSubscriptions, initSync, ForwardedFleetwing, getPublicKey, generateSecretKey } = await import('/sdk.js')
    const roomKey = crypto.getRandomValues(new Uint8Array(32))
    const keys = Array.from({ length: 32 }, () => generateSecretKey())
    const senders = keys.slice(0, -1).map(key => getPublicKey(key))
    const source = (sender, role) => ({ sender, role, audio: newPublication(sender), video: newPublication(sender) })
    const cameras = senders.map(sender => source(sender, 'camera'))
    const remote = [...cameras, source(senders[0], 'screen'), source(senders[1], 'screen')]
    const screenVideo = { width: 1280, height: 720, videoBitrate: 1_400_000, framerate: 10 }
    const mixer = await createRealtimeAudioMixer({ maxSources: remote.length })
    const router = new RealtimeForwarder(32)
    if (signed) initSync({ module: await (await fetch('/fleetwing.wasm')).arrayBuffer() })
    const viewer = getPublicKey(keys[31])
    const context = { room: 'cd'.repeat(32), call: '12'.repeat(16), epoch: 0, generation: '34'.repeat(16),
      members: [...senders, viewer].map(device => ({ device, join: device.slice(-32) })) }
    const signedGroup = signed ? new ForwardedFleetwing(context, viewer) : undefined
    const publishers = new Map()
    let grantEnvelopes = 0
    if (signedGroup) for (const [index, sender] of senders.entries()) {
      const publisher = new ForwardedFleetwing(context, sender)
      publishers.set(sender, publisher)
      const approved = {}
      for (const s of remote.filter(s => s.sender === sender)) {
        approved[s.role === 'screen' ? 'screen-audio' : 'mic'] = s.audio
        approved[s.role] = s.video
      }
      // Only one recipient is running. No grants travel over a real relay.
      const events = publisher.wrapGrants(approved, keys[index])
      if (events.size !== 31 || !signedGroup.acceptWrapped(events.get(viewer), keys[31], approved))
        throw Error('Group grant was not accepted')
      grantEnvelopes += events.size
    }
    function makeSealer(pub, role) {
      return new FrameSealer(pub, roomKey, publishers.get(pub.sender)?.sender(pub, role))
    }
    const tracks = remote.map((s, index) => ({ ...s, index,
      audio: makeSealer(s.audio, s.role === 'screen' ? 'screen-audio' : 'mic'), video: makeSealer(s.video, s.role) }))
    const tiles = []
    let adapter
    try {
      adapter = await RealtimeCallAdapter.create({
        roomKey, signedGroup, local: [], remote, screenVideo, audioMixer: mixer,
        // Receive only. No sender, capture or outbound queue is under test.
        queueFactory: async () => ({ tick() {}, pop() {}, close() {} }),
        onRemoteStream(_, stream) {
          const tile = document.createElement('video')
          tile.muted = tile.autoplay = true
          tile.srcObject = stream
          document.body.append(tile)
          tiles.push(tile)
        },
      })
      for (const sender of senders) {
        const ids = remote.filter(s => s.sender === sender).flatMap(s => [s.audio.id, s.video.id])
        router.attach(sender, { send: () => false, close() {} }, ids, [])
      }
      const pool = cameras.map(c => c.video.id)
      router.attach('viewer', { close() {}, send(packet) {
        for (const bytes of unpackAudioBatch(packet) ?? [packet]) adapter.receive(bytes)
        return true
      } }, [], planRealtimeSubscriptions(remote, new Set(pool)).subscriptions, true)

      // Reuse generated codec samples across publishers. Each track has a
      // separate publication, packet sequence, decoder and playback clock.
      async function sample(Encoder, config, input) {
        let bytes
        const encoder = new Encoder({ output(chunk) {
          if (!bytes) { bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes) }
        }, error() {} })
        try {
          encoder.configure(config)
          encoder.encode(input, { keyFrame: true })
          await encoder.flush()
          if (!bytes) throw Error('Missing generated sample')
          return bytes
        } finally { if (encoder.state !== 'closed') encoder.close(); input.close() }
      }
      const audio = await sample(AudioEncoder, { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000 },
        new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfChannels: 1, numberOfFrames: 960,
          timestamp: 0, data: Float32Array.from({ length: 960 }, (_, i) => .02 * Math.sin(i * Math.PI / 48)) }))
      const picture = async (width, height, colour) => {
        const canvas = new OffscreenCanvas(width, height)
        const context = canvas.getContext('2d')
        context.fillStyle = colour
        context.fillRect(0, 0, width, height)
        return sample(VideoEncoder, { codec: 'vp8', width, height, bitrate: 1_400_000, framerate: 10 },
          new VideoFrame(canvas, { timestamp: 0 }))
      }
      const camera = await picture(320, 180, 'blue')
      const shares = await Promise.all(['lime', 'red'].map(colour => picture(1280, 720, colour)))
      const probe = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
      const pages = []
      let ticks = 0
      for (const start of [0, 9, 18, 27, 0]) {
        const visible = pool.slice(start, start + 9)
        const hidden = pool.filter(id => !visible.includes(id))
        if (!router.hideVideos('viewer', hidden)) throw Error('Gallery update rejected')
        adapter.gallery.hide(hidden)
        const previous = adapter.snapshot().decoders
        const displayed = tiles.map(t => t.getVideoPlaybackQuality().totalVideoFrames)
        const begin = performance.now()
        for (let tick = 0; tick < 40; tick++, ticks++) {
          for (const track of tracks) {
            const publish = (kind, data, durationUs) => {
              const { packet } = track[kind].seal({ kind, data, durationUs, timestampUs: ticks * 20_000, type: 'key' })
              for (const datagram of fragmentPacket(packet)) router.receive(track.sender, datagram)
            }
            publish('audio', audio, 20_000)
            if (tick % 5 === 0) publish('video', track.role === 'camera' ? camera : shares[(tick / 5 + track.index - 31) % 2], 100_000)
          }
          await delay(Math.max(0, begin + (tick + 1) * 20 - performance.now()))
        }
        const current = adapter.snapshot().decoders
        if (current.length !== 33 || adapter.snapshot().closed) throw Error('Receiver closed')
        for (const [i, decoder] of current.entries()) {
          const active = i >= 31 || visible.includes(pool[i])
          if (decoder.pcmRender.renderedSamples <= previous[i].pcmRender.renderedSamples) throw Error('Silent PCM output ' + i)
          const frames = decoder.videoFrames - previous[i].videoFrames
          const tileFrames = tiles[i].getVideoPlaybackQuality().totalVideoFrames - displayed[i]
          if (active ? frames < 2 || tileFrames < 2 : frames !== 0 || decoder.videoDecoderActive) throw Error('Incorrect video output ' + JSON.stringify({ start, i, frames, tileFrames, active }))
          if (i >= 31) {
            const tile = tiles[i]
            if (tile.videoWidth !== 1280 || tile.videoHeight !== 720) throw Error('Wrong share dimensions')
            probe.drawImage(tile, 0, 0, 1, 1)
            if (probe.getImageData(0, 0, 1, 1).data[i - 31] < 180) throw Error('Missing presentation update')
          }
        }
        pages.push(visible.length)
      }
      const { dropped, rejected } = router.snapshot()
      if (dropped || rejected) throw Error('Forwarding failed')
      const outputs = adapter.snapshot().decoders.map(d => d.pcmRender)
      if (signedGroup) {
        signedGroup.close()
        if (!adapter.snapshot().closed) throw Error('Receiver still live after withdrawal')
      }
      return { signed, grantEnvelopes, listeners: 1, pages, presentations720p: 2, audioOutputs: outputs.length, dropped, rejected,
        gapsOver150ms: outputs.reduce((sum, o) => sum + o.gapsOver150ms, 0) }
    } finally {
      adapter?.close()
      signedGroup?.close()
      for (const publisher of publishers.values()) publisher.close()
      roomKey.fill(0)
      router.close()
      mixer.close()
      for (const t of tracks) { t.audio.close(); t.video.close() }
    }
  }, signed)
  console.log(JSON.stringify({ chromium: browser.version(), ...result }))
  if (result.gapsOver150ms) throw Error('PCM gap exceeded 150 ms')
} finally { await browser.close() }
