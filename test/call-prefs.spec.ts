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
  await expect(mixer.getByRole('img', { name: /Combined frequency response/ })).toBeVisible()
  expect(await mixer.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await mixer.getByText('Channels', { exact: true }).click()
  await expect(mixer.getByRole('button', { name: 'Mute Whole room in mix' })).toBeEnabled()
})

for (const profile of ['1', '2']) test(`speech priority lowers only camera quality and recovers on the same call (profile ${profile})`, async ({ browser, baseURL, browserName }) => {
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
    await expect(choice).not.toBeChecked()
    await choice.check()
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
      return { camera: encoding(false)?.maxBitrate ?? null, screen: encoding(true)?.maxBitrate ?? null,
        both: !!encoding(true) && !!encoding(false),
        mic: senders.some(s => s.track?.kind === 'audio' && s.track.enabled) }
    })
    // Fixed-slot peers can leave the share bitrate at the browser default.
    // Compare that connection's actual budget across the transition.
    await expect.poll(async () => (await limits()).both).toBe(true)
    const initial = await limits()
    expect(initial.mic).toBe(true)
    expect(initial.camera).toBeNull()
    // Model a camera whose size is missing on the first settings read when
    // speech priority kicks in. Keep capture and encoders live and change
    // only the loss counter in the receiver reports.
    await sender.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      const camera = pcs.filter(pc => pc.connectionState === 'connected').flatMap(pc => pc.getSenders())
        .find(s => s.track?.kind === 'video' && s.track.contentHint !== 'detail')!.track!
      const settings = camera.getSettings.bind(camera)
      camera.getSettings = () => {
        camera.getSettings = settings
        return {}
      }
      const get = RTCPeerConnection.prototype.getStats
      let lost = 0
      const w = window as unknown as { recover: () => void }
      let recovering = false
      w.recover = () => { recovering = true }
      RTCPeerConnection.prototype.getStats = async function (selector) {
        const stats = await get.call(this, selector)
        const report = new Map(stats)
        for (const [id, s] of report) {
          if (s.type !== 'remote-inbound-rtp' || s.kind !== 'audio') continue
          const sent = report.get(s.localId)?.packetsSent
          if (!recovering && sent) lost = Math.floor(sent * .12)
          report.set(id, { ...s, packetsLost: lost })
        }
        return report as RTCStatsReport
      }
    })
    await expect.poll(limits, { timeout: 45_000 }).toEqual({ ...initial, camera: 180_000 })
    const cameraHeight = () => sender.evaluate(async () => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      const camera = pcs.filter(pc => pc.connectionState === 'connected').flatMap(pc => pc.getSenders())
        .find(s => s.track?.kind === 'video' && s.track.contentHint !== 'detail')
      if (!camera) return undefined
      return [...(await camera.getStats()).values()].find(s => s.type === 'outbound-rtp' && s.kind === 'video')?.frameHeight
    })
    await expect.poll(cameraHeight).toBeLessThanOrEqual(180)
    const before = await listener.evaluate(inbound)
    await expect.poll(async () => {
      const now = await listener.evaluate(inbound)
      return now.videoStreams >= 2 && now.framesDecoded > before.framesDecoded && now.audioEnergy > before.audioEnergy
    }).toBe(true)
    await sender.evaluate(() => (window as unknown as { recover(): void }).recover())
    // Five distinct RTCP reports can take over 30 seconds in Chromium.
    await expect.poll(limits, { timeout: 60_000 }).toEqual(initial)
    await expect.poll(cameraHeight).toBeGreaterThan(180)
    await openSettings(sender, 'Calls')
    await expect(choice).toBeChecked()
  } finally { await Promise.all([a.close(), b.close()]) }
})
