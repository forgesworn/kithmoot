import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { observeCallRoutes, reportCallRoutes } from './call-route-observer.js'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Relay } from 'nostr-tools/relay'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { TEST_RELAY_WS, testRelays } from './relays.js'
import { chooseCallMore, closeSettings, openCallSettings, createRoom, join, leaveToChats, open, newDeviceContext, openRoomInfoPage, openSettings, requestAdmission, signedMediaDetails, turnOnMedia, SYNTHETIC_MIC } from './browser.js'
import { RELAY_ONLY_NO_RELAY } from '../app/src/relay-only.js'
import { SHARED_RELAY_UNAVAILABLE } from '../src/spry.js'

/**
 * One member runs Spry and pairs KithMoot with it; everyone in that member's
 * rooms uses it, including a guest who has no Spry, no relay settings and no
 * file to import. The paired member's client publishes a room grant in the
 * encrypted room descriptor, and the guest redeems it for its own short-lived
 * credential. spry-pairing.spec.ts covers the pairing screens against a stub,
 * and automatic-calls.spec.ts covers a deployment's login service; this spec
 * drives the real standard-profile node end to end.
 *
 * Everything runs on loopback against test/spry-room-relay-fixture.mjs. See
 * playwright.spry-room-relay.config.ts for what it needs.
 */

const FACADE = `https://localhost:${process.env.E2E_SPRY_FACADE_PORT ?? 7795}`
const HOST = process.env.E2E_SPRY_HOST ?? 'spry-node.example'
const ENDPOINT = process.env.E2E_SPRY_PUBLIC === '1' || process.env.E2E_SPRY_EMULATOR ? `https://${HOST}` : FACADE.replace('localhost', HOST)
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const tlsOnly = process.env.E2E_SPRY_TLS_ONLY === '1'
const TURN_URL = tlsOnly
  ? new RegExp(`^turns:turn\\.${HOST.replaceAll('.', '\\.')}:443\\?transport=tcp$`)
  : new RegExp(`^turn:${HOST.replaceAll('.', '\\.')}:3478\\?transport=(udp|tcp)$`)
const SPRY_USERNAME = /^\d{1,12}:[a-f0-9]{24}$/
// With Hide my IP on and no usable relay, the client refuses to call. A guest
// whose shared relay fails is told so, never pointed at a pairing it does not
// have; a room with no relay at all gives RELAY_ONLY_NO_RELAY. Either is a
// refusal, and neither is a direct call.
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const EXTERNAL_SOCKET = new RegExp(`^(?!wss?://(?:${LOOPBACK.map(escape).join('|')})(?::[0-9]+)?(?:/|$))`, 'i')
const REFUSAL = new RegExp(`${escape(SHARED_RELAY_UNAVAILABLE)}|${escape(RELAY_ONLY_NO_RELAY)}`)

interface Device { context: BrowserContext; page: Page; denied: string[]; spryPosts: Map<string, number>; signers: Map<string, Set<string>> }

/** A fresh browser profile: no pairing, no relay settings, no imported file.
 *  Hide my IP address is on unless `hideIp` is false. */
async function device(browser: Browser, baseURL: string, hideIp = true, storage: Record<string, string> = {}): Promise<Device> {
  const context = await newDeviceContext(browser, baseURL, { viewport: { width: 1280, height: 800 } })
  const denied: string[] = []
  const allowed = [...LOOPBACK, HOST]
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (!allowed.includes(url.hostname)) { denied.push(url.origin); return route.abort('blockedbyclient') }
    return route.continue()
  })
  // A URL callback makes Playwright intercept every socket, including
  // loopback, and forward every signalling frame through the driver.
  // A serialisable matcher lets the browser carry local traffic directly.
  await context.routeWebSocket(EXTERNAL_SOCKET, socket => {
    denied.push(new URL(socket.url()).origin)
    socket.close()
  })
  await context.addInitScript(SYNTHETIC_MIC)
  await context.addInitScript(({ hide, extra }) => {
    // Hide my IP address on calls: relay-only ICE, chosen on this device.
    if (hide) localStorage.setItem('kithmoot.hide-ip.v1', '1')
    localStorage.setItem('kithmoot.profiles.enabled', 'false')
    for (const [key, value] of Object.entries(extra)) localStorage.setItem(key, value)
  }, { hide: hideIp, extra: storage })
  const page = await context.newPage()
  const spryPosts = new Map<string, number>()
  // Who signed each Spry request: a credential request's signer is the
  // device's room Spry key, the spryKey its roster entry announces.
  const signers = new Map<string, Set<string>>()
  page.on('request', request => {
    if (request.method() !== 'POST' || !request.url().startsWith(ENDPOINT + '/v1/')) return
    const path = new URL(request.url()).pathname
    spryPosts.set(path, (spryPosts.get(path) ?? 0) + 1)
    try {
      const signer = JSON.parse(Buffer.from(String(request.headers().authorization).slice(6), 'base64').toString()).pubkey
      if (typeof signer === 'string') signers.set(path, new Set([...(signers.get(path) ?? []), signer]))
    } catch { /* unsigned */ }
  })
  return { context, page, denied, spryPosts, signers }
}

