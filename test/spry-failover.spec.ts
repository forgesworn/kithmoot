import { test, expect, type Page } from '@playwright/test'
import type { CallRelay, CallRelayLogin } from '../app/src/call-relay.js'
import { syntheticSource } from './browser-protected-share-fixture.js'
import { chooseCallMore, closeSettings, createRoom, joinWithMedia, newDeviceContext, openCallSettings, SYNTHETIC_MIC } from './browser.js'
import { listenForMute, muteReadings, muteReport, pressMic, receiverTime } from './mute-listening.js'
import { mediaFailureSnapshot } from './performance-sample.js'

const api = 'http://127.0.0.1:' + (process.env.E2E_SPRY_FAILOVER_PORT ?? 7797)
type Profile = CallRelay & { standby: CallRelayLogin }
type FixtureStats = { binarySha256: string; connections: [number, number] }

async function fixture<T>(path: string, method = 'GET'): Promise<T> {
  const response = await fetch(api + path, { method })
  expect(response.ok, 'local Spry fixture ' + path).toBe(true)
  return response.json() as Promise<T>
}

async function saveApprovedRelays(page: Page, profile: Profile): Promise<void> {
  await openCallSettings(page, 'Relay server')
  await page.getByLabel('Connection file', { exact: true }).setInputFiles({
    name: 'synthetic-spry-relays.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(profile)),
  })
  await expect(page.locator('#callRelayStatus')).toContainText('File imported')
  await expect(page.getByLabel('Addresses', { exact: true })).toHaveValue(profile.urls.join(', '))
  await expect(page.getByLabel('Standby addresses', { exact: true })).toHaveValue(profile.standby.urls.join(', '))
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.locator('#callRelayStatus')).toContainText('Saved.')
  await closeSettings(page)
}

async function selectedMedia(page: Page, login: CallRelayLogin) {
  return page.evaluate(async expected => {
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
    for (let index = pcs.length - 1; index >= 0; index--) {
      const pc = pcs[index]
      if (pc.connectionState !== 'connected') continue
      const config = pc.getConfiguration()
      const [server, extra] = config.iceServers ?? []
      if (config.iceTransportPolicy !== 'relay' || !server || extra ||
          [server.urls].flat().join(',') !== expected.urls.join(',') ||
          server.username !== expected.username || server.credential !== expected.credential) continue
      const stats = await pc.getStats()
      const transport = [...stats.values()].find(stat => stat.type === 'transport' && stat.selectedCandidatePairId)
      const pair = transport && stats.get(transport.selectedCandidatePairId)
      if (pair?.state !== 'succeeded' || !pair.nominated) continue
      const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId)
      if (local?.candidateType !== 'relay' || remote?.candidateType !== 'relay' ||
          local.relayProtocol !== 'tls' || !expected.urls.includes(local.url)) continue
      let frames = 0, audioEnergy = 0
      const streams: string[] = []
      for (const stat of stats.values()) {
        if (stat.type !== 'inbound-rtp') continue
        streams.push(stat.id)
        if (stat.kind === 'video') frames += stat.framesDecoded ?? 0
        if (stat.kind === 'audio') audioEnergy += stat.totalAudioEnergy ?? 0
      }
      return { connection: index, allocation: local.url + '/' + local.address + ':' + local.port, epoch: index + '/' + streams.sort().join('/'), frames, audioEnergy }
    }
    return undefined
  }, login)
}

// Only this fixture has exactly one audio stream in each direction. Keep
// identifiers in memory so a replacement cannot look like a counter jump.
async function audioSample(page: Page, sending: boolean) {
  return page.evaluate(async sending => {
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
    const peers = pcs.filter(pc => pc.connectionState === 'connected')
    if (peers.length !== 1) return
    const report = await peers[0].getStats()
    const streams = [...report.values()].filter(r => r.kind === 'audio' &&
      r.type === (sending ? 'outbound-rtp' : 'inbound-rtp'))
    if (streams.length !== 1) return
    const [r] = streams
    const source = sending ? report.get(r.mediaSourceId) : r
    return {
      series: pcs.indexOf(peers[0]) + '/' + r.id + '/' + r.mediaSourceId,
      energy: source?.totalAudioEnergy as number | undefined,
      packets: (sending ? r.packetsSent : r.packetsReceived) as number,
      emitted: r.jitterBufferEmittedCount as number | undefined,
      delay: r.jitterBufferDelay as number | undefined,
    }
  }, sending)
}

