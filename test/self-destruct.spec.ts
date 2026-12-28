import { test, expect, request as playwrightRequest, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { allowTestFileStorage, openNewRoomForm, openRoomDetails, leaveRoom, TEST_RELAY_HTTP, nameCreator, showChats } from './browser.js'
import { openRoomUrl } from './relays.js'
import { encodeRoomLink, parseRoomLink } from '../src/link.js'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { deriveInvitationId } from '../src/invitation.js'

// Self-destructing rooms, against the local test relay. The test build
// offers an end `VITE_TEST_ROOM_END_SECONDS` away (playwright.config.ts), so
// a room can be watched to its end; a real build never offers it.

const TEST_END_SECONDS = 90

async function device(browser: Browser, baseURL: string): Promise<BrowserContext> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 740 } })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.addInitScript(relay => {
    const Native = window.WebSocket
    /** A relay that takes the connection and never answers, as one that
     *  drops packets does: it neither opens nor fails until closed. */
    class Silent extends EventTarget {
      static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3
      readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3
      readyState = 0; protocol = ''; extensions = ''; bufferedAmount = 0; binaryType: BinaryType = 'blob'
      onopen: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      constructor(readonly url: string) { super() }
      send(): void { throw new DOMException('Still in CONNECTING state.', 'InvalidStateError') }
      close(): void {
        if (this.readyState >= 2) return
        this.readyState = 3
        setTimeout(() => { const event = new CloseEvent('close', { code: 1006, wasClean: false }); this.onclose?.(event); this.dispatchEvent(event) }, 0)
      }
    }
    // Set per tab by a test, so a reload keeps it.
    const silent = (): string[] => { try { return JSON.parse(sessionStorage.getItem('e2e.silentRelays') ?? '[]') as string[] } catch { return [] } }
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        const defaults = ['wss://relay.trotters.cc', 'wss://nostr.mom', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://purplepag.es', 'wss://relay.damus.io', 'wss://nostr.oxtr.dev', 'wss://relay.ditto.pub', 'wss://nostr.data.haus', 'wss://offchain.pub']
        if (silent().includes(String(url).replace(/\/$/, ''))) return new Silent(String(url)) as unknown as WebSocket
        const target = defaults.includes(String(url).replace(/\/$/, '')) ? relay : String(url)
        if (target !== relay) throw new Error('External relay blocked by self-destruct acceptance test')
        super(target, protocols)
      }
    }
  }, relay.href)
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  return context
}

/** Every event a page publishes, as sent. */
function recordPublished(page: Page, sent: Event[] = []): Event[] {
  page.on('websocket', socket => socket.on('framesent', frame => {
    try {
      const message = JSON.parse(String(frame.payload))
      if (Array.isArray(message) && message[0] === 'EVENT' && message[1] && typeof message[1] === 'object') sent.push(message[1] as Event)
    } catch { /* Not a relay frame. */ }
  }))
  return sent
}

async function enter(page: Page, link: string, name: string) {
  await openRoomUrl(page, link)
  await expect(page.locator('#join:visible, #roomArea:visible').first()).toBeVisible()
  // A room this device has joined opens by itself; an invitation gets the door.
  if (!await page.locator('#roomArea').isVisible()) {
    await page.locator('#displayName').fill(name)
    await page.locator('#join').click()
  }
  await expect(page.locator('#roomArea')).toBeVisible()
}

/** Everything this browser still holds that names the room or its link:
 *  local and session storage, keys and values. */
async function traces(page: Page, names: string[], expectedOrigin?: string): Promise<string[]> {
  return page.evaluate(({ names, expectedOrigin }) => {
    if (expectedOrigin !== undefined && location.origin !== expectedOrigin) return ['storage inspection awaits the app origin']
    const found: string[] = []
    for (const storage of [localStorage, sessionStorage]) {
      for (const key of Object.keys(storage)) {
        const value = storage.getItem(key) ?? ''
        if (names.some(name => key.includes(name) || value.includes(name))) found.push(key)
      }
    }
    return found
  }, { names, expectedOrigin })
}

/** How many sealed events the room archive holds, in every conversation. */
async function archived(page: Page): Promise<number> {
  return page.evaluate(() => new Promise<number>(resolve => {
    const open = indexedDB.open('kithmoot-room-archive-v1')
    open.onerror = () => resolve(0)
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains('events')) { db.close(); resolve(0); return }
      const count = db.transaction('events', 'readonly').objectStore('events').count()
      count.onsuccess = () => { db.close(); resolve(count.result) }
      count.onerror = () => { db.close(); resolve(0) }
    }
  }))
}

interface BlobCall { method: string; hash: string; auth?: Event; status?: number }

/** Every Blossom upload and delete a page sends, with its authorisation
 *  decoded and the hash it names (from the upload's answer, or the URL). */