/** The member's own pairing, through the same pairing link and screen a real one uses. */
async function pairThisBrowser(page: Page, baseURL: string, request: APIRequestContext) {
  const { hash } = await (await request.post(`${FACADE}/fixture/pairing`)).json()
  await page.goto(baseURL + hash)
  const dialog = page.getByRole('dialog', { name: 'Where do you want to pair Spry?' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Pair this browser', exact: true }).click()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('kithmoot.spry-pairing.v1'))).toBeTruthy()
}

const stored = (page: Page, key: string) => page.evaluate(k => localStorage.getItem(k), key)

/** With Hide my IP address on, another member's relay is used only after a
 *  one-time question naming them (the same for an `https:` relay as for a
 *  built-in one). The wording is fixed; the name is whoever hosts it. */
const relayChoice = (page: Page) => page.getByRole('alertdialog', { name: /^Use .+'s relay\?$/ })
async function answerRelayChoice(page: Page, name: string | undefined, button: 'Use relay' | 'Not now' = 'Use relay') {
  const dialog = relayChoice(page)
  await expect(dialog).toBeVisible({ timeout: 60_000 })
  // A host who has left no longer has a name on the roster: the key stands in.
  if (name) {
    await expect(dialog).toHaveAccessibleName(`Use ${name}'s relay?`)
    await expect(dialog).toContainText(`${name} will see your address; others won't.`)
  } else await expect(dialog).toContainText(/will see your address; others won't\./)
  await dialog.getByRole('button', { name: button }).click()
}

interface Row {
  peer: number; policy: string; servers: { urls: string[]; username?: string }[]
  frames: number; energy: number; audioBytes: number; videoBytes: number; sentBytes: number
  local?: string; remote?: string; protocol?: string; url?: string; epoch: string
}

async function sample(page: Page): Promise<Row[]> {
  return page.evaluate(async () => {
    const rows: Row[] = []
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
    for (let peer = 0; peer < pcs.length; peer++) {
      const pc = pcs[peer]
      if (pc.connectionState !== 'connected') continue
      const config = pc.getConfiguration()
      const report = await pc.getStats()
      let frames = 0, energy = 0, audioBytes = 0, videoBytes = 0, sentBytes = 0
      const streams: string[] = []
      report.forEach(stat => {
        if (stat.type === 'inbound-rtp') {
          streams.push(stat.id)
          if (stat.kind === 'video') { frames += stat.framesDecoded ?? 0; videoBytes += stat.bytesReceived ?? 0 }
          if (stat.kind === 'audio') { energy += stat.totalAudioEnergy ?? 0; audioBytes += stat.bytesReceived ?? 0 }
        }
        if (stat.type === 'outbound-rtp') sentBytes += stat.bytesSent ?? 0
      })
      const base = {
        peer, frames, energy, audioBytes, videoBytes, sentBytes, epoch: streams.sort().join('|'),
        policy: config.iceTransportPolicy ?? 'all',
        servers: (config.iceServers ?? []).map(server => ({ urls: [server.urls].flat(), username: server.username })),
      }
      // The pair the transport is using now; during an ICE restart there is none.
      let pair: RTCStats | undefined
      report.forEach(stat => {
        if (stat.type === 'transport' && stat.selectedCandidatePairId) pair = report.get(stat.selectedCandidatePairId)
      })
      const local = pair ? report.get((pair as unknown as { localCandidateId: string }).localCandidateId) : undefined
      const remote = pair ? report.get((pair as unknown as { remoteCandidateId: string }).remoteCandidateId) : undefined
      rows.push({ ...base, local: local?.candidateType, remote: remote?.candidateType, protocol: local?.relayProtocol, url: local?.url })
    }
    return rows
  })
}

/** Decoded video and audio energy advance on every remote leg, over the relay. */
async function movingRelayedMedia(page: Page, peers: number, startMs = 60_000) {
  await expect.poll(async () => (await sample(page)).filter(row => row.frames > 5 && row.energy > 0 && row.audioBytes > 0 && row.videoBytes > 0).length,
    { timeout: startMs, message: 'every remote participant must supply decoded video, audio energy and received bytes' }).toBe(peers)
  const baseline = new Map((await sample(page)).map(row => [row.peer, row]))
  await expect.poll(async () => (await sample(page)).filter(row => {
    const before = baseline.get(row.peer)
    if (!before || before.epoch !== row.epoch) { baseline.set(row.peer, row); return false }
    return row.frames > before.frames + 2 && row.energy > before.energy && row.audioBytes > before.audioBytes && row.videoBytes > before.videoBytes
  }).length, { timeout: 30_000, message: 'stale counters must not pass' }).toBe(peers)
  let rows: Row[] = []
  await expect.poll(async () => { rows = await sample(page); return rows.filter(row => row.local && row.remote).length },
    { timeout: 20_000, message: 'every leg must report a selected candidate pair' }).toBe(peers)
  return rows
}

/** What each connection was sending and receiving when a media check failed. */
async function reportCallMedia(pages: Page[]) {
  const snapshot = await Promise.all(pages.map(page => page.evaluate(async () => {
    const pcs = (window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? []
    return Promise.all(pcs.map(async pc => {
      if (pc.signalingState === 'closed') return 'closed'
      const stats: string[] = []
      ;(await pc.getStats()).forEach(stat => {
        if (stat.type === 'inbound-rtp') stats.push(`in ${stat.kind} ${stat.bytesReceived ?? 0}b ${stat.kind === 'video' ? `${stat.framesDecoded ?? 0}f` : `${stat.totalAudioEnergy ?? 0}e`}`)
        if (stat.type === 'outbound-rtp') stats.push(`out ${stat.kind} ${stat.bytesSent ?? 0}b${stat.kind === 'video' ? ` ${stat.framesEncoded ?? 0}f active=${stat.active} ${stat.qualityLimitationReason ?? ''}` : ''}`)
        if (stat.type === 'media-source' && stat.kind === 'video') stats.push(`source video ${stat.frames ?? 0}f`)
      })
      return {
        state: `${pc.connectionState}/${pc.iceConnectionState}/${pc.signalingState}`,
        lines: pc.getTransceivers().map(t => `${t.mid} ${t.currentDirection ?? 'none'} ${t.sender.track ? `${t.sender.track.kind}:${t.sender.track.readyState}${t.sender.track.enabled ? '' : ':off'}${t.sender.track.muted ? ':muted' : ''}` : 'empty'} ${t.sender.getParameters().encodings.map(e => e.active ? 'on' : 'paused').join('+')}`),
        stats,
      }
    }))
  }).catch(() => undefined)))
  console.log('Call media', JSON.stringify(snapshot))
}

const fixtureStats = async (request: APIRequestContext) => (await request.get(`${FACADE}/fixture/stats`)).json()
const registeredOnNode = async (request: APIRequestContext, key: string) =>
  (await (await request.get(`${FACADE}/fixture/registered?k=${key}`)).json()).registered as boolean
/** The room's grant token, as a device that holds it saved it. */
const savedToken = (page: Page) => page.evaluate(() => {
  // Saved as `{v:2, offer, pairing}`; an older bare offer is the offer itself.
  const offers = JSON.parse(localStorage.getItem('kithmoot.spry-rooms.v1') ?? '{}') as Record<string, { token?: string, offer?: { token: string } }>
  const saved = Object.values(offers)[0]
  return saved?.offer?.token ?? saved?.token
})
const credentialSigner = (d: Device) => [...(d.signers.get('/v1/credentials') ?? [])][0]
const seenByNode = async (request: APIRequestContext, username: string) =>
  (await (await request.post(`${FACADE}/fixture/username-seen?u=${encodeURIComponent(username)}`)).json()).seen as boolean

test('only local WebSockets bypass the relay lab blocker', () => {
  const hosts = [...LOOPBACK, 'localhost.example', '127.0.0.1.example', 'localhost:80@outside.example',
    '[::2]', 'almostlocalhost', 'localhost.', 'example.test', 'localhost@outside.example', '192.0.2.1', '[::ffff:127.0.0.1]']
  for (const scheme of ['ws', 'wss']) {
    for (const host of hosts) {
      for (const suffix of ['/', ':7099/', '/localhost', '?x=127.0.0.1']) {
        const url = new URL(`${scheme}://${host}${suffix}`)
        expect(EXTERNAL_SOCKET.test(url.href), url.href).toBe(!LOOPBACK.includes(url.hostname))
      }
    }
  }
})

test('an unpaired guest joins by link and calls through the creator\'s Spry node, relay only', async ({ browser, baseURL, request }) => {
  const a = await device(browser, baseURL!), b = await device(browser, baseURL!)
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  try {
    await pairThisBrowser(a.page, baseURL!, request)
    const link = await createRoom(a.page, baseURL!)
    await turnOnMedia(a.page)

    // Returning to the live call must leave the creator able to admit a
    // new guest. Ending the relay session here would stop registration.
    await leaveToChats(a.page)
    await expect(a.page.locator('#callDock')).toBeVisible()
    await a.page.locator('#callDockBack').click()
    await expect(a.page.locator('#callDock')).toBeHidden()
    await expect(a.page.locator('#toggleMic')).toHaveAttribute('data-on', 'true')

    // The guest: fresh browser, no pairing, no relay settings, nothing imported.
    await open(b.page, link, 'Rowan')
    expect(await stored(b.page, 'kithmoot.spry-pairing.v1')).toBeNull()
    expect(await stored(b.page, 'kithmoot.call-relay.v1')).toBeNull()
    await join(b.page)
    // Hide my IP address is on: the creator is named once before their relay is used.
    const asked = answerRelayChoice(b.page, 'Ada')
    await turnOnMedia(b.page)
    await asked
    expect(JSON.parse(await stored(b.page, 'kithmoot.spry-consent.v1') ?? '[]'), 'the choice is remembered for the creator').toHaveLength(1)
    expect(await stored(b.page, 'kithmoot.spry-pairing.v1'), 'the guest must stay unpaired').toBeNull()
    expect(await stored(b.page, 'kithmoot.call-relay.v1'), 'the guest must have no relay settings').toBeNull()

    const [aMedia, bMedia] = await Promise.all([movingRelayedMedia(a.page, 1), movingRelayedMedia(b.page, 1)])

    // Both peer connections are relay-only and use only the node's own TURN
    // URLs: no STUN, no other relay, no direct path to fall back on.
    const logins: string[] = []
    for (const [who, rows] of [['creator', aMedia], ['guest', bMedia]] as const) {
      for (const row of rows) {
        expect(row.policy, `${who} iceTransportPolicy`).toBe('relay')
        expect(row.servers.length, `${who} ICE servers`).toBeGreaterThan(0)
        for (const server of row.servers) {
          expect(server.urls.length).toBeGreaterThan(0)
          if (process.env.E2E_SPRY_CONNECT_PORT) expect(server.urls).toContain(`turns:turn.${HOST}:443?transport=tcp`)
          else for (const url of server.urls) expect(url, `${who} ICE URL`).toMatch(TURN_URL)
          expect(server.username, `${who} username`).toMatch(SPRY_USERNAME)
        }
        // The selected candidate pair is relay/relay through the node.
        expect([row.local, row.remote], `${who} selected pair`).toEqual(['relay', 'relay'])
        // The browser flag blocks non-proxied UDP, so the allocation is TCP.
        expect(row.protocol, `${who} relay protocol`).toBe(tlsOnly ? 'tls' : 'tcp')
        expect(row.url, `${who} relay candidate server`).toMatch(TURN_URL)
        expect(row.sentBytes, `${who} sent bytes`).toBeGreaterThan(0)
        expect(row.audioBytes + row.videoBytes, `${who} received bytes`).toBeGreaterThan(0)
        logins.push(row.servers.find(server => server.username)!.username!)
      }
    }
    // Each side holds its own credential, and the node issued both.
    expect(new Set(logins).size).toBe(2)
    for (const username of logins) expect(await seenByNode(request, username), 'username issued by the node').toBe(true)

    // The guest asked the node for its own credential, and never held, claimed
    // or asked for a grant of its own.
    expect(b.spryPosts.get('/v1/credentials') ?? 0, 'guest credential requests').toBeGreaterThanOrEqual(1)
    expect(b.spryPosts.get('/v1/grants') ?? 0, 'guest grant requests').toBe(0)
    expect(b.spryPosts.get('/v1/pairings/claim') ?? 0, 'guest pairing claims').toBe(0)
    expect(a.spryPosts.get('/v1/pairings/claim') ?? 0, 'creator pairing claims').toBe(1)
    expect(a.spryPosts.get('/v1/grants') ?? 0, 'creator grant requests').toBeGreaterThanOrEqual(1)

    const stats = await fixtureStats(request)
    expect(stats.nodeBinarySha256).toMatch(/^[a-f0-9]{64}$/)
    expect(stats.distinctClaimSigners).toBe(1)
    expect(stats.distinctGrantSigners).toBe(1)
    expect(stats.distinctCredentialSigners, 'creator and guest are different devices').toBeGreaterThanOrEqual(2)
    for (const key of ['cookies', 'referrer', 'query']) expect(stats[key], key).toBe(false)
    expect(a.denied).toEqual([])
    expect(b.denied).toEqual([])

    // The owner's app registered the guest's room Spry key, and its own, and
    // sealed the grant: nobody here is an older client.
    expect(a.spryPosts.get('/v1/grants/devices') ?? 0, 'owner registrations').toBeGreaterThanOrEqual(1)
    expect(b.spryPosts.get('/v1/grants/devices') ?? 0, 'a guest never registers').toBe(0)
    expect(await registeredOnNode(request, credentialSigner(b)!), 'guest key registered').toBe(true)
    expect(await registeredOnNode(request, credentialSigner(a)!), 'owner key registered').toBe(true)
    expect(stats.sealed, 'grant sealed').toBe(true)
    // A copy of the token in a browser that never joined the room is refused.
    const token = await savedToken(b.page)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect((await (await request.post(`${FACADE}/fixture/leak`, { data: { token } })).json()).status, 'leaked token refused').toBe(403)

    await test.info().attach('spry-room-relay-guest', { contentType: 'application/json', body: JSON.stringify({
      guestHadPairing: false, guestHadRelaySettings: false, guestImportedFile: false,
      guestCredentialRequests: b.spryPosts.get('/v1/credentials'), guestGrantRequests: 0,
      guestRegistered: true, sealed: true, leakedTokenStatus: 403,
      distinctCredentialSigners: stats.distinctCredentialSigners, distinctUsernames: logins.length,
      relayOnly: true, selectedPair: 'relay/relay', relayProtocol: 'tcp',
      creator: aMedia.map(({ frames, energy, audioBytes, videoBytes, sentBytes }) => ({ frames, energy, audioBytes, videoBytes, sentBytes })),
      guest: bMedia.map(({ frames, energy, audioBytes, videoBytes, sentBytes }) => ({ frames, energy, audioBytes, videoBytes, sentBytes })),
      nodeBinarySha256: stats.nodeBinarySha256, relayBinarySha256: stats.relayBinarySha256,
      externalRequests: [...a.denied, ...b.denied],
      separateNetworks: false, publicPkiQualified: false, physicalDevices: false,
    }, null, 2) })
  } finally { await Promise.all([a, b].map(d => d.context.close())) }
})

const SIGNED = { 'kithmoot.call.fleetwing.v1': 'on' }

test('a forwarded invitation cannot get a room login before the owner lets the person in', async ({ browser, baseURL, request }) => {
  const [owner, admitted, refused] = await Promise.all([0, 1, 2].map(i => device(browser, baseURL!, false, i === 0 ? SIGNED : {})))
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    await pairThisBrowser(owner.page, baseURL!, request)
    const link = await createRoom(owner.page, baseURL!, undefined, 'Ada', { ask: true })
    await turnOnMedia(owner.page)
    for (const [visitor, name] of [[refused, 'Cleo'], [admitted, 'Rowan']] as const) {
      await visitor.page.addInitScript(value => localStorage.setItem('kithmoot.name', value), name)
      await visitor.page.goto(link)
      await requestAdmission(visitor.page)
      const card = owner.page.locator('#approvals .approvalCard.knock').filter({ hasText: name })
      await expect(card).toBeVisible({ timeout: 25_000 })
      await expect(visitor.page.locator('#roomArea')).toBeHidden()
      expect(await savedToken(visitor.page)).toBeUndefined()
      expect(visitor.spryPosts.size).toBe(0)
      await card.getByRole('button', { name: visitor === refused ? 'Decline' : 'Let in', exact: true }).click()
      if (visitor === refused) await expect(visitor.page.locator('#arrivalTitle')).toHaveText('Your request was declined')
    }
    await join(admitted.page)
    await turnOnMedia(admitted.page)
    await Promise.all([owner, admitted].map(d => movingRelayedMedia(d.page, 1)))
    expect(await registeredOnNode(request, credentialSigner(admitted)!)).toBe(true)
    expect((await fixtureStats(request)).distinctCredentialSigners).toBe(2)
    expect(refused.spryPosts.size).toBe(0)
    expect(await savedToken(refused.page)).toBeUndefined()
    await expect(refused.page.locator('#roomArea')).toBeHidden()
    for (const d of [owner, admitted, refused]) expect(d.denied).toEqual([])
  } finally { await Promise.all([owner, admitted, refused].map(d => d.context.close())) }
})
/** From now on, every time this connection stops being connected. A login that
 *  ends under a live call shows here even when the repair is quick. */
const watchForDrops = (page: Page, ...peers: number[]) => page.evaluate(indices => {
  const start = performance.now()
  const drops: string[] = []
  ;(window as unknown as { __drops: string[] }).__drops = drops
  for (const index of indices) {
    const pc = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs[index]!
    if (indices.length === 5) pc.addEventListener('icecandidateerror', event => {
      if (event.errorCode === 486 || event.errorCode === 508) drops.push(`peer ${index} TURN ${event.errorCode}`)
    })
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState !== 'connected') drops.push(`peer ${index} ${pc.connectionState} after ${Math.round(performance.now() - start)}ms`)
    })
  }
}, peers)
const drops = (page: Page) => page.evaluate(() => (window as unknown as { __drops: string[] }).__drops)

if (process.env.E2E_SPRY_LIVE_REVOCATION === '1') test('the relay owner can end an active allocation while the ordinary room keeps its chat', async ({ browser, baseURL, request }) => {
  const [owner, guest] = await Promise.all([device(browser, baseURL!, true, SIGNED), device(browser, baseURL!)])
  const people = [owner, guest]
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    await pairThisBrowser(owner.page, baseURL!, request)
    const link = await createRoom(owner.page, baseURL!)
    await open(guest.page, link, 'Rowan')
    await join(guest.page)
    await turnOnMedia(owner.page)
    const asked = answerRelayChoice(guest.page, 'Ada')
    await turnOnMedia(guest.page)
    await asked
    await Promise.all(people.map(async d => {
      const [row] = await movingRelayedMedia(d.page, 1)
      expect([row!.local, row!.remote, row!.policy]).toEqual(['relay', 'relay', 'relay'])
      // A disconnect must occur well before the issued login's expiry.
      const expiry = Number(row!.servers[0]!.username!.split(':')[0])
      expect(expiry - Date.now() / 1000).toBeGreaterThan(90)
      await watchForDrops(d.page, row!.peer)
    }))
    expect((await fixtureStats(request)).sealed).toBe(true)
    // Revoke from the server, without touching either endpoint. Even a
    // copied, still-current login cannot keep this existing call alive.
    const revoke = await request.post(`${FACADE}/fixture/revoke`)
    expect(revoke.ok()).toBe(true)
    expect((await revoke.json()).removed).toBeGreaterThan(0)
    await Promise.all(people.map(async d => {
      await expect.poll(async () => (await drops(d.page)).length, { timeout: 30_000 }).toBeGreaterThan(0)
      expect(await sample(d.page)).toHaveLength(0)
      expect(await d.page.evaluate(() =>
        (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.every(pc => pc.getConfiguration().iceTransportPolicy === 'relay')
      )).toBe(true)
      expect(d.denied).toEqual([])
    }))
    await guest.page.locator('#chatInput').fill('The call has ended')
    await guest.page.locator('#chatInput').press('Enter')
    await expect(owner.page.locator('#chatLog')).toContainText('The call has ended')
    for (const { page } of people) expect(await sample(page)).toHaveLength(0)
  } finally { await Promise.all(people.map(d => d.context.close())) }
})

for (const { title, hide, b: other } of [
  { title: 'on both relay-only connections', hide: true, b: SIGNED },
  // This config lets no media leave except through a relay, as some networks do.
  { title: 'without Hide my IP when only a relay gets through', hide: false, b: SIGNED },
  { title: 'when only one caller requires signatures', hide: true, b: {} },
]) test(`Fleetwing negotiates renewed Spry logins ${title}`, async ({ browser, baseURL, request }) => {
  // Exercise the real five-minute TURN lifetime on the local node. A login
  // in getConfiguration alone does not mean a restart reached the other end.
  test.setTimeout(510_000)
  const [a, b] = await Promise.all([device(browser, baseURL!, hide, SIGNED), device(browser, baseURL!, hide, other)])
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    await pairThisBrowser(a.page, baseURL!, request)
    const link = await createRoom(a.page, baseURL!)
    await turnOnMedia(a.page)
    await open(b.page, link, 'Rowan')
    await join(b.page)
    await Promise.all([hide ? answerRelayChoice(b.page, 'Ada') : undefined, turnOnMedia(b.page)])

    await Promise.all([a, b].map(async ({ page, denied }) => {
      // Without Hide my IP the call tries to go direct before it asks for a relay.
      const [first] = await movingRelayedMedia(page, 1, hide ? undefined : 120_000)
      await watchForDrops(page, first!.peer)
      const username = first!.servers[0]!.username!
      expect(username).toMatch(SPRY_USERNAME)
      const transport = () => page.evaluate(async peer => {
        const pc = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs[peer]!
        if (pc.signalingState !== 'stable' || pc.connectionState !== 'connected') return
        const slots = pc.getTransceivers()
        const stats = await pc.getStats()
        const transport = [...stats.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId)
        const pair = stats.get(transport?.selectedCandidatePairId)
        const local = stats.get(pair?.localCandidateId)
        return {
          fragment: local?.usernameFragment,
          port: local?.port,
          signed: slots.length === 4 && slots.every(t => t.sender.transform && t.receiver.transform),
        }
      }, first!.peer)
      const start = await transport()
      expect(!!start?.fragment, 'selected local ICE generation').toBe(true)
      expect(!!start?.port, 'selected local allocation').toBe(true)
      expect(start?.signed, 'four protected slots').toBe(true)
      await expect.poll(async () => {
        const [current] = await sample(page)
        const fresh = current?.servers[0]?.username
        if (!fresh || fresh === username || !SPRY_USERNAME.test(fresh) || current?.peer !== first!.peer) return false
        const next = await transport()
        return !!next?.signed && !!next.fragment && next.fragment !== start!.fragment && !!next.port && next.port !== start!.port
      }, { timeout: 300_000, intervals: [1000, 3000], message: 'a new login must negotiate a new ICE generation and select a fresh allocation' }).toBe(true)
      // Wait past the previous login's expiry and check new inbound samples.
      await page.waitForTimeout(Math.max(0, Number(username.split(':')[0]) * 1000 + 5000 - Date.now()))
      const [after] = await movingRelayedMedia(page, 1)
      expect(after!.peer).toBe(first!.peer)
      expect([after!.policy, after!.local, after!.remote]).toEqual([hide ? 'relay' : 'all', 'relay', 'relay'])
      expect(after!.url).toMatch(TURN_URL)
      expect(await drops(page), 'the call must not drop when a login ends').toEqual([])
      await signedMediaDetails(page, 'Received signed media')
      expect(denied).toEqual([])
    }))
  } finally { await Promise.all([a, b].map(d => d.context.close())) }
})

/**
 * A room whose Spry offer a guest can no longer redeem. The first guest proves
 * the offer worked; then the node loses the grant (the owner removes the
 * pairing) or goes away, and a second, fresh guest tries to call.
 */
async function refusedCall(browser: Browser, baseURL: string, request: APIRequestContext, lose: 'revoke' | 'stop') {
  const [a, b, c] = await Promise.all([0, 1, 2].map(() => device(browser, baseURL)))
  try {
    await pairThisBrowser(a.page, baseURL, request)
    const link = await createRoom(a.page, baseURL)
    await open(b.page, link, 'Rowan'); await join(b.page)
    const issued = b.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/credentials' && response.status() === 200, { timeout: 60_000 })
    const askedB = answerRelayChoice(b.page, 'Ada')
    await b.page.locator('#callToggle').click()
    await askedB
    await issued
    expect(await request.post(`${FACADE}/fixture/${lose === 'revoke' ? 'revoke' : 'stop-node'}`).then(r => r.ok())).toBe(true)

    await open(c.page, link, 'Cleo'); await join(c.page)
    await expect(c.page.locator('#roomArea')).toBeVisible()
    // Asked and agreed, so the refusal comes from the relay itself.
    const askedC = answerRelayChoice(c.page, 'Ada')
    await c.page.locator('#callToggle').click()
    await askedC
    await expect(c.page.locator('#status')).toContainText(REFUSAL, { timeout: 30_000 })
    const refusal = await c.page.locator('#status').innerText()
    expect(refusal, 'a guest is not pointed at a pairing it does not have').not.toMatch(/pairing|Connections/)
    // No peer connection was created, so nothing can have gone direct.
    expect(await c.page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length)).toBe(0)
    expect(c.spryPosts.get('/v1/credentials') ?? 0, 'the refused guest did ask the node').toBeGreaterThanOrEqual(1)
    expect(await stored(c.page, 'kithmoot.spry-pairing.v1')).toBeNull()
    // Room chat survives the refusal.
    await c.page.locator('#chatInput').fill('Chat survives a refused relay')
    await c.page.locator('#chatInput').press('Enter')
    await expect(a.page.locator('#chatLog')).toContainText('Chat survives a refused relay')
    expect([...a.denied, ...b.denied, ...c.denied]).toEqual([])
    await test.info().attach(`spry-room-relay-refusal-${lose}`, { contentType: 'application/json', body: JSON.stringify({
      reason: lose === 'revoke' ? 'owner removed the pairing' : 'node stopped', relayOnly: true,
      guestPeerConnections: 0, guestStatus: refusal, chatSurvived: true,
    }, null, 2) })
  } finally {
    await Promise.all([a, b, c].map(d => d.context.close()))
    if (lose === 'stop') await request.post(`${FACADE}/fixture/start-node`)
  }
}

