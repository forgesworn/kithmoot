import { test, expect } from '@playwright/test'
import { generateSecretKey } from 'nostr-tools/pure'
import { RoomAgent } from '../src/agent.js'
import { localIdentity } from '../src/identity.js'
import { createRoom, join, newDeviceContext, open } from './browser.js'
import { routeTestBlossom } from './blossom.js'
import { agentRelaysFor } from './relays.js'

test('staged attachments show pre-Send agent capability guidance for mixed files and keep people visible', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const senderCtx = await newDeviceContext(browser, baseURL!)
  const peerCtx = await newDeviceContext(browser, baseURL!)
  let agent: RoomAgent | undefined
  try {
    const origin = new URL(baseURL!).origin
    await routeTestBlossom(senderCtx, origin)
    await routeTestBlossom(peerCtx, origin)
    let uploadsBeforeSend = 0
    let downloadsBeforeSend = 0
    senderCtx.on('request', req => {
      const path = new URL(req.url()).pathname
      if (path === '/upload') uploadsBeforeSend++
      if (path.startsWith('/blossom/')) downloadsBeforeSend++
    })

    const sender = await senderCtx.newPage()
    const peer = await peerCtx.newPage()
    const link = await createRoom(sender, baseURL!)
    await join(sender)
    await open(peer, link, 'Rowan')
    await join(peer)

    const now = Math.floor(Date.now() / 1000)
    agent = await RoomAgent.join({
      link,
      identity: localIdentity(generateSecretKey()),
      name: 'Tally',
      transport: agentRelaysFor(baseURL!).transport,
      fileCapabilities: {
        accepts: ['text/plain'],
        maxBytes: 4096,
        updatedAt: now - 5,
      },
    })

    await expect(sender.locator('#roomWho')).toContainText(/agent|3 here/i)

    // Stage mixed files locally (held on device before Send): zero uploads or downloads occur.
    await sender.locator('#attachFile').setInputFiles([
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Short notes') },
      { name: 'slides.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n') },
    ])

    const guidance = sender.locator('#agentFileGuidance')
    await expect(guidance).toBeVisible()
    await expect(guidance).toContainText('Tally')
    await expect(guidance).toContainText('notes.txt')
    await expect(guidance).toContainText('slides.pdf')
    await expect(guidance).toContainText('People in this room can still receive every file.')
    expect(uploadsBeforeSend).toBe(0)
    expect(downloadsBeforeSend).toBe(0)
  } finally {
    await agent?.leave().catch(() => {})
    await Promise.all([senderCtx.close(), peerCtx.close()])
  }
})