function recordBlossom(page: Page, calls: BlobCall[] = []): BlobCall[] {
  page.on('requestfinished', async req => {
    const url = new URL(req.url())
    const upload = req.method() === 'PUT' && url.pathname === '/upload'
    const blob = req.method() === 'DELETE' && url.pathname.startsWith('/blossom/')
    if (!upload && !blob) return
    const header = req.headers()['authorization']
    const auth = header?.startsWith('Nostr ') ? JSON.parse(Buffer.from(header.slice('Nostr '.length), 'base64').toString('utf8')) as Event : undefined
    const response = await req.response()
    const hash = upload ? (await response?.json().catch(() => ({})) as { sha256?: string }).sha256 ?? '' : url.pathname.slice('/blossom/'.length)
    calls.push({ method: req.method(), hash, ...(auth ? { auth } : {}), ...(response ? { status: response.status() } : {}) })
  })
  page.on('requestfailed', req => {
    const url = new URL(req.url())
    if (req.method() === 'DELETE' && url.pathname.startsWith('/blossom/')) calls.push({ method: 'DELETE', hash: url.pathname.slice('/blossom/'.length) })
  })
  return calls
}

/** Share a file into the room's chat from this page. */
async function shareFile(page: Page, baseURL: string, name: string) {
  await allowTestFileStorage(page, new URL(baseURL).origin)
  await page.locator('#attachFile').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(`${name} contents`) })
  await expect(page.locator('#attachStaged .attachChip')).toHaveCount(1)
  await page.locator('#chatForm button[type=submit]').click()
  await expect(page.locator('#chatLog .attachment').filter({ hasText: name })).toBeVisible()
}

/** Whether the test Blossom store still serves a blob, asked from outside
 *  the browser. */
async function stored(hash: string): Promise<boolean> {
  const api = await playwrightRequest.newContext()
  try { return (await api.get(`${TEST_RELAY_HTTP}/blossom/${hash}`)).status() === 200 } finally { await api.dispose() }
}

/** Each upload this page made was asked to be deleted, with a valid BUD-02
 *  authorisation from the key that uploaded it, and the bytes are gone. */
async function expectOwnUploadsDeleted(calls: BlobCall[]) {
  const uploads = calls.filter(c => c.method === 'PUT' && c.hash)
  expect(uploads.length).toBeGreaterThan(0)
  for (const upload of uploads) {
    await expect.poll(() => calls.some(c => c.method === 'DELETE' && c.hash === upload.hash && c.status === 200), { timeout: 30_000 }).toBe(true)
    const del = calls.find(c => c.method === 'DELETE' && c.hash === upload.hash && c.status === 200)!
    expect(verifyEvent(del.auth!)).toBe(true)
    expect(del.auth!.kind).toBe(24242)
    expect(del.auth!.tags).toContainEqual(['t', 'delete'])
    expect(del.auth!.tags).toContainEqual(['x', upload.hash])
    expect(del.auth!.pubkey).toBe(upload.auth!.pubkey)
    expect(await stored(upload.hash)).toBe(false)
  }
  // Nobody else's file was asked for.
  const own = new Set(uploads.map(u => u.hash))
  expect(calls.filter(c => c.method === 'DELETE').every(c => own.has(c.hash))).toBe(true)
}

/** Every event id a kind 5 this page sent asked to delete. */
function deletionsAsked(sent: Event[]): Set<string> {
  return new Set(sent.filter(e => e.kind === 5).flatMap(e => e.tags.filter(t => t[0] === 'e').map(t => t[1]!)))
}