// Sample through the first observed audio and video advance. Silence is
// packetised too, so only the listening worklet can confirm the first word.
async function unmuteSample(sender: Page, listener: Page) {
  return Promise.all([audioSample(sender, true), audioSample(listener, false)])
}

type Sample = Awaited<ReturnType<typeof unmuteSample>>
function audioProgress([s0, r0]: Sample, [s1, r1]: Sample, elapsedMs: number) {
  if (!s0 || !s1 || !r0 || !r1 || s0.series !== s1.series || r0.series !== r1.series ||
      s1.packets < s0.packets || r1.packets < r0.packets) return null
  const bufferMs = r0.emitted !== undefined && r1.emitted !== undefined && r1.emitted > r0.emitted &&
    r0.delay !== undefined && r1.delay !== undefined && r1.delay >= r0.delay
    ? Math.round(1000 * (r1.delay - r0.delay) / (r1.emitted - r0.emitted)) : null
  return {
    elapsedMs, sent: s1.packets - s0.packets, received: r1.packets - r0.packets, bufferMs,
    sourceAdvanced: s0.energy !== undefined && s1.energy !== undefined ? s1.energy > s0.energy : null,
  }
}

async function waitForMedia(page: Page, login: CallRelayLogin, since: number, audio: boolean, stage: string) {
  let baseline: Awaited<ReturnType<typeof selectedMedia>>
  let allocation = ''
  let videoMs: number | undefined
  let audioMs: number | undefined
  await expect.poll(async () => {
    const sample = await selectedMedia(page, login)
    if (!sample) return { selectedRelay: false, freshVideo: false, freshAudio: false }
    if (!baseline || sample.epoch !== baseline.epoch || sample.allocation !== baseline.allocation) {
      baseline = sample
      allocation = sample.allocation
      videoMs = undefined
      audioMs = undefined
    }
    if (videoMs === undefined && sample.frames > baseline.frames + 2) videoMs = Math.ceil(performance.now() - since)
    if (audio && audioMs === undefined && sample.audioEnergy > baseline.audioEnergy) audioMs = Math.ceil(performance.now() - since)
    return {
      selectedRelay: true,
      freshVideo: videoMs !== undefined,
      freshAudio: audioMs !== undefined,
    }
  }, { timeout: 50_000, intervals: [100, 200, 300], message: stage }).toMatchObject({
    selectedRelay: true,
    freshVideo: true,
    ...(audio ? { freshAudio: true } : {}),
  })
  return { allocation, videoMs, audioMs, connection: baseline!.connection }
}

// A few packets immediately after selection can hide a sender that goes
// silent a second later. Count only consecutive intervals on the same
// allocation and inbound streams. Both directions must advance together.
async function sustainedMedia(pages: Page[], profiles: Profile[]): Promise<number> {
  let before: Awaited<ReturnType<typeof selectedMedia>>[] = []
  let intervals = 0
  const started = performance.now()
  await expect.poll(async () => {
    const after = await Promise.all(pages.map((page, i) => selectedMedia(page, profiles[i].standby)))
    const advancing = after.every((next, i) => {
      const prev = before[i]
      return next && prev && next.allocation === prev.allocation && next.epoch === prev.epoch &&
        next.frames > prev.frames && next.audioEnergy > prev.audioEnergy
    })
    before = after
    intervals = advancing ? intervals + 1 : 0
    return intervals
  }, { intervals: [1000], timeout: 35_000, message: 'Both standby receivers keep hearing speech and seeing video' }).toBe(10)
  return Math.ceil(performance.now() - started)
}

async function expectMutedVideo(page: Page, login: CallRelayLogin): Promise<void> {
  type MediaSample = NonNullable<Awaited<ReturnType<typeof selectedMedia>>>
  let baseline: (MediaSample & { observedAt: number }) | undefined
  await expect.poll(async () => {
    const sample = await selectedMedia(page, login)
    if (!sample) {
      baseline = undefined
      return false
    }
    const now = performance.now()
    // Peer replacement can change the allocation or restart the inbound counters.
    if (!baseline || sample.allocation !== baseline.allocation || sample.epoch !== baseline.epoch) {
      baseline = { ...sample, observedAt: now }
      return false
    }
    expect(sample.audioEnergy, 'Rowan receives no microphone audio while Ada is muted').toBe(baseline.audioEnergy)
    return now - baseline.observedAt >= 500 && sample.frames > baseline.frames + 2
  }, {
    timeout: 50_000,
    intervals: [100, 200, 300],
    message: 'Rowan receives fresh standby video while Ada stays muted',
  }).toBe(true)
}

