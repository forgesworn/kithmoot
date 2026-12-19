import { expect, test, type Page } from '@playwright/test'
import { SYNTHETIC_MIC, closeSettings, createRoom, expectToSeeAndHear, inbound, join, newDeviceContext, open, openCall, openSettings, remotePictures, turnOnMedia } from './browser.js'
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
    await turnOnMedia(b)
    for (const page of pages) {
      await expect(page.locator('#fleetwingCall')).toBeVisible()
      await expect(page.locator('#fleetwingCall')).toContainText('Received signed media', { timeout: 20000 })
      await expect.poll(() => page.evaluate(transports)).toEqual([true, true, true, true])
    }
    await Promise.all([expectToSeeAndHear(a, 'Ada'), expectToSeeAndHear(b, 'Bo')])
    for (const page of pages) expect((await page.evaluate(inbound)).audioEnergy).toBeGreaterThan(0)
    for (const [sender, receiver] of [[a, b], [b, a]]) {
      await sender.locator('#toggleScreen').click()
      await expect.poll(async () => (await receiver.evaluate(remotePictures)).filter(frame => frame.spread > 3).length).toBe(2)
      await sender.locator('#toggleScreen').click()
    }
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
      await expect(page.locator('#fleetwingCall')).toBeHidden()
      await expect.poll(async () => (await page.evaluate(inbound)).framesDecoded).toBeGreaterThan(2)
      const media = await page.evaluate(transports)
      expect(media.length).toBeGreaterThan(0)
      expect(media.every(value => !value)).toBe(true)
    }
  } finally { await Promise.all(devices.map(d => d.close())) }
})

test('a mixed call explains the mismatch and sends no media', async ({ browser, baseURL }) => {
  test.skip(!testRelays()?.length, 'offline relay only')
  const devices = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    const [a, b] = await Promise.all(devices.map(d => d.newPage()))
    await a.goto(baseURL!)
    await choose(a, true)
    const url = await createRoom(a, baseURL!)
    await turnOnMedia(a)
    await open(b, url, 'Bo')
    await join(b)
    await turnOnMedia(b)
    for (const page of [a, b]) {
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
