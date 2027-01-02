import { expect, test, type Page } from '@playwright/test'
import { SYNTHETIC_MIC, chooseCallMore, closeSettings, createRoom, expectToSeeAndHear, inbound, join, newDeviceContext, open, openCall, openSettings, remotePictures, showCallConversation, showCallStage, signedMediaDetails, turnOnMedia, turnOnMicrophone } from './browser.js'
import { testRelays } from './relays.js'

async function choose(page: Page, enabled: boolean) {
  await openSettings(page, 'Calls')
  const field = page.getByRole('checkbox', { name: /Require Fleetwing/ })
  await expect(field).toBeChecked({ checked: !enabled })
  await field.setChecked(enabled)
  await expect(field).toBeChecked({ checked: enabled })
  await closeSettings(page)
}

const transports = () => {
  const { __pcs } = window as unknown as { __pcs: RTCPeerConnection[] }
  return __pcs.filter(pc => pc.connectionState === 'connected').flatMap(pc =>
    pc.getTransceivers().map(t => !!t.sender.transform && !!t.receiver.transform))
}

test('ordinary rooms use signed media in both directions, keep it through a share and switch back explicitly', async ({ browser, baseURL }) => {
  test.skip(!testRelays()?.length, 'offline relay only')
  const devices = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    for (const device of devices) await device.addInitScript(SYNTHETIC_MIC)
    const pages = await Promise.all(devices.map(d => d.newPage()))
    const [a, b] = pages
    for (const page of pages) {
      await page.goto(baseURL!)
      await choose(page, true)
    }
    const url = await createRoom(a, baseURL!)
    await open(b, url, 'Bo')
    await join(b)
    await turnOnMedia(a)
    // Alone: nothing has arrived. Left open, the panel follows the call.
    await chooseCallMore(a, 'Connection details…')
    const details = a.getByRole('dialog', { name: 'Connection details' })
    await expect(details).toContainText('Waiting for signed media')
    await expect(details).not.toContainText('Received signed media')
    await expect(a.locator('#fleetwingCall')).toBeHidden()
    await turnOnMedia(b)
    await expect(details).toContainText('Received signed media', { timeout: 20_000 })
    await expect(details).toContainText('One frame cannot verify everyone')
    await expect(details).not.toContainText('Waiting for signed media')
    await details.getByRole('button', { name: 'Close Connection details' }).click()
    await expect(a.locator('#callExtras')).toBeFocused()
    for (const page of pages) {
      await page.locator('#toggleMic').focus()
      await signedMediaDetails(page, 'Received signed media', 30_000)
      await expect(page.locator('#toggleMic')).toBeFocused()
      await expect(page.locator('#fleetwingCall')).toBeHidden()
      await expect.poll(() => page.evaluate(transports)).toEqual([true, true, true, true])
    }
    await Promise.all([expectToSeeAndHear(a, 'Ada'), expectToSeeAndHear(b, 'Bo')])
    for (const page of pages) expect((await page.evaluate(inbound)).audioEnergy).toBeGreaterThan(0)
    for (const [sender, receiver] of [[a, b], [b, a]]) {
      await sender.locator('#toggleScreen').click()
      await expect.poll(async () => (await receiver.evaluate(remotePictures)).filter(frame => frame.spread > 3).length).toBe(2)
      await sender.locator('#toggleScreen').click()
    }
    // A phone reads the same from its conversation, and is left there.
    const wide = b.viewportSize()!
    await b.setViewportSize({ width: 390, height: 844 })
    // Chat is a pressed state once it swaps the views, not before.
    await expect(b.locator('#callChatToggle')).toHaveAttribute('aria-pressed', /true|false/)
    await showCallConversation(b)
    await expect(b.locator('#callChatBarReturn')).toBeVisible()
    await b.locator('#chatInput').focus()
    await signedMediaDetails(b, 'Received signed media')
    await expect(b.locator('#roomArea')).toHaveAttribute('data-mobile-view', 'chat')
    await expect(b.locator('#chatInput')).toBeFocused()
    await showCallStage(b)
    await b.setViewportSize(wide)
    await choose(a, false)
    await expect.poll(() => a.evaluate(transports)).toEqual([true, true, true, true])
    for (const page of pages) await page.locator('#leaveCall').click()
    await a.locator('#callToggle').click()
    await expect(a.locator('#status')).toContainText('reopen the room')
    await choose(b, false)
    for (const page of pages) {
      await page.reload()
      await join(page)
      await turnOnMedia(page)
    }
    for (const page of pages) {
      await signedMediaDetails(page, undefined, 30_000)
      await expect(page.locator('#fleetwingCall')).toBeHidden()
      await expect.poll(async () => (await page.evaluate(inbound)).framesDecoded).toBeGreaterThan(2)
      const media = await page.evaluate(transports)
      expect(media.length).toBeGreaterThan(0)
      expect(media.every(value => !value)).toBe(true)
    }
  } finally { await Promise.all(devices.map(d => d.close())) }
})