test('a room self-destructs at its end on every device, including one that was away', async ({ browser, baseURL }, info) => {
  test.setTimeout(360_000)
  const contexts: BrowserContext[] = []
  try {
    const owner = await device(browser, baseURL!); contexts.push(owner)
    // Observe the short visual at insertion: slow test RPCs must not miss it.
    await owner.addInitScript(() => {
      new MutationObserver(records => {
        for (const record of records) for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof HTMLElement) || node.id !== 'destructEffect') continue
          // Dynamic startup can insert the effect before the root unhides
          // the document. Keep measuring the real node until it is visible
          // or removed; a hidden effect must still fail the assertion below.
          const measure = () => {
            if (!node.isConnected) return
            const visible = node.getBoundingClientRect().width > 0
            ;(window as unknown as { destructVisual: unknown }).destructVisual = {
              text: node.textContent, role: node.getAttribute('role'), visible,
            }
            if (!visible) requestAnimationFrame(measure)
          }
          measure()
        }
      }).observe(document, { childList: true, subtree: true })
    })
    const page = await owner.newPage()
    if (info.project.name === 'chromium-desktop') await page.setViewportSize({ width: 1280, height: 800 })
    const sent = recordPublished(page)
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Short fuse')
    await page.locator('#roomEnds').selectOption('test')
    // D1: a dated room self-destructs unless the person says otherwise, and
    // the form says what that can and cannot do.
    await expect(page.locator('#roomWhenEndsLabel')).toHaveText('When it ends')
    await expect(page.locator('#roomWhenEnds')).toHaveValue('destruct')
    await expect(page.locator('#roomWhenEndsHint')).toContainText('Someone could still have kept a copy')
    await nameCreator(page, 'Host')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const link = await page.locator('#shareUrl').inputValue()
    const invitationId = deriveInvitationId(parseRoomLink(link).invitation!)
    const roomId = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('kithmoot.room.'))!.slice('kithmoot.room.'.length))

    // The countdown, in words and with a fuse, green while there is time.
    const pill = page.locator('#roomEndsLine')
    await expect(pill).toBeVisible()
    await expect(pill).toHaveAttribute('data-stage', 'green')
    await expect(pill.locator('.fuseText')).toContainText('Self-destructs in')
    await expect(pill.locator('.fuseSpoken')).toContainText('Self-destructs in')
    await expect(pill.locator('svg.fuseIcon')).toHaveCount(1)
    await expect(page.locator('#roomFuse')).toBeVisible()
    await expect(page.locator('#roomFuseClock')).toHaveText(/00:01:\d{2}/)
    await expect(page.locator('#roomFuse')).toHaveAttribute('data-stage', 'green')

    await page.locator('#chatInput').fill('Burn after reading')
    await page.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Burn after reading')
    const hostBlobs = recordBlossom(page)
    await shareFile(page, baseURL!, 'burn.txt')

    // A second device joins, speaks, then goes away before the end with
    // everything it keeps still on disk.
    const away = await device(browser, baseURL!); contexts.push(away)
    let other = await away.newPage()
    const awaySent = recordPublished(other)
    await enter(other, link, 'Guest')
    await other.locator('#chatInput').fill('Guest was here')
    await other.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Guest was here')
    await expect(other.locator('#roomEndsLine')).toHaveAttribute('data-stage', /green|final/)
    const guestDevice = awaySent.find(e => e.kind === 1460)?.pubkey
    expect(guestDevice).toBeTruthy()
    await other.close()

    // The final minute: a banner across the chat, the pill red.
    await expect(page.locator('#fuseBanner')).toBeVisible({ timeout: TEST_END_SECONDS * 1000 })
    await expect(page.locator('#fuseBanner')).toContainText('Save anything you need now')
    await expect(pill).toHaveAttribute('data-stage', 'final')
    await expect(page.locator('#fuseAnnounce')).toHaveText('This room self-destructs in under a minute. Save anything you need now.')

    // The end: the room goes, with no question asked.
    await expect(page.locator('#roomArea')).toBeHidden({ timeout: (TEST_END_SECONDS + 30) * 1000 })
    await expect(page.locator('#status')).toContainText('This room self-destructed.', { timeout: 90_000 })
    await expect.poll(() => page.evaluate(() => (window as unknown as { destructVisual: unknown }).destructVisual)).toEqual({
      text: 'Room self-destructedThe room is gone from this device', role: 'status', visible: true,
    })
    const hostDevice = sent.find(e => e.kind === 1460)!.pubkey
    const hostEvents = sent.filter(e => e.pubkey === hostDevice && e.kind !== 5).map(e => e.id)
    await expect.poll(() => hostEvents.filter(id => !deletionsAsked(sent).has(id)).length, { timeout: 30_000 }).toBeLessThan(hostEvents.length)
    // Its own chat and roster, asked to be deleted.
    const asked = deletionsAsked(sent)
    const chat = sent.find(e => e.kind === 1460 && e.pubkey === hostDevice)!
    expect(asked.has(chat.id)).toBe(true)
    // The file it shared, deleted from the file server by the key that put it there.
    await expectOwnUploadsDeleted(hostBlobs)
    // The tombstone row, naming no room, and nothing left that does.
    await expect(page.locator('#roomList .tombstoneRow')).toHaveCount(1)
    await expect(page.locator('#roomList .tombstoneRow')).toContainText('A room self-destructed ·')
    await expect(page.locator('#roomList .tombstoneRow')).not.toContainText('Short fuse')
    await expect(page.locator('#roomList .roomRow:not(.tombstoneRow)')).toHaveCount(0)
    await expect.poll(() => traces(page, [roomId, invitationId])).toEqual([])
    await expect.poll(() => archived(page)).toBe(0)

    // A new page has no live session or in-memory cleanup state to rely on.
    await page.close()
    const reopened = await owner.newPage()
    await reopened.goto(baseURL!)
    await expect(reopened.locator('#roomList .tombstoneRow')).toHaveCount(1)
    await expect(reopened.locator('#roomList .roomRow:not(.tombstoneRow)')).toHaveCount(0)
    await expect.poll(() => traces(reopened, [roomId, invitationId])).toEqual([])
    await expect.poll(() => archived(reopened)).toBe(0)

    // The device that was away comes back after the end and does the same
    // at launch, from what it stored.
    other = await away.newPage()
    recordPublished(other, awaySent)
    await other.goto(baseURL!)
    await expect(other.locator('#roomList .tombstoneRow')).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(() => [...deletionsAsked(awaySent)].length, { timeout: 30_000 }).toBeGreaterThan(0)
    const guestChat = awaySent.find(e => e.kind === 1460 && e.pubkey === guestDevice)!
    expect(deletionsAsked(awaySent).has(guestChat.id)).toBe(true)
    await expect.poll(() => traces(other, [roomId, invitationId])).toEqual([])
    await expect.poll(() => archived(other)).toBe(0)

    // Dismiss takes the row away.
    await other.locator('#roomList .tombstoneRow [data-action="dismiss"]').click()
    await expect(other.locator('#roomList .tombstoneRow')).toHaveCount(0)
  } finally {
    for (const context of contexts) await context.close().catch(() => {})
  }
})

