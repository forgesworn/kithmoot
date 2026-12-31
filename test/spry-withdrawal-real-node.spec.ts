import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { createRoom, join, open, newDeviceContext, openRoomInfoPage, openCallSettings, SYNTHETIC_MIC } from './browser.js'
import { RELAY_ONLY_NO_RELAY } from '../app/src/relay-only.js'
import { SPRY_TEXT, spryRemedy } from '../app/src/spry-withdrawals.js'
import { spryRegisterDevices, spryRequest, SpryRequestError, SHARED_RELAY_UNAVAILABLE, type SpryOffer, type SpryPairing } from '../src/spry.js'

/**
 * Ending Spry sharing against the real `spry-node` (the standard profile
 * behind test/spry-room-relay-fixture.mjs), never a stub: stopping sharing
 * removes the grant and the node says so; a node that is down leaves a
 * pending request that is retried and confirmed when it returns; unpairing
 * from a node that already dropped the pairing settles on the node's refusal.
 *
 * A member is a synthetic device key that the sharing device's own pairing
 * registers on the grant, then redeems through the same signed
 * `/v1/credentials` request the app sends. It is the check that matters: a
 * token already handed out must stop working.
 *
 * The first three tests run with playwright.spry-room-relay.config.ts and
 * E2E_SPRY_NODE_BINARY, as spry-room-relay.spec.ts does. The last runs with
 * playwright.spry-standard-offer.config.ts (the built-in relay over `spry:`
 * control); set E2E_SPRY_GRANT_REMOVAL to `control` for a node that answers
 * grant removal there, or `seal-out` for one that does not (spry-turn 0.4.1),
 * to assert which. Each test skips under the other config, and all skip
 * without the binary.
 */
test.skip(!process.env.E2E_SPRY_NODE_BINARY, 'Set E2E_SPRY_NODE_BINARY to a built spry-node (scripts/build-spry-node-fixture.sh).')

const FACADE = `https://localhost:${process.env.E2E_SPRY_FACADE_PORT ?? 7795}`
const HOST = process.env.E2E_SPRY_HOST ?? 'spry-node.example'
const ENDPOINT = `https://${HOST}:${process.env.E2E_SPRY_FACADE_PORT ?? 7795}`
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const TURN_URL = new RegExp(`^turn:${HOST.replaceAll('.', '\\.')}:3478\\?transport=(udp|tcp)$`)
const PAIRING_KEY = 'kithmoot.spry-pairing.v1'
const WITHDRAWALS_KEY = 'kithmoot.spry-withdrawals.v1'
const ROOM_OFFERS_KEY = 'kithmoot.spry-rooms.v1'

interface Wire { path: string; status: number; code?: string; error?: string; removed?: boolean }
interface Device { context: BrowserContext; page: Page; denied: string[]; posts: Map<string, number>; wire: Wire[] }

/** A fresh browser profile with Hide my IP address off, so no relay question is asked. */
async function device(browser: Browser, baseURL: string): Promise<Device> {
  const context = await newDeviceContext(browser, baseURL, { viewport: { width: 1280, height: 800 } })
  const denied: string[] = []
  const allowed = [...LOOPBACK, HOST]
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (!allowed.includes(url.hostname)) { denied.push(url.origin); return route.abort('blockedbyclient') }
    return route.continue()
  })
  await context.routeWebSocket(/.*/, socket => {
    if (!LOOPBACK.includes(new URL(socket.url()).hostname)) { denied.push(new URL(socket.url()).origin); socket.close(); return }
    socket.connectToServer()
  })
  await context.addInitScript(SYNTHETIC_MIC)
  await context.addInitScript(() => { localStorage.setItem('kithmoot.profiles.enabled', 'false') })
  const page = await context.newPage()
  const posts = new Map<string, number>(), wire: Wire[] = []
  page.on('request', request => {
    if (request.method() !== 'POST' || !request.url().startsWith(ENDPOINT + '/v1/')) return
    const path = new URL(request.url()).pathname
    posts.set(path, (posts.get(path) ?? 0) + 1)
  })
  page.on('response', async response => {
    if (response.request().method() !== 'POST' || !response.url().startsWith(ENDPOINT + '/v1/')) return
    const entry: Wire = { path: new URL(response.url()).pathname, status: response.status() }
    try {
      const body = await response.json() as { code?: unknown; error?: unknown; removed?: unknown }
      if (typeof body.code === 'string') entry.code = body.code
      if (typeof body.error === 'string') entry.error = body.error
      if (typeof body.removed === 'boolean') entry.removed = body.removed
    } catch { /* No JSON answer. */ }
    wire.push(entry)
  })
  return { context, page, denied, posts, wire }
}

