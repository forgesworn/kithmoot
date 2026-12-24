import { test, expect } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { RoomAgent } from '../src/agent.js'
import { encryptEnvelopeBlob, uploadEnvelopeBlob } from '../src/attachment.js'
import { localIdentity } from '../src/identity.js'
import { NostrRelayPool } from '../src/relay-pool.js'
import { encodeJoinUrl, generateRoomSecret } from '../src/room.js'
import { allowTestFileStorage } from './browser.js'
import { routeTestBlossom } from './blossom.js'
import { accountDevice, configureAccountTestRelay, signInAccount } from './nostr-account.js'
import { LOCAL_TEST_RELAY, TEST_RELAY_HTTP, TEST_RELAY_WS, openRoomUrl } from './relays.js'

test('blocking a contact suppresses public kind-0 profile lookups for that pubkey', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const bobSecret = generateSecretKey()
  const bobPubkey = getPublicKey(bobSecret)
  const aliceSecret = generateSecretKey()
  const alicePubkey = getPublicKey(aliceSecret)
  const carolSecret = generateSecretKey()
  const carolPubkey = getPublicKey(carolSecret)
  const now = Math.floor(Date.now() / 1000)

  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  await publisher.publish(finalizeEvent({
    kind: 3,
    created_at: now,
    tags: [['p', alicePubkey], ['p', carolPubkey]],
    content: '',
  }, bobSecret))
  await publisher.publish(finalizeEvent({
    kind: 0,
    created_at: now,
    tags: [],
    content: JSON.stringify({ name: 'Carol Allowed' }),
  }, carolSecret))
  await publisher.publish(finalizeEvent({
    kind: 0,
    created_at: now,
    tags: [],
    content: JSON.stringify({ name: 'Alice Blocked' }),
  }, aliceSecret))

  const context = await accountDevice(browser, baseURL!, bobSecret)
  await context.addInitScript(({ bobPubkey, alicePubkey }) => {
    localStorage.setItem('kithmoot.profiles.enabled', 'true')
    localStorage.setItem(
      `kithmoot.blocks.v1.${bobPubkey}.${alicePubkey}`,
      JSON.stringify({ participant: alicePubkey, blockedAt: 1_800_000_000 }),
    )
  }, { bobPubkey, alicePubkey })

  const askedAuthors: string[] = []
  await context.routeWebSocket(() => true, ws => {
    const server = ws.connectToServer()
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as unknown[]
      if (frame[0] === 'REQ') {
        const filters = frame.slice(2) as { kinds?: number[]; authors?: string[] }[]
        for (const f of filters) {
          if (f.kinds?.includes(0)) askedAuthors.push(...(f.authors ?? []))
        }
      }
      server.send(raw)
    })
  })

  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(page, baseURL!)
    await signInAccount(page, baseURL!)
    await page.locator('#railPeople').click()
    await expect(page.locator('#peopleList')).toBeVisible()
    await expect(page.locator('#peopleRows')).toContainText('Carol Allowed', { timeout: 30_000 })
    await page.waitForTimeout(1_000)
    expect(askedAuthors).toContain(carolPubkey)
    expect(askedAuthors).not.toContain(alicePubkey)
  } finally {
    await publisher.close()
    await context.close()
  }
})

async function sendRoomAttachment(
  roomUrl: string,
  senderName: string,
  identity: ReturnType<typeof localIdentity>,
  filename: string,
  text: string,
  origin: string,
): Promise<void> {
  const agent = await RoomAgent.join({
    link: roomUrl,
    name: senderName,
    identity,
    transport: () => new NostrRelayPool([LOCAL_TEST_RELAY]),
  })
  try {
    const bytes = new TextEncoder().encode(text)
    const sealed = await encryptEnvelopeBlob(new Blob([bytes]), { name: filename, type: 'text/plain' })
    try {
      const descriptor = await uploadEnvelopeBlob(origin, sealed.envelope, sealed.sha256, {
        sign: event => identity.signEvent(event),
        fetch: async (url, init) => fetch(String(url).replace(origin, TEST_RELAY_HTTP), {
          ...init,
          headers: { ...init?.headers, origin },
        }),
      })
      await agent.chat.send(filename, {
        attachments: [{
          url: descriptor.url,
          sha256: descriptor.sha256,
          key: sealed.key,
          name: filename,
          type: 'text/plain',
          size: sealed.envelope.size,
        }],
      })
    } finally {
      await sealed.dispose?.()
    }
  } finally {
    await agent.leave()
  }
}