test('the authority makes a room with no end self-destruct now: both devices tidy it away', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'one browser project is enough')
  test.setTimeout(120_000)
  const contexts: BrowserContext[] = []
  try {
    const owner = await device(browser, baseURL!); contexts.push(owner)
    const page = await owner.newPage()
    const sent = recordPublished(page)
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Planning')
    // No end: no choice at creation; Self-destruct now is the way (D5).
    await expect(page.locator('#roomWhenEndsRow')).toBeHidden()
    await nameCreator(page, 'Host')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const link = await page.locator('#shareUrl').inputValue()
    await expect(page.locator('#roomEndsLine')).toBeHidden()
    const roomId = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('kithmoot.room.'))!.slice('kithmoot.room.'.length))

    const hostBlobs = recordBlossom(page)
    await shareFile(page, baseURL!, 'host-notes.txt')

    const member = await device(browser, baseURL!); contexts.push(member)
    const other = await member.newPage()
    const memberSent = recordPublished(other)
    const memberBlobs = recordBlossom(other)
    await enter(other, link, 'Member')
    await other.locator('#chatInput').fill('Member here')
    await other.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Member here')
    await shareFile(other, baseURL!, 'member-notes.txt')
    await expect(page.locator('#chatLog .attachment').filter({ hasText: 'member-notes.txt' })).toBeVisible()
    await openRoomDetails(other)
    await expect(other.locator('#selfDestructNow')).toBeHidden()
    await other.locator('#roomSheetClose').click()

    await openRoomDetails(page)
    await page.locator('#selfDestructNow').click()
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toContainText('Self-destruct Planning now?')
    await expect(dialog).toContainText('asks the file server to delete the files each device shared')
    await expect(dialog).toContainText('This cannot be undone.')
    await page.locator('#actionConfirm').click()

    for (const who of [page, other]) {
      await expect(who.locator('#roomArea')).toBeHidden({ timeout: 45_000 })
      await expect(who.locator('#status')).toContainText('This room self-destructed.')
      await expect(who.locator('#roomList .tombstoneRow')).toHaveCount(1)
      await expect.poll(() => traces(who, [roomId])).toEqual([])
    }
    // The closing rekey carried the flag; the plain retirement did not.
    const retirement = sent.find(e => e.kind === 1461)!
    expect(retirement.content).not.toContain('destruct')
    const memberDevice = memberSent.find(e => e.kind === 1460)!.pubkey
    const memberChat = memberSent.find(e => e.kind === 1460 && e.pubkey === memberDevice)!
    await expect.poll(() => deletionsAsked(memberSent).has(memberChat.id), { timeout: 30_000 }).toBe(true)
    // Each device deleted the file it shared from the file server, and
    // only that: the other's is the other's to delete.
    await expectOwnUploadsDeleted(hostBlobs)
    await expectOwnUploadsDeleted(memberBlobs)
    for (const who of [page, other]) expect(await who.evaluate(() => localStorage.getItem('kithmoot.blob-deletes.v1'))).toBeNull()
  } finally {
    for (const context of contexts) await context.close().catch(() => {})
  }
})

