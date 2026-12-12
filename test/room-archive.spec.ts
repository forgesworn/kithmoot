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

test('offline IndexedDB archive purges expired chat after restart before reading, migration or reseeding', async ({ browser }) => {
  // A real page index and browser database, with an injectable seconds clock.
  // A whole page and part of another expire together, even beyond the first read limit.
  const bundle = (await build({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
    import { RoomArchive, BrowserRoomArchiveStorage, reseedRelays } from './app/src/room-archive.ts'
    import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
    const d = 'ab'.repeat(32), sk = generateSecretKey()
    let now = 190
    const storage = () => new BrowserRoomArchiveStorage('expiry-integration')
    export const streams = () => storage().pages.streams()
    const archive = () => new RoomArchive(storage(), crypto, { now: () => now })
    const event = (at: number, expiry?: number) => finalizeEvent({kind: 1460, created_at: at, tags: [['d', d], ...(expiry === undefined ? [] : [['expiration', String(expiry)]])], content: 'ciphertext:' + at}, sk)
    export async function olderWriter() {
      // An older v2 tab can keep the modern row but drop the page minimum
      // when rewriting its directory. A read must repair that minimum.
      now = 190
      const a = archive()
      a.keep(event(9, 250))
      await a.flushed()
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('expiry-integration')
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      try {
        const keys = await storage().keys()
        const [stream] = await storage().pages.streams()
        const header = await new Promise<any>((resolve, reject) => {
          const get = db.transaction('pages').objectStore('pages').get(stream)
          get.onsuccess = () => resolve(get.result)
          get.onerror = () => reject(get.error)
        })
        const enc = new TextEncoder()
        const aad = enc.encode('kithmoot.room-archive.page.v1:' + stream + ':' + stream)
        const bytes = await crypto.subtle.decrypt({name:'AES-GCM', iv:header.nonce, additionalData:aad}, keys.seal, header.bytes)
        const directory = JSON.parse(new TextDecoder().decode(bytes))
        directory.pages = directory.pages.map(row => row.slice(0, 4))
        header.nonce = crypto.getRandomValues(new Uint8Array(12))
        header.revision = crypto.randomUUID()
        header.bytes = await crypto.subtle.encrypt({name:'AES-GCM', iv:header.nonce, additionalData:aad}, keys.seal, enc.encode(JSON.stringify(directory)))
        const tx = db.transaction('pages', 'readwrite')
        tx.objectStore('pages').put(header)
        await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error) })
      } finally { db.close() }
      await archive().read({kind:1460, d, limit: 1, checked:true})
      now = 250
      await archive().pruneExpired()
      return counts()
    }
    export async function legacy() {
      // Reproduce a v2 archive written before the encrypted index knew about deadlines.
      const old = storage(), update = old.pages.update.bind(old.pages)
      old.pages.update = (stream, seal, incoming, ...args) => update(stream, seal,
        incoming.map(item => ({ ...item, entry: item.entry.slice(0, 3) })), ...args)
      now = 190
      const writer = new RoomArchive(old, crypto, { now: () => now })
      writer.keep(event(8, 201))
      writer.keep(event(7, 501), {quiet: true})
      await writer.flushed()
      now = 201
      const reader = archive(), query = {kind: 1460, d, limit: 1, checked: true}
      const read = await reader.read(query)
      const reseed = await reader.read({...query, reseedable: true})
      const left = await counts()
      now = 501
      await archive().pruneExpired()
      return {read: read.map(e => e.created_at), reseed, left, final: await counts()}
    }
    export async function seed() {
      const a = archive()
      const events = [event(1), event(2, 500), ...Array.from({length: 160}, (_, i) => event(3 + i, 201))]
      for (const e of events) a.keep(e)
      await a.flushed()
      return events.map(e => e.id)
    }
    async function counts() {
      const open = indexedDB.open('expiry-integration')
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      try {
        const tx = db.transaction(['events','pages'])
        return await Promise.all(['events','pages'].map(store => new Promise<number>((resolve, reject) => {
          const count = tx.objectStore(store).count()
          count.onsuccess = () => resolve(count.result)
          count.onerror = () => reject(count.error)
        })))
      } finally { db.close() }
    }
    export async function verify() {
      now = 201
      const a = archive(), query = {kind: 1460, d, limit: 2}
      const before = await counts()
      await a.pruneExpired()
      const after = await counts()
      const read = await a.read({...query, checked: true})
      const published: string[] = []
      const pool = {
        describe: () => [{url:'wss://offline.invalid', read:true, write:true}],
        query: async () => ({events: [], complete: true}),
        publishQuietly: async (_url: string, e: {id: string}) => { published.push(e.id) },
      }
      await reseedRelays(pool, a, [query], {alive: () => true, gapMs: 0, now: () => now * 1000})
      now = 190
      const snapshot = (await a.migrationSnapshot([{kind:1460, d}])).entries.map(e => e.event.id)
      const rollback = await archive().read({...query, limit:200, checked:true})
      now = 500
      await Promise.all([a.pruneExpired(), archive().pruneExpired()])
      return {read: read.map(e => e.id), published, snapshot, before, after,
        rollback: rollback.map(e => e.id), last: await counts()}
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
    expect(await page.evaluate('ArchiveFixture.streams()')).toEqual([])
    const ids = await page.evaluate('ArchiveFixture.seed()') as string[]
    expect(await page.evaluate('ArchiveFixture.streams()')).toHaveLength(1)
    // Reload replaces the JS archive, keys and session cache while retaining IndexedDB.
    await page.reload()
    await page.addScriptTag({ content: bundle })
    const result = await page.evaluate('ArchiveFixture.verify()') as {
      read: string[]; published: string[]; snapshot: string[]; rollback: string[]
      before: number[]; after: number[]; last: number[]
    }
    expect(result.read).toEqual([ids[1], ids[0]])
    expect(result.published).toEqual([ids[1], ids[0]])
    expect(result.before[0]).toBe(162)
    expect(result.before[1]).toBeGreaterThan(2)
    expect(result.after).toEqual([2, 2]) // Two events, one page and its directory.
    expect(result.snapshot.sort()).toEqual(ids.slice(0, 2).sort())
    expect(result.rollback).toEqual([ids[1], ids[0]])
    expect(result.last).toEqual([1, 2])
    expect(await page.evaluate('ArchiveFixture.olderWriter()')).toEqual([1, 2])
    expect(await page.evaluate('ArchiveFixture.legacy()')).toEqual({
      read: [7], reseed: [expect.objectContaining({ created_at: 1 })], left: [2, 2], final: [1, 2],
    })
  } finally {
    await context.close()
  }
})

