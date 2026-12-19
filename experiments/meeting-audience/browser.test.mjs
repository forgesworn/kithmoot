import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium, webkit } from 'playwright'
import { openMeeting, prepareMeeting } from './meeting.mjs'
import { observeDecoder } from './stage-rehearsal.mjs'

test('Chromium delays a complete 100 kB programme response on the limited link', async t => {
  const server = createServer((request, response) => {
    response.end(request.url === '/programme/low/test_part1.mp4' ? Buffer.alloc(100_000) : 'ready')
  })
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:' + server.address().port)
  await observeDecoder(page, { name: 'limited', latencyMs: 80, downloadKbps: 2000 })
  const { bytes, ms } = await page.evaluate(async () => {
    const start = performance.now()
    const response = await fetch('/programme/low/test_part1.mp4')
    const bytes = (await response.arrayBuffer()).byteLength
    return { bytes, ms: performance.now() - start }
  })
  assert.equal(bytes, 100_000)
  // 80 ms delay and 400 ms of data. Allow for Chromium's packet scheduling.
  assert(ms >= 450, 'Expected both latency and the download cap, got ' + ms + ' ms')
})

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' reads, posts, votes and checks the tally at 320 px', async () => {
    const state = await mkdtemp(join(tmpdir(), 'meeting-browser-'))
    let now = Date.now()
    const config = await prepareMeeting({ question: 'Which topic?', labels: ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta'],
      opens: now - 1000, closes: now + 15_000, voters: 1, writers: ['Audience member'] })
    const meeting = await openMeeting(config, { state, clock: () => now, assets: fileURLToPath(new URL('.', import.meta.url)) })
    let browser
    try {
      browser = await engine.launch()
      const viewer = await browser.newPage({ viewport: { width: 320, height: 720 } })
      const writer = await browser.newPage()
      const moderator = await browser.newPage()
      const link = meeting.origin + '/#host=' + config.host
      await Promise.all([
        viewer.goto(link + '&vote=' + config.inviteCodes[0]),
        writer.goto(link + '&chat=' + config.writerPasses[0].pass),
        moderator.goto(link + '&moderator=' + config.moderatorPass),
      ])
      await viewer.getByRole('heading', { name: 'Which topic?' }).waitFor()
      assert.equal(await viewer.locator('#programme').count(), 0)
      assert.equal((await viewer.request.get(meeting.origin + '/programme/index.m3u8')).status(), 404)
      await viewer.getByText('Choose one answer.', { exact: true }).waitFor()
      assert.equal(await viewer.getByText('Voting pass', { exact: true }).isVisible(), false)
      assert.equal(await viewer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      assert.equal(new URL(viewer.url()).hash, '')
      await writer.getByLabel('Message', { exact: true }).fill('Question from the audience')
      await writer.getByRole('button', { name: 'Send', exact: true }).click()
      await viewer.getByText('Question from the audience').waitFor()
      await moderator.getByRole('button', { name: 'Hide message' }).click()
      await moderator.getByText('Message hidden.', { exact: true }).waitFor()
      await viewer.getByText('Question from the audience').waitFor({ state: 'hidden' })
      const observer = await browser.newPage()
      await observer.goto(link)
      await observer.getByText('Connected', { exact: true }).waitFor()
      assert.equal(await observer.getByText('Question from the audience').count(), 0)

      const voteBodies = []
      await viewer.route('**/vote', async route => {
        const request = route.request()
        voteBodies.push({ body: request.postDataJSON(), headers: request.headers() })
        if (voteBodies.length === 1) {
          const response = await route.fetch()
          assert.ok(response.ok())
          await route.abort()
        } else await route.continue()
      })
      await viewer.getByRole('radio', { name: 'Eta', exact: true }).check()
      await viewer.getByRole('button', { name: 'Cast vote' }).click()
      await viewer.getByRole('button', { name: 'Retry vote' }).click()
      await viewer.getByText('Vote accepted.').waitFor()
      assert.equal(voteBodies.length, 2)
      assert.deepEqual(voteBodies[0].body, voteBodies[1].body)
      assert.deepEqual(Object.keys(voteBodies[0].body).sort(), ['choice', 'signature', 'token'])
      assert.ok(!voteBodies[0].headers.cookie && !voteBodies[0].headers.authorization)
      assert.ok(!JSON.stringify(voteBodies).includes(config.inviteCodes[0]))
      now = config.poll.closes
      await viewer.reload()
      await viewer.getByRole('button', { name: 'Show results' }).click()
      await viewer.getByText('1 vote · Host signature verified').waitFor()
      await viewer.getByText('Eta · 1').waitFor()
    } finally {
      await browser?.close()
      await meeting.close()
      await rm(state, { recursive: true, force: true })
    }
  })
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' keeps chat available after a programme ends, including on a fresh visit', async () => {
    const state = await mkdtemp(join(tmpdir(), 'meeting-programme-'))
    const now = Date.now()
    const config = await prepareMeeting({ question: 'Which topic?', labels: ['Alpha', 'Beta'],
      opens: now - 1000, closes: now + 60_000, voters: 1, writers: ['Audience member'] })
    const meeting = await openMeeting(config, { state, assets: fileURLToPath(new URL('.', import.meta.url)),
      programme: { port: 1, event: 'event-offline' } })
    let browser
    try {
      browser = await engine.launch()
      const viewer = await browser.newPage({ viewport: { width: 320, height: 720 } })
      const link = meeting.origin + '/#host=' + config.host
      const requests = channel('http.server.request.start')
      let stream
      function capture({ request }) {
        if (request.url === '/events' && request.headers.host === new URL(meeting.origin).host) stream = request.socket
      }
      requests.subscribe(capture)
      try {
        await viewer.goto(link + '&chat=' + config.writerPasses[0].pass)
        await viewer.locator('#watch:enabled').waitFor()
        assert(await viewer.locator('#listen').isHidden())
        assert(await viewer.locator('#quality').isHidden())
      } finally {
        requests.unsubscribe(capture)
      }
      await viewer.getByText('Connected', { exact: true }).waitFor()
      // Drop the notification channel before the programme ends. On
      // reconnection the server must replay the terminal state.
      stream.destroy()
      await viewer.getByText('Reconnecting…', { exact: true }).waitFor({ timeout: 5000 })
      assert(await viewer.locator('#watch').isDisabled())
      meeting.endProgramme()
      meeting.endProgramme()
      const ended = viewer.getByRole('heading', { name: 'Programme ended' })
      await ended.waitFor()
      await viewer.getByLabel('Message', { exact: true }).fill('Thanks')
      await viewer.getByRole('button', { name: 'Send', exact: true }).click()
      await viewer.getByText('Message sent.', { exact: true }).waitFor()
      await viewer.reload()
      await ended.waitFor()
      await viewer.locator('#chat li', { hasText: 'Thanks' }).waitFor()
      assert(await viewer.locator('#watch').isDisabled())
      assert(await viewer.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const response = await viewer.request.get(meeting.origin + '/programme/index.m3u8')
      assert.equal(response.status(), 410)
      assert.equal(response.headers()['cache-control'], 'no-store')
    } finally {
      await browser?.close()
      await meeting.close()
      await rm(state, { recursive: true, force: true })
    }
  })
}

