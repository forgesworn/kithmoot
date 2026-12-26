import { test, expect } from '@playwright/test'
import { inbound, newDeviceContext, openSettings, closeSettings, createRoom, joinWithMedia, openCall, openCallEffects, join } from './browser.js'

/**
 * A remembered call choice survives a reload and is applied the next time
 * the camera starts - see app/src/call-prefs.ts. This is the storage
 * round-trip proven against the real page; effects.spec.ts already proves
 * the effect itself does what its mode says.
 */

test('a background effect choice and its blur strength survive a reload and reapply on the next camera start', async ({ page, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const url = await createRoom(page, baseURL!)
  await joinWithMedia(page, url, 'Ada')

  // Reveal the effect controls, which only exist once a camera is running,
  // and turn the effect off with a blur strength that is not the default.
  await openCallEffects(page, 'Background')
  await page.locator('#effectModes button[data-mode="off"]').click()
  await expect(page.locator('#effectMode')).toHaveText('off')
  await page.locator('#blurStrength').evaluate((el) => {
    const input = el as HTMLInputElement
    input.value = '30'
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })

  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('kithmoot.call.effectMode')))
    .toBe('off')
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('kithmoot.call.blurStrength')))
    .toBe('0.3')

  // A fresh load of the page, same device: no camera running yet, and
  // nothing chosen again.
  await page.reload()
  await join(page)
  await expect(page.locator('#roomArea')).toBeVisible()
  await openCall(page)
  await expect(page.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')

  await page.locator('#toggleCamera').click()
  await expect(page.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')

  // The remembered choice applied itself the moment the camera started,
  // with no interaction with the effect controls this time.
  await expect(page.locator('#effectMode')).toHaveText('off')
  await expect(page.locator('#effectModes button[data-mode="off"]')).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('#blurStrength')).toHaveValue('30')
})

test('a voice preset survives a reload and reapplies the next time the microphone starts', async ({ page, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const url = await createRoom(page, baseURL!)
  await joinWithMedia(page, url, 'Ada')

  await openCallEffects(page, 'Voice')
  await page.locator('#voicePresets button[data-preset="deep"]').click()
  await expect(page.locator('#voiceMode')).toHaveText('deep')
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('kithmoot.call.voicePreset')))
    .toBe('deep')

  await page.reload()
  await join(page)
  await expect(page.locator('#roomArea')).toBeVisible()
  await openCall(page)
  await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', 'false')

  await page.locator('#toggleMic').click()
  await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
  await expect(page.locator('#voiceMode')).toHaveText('deep')
  await expect(page.locator('#voicePresets button[data-preset="deep"]')).toHaveAttribute('aria-checked', 'true')
})