test('self-destruct now with a room relay that never answers: the room is left, other rooms stay open, and the tidy-up finishes once the relay is back', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'one browser project is enough')
  test.setTimeout(240_000)
  const context = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    const warnings: string[] = []
    page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()) })
    await page.goto(baseURL!)
    // Another room in the list, to open while this one is tidied away.
    const secret = generateRoomSecret()
    const otherRoom = { name: 'Other', roomId: deriveRoom(secret).roomId, link: encodeRoomLink(baseURL!, { secret, name: 'Other', relays: ['wss://offchain.pub'], iceUrls: [] }), openedAt: 1, readAt: 0 }
    await page.evaluate(room => localStorage.setItem('kithmoot.room.' + room.roomId, JSON.stringify(room)), otherRoom)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Planning')
    await nameCreator(page, 'Host')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const link = await page.locator('#shareUrl').inputValue()
    const roomId = await page.evaluate(other => Object.keys(localStorage).find(key => key.startsWith('kithmoot.room.') && !key.endsWith(other))!.slice('kithmoot.room.'.length), otherRoom.roomId)
    // From here on one of the room's relays takes connections and never
    // answers, so its history cannot be read.
    const silent = parseRoomLink(link).relays[0]!.replace(/\/$/, '')
    await page.evaluate(url => sessionStorage.setItem('e2e.silentRelays', JSON.stringify([url])), silent)

    // A mark a reload would wipe: leaving is done in this page.
    const sentinel = () => page.evaluate(() => (window as unknown as { e2eSentinel?: number }).e2eSentinel)
    await page.evaluate(() => { (window as unknown as { e2eSentinel?: number }).e2eSentinel = 1 })
    await openRoomDetails(page)
    await page.locator('#selfDestructNow').click()
    const confirmed = Date.now()
    await page.locator('#actionConfirm').click()
    // The room is ended for everyone, and the person is back on the rooms
    // list at once. Deleting it goes on behind, however long a relay takes
    // (here three 15 s reads that never answer).
    await expect(page.locator('#roomArea')).toBeHidden({ timeout: 15_000 })
    const leftMs = Date.now() - confirmed
    console.log(`LEFT-MS ${leftMs}`)
    expect(leftMs).toBeLessThan(12_000)
    const busy = page.locator('#roomBusyDialog')
    await expect(busy).toBeHidden()
    expect(await sentinel()).toBe(1)
    await expect(page.locator('#status')).toContainText('Deleting it from this device')
    await showChats(page)
    // Only its own row is held, and says why.
    const planning = page.locator('#roomList .roomRow').filter({ hasText: 'Planning' })
    await expect(planning).toContainText('Deleting from this device…')
    await expect(planning.locator('[data-action=open]')).toBeDisabled()

    // Every other room opens meanwhile, and the try that fails behind it
    // neither takes the person out of it nor speaks over it.
    const before = warnings.length
    const other = page.locator('#roomList').getByRole('button', { name: 'Open Other', exact: true })
    await expect(other).toBeEnabled()
    await other.click()
    await expect(page.locator('#join:visible, #roomArea:visible').first()).toBeVisible({ timeout: 30_000 })
    if (await page.locator('#join').isVisible()) await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('#roomTitle')).toHaveText('Other')
    await expect.poll(() => warnings.slice(before).some(text => text.includes('self-destruct did not finish')),
      { message: 'the tidy-up should fail while the relay is silent', timeout: 120_000 }).toBe(true)
    await expect(page.locator('#roomArea')).toBeVisible()
    await expect(page.locator('#roomTitle')).toHaveText('Other')
    await expect(page.locator('#status')).not.toContainText('will try again by itself')
    expect(await sentinel()).toBe(1)
    // What the next try needs is kept.
    expect((await traces(page, [roomId])).length).toBeGreaterThan(0)

    // A reload does not bring the room back: it is tried again at once, in
    // the background, holding only its own row. Leaving Other reloads at
    // Other's own door, so the rooms list is opened afresh.
    await leaveRoom(page)
    await expect(page.locator('#roomArea')).toBeHidden({ timeout: 30_000 })
    await page.goto(baseURL!)
    await showChats(page)
    await expect(planning).toContainText('Deleting from this device…', { timeout: 30_000 })
    await expect(planning.locator('[data-action=open]')).toBeDisabled()
    await expect(other).toBeEnabled()
    await expect(busy).toBeHidden()

    // The relay answers again: the next try finishes the job.
    await page.evaluate(() => sessionStorage.removeItem('e2e.silentRelays'))
    await page.reload()
    await expect(page.locator('#roomList .tombstoneRow')).toHaveCount(1, { timeout: 60_000 })
    await expect.poll(() => traces(page, [roomId]), { timeout: 30_000 }).toEqual([])
    await other.click()
    await expect(page.locator('#join:visible, #roomArea:visible').first()).toBeVisible()
  } finally {
    await context.close().catch(() => {})
  }
})

