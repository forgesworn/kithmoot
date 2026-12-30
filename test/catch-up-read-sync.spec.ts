import { test, expect, type BrowserContext } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure'
import { encrypt, decrypt, getConversationKey } from 'nostr-tools/nip44'
import { generateRoomSecret, deriveRoom } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { encodeChatEvent } from '../src/chat.js'
import { encodeReadPositions } from '../src/read-position.js'
import { createDeviceCredential } from '../src/credential.js'
import { localIdentity } from '../src/identity.js'
import { RoomAgent } from '../src/agent.js'
import { TEST_RELAY_WS, showChats } from './browser.js'
import { NostrRelayPool } from '../src/relay-pool.js'
import { WebSocket } from 'ws'

const HELD = 'wss://held.example/'
const REFUSED = 'wss://refused.example/'

function testRelay(baseURL: string): string {
  const url = new URL('/__test-relay', baseURL)
  url.protocol = 'wss:'
  return url.href
}

async function blockTurn(context: BrowserContext): Promise<void> {
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
}

test('independent per-relay recovery keeps working relays usable, preserves drafts, retries only unfinished relays and avoids duplicates on tied timestamps', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const working = testRelay(baseURL!)
  const secret = generateRoomSecret()
  const { roomId, roomKey } = deriveRoom(secret)
  const link = encodeRoomLink(baseURL!, { secret, name: 'Recovery room', relays: [working, HELD, REFUSED], iceUrls: [] })

  // Pre-create Rowan and two tied-timestamp messages:
  // one already on the working relay, and two held ONLY on the silent relay (one sharing the exact same second).
  const rowanSk = generateSecretKey()
  const rowanIdentity = localIdentity(rowanSk)
  const rowanDeviceSk = generateSecretKey()
  const now = Math.floor(Date.now() / 1000)
  const tiedAt = now - 20
  const rowanCred = await createDeviceCredential({
    identity: rowanIdentity,
    devicePubkey: getPublicKey(rowanDeviceSk),
    roomId,
    now: () => tiedAt - 60,
    expiresAt: now + 3600,
  })
  const workingMsg = encodeChatEvent(
    { id: 'aaaa1111aaaa1111aaaa1111aaaa1111', participant: rowanIdentity.pubkey, device: getPublicKey(rowanDeviceSk), credential: rowanCred, name: 'Rowan', text: 'From working relay', sentAt: tiedAt },
    { roomId, roomKey, deviceSk: rowanDeviceSk },
  )
  const heldTiedMsg = encodeChatEvent(
    { id: 'bbbb2222bbbb2222bbbb2222bbbb2222', participant: rowanIdentity.pubkey, device: getPublicKey(rowanDeviceSk), credential: rowanCred, name: 'Rowan', text: 'Held same-second message', sentAt: tiedAt },
    { roomId, roomKey, deviceSk: rowanDeviceSk },
  )
  const heldLaterMsg = encodeChatEvent(
    { id: 'cccc3333cccc3333cccc3333cccc3333', participant: rowanIdentity.pubkey, device: getPublicKey(rowanDeviceSk), credential: rowanCred, name: 'Rowan', text: 'Held recovery message', sentAt: tiedAt + 1 },
    { roomId, roomKey, deviceSk: rowanDeviceSk },
  )

  const seedPool = new NostrRelayPool([TEST_RELAY_WS], undefined, { websocketImplementation: WebSocket as unknown as typeof globalThis.WebSocket })
  await seedPool.publish(workingMsg)
  seedPool.close()

  const rowan = await RoomAgent.join({ link, identity: rowanIdentity, relays: [TEST_RELAY_WS], name: 'Rowan', agent: false })

  let releaseHeld = false
  let allowRefused = false
  const reqCounts = { working: 0, held: 0, refused: 0 }

  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 840 } })
  await blockTurn(context)
  const allowed = new Set([working, HELD, REFUSED])
  await context.routeWebSocket(url => url.protocol === 'wss:' && !allowed.has(url.href), ws => ws.close())

  // Count REQ frames sent to the working relay without interfering with its traffic.
  await context.addInitScript(workingHref => {
    const Native = window.WebSocket
    const tracker = window as unknown as { __workingChatReqs?: number }
    tracker.__workingChatReqs = 0
    window.WebSocket = class extends Native {
      isWorking: boolean
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols)
        this.isWorking = String(url) === workingHref
      }
      override send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
        if (this.isWorking && typeof data === 'string') {
          try {
            const frame = JSON.parse(data) as unknown[]
            if (frame[0] === 'REQ' && Array.isArray((frame[2] as { kinds?: unknown[] } | undefined)?.kinds) && (frame[2] as { kinds: number[] }).kinds.includes(1460)) {
              tracker.__workingChatReqs = (tracker.__workingChatReqs ?? 0) + 1
            }
          } catch { /* ignore */ }
        }
        super.send(data)
      }
    }
  }, working)

  await context.routeWebSocket(HELD, ws => {
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as unknown[]
      if (frame[0] === 'EVENT') {
        ws.send(JSON.stringify(['OK', (frame[1] as { id: string }).id, true, '']))
        return
      }
      if (frame[0] !== 'REQ') return
      const subId = String(frame[1])
      const filters = frame.slice(2) as Array<{ kinds?: number[] }>
      const isChat = filters.some(f => f.kinds?.includes(1460))
      if (!isChat) {
        ws.send(JSON.stringify(['EOSE', subId]))
        return
      }
      reqCounts.held++
      if (!releaseHeld) return // Silent until retried
      // Replay both held messages AND a duplicate copy of the working relay's message.
      ws.send(JSON.stringify(['EVENT', subId, workingMsg]))
      ws.send(JSON.stringify(['EVENT', subId, heldTiedMsg]))
      ws.send(JSON.stringify(['EVENT', subId, heldLaterMsg]))
      ws.send(JSON.stringify(['EOSE', subId]))
    })
  })

  await context.routeWebSocket(REFUSED, ws => {
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as unknown[]
      if (frame[0] === 'EVENT') {
        ws.send(JSON.stringify(['OK', (frame[1] as { id: string }).id, false, 'restricted: membership required']))
        return
      }
      if (frame[0] !== 'REQ') return
      const subId = String(frame[1])
      const filters = frame.slice(2) as Array<{ kinds?: number[] }>
      const isChat = filters.some(f => f.kinds?.includes(1460))
      if (!isChat) {
        ws.send(JSON.stringify(['EOSE', subId]))
        return
      }
      reqCounts.refused++
      if (!allowRefused) {
        ws.send(JSON.stringify(['CLOSED', subId, 'restricted: membership required']))
        return
      }
      ws.send(JSON.stringify(['EOSE', subId]))
    })
  })

  try {
    const page = await context.newPage()
    await page.goto(link)
    await page.locator('#displayName').fill('Ada')
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()

    // Message from the working relay is usable immediately, while the bar reports Partially synchronised.
    await expect(page.locator('#chatLog')).toContainText('From working relay')
    await expect(page.locator('#chatCatchUp')).toBeVisible()
    await expect(page.locator('#chatCatchUp')).toHaveAttribute('data-catch-up-state', 'partially-synchronised', { timeout: 20_000 })
    await expect(page.locator('#chatCatchUpLabel')).toHaveText('Partially synchronised')
    await expect(page.locator('#chatCatchUpDetail')).toContainText('Some messages may be missing')
    await expect(page.locator('#chatCatchUpMissing')).toBeHidden()
    await page.locator('#chatCatchUpRelays summary').click()
    await expect(page.locator('#chatCatchUpMissing')).toContainText('refused.example')
    await expect(page.locator('#chatCatchUpMissing')).toContainText('held.example')
    await expect(page.locator('#chatCatchUpRetry')).toBeVisible()

    // Type a draft and receive an unrelated live message on the working relay:
    // neither clears Partially synchronised, and the draft stays untouched.
    await page.locator('#chatInput').fill('Draft stays intact while catching up')
    await rowan.chat.send('Live message while other relays lag')
    await expect(page.locator('#chatLog')).toContainText('Live message while other relays lag')
    await expect(page.locator('#chatCatchUp')).toHaveAttribute('data-catch-up-state', 'partially-synchronised')
    await expect(page.locator('#chatInput')).toHaveValue('Draft stays intact while catching up')

    const workingReqsBeforeRetry = await page.evaluate(() => (window as unknown as { __workingChatReqs?: number }).__workingChatReqs ?? 0)
    const heldReqsBeforeRetry = reqCounts.held
    const refusedReqsBeforeRetry = reqCounts.refused

    // Unblock both unfinished relays and click targeted Retry.
    releaseHeld = true
    allowRefused = true
    await page.locator('#chatCatchUpRetry').click()

    // Both held messages appear once (no duplicate of workingMsg), draft is preserved, and status moves to Up to date.
    await expect(page.locator('#chatLog')).toContainText('Held same-second message')
    await expect(page.locator('#chatLog')).toContainText('Held recovery message')
    await expect(page.locator('#chatLog .msg').filter({ hasText: 'From working relay' })).toHaveCount(1)
    await expect(page.locator('#chatLog .msg').filter({ hasText: 'Held same-second message' })).toHaveCount(1)
    await expect(page.locator('#chatLog .msg').filter({ hasText: 'Held recovery message' })).toHaveCount(1)
    await expect(page.locator('#chatInput')).toHaveValue('Draft stays intact while catching up')
    await expect(page.locator('#chatCatchUp')).toHaveAttribute('data-catch-up-state', 'up-to-date')
    await expect(page.locator('#chatCatchUpLabel')).toHaveText('Up to date')

    // Targeted retry must have re-requested unfinished relays WITHOUT disturbing the working relay.
    const workingReqsAfterRetry = await page.evaluate(() => (window as unknown as { __workingChatReqs?: number }).__workingChatReqs ?? 0)
    expect(workingReqsAfterRetry).toBe(workingReqsBeforeRetry)
    expect(reqCounts.held).toBeGreaterThan(heldReqsBeforeRetry)
    expect(reqCounts.refused).toBeGreaterThan(refusedReqsBeforeRetry)
  } finally {
    await rowan.leave()
    await context.close()
  }
})