async function pairThisBrowser(page: Page, baseURL: string, request: APIRequestContext) {
  const { hash } = await (await request.post(`${FACADE}/fixture/pairing`)).json()
  await page.goto(baseURL + hash)
  const dialog = page.getByRole('dialog', { name: 'Where do you want to pair Spry?' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Pair this browser', exact: true }).click()
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), PAIRING_KEY)).toBeTruthy()
}

const fixtureStats = async (request: APIRequestContext) => (await request.get(`${FACADE}/fixture/stats`)).json()
const withdrawals = (page: Page) => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '[]') as { state: string; reason: string; offer: { token: string } | null }[], WITHDRAWALS_KEY)

/** The node, as a device that is not a browser reaches it: through the facade. */
const viaFacade = (request: APIRequestContext): typeof fetch => async (input, init) => {
  const answer = await request.post(String(input).replace(ENDPOINT, FACADE), { headers: init!.headers as Record<string, string>, data: init!.body as string })
  return new Response(new Uint8Array(await answer.body()), { status: answer.status(), headers: answer.headers() })
}

/** A member the grant's owner registered, redeeming the shared token. */
async function member(request: APIRequestContext, pair: SpryPairing, offer: SpryOffer) {
  const fetcher = viaFacade(request)
  const secret = bytesToHex(generateSecretKey())
  await spryRegisterDevices(pair, offer, { add: [getPublicKey(hexToBytes(secret))] }, Date.now(), fetcher)
  return {
    /** The node's answer to this member's credential request: 200, or a refusal's status and code. */
    async credentials(): Promise<{ status: number; code?: string }> {
      try { await spryRequest(offer.endpoint, '/v1/credentials', { grant: offer.token }, secret, fetcher); return { status: 200 } }
      catch (error) { if (error instanceof SpryRequestError) return { status: error.status, code: error.code }; throw error }
    },
  }
}

interface Sharing { maker: Device; paired: Device; link: string; pair: SpryPairing; offer: SpryOffer; toggle: ReturnType<Page['locator']> }