test('your tile opens the live gate and remembers the threshold without muting', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (!constraints?.audio) return original(constraints)
      const context = new AudioContext()
      const tone = context.createOscillator()
      const gain = context.createGain()
      gain.gain.value = .006
      const output = context.createMediaStreamDestination()
      tone.connect(gain).connect(output)
      tone.start()
      const stream = constraints.video ? await original({ video: constraints.video }) : new MediaStream()
      stream.addTrack(output.stream.getAudioTracks()[0]!)
      return stream
    }
  })
  const url = await createRoom(page, baseURL!)
  await joinWithMedia(page, url, 'Ada')
  await openCall(page)

  await page.getByRole('button', { name: 'My microphone settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Microphone & background noise' })
  await expect(settings.getByText('Gate off')).toBeVisible()
  const soundcheck = async () => {
    await settings.getByRole('button', { name: 'Record a soundcheck' }).click()
    const player = settings.locator('#micGateAudio')
    await expect(player).toBeVisible({ timeout: 10_000 })
    return player.evaluate(async (audio: HTMLAudioElement) => {
      const context = new AudioContext()
      try {
        const data = await (await fetch(audio.src)).arrayBuffer()
        const samples = (await context.decodeAudioData(data)).getChannelData(0)
        let sum = 0
        for (const sample of samples) sum += sample * sample
        return Math.sqrt(sum / samples.length)
      } finally { await context.close() }
    })
  }
  const bypassed = await soundcheck()
  expect(bypassed).toBeGreaterThan(.002)
  await settings.getByRole('checkbox', { name: 'Noise gate' }).check()
  await settings.getByRole('slider', { name: 'Threshold' }).fill('-39')
  await expect(settings.locator('#micGateValue')).toHaveText('-39 dBFS')
  await expect(settings.getByText('Gate closed')).toBeVisible()
  await expect(settings.locator('#micGateTrack')).toHaveAttribute('data-enabled', 'true')
  await expect(settings.locator('#micGateInputValue')).toHaveText(/^-\d+ dBFS$/)
  expect(await soundcheck()).toBeLessThan(bypassed * .2)
  await settings.getByRole('button', { name: 'Done' }).click()
  await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', 'true')

  await page.reload()
  await join(page)
  await openCall(page)
  await page.getByRole('button', { name: 'More call controls' }).click()
  await page.getByRole('menuitem', { name: 'My microphone…' }).click()
  await expect(settings.getByRole('checkbox', { name: 'Noise gate' })).toBeChecked()
  await expect(settings.getByRole('slider', { name: 'Threshold' })).toHaveValue('-39')
  await settings.getByRole('button', { name: 'Done' }).click()

  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'More call controls' }).click()
  await page.getByRole('menuitem', { name: 'Room mixer…' }).click()
  const mixer = page.getByRole('dialog', { name: 'Room mixer' })
  await expect(mixer.getByRole('img', { name: /Equaliser curve/ })).toBeVisible()
  expect(await mixer.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await mixer.getByText('Channels', { exact: true }).click()
  await expect(mixer.getByRole('button', { name: 'Mute Whole room in mix' })).toBeEnabled()
})