test('a new viewer skips leading gaps and only corrects drift on short live segments', async () => {
  const state = await mkdtemp(join(tmpdir(), 'meeting-start-'))
  const now = Date.now()
  const config = await prepareMeeting({ question: 'Which topic?', labels: ['Alpha', 'Beta'],
    opens: now - 1000, closes: now + 60_000, voters: 1, writers: ['Audience member'] })
  const meeting = await openMeeting(config, { state, assets: fileURLToPath(new URL('.', import.meta.url)),
    programme: { port: 1, event: 'event-start', lowEvent: 'event-small' } })
  let browser
  try {
    browser = await chromium.launch({ args: ['--disable-audio-output'] })
    for (const [gaps, duration, parts, sequence, latency, whip = false, pending = 1, low = false, limited = false] of [
      [7, 1, false, 7, 2.5], [0, 1, false, 7, 2.5],
      [8, 2, true, 8, 4], [0, 2, false, 7, 4],
      [7, 1, true, 7, 3.25, true], [0, 1, false, 5, 3.6, true],
      [0, 2, false, 7, 4, true],
      // Only a warm, short WHIP feed has the extra reserve.
      [7, 1, true, 7, 3.25, true, 1, true],
      [0, 1, false, 6, 3.6, true, 1, true],
      [0, 1, false, 6, 3.6, true, 2, true],
      [0, 1, false, 7, 3.6, true, 3, true],
      [0, 2, false, 7, 4, true, 1, true],
      [0, 1, false, 7, 2.5, false, 1, true],
      // Two seconds of parts can be visible before the keyframe
      // that makes them available as a complete segment.
      [0, 1, false, 7, 3.6, true, 4],
      // A budgeted 720p picture keeps the full live target and
      // leaves the independent Save data position alone.
      [0, 1, false, 6, 3.6, true, 1, false, true],
      [0, 1, false, 6, 3.6, true, 2, false, true],
      [0, 1, false, 6, 3.6, true, 2, true, true],
      [7, 1, true, 7, 3.25, true, 1, false, true],
    ]) {
      const viewer = await browser.newPage()
      // With seven gaps and one-second segments the first response has
      // just one second of real media. Wait for a refresh before starting.
      let reads = 0
      function playlist() {
        reads++
        const count = gaps === 7 && reads === 1 ? 8 : 9
        const lines = ['#EXTM3U', '#EXT-X-VERSION:9', '#EXT-X-TARGETDURATION:' + duration,
          '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PART-INF:PART-TARGET=0.500']
        for (let i = 0; i < count; i++) {
          if (i < gaps) lines.push('#EXT-X-GAP')
          else for (let part = 0; part < 2 * duration; part++) {
            lines.push('#EXT-X-PART:DURATION=0.500,' + (part ? '' : 'INDEPENDENT=YES,')
              + 'URI="part' + i + '_' + part + '.mp4"')
          }
          lines.push('#EXTINF:' + duration + '.000,', 'chunk_seg' + i + '.mp4')
        }
        for (let part = 0; part < pending; part++) {
          lines.push('#EXT-X-PART:DURATION=0.500,' + (part ? '' : 'INDEPENDENT=YES,')
            + 'URI="part' + count + '_' + part + '.mp4"')
        }
        return lines.join('\n') + '\n'
      }
      const prefix = low ? '**/programme/low/' : '**/programme/'
      await viewer.route(prefix + 'index.m3u8', route => route.fulfill({
        contentType: 'application/vnd.apple.mpegurl',
        body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000\nstream.m3u8\n',
      }))
      await viewer.route(prefix + 'stream.m3u8*', route => route.fulfill({
        contentType: 'application/vnd.apple.mpegurl', body: playlist(),
      }))
      await viewer.route(prefix + '*.mp4', route => route.abort())
      await viewer.goto(meeting.origin + '/#host=' + config.host)
      if (low) await viewer.getByRole('radio', { name: 'Save data' }).check()
      if (whip) await viewer.locator('#programme').evaluate(panel => panel.setAttribute('data-whip', ''))
      if (limited) await viewer.locator('#programme').evaluate(panel => { panel.dataset.fullKbps = '1000' })
      // hls.js can reject a gap before making an HTTP request. Observe
      // the actual fragment decision, including those rejected locally.
      await viewer.evaluate(async () => {
        const { default: Hls } = await import('/hls.js')
        const trigger = Hls.prototype.trigger
        const start = Hls.prototype.startLoad
        Hls.prototype.startLoad = function (position) {
          if (position >= 0) window.chosenPosition = position
          return start.apply(this, arguments)
        }
        let updates = 0
        Hls.prototype.trigger = function (event, data) {
          if (event === Hls.Events.LEVEL_UPDATED) updates++
          if (event === Hls.Events.FRAG_LOADING && typeof data.frag.sn === 'number') {
            window.decoder = this
            window.firstFragment ??= { sequence: data.frag.sn, parts: this.lowLatencyMode, latency: this.targetLatency, updates }
          }
          return trigger.apply(this, arguments)
        }
      })
      await viewer.getByRole('button', { name: 'Watch with sound' }).click()
      await viewer.waitForFunction(() => window.firstFragment !== undefined, undefined, { timeout: 5000 })
      assert.deepEqual(await viewer.evaluate(() => window.firstFragment), {
        sequence, parts, latency, updates: gaps === 7 ? 2 : 1,
      })
      if (pending === 4) assert.equal(await viewer.evaluate(() => window.chosenPosition), 7)
      if (whip && !gaps && duration === 1 && pending < 4) {
        const start = await viewer.evaluate(() => window.chosenPosition)
        // At a 9.5 s edge Full detail starts just before 6 s.
        // Save data can skip that 100 ms tail. At a 10 s edge
        // moving forward would cost 600 ms, so hold more audio.
        if (limited && !low) {
          if (pending === 1) assert(start >= 6.05 && start < 6.2)
          else assert.equal(start, 6.2)
        } else if (!low) assert(start >= 5.9 && start < 6)
        else assert.equal(start, [undefined, 6, 6.35, 7][pending])
      }
      // A reported decoder stall must leave the short programme target in
      // place. Longer segments still use the library's extra reserve.
      const afterStall = await viewer.evaluate(async () => {
        const { default: Hls } = await import('/hls.js')
        window.decoder.trigger(Hls.Events.ERROR, { fatal: false, type: Hls.ErrorTypes.MEDIA_ERROR,
          details: Hls.ErrorDetails.BUFFER_STALLED_ERROR, error: new Error('Test stall') })
        return window.decoder.targetLatency
      })
      assert.equal(afterStall, duration === 1 ? latency : latency + 1)
      // Hold the playlist target still and simulate the player clock
      // falling behind. Keep the actual HLS startup and media controls.
      const speeds = await viewer.evaluate(async () => {
        const { default: Hls } = await import('/hls.js')
        const media = document.querySelector('video')
        let now = 10, ahead = 2, seeking = false
        const ranges = { length: 1, start: () => 0, end: () => now + ahead }
        Object.defineProperty(window.decoder, 'liveSyncPosition', { get: () => 11 })
        Object.defineProperties(media, {
          currentTime: { get: () => now, set: t => { now = t } },
          seeking: { get: () => seeking }, paused: { value: false }, played: { value: ranges }, buffered: { value: ranges },
          seekable: { value: ranges }, readyState: { value: 4 },
        })
        function sample(t, buffer = 2) {
          now = t
          ahead = buffer
          media.dispatchEvent(new Event('timeupdate'))
          return media.playbackRate
        }
        function drift() { return [sample(9), sample(10)] }
        function seek(live) {
          if (live) document.getElementById('edge').click()
          seeking = true
          media.dispatchEvent(new Event('seeking'))
          seeking = false
          media.dispatchEvent(new Event('seeked'))
          return drift()
        }
        const initial = [...drift(), sample(10.7), sample(10.95), sample(11.05)]
        const lowBuffer = [...drift(), sample(10, .5)]
        function recover(details, override = false) {
          // hls.js reports a repair synchronously after moving the
          // playhead. Chromium then dispatches the queued seek events.
          seeking = true
          now += .1
          window.decoder.trigger(Hls.Events.ERROR, { fatal: false, type: Hls.ErrorTypes.MEDIA_ERROR,
            details, error: new Error('Test recovery') })
          if (override) now -= 2
          return seek(false)
        }
        async function sync({ user = false, override = false } = {}) {
          // Simulate a playhead outside the seven-second live window.
          const details = window.decoder.latestLevelDetails
          now = details.edge - 8
          window.decoder.trigger(Hls.Events.LEVEL_UPDATED, { details, level: 0 })
          if (user) await Promise.resolve()
          now = 11
          seeking = true
          await Promise.resolve()
          if (override) now = 7
          return seek(false)
        }
        const resynchronised = await sync()
        const scrubToLive = await sync({ user: true })
        seek(true)
        const overridden = await sync({ override: true })
        seek(true)
        const nudged = recover(Hls.ErrorDetails.BUFFER_NUDGE_ON_STALL)
        const gap = recover(Hls.ErrorDetails.BUFFER_SEEK_OVER_HOLE)
        const rewind = seek(false)
        const stillRewound = recover(Hls.ErrorDetails.BUFFER_NUDGE_ON_STALL)
        const returnToLive = seek(true)
        const interrupted = recover(Hls.ErrorDetails.BUFFER_SEEK_OVER_HOLE, true)
        seek(true)
        media.dispatchEvent(new Event('pause'))
        const paused = drift()
        seek(true)
        media.playbackRate = 1.25
        const manual = drift()
        return { initial, lowBuffer, resynchronised, scrubToLive, overridden, nudged, gap, rewind, stillRewound, returnToLive, interrupted, paused, manual }
      })
      const catchUp = duration === 1 ? 1.02 : 1
      assert.deepEqual(speeds, {
        initial: [1, catchUp, catchUp, catchUp, 1], lowBuffer: [1, catchUp, 1],
        resynchronised: [1, catchUp], scrubToLive: [1, 1], overridden: [1, 1],
        nudged: [1, catchUp], gap: [1, catchUp], rewind: [1, 1], stillRewound: [1, 1],
        returnToLive: [1, catchUp], interrupted: [1, 1], paused: [1, 1], manual: [1.25, 1.25],
      })
      await viewer.close()
    }
  } finally {
    await browser?.close()
    await meeting.close()
    await rm(state, { recursive: true, force: true })
  }
})