test('a relay-only guest is refused, not sent direct, when the owner has removed the pairing', async ({ browser, baseURL, request }) => {
  await refusedCall(browser, baseURL!, request, 'revoke')
})

test('a relay-only guest is refused, not sent direct, when the node is down', async ({ browser, baseURL, request }) => {
  await refusedCall(browser, baseURL!, request, 'stop')
})

test('a member vouches a newcomer in while the owner is away, and without Hide my IP it calls through the room\'s relay via a marked copy; with it, the copy is ignored', async ({ browser, baseURL, request }) => {
  // The owner and Rowan have Hide my IP address on; Rowan agreed to use the
  // owner's relay, so Rowan keeps the offer in the room as a marked copy.
  // With the owner gone, Cleo (Hide my IP off) is vouched in and calls through
  // the copy; Dev (Hide my IP on) cannot be told whose relay it is, so is
  // refused rather than asked about the wrong member.
  const [a, b, c, d] = await Promise.all([true, true, false, true].map(hide => device(browser, baseURL!, hide)))
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  try {
    await pairThisBrowser(a.page, baseURL!, request)
    const link = await createRoom(a.page, baseURL!)
    await open(b.page, link, 'Rowan'); await join(b.page)
    const issued = b.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/credentials' && response.status() === 200, { timeout: 60_000 })
    const askedB = answerRelayChoice(b.page, 'Ada')
    await turnOnMedia(b.page)
    await askedB
    await issued
    await expect.poll(async () => (await fixtureStats(request)).sealed, { timeout: 30_000 }).toBe(true)
    // The owner goes away, and with it every registrar.
    await a.context.close()

    const vouched = b.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/grants/vouch' && response.status() === 200, { timeout: 60_000 })
    await open(c.page, link, 'Cleo'); await join(c.page)
    await expect(c.page.locator('#roomArea')).toBeVisible()
    await vouched
    const relayed = c.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/credentials' && response.status() === 200, { timeout: 60_000 })
    await turnOnMedia(c.page)
    await relayed
    await expect(relayChoice(c.page)).toHaveCount(0)
    const rows = await movingRelayedMedia(c.page, 1)
    for (const row of rows) {
      // Rowan is relay-only, so the far end of every leg is Rowan's relay candidate.
      expect(row.servers.some(server => server.urls.some(url => TURN_URL.test(url)) && server.username && SPRY_USERNAME.test(server.username)), 'Cleo holds the room relay\'s login').toBe(true)
      expect(row.remote).toBe('relay')
    }
    expect(await stored(c.page, 'kithmoot.spry-consent.v1'), 'Cleo was never asked').toBeNull()
    expect(c.spryPosts.get('/v1/grants/vouch') ?? 0, 'the newcomer does not vouch for itself').toBe(0)
    expect(c.spryPosts.get('/v1/grants') ?? 0, 'the newcomer holds no grant').toBe(0)

    // Hide my IP on, the host away, only a copy left: no question, no relay.
    await open(d.page, link, 'Dev'); await join(d.page)
    await d.page.locator('#callToggle:visible').click()
    await expect(d.page.locator('#status')).toContainText(RELAY_ONLY_NO_RELAY, { timeout: 30_000 })
    await expect(relayChoice(d.page)).toHaveCount(0)
    expect(await d.page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length), 'nothing went direct').toBe(0)
    expect(d.spryPosts.get('/v1/credentials') ?? 0, 'the relay was never contacted').toBe(0)
    expect(await stored(d.page, 'kithmoot.spry-consent.v1')).toBeNull()
    expect([...b.denied, ...c.denied, ...d.denied]).toEqual([])
    await test.info().attach('spry-room-relay-vouch', { contentType: 'application/json', body: JSON.stringify({
      ownerOnline: false, newcomerHideMyIp: false, viaMarkedCopy: true, voucherVouches: b.spryPosts.get('/v1/grants/vouch'),
      newcomerCredentialRequests: c.spryPosts.get('/v1/credentials'), hideMyIpGuestRefused: true,
    }, null, 2) })
  } finally { await Promise.all([b, c, d].map(x => x.context.close())); await a.context.close().catch(() => {}) }
})

test('in a room they did not make, paired members call through their own relays, and share only after the one-tap choice', async ({ browser, baseURL, request }) => {
  // The room's maker has no Spry; two paired members join it. Everyone has
  // Hide my IP address on.
  const [maker, paired, other] = await Promise.all([0, 1, 2].map(() => device(browser, baseURL!)))
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  try {
    await pairThisBrowser(paired.page, baseURL!, request)
    await pairThisBrowser(other.page, baseURL!, request)
    const link = await createRoom(maker.page, baseURL!)
    for (const [d, name] of [[paired, 'Rowan'], [other, 'Sam']] as const) { await open(d.page, link, name); await join(d.page) }

    // Each paired member's own calls go through its own node, relay only.
    await Promise.all([turnOnMedia(paired.page), turnOnMedia(other.page)])
    const rows = await movingRelayedMedia(paired.page, 1)
    for (const row of rows) {
      expect(row.policy).toBe('relay')
      expect([row.local, row.remote]).toEqual(['relay', 'relay'])
      expect(row.url).toMatch(TURN_URL)
    }
    expect(paired.spryPosts.get('/v1/grants') ?? 0, 'its own grant').toBeGreaterThanOrEqual(1)
    // Nothing of theirs reached the maker, who has nothing to call through.
    await maker.page.locator('#callToggle').click()
    await expect(maker.page.locator('#status')).toContainText(RELAY_ONLY_NO_RELAY, { timeout: 30_000 })
    expect(maker.spryPosts.size, 'the maker never contacted the node').toBe(0)
    expect(await maker.page.evaluate(() => localStorage.getItem('kithmoot.spry-rooms.v1'))).toBeNull()

    await openRoomInfoPage(paired.page, 'Privacy and connection')
    await paired.page.locator('#privacyRoomDetails > summary').click()
    const row = paired.page.locator('#spryShareRow')
    await expect(row).toBeVisible()
    const toggle = row.getByRole('button', { name: 'Share my call relay here' })
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await expect(row.locator('#spryShareNote')).toHaveText('Rooms you make use your call relay automatically. Turn this on to let everyone here use it too.')
    await paired.page.screenshot({ path: test.info().outputPath('spry-share-row-off.png') })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await expect(row.locator('#spryShareNote')).toHaveText('Everyone in this room can make calls through your call relay.')
    await paired.page.screenshot({ path: test.info().outputPath('spry-share-row-on.png') })
    expect(await paired.page.evaluate(() => localStorage.getItem('kithmoot.spry-share.v1'))).toContain(':')

    // Now the maker calls through it, registered by the paired member's app.
    const relayed = maker.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/credentials' && response.status() === 200, { timeout: 60_000 })
    // The maker has Hide my IP address on: asked once, by the sharing member's name.
    const asked = answerRelayChoice(maker.page, 'Rowan')
    await maker.page.locator('#callToggle').click()
    await asked
    await relayed
    expect(await registeredOnNode(request, credentialSigner(maker)!), 'maker registered').toBe(true)

    // Off again: the shared grant is withdrawn, and a fresh one kept for itself.
    const grantsBefore = paired.spryPosts.get('/v1/grants') ?? 0
    const removed = paired.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/grants/remove' && response.status() === 200, { timeout: 30_000 })
    const regranted = paired.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/grants' && response.status() === 200, { timeout: 60_000 })
    await toggle.click()
    // Only a 200 from the node, which answers it after dropping the grant and its keys.
    await removed
    await regranted
    expect(paired.spryPosts.get('/v1/grants') ?? 0).toBe(grantsBefore + 1)
    expect((await fixtureStats(request)).removeRequests, 'one removal').toBe(1)
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await expect(paired.page.locator('#status')).toContainText('Your call relay is no longer shared in this room from this device. Anyone using it loses it within five minutes, unless another of your devices still shares it here.')
    expect(await paired.page.evaluate(() => localStorage.getItem('kithmoot.spry-share.v1'))).toBeNull()
    expect([...maker.denied, ...paired.denied, ...other.denied]).toEqual([])
  } finally { await Promise.all([maker, paired, other].map(d => d.context.close())) }
})

