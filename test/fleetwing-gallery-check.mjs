// A full six-device mesh and one device's 31 links in a 32-device call.
// Real WebRTC, codecs and Fleetwing transforms with in-memory signalling
// and synthetic sources. No room relay, hardware capture or audio output.
// Run from the repository root with Node.
import { chromium } from '@playwright/test'
import { createServer } from 'vite'

const server = await createServer({
  configFile: false, appType: 'custom', logLevel: 'error',
  server: { host: '127.0.0.1', port: 0, hmr: false, cors: false },
  optimizeDeps: { noDiscovery: true },
})
let browser
try {
  await server.listen()
  const origin = new URL(server.resolvedUrls.local[0]).origin
  browser = await chromium.launch({ args: [
    '--allow-loopback-in-peer-connection', '--disable-audio-output', '--autoplay-policy=no-user-gesture-required',
  ] })
  for (const count of [6, 32]) await check(browser, origin, count)
} finally {
  await browser?.close()
  await server.close()
}

async function check(browser, origin, count) {
  const page = await browser.newPage()
  page.on('pageerror', error => console.error(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    return url.pathname === '/' ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Gallery check</title>' }) : route.continue()
  })
  await page.goto(origin)
  const result = await page.evaluate(async size => {
    const { SlotPeer } = await import('/src/slot-peer.ts')
    const { cameraRungFor } = await import('/src/camera-budget.ts')
    const { pairBinding } = await import('/src/fleetwing.ts')
    const { prepareFleetwing, fleetwingFactory } = await import('/app/src/fleetwing-media.ts')
    const { fleetwingProgress } = await import('/app/src/fleetwing-progress.ts')
    const { GalleryPages } = await import('/app/src/gallery-pages.ts')
    let failed = false
    const create = fleetwingFactory(await prepareFleetwing(), state => { if (state === 'failed') failed = true })
    const id = n => n.toString(16).padStart(64, '0')
    const gallery = new GalleryPages()
    gallery.update(Array.from({ length: size }, (_, i) => id(i)), 9)
    const rung = cameraRungFor(size - 1)
    const context = new AudioContext()
    await context.resume()
    const sources = Array.from({ length: size }, (_, i) => {
      const oscillator = context.createOscillator()
      oscillator.frequency.value = 400 + i * 60
      const audio = context.createMediaStreamDestination()
      oscillator.connect(audio)
      oscillator.start()
      const canvas = document.createElement('canvas')
      canvas.height = rung.maxHeight
      canvas.width = canvas.height * 16 / 9
      const paint = canvas.getContext('2d')
      let frame = 0
      const timer = setInterval(() => {
        paint.fillStyle = 'hsl(' + (i * 37 % 360) + ',70%,50%)'
        paint.fillRect(0, 0, canvas.width, canvas.height)
        paint.fillStyle = 'black'
        paint.fillRect((++frame * 9) % canvas.width, 10, 60, canvas.height - 20)
      }, 1000 / rung.maxFramerate)
      const tracks = [audio.stream.getAudioTracks()[0], canvas.captureStream(rung.maxFramerate).getVideoTracks()[0]]
      return { tracks, stop() {
        clearInterval(timer)
        for (const track of tracks) track.stop()
        oscillator.stop()
      } }
    })
    const sinks = []
    const peers = []
    const pairs = []
    const results = []
    function endpoint(from, to, send) {
      const binding = pairBinding(id(42).slice(-32), 0, from, from.slice(-32), to, to.slice(-32))
      const peer = new SlotPeer({
        localDevice: from, remoteDevice: to, factory: () => new RTCPeerConnection({ iceServers: [] }),
        fleetwing: { binding, create: stop => create({ binding, local: from, remote: to, epoch: 0, stop }) },
        onTrack(track, _, role) {
          if (role !== 'mic') return
          const sink = new Audio()
          sinks.push(sink)
          sink.srcObject = new MediaStream([track])
          sink.play().catch(() => { failed = true })
        },
        onSignal(body) { send(body).catch(() => { failed = true }) },
      })
      peers.push(peer)
      return peer
    }
    async function measure(sender, receiver, expected) {
      const pc = receiver.connection
      if (!pc || !sender.connection) return { expected, ready: false }
      const stats = [...(await pc.getStats()).values()].filter(r => r.type === 'inbound-rtp')
      const cameraSender = sender.connection.getSenders().find(s => s.track?.kind === 'video')
      const encoding = cameraSender?.getParameters().encodings[0]
      const progress = fleetwingProgress(pc) ?? []
      return {
        ready: pc.connectionState === 'connected' && encoding?.active === expected && encoding.maxBitrate === rung.maxBitrate &&
          progress.some(p => p.role === 'mic' && p.accepted > 0) && (!expected || progress.some(p => p.role === 'camera' && p.accepted > 0)),
        packets: stats.find(r => r.kind === 'audio')?.packetsReceived ?? 0,
        expected, audio: stats.find(r => r.kind === 'audio')?.totalAudioEnergy ?? 0,
        frames: stats.find(r => r.kind === 'video')?.framesDecoded ?? 0,
      }
    }
    const snapshot = duplex => Promise.all(pairs.flatMap(({ publisher, viewer, device }) => [
      measure(publisher, viewer, gallery.visible.includes(device)),
      ...(duplex ? [measure(viewer, publisher, true)] : []),
    ]))
    try {
      // At 32, exercise the 31 pairs containing device zero. Running all
      // 496 pairs on a single host would measure this machine's saturation.
      const viewers = size === 6 ? size - 1 : 1
      for (let j = 0; j < viewers; j++) for (let i = j + 1; i < size; i++) {
        const device = id(i)
        const viewer = endpoint(id(j), device, body => publisher.handleSignal(body))
        const publisher = endpoint(device, id(j), body => viewer.handleSignal(body))
        viewer.setCameraVisible(gallery.visible.includes(device))
        publisher.setCameraRung(rung)
        pairs.push({ viewer, publisher, device, source: sources[j] })
        await publisher.start(sources[i].tracks)
      }
      // Accept the offers, then publish back to all viewers. They keep
      // watching this camera even when their own camera is off page.
      for (const page of size === 6 ? [0, 0, 0] : [0, 0, 1, 2, 3, 0]) {
        const duplex = results.length > 0
        if (results.length === 1) await Promise.all(pairs.map(({ viewer, source }) => {
          viewer.setCameraRung(rung)
          return viewer.start(source.tracks)
        }))
        gallery.go(page)
        for (const pair of pairs) pair.viewer.setCameraVisible(gallery.visible.includes(pair.device))
        const start = performance.now()
        let last
        do {
          if (failed) throw Error('Signalling or a Fleetwing transform failed')
          const before = await snapshot(duplex)
          await new Promise(resolve => setTimeout(resolve, 1200))
          const after = await snapshot(duplex)
          const count = check => after.filter((sample, i) => check(sample, before[i])).length
          last = {
            page: page + 1, directions: after.length, ready: count(s => s.ready),
            audioPacketsAdvancing: count((s, b) => s.packets > b.packets),
            microphones: count((s, b) => s.audio > b.audio),
            cameras: count((s, b) => s.expected && s.frames >= b.frames + 2),
            hiddenStill: count((s, b) => !s.expected && s.frames === b.frames),
          }
          if (!failed && last.ready === after.length && last.audioPacketsAdvancing === after.length &&
              last.microphones === after.length && last.cameras + last.hiddenStill === after.length) break
          if (performance.now() - start > 45000) throw Error('Gallery did not settle ' + JSON.stringify(last))
        } while (true)
        results.push({ ...last, elapsedMs: Math.round(performance.now() - start) })
      }
      return results
    } finally {
      for (const peer of peers) peer.close()
      for (const sink of sinks) { sink.pause(); sink.srcObject = null }
      for (const source of sources) source.stop()
      await context.close()
    }
  }, count)
  await page.close()
  console.log(count === 6 ? 'All 15 pairs in the six-device mesh' : 'One device’s 31 pairs in the 32-device gallery')
  console.table(result)
}
