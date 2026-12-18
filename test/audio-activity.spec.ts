import { test, expect, type Page } from '@playwright/test'
import { collectAppDiagnostics } from './app-diagnostics.js'
import { createRoom, inbound, join, joinWithMedia, newDeviceContext, open, openCall, SYNTHETIC_MIC, SYNTHETIC_SCREEN, turnOnMicrophone } from './browser.js'
import { listenForMute, muteReadings, muteReport, pressMic, receiverTime } from './mute-listening.js'
import { nativeMicrophoneBrowser } from './native-microphone.js'
import { generateRoomSecret } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { testRelaysFor } from './relays.js'

/** Join the call with the microphone on and no camera. The desktop app draws
 *  a camera caller's trace inside their picture, so the strip's own specs
 *  put nobody on camera there. */
async function joinWithMicrophone(page: Page, url: string, name: string): Promise<void> {
  await open(page, url, name)
  await join(page)
  await openCall(page)
  await turnOnMicrophone(page)
}

/** The microphone card for this device, in the strip or, on desktop with the
 *  camera on, inside this device's own picture. */
const OWN_METER = ':is(#room, #callAudioActivity) [data-audio-signal="mic"]'

test('quiet microphone input moves the live trace without labelling it as speech', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  await context.addInitScript(SYNTHETIC_MIC)
  try {
    const page = await context.newPage()
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    const ownMeter = page.locator(OWN_METER)
    const state = ownMeter.locator('.audioSignalState')
    const trace = ownMeter.locator('.audioEnvelope')
    const setInput = (amplitude: number) => page.evaluate(value => {
      const { gain } = (window as unknown as { __syntheticMic: { gain: GainNode } }).__syntheticMic
      gain.gain.value = value
    }, amplitude)

    await expect(state).toHaveText('Speaking')
    await setInput(0.01)
    await expect(state).toHaveText('Quiet', { timeout: 5000 })
    await expect(ownMeter).not.toHaveAttribute('data-speaking')
    await expect.poll(() => trace.evaluate(path =>
      [...(path.getAttribute('d') ?? '').matchAll(/[ML][\d.]+,([\d.]+)/g)].some(point => Number(point[1]) !== 12),
    )).toBe(true)
    await setInput(0.3)
    await expect(state).toHaveText('Speaking')

    await page.locator('#toggleMic').click()
    await expect(state).toHaveText('Muted')
    await expect(trace).toHaveAttribute('d', 'M0 12H128')
  } finally { await context.close() }
})