test('blocking a sender cancels queued attachment fetches before any HTTP download starts', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const base = baseURL!
  const origin = new URL(base).origin
  const relay = new URL('/__test-relay', base); relay.protocol = 'wss:'
  const roomUrl = encodeJoinUrl(base, generateRoomSecret(), [relay.href])

  const bobSecret = generateSecretKey()
  const bobPubkey = getPublicKey(bobSecret)
  const holderIdentity = localIdentity(generateSecretKey())
  const aliceIdentity = localIdentity(generateSecretKey())
  const alicePubkey = aliceIdentity.pubkey

  const bobCtx = await accountDevice(browser, base, bobSecret)
  const releaseHeld: Array<() => void> = []
  const blossomGets: string[] = []

  try {
    await routeTestBlossom(bobCtx, origin)
    // Registered second so it runs first on /blossom/ GETs, holding the first 2
    // downloads inside TransferScheduler(2) while Alice's 3rd download waits queued.
    await bobCtx.route(
      url => url.origin === origin && url.pathname.startsWith('/blossom/'),
      async route => {
        const req = route.request()
        if (req.method() === 'GET') {
          blossomGets.push(req.url())
          if (blossomGets.length <= 2) {
            await new Promise<void>(resolve => releaseHeld.push(resolve))
          }
        }
        await route.fallback()
      },
    )

    const bob = await bobCtx.newPage()
    await bob.setViewportSize({ width: 1280, height: 900 })
    await signInAccount(bob, base)
    await openRoomUrl(bob, roomUrl)
    await expect(bob.locator('#join')).toBeVisible({ timeout: 60_000 })
    if (await bob.locator('#displayName').isVisible()) await bob.locator('#displayName').fill('Bob')
    await bob.locator('#join').click()
    await expect(bob.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await allowTestFileStorage(bob, origin)

    await sendRoomAttachment(roomUrl, 'Holder', holderIdentity, 'hold-1.txt', 'first held file', origin)
    await sendRoomAttachment(roomUrl, 'Holder', holderIdentity, 'hold-2.txt', 'second held file', origin)
    await sendRoomAttachment(roomUrl, 'Alice', aliceIdentity, 'blocked-from-alice.txt', 'blocked file', origin)

    const cards = bob.locator('#chatLog .attachment')
    await expect(cards).toHaveCount(3, { timeout: 30_000 })

    for (const name of ['hold-1.txt', 'hold-2.txt', 'blocked-from-alice.txt']) {
      await cards.filter({ has: bob.locator('.attName', { hasText: name }) })
        .getByRole('button', { name: /^Show / }).click()
    }
    await expect.poll(() => releaseHeld.length, { timeout: 10_000 }).toBe(2)
    expect(blossomGets.length).toBe(2)

    await bob.evaluate(({ bobPubkey, alicePubkey }) => {
      const key = `kithmoot.blocks.v1.${bobPubkey}.${alicePubkey}`
      const value = JSON.stringify({ participant: alicePubkey, blockedAt: Date.now() })
      localStorage.setItem(key, value)
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }))
    }, { bobPubkey, alicePubkey })

    for (const release of releaseHeld.splice(0)) release()

    // Wait for the two held non-blocked downloads to complete.
    for (const name of ['hold-1.txt', 'hold-2.txt']) {
      const heldCard = cards.filter({ has: bob.locator('.attName', { hasText: name }) })
      await expect(heldCard.getByRole('button', { name: /^Show / })).toHaveCount(0, { timeout: 15_000 })
    }
    await expect(bob.locator('#chatLog')).toContainText('Attachments from blocked contacts are not downloaded.', { timeout: 15_000 })
    expect(blossomGets.length).toBe(2)
  } finally {
    for (const release of releaseHeld) release()
    await bobCtx.close()
  }
})