/** A room someone else made, where the paired member turns Share my call relay here on, and the maker calls through it. */
async function sharing(browser: Browser, baseURL: string, request: APIRequestContext): Promise<Sharing> {
  const [maker, paired] = await Promise.all([device(browser, baseURL), device(browser, baseURL)])
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  await pairThisBrowser(paired.page, baseURL, request)
  const link = await createRoom(maker.page, baseURL)
  await open(paired.page, link, 'Rowan'); await join(paired.page)
  await openRoomInfoPage(paired.page, 'Privacy and connection')
  await paired.page.locator('#privacyRoomDetails > summary').click()
  const toggle = paired.page.locator('#spryShareRow').getByRole('button', { name: 'Share my call relay here' })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  const relayed = maker.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/credentials' && response.status() === 200, { timeout: 60_000 })
  await maker.page.locator('#callToggle').click()
  await relayed
  const pair = JSON.parse(await paired.page.evaluate(key => localStorage.getItem(key)!, PAIRING_KEY)) as SpryPairing
  await expect.poll(() => paired.page.evaluate(key => Object.values(JSON.parse(localStorage.getItem(key) ?? '{}')).length, ROOM_OFFERS_KEY)).toBeGreaterThan(0)
  const offer = await paired.page.evaluate(key => {
    const saved = Object.values(JSON.parse(localStorage.getItem(key) ?? '{}')) as { offer?: unknown }[]
    return (saved[0]?.offer ?? saved[0]) as SpryOffer
  }, ROOM_OFFERS_KEY)
  expect(offer.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  return { maker, paired, link, pair, offer, toggle }
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const REFUSAL = new RegExp(`${escape(SHARED_RELAY_UNAVAILABLE)}|${escape(RELAY_ONLY_NO_RELAY)}`)
const remedy = spryRemedy('hand')
const attach = (name: string, value: unknown) => {
  // Public facts only (statuses, codes, node wording): printed so a run's log shows what the node said.
  console.log(`WIRE ${name} ${JSON.stringify(value)}`)
  return test.info().attach(name, { contentType: 'application/json', body: JSON.stringify(value, null, 2) })
}

test('with the node up, stopping sharing removes the grant, the node confirms, and a member\'s credentials are refused', async ({ browser, baseURL, request }) => {
  test.skip(!process.env.E2E_SPRY_FACADE_PORT, 'Run with playwright.spry-room-relay.config.ts.')
  const s = await sharing(browser, baseURL!, request)
  try {
    const m = await member(request, s.pair, s.offer)
    expect((await m.credentials()).status, 'a registered member redeems the shared token before').toBe(200)

    const removed = s.paired.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/grants/remove', { timeout: 30_000 })
    await s.toggle.click()
    const answer = await removed
    expect(answer.status(), 'the node answers the removal').toBe(200)
    expect((await answer.json()).removed, 'and says it removed the grant').toBe(true)
    await expect(s.paired.page.locator('#status')).toContainText(SPRY_TEXT.stopConfirmed)
    await expect(s.toggle).toHaveAttribute('aria-pressed', 'false')
    expect(await withdrawals(s.paired.page), 'a confirmed stop leaves no request').toEqual([])
    expect((await fixtureStats(request)).removeRequests).toBe(1)

    const after = await m.credentials()
    expect(after.status, 'the member\'s credentials are refused once the node confirmed').toBe(403)
    await attach('spry-withdrawal-up', { removal: s.paired.wire.filter(entry => entry.path === '/v1/grants/remove'), memberAfter: after })
  } finally { await Promise.all([s.maker, s.paired].map(d => d.context.close())) }
})

test('with the node down, stopping leaves a pending request and no grants call, keeps the own redemption, and the node confirms on return', async ({ browser, baseURL, request }) => {
  test.skip(!process.env.E2E_SPRY_FACADE_PORT, 'Run with playwright.spry-room-relay.config.ts.')
  const s = await sharing(browser, baseURL!, request)
  try {
    const m = await member(request, s.pair, s.offer)
    expect((await m.credentials()).status, 'a registered member redeems the shared token before').toBe(200)

    expect((await request.post(`${FACADE}/fixture/stop-node`)).ok()).toBe(true)
    const grantsBefore = s.paired.posts.get('/v1/grants') ?? 0
    await s.toggle.click()
    await expect(s.paired.page.locator('#status')).toContainText(SPRY_TEXT.stopPending(remedy))
    await expect(s.toggle).toHaveAttribute('aria-pressed', 'false')
    await expect(s.paired.page.locator('#spryShareNote')).toHaveText(SPRY_TEXT.rowPending)
    const pending = await withdrawals(s.paired.page)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ state: 'pending', reason: 'stop' })
    expect(pending[0]!.offer?.token, 'the request names the token that was shared').toBe(s.offer.token)

    // The browser keeps using the token it recorded, for its own calls: its call is built from the node's relay.
    await s.paired.page.locator('#callToggle').click()
    await expect.poll(() => s.paired.page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      .flatMap(pc => (pc.getConfiguration().iceServers ?? []).flatMap(server => [server.urls].flat()))), { timeout: 30_000, message: 'its own call still has the node\'s relay' })
      .toEqual(expect.arrayContaining([expect.stringMatching(TURN_URL)]))
    await s.paired.page.waitForTimeout(3_000)
    const grantsWhilePending = (s.paired.posts.get('/v1/grants') ?? 0) - grantsBefore
    expect(grantsWhilePending, 'no grants call while a request is pending').toBe(0)
    expect(s.paired.wire.filter(entry => entry.path === '/v1/grants/remove' && entry.status === 200)).toEqual([])

    expect((await request.post(`${FACADE}/fixture/start-node`)).ok()).toBe(true)
    // The worker retries on a timer and on the browser coming online.
    await s.paired.page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect.poll(async () => (await withdrawals(s.paired.page)).length, { timeout: 120_000, message: 'the retried removal settles the request' }).toBe(0)
    // The page can clear its queue before Playwright finishes reading the
    // response body. Require the node's confirmation independently of the UI.
    const removals = () => s.paired.wire.filter(entry => entry.path === '/v1/grants/remove')
    await expect.poll(() => removals().at(-1), { message: 'the node confirmed the removal' })
      .toMatchObject({ status: 200, removed: true })
    const confirmed = removals()
    await expect(s.paired.page.locator('#spryShareNote')).not.toHaveText(SPRY_TEXT.rowPending)

    const after = await m.credentials()
    expect(after.status, 'the member\'s credentials are refused once the node confirmed').toBe(403)
    await attach('spry-withdrawal-down', { removal: confirmed, pendingRecord: pending[0]!.state, memberAfter: after,
      grantsCallsWhilePending: grantsWhilePending })
  } finally {
    await request.post(`${FACADE}/fixture/start-node`)
    await Promise.all([s.maker, s.paired].map(d => d.context.close()))
  }
})

