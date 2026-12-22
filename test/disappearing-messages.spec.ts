import { test, expect } from '@playwright/test'
import { createRoom, join, newDeviceContext, open, openRoomInfoPage } from './browser.js'

test('owner sets disappearing messages, peer receives timer notice with honest limits copy, and non-owner cannot change it', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const ownerCtx = await newDeviceContext(browser, baseURL!)
  const peerCtx = await newDeviceContext(browser, baseURL!)
  try {
    const owner = await ownerCtx.newPage()
    const peer = await peerCtx.newPage()

    const link = await createRoom(owner, baseURL!)
    await join(owner)
    await open(peer, link, 'Rowan')
    await join(peer)

    // Owner opens Privacy and connection in Room info and enables 5-minute disappearing messages.
    await openRoomInfoPage(owner, 'Privacy and connection')
    const ownerDetails = owner.locator('#roomMessageTimerSettings')
    await expect(ownerDetails).toBeVisible()
    await ownerDetails.locator('summary').click()
    await expect(owner.locator('#roomMessageTimerHonest')).toContainText('cannot verify removal')
    await owner.locator('#roomMessageTimerSelect').selectOption('300')
    await expect(owner.locator('#roomMessageTimerStatus')).toContainText('5 minutes')

    // Close Room info on owner and verify composer banner shows active disappearing timer + honest limits.
    await owner.keyboard.press('Escape')
    await expect(owner.locator('#composerTimerNote')).toBeVisible()
    await expect(owner.locator('#composerTimerNote')).toContainText('Disappearing messages: 5 minutes')

    // Peer automatically receives the signed message-timer control update and sees the banner.
    await expect(peer.locator('#composerTimerNote')).toBeVisible()
    await expect(peer.locator('#composerTimerNote')).toContainText('Disappearing messages: 5 minutes')

    // Non-owner cannot change the disappearing-message timer.
    await openRoomInfoPage(peer, 'Privacy and connection')
    await peer.locator('#roomMessageTimerSettings summary').click()
    await expect(peer.locator('#roomMessageTimerSelect')).toBeDisabled()
    await peer.keyboard.press('Escape')

    // Send a disappearing message from owner and verify peer receives it.
    await owner.locator('#chatInput').fill('Short-lived note for Rowan')
    await owner.locator('#chatInput').press('Enter')
    await expect(peer.locator('#chatLog')).toContainText('Short-lived note for Rowan')
  } finally {
    await Promise.all([ownerCtx.close(), peerCtx.close()])
  }
})