for (const profile of ['1', '2']) test(`speech priority is on by default, automatically restores only the affected camera (profile ${profile})`, async ({ browser, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium', 'Needs microphone source and receiver reports')
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    for (const device of [a, b]) {
      await device.addInitScript(value => sessionStorage.setItem('kithmoot.callProfile', value), profile)
    }
    const sender = await a.newPage(), listener = await b.newPage()
    const link = await createRoom(sender, baseURL!)
    await openSettings(sender, 'Calls')
    const choice = sender.getByRole('checkbox', { name: 'Prioritise speech' })
    await expect(choice).toBeChecked()
    await closeSettings(sender)
    await joinWithMedia(sender, link, 'Ada')
    await joinWithMedia(listener, link, 'Bob')
    await sender.locator('#toggleScreen').click()
    await expect(sender.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')

    const limits = () => sender.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      const senders = pcs.filter(p => p.connectionState === 'connected').flatMap(pc => pc.getSenders())
      const videos = senders.filter(s => s.track?.kind === 'video')
      const encoding = (share: boolean) => videos.find(s => (s.track?.contentHint === 'detail') === share)?.getParameters().encodings[0]
      return { camera: encoding(false)?.active !== false, cap: encoding(false)?.maxBitrate, screen: encoding(true)?.active !== false,
        both: !!encoding(true) && !!encoding(false),
        mic: senders.some(s => s.track?.kind === 'audio' && s.track.enabled) }
    })
    // Fixed-slot peers can leave the share bitrate at the browser default.
    // Compare that connection's actual budget across the transition.
    await expect.poll(async () => (await limits()).both).toBe(true)
    const initial = await limits()
    expect(initial.mic).toBe(true)
    expect(initial).toMatchObject({ camera: true, screen: true })
    await expect(sender.locator('#speechPauseNote')).toBeHidden()
    // Change only the cumulative loss reported for outgoing audio, and the
    // bandwidth estimate. Actual capture, packet counts, receiver reports and
    // video senders stay live. The link is too small for the camera: speech
    // loses 12% while the camera is sent and 4% without it.
    await sender.evaluate(() => {
      const get = RTCPeerConnection.prototype.getStats
      let lost = 0, seen: number | undefined
      const w = window as unknown as { recover: () => void }
      let recovering = false
      w.recover = () => { recovering = true }
      RTCPeerConnection.prototype.getStats = async function (selector) {
        const stats = await get.call(this, selector)
        const report = new Map(stats)
        for (const [id, s] of report) {
          if (s.type !== 'remote-inbound-rtp' || s.kind !== 'audio') continue
          const sent = report.get(s.localId)?.packetsSent
          const camera = this.getSenders().find(x => x.track?.kind === 'video' && x.track.contentHint !== 'detail')
          if (sent) {
            if (!recovering) lost += (sent - (seen ?? sent)) * (camera?.getParameters().encodings[0]?.active === false ? .04 : .12)
            seen = sent
          }
          report.set(id, { ...s, packetsLost: Math.floor(lost) })
        }
        for (const [id, s] of report) if (s.type === 'candidate-pair') report.set(id, { ...s, availableOutgoingBitrate: 200_000 })
        return report as RTCStatsReport
      }
    })
    await expect.poll(limits, { timeout: 60_000 }).toEqual({ ...initial, camera: false })
    await expect(sender.locator('#speechPauseNote')).toBeVisible()
    await expect(sender.locator('#speechPauseMessage')).toHaveText(/^Camera paused for Bob because audio packets were lost\. Retrying at low quality after at least 10 seconds of clear audio\.$/)
    await expect(sender.getByRole('button', { name: 'Show camera anyway' })).toBeVisible()
    // The share is still moving, so a total across video tracks could pass
    // even if the camera stayed frozen. Follow its negotiated mid instead.
    const cameraMid = await sender.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      return pcs.filter(pc => pc.connectionState === 'connected').flatMap(pc => pc.getTransceivers())
        .find(t => t.sender.track?.kind === 'video' && t.sender.track.contentHint !== 'detail')?.mid
    })
    expect(cameraMid).toBeTruthy()
    const cameraFrames = () => listener.evaluate(async mid => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      let frames = 0
      for (const pc of pcs.filter(p => p.connectionState === 'connected')) {
        const stats = await pc.getStats()
        stats.forEach(r => {
          if (r.type === 'inbound-rtp' && r.kind === 'video' && r.mid === mid) frames += r.framesDecoded ?? 0
        })
      }
      return frames
    }, cameraMid)
    const before = await listener.evaluate(inbound)
    await expect.poll(async () => {
      const now = await listener.evaluate(inbound)
      return now.audioEnergy > before.audioEnergy
    }).toBe(true)
    await sender.evaluate(() => (window as unknown as { recover(): void }).recover())
    // Only the camera steps up. No click, reconnect or change to the stored preference.
    await expect.poll(limits, { timeout: 55_000 }).toEqual({ ...initial, cap: 120_000 })
    await expect(sender.locator('#speechPauseNote')).toBeHidden()
    await expect.poll(limits, { timeout: 55_000 }).toEqual({ ...initial, cap: 300_000 })
    const resumed = await cameraFrames()
    await expect.poll(cameraFrames).toBeGreaterThan(resumed)
    await expect.poll(limits, { timeout: 55_000 }).toEqual(initial)
    await openSettings(sender, 'Calls')
    await expect(choice).toBeChecked()
  } finally { await Promise.all([a.close(), b.close()]) }
})