for (const strictFirst of [true, false]) test(`a default device exchanges signed audio and video when the required device joins ${strictFirst ? 'first' : 'last'}`, async ({ browser, baseURL }) => {
  test.skip(!testRelays()?.length, 'offline relay only')
  const devices = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    for (const device of devices) await device.addInitScript(SYNTHETIC_MIC)
    const [a, b] = await Promise.all(devices.map(d => d.newPage()))
    await a.goto(baseURL!)
    await choose(a, true)
    const url = await createRoom(a, baseURL!)
    await open(b, url, 'Bo')
    await join(b)
    for (const p of strictFirst ? [a, b] : [b, a]) await turnOnMedia(p)
    await Promise.all([expectToSeeAndHear(a, 'Ada'), expectToSeeAndHear(b, 'Bo')])
    for (const page of [a, b]) {
      await signedMediaDetails(page, 'Received signed media', 30_000)
      await expect(page.locator('#fleetwingCall')).toBeHidden()
      await expect.poll(() => page.evaluate(transports)).toEqual([true, true, true, true])
      expect((await page.evaluate(inbound)).audioEnergy).toBeGreaterThan(0)
    }
    await openSettings(b, 'Calls')
    await expect(b.getByRole('checkbox', { name: /Require Fleetwing/ })).not.toBeChecked()
  } finally { await Promise.all(devices.map(d => d.close())) }
})

for (const first of ['camera', 'microphone']) test(`two default callers keep their link while a third caller requires signatures (${first} first)`, async ({ browser, baseURL }) => {
  test.skip(!testRelays()?.length, 'offline relay only')
  const devices = await Promise.all([0, 1, 2].map(() => newDeviceContext(browser, baseURL!)))
  try {
    for (const device of devices) await device.addInitScript(SYNTHETIC_MIC)
    const [a, b, c] = await Promise.all(devices.map(d => d.newPage()))
    const url = await createRoom(a, baseURL!)
    await open(b, url, 'Bo')
    await join(b)
    await turnOnMedia(a)
    await turnOnMedia(b)
    await Promise.all([expectToSeeAndHear(a, 'Ada'), expectToSeeAndHear(b, 'Bo')])
    const links = (page: Page) => page.evaluate(async () => {
      const { __pcs } = window as unknown as { __pcs: RTCPeerConnection[] }
      // Keep the source clock and packet counts in the trace so a stalled
      // test microphone can be distinguished from a stalled connection.
      const mic = (window as unknown as { __syntheticMic?: { ctx: AudioContext } }).__syntheticMic
      const samples = []
      for (const [id, pc] of __pcs.entries()) {
        if (pc.connectionState !== 'connected') continue
        let frames = 0, energy = 0, sent = 0, received = 0, sourceEnergy = 0
        ;(await pc.getStats()).forEach(row => {
          if (row.kind === 'audio') {
            if (row.type === 'outbound-rtp') sent += row.packetsSent ?? 0
            if (row.type === 'media-source') sourceEnergy += row.totalAudioEnergy ?? 0
            if (row.type === 'inbound-rtp') {
              received += row.packetsReceived ?? 0
              energy += row.totalAudioEnergy ?? 0
            }
          }
          if (row.type === 'inbound-rtp' && row.kind === 'video') frames += row.framesDecoded ?? 0
        })
        const slots = pc.getTransceivers()
        let mode = 'partial'
        if (slots.every(t => !t.sender.transform && !t.receiver.transform)) mode = 'ordinary'
        else if (slots.length === 4 && slots.every(t => t.sender.transform && t.receiver.transform)) mode = 'signed'
        samples.push({ id, mode, frames, energy, sent, received, sourceEnergy, clock: mic?.ctx.currentTime, state: mic?.ctx.state })
      }
      return samples
    })
    const working = async (page: Page, before: Awaited<ReturnType<typeof links>> = []) =>
      (await links(page)).filter(({ id, frames, energy }) => {
        const previous = before.find(link => link.id === id)
        return frames > (previous?.frames ?? 0) + 2 && energy > (previous?.energy ?? 0)
      }).map(link => link.mode).sort()
    for (const page of [a, b]) await expect.poll(() => working(page)).toEqual(['ordinary'])
    const original = await Promise.all([links(a), links(b)])
    await c.goto(baseURL!)
    await choose(c, true)
    await open(c, url, 'Cy')
    await join(c)
    if (first === 'microphone') {
      await openCall(c)
      await turnOnMicrophone(c)
    }
    await turnOnMedia(c)
    const pages = [a, b, c]
    // Require fresh sound and pictures in all six directions without
    // manually resuming a microphone or overriding speech priority.
    const before = await Promise.all(pages.map(links))
    await expect.poll(() => Promise.all(pages.map((page, i) => working(page, before[i]))),
      { timeout: 25_000 }).toEqual([['ordinary', 'signed'], ['ordinary', 'signed'], ['signed', 'signed']])
    const together = await Promise.all([links(a), links(b)])
    await c.locator('#leaveCall').click()
    for (const [i, page] of [a, b].entries()) {
      await expect.poll(async () => (await links(page)).map(link => link.id)).toEqual(original[i].map(link => link.id))
      await expect.poll(() => working(page, together[i])).toEqual(['ordinary'])
      // The caller who signed has gone, and what was said about them with them.
      await signedMediaDetails(page, undefined, 30_000)
      await expect(page.locator('#fleetwingCall')).toBeHidden()
    }
  } finally { await Promise.all(devices.map(d => d.close())) }
})