test('same-second cross-device read position keeps later same-second mention unread and agrees between unread count and Mentions filter', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const relay = testRelay(baseURL!)
  const adaSk = generateSecretKey()
  const adaPubkey = getPublicKey(adaSk)
  const secret = generateRoomSecret()
  const { roomId, roomKey } = deriveRoom(secret)
  const link = encodeRoomLink(baseURL!, { secret, name: 'Same-second sync room', relays: [relay], iceUrls: [] })

  const rowanSk = generateSecretKey()
  const rowanIdentity = localIdentity(rowanSk)
  const rowanDeviceSk = generateSecretKey()
  const now = Math.floor(Date.now() / 1000)
  const sameSecond = now - 10
  const rowanCred = await createDeviceCredential({
    identity: rowanIdentity,
    devicePubkey: getPublicKey(rowanDeviceSk),
    roomId,
    now: () => sameSecond - 60,
    expiresAt: now + 3600,
  })
  const firstId = '11111111111111111111111111111111'
  const secondId = '22222222222222222222222222222222'
  const firstMsg = encodeChatEvent(
    { id: firstId, participant: rowanIdentity.pubkey, device: getPublicKey(rowanDeviceSk), credential: rowanCred, name: 'Rowan', text: 'First in same second', sentAt: sameSecond },
    { roomId, roomKey, deviceSk: rowanDeviceSk },
  )
  const secondMentionMsg = encodeChatEvent(
    { id: secondId, participant: rowanIdentity.pubkey, device: getPublicKey(rowanDeviceSk), credential: rowanCred, name: 'Rowan', text: '@Ada please check this', sentAt: sameSecond, mentions: [adaPubkey] },
    { roomId, roomKey, deviceSk: rowanDeviceSk },
  )

  const adaIdentity = localIdentity(adaSk)
  const selfCrypt = {
    encrypt: async (plaintext: string) => encrypt(plaintext, getConversationKey(adaSk, adaPubkey)),
    decrypt: async (ciphertext: string) => decrypt(ciphertext, getConversationKey(adaSk, adaPubkey)),
  }
  const readFirst = await encodeReadPositions(
    { '': { at: sameSecond, id: firstId } },
    { roomId, roomKey, identity: adaIdentity, crypt: selfCrypt, createdAt: sameSecond + 1 },
  )

  const seedPool = new NostrRelayPool([TEST_RELAY_WS], undefined, { websocketImplementation: WebSocket as unknown as typeof globalThis.WebSocket })
  await seedPool.publish(firstMsg)
  await seedPool.publish(secondMentionMsg)
  await seedPool.publish(readFirst)

  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 840 } })
  await blockTurn(context)
  await context.exposeFunction('syncPublicKey', () => adaPubkey)
  await context.exposeFunction('syncSign', (event: EventTemplate) => finalizeEvent(event, adaSk))
  await context.exposeFunction('syncEncrypt', (peer: string, value: string) => encrypt(value, getConversationKey(adaSk, peer)))
  await context.exposeFunction('syncDecrypt', (peer: string, value: string) => decrypt(value, getConversationKey(adaSk, peer)))
  await context.addInitScript(({ relayHref, room, pubkey }) => {
    const host = window as unknown as {
      syncPublicKey(): Promise<string>
      syncSign(event: unknown): Promise<Event>
      syncEncrypt(peer: string, text: string): Promise<string>
      syncDecrypt(peer: string, text: string): Promise<string>
    }
    Object.defineProperty(window, 'nostr', {
      value: {
        getPublicKey: () => host.syncPublicKey(),
        signEvent: (event: unknown) => host.syncSign(event),
        nip44: {
          encrypt: (peer: string, text: string) => host.syncEncrypt(peer, text),
          decrypt: (peer: string, text: string) => host.syncDecrypt(peer, text),
        },
      },
    })
    const Native = window.WebSocket
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(relayHref, protocols)
      }
    }
    if (!localStorage.getItem('same-second-sync-seeded')) {
      localStorage.setItem(`kithmoot.account.${pubkey}.kithmoot.room.${room.roomId}`, JSON.stringify(room))
      localStorage.setItem('same-second-sync-seeded', 'true')
    }
  }, { relayHref: relay, room: { roomId, name: 'Same-second sync room', link, openedAt: 1, readAt: 0 }, pubkey: adaPubkey })

  try {
    const page = await context.newPage()
    await page.goto(baseURL! + '?signin=nostr')
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await showChats(page)

    // With remote read at (sameSecond, firstId), secondMentionMsg stays unread (count = 1) AND appears under Mentions.
    const row = page.locator('#roomList .roomRow').filter({ hasText: 'Same-second sync room' })
    await expect(row).toBeVisible()
    await expect(row.locator('.unread')).toHaveText('1', { timeout: 20_000 })
    await expect(row.locator('.mentionMark')).toBeVisible()
    await page.locator('#chatFilters').getByRole('button', { name: /Mentions/i }).click()
    await expect(row).toBeVisible()

    // Another device advances the read position to (sameSecond, secondId): both unread badge and Mentions clear.
    const readSecond = await encodeReadPositions(
      { '': { at: sameSecond, id: secondId } },
      { roomId, roomKey, identity: adaIdentity, crypt: selfCrypt, createdAt: sameSecond + 2 },
    )
    await seedPool.publish(readSecond)

    await expect(row).toBeHidden({ timeout: 20_000 })
    await page.locator('#chatFilters').getByRole('button', { name: /^All/i }).click()
    await expect(row).toBeVisible()
    await expect(row.locator('.unread')).toBeHidden()
    await expect(row.locator('.mentionMark')).toBeHidden()
  } finally {
    seedPool.close()
    await context.close()
  }
})