for (const [flagged, path] of [[true, 'rooms list'], [false, 'rooms list'], [false, 'room link']] as const) {
  test(`a member away when the room is made to self-destruct tidies it away from the ${path} (${flagged ? 'flagged at creation' : 'flagged only at closure'})`, async ({ browser, baseURL }, info) => {
    test.skip(info.project.name === 'chromium-desktop', 'one browser project is enough')
    test.setTimeout(150_000)
    const contexts: BrowserContext[] = []
    try {
      const owner = await device(browser, baseURL!); contexts.push(owner)
      const page = await owner.newPage()
      await page.goto(baseURL!)
      await openNewRoomForm(page)
      await page.locator('#roomName').fill('Away')
      // Flagged at creation: a week-long room that self-destructs. Not: a
      // room with no end, made to self-destruct only by its closing rekey.
      if (flagged) await page.locator('#roomEnds').selectOption('7')
      await nameCreator(page, 'Host')
      await page.locator('#create').click()
      await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      const link = await page.locator('#shareUrl').inputValue()
      const roomId = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('kithmoot.room.'))!.slice('kithmoot.room.'.length))

      const away = await device(browser, baseURL!); contexts.push(away)
      let other = await away.newPage()
      const awaySent = recordPublished(other)
      await enter(other, link, 'Member')
      await other.locator('#chatInput').fill('Said before going away')
      await other.locator('#chatInput').press('Enter')
      await expect(page.locator('#chatLog')).toContainText('Said before going away')
      const memberChat = awaySent.find(e => e.kind === 1460)!
      // Away: the tab closed, with the rooms list's watch closed too.
      await other.goto('about:blank')
      await other.close()

      await openRoomDetails(page)
      await page.locator('#selfDestructNow').click()
      await page.locator('#actionConfirm').click()
      await expect(page.locator('#status')).toContainText('This room self-destructed.', { timeout: 45_000 })

      other = await away.newPage()
      recordPublished(other, awaySent)
      // Back on the rooms list, or at the room's own link: a kept member's
      // door offers Join (or joins by itself), and joining finds the closing
      // rekey, which takes the member out to the rooms list. Or the door has
      // already learnt the room ended, and deletes it without a Join.
      if (path === 'rooms list') await other.goto(baseURL!)
      else {
        await openRoomUrl(other, link)
        await expect(other.locator('#join:visible, #arrivalTitle:has-text("ended"):visible, #rooms:visible').first()).toBeVisible()
        // The door may learn it first, and then Join is not needed.
        if (await other.locator('#join').isVisible()) await other.locator('#join').click({ timeout: 10_000 }).catch(() => {})
      }
      await expect.poll(() => deletionsAsked(awaySent).has(memberChat.id), { timeout: 45_000 }).toBe(true)
      await expect.poll(async () => {
        try { return await traces(other, [roomId], new URL(baseURL!).origin) }
        catch (error) {
          // A tab that navigates meanwhile loses its context. That is pending,
          // never proof of erasure: the next audit reads the app's own storage.
          if (error instanceof Error && error.message.includes('Execution context was destroyed, most likely because of a navigation')) return ['storage inspection awaits navigation']
          throw error
        }
      }, { timeout: 30_000 }).toEqual([])
      await other.goto(baseURL!)
      await expect(other.locator('#roomList .tombstoneRow')).toHaveCount(1)
    } finally {
      for (const context of contexts) await context.close().catch(() => {})
    }
  })
}

test('a dated room that keeps a read-only copy counts down in grey and is not wiped', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'one browser project is enough')
  test.setTimeout(180_000)
  const context = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    const sent = recordPublished(page)
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Kept')
    await page.locator('#roomEnds').selectOption('test')
    await page.locator('#roomWhenEnds').selectOption('keep')
    await nameCreator(page, 'Host')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#roomEndsLine')).toHaveAttribute('data-stage', 'neutral')
    await expect(page.locator('#roomEndsLine .fuseText')).toContainText('Ends in')
    // No banner, and at the end the old ending: the room stays listed as ended.
    await expect(page.locator('#roomArea')).toBeHidden({ timeout: (TEST_END_SECONDS + 30) * 1000 })
    await expect(page.locator('#fuseBanner')).toBeHidden()
    await expect(page.locator('#status, #arrivalLead').filter({ hasText: 'This conference room ended on' }).first()).toBeVisible()
    await page.goto(baseURL!)
    await expect(page.locator('#roomList .tombstoneRow')).toHaveCount(0)
    await expect(page.locator('#roomList .roomRow')).toHaveCount(1)
    await expect(page.locator('#roomList .roomPreview')).toContainText('Ended')
    expect(sent.filter(e => e.kind === 5)).toEqual([])
  } finally {
    await context.close()
  }
})

test('the countdown walks green, amber and red by the clock', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'one browser project is enough')
  const context = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Week')
    await page.locator('#roomEnds').selectOption('7')
    await nameCreator(page, 'Host')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const pill = page.locator('#roomEndsLine')
    await expect(pill).toHaveAttribute('data-stage', 'green')
    await expect(pill.locator('.fuseText')).toHaveText(/Self-destructs in (6 days|7 days)/)
    const ends = Number(await pill.getAttribute('data-fuse-ends'))
    // Only the clock is moved: a stage is a reading of it.
    await page.clock.setFixedTime(new Date((ends - 5 * 3600 - 12 * 60) * 1000))
    await expect(pill).toHaveAttribute('data-stage', 'amber')
    await expect(pill.locator('.fuseText')).toHaveText('Self-destructs in 5 h 12 m')
    await expect(page.locator('#roomFuseClock')).toHaveText('05:12:00')
    await page.screenshot({ path: 'test-results/self-destruct-countdown-phone.png' })
    await page.setViewportSize({ width: 320, height: 640 })
    await expect(page.locator('#roomFuse')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await expect(pill.locator('.fuseSpoken')).toHaveText('Self-destructs in 5 hours 12 minutes')
    await expect(page.locator('#fuseAnnounce')).toHaveText('This room self-destructs in 5 hours 12 minutes.')
    await page.clock.setFixedTime(new Date((ends - 42 * 60 - 7) * 1000))
    await expect(pill).toHaveAttribute('data-stage', 'red')
    await expect(pill.locator('.fuseText')).toHaveText('Self-destructs in 42:07')
  } finally {
    await context.close()
  }
})