test('a Hide my IP guest who says Not now is not sent to a member\'s https relay, and a guest without it is not asked', async ({ browser, baseURL, request }) => {
  const [a, b, c] = await Promise.all([true, true, false].map(hide => device(browser, baseURL!, hide)))
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  try {
    await pairThisBrowser(a.page, baseURL!, request)
    const link = await createRoom(a.page, baseURL!)
    await open(b.page, link, 'Rowan'); await join(b.page)
    const asked = answerRelayChoice(b.page, 'Ada', 'Not now')
    await b.page.locator('#callToggle').click()
    await asked
    await expect(b.page.locator('#status')).toContainText(RELAY_ONLY_NO_RELAY, { timeout: 30_000 })
    expect(await b.page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length), 'nothing went direct').toBe(0)
    expect(b.spryPosts.get('/v1/credentials') ?? 0, 'the relay was never contacted').toBe(0)
    expect(await stored(b.page, 'kithmoot.spry-consent.v1')).toBeNull()

    // Without Hide my IP address the relay is used as before, unasked.
    await open(c.page, link, 'Sam'); await join(c.page)
    const used = c.page.waitForResponse(response => response.url() === ENDPOINT + '/v1/credentials' && response.status() === 200, { timeout: 60_000 })
    await c.page.locator('#callToggle').click()
    await used
    await expect(relayChoice(c.page)).toHaveCount(0)
    expect(await stored(c.page, 'kithmoot.spry-consent.v1')).toBeNull()
    expect([...a.denied, ...b.denied, ...c.denied]).toEqual([])
  } finally { await Promise.all([a, b, c].map(d => d.context.close())) }
})

/** Every ICE server a page's peer connections were built with, as a call's own configuration. */
const iceServersOf = (page: Page) => page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
  .flatMap(pc => (pc.getConfiguration().iceServers ?? []).map(server => ({ urls: [server.urls].flat(), username: server.username }))))

// Settings > Calls: a relay server a person saved comes before their Spry for their own calls, as on
// Android, while their pairing is still shared with the room (design-connections-calls, O1).
const OWN_SERVER = { urls: ['turn:own-relay.example:3478'], username: 'own-user', credential: 'own-password' }
const OWN_SERVER_STORE = { 'kithmoot.call-relay.v1': JSON.stringify(OWN_SERVER) }

// The example server deliberately cannot connect. Capture the first
// attempt at construction before the stalled pair changes configuration.
async function watchPrimary(page: Page) {
  await page.addInitScript(() => {
    const attempted: boolean[] = []
    Object.assign(window, {
      __attempted: attempted,
      __observePeer(pc: RTCPeerConnection) {
        const relays = (pc.getConfiguration().iceServers ?? []).filter(server =>
          [server.urls].flat().some(url => /^turns?:/.test(url)))
        if (relays.length) attempted.push(relays.length === 1 && relays[0]?.username === 'own-user' &&
          [relays[0].urls].flat().includes('turn:own-relay.example:3478'))
      },
    })
  })
}
const triedPrimary = (page: Page) => page.evaluate(() => (window as unknown as { __attempted: boolean[] }).__attempted[0])

test('with a saved relay and Spry, the creator tries the saved server first and shares only the pairing’s room grant', async ({ browser, baseURL, request }) => {
  const a = await device(browser, baseURL!, false, OWN_SERVER_STORE), b = await device(browser, baseURL!, false)
  await watchPrimary(a.page)
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  try {
    await pairThisBrowser(a.page, baseURL!, request)
    const link = await createRoom(a.page, baseURL!)
    await turnOnMedia(a.page)
    await open(b.page, link, 'Rowan')
    await join(b.page)
    await turnOnMedia(b.page)
    // The guest redeems the creator's published Spry offer: the pairing is still shared.
    await expect.poll(async () => (await iceServersOf(b.page)).some(server => server.urls.some(url => TURN_URL.test(url))), { timeout: 60_000 }).toBe(true)
    await expect.poll(() => triedPrimary(a.page)).toBe(true)
    expect((await iceServersOf(b.page)).some(server => server.username === 'own-user')).toBe(false)
    expect(await stored(b.page, 'kithmoot.call-relay.v1')).toBeNull()
  } finally { await Promise.all([a, b].map(d => d.context.close())) }
})

test('with a relay server saved beside Spry, a room made by someone else still gets the pairing once Share my call relay here is on', async ({ browser, baseURL, request }) => {
  const [maker, paired, guest] = await Promise.all([0, 1, 2].map(i => device(browser, baseURL!, false, i === 1 ? OWN_SERVER_STORE : {})))
  await watchPrimary(paired.page)
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  try {
    await pairThisBrowser(paired.page, baseURL!, request)
    const link = await createRoom(maker.page, baseURL!)
    await open(paired.page, link, 'Rowan'); await join(paired.page)
    await openRoomInfoPage(paired.page, 'Privacy and connection')
    await paired.page.locator('#privacyRoomDetails > summary').click()
    const toggle = paired.page.locator('#spryShareRow').getByRole('button', { name: 'Share my call relay here' })
    await expect(toggle).toBeVisible()
    await expect(paired.page.locator('#spryShareNote')).toContainText('Your saved relay password stays on this device')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await open(guest.page, link, 'Sam'); await join(guest.page)
    await Promise.all([turnOnMedia(paired.page), turnOnMedia(guest.page)])
    await expect.poll(async () => (await iceServersOf(guest.page)).some(server => server.urls.some(url => TURN_URL.test(url))), { timeout: 60_000 }).toBe(true)
    await expect.poll(() => triedPrimary(paired.page)).toBe(true)
    expect((await iceServersOf(guest.page)).some(server => server.username === 'own-user')).toBe(false)
    expect(await stored(guest.page, 'kithmoot.call-relay.v1')).toBeNull()
  } finally { await Promise.all([maker, paired, guest].map(d => d.context.close())) }
})