test('unmuting delivers the first fresh sound without playing the muted microphone buffer', async ({ browser, baseURL }) => {
  const contexts = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    for (const context of contexts) await context.addInitScript(SYNTHETIC_MIC)
    const [ada, rowan] = await Promise.all(contexts.map(context => context.newPage()))
    const url = await createRoom(ada, baseURL!)
    await joinWithMicrophone(ada, url, 'Ada')
    await joinWithMicrophone(rowan, url, 'Rowan')
    await listenForMute(rowan)
    await expect.poll(async () => (await muteReadings(rowan)).filter(r => r.mask & 1).length).toBeGreaterThan(10)
    const mute = await receiverTime(rowan)
    await pressMic(ada, true)
    await expect(ada.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect.poll(async () => (await receiverTime(rowan)) - mute).toBeGreaterThan(600)
    const unmute = await receiverTime(rowan)
    await pressMic(ada, false)
    await expect(ada.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await expect.poll(async () => (await muteReadings(rowan)).filter(r => r.mask & 8).length).toBeGreaterThan(35)
    const tones = muteReport(await muteReadings(rowan), mute, unmute)
    console.log('Direct mute receiver', JSON.stringify(tones))
    expect(tones).toMatchObject({ mutedWindows: 0, replayedWindows: 0, unexpectedSound: 0, gaps: 0 })
    expect(tones.silenceMs).toBeLessThan(600)
    expect(tones.firstFreshMs).toBeLessThan(500)
    expect(tones.firstWordWindows).toBeGreaterThanOrEqual(10)
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('the noise gate meters local input while the call microphone is off or muted', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  await context.addInitScript(SYNTHETIC_MIC)
  try {
    const page = await context.newPage()
    const url = await createRoom(page, baseURL!)
    await open(page, url, 'Ada')
    await join(page)
    await openCall(page)
    const mic = page.locator('#toggleMic')
    const settings = page.locator('#callAudioActivity').getByRole('button', { name: 'Microphone settings for this call' })
    const dialog = page.getByRole('dialog', { name: 'Microphone & background noise' })
    const inputValue = dialog.locator('#micGateInputValue')
    const capturedTrack = () => page.evaluate(() => {
      const input = (window as unknown as { __syntheticMic?: { stream: MediaStream } }).__syntheticMic
      return input?.stream.getAudioTracks()[0]?.readyState
    })

    await expect(mic).toHaveAttribute('data-on', 'false')
    await settings.click()
    expect(await capturedTrack()).toBeUndefined()
    await dialog.getByRole('button', { name: 'Test microphone' }).click({ timeout: 5000 })
    await expect(inputValue).toHaveText(/^-\d+ dBFS$/)
    await expect(mic).toHaveAttribute('data-on', 'false')
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect.poll(capturedTrack).toBe('ended')

    await mic.click()
    await expect(mic).toHaveAttribute('data-on', 'true')
    await mic.click()
    await expect(mic).toHaveAttribute('data-on', 'false')
    await settings.click()
    await expect(inputValue).toHaveText(/^-\d+ dBFS$/)
    await expect(dialog.getByRole('button', { name: 'Record a soundcheck' })).toBeDisabled()
    await expect(mic).toHaveAttribute('data-on', 'false')
  } finally { await context.close() }
})

test('measured audio stays visible without cameras, with playback muted and with reduced motion', async ({ browser, baseURL }, info) => {
  test.setTimeout(180_000)
  const cameras = info.project.name !== 'chromium-desktop'
  const joinCall = cameras ? joinWithMedia : joinWithMicrophone
  const a = await newDeviceContext(browser, baseURL!)
  const b = await newDeviceContext(browser, baseURL!)
  await a.addInitScript(SYNTHETIC_MIC)
  await b.addInitScript(SYNTHETIC_MIC)
  try {
    const ada = await a.newPage()
    const bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinCall(ada, url, 'Ada')
    await joinCall(bob, url, 'Bob')
    await expect.poll(() => bob.evaluate(inbound).then(stats => stats.audioEnergy), { timeout: 90_000 }).toBeGreaterThan(0)
    const activity = bob.locator('#callAudioActivity')
    const adaMeter = activity.locator('.audioSignal', { has: bob.getByText('Ada', { exact: true }) })
    const ownMeter = activity.locator('[data-audio-signal="mic"]')
    await expect(activity).toBeVisible()
    await expect(adaMeter).toContainText('Speaking')
    await expect(ownMeter).toContainText('You')
    await expect(ownMeter).toContainText('Speaking')
    const micTrace = ownMeter.locator('.audioTrace')
    // A real PCM trace has signed detail in the current block, not a closed RMS envelope.
    await expect.poll(() => micTrace.locator('.audioEnvelope').getAttribute('d')).toMatch(/^M.*L/)
    const trace = (await micTrace.locator('.audioEnvelope').getAttribute('d'))!
    expect(trace).not.toContain('Z')
    expect(trace.split('L').length).toBe(256)
    expect(await micTrace.locator('.audioBaseline').evaluate(el => getComputedStyle(el).stroke)).toBe('rgb(255, 255, 255)')
    const activeInk = await micTrace.evaluate(el => getComputedStyle(el).color)
    expect(activeInk).not.toBe('rgb(255, 255, 255)')
    const activityHeight = (await activity.boundingBox())!.height
    if (cameras) await bob.locator('#toggleCamera').evaluate(el => (el as HTMLButtonElement).click())
    await expect(activity).toBeVisible()
    await bob.locator('#toggleCompanion').evaluate(el => (el as HTMLButtonElement).click())
    await expect(bob.locator('#toggleCompanion')).toHaveAttribute('data-on', 'true')
    await expect(adaMeter).toContainText('Speaking')
    await bob.emulateMedia({ reducedMotion: 'reduce', forcedColors: 'active' })
    await expect(activity.locator('.audioTrace').first()).toBeHidden()
    await expect(activity.locator('.audioLevel').first()).toBeVisible()
    if (await bob.locator('#toggleMic').getAttribute('data-on') === 'true') await bob.locator('#toggleMic').evaluate(el => (el as HTMLButtonElement).click())
    await expect(bob.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect(ownMeter).toContainText('Muted')
    await expect(adaMeter).toContainText('Speaking')
    await bob.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'none' })
    await expect(micTrace).toHaveCSS('color', 'rgb(255, 255, 255)')
    expect((await activity.boundingBox())!.height).toBe(activityHeight)
    if (info.project.name === 'chromium') {
      await bob.setViewportSize({ width: 355, height: 740 })
      await bob.locator('#callChatToggle').click()
      await expect(bob.locator('#chatAudioActivity')).toBeVisible()
      await expect(bob.locator('#chatAudioActivity .audioSignal', { hasText: 'Ada' })).toContainText('Speaking')
      await expect.poll(() => bob.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    }
    await bob.screenshot({ path: info.outputPath('audio-activity.png') })
    await bob.locator('#leaveCall').evaluate(el => (el as HTMLButtonElement).click())
    await expect(activity).toBeHidden()
    await expect(bob.locator('#chatAudioActivity')).toBeHidden()
  } finally { await a.close(); await b.close() }
})

test('scrolled-away mic cards keep their speaking state without drawing a waveform', async ({ browser, baseURL }, info) => {
  const joinCall = info.project.name === 'chromium-desktop' ? joinWithMicrophone : joinWithMedia
  const [listener, caller] = await Promise.all([newDeviceContext(browser, baseURL!), newDeviceContext(browser, baseURL!)])
  try {
    await Promise.all([listener.addInitScript(SYNTHETIC_MIC), caller.addInitScript(SYNTHETIC_MIC)])
    const [ada, bob] = await Promise.all([listener.newPage(), caller.newPage()])
    const url = await createRoom(ada, baseURL!)
    await joinCall(ada, url, 'Ada')
    await joinCall(bob, url, 'Bob')

    const strip = ada.locator('#callAudioActivity')
    const own = strip.locator('[data-audio-signal="mic"]')
    const remote = strip.locator('.audioSignal', { hasText: 'Bob' })
    const ownTrace = own.locator('.audioEnvelope')
    const remoteTrace = remote.locator('.audioEnvelope')
    await expect(ownTrace).toHaveAttribute('d', /^M.*L/)
    await expect(remoteTrace).toHaveAttribute('d', /^M.*L/)

    // Constrain the real scroll strip to one card without adding more clients.
    await strip.evaluate(el => {
      el.style.maxWidth = '9rem'
      el.style.gridAutoFlow = 'column'
      el.style.gridAutoColumns = '9rem'
      el.style.gridTemplateColumns = 'none'
    })
    await expect(remote.locator('.audioSignalState')).toHaveText('Speaking')
    await expect(remoteTrace).toHaveAttribute('d', 'M0 12H128', { timeout: 5_000 })
    await expect(ownTrace).toHaveAttribute('d', /^M.*L/)

    await strip.evaluate(el => { el.scrollLeft = el.scrollWidth })
    await expect(remoteTrace).toHaveAttribute('d', /^M.*L/)
    await expect(ownTrace).toHaveAttribute('d', 'M0 12H128')
    await expect(own.locator('.audioSignalState')).toHaveText('Speaking')
  } finally { await Promise.all([listener.close(), caller.close()]) }
})

test('five callers keep independent microphone traces as speakers change and leave', async ({ playwright, browserName, baseURL }, info) => {
  test.setTimeout(180_000)
  const names = ['Ada', 'Bob', 'Kit', 'Rowan', 'Sam', 'Chat only']
  const fixture = await nativeMicrophoneBrowser(playwright[browserName], info.project.use.launchOptions)
  const pages: Page[] = []
  try {
    for (const _ of names) {
      const context = await newDeviceContext(fixture.browser, baseURL!)
      await context.addInitScript(() => localStorage.setItem('kithmoot.call.micOnJoin', 'off'))
      pages.push(await context.newPage())
    }
    const [ada, bob, kit] = pages
    const url = await createRoom(ada!, baseURL!)
    const strip = ada!.locator('#callAudioActivity')
    const card = (name: string) => strip.locator('.audioSignal').filter({ has: ada!.getByText(name, { exact: true }) })
    const state = (name: string) => card(name).locator('.audioSignalState')
    for (const [index, page] of pages.entries()) {
      await open(page, url, names[index]!)
      await join(page)
      if (index > 0 && index < 5) await expect(page.locator('#callToggle')).toHaveText('Join call')
      if (index < 5) {
        await openCall(page)
        await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
      }
    }

    await expect(strip.locator('.audioSignal')).toHaveCount(5)
    await expect(card('Chat only')).toHaveCount(0)
    await expect(strip.locator('.audioSignalLabel').first()).toHaveText('You')
    await expect(state('Rowan')).toHaveText('Off')
    await expect(state('Sam')).toHaveText('Off')
    const labels = await strip.locator('.audioSignalLabel').allTextContents()

    for (const [index, page] of pages.slice(0, 3).entries()) {
      await page.locator('#toggleMic').click()
      await expect(page.locator('#callAudioActivity [data-audio-signal="mic"] .audioSignalState')).toHaveText('Speaking')
      await expect(state(index === 0 ? 'You' : names[index]!)).toHaveText('Speaking', { timeout: 25_000 })
    }

    for (const name of ['You', 'Bob', 'Kit']) {
      await expect(state(name)).toHaveText('Speaking')
      const trace = card(name).locator('.audioTrace')
      await trace.scrollIntoViewIfNeeded()
      await expect(trace.locator('.audioEnvelope')).toHaveAttribute('d', /^M.*L/)
    }
    await expect(state('Rowan')).toHaveText('Off')
    await expect(state('Sam')).toHaveText('Off')
    await expect(strip.locator('.audioSignalLabel')).toHaveText(labels)
    await strip.screenshot({ path: info.outputPath('five-callers.png') })

    await bob!.locator('#toggleMic').evaluate(el => (el as HTMLButtonElement).click())
    await expect(state('Bob')).toHaveText('Muted', { timeout: 15_000 })
    await expect(card('Bob').locator('.audioEnvelope')).toHaveAttribute('d', 'M0 12H128')
    await expect(state('Kit')).toHaveText('Speaking')
    await expect(state('You')).toHaveText('Speaking')
    await expect(strip.locator('.audioSignalLabel')).toHaveText(labels)
    await bob!.locator('#toggleMic').evaluate(el => (el as HTMLButtonElement).click())
    await expect(state('Bob')).toHaveText('Speaking')
    await kit!.locator('#leaveCall').evaluate(el => (el as HTMLButtonElement).click())
    await expect(card('Kit')).toHaveCount(0, { timeout: 15_000 })
    await expect(strip.locator('.audioSignalLabel')).toHaveText(labels.filter(label => label !== 'Kit'))
  } catch (error) {
    for (const [index, page] of pages.slice(0, 3).entries()) {
      const body = await collectAppDiagnostics(page).catch(() => undefined)
      if (body) await info.attach(`${names[index]} call diagnostics`, { body, contentType: 'application/json' })
    }
    throw error
  } finally {
    await fixture.close()
  }
})

test('the call tile keeps keyboard focus and restores it after microphone settings close', async ({ browser, baseURL }) => {
  const adaDevice = await newDeviceContext(browser, baseURL!)
  const bobDevice = await newDeviceContext(browser, baseURL!)
  await adaDevice.addInitScript(SYNTHETIC_MIC)
  await bobDevice.addInitScript(SYNTHETIC_MIC)
  try {
    const ada = await adaDevice.newPage()
    const bob = await bobDevice.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    await joinWithMedia(bob, url, 'Bob')

    const bobTile = ada.locator('#room .participant[data-name="Bob"]')
    const bobMuteBadge = bobTile.getByTitle('This person has muted their own microphone')
    const microphoneSettings = ada.getByRole('button', { name: 'My microphone settings', exact: true })
    const microphoneDialog = ada.getByRole('dialog', { name: 'Microphone & background noise', exact: true })
    const bobMicrophone = bob.locator('#toggleMic')
    await expect(bobTile).toBeVisible()
    await microphoneSettings.focus()
    await expect(microphoneSettings).toBeFocused()
    await bobMicrophone.evaluate((el: HTMLButtonElement) => el.click())
    await expect(bobMuteBadge).toHaveCount(1)
    await expect(microphoneSettings).toBeFocused()
    await ada.keyboard.press('Enter')
    await expect(microphoneDialog).toBeVisible()

    // The dialog's return target must also survive a roster update while it is open.
    await bobMicrophone.evaluate((el: HTMLButtonElement) => el.click())
    await expect(bobMuteBadge).toHaveCount(0)
    await ada.keyboard.press('Escape')
    await expect(microphoneDialog).toBeHidden()
    await expect(microphoneSettings).toBeFocused()
  } finally {
    await Promise.all([adaDevice.close(), bobDevice.close()])
  }
})

test('the other caller sees Away while the backgrounded participant is still audible', async ({ browser, baseURL }) => {
  const [caller, listener] = await Promise.all([newDeviceContext(browser, baseURL!), newDeviceContext(browser, baseURL!)])
  try {
    await caller.addInitScript(SYNTHETIC_MIC)
    const [ada, bob] = await Promise.all([caller.newPage(), listener.newPage()])
    const url = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), relays: testRelaysFor(baseURL!) ?? [], iceUrls: [] })
    await joinWithMedia(ada, url, 'Ada')
    await open(bob, url, 'Bob')
    await join(bob)
    await openCall(bob)
    const meter = bob.locator('#callSurface .audioSignal:visible', {
      has: bob.locator('.audioSignalLabel').filter({ hasText: /^Ada$/ }),
    })
    const status = meter.locator('.audioSignalState')
    const setHidden = (hidden: boolean) => ada.evaluate(value => {
      Object.defineProperty(document, 'hidden', { configurable: true, value })
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
    const audioEnergy = () => bob.evaluate(inbound).then(stats => stats.audioEnergy)
    await expect(status).toHaveText('Speaking')
    await setHidden(true)
    await expect(status).toHaveText('Away · Speaking')
    const energyWhenAway = await audioEnergy()
    await expect.poll(audioEnergy).toBeGreaterThan(energyWhenAway)
    await setHidden(false)
    await expect(status).toHaveText('Speaking')
  } finally {
    await Promise.all([caller.close(), listener.close()])
  }
})

test('desktop keeps the name and live waveform inside the camera picture', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'desktop camera tile')
  const context = await newDeviceContext(browser, baseURL!)
  await context.addInitScript(SYNTHETIC_MIC)
  try {
    const page = await context.newPage()
    const url = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), relays: testRelaysFor(baseURL!) ?? [], iceUrls: [] })
    await joinWithMedia(page, url, 'Ada')
    const tile = page.locator('#room .participant[data-name="Ada"][data-camera="on"]')
    const name = tile.locator('.name')
    const picture = tile.locator('video.localCameraPreview').first()
    const waveform = tile.locator('.audioSignalInTile')
    await expect(waveform).toBeVisible()
    await expect(waveform.locator('.audioSignalState')).toHaveText('Speaking')
    const [camera, label, meter] = await Promise.all([picture.boundingBox(), name.boundingBox(), waveform.boundingBox()])
    expect(label!.y).toBeGreaterThanOrEqual(camera!.y)
    expect(label!.y + label!.height).toBeLessThan(meter!.y)
    expect(meter!.y + meter!.height).toBeLessThanOrEqual(camera!.y + camera!.height + 1)
    expect(meter!.x).toBeGreaterThanOrEqual(camera!.x - 1)
    expect(meter!.x + meter!.width).toBeLessThanOrEqual(camera!.x + camera!.width + 1)
    await page.screenshot({ path: info.outputPath('desktop-in-tile-waveform.png') })
  } finally {
    await context.close()
  }
})