async function freshCamera(page: Page) {
  const camera = page.locator('#room .participant[data-self="false"] video:not(.screenPreview)').first()
  const frames = () => camera.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames)
  const before = await frames()
  await expect.poll(frames, { message: 'Remote camera keeps advancing independently of the share' }).toBeGreaterThan(before + 2)
}

async function chat(sender: Page, receiver: Page, message: string): Promise<void> {
  await sender.locator('#chatInput').fill(message)
  await sender.locator('#chatInput').press('Enter')
  await expect(receiver.locator('#chatLog')).toContainText(message)
}

async function startProtectedShare(sender: Page): Promise<void> {
  const pending = sender.waitForEvent('popup')
  await chooseCallMore(sender, 'Share with redaction')
  const popup = await pending
  await syntheticSource(popup)
  // This check isolates microphone mute from the separate share-audio control.
  await popup.evaluate(() => {
    const { raw } = window as unknown as { raw: MediaStream }
    for (const track of raw.getAudioTracks()) raw.removeTrack(track)
  })
  await popup.getByRole('button', { name: 'Choose a window or tab' }).click()
  await popup.getByRole('button', { name: 'Hide a region', exact: true }).click()
  await popup.getByRole('button', { name: 'Start protected sharing' }).click()
  await expect(sender.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
}

async function expectProtectedShare(receiver: Page): Promise<void> {
  const remote = receiver.locator('video.screenPreview').first()
  await expect(remote).toBeVisible()
  const before = await remote.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames)
  await expect.poll(() => remote.evaluate((video: HTMLVideoElement, before) => {
    if (!video.videoWidth || video.getVideoPlaybackQuality().totalVideoFrames <= before + 2) return false
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 18
    const context = canvas.getContext('2d')!
    context.drawImage(video, 0, 0, 32, 18)
    return context.getImageData(2, 2, 1, 1).data[1] > 130 && context.getImageData(16, 9, 1, 1).data[0] < 80
  }, before), { message: 'fresh remote share frames must show permitted green pixels and keep the red marker masked' }).toBe(true)
}

// Give the other device time to offer while a local offer is outstanding.
// This reproduces the crossed joins that preceded the silent sender. Keep
// all SDP, media tracks and counters native, including on replacement.
function delayOpeningOffers() {
  const original: (description?: RTCLocalSessionDescriptionInit) => Promise<void> = RTCPeerConnection.prototype.setLocalDescription
  let remaining = 2
  RTCPeerConnection.prototype.setLocalDescription = async function (description) {
    await original.call(this, description)
    if (description?.type === 'offer' && remaining > 0) {
      remaining--
      await new Promise(resolve => setTimeout(resolve, 240))
    }
  }
}