test('a Spry node that does not answer is reported on Settings > Calls for that run of the app only', async ({ browser, baseURL, request }) => {
  const a = await device(browser, baseURL!, false)
  expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
  try {
    await pairThisBrowser(a.page, baseURL!, request)
    expect((await request.post(`${FACADE}/fixture/stop-node`)).ok()).toBe(true)
    await createRoom(a.page, baseURL!)
    await openSettings(a.page, 'Calls')
    await expect(a.page.locator('#callsSubSpry')).toHaveText(/^Paired · no answer at \d\d:\d\d$/, { timeout: 60_000 })
    await expect(a.page.locator('#callsHead')).toHaveText('Direct, or through your Spry node')
    await expect(a.page.locator('#callsFailure')).toHaveText(/^Your Spry node didn't answer at \d\d:\d\d, so that call had no relay\. Check that Spry is running on your node\.$/)
    // A restart forgets it: nothing was stored.
    expect((await request.post(`${FACADE}/fixture/start-node`)).ok()).toBe(true)
    await a.page.goto(baseURL!)
    await openSettings(a.page, 'Calls')
    await expect(a.page.locator('#callsSubSpry')).toHaveText('Paired')
    await expect(a.page.locator('#callsFailure')).toBeHidden()
  } finally {
    await request.post(`${FACADE}/fixture/start-node`)
    await a.context.close()
  }
})

async function pairInOpenRoom(page: Page, request: APIRequestContext) {
  // One node issues a limited number of pairings. Fail at once, not on a
  // pairing dialog that can never appear.
  const { hash } = await (await request.post(`${FACADE}/fixture/pairing`)).json()
  expect(hash, 'the fixture node issued no pairing link').toMatch(/^#/)
  await openCallSettings(page, 'Your Spry node')
  await page.locator('#spryPairingInput').fill('kithmoot://join' + hash)
  await page.locator('#spryPairingAdd').click()
  const dialog = page.getByRole('alertdialog', { name: 'Pair Spry with KithMoot?' })
  await dialog.getByRole('button', { name: 'Pair Spry', exact: true }).click()
  await expect(page.locator('#spryOnHead')).toContainText('Paired with')
  await closeSettings(page)
}

// A person takes longer to find a pairing code than the default route ladder
// takes to run out, so the late login is also tried after both ends gave up.
// A signed pair rests for seconds and wakes on the far end's offer.
for (const [signed, slow] of [[false, false], [false, true], [true, false]]) test(`pairing Spry rescues an existing call with no working route (${signed ? 'signed' : 'default'}${slow ? ', after the call gave up' : ''})`, async ({ browser, baseURL, request }) => {
  const owner = await device(browser, baseURL!, false, signed ? SIGNED : {})
  const guest = await device(browser, baseURL!, false)
  const people = [owner, guest]
  try {
    await Promise.all(people.map(d => d.page.addInitScript(observeCallRoutes)))
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    const link = await createRoom(owner.page, baseURL!)
    await open(guest.page, link, 'Rowan')
    await join(guest.page)
    await turnOnMedia(owner.page)
    await turnOnMedia(guest.page)
    await expect(guest.page.locator('#relayFindAfterCall')).toBeVisible({ timeout: 50_000 })
    await expect(guest.page.locator('#relayFindAfterCall')).toHaveText('Leave call and choose a public relay')
    expect(guest.spryPosts.size).toBe(0)
    expect(await sample(guest.page)).toEqual([])
    if (slow) {
      // Both ladders have run out and are resting, with no connection open
      // for a late login to be installed on.
      await Promise.all(people.map(d => expect(d.page.locator('.track', { hasText: 'could not connect, trying again' }).first())
        .toBeAttached({ timeout: 90_000 })))
      expect(await sample(owner.page)).toEqual([])
    }
    // The owner has learnt why the call stalled and pairs in the open
    // room. Neither caller should have to leave or look for a public node.
    await pairInOpenRoom(owner.page, request)
    await Promise.all(people.map(async d => {
      const [row] = await movingRelayedMedia(d.page, 1, 20_000)
      expect([row!.local, row!.remote, row!.protocol]).toEqual(['relay', 'relay', tlsOnly ? 'tls' : 'tcp'])
      await expect(d.page.locator('#relayFindAfterCall')).toBeHidden()
      if (signed) await signedMediaDetails(d.page, 'Received signed media')
      expect(d.denied).toEqual([])
    }))
    expect(await stored(guest.page, 'kithmoot.spry-pairing.v1')).toBeNull()
    expect(await stored(guest.page, 'kithmoot.call-relay.v1')).toBeNull()
    if (process.env.E2E_CALL_TRACE) await reportCallRoutes(people.map(d => d.page))
  } catch (error) {
    await reportCallRoutes(people.map(d => d.page))
    await reportCallMedia(people.map(d => d.page))
    throw error
  } finally { await Promise.all(people.map(d => d.context.close())) }
})

// The last case pairs while the call is resting between attempts, with no
// connection open to carry the question. Unsigned, for its 30-second rest.
for (const [standby, resting] of [[false, false], [true, false], [false, true]]) test(`a relay paired during a stalled call needs a named choice after both saved servers fail (standby ${standby}${resting ? ', between attempts' : ''})`, async ({ browser, baseURL, request }) => {
  const store = standby ? { 'kithmoot.call-relay.v1': JSON.stringify({ ...OWN_SERVER,
    standby: { ...OWN_SERVER, urls: ['turn:standby.example:3478'], username: 'standby' },
  }) } : OWN_SERVER_STORE
  const owner = await device(browser, baseURL!, true, resting ? store : { ...SIGNED, ...store })
  const guest = await device(browser, baseURL!, true, store)
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    const link = await createRoom(owner.page, baseURL!)
    await open(guest.page, link, 'Rowan')
    await join(guest.page)
    await turnOnMedia(owner.page)
    await turnOnMedia(guest.page)
    if (resting) for (const d of [owner, guest]) {
      await expect(d.page.locator('.track', { hasText: 'could not connect, trying again' }).first()).toBeAttached({ timeout: 90_000 })
    }
    else await expect.poll(() => guest.page.evaluate(() =>
      (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.some(pc =>
        pc.signalingState === 'stable' && !!pc.currentLocalDescription && !!pc.currentRemoteDescription
      )), { timeout: 25_000 }).toBe(true)
    if (standby) for (const d of [owner, guest]) {
      await expect.poll(async () => (await iceServersOf(d.page)).some(s => s.username === 'standby'), { timeout: 15_000 }).toBe(true)
    }
    // Let the initial saved server checks (3 s) and offer wait (2.5 s)
    // finish. This login arrives after both, during the same call.
    if (!resting) await new Promise(resolve => setTimeout(resolve, 6500))
    expect(await sample(guest.page)).toEqual([])
    await pairInOpenRoom(owner.page, request)
    await expect(relayChoice(guest.page)).toBeVisible({ timeout: 20_000 })
    expect(guest.spryPosts.get('/v1/credentials') ?? 0).toBe(0)
    await answerRelayChoice(guest.page, 'Ada')
    for (const d of [owner, guest]) {
      const [row] = await movingRelayedMedia(d.page, 1, 25_000)
      expect([row!.local, row!.remote, row!.policy]).toEqual(['relay', 'relay', 'relay'])
      expect(d.denied).toEqual([])
      expect(await stored(d.page, 'kithmoot.call-relay.v1')).toBe(store['kithmoot.call-relay.v1'])
    }
  } finally { await Promise.all([owner.context.close(), guest.context.close()]) }
})

// Keep the presentation on across several real five-minute login lifetimes.
// Collect counts only. Neither TURN logins nor candidate addresses belong in
// the test report. A repair must not disguise a connection that dropped.
async function sustainGroup(participants: Device[], minutes: number) {
  const peers = participants.length - 1
  const initial = await Promise.all(participants.map(d => sample(d.page)))
  const logins = initial.flatMap(rows => rows.map(() => new Set<string>()))
  // The camera can keep advancing while a screen freezes. Count presented
  // screen frames separately on each recipient for the whole call.
  const presentationFrames = (page: Page) => page.locator('video.screenPreview').first().evaluate(
    (video: HTMLVideoElement) => {
      const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality()
      return totalVideoFrames - droppedVideoFrames
    })
  const first = await Promise.all(participants.slice(1).map(d => presentationFrames(d.page)))
  const screenFrames = [...first]
  await Promise.all(participants.map(({ page }, i) => watchForDrops(page, ...initial[i]!.map(row => row.peer))))
  const start = Date.now()
  let last = start, longest = 0, probes = 0
  do {
    await new Promise(resolve => setTimeout(resolve, 10_000))
    await Promise.all(participants.map(async ({ page }, i) => {
      let rows = await movingRelayedMedia(page, peers, 10_000)
      // During a restart Chrome can learn a peer-reflexive candidate from
      // a check just before the matching relay candidate is signalled.
      // Demand relay-only TLS locally throughout and require the far end's
      // relay classification too. Never accept a peer-reflexive result.
      if (participants.length === 6 && rows.some(row => row.remote === 'prflx')) {
        const until = Date.now() + 5_000
        do {
          expect(rows.map(row => row.peer)).toEqual(initial[i]!.map(row => row.peer))
          for (const row of rows) {
            expect([row.policy, row.local, row.protocol]).toEqual(['relay', 'relay', 'tls'])
            expect(['relay', 'prflx']).toContain(row.remote)
          }
          await new Promise(resolve => setTimeout(resolve, 250))
          rows = await sample(page)
        } while (rows.some(row => row.remote === 'prflx') && Date.now() < until)
      }
      expect(rows.map(row => row.peer), `participant ${i}, probe ${probes + 1}`).toEqual(initial[i]!.map(row => row.peer))
      expect(await drops(page), `participant ${i}, probe ${probes + 1}, last interval ${Date.now() - last}ms`).toEqual([])
      for (const [j, row] of rows.entries()) {
        if (participants.length === 6) expect(row.policy).toBe('relay')
        expect([row.local, row.remote, row.protocol]).toEqual(['relay', 'relay', tlsOnly ? 'tls' : 'tcp'])
        const login = row.servers.find(server => server.urls.some(url => TURN_URL.test(url)))?.username
        expect(SPRY_USERNAME.test(login ?? '')).toBe(true)
        logins[i * peers + j]!.add(login!)
      }
      if (i !== 0) {
        await expect(page.locator('video.screenPreview').first()).toBeVisible()
        const frames = await presentationFrames(page)
        expect(frames, 'the presentation must keep playing on each recipient').toBeGreaterThan(screenFrames[i - 1]!)
        screenFrames[i - 1] = frames
      }
    }))
    probes++
    const now = Date.now()
    longest = Math.max(longest, now - last)
    if (probes % 6 === 0 || now - last > 20_000) {
      console.log(`Group call ${now - start}ms, probe ${probes}, longest interval ${longest}ms, logins per leg ${logins.map(s => s.size).join(',')}`)
    }
    last = now
  } while (last - start < minutes * 60_000)
  const distinct = logins.map(s => s.size)
  expect(Math.min(...distinct)).toBeGreaterThanOrEqual(Math.ceil(minutes / 5))
  const report = { ms: last - start, probes, longestIntervalMs: longest, loginsPerLeg: distinct,
    presentationFrames: screenFrames.map((n, i) => n - first[i]!) }
  console.log('Sustained group', JSON.stringify(report))
  await test.info().attach('sustained-group', { contentType: 'application/json', body: JSON.stringify(report) })
}

// Opt-in lab check: six ordinary private publishers over the pinned TLS-only
// Spry fixture, all with Hide my IP and Fleetwing enabled.
const groupMinutes = Number(process.env.E2E_SPRY_GROUP_MINUTES ?? 0)
if (groupMinutes !== 0 && (!Number.isInteger(groupMinutes) || groupMinutes < 6 || groupMinutes > 60)) throw Error('Group duration must be 6..60 minutes')

if (process.env.E2E_SPRY_SIX === '1') test('six private publishers call over TLS-only Spry in a saved room with late join and screen share', async ({ browser, baseURL, request }) => {
  test.setTimeout(360_000 + groupMinutes * 60_000)
  expect(tlsOnly, 'run with E2E_SPRY_TLS_ONLY=1').toBe(true)
  expect(process.env.E2E_SPRY_PUBLIC).toBeUndefined()
  const testStart = Date.now()
  const names = ['Ada', 'Rowan', 'Cleo', 'Dev', 'Sam', 'Nora'] as const
  const participants = await Promise.all(names.map(() => device(browser, baseURL!, true, SIGNED)))
  const [owner, ...guests] = participants as [Device, ...Device[]]
  const early = guests.slice(0, 4)
  const late = guests[4]!
  const firstFive = [owner, ...early]
  await Promise.all(participants.map(d => d.page.addInitScript(observeCallRoutes)))
  const send = async (sender: Page, text: string) => {
    await sender.locator('#chatInput').fill(text)
    await sender.locator('#chatInput').press('Enter')
  }
  const logins = new Set<string>()
  const assertRelayedPaths = (pathsByDevice: Row[][], expectedPeers: number) => {
    expect(pathsByDevice.flat(), 'every directed path must be measured').toHaveLength(pathsByDevice.length * expectedPeers)
    for (const [index, rows] of pathsByDevice.entries()) {
      const who = names[index]!
      expect(new Set(rows.map(row => row.peer)).size, `${who} distinct connected peers`).toBe(expectedPeers)
      for (const row of rows) {
        expect(row.policy, `${who} iceTransportPolicy`).toBe('relay')
        expect([row.local, row.remote, row.protocol], `${who} relay-only TLS pair`).toEqual(['relay', 'relay', 'tls'])
        expect(row.url, `${who} relay server URL`).toMatch(TURN_URL)
        expect(row.sentBytes, `${who} sent bytes`).toBeGreaterThan(0)
        expect(row.audioBytes, `${who} audio bytes`).toBeGreaterThan(0)
        expect(row.videoBytes, `${who} video bytes`).toBeGreaterThan(0)
        expect(row.servers.length, `${who} ICE servers`).toBeGreaterThan(0)
        for (const server of row.servers) {
          expect(server.urls.length, `${who} ICE URLs`).toBeGreaterThan(0)
          if (process.env.E2E_SPRY_CONNECT_PORT) expect(server.urls, `${who} TLS URL advertised`).toContain(`turns:turn.${HOST}:443?transport=tcp`)
          else for (const url of server.urls) expect(url, `${who} ICE URL`).toMatch(TURN_URL)
          expect(server.username, `${who} Spry username`).toMatch(SPRY_USERNAME)
          if (server.username) logins.add(server.username)
        }
      }
    }
  }
  const checkGreenStripe = async (page: Page) => {
    const screen = page.locator('video.screenPreview').first()
    await expect(screen).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => screen.evaluate((video: HTMLVideoElement) => {
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(video, 0, 0, 64, 36)
      const [red, green] = ctx.getImageData(62, 18, 1, 1).data
      return green! - red!
    }), { timeout: 20_000, message: 'received presentation must show the green test stripe' }).toBeGreaterThan(65)
  }
  const inboundVideoFrames = (page: Page) => page.evaluate(async () => {
    const counts: Record<string, number> = {}
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
    for (let peer = 0; peer < pcs.length; peer++) {
      const pc = pcs[peer]!
      if (pc.connectionState !== 'connected') continue
      ;(await pc.getStats()).forEach(stat => {
        if (stat.type === 'inbound-rtp' && stat.kind === 'video') counts[`${peer}:${stat.id}`] = stat.framesDecoded ?? 0
      })
    }
    return counts
  })
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    const link = await createRoom(owner.page, baseURL!)
    await open(early[0]!.page, link, names[1]!)
    await join(early[0]!.page)
    await send(early[0]!.page, 'Before pairing')
    await expect(owner.page.locator('#chatLog')).toContainText('Before pairing', { timeout: 20_000 })

    // Pair Spry inside the existing room after chat, keeping the original link.
    await pairInOpenRoom(owner.page, request)
    for (const d of [owner, early[0]!]) await expect(d.page.locator('#chatLog')).toContainText('Before pairing')
    await expect.poll(async () => (await fixtureStats(request)).sealed, { timeout: 30_000 }).toBe(true)
    await expect.poll(() => savedToken(early[0]!.page), { timeout: 30_000 }).toBeTruthy()

    for (const [index, guest] of early.slice(1).entries()) {
      const registered = owner.page.waitForResponse(
        response => response.url() === ENDPOINT + '/v1/grants/devices' && response.status() === 200,
        { timeout: 30_000 },
      )
      await open(guest.page, link, names[index + 2]!)
      await join(guest.page)
      await expect(guest.page.locator('#chatLog')).toContainText('Before pairing', { timeout: 20_000 })
      await registered
      await expect.poll(() => savedToken(guest.page), { timeout: 30_000 }).toBeTruthy()
    }
    for (const guest of early) {
      expect(await stored(guest.page, 'kithmoot.spry-pairing.v1')).toBeNull()
      expect(await stored(guest.page, 'kithmoot.call-relay.v1')).toBeNull()
      expect(guest.spryPosts.get('/v1/credentials') ?? 0, 'Hide my IP must ask before contacting the relay').toBe(0)
    }

    const fiveStart = Date.now()
    await turnOnMedia(owner.page)
    for (const guest of early) await Promise.all([answerRelayChoice(guest.page, 'Ada'), turnOnMedia(guest.page)])
    const fivePaths = await Promise.all(firstFive.map(d => movingRelayedMedia(d.page, 4, 90_000)))
    const fiveReadyMs = Date.now() - fiveStart
    assertRelayedPaths(fivePaths, 4)

    // Bring in the sixth publisher late using the original room link.
    const lateStart = Date.now()
    const lateRegistered = owner.page.waitForResponse(
      response => response.url() === ENDPOINT + '/v1/grants/devices' && response.status() === 200,
      { timeout: 30_000 },
    )
    await open(late.page, link, names[5]!)
    await join(late.page)
    await expect(late.page.locator('#chatLog')).toContainText('Before pairing', { timeout: 20_000 })
    await lateRegistered
    await expect.poll(() => savedToken(late.page), { timeout: 30_000 }).toBeTruthy()
    expect(await stored(late.page, 'kithmoot.spry-pairing.v1')).toBeNull()
    expect(await stored(late.page, 'kithmoot.call-relay.v1')).toBeNull()
    expect(late.spryPosts.get('/v1/credentials') ?? 0, 'late guest must ask before contacting the relay').toBe(0)
    await Promise.all([answerRelayChoice(late.page, 'Ada'), turnOnMedia(late.page)])
    const sixPaths = await Promise.all(participants.map(d => movingRelayedMedia(d.page, 5, 90_000)))
    const lateJoinMs = Date.now() - lateStart
    assertRelayedPaths(sixPaths, 5)

    for (const [index, d] of participants.entries()) {
      const who = names[index]!
      const connections = await d.page.evaluate(() =>
        (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
          .filter(pc => pc.connectionState === 'connected')
          .map(pc => {
            const slots = pc.getTransceivers()
            return {
              bundle: pc.getConfiguration().bundlePolicy,
              signed: slots.length === 4 && slots.every(t => !!t.sender.transform && !!t.receiver.transform),
            }
          }))
      expect(connections, `${who} connected peers`).toHaveLength(5)
      expect(connections.every(c => c.bundle === 'max-bundle' && c.signed), `${who} all five links max-bundle and Fleetwing signed`).toBe(true)
      await expect(d.page.locator('#fleetwingCall'), `${who} no Fleetwing warning`).toBeHidden()
      await signedMediaDetails(d.page, 'Received signed media')
    }

    await send(late.page, 'During the six-way call')
    for (const d of participants) {
      await expect(d.page.locator('#chatLog')).toContainText('Before pairing', { timeout: 20_000 })
      await expect(d.page.locator('#chatLog')).toContainText('During the six-way call', { timeout: 20_000 })
    }

    // Screen share while all six cameras stay active to all five recipients.
    const shareStart = Date.now()
    await owner.page.locator('#toggleScreen').click()
    await Promise.all(guests.map(d => checkGreenStripe(d.page)))
    const shareVisibleMs = Date.now() - shareStart
    // Share view scrolls a six-person strip at 1280x800 and pauses off-screen
    // cameras; Gallery keeps all six cameras and the share visible on page one.
    await Promise.all(guests.map(async ({ page }) => {
      await page.locator('#callView button[data-view="gallery"]').click()
      await expect(page.locator('#room video[data-gallery-off-page]')).toHaveCount(0, { timeout: 15_000 })
    }))
    const sharePaths = await Promise.all(participants.map(d => movingRelayedMedia(d.page, 5, 60_000)))
    const shareMediaMs = Date.now() - shareStart
    assertRelayedPaths(sharePaths, 5)
    expect(await owner.page.locator('#toggleCamera').getAttribute('data-on')).toBe('true')
    expect(await owner.page.locator('#toggleScreen').getAttribute('data-on')).toBe('true')
    const recipientVideoStreams = await Promise.all(guests.map(async ({ page }) => {
      await checkGreenStripe(page)
      const before = await inboundVideoFrames(page)
      let advancing = 0
      await expect.poll(async () => {
        const now = await inboundVideoFrames(page)
        advancing = Object.entries(now).filter(([id, frames]) => {
          const prev = before[id]
          if (prev === undefined || frames < prev) { before[id] = frames; return false }
          return frames > prev + 2
        }).length
        return advancing
      }, { timeout: 30_000, message: 'each recipient must decode advancing video for five cameras plus the shared screen' }).toBeGreaterThanOrEqual(6)
      return advancing
    }))
    if (groupMinutes) await sustainGroup(participants, groupMinutes)
    await owner.page.locator('#toggleScreen').click()

    expect(logins.size, 'distinct Spry TURN usernames across six devices').toBeGreaterThanOrEqual(6)
    for (const username of logins) expect(await seenByNode(request, username), 'username issued by the node').toBe(true)
    const signers = participants.map(credentialSigner)
    expect(new Set(signers.filter(Boolean)).size, 'six distinct credential-signing device keys').toBe(6)
    for (const signer of signers) expect(await registeredOnNode(request, signer!), 'device key registered on node').toBe(true)
    expect(owner.spryPosts.get('/v1/pairings/claim') ?? 0).toBe(1)
    expect(owner.spryPosts.get('/v1/grants') ?? 0).toBeGreaterThanOrEqual(1)
    expect(owner.spryPosts.get('/v1/grants/devices') ?? 0).toBeGreaterThanOrEqual(1)

    const stats = await fixtureStats(request)
    expect(stats.nodeBinarySha256).toMatch(/^[a-f0-9]{64}$/)
    expect(stats.distinctClaimSigners).toBe(1)
    expect(stats.distinctGrantSigners).toBe(1)
    expect(stats.distinctCredentialSigners).toBe(6)
    expect(stats.sealed).toBe(true)
    for (const key of ['cookies', 'referrer', 'query']) expect(stats[key], key).toBe(false)
    if (process.env.E2E_SPRY_CONNECT_PORT) expect(stats.tunnels).toBeGreaterThanOrEqual(30)

    const leakedToken = await savedToken(guests[0]!.page)
    expect(leakedToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const leakStatus = (await (await request.post(`${FACADE}/fixture/leak`, { data: { token: leakedToken } })).json()).status as number
    expect(leakStatus, 'leaked room token must be refused').toBe(403)

    // Per-guest isolation: no guest inherits the owner's pairing or carries
    // this room's relay grant into an unrelated room.
    await Promise.all(guests.map(async (guest, index) => {
      const who = names[index + 1]!
      expect(await stored(guest.page, 'kithmoot.spry-pairing.v1'), `${who} pairing`).toBeNull()
      expect(await stored(guest.page, 'kithmoot.call-relay.v1'), `${who} relay settings`).toBeNull()
      expect(JSON.parse(await stored(guest.page, 'kithmoot.spry-consent.v1') ?? '[]'), `${who} relay consent`).toHaveLength(1)
      expect(guest.spryPosts.get('/v1/credentials') ?? 0, `${who} credential requests`).toBeGreaterThanOrEqual(1)
      expect(guest.spryPosts.get('/v1/grants') ?? 0, `${who} grant requests`).toBe(0)
      expect(guest.spryPosts.get('/v1/pairings/claim') ?? 0, `${who} pairing claims`).toBe(0)
      expect(guest.spryPosts.get('/v1/grants/devices') ?? 0, `${who} device registrations`).toBe(0)
      const token = await savedToken(guest.page)
      expect(token, `${who} room token`).toMatch(/^[A-Za-z0-9_-]{43}$/)
      const credsBefore = guest.spryPosts.get('/v1/credentials') ?? 0
      await guest.page.goto('about:blank')
      const unrelated = await createRoom(guest.page, baseURL!, undefined, who)
      expect(unrelated).not.toBe(link)
      expect(Buffer.from(unrelated.split('#')[1]!, 'base64url').toString()).not.toContain(token!)
      await guest.page.locator('#callToggle:visible').click()
      await expect(guest.page.locator('#status'), `${who} unrelated room must refuse relay-only call`).toContainText(RELAY_ONLY_NO_RELAY, { timeout: 30_000 })
      expect(await guest.page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length), `${who} no peer connections in unrelated room`).toBe(0)
      expect(guest.spryPosts.get('/v1/credentials') ?? 0, `${who} no Spry contact from unrelated room`).toBe(credsBefore)
      expect(guest.spryPosts.get('/v1/grants') ?? 0, `${who} no grants in unrelated room`).toBe(0)
      expect(await stored(guest.page, 'kithmoot.spry-pairing.v1'), `${who} remains unpaired`).toBeNull()
    }))
    for (const d of participants) expect(d.denied).toEqual([])

    const summary = {
      participants: participants.length,
      directedPaths: sixPaths.flat().length,
      pathsDuringShare: sharePaths.flat().length,
      distinctPeersPerDevice: sixPaths.map(rows => new Set(rows.map(row => row.peer)).size),
      screenRecipients: guests.length,
      advancingVideoStreamsPerRecipient: recipientVideoStreams,
      hideMyIp: true,
      fleetwingAllSigned: true,
      existingRoomPairedAfterChat: true,
      lateJoinerIndex: 6,
      retainedChatVerified: true,
      guestsIsolated: guests.length,
      relayOnly: true,
      selectedPair: 'relay/relay',
      transport: 'tls',
      distinctCredentialSigners: stats.distinctCredentialSigners,
      distinctUsernames: logins.size,
      sealed: stats.sealed,
      leakedTokenStatus: leakStatus,
      tunnels: stats.tunnels, peakTunnels: stats.peakTunnels,
      timingMs: { fiveReadyMs, lateJoinMs, shareVisibleMs, shareMediaMs, totalMs: Date.now() - testStart },
      nodeBinarySha256: stats.nodeBinarySha256,
      relayBinarySha256: stats.relayBinarySha256,
      externalRequests: participants.flatMap(d => d.denied),
      separateNetworks: false,
      publicPkiQualified: false,
      physicalDevices: false,
    }
    if (process.env.E2E_CALL_TRACE) await reportCallRoutes(participants.map(d => d.page))
    console.log('Six-publisher Spry TLS summary', JSON.stringify({
      participants: summary.participants, directedPaths: summary.directedPaths, pathsDuringShare: summary.pathsDuringShare,
      screenRecipients: summary.screenRecipients, guestsIsolated: summary.guestsIsolated, tunnels: summary.tunnels, peakTunnels: summary.peakTunnels, timingMs: summary.timingMs,
    }))
    await test.info().attach('private-group-six', { contentType: 'application/json', body: JSON.stringify(summary, null, 2) })
  } catch (error) {
    await reportCallRoutes(participants.map(d => d.page))
    await reportCallMedia(participants.map(d => d.page))
    throw error
  } finally { await Promise.all(participants.map(d => d.context.close())) }
})

const groupModes = ['default', 'signed host']
// The long check runs on an all-signed call unless a run names another mode,
// such as the ordinary default profile across the same login lifetimes.
const sustainMode = process.env.E2E_SPRY_GROUP_SUSTAIN ?? 'all signed'
if (![...groupModes, 'all signed'].includes(sustainMode)) throw Error('Unknown group mode to sustain')
if (groupMinutes && !groupModes.includes(sustainMode)) groupModes.push(sustainMode)

// The browser launch policy blocks direct UDP for every participant. Leave
// Hide my IP at its ordinary default so this also exercises direct-to-relay
// recovery, including the signed fixed-slot call path.
for (const mode of groupModes) for (const existing of [false, true]) test(`private group call in a ${existing ? 'saved' : 'new'} room works on restricted networks (${mode})`, async ({ browser, baseURL, request }) => {
  const signed = mode !== 'default'
  const all = mode === 'all signed'
  const sustain = groupMinutes > 0 && mode === sustainMode
  if (sustain) test.setTimeout(240_000 + groupMinutes * 60_000)
  const [owner, guest, third] = await Promise.all([
    device(browser, baseURL!, false, { ...(signed ? SIGNED : {}), ...(existing ? OWN_SERVER_STORE : {}) }),
    device(browser, baseURL!, false, all ? SIGNED : {}),
    device(browser, baseURL!, false, { ...(all ? SIGNED : {}), ...(existing ? OWN_SERVER_STORE : {}) }),
  ])
  const participants = [owner, guest, third]
  await Promise.all(participants.map(d => d.page.addInitScript(observeCallRoutes)))
  const send = async (sender: Page, text: string) => {
    await sender.locator('#chatInput').fill(text)
    await sender.locator('#chatInput').press('Enter')
  }
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    if (!existing) await pairThisBrowser(owner.page, baseURL!, request)
    const link = await createRoom(owner.page, baseURL!)
    await open(guest.page, link, 'Rowan')
    await join(guest.page)
    if (existing) {
      await send(guest.page, 'Before pairing')
      await expect(owner.page.locator('#chatLog')).toContainText('Before pairing')
      if (signed) {
        // Adopt the pairing in a running session, keeping this visit.
        await pairInOpenRoom(owner.page, request)
      } else {
        // Pair elsewhere, then return through the original invitation.
        await owner.page.goto('about:blank')
        await pairThisBrowser(owner.page, baseURL!, request)
        await open(owner.page, link, 'Ada')
        await join(owner.page)
      }
      await expect(owner.page.locator('#chatLog')).toContainText('Before pairing')
    }
    // A new participant uses the original invitation even after the room
    // gained a relay. A saved device login must stay entirely local.
    await open(third.page, link, 'Cleo')
    await join(third.page)
    const start = Date.now()
    await turnOnMedia(owner.page)
    await turnOnMedia(guest.page)
    await turnOnMedia(third.page)
    const paths = await Promise.all(participants.map(d => movingRelayedMedia(d.page, 2, 20_000)))
    const elapsed = Date.now() - start
    for (const d of participants) {
      expect(await d.page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
        .filter(pc => pc.connectionState === 'connected').map(pc => pc.getConfiguration().bundlePolicy))).toEqual(['max-bundle', 'max-bundle'])
    }
    for (const row of paths.flat()) {
      expect([row.local, row.remote, row.protocol]).toEqual(['relay', 'relay', tlsOnly ? 'tls' : 'tcp'])
      expect(row.url).toMatch(TURN_URL)
      if (process.env.E2E_SPRY_CONNECT_PORT) {
        // The same answer includes options which a restrictive network refuses.
        const urls = row.servers.flatMap(server => server.urls)
        expect(urls).toContain(`turn:${HOST}:3478?transport=tcp`)
        expect(urls).toContain(`turn:${HOST}:3478?transport=udp`)
      }
    }
    await send(third.page, 'During the call')
    for (const { page } of [owner, guest]) await expect(page.locator('#chatLog')).toContainText('During the call')
    await owner.page.locator('#toggleScreen').click()
    await Promise.all([guest, third].map(async ({ page }) => {
      const screen = page.locator('video.screenPreview').first()
      await expect(screen).toBeVisible({ timeout: 20_000 })
      // Read the green stripe in the received test presentation.
      await expect.poll(() => screen.evaluate((video: HTMLVideoElement) => {
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(video, 0, 0, 64, 36)
        const [red, green] = ctx.getImageData(62, 18, 1, 1).data
        return green! - red!
      }), { timeout: 15_000 }).toBeGreaterThan(65)
    }))
    await Promise.all(participants.map(d => movingRelayedMedia(d.page, 2, 15_000)))
    if (sustain) await sustainGroup(participants, groupMinutes)
    if (signed) for (const d of participants) {
      // Both host links have to keep protection on all four slots,
      // including the screen. Guests can still use ordinary media together.
      const protectedLinks = await d.page.evaluate(() =>
        (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.filter(pc => {
          const slots = pc.getTransceivers()
          return pc.connectionState === 'connected' && slots.length === 4 &&
            slots.every(t => t.sender.transform && t.receiver.transform)
        }).length)
      expect(protectedLinks).toBeGreaterThanOrEqual(all || d === owner ? 2 : 1)
      await signedMediaDetails(d.page, 'Received signed media')
    }
    await owner.page.locator('#toggleScreen').click()
    for (const d of participants) {
      expect(await registeredOnNode(request, credentialSigner(d)!)).toBe(true)
      expect(d.denied).toEqual([])
    }
    for (const { page, spryPosts } of [guest, third]) {
      expect(await stored(page, 'kithmoot.spry-pairing.v1')).toBeNull()
      expect(spryPosts.get('/v1/grants') ?? 0).toBe(0)
    }
    expect(await stored(guest.page, 'kithmoot.call-relay.v1')).toBeNull()
    if (existing) for (const { page } of [owner, third]) expect(await stored(page, 'kithmoot.call-relay.v1')).toBe(OWN_SERVER_STORE['kithmoot.call-relay.v1'])
    const stats = await fixtureStats(request)
    expect(stats.distinctCredentialSigners).toBe(3)
    if (process.env.E2E_SPRY_CONNECT_PORT) expect(stats.tunnels).toBeGreaterThanOrEqual(6)
    expect(stats.sealed).toBe(true)
    const token = await savedToken(guest.page)
    expect(token).toBeTruthy()
    const before = guest.spryPosts.get('/v1/credentials')
    // Close this visit and create another room from the very same profile.
    await guest.page.goto('about:blank')
    const unrelated = await createRoom(guest.page, baseURL!, undefined, 'Rowan')
    expect(unrelated).not.toBe(link)
    const newcomer = await device(browser, baseURL!, false)
    try {
      await open(newcomer.page, unrelated, 'Sam')
      await join(newcomer.page)
      await turnOnMedia(guest.page)
      await send(newcomer.page, 'Another room')
      await expect(guest.page.locator('#chatLog')).toContainText('Another room', { timeout: 20_000 })
      expect(guest.spryPosts.get('/v1/credentials')).toBe(before)
      expect(await savedToken(newcomer.page)).toBeUndefined()
      expect((await iceServersOf(guest.page)).flatMap(s => s.urls).some(url => TURN_URL.test(url))).toBe(false)
      expect(Buffer.from(unrelated.split('#')[1]!, 'base64url').toString()).not.toContain(token)
    } finally { await newcomer.context.close() }
    await test.info().attach('private-group', { contentType: 'application/json', body: JSON.stringify({
      existing, signed, all, elapsed, paths: paths.flat().length, devices: stats.distinctCredentialSigners,
      transport: tlsOnly ? 'tls' : 'tcp', screenReceivers: 2, independentNetworks: false,
    }) })
  } catch (error) {
    await reportCallRoutes(participants.map(d => d.page))
    throw error
  } finally { await Promise.all(participants.map(d => d.context.close())) }
})