test('in-call review captures voice, five cameras and sharing alongside chat', async ({ browser, baseURL }, info) => {
  test.skip(!['chromium', 'chromium-desktop'].includes(info.project.name), 'Chromium supplies synthetic camera and display capture')
  test.setTimeout(180_000)
  const people = ['Ada', 'Bob', 'Kit', 'Rowan', 'Sam']
  const contexts = []
  try {
    for (const _ of people) {
      const context = await newDeviceContext(browser, baseURL!, {
        viewport: { width: 1440, height: 900 },
        storageState: { cookies: [], origins: [] },
      })
      await context.addInitScript(SYNTHETIC_MIC)
      contexts.push(context)
    }
    await contexts[1]!.addInitScript(SYNTHETIC_SCREEN)
    const pages = await Promise.all(contexts.map(context => context.newPage()))
    const [ada, bob] = pages
    const url = await createRoom(ada!, baseURL!)
    for (const [index, page] of pages.entries()) {
      await open(page, url, people[index]!)
      await join(page)
      await openCall(page)
    }
    const meter = ada!.locator('#callAudioActivity')
    await expect(meter.locator('.audioSignal')).toHaveCount(5)
    await expect(meter.getByText('Speaking', { exact: true }).first()).toBeVisible()
    await ada!.screenshot({ path: info.outputPath('review-voice.png') })

    for (const page of pages) {
      const camera = page.locator('#toggleCamera')
      await camera.evaluate((el: HTMLButtonElement) => el.click())
      await expect(camera).toHaveAttribute('aria-pressed', 'true')
    }
    const chat = ada!.locator('#callChatToggle')
    await expect(ada!.locator('#room[data-layout]')).toBeVisible()
    if (await chat.isVisible() && await chat.getAttribute('aria-expanded') === 'true') await chat.click()
    await expect.poll(() => ada!.locator('#room video').evaluateAll(videos =>
      videos.filter(el => (el as HTMLVideoElement).videoWidth > 0 && el.getBoundingClientRect().width > 10).length
    ), { timeout: 60_000 }).toBeGreaterThanOrEqual(5)
    await ada!.screenshot({ path: info.outputPath('review-five-video.png') })
    const bobTile = ada!.locator('#room .participant[data-name="Bob"]')
    const pin = bobTile.getByRole('button', { name: 'Pin Bob', exact: true })
    await pin.focus()
    await pin.press('Shift+Tab')
    await expect(pin).not.toBeFocused()
    await ada!.keyboard.press('Tab')
    await expect(pin).toBeFocused()
    await expect(pin).toHaveCSS('outline-style', 'solid')
    await pin.press('Enter')
    await expect(bobTile).toHaveAttribute('data-featured', '')
    await bob!.locator('#toggleCamera').evaluate((el: HTMLButtonElement) => el.click())
    await expect(bobTile).toHaveAttribute('data-camera', 'off')
    await expect(bobTile).toHaveAttribute('data-featured', '')
    await bob!.locator('#toggleCamera').evaluate((el: HTMLButtonElement) => el.click())
    await expect(bobTile).toHaveAttribute('data-camera', 'on')
    await expect(bobTile).toHaveAttribute('data-featured', '')

    await bob!.locator('#toggleScreen').click()
    const expand = ada!.getByRole('button', { name: 'Expand screen share from Bob' })
    await expect(expand).toBeEnabled()
    const screen = ada!.locator('#room[data-layout="share"] video.screenPreview:not(.awaitingFrame)').first()
    await expect.poll(() => screen.evaluate(video => (video as HTMLVideoElement).videoWidth), { timeout: 30_000 }).toBeGreaterThan(0)
    await expect(expand).toBeVisible()
    if (await chat.isVisible() && await chat.getAttribute('aria-expanded') !== 'true') await chat.click()
    await expect(ada!.locator('#chatInput')).toBeVisible()
    await expect(screen).toBeVisible()
    await ada!.screenshot({ path: info.outputPath('review-share-chat.png') })

    const shareStatus = bob!.locator('#deviceControls [data-call-share]')
    await expect(shareStatus).toBeVisible()
    await shareStatus.getByRole('button', { name: 'Stop sharing' }).click()
    await expect(shareStatus).toBeHidden()
    await expect(ada!.getByRole('button', { name: 'Expand screen share from Bob' })).toBeHidden()
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
})