test('the chats list shows the countdown under the room name, beside the conversation', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'one project is enough for the list beside a room')
  const context = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Railed')
    await page.locator('#roomEnds').selectOption('3')
    await nameCreator(page, 'Host')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const row = page.locator('#roomList .roomRow').filter({ hasText: 'Railed' })
    await expect(row.locator('.fusePill')).toHaveAttribute('data-stage', 'green')
    await expect(page.locator('#roomFuse')).toBeVisible()
    await page.screenshot({ path: 'test-results/self-destruct-countdown-desktop.png' })
    await expect(row.locator('.fusePill .fuseSpoken')).toContainText('Self-destructs in')
    // The countdown sits on its own line under the name, so the list at its
    // narrowest never squeezes the name to a letter a line beside it.
    for (const width of [undefined, 240]) {
      if (width) await page.evaluate(w => document.documentElement.style.setProperty('--shell-list', `${w}px`), width)
      const name = (await row.locator('.roomName').boundingBox())!
      const pill = (await row.locator('.fusePill').boundingBox())!
      expect(pill.y, `list ${width ?? 'default'}px: the countdown is under the name`).toBeGreaterThanOrEqual(name.y + name.height - 8)
      expect(name.height, `list ${width ?? 'default'}px: the name is one line`).toBeLessThan(48)
    }
  } finally {
    await context.close()
  }
})

test('Leave and tidy up deletes the files this device shared, and tries again at the next launch when the server was down', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'one browser project is enough')
  test.setTimeout(120_000)
  const context = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    const blobs = recordBlossom(page)
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Files')
    await nameCreator(page, 'Host')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const roomId = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('kithmoot.room.'))!.slice('kithmoot.room.'.length))
    await shareFile(page, baseURL!, 'first.txt')
    await shareFile(page, baseURL!, 'second.txt')
    const uploads = blobs.filter(c => c.method === 'PUT')
    expect(uploads).toHaveLength(2)
    // What this device keeps: where each file is, under the room; no name.
    const record = await page.evaluate(roomId => localStorage.getItem(`kithmoot.uploads.v1.${roomId}`), roomId)
    expect(record).toContain(uploads[0]!.hash)
    expect(record).not.toContain('first.txt')

    // The file server is down for the tidy-up.
    await context.route(url => url.pathname.startsWith('/blossom/'), route => route.request().method() === 'DELETE' ? route.abort('connectionrefused') : route.fallback())
    await leaveRoom(page, { tidy: true })
    await expect(page.locator('#tidyUpLead')).toContainText('ask the file server to delete the files this device shared')
    await expect(page.locator('#tidyUpSteps li[data-step="files"]')).toContainText('Ask the file server to delete the files this device shared in the room')
    await expect(page.locator('#tidyUpLimits')).toContainText('Files other members shared are theirs')
    await page.locator('#tidyUpRun').click()
    await expect(page.locator('#tidyUpDone')).toBeVisible({ timeout: 60_000 })
    const step = page.locator('#tidyUpSteps li[data-step="files"] .tidyResult')
    await expect(step).toContainText('Deleted 0 of 2.')
    await expect(step).toContainText('asks again each time it starts, for 7 days')
    for (const upload of uploads) expect(await stored(upload.hash)).toBe(true)
    // The room is wiped all the same; the deletes kept name no room.
    await expect.poll(() => page.evaluate(roomId => Object.keys(localStorage).filter(key => key.includes(roomId)), roomId)).toEqual([])
    const pending = await page.evaluate(() => localStorage.getItem('kithmoot.blob-deletes.v1'))
    expect(pending).toBeTruthy()
    expect(pending).not.toContain(roomId)
    // Done already reloads the app. Bring the server back before that one
    // launch; a second navigation can cancel its successful retry response.
    await context.unrouteAll({ behavior: 'wait' })
    await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
    const relaunched = page.waitForEvent('load')
    await page.locator('#tidyUpDone').click()
    await relaunched
    await expectOwnUploadsDeleted(blobs)
    await expect.poll(() => page.evaluate(() => localStorage.getItem('kithmoot.blob-deletes.v1'))).toBeNull()
  } finally {
    await context.close()
  }
})