async function expectReceivedScreenStripe(page: Page) {
  const screen = page.locator('video.screenPreview').first()
  await expect(screen).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => screen.evaluate((video: HTMLVideoElement) => {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(video, 0, 0, 64, 36)
    const [red, green] = ctx.getImageData(62, 18, 1, 1).data
    return green! - red!
  }), { timeout: 15_000 }).toBeGreaterThan(65)
}

test('late-arriving host in an existing room connects waiting guest with screen share and no sealed-grant 403s', async ({ browser, baseURL, request }) => {
  const owner = await device(browser, baseURL!, false, { ...SIGNED, ...OWN_SERVER_STORE })
  const guest = await device(browser, baseURL!, false)
  const guest403s: number[] = []
  guest.page.on('response', response => {
    if (response.url() === ENDPOINT + '/v1/credentials' && response.status() === 403) guest403s.push(403)
  })
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    const link = await createRoom(owner.page, baseURL!)
    await open(guest.page, link, 'Rowan')
    await join(guest.page)
    await guest.page.locator('#chatInput').fill('Waiting before host')
    await guest.page.locator('#chatInput').press('Enter')
    await expect(owner.page.locator('#chatLog')).toContainText('Waiting before host')
    // Guest begins calling while the creator is away and unpaired.
    await owner.page.goto('about:blank')
    await turnOnMedia(guest.page)
    await expect.poll(() => guest.page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length), { timeout: 20_000 }).toBe(0)

    // Creator pairs Spry, reopens the existing room, and starts calling: waiting guest is registered before publish.
    await pairThisBrowser(owner.page, baseURL!, request)
    await open(owner.page, link, 'Ada')
    await join(owner.page)
    await expect(owner.page.locator('#chatLog')).toContainText('Waiting before host')
    await turnOnMedia(owner.page)

    const [ownerRows, guestRows] = await Promise.all([movingRelayedMedia(owner.page, 1, 30_000), movingRelayedMedia(guest.page, 1, 30_000)])
    for (const row of [...ownerRows, ...guestRows]) expect([row.local, row.remote, row.protocol]).toEqual(['relay', 'relay', tlsOnly ? 'tls' : 'tcp'])

    // Guest shares screen back to the host over the sealed private relay.
    await guest.page.locator('#toggleScreen').click()
    await expectReceivedScreenStripe(owner.page)
    await Promise.all([movingRelayedMedia(owner.page, 1, 15_000), movingRelayedMedia(guest.page, 1, 15_000)])
    await guest.page.locator('#toggleScreen').click()

    expect(guest403s).toEqual([])
    expect(await registeredOnNode(request, credentialSigner(guest)!)).toBe(true)
    expect((await fixtureStats(request)).sealed).toBe(true)
    expect([...owner.denied, ...guest.denied]).toEqual([])
  } catch (error) {
    await reportCallRoutes([owner.page, guest.page])
    await reportCallMedia([owner.page, guest.page])
    throw error
  } finally { await Promise.all([owner, guest].map(d => d.context.close())) }
})

