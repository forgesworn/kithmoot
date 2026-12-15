import { test, expect, type Page } from '@playwright/test'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { testRelaysFor } from './relays.js'
import { createRoom, expectToSeeAndHear, inbound, joinWithMedia, newDeviceContext, offerPairing, open, openCall, switchToRoom, leaveToChats, join, SYNTHETIC_MIC } from './browser.js'

/**
 * Nothing a person navigates to ends a call.
 *
 * Two people on a call; one of them goes to another room to chat and comes
 * back. The far end must notice nothing: no departure, no second arrival, and
 * the sound never stops in either direction. See `DockedCall` in
 * app/src/main.ts.
 */

const energy = (page: Page) => page.evaluate(inbound).then(stats => stats.audioEnergy)

async function keepsHearing(page: Page, who: string): Promise<void> {
  const before = await energy(page)
  await expect.poll(() => energy(page), { message: `${who} stopped hearing the call`, timeout: 20_000 }).toBeGreaterThan(before)
}

test('a call carries on while its member chats in another room, and comes back without a rejoin', async ({ browser, baseURL }) => {
  test.skip(test.info().project.name !== 'chromium', 'Chromium supplies the synthetic microphone and camera')
  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  const secret = generateRoomSecret()
  const side = { roomId: deriveRoom(secret).roomId, name: 'Side room', link: encodeRoomLink(baseURL!, { secret, name: 'Side room', relays: testRelaysFor(baseURL!) ?? [], iceUrls: [] }), openedAt: Math.floor(Date.now() / 1000), readAt: 0 }
  await contextA.addInitScript(room => localStorage.setItem('kithmoot.room.' + room.roomId, JSON.stringify(room)), side)
  try {
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()
    const url = await createRoom(pageA, baseURL!)
    await joinWithMedia(pageA, url, 'Ada')
    // Bo joins Ada's call, as a person would once the room says one is on.
    await open(pageB, url, 'Bo')
    await join(pageB)
    await expect(pageB.locator('#callToggle')).toHaveText('Join call')
    await pageB.locator('#callToggle').click()
    await expect(pageB.locator('#deviceControls')).toBeVisible()
    await pageB.locator('#toggleCamera').click()
    await pageB.locator('#toggleMic').click()
    await expect(pageB.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    // Let both fake cameras start moving before exercising the dock.
    await expect(() => expectToSeeAndHear(pageA, 'Ada')).toPass({ timeout: 25_000 })
    await expect(() => expectToSeeAndHear(pageB, 'Bo')).toPass({ timeout: 25_000 })

    // Away, with no question asked.
    await pageA.keyboard.press('Control+k')
    await switchToRoom(pageA, 'Side room')
    await expect(pageA.locator('#roomTitle')).toHaveText('Side room')
    await expect(pageA.locator('#actionConfirm')).toBeHidden()
    await expect(pageA.locator('#callDock')).toBeVisible()
    await expect(pageA.locator('#callDockText')).toHaveText('On a call in Untitled room')
    await contextA.setOffline(true)
    await expect(pageA.locator('#callDock [data-call-network]')).toBeVisible()
    await contextA.setOffline(false)
    await expect(pageA.locator('#callDock [data-call-network]')).toBeHidden()
    await expect(pageA.locator('#callDockElapsed')).toHaveText(/^· \d\d:\d\d · (Mic on|Muted)$/)
    await expect(pageA.locator('#callDockElapsed')).toHaveAttribute('aria-live', 'off')
    await expect(pageA.locator('#callDockMic')).toHaveAttribute('data-on', 'true')
    await expect(pageA.locator('#callBay')).toBeHidden()
    await pageA.locator('#chatInput').fill('Just popping in here')
    await pageA.keyboard.press('Enter')
    await expect(pageA.locator('#chatLog')).toContainText('Just popping in here')

    // Both still hear each other, and Bo's screen says nothing happened.
    await keepsHearing(pageB, 'Bo')
    await keepsHearing(pageA, 'Ada')
    await pageB.locator('#chatInput').fill('Still here?')
    await pageB.keyboard.press('Enter')
    await pageB.waitForTimeout(5_000)
    await expect(pageB.locator('#room .participant')).toHaveCount(2)
    await expect(pageB.locator('#chatLog')).not.toContainText('Ada left.')

    // The brand takes the member home through the same dock, without a reload.
    await pageA.setViewportSize({ width: 1440, height: 1000 })
    await leaveToChats(pageA)
    await expect(pageA.locator('#home:visible, #rooms:visible').first()).toBeVisible()
    await expect(pageA.locator('#callDock')).toBeVisible()
    await keepsHearing(pageB, 'Bo')
    await keepsHearing(pageA, 'Ada')

    // Back, to the room as it was left, with what was said meanwhile.
    await pageA.locator('#callDockBack').click()
    await expect(pageA.locator('#roomTitle')).toHaveText('Untitled room')
    await expect(pageA.locator('#callDock')).toBeHidden()
    await expect(pageA.locator('#callBay')).toBeVisible()
    await expect(pageA.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await expect(pageA.locator('#chatLog')).toContainText('Still here?')
    await expectToSeeAndHear(pageA, 'Ada')
    await keepsHearing(pageB, 'Bo')
    expect((await pageB.locator('#chatLog').textContent())!.split('Ada came in.').length - 1).toBeLessThanOrEqual(1)

    // Leave from the dock ends the call, and leaves the room on screen alone.
    await pageA.keyboard.press('Control+k')
    await switchToRoom(pageA, 'Side room')
    await expect(pageA.locator('#callDock')).toBeVisible()
    await pageA.locator('#callDockLeave').click()
    await expect(pageA.locator('#callDock')).toBeHidden()
    await expect(pageA.locator('#roomTitle')).toHaveText('Side room')
    await expect(pageA.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect(pageB.locator('#room .participant')).toHaveCount(1, { timeout: 30_000 })
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('starting a room while on a call docks the call and goes into the new room', async ({ browser, baseURL }) => {
  test.skip(test.info().project.name !== 'chromium', 'Chromium supplies the synthetic microphone and camera')
  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  try {
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()
    const url = await createRoom(pageA, baseURL!)
    await joinWithMedia(pageA, url, 'Ada')
    await open(pageB, url, 'Bo')
    await join(pageB)
    await expect(pageB.locator('#callToggle')).toHaveText('Join call')
    await pageB.locator('#callToggle').click()
    await expect(pageB.locator('#deviceControls')).toBeVisible()
    await pageB.locator('#toggleCamera').click()
    await pageB.locator('#toggleMic').click()
    await expect(pageB.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await expectToSeeAndHear(pageA, 'Ada')
    await expectToSeeAndHear(pageB, 'Bo')

    await pageA.setViewportSize({ width: 1440, height: 1000 })
    await pageA.locator('#newMenuButton').click()
    await pageA.getByRole('menuitem', { name: 'New room' }).click()
    await pageA.locator('#roomName').fill('Made on a call')
    await pageA.locator('#create').click()
    await expect(pageA.locator('#roomTitle')).toHaveText('Made on a call', { timeout: 60_000 })
    await expect(pageA.locator('#actionConfirm')).toBeHidden()
    await expect(pageA.locator('#callDock')).toBeVisible()
    await expect(pageA.locator('#callDockText')).toHaveText('On a call in Untitled room')
    await expect(pageA.locator('#chatInput')).toBeEditable({ timeout: 60_000 })
    await pageA.locator('#chatInput').fill('Said in the new room')
    await pageA.keyboard.press('Enter')
    await expect(pageA.locator('#chatLog')).toContainText('Said in the new room')

    // The call goes on, and nothing typed in the new room reaches it.
    await keepsHearing(pageB, 'Bo')
    await keepsHearing(pageA, 'Ada')
    await pageB.waitForTimeout(5_000)
    await expect(pageB.locator('#room .participant')).toHaveCount(2)
    await expect(pageB.locator('#chatLog')).not.toContainText('Said in the new room')
    await expect(pageB.locator('#chatLog')).not.toContainText('Ada left.')

    await pageA.locator('#callDockBack').click()
    await expect(pageA.locator('#roomTitle')).toHaveText('Untitled room')
    await expect(pageA.locator('#callBay')).toBeVisible()
    await expect(pageA.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('a docked call takes sound back using its own observed monitor claims', async ({ browser, baseURL }) => {
  test.skip(test.info().project.name !== 'chromium', 'Chromium supplies the synthetic microphone')
  const contexts = await Promise.all([0, 1, 2].map(() => newDeviceContext(browser, baseURL!)))
  const [laptopContext, phoneContext, guestContext] = contexts
  const secret = generateRoomSecret()
  const side = { roomId: deriveRoom(secret).roomId, name: 'Side room', link: encodeRoomLink(baseURL!, { secret, name: 'Side room', relays: testRelaysFor(baseURL!) ?? [], iceUrls: [] }), openedAt: 1, readAt: 0 }
  await laptopContext!.addInitScript(room => localStorage.setItem('kithmoot.room.' + room.roomId, JSON.stringify(room)), side)
  // The call knows this later claim; the unrelated chat has never seen it.
  // Taking sound with the chat's clock/roster cannot beat the paired phone.
  await phoneContext!.addInitScript(() => {
    const real = Date.now
    Date.now = () => real() + 20_000
  })
  await guestContext!.addInitScript(SYNTHETIC_MIC)
  try {
    const laptop = await laptopContext!.newPage()
    const phone = await phoneContext!.newPage()
    const guest = await guestContext!.newPage()
    const url = await createRoom(laptop, baseURL!)
    await openCall(laptop)
    const pairUrl = await offerPairing(laptop)
    await Promise.all([open(phone, pairUrl, 'Ada'), laptop.getByRole('button', { name: 'Add device', exact: true }).click()])
    await join(phone)
    await expect(phone.locator('#roomArea')).toBeVisible()
    await openCall(phone)
    // The sound alone is the deliberate split, behind More (3 December 2026).
    await phone.locator('#callExtras').click()
    await phone.locator('#callMoreMenu [data-action="listenHere"]').click()
    await expect(laptop.locator('#monitorIndicator')).toHaveText('Sound plays on your other device.')

    await open(guest, url, 'Bo')
    await join(guest)
    await openCall(guest)
    await guest.locator('#toggleMic').click()
    await expect.poll(() => laptop.locator('#room audio').count()).toBeGreaterThan(0)
    await expect.poll(() => phone.locator('#room audio').evaluateAll(elements => elements.some(element => !(element as HTMLAudioElement).muted))).toBe(true)
    await expect.poll(() => laptop.locator('#room audio').evaluateAll(elements => elements.every(element => (element as HTMLAudioElement).muted))).toBe(true)

    await switchToRoom(laptop, 'Side room')
    await expect(laptop.locator('#roomTitle')).toHaveText('Side room')
    await expect(laptop.locator('#callDock')).toBeVisible()
    await expect(laptop.locator('#monitorIndicator')).toHaveText('Sound plays on your other device.')
    // The dock hides the call's full toolbar. Exercise that same handler,
    // as the docked-call controls in call-surface.spec.ts do.
    await laptop.locator('#listenHere').evaluate(button => (button as HTMLButtonElement).click())
    await expect(laptop.locator('#monitorIndicator')).toHaveText('Sound plays on this device.')
    await expect(phone.locator('#monitorIndicator')).toHaveText('Sound plays on your other device.')
    await expect.poll(() => laptop.locator('#room audio').evaluateAll(elements => elements.some(element => !(element as HTMLAudioElement).muted))).toBe(true)
    await expect.poll(() => phone.locator('#room audio').evaluateAll(elements => elements.every(element => (element as HTMLAudioElement).muted))).toBe(true)
    await keepsHearing(laptop, 'Ada after taking sound on the docked call')

    // Restating the unrelated chat must not undo the call-room handover.
    await laptop.locator('#chatInput').fill('The call still plays here')
    await laptop.locator('#chatInput').press('Enter')
    await expect(laptop.locator('#chatLog')).toContainText('The call still plays here')
    await expect(phone.locator('#monitorIndicator')).toHaveText('Sound plays on your other device.')
    await expect(laptop.locator('#monitorIndicator')).toHaveText('Sound plays on this device.')
    await expect(laptop.locator('#roomTitle')).toHaveText('Side room')
    await expect(laptop.locator('#callDock')).toBeVisible()
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
})