for (const delayed of [false, true]) for (const fault of ['stop', 'blackhole'] as const) {
  const timing = delayed ? ' with delayed opening offers' : ''
  test('same-room relay-only call recovers through an approved Spry standby after ' + fault + timing, async ({ browser, baseURL }) => {
    await fixture('/reset', 'POST')
    const profiles = await Promise.all([0, 1].map(index => fixture<Profile>('/login/' + index)))
    const logins = profiles.flatMap(({ username, standby }) => [username, standby.username])
    expect(new Set(logins).size).toBe(4)
    const contexts = await Promise.all(profiles.map(() => newDeviceContext(browser, baseURL!, { serviceWorkers: 'block' })))
    const denied = new Set<string>()
    let pages: Page[] = []
    try {
      for (const context of contexts) {
        await context.route('**/*', route => {
          const url = new URL(route.request().url())
          if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
            denied.add(url.origin)
            return route.abort('blockedbyclient')
          }
          return route.continue()
        })
        await context.routeWebSocket(/.*/, socket => {
          const url = new URL(socket.url())
          if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) socket.connectToServer()
          else { denied.add(url.origin); socket.close() }
        })
        await context.addInitScript(SYNTHETIC_MIC)
        if (delayed) await context.addInitScript(delayOpeningOffers)
        await context.addInitScript(() => {
          localStorage.setItem('kithmoot.hide-ip.v1', '1')
          localStorage.setItem('kithmoot.profiles.enabled', 'false')
        })
      }
      const [ada, rowan] = await Promise.all(contexts.map(context => context.newPage()))
      pages = [ada, rowan]
      const names = ['Ada', 'Rowan']
      await Promise.all(pages.map(page => page.goto(baseURL!)))
      await Promise.all(pages.map((page, index) => saveApprovedRelays(page, profiles[index])))
      expect((await fixture<FixtureStats>('/stats')).connections).toEqual([0, 0])
      const link = await createRoom(ada, baseURL!)
      await joinWithMedia(ada, link, 'Ada')
      await joinWithMedia(rowan, link, 'Rowan')
      await listenForMute(ada)
      const primary = await Promise.all(pages.map((page, index) =>
        waitForMedia(page, profiles[index], performance.now(), true,
          `${names[index]} receives media on the primary relay`)))
      const pageStarts = await Promise.all(pages.map(page => page.evaluate(() => performance.timeOrigin)))
      const roomLinks = await Promise.all(pages.map(page => page.locator('#shareUrl').inputValue()))
      for (const roomLink of roomLinks) {
        const payload = Buffer.from(roomLink.split('#')[1], 'base64url').toString()
        for (const { urls, credential } of profiles.flatMap(profile => [profile, profile.standby])) {
          expect(payload.includes(credential) || payload.includes(urls[0]), 'room link contains a device relay login').toBe(false)
        }
      }
      // Listen in the continuously speaking direction too. Queued audio
      // can advance the receiver's energy counter after the outage.
      await expect.poll(async () => (await muteReadings(ada)).filter(r => r.mask & 1).length).toBeGreaterThan(10)
      await startProtectedShare(ada)
      await expectProtectedShare(rowan)
      if (fault === 'stop') {
        // A brief interruption must clear on the existing allocations.
        await fixture('/brief', 'POST')
        const resumed = await Promise.all(pages.map((page, index) =>
          waitForMedia(page, profiles[index], performance.now(), true, 'Primary survives a brief interruption')))
        expect(resumed.map(r => r.allocation)).toEqual(primary.map(r => r.allocation))
      }
      const muted = fault === 'blackhole'
      let mute = 0, unmute = 0
      if (muted) {
        await listenForMute(rowan)
        await expect.poll(async () => (await muteReadings(rowan)).filter(r => r.mask & 1).length).toBeGreaterThan(10)
        if (delayed) await fixture('/queue', 'POST')
        mute = await receiverTime(rowan)
        await pressMic(ada, true)
        await expect(ada.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
        // The primary still has packets in flight. Measure their tail before
        // requiring stable silence. Keep the standby check strict from selection.
        await expect.poll(async () => {
          const samples = await muteReadings(rowan)
          return muteReport(samples, mute, samples.at(-1)!.end).silenceMs
        }).toBeDefined()
        await Promise.all([
          freshCamera(rowan), expectProtectedShare(rowan),
          waitForMedia(ada, profiles[0], performance.now(), true, 'Rowan remains audible while Ada is muted'),
        ])
      }
      expect((await fixture<FixtureStats>('/stats')).connections[1]).toBe(0)

      const cut = await receiverTime(ada)
      const failedAt = performance.now()
      await fixture('/' + fault, 'POST')
      await rowan.evaluate(() => {
        const { ctx, osc } = (window as unknown as { __syntheticMic: { ctx: AudioContext; osc: OscillatorNode } }).__syntheticMic
        osc.frequency.setValueAtTime(2150, ctx.currentTime)
      })
      const recovered = Promise.all(pages.map((page, index) =>
        waitForMedia(page, profiles[index].standby, failedAt, !muted || index === 0,
          `${names[index]} receives media on the standby relay after ${fault}`)))
      const chatDuringOutage = chat(ada, rowan, 'Chat continues during a Spry outage')
      const [standby] = await Promise.all([recovered, chatDuringOutage])
      for (const [index, result] of standby.entries()) expect(result.allocation).not.toBe(primary[index].allocation)
      const stats = await fixture<FixtureStats>('/stats')
      expect(stats.connections[1]).toBeGreaterThanOrEqual(2)
      await expectProtectedShare(rowan)
      let unmuteAudioMs: number | undefined
      let progress: ReturnType<typeof audioProgress> | undefined
      if (muted) {
        await expect(ada.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
        expect(await ada.evaluate(() =>
          (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
            .filter(pc => pc.connectionState === 'connected')
            .every(pc => pc.getSenders().every(({ track }) => track?.kind !== 'audio' || !track.enabled)),
        )).toBe(true)
        await expectMutedVideo(rowan, profiles[1].standby)
        await freshCamera(rowan)
        // A replacement peer starts on standby without the old backlog.
        // On the original peer the muted microphone must stop encoding.
        // Chromium reports a working pair as in progress while a check is out,
        // so one reading can miss it.
        let switched: Awaited<ReturnType<typeof selectedMedia>>
        await expect.poll(async () => (switched = await selectedMedia(ada, profiles[0].standby)) !== undefined,
          { message: 'Ada is on the standby relay' }).toBe(true)
        if (switched?.connection === primary[0].connection) {
          expect(await ada.evaluate(index => {
            const pc = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs[index]
            return pc.getSenders().filter(s => s.track?.kind === 'audio')
              .map(sender => sender.getParameters().encodings.map(e => e.active))
          }, switched.connection)).toEqual([[false]])
        }
        const before = await unmuteSample(ada, rowan)
        unmute = await receiverTime(rowan)
        const unmutedAt = performance.now()
        await pressMic(ada, false)
        await expect(ada.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
        unmuteAudioMs = (await waitForMedia(rowan, profiles[1].standby, unmutedAt, true, 'Rowan receives audio and video after Ada unmutes')).audioMs
        const after = await unmuteSample(ada, rowan)
        progress = audioProgress(before, after, Math.ceil(performance.now() - unmutedAt))
      }
      const sustainedMs = await sustainedMedia(pages, profiles)
      const fresh = (await muteReadings(ada)).filter(r => r.end > cut && (r.mask & 4))
      expect(fresh.length, 'Ada hears the new sound from Rowan on standby').toBeGreaterThan(400)
      const outageToSoundMs = Math.round(fresh[0]!.end - cut)
      const tones = muted ? muteReport(await muteReadings(rowan), mute, unmute) : undefined
      if (tones) {
        console.log('Mute receiver', JSON.stringify(tones))
        expect(tones).toMatchObject({ mutedWindows: 0, replayedWindows: 0, unexpectedSound: 0, gaps: 0 })
        expect(tones.before).toBeGreaterThan(10)
        expect(tones.silenceMs).toBeLessThan(1000)
        // Report playout latency separately from the privacy and first-word
        // checks. Chromium can retain a long jitter buffer after a TCP stall.
        if (tones.firstFreshMs !== null && tones.firstFreshMs >= 500) {
          test.info().annotations.push({ type: 'slow unmute', description: tones.firstFreshMs + ' ms' })
        }
        expect(tones.firstFreshMs).not.toBeNull()
        expect(tones.firstWordWindows).toBeGreaterThanOrEqual(10)
        expect(tones.followingWindows).toBeGreaterThan(400)
        expect(tones.heardThroughMs).toBeGreaterThan(10_000)
        await freshCamera(rowan)
      }
      const connections = await Promise.all(pages.map(page => page.evaluate(() =>
        (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length)))
      await expectProtectedShare(rowan)
      await chat(rowan, ada, 'Same room after automatic recovery')
      for (const [index, page] of pages.entries()) {
        await expect(page.locator('#roomArea')).toBeVisible()
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(pageStarts[index])
        expect(await page.locator('#shareUrl').inputValue()).toBe(roomLinks[index])
        const profile = profiles[index]
        expect(await page.evaluate(approved =>
          (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.every(pc => {
            const config = pc.getConfiguration()
            const [server, extra] = config.iceServers ?? []
            return config.iceTransportPolicy === 'relay' && !!server && !extra && approved.some(login =>
              [server.urls].flat().join(',') === login.urls.join(',') &&
              server.username === login.username && server.credential === login.credential)
          }), [profile, profile.standby])).toBe(true)
      }
      expect([...denied]).toEqual([])
      const recovery = standby.map(({ audioMs, videoMs }) => ({ audioMs, videoMs }))
      const evidence = { fault, delayed, connections, outageToSoundMs, spryBinarySha256: stats.binarySha256, recovery, muteDuringOutage: muted, tones, progress, unmuteAudioMs, sustainedMs }
      await test.info().attach('spry-failover', { contentType: 'application/json', body: JSON.stringify(evidence) })
      console.log('Local Spry failover', JSON.stringify(evidence))
    } catch (error) {
      if (pages.length) {
        // Two readings distinguish a live microphone from a stationary RTP stream.
        const before = await mediaFailureSnapshot(pages)
        await new Promise(resolve => setTimeout(resolve, 500))
        const after = await mediaFailureSnapshot(pages)
        console.log('Spry failover media on failure', JSON.stringify({ fault, before, after }))
      }
      throw error
    } finally {
      await Promise.all(contexts.map(context => context.close()))
    }
  })
}
