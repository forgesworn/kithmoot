import { channel } from 'node:diagnostics_channel'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium, webkit } from 'playwright'
import { openMeeting, prepareMeeting } from './meeting.mjs'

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

test('a new viewer skips leading gaps before choosing the first programme fragment', async () => {
  const state = await mkdtemp(join(tmpdir(), 'meeting-start-'))
  const now = Date.now()
  const config = await prepareMeeting({ question: 'Which topic?', labels: ['Alpha', 'Beta'],
    opens: now - 1000, closes: now + 60_000, voters: 1, writers: ['Audience member'] })
  const meeting = await openMeeting(config, { state, assets: fileURLToPath(new URL('.', import.meta.url)),
    programme: { port: 1, event: 'event-start' } })
  let browser
  try {
    browser = await chromium.launch({ args: ['--disable-audio-output'] })
    for (const gaps of [7, 0]) {
      const viewer = await browser.newPage()
      // Nine seconds on the timeline. The normal four-second live offset
      // lands in segment five, which may be one of Sapflow's initial gaps.
      const playlist = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:1', '#EXT-X-MEDIA-SEQUENCE:0']
      playlist.push('#EXT-X-PART-INF:PART-TARGET=0.500')
      for (let i = 0; i < 9; i++) {
        if (i < gaps) playlist.push('#EXT-X-GAP')
        else {
          playlist.push('#EXT-X-PART:DURATION=0.500,INDEPENDENT=YES,URI="part' + i + '_0.mp4"')
          playlist.push('#EXT-X-PART:DURATION=0.500,URI="part' + i + '_1.mp4"')
        }
        playlist.push('#EXTINF:1.000,', 'chunk_seg' + i + '.mp4')
      }
      await viewer.route('**/programme/index.m3u8', route => route.fulfill({
        contentType: 'application/vnd.apple.mpegurl',
        body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000\nstream.m3u8\n',
      }))
      await viewer.route('**/programme/stream.m3u8*', route => route.fulfill({
        contentType: 'application/vnd.apple.mpegurl', body: playlist.join('\n') + '\n',
      }))
      await viewer.route('**/programme/*.mp4', route => route.abort())
      await viewer.goto(meeting.origin + '/#host=' + config.host)
      // hls.js can reject a gap before making an HTTP request. Observe
      // the actual fragment decision, including those rejected locally.
      await viewer.evaluate(async () => {
        const { default: Hls } = await import('/hls.js')
        const trigger = Hls.prototype.trigger
        Hls.prototype.trigger = function (event, data) {
          if (event === Hls.Events.FRAG_LOADING && typeof data.frag.sn === 'number') {
            window.firstFragment ??= { sequence: data.frag.sn, parts: this.lowLatencyMode }
          }
          return trigger.apply(this, arguments)
        }
      })
      await viewer.getByRole('button', { name: 'Watch with sound' }).click()
      await viewer.waitForFunction(() => window.firstFragment !== undefined, undefined, { timeout: 5000 })
      assert.deepEqual(await viewer.evaluate(() => window.firstFragment), {
        sequence: Math.max(gaps, 5), parts: gaps > 5,
      })
      await viewer.close()
    }
  } finally {
    await browser?.close()
    await meeting.close()
    await rm(state, { recursive: true, force: true })
  }
})