// A VPN can lose the same few packets on a fast network whatever is sent. The
// camera then stayed at 180 lines or off for most of a two-person call.
test('speech priority gives two people the picture back when cutting it does not help', async ({ browser, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium', 'Needs microphone source and receiver reports')
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    const sender = await a.newPage(), listener = await b.newPage()
    const link = await createRoom(sender, baseURL!)
    await joinWithMedia(sender, link, 'Ada')
    await joinWithMedia(listener, link, 'Bob')
    const camera = () => sender.evaluate(() => {
      const pc = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.find(p => p.connectionState === 'connected')
      const encoding = pc?.getSenders().find(s => s.track?.kind === 'video')?.getParameters().encodings[0]
      return encoding && { active: encoding.active !== false, cap: encoding.maxBitrate }
    })
    await expect.poll(async () => (await camera())?.active).toBe(true)
    const whole = await camera()
    await sender.evaluate(() => {
      const get = RTCPeerConnection.prototype.getStats
      let lost = 0, seen: number | undefined
      RTCPeerConnection.prototype.getStats = async function (selector) {
        const report = new Map(await get.call(this, selector))
        for (const [id, s] of report) {
          if (s.type !== 'remote-inbound-rtp' || s.kind !== 'audio') continue
          const sent = report.get(s.localId)?.packetsSent
          if (sent) { lost += (sent - (seen ?? sent)) * .07; seen = sent }
          report.set(id, { ...s, packetsLost: Math.floor(lost) })
        }
        for (const [id, s] of report) if (s.type === 'candidate-pair') report.set(id, { ...s, availableOutgoingBitrate: 3_000_000 })
        return report as RTCStatsReport
      }
    })
    await expect.poll(async () => (await camera())?.cap, { timeout: 30_000, intervals: [250] }).toBe(120_000)
    await expect.poll(camera, { timeout: 30_000, intervals: [250] }).toEqual(whole)
    // The loss goes on, and the picture is left alone: longer than four reports.
    for (let i = 0; i < 25; i++) {
      await sender.waitForTimeout(1_000)
      expect(await camera()).toEqual(whole)
      await expect(sender.locator('#speechPauseNote')).toBeHidden()
    }
  } finally { await Promise.all([a.close(), b.close()]) }
})

test('speech priority pauses the camera for everyone when the connection cannot carry it', async ({ browser, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium', 'Needs camera encoder targets in the stats')
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    const sender = await a.newPage(), listener = await b.newPage()
    const link = await createRoom(sender, baseURL!)
    await joinWithMedia(sender, link, 'Ada')
    await joinWithMedia(listener, link, 'Bob')
    const camera = () => sender.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      const senders = pcs.filter(p => p.connectionState === 'connected').flatMap(pc => pc.getSenders())
      const video = senders.filter(s => s.track?.kind === 'video')
      return video.length ? video.every(s => s.getParameters().encodings[0]?.active !== false) : null
    })
    await expect.poll(camera).toBe(true)
    await expect(sender.locator('#speechPauseNote')).toBeHidden()
    // Report only the camera encoder's target as held at its 30 kbit/s floor, as
    // the bandwidth estimate does on a weak uplink. Everything else stays real,
    // and the real camera goes on sending well over twice that.
    await sender.evaluate(() => {
      const get = RTCPeerConnection.prototype.getStats
      RTCPeerConnection.prototype.getStats = async function (selector) {
        const report = new Map(await get.call(this, selector))
        for (const [id, s] of report) if (s.type === 'outbound-rtp' && s.kind === 'video') report.set(id, { ...s, targetBitrate: 30_000 })
        return report as RTCStatsReport
      }
    })
    await expect.poll(camera, { timeout: 25_000 }).toBe(false)
    const message = /^Camera paused for Bob because the upload was congested\. Retrying at low quality after at least 10 seconds of clear audio\.$/
    await expect(sender.locator('#speechPauseMessage')).toHaveText(message)
    // Muted, there is no speech to protect: the camera goes out and the note goes.
    await sender.locator('#toggleMic').click()
    await expect(sender.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect.poll(camera, { timeout: 10_000 }).toBe(true)
    await expect(sender.locator('#speechPauseNote')).toBeHidden()
    // Unmuted, it is paused again at once, and said so.
    await sender.locator('#toggleMic').click()
    await expect(sender.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await expect.poll(camera, { timeout: 10_000 }).toBe(false)
    await expect(sender.locator('#speechPauseMessage')).toHaveText(message)
    await sender.getByRole('button', { name: 'Show camera anyway' }).click()
    await expect.poll(camera, { timeout: 15_000 }).toBe(true)
    await expect(sender.locator('#speechPauseNote')).toBeHidden()
    // The stats still say the floor, and nothing pauses it again in this call:
    // longer than the rule needs to fire.
    await sender.waitForTimeout(12_000)
    expect(await camera()).toBe(true)
    await expect(sender.locator('#speechPauseNote')).toBeHidden()
  } finally { await Promise.all([a.close(), b.close()]) }
})