test('unpairing from a node that already dropped the pairing settles on the node\'s refusal, not as a failure', async ({ browser, baseURL, request }) => {
  test.skip(!process.env.E2E_SPRY_FACADE_PORT, 'Run with playwright.spry-room-relay.config.ts.')
  const a = await device(browser, baseURL!)
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  try {
    await pairThisBrowser(a.page, baseURL!, request)
    await a.page.goto(baseURL!)
    expect((await (await request.post(`${FACADE}/fixture/revoke`)).json()).removed, 'the node drops the pairing').toBeGreaterThanOrEqual(1)
    await openCallSettings(a.page, 'Your Spry node')
    const refused = a.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/pairings/remove-self', { timeout: 30_000 })
    await a.page.locator('#spryPairingRemove').click()
    expect((await refused).status(), 'the node refuses: it holds no such pairing').toBe(403)
    await expect(a.page.locator('#status')).toHaveText(SPRY_TEXT.unpairedNoneHeld)
    expect(await a.page.evaluate(key => localStorage.getItem(key), PAIRING_KEY), 'the pairing is removed here').toBeNull()
    await attach('spry-withdrawal-unpair-none-held', { removeSelf: a.wire.filter(entry => entry.path === '/v1/pairings/remove-self') })
  } finally { await a.context.close() }
})

// Over `spry:` control: the built-in relay (`spry-node supervised`) behind the offline test relay.
const CONTROL_FIXTURE = `http://127.0.0.1:${process.env.E2E_SPRY_FIXTURE_PORT ?? 7797}`
const CONTROL_HOST = 'control.example'
const PAIRING_SECRET = process.env.E2E_SPRY_PAIRING_SECRET ?? ''
const HOST_PARTICIPANT_SECRET = bytesToHex(new Uint8Array(32).fill(41))
const HOST_PARTICIPANT = getPublicKey(hexToBytes(HOST_PARTICIPANT_SECRET))

interface ControlDevice { context: BrowserContext; page: Page; control: string[]; denied: string[] }

async function controlDevice(browser: Browser, baseURL: string, { hideIp = false, host }: { hideIp?: boolean; host?: { endpoint: string; id: string } } = {}): Promise<ControlDevice> {
  const context = await newDeviceContext(browser, baseURL, { viewport: { width: 1280, height: 800 } })
  const denied: string[] = [], control: string[] = []
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (!LOOPBACK.includes(url.hostname)) { denied.push(url.origin); return route.abort('blockedbyclient') }
    return route.continue()
  })
  await context.routeWebSocket(/.*/, socket => {
    const { hostname, origin } = new URL(socket.url())
    if (hostname === CONTROL_HOST) { control.push(origin); socket.connectToServer(); return }
    if (!LOOPBACK.includes(hostname)) { denied.push(origin); socket.close(); return }
    socket.connectToServer()
  })
  await context.addInitScript(SYNTHETIC_MIC)
  await context.addInitScript(({ hide, pairing, participant, pairingSecret, hostParticipant }) => {
    if (hide) localStorage.setItem('kithmoot.hide-ip.v1', '1')
    localStorage.setItem('kithmoot.profiles.enabled', 'false')
    if (pairing) {
      localStorage.setItem('kithmoot.participant', participant)
      localStorage.setItem('kithmoot.spry-pairing.v1', JSON.stringify({ v: 1, endpoint: pairing.endpoint, id: pairing.id, secretKey: pairingSecret, participant: hostParticipant }))
    }
  }, { hide: hideIp, pairing: host, participant: HOST_PARTICIPANT_SECRET, pairingSecret: PAIRING_SECRET, hostParticipant: HOST_PARTICIPANT })
  return { context, page: await context.newPage(), control, denied }
}