test('a burst shares the precompressed player scripts and preserves identity responses', async () => {
  const state = await mkdtemp(join(tmpdir(), 'meeting-assets-'))
  const now = Date.now()
  const config = await prepareMeeting({ question: 'Topic?', labels: ['One', 'Two'],
    opens: now - 1000, closes: now + 60_000, voters: 1, writers: [] })
  const assets = fileURLToPath(new URL('.', import.meta.url))
  const meeting = await openMeeting(config, { state, assets, programme: { port: 1, event: 'event-assets' } })
  try {
    for (const [url, file] of [['/audience.js', 'dist/audience.js'], ['/watch.js', 'watch.mjs'],
      ['/hls.js', 'node_modules/hls.js/dist/hls.min.mjs']]) {
      const script = await readFile(join(assets, file))
      const variants = ['gzip, deflate', 'br, GZip; q=1.0', 'gzip;q=0', 'identity']
      await Promise.all(variants.map(async (encoding, i) => {
        const reply = await fetch(meeting.origin + url, { headers: { 'accept-encoding': encoding } })
        assert.equal(reply.headers.get('vary'), 'Accept-Encoding')
        assert.equal(reply.headers.get('content-encoding'), i < 2 ? 'gzip' : null)
        const bytes = Number(reply.headers.get('content-length'))
        if (i < 2) assert(bytes > 0 && bytes < script.length)
        else assert.equal(bytes, script.length)
        assert.deepEqual(Buffer.from(await reply.arrayBuffer()), script)
      }))
    }
  } finally {
    await meeting.close()
    await rm(state, { recursive: true, force: true })
  }
})

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' cancels a paced start and keeps chat open when the queue fills', async t => {
    const state = await mkdtemp(join(tmpdir(), 'meeting-queue-'))
    t.after(() => rm(state, { recursive: true, force: true }))
    const now = Date.now()
    const config = await prepareMeeting({ question: 'Topic?', labels: ['A', 'B'],
      opens: now - 1000, closes: now + 60_000, voters: 1, writers: ['Audience member'] })
    const meeting = await openMeeting(config, { state, assets: fileURLToPath(new URL('.', import.meta.url)),
      programme: { port: 1, event: 'event-join', audioEvent: 'event-radio', startsPerSecond: 40 } })
    t.after(() => meeting.close())
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 320, height: 720 } })
    const media = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/programme/') || path === '/hls.js') media.push(path)
    })
    await page.goto(meeting.origin + '/#host=' + config.host + '&chat=' + config.writerPasses[0].pass)
    const watch = page.getByRole('button', { name: 'Watch with sound' })
    await page.locator('#watch:enabled').waitFor()
    assert.equal(meeting.startStats().accepted, 0)
    let attempts = 0
    await page.route('**/watch-start', async route => {
      attempts++
      if (attempts === 2) return route.fulfill({ status: 429 })
      if (attempts === 3) return route.continue()
      return route.fulfill({ json: { waitMs: 1250 } })
    })
    const first = page.waitForResponse('**/watch-start')
    await page.getByRole('button', { name: 'Listen only' }).click()
    await first
    assert(await watch.isDisabled())
    await page.getByRole('button', { name: 'Cancel' }).click()
    await page.getByText('Cancelled', { exact: true }).waitFor()
    await watch.click()
    await page.getByText('Lots of people are joining. Try again in two seconds.').waitFor()
    assert(await watch.evaluate(button => button === document.activeElement))
    await page.getByLabel('Message', { exact: true }).fill('Still here')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Message sent.', { exact: true }).waitFor()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.deepEqual(media, [])
    const requested = page.waitForRequest('**/programme/index.m3u8', { timeout: 5000 })
    await watch.click()
    await requested
    assert.equal(meeting.startStats().accepted, 1)
    await page.getByRole('button', { name: 'Stop watching' }).click()
    const last = page.waitForResponse('**/watch-start')
    await watch.click()
    await last
    await page.getByRole('button', { name: 'Cancel' }).waitFor()
    meeting.endProgramme()
    await page.getByRole('heading', { name: 'Programme ended' }).waitFor()
    assert(await page.locator('#watch').isDisabled())
    assert(await page.locator('video').isHidden())
    assert(await page.locator('audio').isHidden())
    assert(await page.locator('#listen').isHidden())
  })
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' chooses quality before joining and never upgrades after a low-data error', async t => {
    const state = await mkdtemp(join(tmpdir(), 'meeting-video-'))
    t.after(() => rm(state, { recursive: true, force: true }))
    const now = Date.now()
    const config = await prepareMeeting({ question: 'Topic?', labels: ['A', 'B'],
      opens: now - 1000, closes: now + 60_000, voters: 1, writers: [] })
    const meeting = await openMeeting(config, { state, assets: fileURLToPath(new URL('.', import.meta.url)),
      programme: { port: 1, event: 'event-full', lowEvent: 'event-saver', startsPerSecond: 40 } })
    t.after(() => meeting.close())
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 320, height: 720 } })
    page.setDefaultTimeout(8000)
    const reads = []
    await page.route('**/programme/**', route => {
      reads.push(new URL(route.request().url()).pathname)
      return route.fulfill({ status: 403 })
    })
    await page.goto(meeting.origin + '/#host=' + config.host)
    await page.locator('#watch:enabled').waitFor()
    const saver = page.getByRole('radio', { name: 'Save data' })
    assert(await page.getByRole('radio', { name: 'Full detail' }).isChecked())
    await saver.check()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.deepEqual(reads, [])
    assert.equal(meeting.startStats().accepted, 0)
    await page.getByRole('button', { name: 'Watch with sound' }).click()
    await page.getByText('Lower-data video unavailable. Try again or choose Full detail.').waitFor()
    assert(await saver.isChecked())
    assert(await saver.isEnabled())
    assert(reads.length && reads.every(path => path === '/programme/low/index.m3u8'))
    assert(await page.locator('video').isHidden())
    assert(await page.locator('#listen').isHidden())
    meeting.endProgramme()
    await page.getByRole('heading', { name: 'Programme ended' }).waitFor()
    assert(await page.locator('#quality').isHidden())
  })
}