test('an incapable device cannot cause a required device to send ordinary media', async ({ browser, baseURL }) => {
  test.skip(!testRelays()?.length, 'offline relay only')
  const devices = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    await devices[1].addInitScript(() => Object.defineProperty(window, 'RTCRtpScriptTransform', { value: undefined }))
    const [a, b] = await Promise.all(devices.map(d => d.newPage()))
    await a.goto(baseURL!)
    await choose(a, true)
    const url = await createRoom(a, baseURL!)
    await turnOnMedia(a)
    await open(b, url, 'Bo')
    await join(b)
    await turnOnMedia(b)
    for (const page of [a, b]) {
      await expect(page.locator('#fleetwingCall')).toBeVisible()
      await expect(page.locator('#fleetwingCall')).toContainText('cannot exchange media')
      expect(await page.evaluate(transports)).toEqual([])
      expect(await page.evaluate(inbound)).toMatchObject({ framesDecoded: 0, audioEnergy: 0 })
    }
  } finally { await Promise.all(devices.map(d => d.close())) }
})

test('missing transforms refuse the call but allow chat and turning Fleetwing off', async ({ browser, baseURL }) => {
  test.skip(!testRelays()?.length, 'offline relay only')
  const device = await newDeviceContext(browser, baseURL!)
  try {
    await device.addInitScript(() => Object.defineProperty(window, 'RTCRtpScriptTransform', { value: undefined }))
    const page = await device.newPage()
    await page.goto(baseURL!)
    await choose(page, true)
    await createRoom(page, baseURL!)
    await page.locator('#callToggle').click()
    await expect(page.locator('#status')).toContainText('Fleetwing could not start')
    await expect(page.locator('#roomArea')).toBeVisible()
    await page.locator('#chatInput').fill('Still here')
    await page.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Still here')
    await expect(page.locator('#deviceControls')).toBeHidden()
    await choose(page, false)
    await page.reload()
    await join(page)
    await openCall(page)
  } finally { await device.close() }
})

test('a different Wasm binary fails before joining or asking for media', async ({ browser, baseURL }) => {
  test.skip(!testRelays()?.length, 'offline relay only')
  const device = await newDeviceContext(browser, baseURL!, { serviceWorkers: 'block' })
  try {
    const page = await device.newPage()
    let replaced = false
    await page.route('**/forgesworn_sframe_bg*.wasm', route => {
      replaced = true
      return route.fulfill({ contentType: 'application/wasm', body: Buffer.from('0061736d01000000', 'hex') })
    })
    await page.goto(baseURL!)
    await choose(page, true)
    await createRoom(page, baseURL!)
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () => {
        document.body.dataset.requested = 'yes'
        return Promise.reject(Error('Unexpected capture'))
      }
    })
    await page.locator('#callToggle').click()
    await expect(page.locator('#status')).toContainText('Fleetwing could not start')
    expect(replaced).toBe(true)
    expect(await page.locator('body').getAttribute('data-requested')).toBeNull()
    await expect(page.locator('#deviceControls')).toBeHidden()
  } finally { await device.close() }
})