test('guest joining a paired new room connects and shares screen on the sealed grant', async ({ browser, baseURL, request }) => {
  const owner = await device(browser, baseURL!, false, SIGNED)
  const guest = await device(browser, baseURL!, false)
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    await pairThisBrowser(owner.page, baseURL!, request)
    const link = await createRoom(owner.page, baseURL!)
    await turnOnMedia(owner.page)
    await open(guest.page, link, 'Rowan')
    await join(guest.page)
    await turnOnMedia(guest.page)

    const [ownerRows, guestRows] = await Promise.all([movingRelayedMedia(owner.page, 1, 30_000), movingRelayedMedia(guest.page, 1, 30_000)])
    for (const row of [...ownerRows, ...guestRows]) expect([row.local, row.remote, row.protocol]).toEqual(['relay', 'relay', tlsOnly ? 'tls' : 'tcp'])

    await guest.page.locator('#toggleScreen').click()
    await expectReceivedScreenStripe(owner.page)
    await guest.page.locator('#toggleScreen').click()

    expect(await stored(guest.page, 'kithmoot.spry-pairing.v1')).toBeNull()
    expect(await registeredOnNode(request, credentialSigner(guest)!)).toBe(true)
    expect((await fixtureStats(request)).sealed).toBe(true)
    expect([...owner.denied, ...guest.denied]).toEqual([])
  } catch (error) {
    await reportCallRoutes([owner.page, guest.page])
    await reportCallMedia([owner.page, guest.page])
    throw error
  } finally { await Promise.all([owner, guest].map(d => d.context.close())) }
})

