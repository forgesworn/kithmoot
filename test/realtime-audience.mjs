// Opt-in on loopback only. Production compositor and mixer, generated
// presenter grants and sources, browser decoders plus optional HTTP load.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { disposableCertificate } from '../dist/test/programme-certificate.js'
import { createProgrammeIngress } from '../dist/src/programme-ingress.js'
import { publishProgramme } from '../dist/src/programme-publisher.js'
import { audienceQuality, measureViewers, playbackContinuity, screenChangeTiming, screenRounds } from './realtime-viewers.mjs'
import { rehearseStage } from '../experiments/meeting-audience/stage-rehearsal.mjs'

export async function watchStage(browser, page, clients, viewers, mark, ingressPort = 0) {
  const cohorts = viewers.cohorts.map(c => c.players)
  const players = cohorts.reduce((sum, n) => sum + n, 0)
  const destination = 'UC' + 'g'.repeat(22)
  let endedAt, publications = 0, report
  const direct = viewers.ingest === 'whip'
  await rehearseStage(browser, direct ? undefined : await disposableCertificate(), async (publisher, audience) => {
    const end = () => {
      endedAt ??= performance.now()
      audience.end()
    }
    let ingress, receiver, url = '', ticket = '', removed
    const whip = publisher.whip
    assert.equal(!!whip, direct)
    try {
      if (whip) {
        await page.exposeFunction('offerProgramme', async (name, sdp) => {
          const answer = await whip.offer(name, sdp)
          if (name === 'full') publications++
          return answer
        })
        await page.exposeFunction('endProgramme', async () => {
          end()
          removed = await whip.close()
        })
      } else {
        ingress = createProgrammeIngress({ origin: new URL(page.url()).origin, destination,
          async publish(input, mimeType, signal) {
            publications++
            signal.addEventListener('abort', end, { once: true })
            try { await publishProgramme(input, { ...publisher, mimeType, signal, keyframeSeconds: viewers.keyframeSeconds }) }
            finally { end() }
          } })
        receiver = createServer((_, response) => response.writeHead(404).end())
        receiver.on('upgrade', ingress.upgrade)
        await once(receiver.listen(ingressPort, '127.0.0.1'), 'listening')
        url = 'ws://127.0.0.1:' + receiver.address().port + '/programme'
        ticket = ingress.issueTicket()
      }
      mark('producerStart')
      const points = await page.evaluate(async options => {
        const { produce } = await import('/programme.mjs')
        window.feed = await produce(window.realtimeFixture.programmeInputs(), options)
        return window.feed.points
      }, { clients, destination, url, ticket, whip: direct, low: viewers.saveData > 0, saveDataFps: viewers.saveDataFps, fullKbps: viewers.fullKbps })
      assert.equal(points.length, clients.length)
      if (viewers.warmupMs) await delay(viewers.warmupMs)
      mark('joining')
      await audience.watch(points)
      const scenes = []
      const observe = async screen => {
        // One monotonic clock covers the producer command and all player
        // replies, even when their browsers run on different machines.
        const requested = performance.now()
        if (screen !== -1) await page.evaluate(value => window.feed.select(value), screen)
        const samples = await audience.forwarded(points, screen, requested)
        assert.equal(samples.length, players)
        if (scenes.length) samples.forEach((sample, i) => assert(sample.time > scenes.at(-1)[i].time))
        scenes.push(samples)
      }
      await observe(-1)
      mark('everyoneReady')
      const starts = audience.startStats?.()
      if (starts) {
        assert.equal(starts.accepted, players)
        assert.equal(starts.refused, 0)
      }
      const joins = await audience.joins()
      const { sampleSeconds } = viewers
      const segments = Number(process.env.KITHMOOT_AUDIENCE_SEGMENTS ?? 7)
      const rounds = []
      const showScreens = async () => {
        const start = performance.now()
        for (const offset of screenRounds(sampleSeconds)) {
          const wait = start + offset * 1000 - performance.now()
          if (wait > 0) await delay(wait)
          rounds.push(Math.round(performance.now() - start))
          await observe(0)
          await observe(1)
        }
      }
      const windows = await measureViewers(audience.sample,
        () => audience.load(showScreens, segments), sampleSeconds * 1000,
        samples => viewers.onContinuity?.(playbackContinuity(cohorts, samples)))
      const playback = await audience.stopSampling()
      const traffic = audience.traffic()
      await audience.pause()
      assert.equal(endedAt, undefined)
      mark('withdrawal')
      const start = performance.now()
      await page.evaluate(() => window.feed.withdraw())
      const clearedAt = await audience.checkEnd()
      mark('cleanup')
      assert(endedAt >= start && endedAt <= clearedAt)
      assert.equal(publications, 1)
      if (whip) assert.equal(removed, viewers.saveData ? 2 : 1)
      report = { publications, ...(whip && { withdrawnWhipSessions: removed }), players, cohorts, sampleSeconds, roundStartsMs: rounds, windows, quality: audienceQuality(joins, playback), joinMs: viewers.joinMs, joinBatch: viewers.joinMs ? viewers.batch : players,
        additionalHttpReaders: Number(process.env.KITHMOOT_AUDIENCE_HTTP_READERS ?? 0),
        starts, traffic,
        screenChanges: scenes.slice(1).map(samples => screenChangeTiming(samples, players)),
        scenes, joins, playback, segments: process.env.KITHMOOT_AUDIENCE_HTTP_READERS ? segments : 0, receiverStopMs: Math.round(endedAt - start), clearedMs: Math.round(clearedAt - start) }
    } finally {
      await page.evaluate(() => window.feed?.close()).catch(() => {})
      await whip?.close()
      await ingress?.close()
      if (receiver) await new Promise(resolve => receiver.close(resolve))
    }
  }, viewers)
  return report
}
