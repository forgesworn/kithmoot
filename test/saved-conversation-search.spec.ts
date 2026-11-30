import { test, expect } from '@playwright/test'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { encodeChatEvent, type ChatMessage } from '../src/chat.js'
import { createDeviceCredential } from '../src/credential.js'
import { localIdentity } from '../src/identity.js'
import { encodeRoomLink } from '../src/link.js'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { NostrRelayPool } from '../src/relay-pool.js'
import { openRoomSearch, TEST_RELAY_WS } from './browser.js'

test('finds a 95-day-old saved reply by its edited file name and opens its exact context', async ({ browser, baseURL }) => {
  const secret = generateRoomSecret(), { roomId, roomKey } = deriveRoom(secret)
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 700 } })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  const downloaded: string[] = []
  context.on('request', r => { if (r.url().includes('files.example')) downloaded.push(r.url()) })
  try {
    const page = await context.newPage()
    await page.route('**/__seed-room-history', route => route.fulfill({ contentType: 'text/html', body: '<title>Archive fixture</title>' }))
    await page.goto(new URL('/__seed-room-history', baseURL).href)
    const deviceSk = generateSecretKey(), device = getPublicKey(deviceSk)
    const now = Math.floor(Date.now() / 1000), old = now - 95 * 86400
    const credential = await createDeviceCredential({ identity: localIdentity(generateSecretKey()), roomId, devicePubkey: device, now: () => old - 60, expiresAt: now + 3600 })
    const participant = credential.pubkey
    const message = (id: string, text: string, sentAt: number, extra: Partial<ChatMessage> = {}) =>
      encodeChatEvent({ id, participant, device, credential, text, sentAt, ...extra }, { roomId, roomKey, deviceSk })
    const parent = { participant, messageId: 'quarterly-minutes' }
    const events = [message(parent.messageId, 'September meeting minutes', old),
      message('old-reply', 'First copy', old + 1, { reply: parent, thread: parent }),
      message('old-edit', 'Agreed minutes attached', old + 2, { replaces: 'old-reply', attachments: [{
        event: '12'.repeat(32), sha256: 'ab'.repeat(32), url: 'https://files.example/' + 'ab'.repeat(32),
        key: 'cd'.repeat(32), name: 'September-approved.pdf', size: 65000, type: 'application/pdf',
      }] }),
      message('withdrawn', 'September-approved.pdf obsolete copy', old + 3),
      message('withdrawal', 'Removed', old + 4, { retracts: 'withdrawn' }),
      // Desktop can fill a newly laid-out pane with one more history page.
      // Keep the selected reply outside that 100-event page on every layout.
      ...Array.from({ length: 106 }, (_, i) => message('winter-' + i, 'Intervening meeting ' + i, now - 60 * 86400 + i * 70)),
      ...Array.from({ length: 28 }, (_, i) => message('recent-' + i, 'Recent meeting note ' + i, now - 3000 + i * 70))]
    // Seed a previous-version archive with genuine encrypted signed events.
    // The production upgrade, checked reader and result jump run on next join.
    await page.evaluate(async events => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('kithmoot-room-archive-v1', 1)
        open.onupgradeneeded = () => {
          open.result.createObjectStore('keys')
          open.result.createObjectStore('events', { keyPath: 'key' }).createIndex('stream', 'stream')
        }
        open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error)
      })
      const seal = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      const name = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      const enc = (s: string) => new TextEncoder().encode(s)
      const hash = async (s: string) => [...new Uint8Array(await crypto.subtle.sign('HMAC', name, enc(s)))].map(n => n.toString(16).padStart(2, '0')).join('')
      const records = []
      for (const event of events) {
        const stream = await hash('stream\n' + event.kind + '\n' + event.tags.find(t => t[0] === 'd')![1])
        const iv = crypto.getRandomValues(new Uint8Array(12))
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc('kithmoot.room-archive.event.v1:' + stream) }, seal, enc(JSON.stringify({ event })))
        records.push({ stream, key: await hash('event\n' + event.id), version: 1, nonce: iv.buffer, ciphertext })
      }
      const tx = db.transaction(['events', 'keys'], 'readwrite')
      tx.objectStore('keys').put({ seal, name }, 'device')
      for (const record of records) tx.objectStore('events').put(record)
      await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error) })
      db.close()
    }, events)
    await page.goto(encodeRoomLink(baseURL!, { secret, name: 'Minutes', relays: [relay.href], iceUrls: [] }))
    await expect(page.locator('#displayName')).toBeVisible({ timeout: 15000 })
    await page.locator('#displayName').fill('Ada')
    await page.locator('#join').click()
    await expect(page.locator('#chatLog')).toContainText('Recent meeting note')
    await expect(page.locator('#chatLog')).not.toContainText('September-approved.pdf')
    await openRoomSearch(page)
    await page.locator('#messageSearchConversation').selectOption('')
    await page.locator('#messageSearchQuery').fill('September-approved.pdf')
    await expect(page.locator('#messageSearchResults li')).toHaveCount(0)
    await page.locator('#searchSavedHistory').click()
    await expect(page.locator('#messageSearchResults li')).toHaveCount(1)
    await expect(page.locator('#savedSearchCoverage')).toContainText('end of the accessible saved history')
    // A room update between press and release must leave the result clickable.
    await page.locator('#messageSearchResults button').hover()
    await page.mouse.down()
    const publisher = new NostrRelayPool([TEST_RELAY_WS])
    try {
      await publisher.publish(message('during-search', 'Arrived while choosing a result', now))
      await expect(page.locator('#chatLog')).toContainText('Arrived while choosing a result')
    } finally {
      publisher.close()
      await page.mouse.up()
    }
    const target = page.locator('#chatLog .searchTarget')
    await expect(target).toBeFocused()
    await expect(target).toHaveAttribute('data-message-id', 'old-reply')
    await expect(target).toHaveAttribute('data-message-author', participant)
    await expect(target).toContainText('September-approved.pdf')
    await expect(page.locator('#chatLog')).toContainText('September meeting minutes')
    expect(await page.locator('#chatLog [data-message-id]').count()).toBeLessThan(10)
    await page.locator('#returnToLatest').click()
    await expect(page.locator('#chatLog')).toContainText('Recent meeting note')
    await expect(page.locator('#chatLog')).not.toContainText('September-approved.pdf')
    // A fresh process with the ciphertext but without its device key must
    // report the missing source, even if recent chat subsequently replays.
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('kithmoot-room-archive-v1')
        open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error)
      })
      const tx = db.transaction('keys', 'readwrite')
      tx.objectStore('keys').delete('device')
      await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error) })
      db.close()
    })
    await page.reload()
    if (await page.locator('#displayName').isVisible()) {
      await page.locator('#displayName').fill('Ada')
      await page.locator('#join').click()
    }
    await expect(page.locator('#roomArea')).toBeVisible()
    await openRoomSearch(page)
    await page.locator('#messageSearchConversation').selectOption('')
    await page.locator('#messageSearchQuery').fill('September-approved.pdf')
    await page.locator('#searchSavedHistory').click()
    await expect(page.locator('#savedSearchCoverage')).toContainText('device key for saved history is unavailable')
    await expect(page.locator('#savedSearchCoverage')).not.toContainText('end of the accessible saved history')
    expect(downloaded).toEqual([])
  } finally { await context.close() }
})