test('starting the app clears expired chat in an unopened room and keeps its other records', async ({ browser, baseURL }) => {
  const bundle = (await build({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
    import { RoomArchive, BrowserRoomArchiveStorage } from './app/src/room-archive.ts'
    import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
    let changed: string | undefined
    export function notify() {
      const channel = new BroadcastChannel('kithmoot.archive-deadlines.v1')
      channel.postMessage(changed)
      channel.close()
    }
    export async function seed(sibling = false) {
      const d = 'cd'.repeat(32), sk = generateSecretKey(), now = Math.floor(Date.now() / 1000)
      const a = new RoomArchive(new BrowserRoomArchiveStorage(), crypto, {
        now: () => now - 1000,
        onEarlierDeadline: stream => { changed = stream },
      })
      for (const [kind, timed] of [[1460, true], [1460, false], [1462, true]]) {
        if (sibling && !(timed && kind === 1460)) continue
        const tags = [['d', d]]
        if (timed) tags.push(['expiration', String(now - 10)])
        a.keep(finalizeEvent({kind, tags, created_at: now - 1200, content: 'sealed'}, sk), {quiet: true})
      }
      await a.flushed()
    }
  ` }, bundle: true, write: false, format: 'iife', globalName: 'StartupFixture' })).outputFiles[0]!.text
  const context = await contextFor(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.route('**/__seed-room-history', r => r.fulfill({ contentType: 'text/html', body: '<title>Archive fixture</title>' }))
    await page.goto(new URL('/__seed-room-history', baseURL).href)
    await page.addScriptTag({ content: bundle })
    await page.evaluate('StartupFixture.seed()')
    const counts = () => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('kithmoot-room-archive-v1')
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      try {
        const events = db.transaction('events').objectStore('events')
        return await new Promise<number[]>((resolve, reject) => {
          const read = events.getAll()
          read.onerror = () => reject(read.error)
          read.onsuccess = () => {
            const counts = new Map<string, number>()
            for (const row of read.result) counts.set(row.stream, (counts.get(row.stream) ?? 0) + 1)
            resolve([...counts.values()].sort())
          }
        })
      } finally { db.close() }
    })
    expect(await counts()).toEqual([1, 2])
    await page.goto(baseURL!)
    await expect(page.locator('#home:visible, #rooms:visible').first()).toBeVisible()
    await expect.poll(counts, { timeout: 15_000 }).toEqual([1, 1])
    // A tab that writes an earlier deadline may close immediately. Delay
    // the signal until we have measured the newly committed ciphertext.
    const sibling = await context.newPage()
    await sibling.route('**/__writer', r => r.fulfill({ contentType: 'text/html', body: '<title>Writer</title>' }))
    await sibling.goto(new URL('/__writer', baseURL).href)
    await sibling.addScriptTag({ content: bundle })
    await sibling.evaluate('StartupFixture.seed(true)')
    expect(await counts()).toEqual([1, 2])
    await sibling.evaluate('StartupFixture.notify()')
    await sibling.close()
    await expect.poll(counts).toEqual([1, 1])
  } finally { await context.close() }
})