test('Leave and tidy up deletes the files while one relay is silent, and finishes when tried again', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'one browser project is enough')
  test.setTimeout(180_000)
  const context = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    const blobs = recordBlossom(page)
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('One quiet relay')
    await nameCreator(page, 'Host')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const roomId = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('kithmoot.room.'))!.slice('kithmoot.room.'.length))
    await shareFile(page, baseURL!, 'left.txt')
    const upload = blobs.find(c => c.method === 'PUT')!

    // It takes the connection and says nothing, so each question costs a full deadline.
    await page.evaluate(() => sessionStorage.setItem('e2e.silentRelays', JSON.stringify(['wss://relay.ditto.pub'])))
    await leaveRoom(page, { tidy: true })
    await page.locator('#tidyUpEnd').check()
    await page.locator('#tidyUpRun').click()
    const started = Date.now()
    await expect(page.locator('#tidyUpResults h3')).toHaveText('Tidy-up paused', { timeout: 75_000 })
    // Three questions of 15 seconds, however much there is to delete.
    expect(Date.now() - started).toBeLessThan(65_000)
    await expect(page.locator('#tidyUpSteps li[data-step="files"] .tidyResult')).toContainText('Deleted 1 of 1.')
    expect(await stored(upload.hash)).toBe(false)
    await expect(page.locator('#tidyUpResults')).toContainText('relay.ditto.pub couldn’t be checked completely')
    await page.screenshot({ path: 'test-results/tidy-up-paused.png' })
    // The room stays in this browser until that relay has been asked.
    expect(await page.evaluate(id => Object.keys(localStorage).some(key => key.includes(id)), roomId)).toBe(true)

    await page.evaluate(() => sessionStorage.removeItem('e2e.silentRelays'))
    await page.getByRole('button', { name: 'Try again', exact: true }).click()
    await expect(page.locator('#tidyUpDone')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#tidyUpResults')).toContainText('Tidied up')
    // Ended once: another try does not end it again.
    await expect(page.locator('#tidyUpSteps li[data-step="end"]')).toHaveCount(0)
    await expect(page.locator('#tidyUpSteps li[data-step="retirement"]')).toContainText('accepted')
    await expect.poll(() => page.evaluate(id => Object.keys(localStorage).filter(key => key.includes(id)), roomId)).toEqual([])
  } finally {
    await context.close()
  }
})

for (const failure of ['quota', 'malformed-journal', 'unsigned-old-operator'] as const) test(`file cleanup ${failure} pauses tidy-up and retains local room custody`, async ({ browser, baseURL }) => {
  const context = await device(browser, baseURL!)
  try {
    const page = await context.newPage(), calls = recordBlossom(page), external: string[] = []
    await context.route('https://untrusted-files.example/**', route => {external.push(route.request().url());return route.abort()})
    await page.goto(baseURL!)
    await openNewRoomForm(page);await page.locator('#roomName').fill('Retained file recovery')
    await nameCreator(page,'Host');await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await shareFile(page,baseURL!,'retained.txt')
    const before = await page.evaluate(failure => {
      const roomId = Object.keys(localStorage).find(key=>key.startsWith('kithmoot.room.'))!.slice('kithmoot.room.'.length)
      const uploadKey = `kithmoot.uploads.v1.${roomId}`, deviceKey = `kithmoot.device.${roomId}`
      if(failure === 'unsigned-old-operator') {
        const rows = JSON.parse(localStorage.getItem(uploadKey)!)
        rows.push({url: `https://untrusted-files.example/${'ef'.repeat(32)}`,sha256:'ef'.repeat(32)})
        localStorage.setItem(uploadKey,JSON.stringify(rows))
      }
      if(failure === 'malformed-journal')localStorage.setItem('kithmoot.blob-deletes.v1','[{"url":"unverified"}]')
      const uploads = localStorage.getItem(uploadKey), key = localStorage.getItem(deviceKey)
      if(failure === 'quota'){
        const set = Storage.prototype.setItem
        Storage.prototype.setItem = function(name,value){if(name === 'kithmoot.blob-deletes.v1')throw new DOMException('Synthetic quota','QuotaExceededError');return set.call(this,name,value)}
      }
      return {roomId,uploadKey,deviceKey,uploads,key}
    },failure)
    expect(before.key).toBeTruthy(); expect(before.uploads).toBeTruthy()
    await leaveRoom(page, { tidy: true });await page.locator('#tidyUpRun').click()
    await expect(page.locator('#tidyUpResults h3')).toHaveText('Tidy-up paused',{timeout:60_000})
    await expect(page.locator('#tidyUpResults')).toContainText('Local room keys and upload records were retained')
    await expect(page.locator('#tidyUpDone')).toBeHidden();await expect(page.locator('#tidyUpCancel')).toHaveText('Close')
    const retained = await page.evaluate(before=>({uploads:localStorage.getItem(before.uploadKey),device:localStorage.getItem(before.deviceKey)}),before)
    expect(retained.uploads).toBe(before.uploads)
    // Reading the device key legitimately refreshes its last-used timestamp.
    expect(JSON.parse(retained.device!).sk).toBe(JSON.parse(before.key!).sk)
    expect(JSON.parse(retained.device!).at).toBeGreaterThanOrEqual(JSON.parse(before.key!).at)
    expect(external).toEqual([])
    if(failure !== 'unsigned-old-operator') {
      expect(calls.filter(c=>c.method==='DELETE')).toEqual([])
      for(const upload of calls.filter(c=>c.method==='PUT'))expect(await stored(upload.hash)).toBe(true)
    }
    if(failure==='malformed-journal')expect(await page.evaluate(()=>localStorage.getItem('kithmoot.blob-deletes.v1'))).toBe('[{"url":"unverified"}]')
  } finally {await context.close()}
})