// This opt-in test uses the Android app's invitation reader and room relay
// broker. The test certificate pins the local operator. The emulator
// starts from the ordinary invitation without a pairing, grant or login.
for (const scenario of ['new', 'saved', 'stalled', 'group']) test(`Android guest uses the original invitation in a ${scenario} room`, async ({ browser, baseURL, request }) => {
  const existing = scenario !== 'new'
  const longChat = process.env.E2E_SPRY_LONG_CHAT === '1' && (scenario === 'new' || scenario === 'saved')
  const late = scenario === 'stalled'
  const serial = process.env.E2E_SPRY_EMULATOR
  test.skip(!serial, 'needs an isolated AOSP emulator with synthetic cameras')
  test.setTimeout(280_000)
  expect(serial).toMatch(/^emulator-\d+$/)
  expect(process.env.E2E_SPRY_PUBLIC).toBeUndefined()
  expect(ENDPOINT).toBe('https://node.example')
  expect(testRelays()).toEqual([TEST_RELAY_WS])
  const app = 'dev.forgesworn.kithmoot'
  const target = ['-s', serial!]
  const adb = (...args: string[]) => execFileSync('adb', [...target, ...args], { encoding: 'utf8', timeout: 30_000 }).trim()
  expect(adb('shell', 'getprop', 'ro.kernel.qemu')).toBe('1')
  expect(adb('shell', 'pm', 'list', 'packages', 'com.google.android.gms')).toBe('')
  expect(adb('shell', 'pm', 'path', app + '.test')).toMatch(/^package:/)
  const owner = await device(browser, baseURL!, late, { ...SIGNED, ...(late ? OWN_SERVER_STORE : {}) })
  const other = scenario === 'group' ? await device(browser, baseURL!, false, SIGNED) : undefined
  const participants = other ? [owner, other] : [owner]
  const page = owner.page
  let port: string | undefined
  try {
    expect((await request.post(`${FACADE}/fixture/reset`)).ok()).toBe(true)
    if (!existing) await pairThisBrowser(page, baseURL!, request)
    const link = await createRoom(page, baseURL!)
    if (existing && !late) {
      const address = page.url()
      await pairThisBrowser(page, baseURL!, request)
      expect(page.url()).toBe(address)
    }
    await turnOnMedia(page)
    if (other) {
      await open(other.page, link, 'Cleo')
      await join(other.page)
      await turnOnMedia(other.page)
      await Promise.all(participants.map(d => movingRelayedMedia(d.page, 1)))
    }
    const { certificate } = await (await request.post(`${FACADE}/fixture/certificate`)).json()
    port = adb('reverse', '--no-rebind', 'tcp:0', 'tcp:' + new URL(TEST_RELAY_WS).port)
    expect(port).toMatch(/^\d+$/)
    const input = JSON.stringify({ link, certificate, relayPort: Number(port), httpsPort: Number(new URL(FACADE).port),
      savedFirst: existing, late, peerCount: participants.length, longChat })
    execFileSync('adb', [...target, 'shell', '-T', `run-as ${app} sh -c 'mkdir -p files && cat > files/invited-spry.json'`], { input, timeout: 20_000 })
    const native = promisify(execFile)('adb', [...target, 'shell', 'am', 'instrument', '-w', '-e', 'invitedSpry', 'true',
      '-e', 'class', app + '.media.InvitedSpryCallTest', app + '.test/androidx.test.runner.AndroidJUnitRunner'], { timeout: 180_000 }).then(({ stdout }) => {
      const progress = stdout.split(/\r?\n/).filter(line => /Invited call|Exception|Error|Failure|OK \(|InvitedSpryCallTest\.kt/.test(line)).join('\n')
      if (longChat) expect(progress).toContain('Invited call exchanged long prompts')
      expect(progress).toContain('Invited call verified media')
      expect(progress).toContain('OK (1 test)')
    })
    const web = (async () => {
      const send = async (body: string) => {
        await page.locator('#chatInput').fill(body)
        await page.locator('#chatInput').press('Enter')
      }
      if (late) {
        await expect(page.locator('#chatLog')).toContainText('Android waiting for the host', { timeout: 75_000 })
        await pairInOpenRoom(page, request)
      }
      await expect(page.locator('#chatLog')).toContainText('Android joined through the room relay', { timeout: 100_000 })
      if (longChat) {
        // A single encrypted event each way during the call. Cross a preview
        // boundary with a surrogate pair and check whitespace at both ends.
        const prompt = '  '.padEnd(479, 'x') + '🦊\n' + 'let café = "π"\n'.repeat(1_200) + 'END  \n'
        await send(prompt)
        const bubble = page.locator('#chatLog .longMessage').filter({ hasText: 'Android read the full prompt' })
        await bubble.getByRole('button', { name: 'Read more' }).click({ timeout: 30_000 })
        expect(await bubble.locator('.text').textContent()).toBe('Android read the full prompt\n' + prompt)
        await expect(page.locator('#chatLog .attachment')).toHaveCount(0)
      }
      await page.locator('#toggleScreen').click()
      await send('Sharing now')
      await Promise.all(participants.map(async ({ page }) => {
        const initial = new Map((await sample(page)).map(row => [row.peer, row]))
        // AOSP has a silent microphone. Check incoming audio traffic and
        // decoded video independently for every browser and native leg.
        await expect.poll(async () => (await sample(page)).filter(row => {
          const before = initial.get(row.peer)
          if (!before) { initial.set(row.peer, row); return false }
          return row.local === 'relay' && row.remote === 'relay' && row.protocol === 'tcp' &&
            row.audioBytes > before.audioBytes && row.frames > before.frames + 5
        }).length, { timeout: 20_000 }).toBe(participants.length)
        await signedMediaDetails(page, 'Received signed media')
        await expect(page.locator('#chatLog')).toContainText('Android receives voice, camera and screen', { timeout: 30_000 })
      }))
      if (other) await expect(other.page.locator('video.screenPreview').first()).toBeVisible()
      await send('Browser received')
    })()
    const [nativeResult, webResult] = await Promise.allSettled([native, web])
    // Android waits for the browser's last message, so a browser failure
    // also times Android out. Report the browser's own failure first.
    if (webResult.status === 'rejected') {
      if (nativeResult.status === 'rejected') console.log('Android also failed:', String(nativeResult.reason).slice(0, 2000))
      throw webResult.reason
    }
    if (nativeResult.status === 'rejected') throw nativeResult.reason
    const stats = await fixtureStats(request)
    expect(stats.distinctCredentialSigners).toBe(participants.length + 1)
    expect(stats.sealed).toBe(true)
    for (const d of participants) expect(d.denied).toEqual([])
  } finally {
    if (port && /^\d+$/.test(port)) adb('reverse', '--remove', 'tcp:' + port)
    adb('shell', 'run-as', app, 'rm', '-f', 'files/invited-spry.json')
    for (const d of participants) await d.context.close()
  }
})

// A separate, unlisted local operator. No pairing, no default mint and no
// outside service. The signed advert goes to the test relay alone.
const publicFixtureKey = generateSecretKey()
for (const signed of [false, true]) test(`an ordinary room can choose a public relay before joining or during a stalled call (${signed ? 'signed' : 'default'})`, async ({ browser, baseURL }) => {
  test.skip(process.env.E2E_SPRY_PUBLIC !== '1', 'uses the unlisted public fixture on loopback')
  expect(LOOPBACK).toContain(new URL(TEST_RELAY_WS).hostname)
  const now = Math.floor(Date.now() / 1000)
  const key = publicFixtureKey
  const loginPath = '/v1/public/credentials'
  const advert = finalizeEvent({
    kind: 31478, created_at: now,
    tags: [['d', 'spry-turn'], ['v', '1'], ['status', 'open'], ['auth', 'public'], ['expiration', String(now + 7200)]],
    content: JSON.stringify({ credentials: `https://${HOST}${loginPath}`, urls: [`turn:${HOST}:3478?transport=udp`, `turn:${HOST}:3478?transport=tcp`] }),
  }, key)
  const relay = await Relay.connect(TEST_RELAY_WS)
  try { await relay.publish(advert) } finally { relay.close() }
  const [first, second] = await Promise.all([device(browser, baseURL!), device(browser, baseURL!, false, signed ? SIGNED : {})])
  const before = first.page, after = second.page
  const choose = async (d: Device, rescue = false) => {
    const { page } = d
    await expect(page.locator('#publicRelaysNote')).toContainText('IP address')
    if (rescue) {
      await expect(page.locator('#publicRelaysOn')).toBeChecked()
      await expect(page.locator('#publicRelaysFind')).toBeHidden()
    } else {
      await expect(page.locator('#publicRelaysOn')).not.toBeChecked()
      await page.locator('#publicRelaysOn').check()
    }
    const item = page.locator('#publicRelaysList li', { hasText: HOST })
    await item.locator(`input[type="radio"][value="${getPublicKey(key)}"]`).check({ timeout: 20_000 })
    expect(d.spryPosts.size, 'no operator contact until the user checks or calls').toBe(0)
    if (rescue) {
      await expect(page.locator('#publicRelaysCheckNote')).toContainText('later calls')
      const check = page.getByRole('button', { name: 'Check and use for calls' })
      await check.focus()
      await check.press('Enter')
      await expect(page.locator('#publicRelaysStatus')).toContainText('Retrying this call', { timeout: 30_000 })
      await expect(page.locator('#publicRelaysStatus')).toContainText('later calls')
      await expect(page.locator('#settingsTitle')).toBeFocused()
      expect(d.spryPosts.get(loginPath), 'use exactly the tested login').toBe(1)
    }
    await closeSettings(page)
    if (!rescue) await turnOnMedia(page)
  }
  try {
    const link = await createRoom(before, baseURL!)
    await open(after, link, 'Rowan')
    await join(after)
    await before.locator('#callToggle').click()
    await expect(before.locator('#status')).toContainText('no usable TURN relay')
    await before.locator('#relayFindBeforeCall').click()
    // Search between calls. Do not select any operator on the second
    // device until a real call has failed to find a route.
    await openCallSettings(after, 'Public call relays')
    await expect(after.locator('#publicRelaysOn')).not.toBeChecked()
    await after.locator('#publicRelaysOn').check()
    await expect(after.locator('#publicRelaysList').getByRole('radio').first()).toBeVisible({ timeout: 20_000 })
    await closeSettings(after)
    expect(second.spryPosts.size).toBe(0)
    await choose(first)
    await turnOnMedia(after)
    await expect(after.locator('#relayFindAfterCall')).toBeVisible({ timeout: 60_000 })
    expect(second.spryPosts.size).toBe(0)
    // Keep both original tracks live through the repair. No second Join,
    // camera request or microphone click can mask an accidental hang-up.
    const capture = await after.evaluateHandle(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      return [...new Set(pcs.flatMap(pc => pc.getSenders().map(s => s.track))
        .filter((t): t is MediaStreamTrack => t?.readyState === 'live'))]
    })
    await expect(after.locator('#relayFindAfterCall')).toHaveText('Choose a public relay for this call')
    await after.locator('#relayFindAfterCall').click()
    await choose(second, true)
    await expect(after.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect(after.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    expect(await capture.evaluate(tracks => tracks.filter(t => t.readyState === 'live').map(t => t.kind).sort()))
      .toEqual(['audio', 'video'])
    await capture.dispose()
    for (const d of [first, second]) {
      const [row] = await movingRelayedMedia(d.page, 1)
      expect([row!.local, row!.remote, row!.protocol]).toEqual(['relay', 'relay', 'tcp'])
      expect(row!.url).toMatch(TURN_URL)
      expect([...d.spryPosts.keys()]).toEqual([loginPath])
      expect(d.denied).toEqual([])
      const selection = JSON.parse((await stored(d.page, 'kithmoot.public-call-relays.v1'))!)
      expect(selection.lastGood).toMatchObject({ key: getPublicKey(key), host: HOST })
      expect(JSON.stringify(selection)).not.toMatch(/credential|username|pub-/)
      if (signed) await signedMediaDetails(d.page, 'Received signed media')
    }
    await openCallSettings(before, 'Public call relays')
    await expect(before.locator('#publicRelaysPicker')).toBeHidden()
    await expect(before.locator('#publicRelaysBlocked')).toContainText('Leave the call')
    await closeSettings(before)
    if (signed) {
      await openCallSettings(after, 'Public call relays')
      await after.locator('#publicRelaysOn').uncheck()
      await expect(after.locator('#publicRelaysStatus')).toContainText('This call keeps using its relay')
      await closeSettings(after)
      await movingRelayedMedia(after, 1)
      expect(await stored(after, 'kithmoot.public-call-relays.v1')).toBeNull()
    }
    const counts = [first, second].map(d => d.spryPosts.get(loginPath) ?? 0)
    const openPublicRoutes = (page: Page) => page.evaluate(() =>
      (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.filter(pc =>
        pc.signalingState !== 'closed' && pc.getConfiguration().iceServers?.some(server => server.username?.includes(':pub-'))).length)
    for (const page of [before, after]) expect(await openPublicRoutes(page)).toBeGreaterThan(0)
    for (const page of [before, after]) await page.locator('#leaveCall').click()
    for (const page of [before, after]) {
      await expect.poll(() => openPublicRoutes(page), 'leaving releases the public route').toBe(0)
    }
    if (signed) {
      // Model the operator reaching its source-address limit. Shared VPN
      // exits can reach this limit even when no individual device has.
      await before.route(`https://${HOST}${loginPath}`, route => route.fulfill({
        status: 429, headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}',
      }))
      await before.locator('#callToggle').click()
      await expect(before.locator('#status')).toContainText('public call relay you chose is unavailable', { timeout: 15_000 })
      await expect(before.locator('#status')).toContainText('“Hide my IP address on calls” stays on')
      await expect(before.locator('#relayFindBeforeCall')).toBeVisible()
      await expect(before.locator('#deviceControls')).toBeHidden()
      await before.locator('#chatInput').fill('Still here')
      await before.locator('#chatInput').press('Enter')
      await expect(after.locator('#chatLog')).toContainText('Still here')
      return
    }
    for (const page of [before, after]) await turnOnMedia(page)
    for (const [i, d] of [first, second].entries()) {
      await movingRelayedMedia(d.page, 1)
      expect(d.spryPosts.get(loginPath)).toBeGreaterThan(counts[i]!)
      expect(d.denied).toEqual([])
    }

    // The relay login arrives before the recording prompt. A declined
    // join must release it even though the person stays in the room.
    await before.locator('#leaveCall').click()
    await expect(before.locator('#deviceControls')).toBeHidden()
    await chooseCallMore(after, 'Record call…')
    await after.locator('#actionConfirm').click()
    await expect(before.locator('#recordingBanner')).toBeVisible()
    // Stay within the fixture's real six-login source-address limit.
    // This extra credential must never be used to establish a connection.
    const expiresAt = Math.floor(Date.now() / 1000) + 3600
    await before.route(`https://${HOST}${loginPath}`, route => route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: { urls: [`turn:${HOST}:3478?transport=udp`], expiresAt,
        username: `${expiresAt}:pub-0123456789abcdef01234567`, credential: 'c2VjcmV0LXNlY3JldC1zZWNyZXQtMTI=' },
    }))
    await before.locator('#callToggle').click()
    await expect(before.locator('#actionTitle')).toHaveText('This call is being recorded')
    await before.locator('#actionCancel').click()
    await expect(before.locator('#actionDialog')).toBeHidden()
    await expect.poll(() => openPublicRoutes(before), 'a declined join releases its public route').toBe(0)
    // A second tab withdraws consent after the login is ready but while
    // the first tab is deciding whether to join a recorded call.
    await before.locator('#callToggle').click()
    await expect(before.locator('#actionTitle')).toHaveText('This call is being recorded')
    expect(await openPublicRoutes(before), 'no public route before consent').toBe(0)
    const settings = await first.context.newPage()
    await settings.goto(baseURL!)
    await openCallSettings(settings, 'Public call relays')
    await expect(settings.locator('#publicRelaysOn')).toBeChecked()
    await settings.locator('#publicRelaysOn').uncheck()
    await settings.close()
    await before.locator('#actionConfirm').click()
    await expect(before.locator('#status')).toContainText('no usable TURN relay')
    expect(await stored(before, 'kithmoot.public-call-relays.v1')).toBeNull()
    await openCallSettings(before, 'Public call relays')
    await expect(before.locator('#publicRelaysOn')).not.toBeChecked()
    await closeSettings(before)
    const attempts = first.spryPosts.get(loginPath)
    await before.locator('#callToggle').click()
    await expect(before.locator('#status')).toContainText('no usable TURN relay')
    expect(first.spryPosts.get(loginPath)).toBe(attempts)
    await expect(before.locator('#actionDialog')).toBeHidden()
    await expect(before.locator('#deviceControls')).toBeHidden()
  } finally {
    await Promise.all([first, second].map(d => d.context.close()))
  }
})

// Keep signalling and the credential service alive while the only possible
// media path is unavailable for more than one complete relay login.
if (process.env.E2E_SPRY_OUTAGE === '1') test('a six-minute TLS outage recovers without rejoining', async ({ browser, baseURL, request }) => {
  test.setTimeout(780_000)
  expect(tlsOnly && !!process.env.E2E_SPRY_CONNECT_PORT).toBe(true)
  expect(process.env.E2E_SPRY_PUBLIC).toBeUndefined()
  const a = await device(browser, baseURL!), b = await device(browser, baseURL!)
  const both = [a, b]
  const reset = async (action: string) => {
    const response = await request.post(`${FACADE}/fixture/${action}`)
    expect(response.ok()).toBe(true)
    return response.json()
  }
  const calls = () => both.map(d => d.spryPosts.get('/v1/credentials') ?? 0)
  const checkPair = async () => Promise.all(both.map(async d => {
    const [row] = await movingRelayedMedia(d.page, 1, 300_000)
    expect([row.policy, row.local, row.remote, row.protocol]).toEqual(['relay', 'relay', 'relay', 'tls'])
    expect(row.url).toMatch(TURN_URL)
  }))
  try {
    await reset('reset')
    await pairThisBrowser(a.page, baseURL!, request)
    const link = await createRoom(a.page, baseURL!)
    await turnOnMedia(a.page)
    await open(b.page, link, 'Rowan')
    await join(b.page)
    await Promise.all([answerRelayChoice(b.page, 'Ada'), turnOnMedia(b.page)])
    await checkPair()

    const previous = calls()
    const { tunnels } = await reset('pause-turn')
    expect(tunnels).toBeGreaterThan(0)
    const start = performance.now()
    console.log('Suspended the only TURN listener for 366 seconds', { tunnels, previous })
    await new Promise(resolve => setTimeout(resolve, 366_000))
    const interrupted = await Promise.all(both.map(d => sample(d.page)))
    expect(interrupted.every(rows => !rows.length)).toBe(true)
    const back = await reset('resume-turn')
    const restored = performance.now()
    expect(back.tunnels).toBe(tunnels)
    expect(back.refused).toBeGreaterThan(0)
    console.log('Restored TURN', { afterMs: Math.round(restored - start), refused: back.refused, requests: calls() })
    await checkPair()
    const recoveryMs = Math.round(performance.now() - restored)
    console.log('Both receivers have advancing audio and video over TLS again', { recoveryMs, requests: calls() })
    for (const [i, d] of both.entries()) {
      expect(calls()[i]).toBeGreaterThan(previous[i])
      expect(d.denied).toEqual([])
    }
    expect(recoveryMs).toBeLessThan(60_000)
  } finally {
    await Promise.allSettled([request.post(`${FACADE}/fixture/resume-turn`), ...both.map(d => d.context.close())])
  }
})
