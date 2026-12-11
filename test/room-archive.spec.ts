import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { deriveRoom, encodeJoinUrl, generateRoomSecret } from '../src/room.js'
import { TEST_RELAY_HTTP } from './relays.js'
import { build } from 'esbuild'

// A room's history is as durable as the devices that saw it, not the relay
// that happened to keep it. On 27 September 2026 a two-person room showed
// 425 messages on one device and none on another, because only one relay
// still held the chat and no client kept a copy. Here the relay forgets the
// room outright: the device that was there still opens on its history, and
// puts it back, so a newcomer reads it from the relay again.

function testRelay(baseURL: string): string {
  const url = new URL('/__test-relay', baseURL)
  url.protocol = 'wss:'
  return url.href
}

async function contextFor(browser: Browser, baseURL: string): Promise<BrowserContext> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
  await context.route('**/turn', r => r.fulfill({ status: 503, body: '' }))
  await context.routeWebSocket(url => url.protocol === 'wss:' && url.href !== testRelay(baseURL), ws => ws.close())
  return context
}

async function join(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url)
  // A browser that has joined the room before goes straight back in.
  await expect(page.locator('#roomArea:visible, #displayName:visible').first()).toBeVisible({ timeout: 60_000 })
  if (await page.locator('#displayName').isVisible()) {
    await page.locator('#displayName').fill(name)
    await page.locator('#join').click()
  }
  await expect(page.locator('#roomArea')).toBeVisible()
}

/** How many of the room's main chat events the relay holds; `forget`
 *  drops them all first. */
async function stored(roomId: string, forget = false): Promise<number> {
  const response = await fetch(`${TEST_RELAY_HTTP}/__stored?kind=1460&d=${roomId}`, { method: forget ? 'DELETE' : 'GET' })
  return (await response.json() as { count: number }).count
}

test('a room its relay forgot still opens on its history, and the device that kept it puts it back', async ({ browser, baseURL }) => {
  const secret = generateRoomSecret()
  const { roomId } = deriveRoom(secret)
  const url = encodeJoinUrl(baseURL!, secret, [testRelay(baseURL!)])
  const kept = await contextFor(browser, baseURL!)
  const newcomer = await contextFor(browser, baseURL!)
  try {
    const first = await kept.newPage()
    await join(first, url, 'Keeper of history')
    const said = ['The first thing said', 'The second thing said', 'The third thing said']
    for (const text of said) {
      await first.locator('#chatInput').fill(text)
      await first.locator('#chatInput').press('Enter')
    }
    await expect(first.locator('#chatLog .msg')).toHaveCount(said.length)
    await expect.poll(() => stored(roomId)).toBeGreaterThanOrEqual(said.length)
    const held = await stored(roomId)
    await first.close()

    // The relay forgets the room's chat, as a public relay does.
    expect(await stored(roomId, true)).toBe(0)

    // The same browser comes back: its history is on screen with no relay
    // holding any of it.
    const again = await kept.newPage()
    await join(again, url, 'Keeper of history')
    for (const text of said) await expect(again.locator('#chatLog')).toContainText(text)
    await expect(again.locator('#chatLog .msg')).toHaveCount(said.length)

    // And it hands the originals back to the relay.
    await expect.poll(() => stored(roomId), { timeout: 60_000 }).toBe(held)

    // So somebody who was never here reads them off the relay.
    const reader = await newcomer.newPage()
    await join(reader, url, 'Newcomer')
    for (const text of said) await expect(reader.locator('#chatLog')).toContainText(text)
  } finally {
    await kept.close()
    await newcomer.close()
  }
})

test('offline IndexedDB archive skips expired chat across restart and does not reseed it', async ({ browser }) => {
  // A real page index and browser database, with an injectable seconds clock.
  // The three newest rows expire together; a limit of two must page past them.
  const bundle = (await build({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
    import { RoomArchive, BrowserRoomArchiveStorage, reseedRelays } from './app/src/room-archive.ts'
    import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
    const d = 'ab'.repeat(32), sk = generateSecretKey()
    let now = 100
    const storage = () => new BrowserRoomArchiveStorage('expiry-integration')
    const archive = () => new RoomArchive(storage(), crypto, { now: () => now })
    const event = (at: number, expiry?: number) => finalizeEvent({kind: 1460, created_at: at, tags: [['d', d], ...(expiry === undefined ? [] : [['expiration', String(expiry)]])], content: 'ciphertext:' + at}, sk)
    export async function seed() {
      const a = archive()
      const events = [event(1), event(2, 500), event(3, 101), event(4, 101), event(5, 101)]
      for (const e of events) a.keep(e)
      await a.flushed()
      return events.map(e => e.id)
    }
    export async function verify() {
      now = 101
      const a = archive(), query = {kind: 1460, d, limit: 2}
      const read = await a.read(query)
      const published: string[] = []
      const pool = {
        describe: () => [{url:'wss://offline.invalid', read:true, write:true}],
        query: async () => ({events: [], complete: true}),
        publishQuietly: async (_url: string, e: {id: string}) => { published.push(e.id) },
      }
      await reseedRelays(pool, a, [query], {alive: () => true, gapMs: 0, now: () => now * 1000})
      return {read: read.map(e => e.id), published, snapshot: (await a.migrationSnapshot([{kind:1460, d}])).entries.map(e => e.event.id)}
    }
  ` }, bundle: true, write: false, format: 'iife', globalName: 'ArchiveFixture' })).outputFiles[0]!.text
  const context = await browser.newContext({ serviceWorkers: 'block' })
  try {
    await context.route('**/*', route => route.request().url() === 'https://archive.test/'
      ? route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Archive fixture</title>' })
      : route.abort())
    const page = await context.newPage()
    await page.goto('https://archive.test/')
    await page.addScriptTag({ content: bundle })
    const ids = await page.evaluate('ArchiveFixture.seed()') as string[]
    // Reload replaces the JS archive, keys and session cache while retaining IndexedDB.
    await page.reload()
    await page.addScriptTag({ content: bundle })
    const result = await page.evaluate('ArchiveFixture.verify()') as {read: string[]; published: string[]; snapshot: string[]}
    expect(result.read).toEqual([ids[1], ids[0]])
    expect(result.published).toEqual([ids[1], ids[0]])
    expect(result.snapshot.sort()).toEqual([...ids].sort())
  } finally {
    await context.close()
  }
})