test('over spry:, stopping sharing is confirmed by a node that answers it, or falls back to the seal-out on one that does not, and the room stops handing the member the relay', async ({ browser, baseURL, request }) => {
  test.skip(!PAIRING_SECRET, 'Run with playwright.spry-standard-offer.config.ts.')
  const expected = process.env.E2E_SPRY_GRANT_REMOVAL
  const pairing = await (await request.get(`${CONTROL_FIXTURE}/fixture/pairing`)).json() as { endpoint: string; id: string }
  const [maker, host, guest] = await Promise.all([controlDevice(browser, baseURL!), controlDevice(browser, baseURL!, { host: pairing }), controlDevice(browser, baseURL!, { hideIp: true })])
  try {
    const link = await createRoom(maker.page, baseURL!, undefined, 'Ada')
    await open(host.page, link, 'Rowan'); await join(host.page)
    await openRoomInfoPage(host.page, 'Privacy and connection')
    await host.page.locator('#privacyRoomDetails > summary').click()
    const toggle = host.page.locator('#spryShareRow').getByRole('button', { name: 'Share my call relay here' })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')

    // A guest takes the shared built-in relay, after the one-time question.
    await open(guest.page, link, 'Cleo'); await join(guest.page)
    await guest.page.locator('#callToggle:visible').click()
    const choice = guest.page.getByRole('alertdialog', { name: "Use Rowan's relay?" })
    await expect(choice).toBeVisible({ timeout: 30_000 })
    await choice.getByRole('button', { name: 'Use relay' }).click()
    await expect(guest.page.locator('#deviceControls')).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => guest.page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      .flatMap(pc => (pc.getConfiguration().iceServers ?? []).flatMap(server => [server.urls].flat()))), { timeout: 60_000 })
      .toEqual(expect.arrayContaining([expect.stringMatching(/^turn:127\.0\.0\.1:\d{4,5}\?transport=(udp|tcp)$/)]))
    expect(guest.control.length, 'the guest redeemed over control').toBeGreaterThan(0)

    const hostControlBefore = host.control.length
    await toggle.click()
    const status = host.page.locator('#status')
    const settled = async () => {
      const text = await status.innerText()
      return text.includes(SPRY_TEXT.stopConfirmed) ? 'control' : text.includes(SPRY_TEXT.stopNamed) ? 'seal-out' : text.includes('has not yet confirmed') ? 'pending' : ''
    }
    await expect.poll(settled, { timeout: 90_000, message: 'the stop settles as confirmed, or as the seal-out' }).not.toBe('')
    let outcome = await settled()
    // A node without the path may leave the removal unanswered rather than
    // answer 404; the seal-out then follows on the worker's next pass, about
    // 30 s later, and the record is withheld.
    if (outcome === 'pending') {
      await expect.poll(async () => (await withdrawals(host.page)).map(record => record.state), { timeout: 75_000, message: 'the second unanswered pass seals the grant' })
        .toEqual(['withheld'])
      outcome = 'seal-out'
    }
    if (expected) expect(outcome, `the node ${expected === 'control' ? 'answers' : 'does not answer'} grant removal over spry:`).toBe(expected)
    expect(host.control.length, 'the host asked the node over control').toBeGreaterThan(hostControlBefore)

    // A reload drops the credential the member was holding. Its app no longer has an offer
    // from this room, so it asks the node for nothing and is told there is no relay. That is
    // the app's side only: this fixture has no way to sign a `spry:` request as the member,
    // so the node's own refusal of the member's key is not observed here (the https tests do).
    const guestBefore = guest.control.length
    await guest.page.goto('about:blank')
    await open(guest.page, link, 'Cleo'); await join(guest.page)
    await guest.page.locator('#callToggle:visible').click()
    await expect(guest.page.locator('#status')).toContainText(REFUSAL, { timeout: 60_000 })
    const refusal = await guest.page.locator('#status').innerText()
    await attach(`spry-withdrawal-control-${outcome}`, { outcome, memberAsksNodeAfter: guest.control.length - guestBefore, hostControlRequests: host.control.length - hostControlBefore,
      guestStatus: refusal })
    expect([...maker.denied, ...host.denied, ...guest.denied]).toEqual([])
  } finally { await Promise.all([maker, host, guest].map(d => d.context.close())) }
})
