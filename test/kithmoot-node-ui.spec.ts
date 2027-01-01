import { test, expect, chromium, _electron as electron, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { observeCallRoutes, reportCallRoutes } from './call-route-observer.js'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { tmpdir } from 'node:os'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure'
import { encrypt, decrypt, getConversationKey } from 'nostr-tools/nip44'
import { newDeviceContext, openCallSettings, closeSettings, openRoomDetails, openRoomInfoPage, openCall, openCallMeeting, chooseCallMore, signedMediaDetails, turnOnMedia, remotePictures, inbound, SYNTHETIC_MIC, join, openNewRoomForm, roomMenuItem, TEST_RELAY_WS } from './browser.js'
import { accountDevice, signInAccount } from './nostr-account.js'
import { nodeBrowserFixture } from './node-browser-fixture.js'
import { openRoomUrl } from './relays.js'
import { readNodeRoom, signNodeRoom, parseNodeRoomLink, encodeNodeRoomLink, longNodeRoomLink } from '@forgesworn/fold-kit/node-room'
import { create as qrSymbol } from 'qrcode'
import { RoomAgent } from '../src/agent.js'
import { WebSocket as NativeSocket } from 'ws'
import { localIdentity } from '../src/identity.js'
import { buildGrant } from '../src/group-grants.js'
import { claimKithmootNode, enrolNodeRoom, nodeCallFactory, parseKithmootNodePairingLink, postNodeGrant, queryNodeAccess } from '../src/kithmoot-node.js'
import { deriveRoom } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { roomInvitation, deriveInvitationId } from '../src/invitation.js'
import { createDeviceCredential, verifyDeviceCredential } from '../src/credential.js'
import { memoryDeviceStore, deviceKeyFor, storeKeptAdmission } from '../app/src/device-store.js'
import { prepareExistingBrowserNodeRoom, acceptExistingBrowserNodeRoom } from '../app/src/existing-node-room.js'
import { nodeAccessStore } from '../app/src/node-rooms.js'
import { openNodeDeviceAccess } from '../src/node-device-access.js'
import { NostrRelayPool } from '../src/relay-pool.js'
import { wrapEvent } from 'nostr-tools/nip59'
import { unwrapEvent } from 'nostr-tools/nip17'
import { npubEncode, nsecEncode } from 'nostr-tools/nip19'
import { NODE_VERSION } from '../src/node/kithmoot-node/version.js'
import { readPollResult } from '../app/src/veil-poll-result.js'

/** Modules across the invite QR as drawn: the finder's top row is seven
 * modules after a four-module quiet zone, so its run gives the scale. */
async function qrModules(page: Page): Promise<number> {
  return page.locator('#shareQr').evaluate((canvas: HTMLCanvasElement) => {
    const { width, height } = canvas
    if (!width || !height) return 0
    const data = canvas.getContext('2d')!.getImageData(0, 0, width, height).data
    const dark = (x: number, y: number) => data[(y * width + x) * 4]! < 128
    let start = 0
    while (start < width && !dark(start, start)) start++
    let end = start
    while (end < width && dark(end, start)) end++
    return end > start ? Math.round(width / ((end - start) / 7)) - 8 : 0
  })
}

test('new rooms default to the paired account node and synchronise admission controls', async ({ browser, baseURL }, info) => {
  const key = generateSecretKey(), owner = getPublicKey(key)
  const context = await accountDevice(browser, baseURL!, key)
  try {
    const page = await context.newPage(), enrolRequests: string[] = []
    page.on('request', request => { if (new URL(request.url()).pathname === '/node/v1/enrol') enrolRequests.push(request.url()) })
    await signInAccount(page, baseURL!)
    await openNewRoomForm(page)
    await expect(page.locator('#roomOnNodeRow')).toBeHidden()
    await expect(page.locator('#roomOnNode')).not.toBeChecked()
    await expect(page.locator('#roomAsk')).toBeEnabled()
    await page.locator('#roomAsk').check()
    await page.locator('#cancelNewRoom').click()

    // Existing pairing belongs to this account; opening the sheet must not enrol a room.
    await page.evaluate(pair => localStorage.setItem('kithmoot.node-pair.v1.' + pair.owner, JSON.stringify(pair)), {
      v: 1, owner, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()),
    })
    await openNewRoomForm(page)
    await expect(page.locator('#roomOnNodeRow')).toBeVisible()
    await expect(page.locator('#roomOnNode')).toBeChecked()
    await expect(page.locator('#roomOnNodeHint')).toBeVisible()
    await expect(page.locator('#roomAsk')).toBeDisabled()
    await expect(page.locator('#roomAsk')).not.toBeChecked()
    await expect(page.locator('#roomWhenEnds')).toBeDisabled()
    await expect(page.locator('#roomWhenEnds')).toHaveValue('destruct')
    await page.screenshot({ path: info.outputPath('paired-node-default.png') })

    await page.locator('#roomOnNode').uncheck()
    await expect(page.locator('#roomOnNodeHint')).toBeHidden()
    await expect(page.locator('#roomAsk')).toBeEnabled()
    await expect(page.locator('#roomWhenEnds')).toBeEnabled()
    await page.locator('#cancelNewRoom').click()
    await openNewRoomForm(page)
    await expect(page.locator('#roomOnNode')).toBeChecked()
    await expect(page.locator('#roomAsk')).toBeDisabled()
    await page.locator('#cancelNewRoom').click()

    await page.evaluate(owner => localStorage.removeItem('kithmoot.node-pair.v1.' + owner), owner)
    await openNewRoomForm(page)
    await expect(page.locator('#roomOnNodeRow')).toBeHidden()
    await expect(page.locator('#roomOnNode')).not.toBeChecked()
    await expect(page.locator('#roomAsk')).toBeEnabled()
    expect(enrolRequests).toEqual([])
  } finally { await context.close() }
})

for (const retainedVisitor of [false, true]) {
  test(`a hosted invite reconnects its saved account after signer failure (${retainedVisitor ? 'retained visitor' : 'no visitor'})`, async ({ browser, baseURL }) => {
    const accountKey = generateSecretKey(), account = getPublicKey(accountKey)
    const room = getPublicKey(generateSecretKey()), at = Math.floor(Date.now() / 1000)
    const link = encodeNodeRoomLink(baseURL!, signNodeRoom({ authoritySk: generateSecretKey(), room,
      origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), endsAt: at + 3600, now: at }), at)
    let failRestore = false, restoreAttempted = false
    let requestedCredential: Event | undefined
    const context = await accountDevice(browser, baseURL!, accountKey, true, async () => {
      if (failRestore) { restoreAttempted = true; throw Error('The saved signer is temporarily unavailable') }
    }, undefined, {
      encrypt: async (peer, text) => encrypt(text, getConversationKey(accountKey, peer)),
      sign: async template => {
        const event = finalizeEvent(template, accountKey)
        if (template.tags.some(tag => tag[0] === 'd' && tag[1] === room)
          && template.tags.some(tag => tag[0] === 'device')) requestedCredential = event
        return event
      },
    })
    try {
      const page = await context.newPage()
      await signInAccount(page, baseURL!)
      const visitor = retainedVisitor ? Buffer.from(generateSecretKey()).toString('hex') : null
      await page.evaluate(value => {
        if (value) localStorage.setItem('kithmoot.participant', value)
        else localStorage.removeItem('kithmoot.participant')
      }, visitor)
      failRestore = true
      await page.goto('about:blank'); await page.goto(link)
      await expect.poll(() => restoreAttempted).toBe(true)
      const reconnect = page.getByRole('button', { name: /Browser extension/ })
      const ask = page.getByRole('button', { name: 'Ask to join', exact: true })
      await expect(reconnect.or(ask)).toBeVisible()
      expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBe(visitor)
      await expect(reconnect).toBeVisible()
      await expect(ask).toBeHidden()
      expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('kithmoot.node-device.v1.')))).toEqual([])

      if (retainedVisitor) {
        await page.locator('dialog[open] button[data-choice="cancel"]').click()
        await expect(page.locator('#retryArrival')).toBeVisible()
        await expect(ask).toBeHidden()
        expect(requestedCredential).toBeUndefined()
        expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBe(visitor)
        await page.locator('#retryArrival').click()
        await expect(reconnect).toBeVisible()
      }
      failRestore = false
      await reconnect.click()
      await expect(ask).toBeVisible()
      await ask.click()
      await expect.poll(() => requestedCredential?.pubkey).toBe(account)
      const proof = verifyDeviceCredential(requestedCredential!, { roomId: room, now: Math.floor(Date.now() / 1000) })
      expect(proof.ok && proof.participant).toBe(account)
      await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('kithmoot.node-device.v1.'))))
        .toEqual([`kithmoot.node-device.v1.${account}.${room}`])
      expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBe(visitor)
      expect(await page.evaluate(() => localStorage.getItem('kithmoot.last-nostr-account'))).toBe(account)
    } finally { await context.close() }
  })
}


test('a saved activated node route waits for account restoration and never falls back to ordinary room relays', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name !== 'chromium', 'one real browser is enough for this startup routing regression')
  const at = Math.floor(Date.now() / 1000), accountKey = generateSecretKey(), owner = localIdentity(accountKey)
  const secret = generateSecretKey(), authoritySk = generateSecretKey(), deviceSk = generateSecretKey()
  const roomId = deriveRoom(secret).roomId, authority = getPublicKey(authoritySk)
  const invitation = roomInvitation(generateSecretKey(), authority, true)
  const relay = new URL('/__test-relay', baseURL!); relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { invitation, relays: [relay.href], iceUrls: [] })
  const credential = await createDeviceCredential({ identity: owner, devicePubkey: getPublicKey(deviceSk), roomId,
    now: () => at, expiresAt: at + 3600 })
  const source = { authority, authoritySk, secret, deviceSk, credential, participant: owner.pubkey,
    epoch: 0, destruct: false, startsAt: at, link, name: 'Retained node route', removed: [],
    devices: [{ device: getPublicKey(deviceSk), participant: owner.pubkey, credential }] }
  // Create genuine signed custody with the production adapters. Only the
  // enrolment/grant acknowledgements are synthetic; there is no live node.
  const prepared = await prepareExistingBrowserNodeRoom(memoryDeviceStore(), {
    v: 1, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), owner: owner.pubkey,
  }, owner, source, { now: () => at, fetcher: (async (url: string | URL | Request) => new Response(
    JSON.stringify(String(url).endsWith('/node/v1/enrol') ? { enrolled: true } : { accepted: true }),
    { headers: { 'content-type': 'application/json' } },
  )) as typeof fetch })
  const store = memoryDeviceStore()
  deviceKeyFor(store, roomId, at, () => deviceSk)
  // This browser is a retained member, not the original invitation owner.
  acceptExistingBrowserNodeRoom(store, prepared.state.node, { ...source, authoritySk: undefined }, prepared.state.grant!, at, true)
  storeKeptAdmission(store, deriveInvitationId(invitation), { secret, persistent: true, epoch: 0 }, at)
  let restoring = false, gate = Promise.resolve(), release = () => {}
  const context = await accountDevice(browser, baseURL!, accountKey, true, async () => { restoring = true; await gate })
  const nodePaths: string[] = [], nodeSigners: string[] = []
  await context.route('https://node.example/**', async route => {
    const headers = { 'Access-Control-Allow-Origin': new URL(baseURL!).origin,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' }
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return }
    nodePaths.push(new URL(route.request().url()).pathname)
    const auth = route.request().headers().authorization
    if (auth?.startsWith('Nostr ')) nodeSigners.push(JSON.parse(Buffer.from(auth.slice(6), 'base64').toString()).pubkey)
    await route.fulfill({ status: 403, contentType: 'application/json', headers, body: '{}' })
  })
  await context.addInitScript(tags => {
    const win = window as typeof window & { __savedNodeOrdinaryFrames: number }
    win.__savedNodeOrdinaryFrames = 0
    const Native = window.WebSocket
    window.WebSocket = class extends Native {
      override send(data: Parameters<WebSocket['send']>[0]) {
        if (typeof data === 'string') try {
          const frame = JSON.parse(data)
          const filters = frame[0] === 'REQ' ? frame.slice(2) : []
          if (filters.some((filter: Record<string, unknown>) => Array.isArray(filter['#d']) && filter['#d'].some(tag => tags.includes(String(tag))))) win.__savedNodeOrdinaryFrames++
          if (frame[0] === 'EVENT' && frame[1]?.tags?.some((tag: string[]) => tag[0] === 'd' && tags.includes(tag[1]!))) win.__savedNodeOrdinaryFrames++
        } catch { /* Non-room frames are unrelated to this routing check. */ }
        super.send(data)
      }
    }
  }, [roomId, deriveInvitationId(invitation)])
  const page = await context.newPage()
  const roomFrames = () => page.evaluate(() => (window as unknown as { __savedNodeOrdinaryFrames: number }).__savedNodeOrdinaryFrames)
  try {
    await signInAccount(page, baseURL!)
    await page.evaluate(entries => { for (const [key, value] of entries) localStorage.setItem(key!, value!) }, store.keys().map(key => [key, store.get(key)]))
    restoring = false; gate = new Promise<void>(resolve => { release = resolve })
    await page.goto('about:blank'); await page.goto(link)
    await expect.poll(() => restoring).toBe(true)
    await expect(page.locator('#join')).toBeVisible()
    await page.locator('#join').click()
    await expect(page.locator('#status')).toContainText('Reconnecting your sign-in')
    // Give an incorrectly eager ordinary lookup time to reach its socket
    // while the account is deliberately still waiting on the signer.
    await page.waitForTimeout(300)
    expect(nodePaths).toEqual([])
    expect(await roomFrames(), 'ordinary invitation/room traffic must wait for the saved identity').toBe(0)
    release()
    await expect.poll(() => nodePaths).toEqual(['/node/v1/access'])
    await expect(page.locator('#status')).toContainText('Your KithMoot node refused this request.')
    await expect(page.locator('#chatInput')).toBeHidden()
    expect(nodeSigners).toEqual([getPublicKey(deviceSk)])
    expect(await roomFrames(), 'a refused private node must not fall back to ordinary room relays').toBe(0)
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBeNull()
    const keys = await page.evaluate(({ room, participant }) => ({
      original: JSON.parse(localStorage.getItem('kithmoot.device.' + room)!).sk,
      node: localStorage.getItem('kithmoot.node-device.v1.' + participant + '.' + room),
    }), { room: roomId, participant: owner.pubkey })
    expect(keys).toEqual({ original: Buffer.from(deviceSk).toString('hex'), node: Buffer.from(deviceSk).toString('hex') })
    await info.attach('saved-node-route-refusal', { contentType: 'application/json', body: JSON.stringify({
      delayedAccountRestore: true, persistentMemberInvitation: true, nodePaths, ordinaryRoomFrames: await roomFrames(),
      privateNodeRefused: true, ordinaryRoomOpened: false, deviceKeyPreserved: true, visitorKeyCreated: false,
      realNodeOrMediaProof: false,
    }) })
  } finally { release(); await context.close() }
})

test('a returning owner recovers an expired grant on a direct node link while a member gets an expiry diagnosis', async ({ browser, baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY || browserName !== 'chromium', 'requires the private native room relay')
  test.setTimeout(180_000)
  const turnPorts = { udpTcp: 34790, tls: 53499 }
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts })
  const contexts: BrowserContext[] = [], log: string[] = []
  try {
    const day = 86400, at = Math.floor(Date.now() / 1000) - 51 * day
    const secret = generateSecretKey(), authoritySk = generateSecretKey(), authority = getPublicKey(authoritySk)
    const room = deriveRoom(secret).roomId, ownerKey = generateSecretKey()
    const { serviceKey } = await (await fetch(fixture.desk + '/node/v1/info')).json() as { serviceKey: string }
    const node = readNodeRoom(signNodeRoom({ authoritySk, room, serviceKey, origin: 'https://node.example',
      existing: { destruct: false }, turnPorts, now: at }), at)!
    fixture.ledger.setMeta('owner', getPublicKey(ownerKey))
    fixture.ledger.enrol({ room, authority, inviter: authority, existing: true })
    // A third device still has access. It must remain untouched throughout
    // recovery and be able to exchange chat with the returning owner.
    const peerKey = generateSecretKey(), peerSk = generateSecretKey(), peerStore = memoryDeviceStore()
    const peer = localIdentity(peerKey), peerDevice = getPublicKey(peerSk), since = Math.floor(Date.now() / 1000) - 5
    const peerPass = await createDeviceCredential({ identity: peer, devicePubkey: peerDevice, roomId: room, now: () => since, expiresAt: since + 3600 })
    const peerGrant = buildGrant({ authoritySk, roomId: room, device: peerDevice, server: 'node.example',
      scopes: ['turn', 'relay-read', 'relay-write'], grantId: '33'.repeat(16), createdAt: since, expiration: since + 30 * day })
    fixture.ledger.apply(peerGrant)
    acceptExistingBrowserNodeRoom(peerStore, node, { authority, secret, deviceSk: peerSk, credential: peerPass, participant: peer.pubkey,
      epoch: 0, destruct: false, startsAt: at, removed: [], devices: [], link: baseURL! + '#original' }, peerGrant, since, false)
    await fixture.supervisor.tick()
    const open = async (store: ReturnType<typeof memoryDeviceStore>, key: Uint8Array, label: string) => {
      const page = await ownerSyncDevice(browser, baseURL!, fixture, key, contexts, label, log)
      await page.evaluate(entries => { for (const [key, value] of entries) localStorage.setItem(key!, value!) }, store.keys().map(k => [k, store.get(k)]))
      const link = new URL(encodeNodeRoomLink(baseURL!, node.event, at))
      link.searchParams.set('reopen', '1')
      await page.goto(link.href)
      await join(page)
      return { page, link }
    }
    for (const owner of [false, true]) {
      const key = owner ? ownerKey : generateSecretKey(), identity = localIdentity(key), deviceSk = generateSecretKey()
      const device = localIdentity(deviceSk), grantId = (owner ? '31' : '32').repeat(16), store = memoryDeviceStore()
      const signed = (createdAt: number) => buildGrant({ authoritySk, roomId: room, device: device.pubkey, server: 'node.example',
        scopes: ['turn', 'relay-read', 'relay-write'], grantId, createdAt, expiration: createdAt + 30 * day })
      const credential = await createDeviceCredential({ identity, devicePubkey: device.pubkey, roomId: room, now: () => at, expiresAt: at + 3600 })
      const original = signed(at)
      // A signed destination was opened directly before the history copy
      // finished. The keeper that issued the first two grants is offline.
      acceptExistingBrowserNodeRoom(store, node, { authority, authoritySk: owner ? authoritySk : undefined, secret, deviceSk, credential,
        participant: identity.pubkey, epoch: 0, destruct: false, startsAt: at, members: [peer.pubkey], removed: [], devices: [],
        link: baseURL! + '#original' }, original, at, false)
      const access = await openNodeDeviceAccess(node, device, original, nodeAccessStore(store, identity.pubkey, room), { now: () => at + 20 * day })
      try { await access.observe(signed(at + 20 * day)) } finally { access.close() }
      const { page, link } = await open(store, key, owner ? 'owner' : 'member')
      if (!owner) {
        await expect(page.locator('#status')).toContainText('access to the room node expired')
        await page.locator('#failureDiagnostics').click()
        const dialog = page.locator('#diagnostics')
        await expect(dialog).toContainText('access to the room node expired')
        await page.evaluate(() => {
          Object.defineProperty(navigator.clipboard, 'write', { configurable: true, value: undefined })
          Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text: string) => {
            (window as unknown as { copied: string }).copied = text
          } })
        })
        await dialog.getByRole('button', { name: 'Copy detailed diagnostics' }).click()
        await expect(dialog.getByRole('status')).toContainText('Copied.')
        const report = await page.evaluate(() => (window as unknown as { copied: string }).copied)
        expect(report).toContain('DEVICE_ACCESS_EXPIRED')
        expect(report).toContain('access to the room node expired')
        expect(report).not.toMatch(/Nothing stands out|ROOM_OPEN_FAILED|request\.\./)
        expect(fixture.ledger.active()).toMatchObject([{ event: { id: peerGrant.id } }])
        expect(log.some(line => line.includes('POST /groups/v1/events'))).toBe(false)
      } else {
        await expect(page.locator('#chatInput')).toBeVisible({ timeout: 60_000 })
        expect(fixture.ledger.active().find(g => g.device === device.pubkey)).toMatchObject({ grantId, roomId: room })
        expect(log.filter(line => line.includes('POST /groups/v1/events'))).toEqual(['owner POST /groups/v1/events 200'])
        expect(log.some(line => line.startsWith('owner POST /node/v1/access 403'))).toBe(true)
        expect(log.some(line => line === 'owner POST /node/v1/access 200')).toBe(true)
        link.searchParams.set('reopen', '2')
        await page.goto(link.href)
        await join(page)
        await expect(page.locator('#chatInput')).toBeVisible({ timeout: 60_000 })
        const { page: member } = await open(peerStore, peerKey, 'peer')
        await expect(member.locator('#chatInput')).toBeVisible({ timeout: 60_000 })
        for (const [from, to, message] of [[page, member, 'From the returning owner'], [member, page, 'Back to the owner']] as const) {
          await from.locator('#chatInput').fill(message)
          await from.locator('#chatInput').press('Enter')
          await expect(to.locator('#chatLog')).toContainText(message, { timeout: 30_000 })
        }
        expect(fixture.ledger.active()).toHaveLength(2)
        expect(fixture.ledger.active().find(g => g.device === peerDevice)?.event.id).toBe(peerGrant.id)
        expect(log.filter(line => line.includes('POST /groups/v1/events'))).toHaveLength(1)
      }
      await page.context().close()
    }
  } finally {
    await Promise.all(contexts.map(context => context.close()))
    await fixture.close()
  }
})

test('a paired owner admits a guest without typing, exchanges chat and moving call media and closes the node room', async ({ baseURL, browserName }, info) => {
  test.skip(!process.env.E2E_NODE_SPRY_BINARY || !process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked Spry and private Shelter candidate executables')
  test.skip(browserName !== 'chromium', 'native node media qualification uses Chromium')
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { turnPorts: { udpTcp: 34790, tls: 53499 } }), contexts: BrowserContext[] = [], requests: string[] = []
  let browser: Browser | undefined
  let failNextCredential = false
  let initialGuestFailures = 0
  try {
    // WebRTC's UDP TURN lookup ignores the host rules and this fixture serves
    // no TLS on 443, so TURN over TLS on the profile's port must trust the
    // fixture's self-signed certificate. Otherwise every call here crosses
    // three dead routes before media, which a real node does not.
    const mediaBrowser = browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-audio-output',
      '--autoplay-policy=no-user-gesture-required', '--host-resolver-rules=MAP node.example 127.0.0.1,MAP turn.node.example 127.0.0.1', '--ignore-certificate-errors'] })
    async function device(owner = false) {
      const context = await newDeviceContext(mediaBrowser, baseURL!, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 860 } }); contexts.push(context)
      await context.addInitScript(observeCallRoutes)
      if (process.env.E2E_NODE_FLEETWING === '1' || process.env.E2E_NODE_FLEETWING === (owner ? 'owner' : 'guest')) {
        await context.addInitScript(() => localStorage.setItem('kithmoot.call.fleetwing.v1', 'on'))
      }
      await context.addInitScript(SYNTHETIC_MIC)
      await context.addInitScript(() => {
        // A browser can omit the video track notification after a rapid
        // rebuild. The receiver still exists and must be recovered from the
        // connection registry, rather than leaving a permanently empty tile.
        const Base = window.RTCPeerConnection
        const peers: RTCPeerConnection[] = []
        ;(window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers = peers
        window.RTCPeerConnection = class extends Base {
          constructor(configuration?: RTCConfiguration) {
            super(configuration)
            peers.push(this)
            this.addEventListener('track', event => { if (event.track.kind === 'video') event.stopImmediatePropagation() })
          }
        }
      })
      if (owner) {
        const key = generateSecretKey()
        await context.exposeFunction('nodeTestPublicKey', () => getPublicKey(key))
        await context.exposeFunction('nodeTestSign', (value: EventTemplate) => finalizeEvent(value, key))
        await context.addInitScript(() => {
          const w = window as typeof window & { nodeTestPublicKey(): Promise<string>; nodeTestSign(value: unknown): Promise<unknown> }
          Object.defineProperty(window, 'nostr', { configurable: true, value: { getPublicKey: () => w.nodeTestPublicKey(), signEvent: (value: unknown) => w.nodeTestSign(value) } })
        })
      }
      const accountRelay = new URL('/__test-relay', baseURL!); accountRelay.protocol = 'wss:'
      await context.addInitScript(({ node, accountRelay }) => {
        const Native = window.WebSocket
        const state = window as unknown as { __nodeSockets: Array<WebSocket & { dropFrames: boolean }> }
        state.__nodeSockets = []
        window.WebSocket = class extends Native {
          dropFrames = false
          constructor(url: string | URL, protocols?: string | string[]) {
            const value = String(url)
            super(value === 'wss://node.example/events' ? node : value.startsWith('wss://') && !value.includes('localhost') ? accountRelay : value, protocols)
            if (value === 'wss://node.example/events') {
              state.__nodeSockets.push(this)
              this.addEventListener('message', event => { if (this.dropFrames) event.stopImmediatePropagation() })
            }
          }
          override send(data: Parameters<WebSocket['send']>[0]): void { if (!this.dropFrames) super.send(data) }
        }
      }, { node: fixture.websocket, accountRelay: accountRelay.href })
      await context.route('https://node.example/**', async route => {
        const path = new URL(route.request().url()).pathname; requests.push(path)
        if (!owner && path === '/node/v1/access' && initialGuestFailures === 0) {
          initialGuestFailures++
          return route.fulfill({ status: 503, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': new URL(baseURL!).origin }, body: '{}' })
        }
        if (path === '/v1/credentials' && failNextCredential) {
          failNextCredential = false
          return route.fulfill({ status: 503, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': new URL(baseURL!).origin }, body: '{}' })
        }
        const response = await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path })
        await route.fulfill({ response })
      })
      const page = await context.newPage()
      page.on('pageerror', error => console.error('node browser error:', error.message))
      page.on('console', message => { if (message.type() === 'error') console.error('node app:', message.text()) })
      return page
    }
    const keeper = await device(true)
    await signInAccount(keeper, baseURL!)
    await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.locator('#nodePairingInput').fill(fixture.pairing())
    await keeper.locator('#nodePair').click()
    await expect(keeper.locator('#actionDialog')).toContainText('node.example')
    expect(requests).toEqual([])
    await keeper.locator('#actionConfirm').click()
    await expect(keeper.locator('#nodeHost')).toHaveText('node.example')
    await keeper.locator('#nodeCheck').click()
    await expect(keeper.locator('#nodeFacts')).toContainText('Version ' + NODE_VERSION)
    await keeper.screenshot({ path: info.outputPath('node-settings.png') })
    await keeper.setViewportSize({ width: 390, height: 844 })
    await keeper.screenshot({ path: info.outputPath('node-settings-phone.png') })
    expect(await keeper.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await keeper.setViewportSize({ width: 1280, height: 860 })
    await closeSettings(keeper)
    await openNewRoomForm(keeper)
    await keeper.locator('#roomName').fill('Node room')
    if (await keeper.locator('#newRoomYourName').isVisible()) await keeper.locator('#newRoomYourName').fill('Keeper')
    await expect(keeper.locator('#roomOnNode')).toBeChecked()
    await keeper.locator('#create').click()
    await expect(keeper.locator('#chatInput')).toBeVisible({ timeout: 30000 })
    const beforeReconnect = requests.filter(path => path === '/v1/credentials').length
    failNextCredential = true
    await keeper.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect.poll(() => requests.filter(path => path === '/v1/credentials').length, { timeout: 15000 }).toBeGreaterThanOrEqual(beforeReconnect + 2)
    await expect(keeper.locator('#chatInput')).toBeVisible()
    await expect(keeper.locator('#status')).toContainText('restored')
    const link = keeper.url()
    expect(requests).toContain('/node/v1/enrol'); expect(requests).toContain('/v1/credentials')
    const guest = await device()
    await guest.goto(link)
    await guest.locator('#actionConfirm').click()
    await expect(guest.locator('#nodeWaiting')).toBeVisible()
    await expect(keeper.locator('.approvalCard.knock')).toBeVisible()
    await keeper.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 30000 })
    expect(initialGuestFailures).toBe(1)
    await expect(guest.locator('#attachToggle')).toBeHidden()
    await guest.locator('#chatInput').fill('A private node message')
    await guest.locator('#chatInput').press('Enter')
    await expect(keeper.locator('#chatLog')).toContainText('A private node message')
    await turnOnMedia(keeper); await turnOnMedia(guest)
    for (const page of [keeper, guest]) {
      await expect.poll(() => page.evaluate(() => (window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers
        .some(peer => peer.connectionState === 'connected' && peer.getTransceivers().length === 4)),
        { message: 'An ordinary node invite must negotiate fixed media slots without a query switch', timeout: 20000 }).toBe(true)
      await expect.poll(async () => (await page.evaluate(remotePictures)).length,
        { message: 'Node call must attach a decoded remote video to its visible tile', timeout: 20000 }).toBeGreaterThan(0)
      if (['1', 'owner', 'guest'].includes(process.env.E2E_NODE_FLEETWING ?? '')) {
        await signedMediaDetails(page, 'Received signed media', 30_000)
      }
      const first = (await page.evaluate(remotePictures))[0]!
      await page.waitForTimeout(2000)
      await expect.poll(async () => (await page.evaluate(remotePictures))[0]?.hash,
        { message: 'Node call must show moving remote pixels', timeout: 10000 }).not.toBe(first.hash)
      await expect.poll(async () => (await page.evaluate(inbound)).audioEnergy,
        { message: 'Node call must play the synthetic remote microphone', timeout: 15000 }).toBeGreaterThan(0)
      await page.locator('#room .participant').evaluateAll(tiles => {
        for (const tile of tiles) if (!tile.querySelector('h3')?.textContent?.includes('(you)')) for (const video of tile.querySelectorAll('video')) video.remove()
      })
      await expect.poll(async () => (await page.evaluate(remotePictures)).length,
        { message: 'Node receiver recovery must restore a detached remote video sink', timeout: 15000 }).toBeGreaterThan(0)
    }
    // An online event rotates node credentials and native transports. Even
    // with video track notifications suppressed above, the replacement must
    // take over the visible receiver and survive the old connection closing.
    const beforeRotation = await Promise.all([keeper, guest].map(page => page.evaluate(() => {
      const peers = (window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers
      return { count: peers.length, connected: peers.flatMap((pc, index) => pc.connectionState === 'connected' ? [index] : []) }
    })))
    await keeper.evaluate(() => window.dispatchEvent(new Event('online')))
    for (const [i, page] of [keeper, guest].entries()) {
      await expect.poll(() => page.evaluate(before => {
        const peers = (window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers
        return peers.slice(before.count).some(pc => pc.connectionState === 'connected') &&
          before.connected.every(index => peers[index]!.signalingState === 'closed')
      }, beforeRotation[i]!), { message: 'Credential rotation must complete and retire the old transport', timeout: 20000 }).toBe(true)
      await expect.poll(async () => (await page.evaluate(remotePictures)).length).toBeGreaterThan(0)
      const first = (await page.evaluate(remotePictures))[0]!
      await expect.poll(async () => (await page.evaluate(remotePictures))[0]?.hash,
        { message: 'Visible video must advance after the retired connection closes', timeout: 10000 }).not.toBe(first.hash)
    }
    const beforeSilentSocket = await guest.evaluate(() => {
      const sockets = (window as unknown as { __nodeSockets: Array<WebSocket & { dropFrames: boolean }> }).__nodeSockets
      for (const socket of sockets) socket.dropFrames = true
      return sockets.length
    })
    expect(beforeSilentSocket).toBeGreaterThan(0)
    const socketRecoveryStarted = Date.now()
    await expect.poll(() => guest.evaluate(() => (window as unknown as { __nodeSockets: WebSocket[] }).__nodeSockets.length),
      { message: 'A silent signalling socket must be replaced while the node HTTP API stays reachable', timeout: 20000 }).toBeGreaterThan(beforeSilentSocket)
    console.log(`Node signalling recovered after ${Date.now() - socketRecoveryStarted} ms`)
    await guest.locator('#chatInput').fill('Signalling recovered without another admission')
    await guest.locator('#chatInput').press('Enter')
    await expect(keeper.locator('#chatLog')).toContainText('Signalling recovered without another admission')
    for (const page of [keeper, guest]) await expect.poll(async () => (await page.evaluate(remotePictures)).length).toBeGreaterThan(0)
    for (const page of [keeper, guest]) await page.getByRole('button', { name: 'Leave call', exact: true }).click()
    for (const page of [keeper, guest]) await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers.every(pc =>
        pc.signalingState === 'closed' || pc.getSenders().every(sender => !sender.track || sender.track.readyState === 'ended')))).toBe(true)
    await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.locator('#nodeUnpair').click(); await keeper.locator('#actionConfirm').click()
    await expect(keeper.locator('#nodeUnpaired')).toBeVisible()
    expect(fixture.ledger.rooms()).toHaveLength(1); expect(fixture.ledger.active()).toHaveLength(2)
    await closeSettings(keeper)
    await openRoomInfoPage(keeper, 'Privacy and connection')
    await expect(keeper.locator('#roomFilesLine')).toHaveText('Files are off in this hosted room.')
    await keeper.locator('#roomInfoBack').click()
    await expect(keeper.locator('#infoNodeHost')).toHaveText('node.example')
    await keeper.screenshot({ path: info.outputPath('node-hosted-on.png') })
    await keeper.locator('#hostPanel > summary').click()
    await keeper.locator('#hostList').getByRole('button', { name: 'Remove', exact: true }).click()
    await keeper.locator('#actionConfirm').click()
    await expect.poll(() => fixture.ledger.active().length).toBe(1)
    await expect.poll(() => guest.evaluate(() => Object.keys(localStorage).filter(k => /^kithmoot\.node-(?:room|device|access|keeper)\./.test(k)).length)).toBe(0)
    expect(fixture.ledger.rooms()).toHaveLength(1)
    expect((await fixture.relay.status()).rooms).toBe(1)
    await guest.context().close()
    await keeper.locator('#roomSheetClose').click()
    const declined = await device()
    await declined.goto(link); await declined.locator('#actionConfirm').click()
    await expect(declined.locator('#nodeWaiting')).toBeVisible()
    await keeper.locator('.approvalCard.knock').getByRole('button', { name: 'Decline', exact: true }).click()
    await expect(keeper.locator('.approvalCard.knock')).toHaveCount(0)
    await expect(declined.locator('#nodeWaiting')).toBeVisible()
    await expect(declined.locator('#chatInput')).toBeHidden()
    await declined.context().close()
    const remaining = await device()
    await remaining.goto(link); await remaining.locator('#actionConfirm').click()
    await keeper.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(remaining.locator('#chatInput')).toBeVisible()
    await openRoomInfoPage(keeper, 'Privacy and connection'); await keeper.locator('#roomInfoBack').click()
    await keeper.locator('#endRoom').click()
    await keeper.locator('#actionConfirm').click()
    await expect.poll(() => fixture.ledger.rooms().length).toBe(0)
    await expect.poll(async () => (await fixture.relay.status()).rooms).toBe(0)
    await expect.poll(() => remaining.evaluate(() => Object.keys(localStorage).filter(k => /^kithmoot\.node-(?:room|device|access|keeper)\./.test(k)).length)).toBe(0)
    await expect.poll(() => keeper.evaluate(() => Object.keys(localStorage).filter(k => /^kithmoot\.node-(?:room|device|access|keeper)\./.test(k)).length)).toBe(0)
    await expect.poll(() => keeper.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('kithmoot.node-operation.v1.')).length)).toBe(1)
    await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.getByRole('button', { name: 'Check closure', exact: true }).click()
    await expect(keeper.locator('#nodeOperations')).toContainText('Node confirmed: room access revoked and stored messages purged.')
    expect(await keeper.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('kithmoot.node-operation.v1.')).length)).toBe(0)
    expect(requests).not.toContain('/turn')
  } catch (error) {
    await reportCallRoutes(contexts.flatMap(context => context.pages()))
    throw error
  } finally { for (const context of contexts) await context.close(); await browser?.close(); await fixture.close() }
})

test('node peer replacements retain primary TURN candidates within the existing allocation quotas', async ({ baseURL, browserName }, info) => {
  test.skip(!process.env.E2E_NODE_SPRY_BINARY || !process.env.E2E_NODE_SHELTER_BINARY, 'requires checked Spry and Shelter executables')
  test.skip(browserName !== 'chromium', 'native allocation qualification uses Chromium')
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin)
  const managed: Awaited<ReturnType<typeof nodeCallFactory>>[] = []
  let browser: Browser | undefined
  try {
    const fetcher = ((url: string, init: RequestInit) => fetch((new URL(url).pathname === '/v1/credentials' ? fixture.calls : fixture.desk) + new URL(url).pathname, init)) as typeof fetch
    const ownerSk = generateSecretKey(), owner = localIdentity(ownerSk), at = Math.floor(Date.now() / 1000)
    const pair = await claimKithmootNode(parseKithmootNodePairingLink(fixture.pairing()), owner, { fetcher })
    const room = '33'.repeat(32), node = readNodeRoom(signNodeRoom({ authoritySk: ownerSk, room, serviceKey: pair.serviceKey, origin: pair.origin, now: at }), at)!
    await enrolNodeRoom(pair, node, owner, { fetcher })
    // Capture the actual factory configuration, then give it to native peers
    // in Chromium. No room keys or browser globals enter the Node factory.
    class ConfigurationPeer extends EventTarget {
      signalingState = 'stable'
      constructor(readonly configuration: RTCConfiguration) { super() }
      close() { this.signalingState = 'closed' }
    }
    for (let device = 0; device < 3; device++) {
      const identity = localIdentity(generateSecretKey()), grantId = String(device + 1).padStart(32, '0')
      const grant = buildGrant({ authoritySk: ownerSk, roomId: room, device: identity.pubkey, server: 'node.example', scopes: ['turn', 'relay-read', 'relay-write'], grantId, createdAt: at, expiration: at + 3600 })
      await postNodeGrant(node, grant, owner, { fetcher })
      managed.push(await nodeCallFactory(node, identity, () => queryNodeAccess(node, grantId, identity, { fetcher }),
        { fetcher, PeerConnection: ConfigurationPeer as unknown as typeof RTCPeerConnection }))
    }
    // Chromium on macOS resolves TURN/UDP outside its host-resolver rules.
    // On that platform supply the fixture's loopback address at the socket
    // boundary and use the desktop's single-interface policy. A Mac with
    // several active VPNs may otherwise request many allocations per peer.
    const mac = process.platform === 'darwin'
    browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1,MAP turn.node.example 127.0.0.1', '--allow-loopback-in-peer-connection',
      ...(mac ? ['--force-webrtc-ip-handling-policy=default_public_interface_only'] : [])] })
    const page = await browser.newPage()
    const batches = []
    for (let batch = 0; batch < 2; batch++) {
      if (batch) await Promise.all(managed.map(call => call.reconnect()))
      const configurations = managed.map(call => {
        const peer = call.factory() as unknown as ConfigurationPeer
        const configuration = structuredClone(peer.configuration)
        peer.close()
        if (mac) for (const server of configuration.iceServers!) {
          server.urls = [server.urls].flat().map(url => url.replace(/^turn:node\.example:/, 'turn:127.0.0.1:'))
        }
        return configuration
      })
      // Keep the first allocations alive to represent leases that have not
      // timed out on the old route. The fixture's quotas are unchanged.
      const rows = await page.evaluate(async configurations => {
        const held = window as unknown as { __allocationPeers?: RTCPeerConnection[] }
        held.__allocationPeers ??= []
        const rows: Array<{ primary: number; quotaErrors: number; ports: number[] }> = []
        for (const configuration of configurations) for (let peer = 0; peer < 2; peer++) {
          // UDP/TCP alone make quota exhaustion deterministic. TLS/media
          // qualification is covered separately; the fixture CA is local.
          const pc = new RTCPeerConnection({ ...configuration, iceServers: configuration.iceServers!.map(server => ({ ...server,
            urls: [server.urls].flat().filter(url => url.startsWith('turn:')) })) })
          held.__allocationPeers.push(pc)
          const row = { primary: 0, quotaErrors: 0, ports: [] as number[] }; rows.push(row)
          pc.onicecandidate = event => { if (event.candidate) {
            if (event.candidate.sdpMid === '0') row.primary++
            row.ports.push(Number(event.candidate.candidate.split(' ')[5]))
          } }
          pc.onicecandidateerror = event => { if (event.errorCode === 486 || event.errorCode === 508) row.quotaErrors++ }
          for (const kind of ['audio', 'video', 'video', 'audio'] as const) pc.addTransceiver(kind, { direction: 'sendrecv' })
          await pc.setLocalDescription(await pc.createOffer())
        }
        await new Promise(resolve => setTimeout(resolve, 6000))
        return rows
      }, configurations)
      batches.push(rows)
      console.log('Node allocation batch:', batch, JSON.stringify(rows))
      expect(rows.every(row => row.primary > 0), 'Every replacement needs a candidate on its primary bundled transport').toBe(true)
      expect(rows.every(row => row.quotaErrors === 0), 'The existing server quota must accommodate this replacement batch').toBe(true)
    }
    await info.attach('native-allocation-batches.json', { body: JSON.stringify(batches, null, 2), contentType: 'application/json' })
  } finally {
    for (const call of managed) call.close()
    await browser?.close(); await fixture.close()
  }
})

test('one disconnected participant does not replace a healthy participant connection', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SPRY_BINARY || !process.env.E2E_NODE_SHELTER_BINARY, 'requires checked Spry and Shelter executables')
  test.skip(browserName !== 'chromium', 'native node media qualification uses Chromium')
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { turnPorts: { udpTcp: 34790, tls: 53499 } })
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-audio-output',
    '--autoplay-policy=no-user-gesture-required', '--host-resolver-rules=MAP node.example 127.0.0.1,MAP turn.node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = []
  try {
    async function device(owner = false) {
      const context = await newDeviceContext(browser, baseURL!, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })
      contexts.push(context); await context.addInitScript(SYNTHETIC_MIC)
      await context.grantPermissions(['camera', 'microphone', 'local-network-access'], { origin: new URL(baseURL!).origin })
      await context.addInitScript(() => {
        const Base = window.RTCPeerConnection, peers: RTCPeerConnection[] = []
        ;(window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers = peers
        window.RTCPeerConnection = class extends Base {
          constructor(configuration?: RTCConfiguration) { super(configuration); peers.push(this) }
        }
      })
      if (owner) {
        const key = generateSecretKey()
        await context.exposeFunction('nodeTestPublicKey', () => getPublicKey(key))
        await context.exposeFunction('nodeTestSign', (value: EventTemplate) => finalizeEvent(value, key))
        await context.addInitScript(() => {
          const w = window as typeof window & { nodeTestPublicKey(): Promise<string>; nodeTestSign(value: unknown): Promise<unknown> }
          Object.defineProperty(window, 'nostr', { configurable: true, value: { getPublicKey: () => w.nodeTestPublicKey(), signEvent: (value: unknown) => w.nodeTestSign(value) } })
        })
      }
      const accountRelay = new URL('/__test-relay', baseURL!); accountRelay.protocol = 'wss:'
      await context.addInitScript(({ node, accountRelay }) => {
        const Base = window.WebSocket
        window.WebSocket = class extends Base {
          constructor(url: string | URL, protocols?: string | string[]) {
            const value = String(url)
            super(value === 'wss://node.example/events' ? node : value.startsWith('wss://') && !value.includes('localhost') ? accountRelay : value, protocols)
          }
        }
      }, { node: fixture.websocket, accountRelay: accountRelay.href })
      await context.route('https://node.example/**', async route => {
        const path = new URL(route.request().url()).pathname
        await route.fulfill({ response: await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path }) })
      })
      const page = await context.newPage()
      page.on('pageerror', error => console.error('peer recovery browser:', error.message))
      page.on('console', message => { if (message.type() === 'error') console.error('peer recovery app:', message.text()) })
      return page
    }
    const keeper = await device(true)
    await signInAccount(keeper, baseURL!); await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.locator('#nodePairingInput').fill(fixture.pairing()); await keeper.locator('#nodePair').click()
    await keeper.locator('#actionConfirm').click(); await expect(keeper.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(keeper); await keeper.locator('#homeNewRoom').click()
    await keeper.locator('#roomName').fill('Participant recovery')
    if (await keeper.locator('#newRoomYourName').isVisible()) await keeper.locator('#newRoomYourName').fill('Host')
    await keeper.locator('#roomOnNode').check(); await keeper.locator('#create').click()
    await expect(keeper.locator('#chatInput')).toBeVisible({ timeout: 30000 })
    const guests = []
    for (let i = 0; i < 2; i++) {
      const guest = await device(); guests.push(guest)
      await guest.goto(keeper.url()); await guest.locator('#actionConfirm').click()
      await expect(keeper.locator('.approvalCard.knock')).toBeVisible()
      await keeper.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
      await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 30000 })
    }
    await turnOnMedia(keeper)
    for (const guest of guests) {
      // Join the host's advertised call explicitly. Starting another call
      // before its advert arrives would test call discovery instead.
      await expect(guest.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call')
      await turnOnMedia(guest)
    }
    const fingerprints = () => (window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers.flatMap((pc, index) => {
      if (pc.connectionState !== 'connected') return []
      const fingerprint = (sdp?: string) => /a=fingerprint:([^\r\n]+)/.exec(sdp ?? '')?.[1]
      return [{ index, local: fingerprint(pc.localDescription?.sdp), remote: fingerprint(pc.remoteDescription?.sdp) }]
    })
    await expect.poll(async () => (await keeper.evaluate(fingerprints)).length, { timeout: 25000 }).toBe(2)
    const guestPeers = await guests[0]!.evaluate(fingerprints)
    const keeperPeers = await keeper.evaluate(fingerprints)
    const healthy = keeperPeers.find(pc => guestPeers.some(other => other.local === pc.remote && other.remote === pc.local))!
    expect(healthy).toBeDefined()
    const failed = keeperPeers.find(pc => pc.index !== healthy.index)!
    const counters = async (index: number) => {
      const pc = (window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers[index]!
      const stats = await pc.getStats(); let video = 0, audio = 0
      stats.forEach(row => { if (row.type === 'inbound-rtp') { video += row.framesDecoded ?? 0; audio += row.kind === 'audio' ? row.packetsReceived ?? 0 : 0 } })
      return { state: pc.signalingState, video, audio }
    }
    await expect.poll(async () => (await keeper.evaluate(counters, healthy.index)).video).toBeGreaterThan(0)
    const before = await keeper.evaluate(counters, healthy.index)
    // Exercise the native failure event without changing this browser's whole
    // network. A remote participant can lose its route while others stay up.
    await keeper.evaluate(index => {
      const pc = (window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers[index]!
      Object.defineProperty(pc, 'connectionState', { configurable: true, value: 'disconnected' })
      pc.dispatchEvent(new Event('connectionstatechange'))
    }, failed.index)
    await expect.poll(() => keeper.evaluate(index => (window as unknown as { __nodePeers: RTCPeerConnection[] }).__nodePeers[index]!.signalingState, failed.index)).toBe('closed')
    expect((await keeper.evaluate(counters, healthy.index)).state, 'recovering one participant closed the healthy native connection').not.toBe('closed')
    await keeper.waitForTimeout(2000)
    const after = await keeper.evaluate(counters, healthy.index)
    expect(after.state).not.toBe('closed'); expect(after.video).toBeGreaterThan(before.video); expect(after.audio).toBeGreaterThan(before.audio)
    console.log('Healthy participant kept the same native connection with advancing audio/video during another pair recovery.')
    for (const page of [keeper, ...guests]) await page.getByRole('button', { name: 'Leave call', exact: true }).click()
    await openRoomInfoPage(keeper, 'Privacy and connection'); await keeper.locator('#roomInfoBack').click()
    await keeper.locator('#endRoom').click(); await keeper.locator('#actionConfirm').click()
    await expect.poll(() => fixture.ledger.rooms().length).toBe(0)
  } finally {
    for (const context of contexts) await context.close()
    await browser.close(); await fixture.close()
  }
})


// Real supervisor, device proof and private relay; synthetic TURN credentials
// make this deliberately chat-only. Native/physical media are separate gates.
test('three concurrent account devices and a peer move an existing room onto its node without changing room or device identity', async ({ baseURL, browserName }, info) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'concurrent room transition qualification')
  test.setTimeout(240_000)
  const desktopExecutable = process.env.E2E_MIGRATION_DESKTOP_EXECUTABLE
  const androidSerial = process.env.E2E_MIGRATION_ANDROID_SERIAL
  const adb = process.env.E2E_MIGRATION_ADB
  if (androidSerial) expect(androidSerial).toMatch(/^emulator-[0-9]{4,5}$/)
  const desktopHome = 'https://kithmoot.forgesworn.dev/j/'
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true,
    sourceRelayPort: androidSerial ? Number(process.env.E2E_RELAY_PORT) : undefined,
    additionalOrigins: desktopExecutable ? [new URL(desktopHome).origin] : [], turnPorts: { udpTcp: 34790, tls: 53499 } })
  expect(fixture.chatOnly).toBe(true)
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], ownerKey = generateSecretKey()
  const scratch = mkdtempSync(joinPath(tmpdir(), 'kithmoot-existing-node-'))
  let desktopApp: Awaited<ReturnType<typeof electron.launch>> | undefined, native: ChildProcess | undefined, nativeLog = ''
  const deviceCommand = (...args: string[]) => execFileSync(adb!, ['-s', androidSerial!, ...args], { encoding: 'utf8', timeout: 60_000 })
  const clientLink = (page: Page, url: string) => desktopApp && page.context() === desktopApp.context() ? desktopHome + new URL(url).hash : url
  try {
    async function device(key: Uint8Array, desktop = false) {
      let context: BrowserContext
      if (desktop) {
        const profile = joinPath(scratch, 'desktop-profile')
        desktopApp = await electron.launch({ executablePath: desktopExecutable!, args: [
          '--ignore-certificate-errors', `--user-data-dir=${profile}`, '--host-resolver-rules=MAP node.example 127.0.0.1'],
          env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile } })
        context = desktopApp.context()
        await desktopApp.evaluate(({ net, dialog }, { desk, calls }) => {
          const fetch = net.fetch.bind(net)
          net.fetch = async (input: RequestInfo | URL, options?: RequestInit & { bypassCustomProtocolHandlers?: boolean }) => {
            const request = new Request(input, options), url = new URL(request.url)
            if (url.origin !== 'https://node.example') return fetch(input, options)
            const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer()
            return fetch((url.pathname === '/v1/credentials' ? calls : desk) + url.pathname,
              { ...options, method: request.method, headers: request.headers, body })
          }
          const show = dialog.showMessageBox.bind(dialog)
          dialog.showMessageBox = ((...args: unknown[]) => {
            if ((args.at(-1) as { message?: string }).message === 'Allow connections on your local network?') return Promise.resolve({ response: 1, checkboxChecked: false })
            return Reflect.apply(show, dialog, args)
          }) as typeof dialog.showMessageBox
        }, { desk: fixture.desk, calls: fixture.calls })
      } else context = await newDeviceContext(browser, baseURL!, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1100, height: 860 } })
      contexts.push(context)
      await context.exposeFunction('migrationPublicKey', () => getPublicKey(key))
      await context.exposeFunction('migrationSign', (template: EventTemplate) => finalizeEvent(template, key))
      const accountRelay = new URL('/__test-relay', baseURL!); accountRelay.protocol = 'wss:'
      await context.addInitScript(({ node, relay }) => {
        const w = window as typeof window & { migrationPublicKey(): Promise<string>; migrationSign(value: unknown): Promise<unknown>; __migrationAuth: unknown[] }
        Object.defineProperty(window, 'nostr', { configurable: true, value: { getPublicKey: () => w.migrationPublicKey(), signEvent: (value: unknown) => w.migrationSign(value) } })
        const Native = window.WebSocket; w.__migrationAuth = []
        window.WebSocket = class extends Native {
          private readonly nodeSocket: boolean
          constructor(url: string | URL, protocols?: string | string[]) {
            const target = String(url), privateNode = target === 'wss://node.example/events'
            super(privateNode ? node : target.startsWith('wss://') && !target.includes('localhost') ? relay : target, protocols)
            this.nodeSocket = privateNode
          }
          override send(data: Parameters<WebSocket['send']>[0]) {
            if (this.nodeSocket && typeof data === 'string') { try { const frame = JSON.parse(data); if (frame[0] === 'AUTH') w.__migrationAuth.push(frame[1]) } catch {} }
            super.send(data)
          }
        }
      }, { node: fixture.websocket, relay: accountRelay.href })
      if (!desktop) await context.route('https://node.example/**', async route => {
        const path = new URL(route.request().url()).pathname
        const response = await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path })
        await route.fulfill({ response })
      })
      await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
      const page = desktopApp && desktop ? await desktopApp.firstWindow() : await context.newPage()
      page.on('pageerror', error => console.error('migration page:', error.message))
      page.on('console', message => { if (message.type() === 'error') console.error('migration app:', message.text()) })
      await signInAccount(page, desktop ? desktopHome : baseURL!)
      return page
    }
    const keeper = await device(ownerKey)
    await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.locator('#nodePairingInput').fill(fixture.pairing())
    await keeper.locator('#nodePair').click(); await keeper.locator('#actionConfirm').click()
    await expect(keeper.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(keeper)
    await keeper.locator('#homeNewRoom').click()
    await keeper.locator('#roomName').fill('Existing shared chat')
    // New rooms default to the paired node; this one starts ordinary and
    // moves onto the node below.
    await keeper.locator('#roomOnNode').uncheck()
    if (await keeper.locator('#newRoomYourName').isVisible()) await keeper.locator('#newRoomYourName').fill('Keeper')
    await keeper.locator('#create').click()
    await expect(keeper.locator('#chatInput')).toBeVisible()
    await expect.poll(() => keeper.locator('#shareUrl').inputValue()).not.toBe('')
    const originalLink = await keeper.locator('#shareUrl').inputValue()
    expect(parseNodeRoomLink(originalLink, Math.floor(Date.now() / 1000))).toBeNull()
    const pages = [keeper]
    for (const key of [ownerKey, ownerKey, generateSecretKey()]) {
      const page = await device(key, !!desktopExecutable && pages.length === 1); pages.push(page)
      await openRoomUrl(page, clientLink(page, originalLink))
      if (await page.locator('#displayName').isVisible()) await page.locator('#displayName').fill('Member')
      await join(page); await expect(page.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    }
    const before = await Promise.all(pages.map(page => page.evaluate(() => {
      const keys = Object.keys(localStorage).filter(key => key.startsWith('kithmoot.device.'))
      return Object.fromEntries(keys.map(key => [key, JSON.parse(localStorage.getItem(key)!).sk]))
    })))
    for (const held of before) expect(Object.keys(held).length).toBeGreaterThan(0)
    for (let i = 0; i < pages.length; i++) {
      await pages[i]!.locator('#chatInput').fill(`Before move from device ${i}`); await pages[i]!.locator('#chatInput').press('Enter')
    }
    for (const page of pages) await expect(page.locator('#chatLog')).toContainText('Before move from device 3')
    if (androidSerial) {
      expect(adb).toBeTruthy()
      expect(deviceCommand('shell', 'getprop', 'ro.hardware').trim()).toMatch(/^(ranchu|goldfish)$/)
      const source = await keeper.evaluate(() => (window as unknown as { __kithmootMigrationFixture(): { secret: string; authority: string } }).__kithmootMigrationFixture())
      const path = joinPath(scratch, 'native.json')
      writeFileSync(path, JSON.stringify({ ...fixture.native, ...source, ownerKey: Buffer.from(ownerKey).toString('hex') }), { mode: 0o600 })
      deviceCommand('shell', 'run-as', 'dev.forgesworn.kithmoot', 'mkdir', '-p', 'files')
      deviceCommand('push', path, '/data/local/tmp/kithmoot-existing-node.json')
      deviceCommand('shell', 'run-as', 'dev.forgesworn.kithmoot', 'cp', '/data/local/tmp/kithmoot-existing-node.json', 'files/node-cross-config.json')
      deviceCommand('shell', 'rm', '/data/local/tmp/kithmoot-existing-node.json')
      native = spawn(adb!, ['-s', androidSerial, 'shell', 'am', 'instrument', '-w', '-e', 'class',
        'dev.forgesworn.kithmoot.node.ExistingNodeInteropTest', '-e', 'nodeConfig', '/data/user/0/dev.forgesworn.kithmoot/files/node-cross-config.json',
        'dev.forgesworn.kithmoot.test/androidx.test.runner.AndroidJUnitRunner'])
      for (const stream of [native.stdout, native.stderr]) stream?.on('data', chunk => { nativeLog = (nativeLog + String(chunk)).slice(-200_000) })
      await expect(keeper.locator('#chatLog')).toContainText('Android before move', { timeout: 60_000 })
    }
    await openRoomInfoPage(keeper, 'Privacy and connection')
    await keeper.locator('#privacyRoomDetails > summary').click()
    await expect(keeper.locator('#moveRoomToNode')).toBeEnabled()
    await keeper.screenshot({ path: info.outputPath('existing-room-node-control.png') })
    await keeper.locator('#moveRoomToNode').click()
    await expect.poll(() => fixture.ledger.rooms().length).toBe(1)
    const room = fixture.ledger.rooms()[0]!
    expect(room.existing).toBe(true)
    await keeper.waitForTimeout(2000)
    console.log('Migration state:', await Promise.all(pages.map(page => page.evaluate(() =>
      (window as unknown as { __kithmootNodeMigrationState?(): unknown }).__kithmootNodeMigrationState?.() ?? { productionDesktop: true }))))
    for (const page of pages) {
      await expect.poll(async () => parseNodeRoomLink(await page.locator('#shareUrl').inputValue(), Math.floor(Date.now() / 1000))?.room, { timeout: 60_000 }).toBe(room.room)
      await expect(page.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
      await expect(page.locator('#attachToggle')).toBeVisible()
      await expect(page.locator('#chatLog')).toContainText('Before move from device 3')
    }
    expect(fixture.ledger.devices()).toHaveLength(androidSerial ? 5 : 4)
    for (let i = 0; i < pages.length; i++) {
      await pages[i]!.locator('#chatInput').fill(`After move from device ${i}`); await pages[i]!.locator('#chatInput').press('Enter')
    }
    for (const page of pages) for (let i = 0; i < pages.length; i++) await expect(page.locator('#chatLog')).toContainText(`After move from device ${i}`)
    if (androidSerial) for (const page of pages) await expect(page.locator('#chatLog')).toContainText('Android after move', { timeout: 60_000 })
    for (let i = 0; i < pages.length; i++) {
      expect(await pages[i]!.evaluate(keys => Object.fromEntries(Object.keys(keys).map(key => [key, JSON.parse(localStorage.getItem(key)!).sk])), before[i]!)).toEqual(before[i])
    }
    for (const page of pages.slice(1)) {
      const auth = await page.evaluate(() => (window as unknown as { __migrationAuth: Array<{ tags: string[][] }> }).__migrationAuth)
      expect(auth.length).toBeGreaterThan(0)
      expect(auth.every(event => event.tags.some(tag => tag[0] === 'mode' && tag[1] === 'room'))).toBe(true)
    }
    // A fresh profile has no local archive or public room link. Its copy of
    // the pre-move conversation must come from the private node itself.
    const fresh = await device(generateSecretKey())
    await openRoomUrl(fresh, await keeper.locator('#shareUrl').inputValue())
    await fresh.locator('#actionConfirm').click()
    await expect(keeper.locator('.approvalCard.knock')).toBeVisible()
    await keeper.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(fresh.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    for (let i = 0; i < pages.length; i++) await expect(fresh.locator('#chatLog')).toContainText(`Before move from device ${i}`)
    await keeper.context().close()
    if (androidSerial) {
      await pages[3]!.locator('#chatInput').fill('Keeper offline; reconnect Android'); await pages[3]!.locator('#chatInput').press('Enter')
      await expect(pages[3]!.locator('#chatLog')).toContainText('Android returned with original identity', { timeout: 60_000 })
      await expect.poll(() => nativeLog, { timeout: 30_000 }).toMatch(/^OK \(1 test\)$/m)
    }
    await openRoomUrl(pages[2]!, originalLink); await join(pages[2]!)
    await expect(pages[2]!.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    await pages[2]!.locator('#chatInput').fill('Returned through the original bookmark'); await pages[2]!.locator('#chatInput').press('Enter')
    await expect(pages[3]!.locator('#chatLog')).toContainText('Returned through the original bookmark')
  } finally {
    native?.kill('SIGTERM')
    if (androidSerial && adb) { try { deviceCommand('shell', 'am', 'force-stop', 'dev.forgesworn.kithmoot') } catch {} }
    writeFileSync(info.outputPath('native-existing-migration.txt'), nativeLog)
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await desktopApp?.close().catch(() => {}); await browser.close(); await fixture.close()
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('a member device closed during a move follows on its own while the owner only has the app open, and nothing it sent waiting is lost', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'room transition qualification')
  test.setTimeout(420_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34790, tls: 53499 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = []
  try {
    async function device(key: Uint8Array): Promise<Page> {
      const context = await newDeviceContext(browser, baseURL!, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1100, height: 860 } })
      contexts.push(context)
      await context.exposeFunction('migrationPublicKey', () => getPublicKey(key))
      await context.exposeFunction('migrationSign', (template: EventTemplate) => finalizeEvent(template, key))
      const accountRelay = new URL('/__test-relay', baseURL!); accountRelay.protocol = 'wss:'
      await context.addInitScript(({ node, relay }) => {
        const w = window as typeof window & { migrationPublicKey(): Promise<string>; migrationSign(value: unknown): Promise<unknown> }
        Object.defineProperty(window, 'nostr', { configurable: true, value: { getPublicKey: () => w.migrationPublicKey(), signEvent: (value: unknown) => w.migrationSign(value) } })
        const Native = window.WebSocket
        window.WebSocket = class extends Native {
          constructor(url: string | URL, protocols?: string | string[]) {
            const target = String(url)
            super(target === 'wss://node.example/events' ? node : target.startsWith('wss://') && !target.includes('localhost') ? relay : target, protocols)
          }
        }
      }, { node: fixture.websocket, relay: accountRelay.href })
      await context.route('https://node.example/**', async route => {
        const path = new URL(route.request().url()).pathname
        await route.fulfill({ response: await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path }) })
      })
      await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
      const page = await context.newPage()
      page.on('pageerror', error => console.error('straggler page:', error.message))
      await signInAccount(page, baseURL!)
      return page
    }
    // The room is older than the node, as a room moved later is.
    let keeper = await device(generateSecretKey())
    await keeper.locator('#homeNewRoom').click()
    await keeper.locator('#roomName').fill('Straggler chat')
    if (await keeper.locator('#newRoomYourName').isVisible()) await keeper.locator('#newRoomYourName').fill('Keeper')
    await keeper.locator('#create').click()
    await expect(keeper.locator('#chatInput')).toBeVisible()
    await expect.poll(() => keeper.locator('#shareUrl').inputValue()).not.toBe('')
    const originalLink = await keeper.locator('#shareUrl').inputValue()
    expect(parseNodeRoomLink(originalLink, Math.floor(Date.now() / 1000))).toBeNull()

    const member = await device(generateSecretKey())
    await openRoomUrl(member, originalLink)
    if (await member.locator('#displayName').isVisible()) await member.locator('#displayName').fill('Member')
    await join(member); await expect(member.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    await member.locator('#chatInput').fill('Before the move'); await member.locator('#chatInput').press('Enter')
    await expect(keeper.locator('#chatLog')).toContainText('Before the move')
    // The member's device goes quiet long enough to drop off the roster, so
    // the move cannot hand it a grant: only a keeper can let it in later.
    const memberContext = member.context()
    await member.close()
    await keeper.waitForTimeout(115_000)

    await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.locator('#nodePairingInput').fill(fixture.pairing())
    await keeper.locator('#nodePair').click(); await keeper.locator('#actionConfirm').click()
    await expect(keeper.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(keeper)
    await openRoomInfoPage(keeper, 'Privacy and connection')
    await keeper.locator('#privacyRoomDetails > summary').click()
    await expect(keeper.locator('#moveRoomToNode')).toBeEnabled()
    await keeper.locator('#moveRoomToNode').click()
    await expect.poll(() => fixture.ledger.rooms().length).toBe(1)
    const room = fixture.ledger.rooms()[0]!
    await expect.poll(async () => parseNodeRoomLink(await keeper.locator('#shareUrl').inputValue(), Math.floor(Date.now() / 1000))?.room, { timeout: 60_000 }).toBe(room.room)
    const devicesAfterMove = fixture.ledger.devices().length

    // Nobody who can let it in is online: the member's device says what it
    // waits for, and what it writes waits instead of going to the old relays.
    const keeperContext = keeper.context()
    await keeper.close()
    const returning = await memberContext.newPage()
    await openRoomUrl(returning, originalLink)
    if (await returning.locator('#join').isVisible()) await join(returning)
    await expect(returning.locator('#status')).toContainText('This room has moved to node.example', { timeout: 60_000 })
    await returning.locator('#chatInput').fill('Written while waiting'); await returning.locator('#chatInput').press('Enter')
    await expect(returning.locator('#outbox')).toContainText('Waiting to move', { timeout: 30_000 })

    // The owner only opens the app. No room, no prompt, no link.
    keeper = await keeperContext.newPage()
    await keeper.goto(baseURL!)
    await expect.poll(async () => parseNodeRoomLink(await returning.locator('#shareUrl').inputValue(), Math.floor(Date.now() / 1000))?.room, { timeout: 120_000 }).toBe(room.room)
    expect(fixture.ledger.devices().length).toBe(devicesAfterMove + 1)
    await expect(returning.locator('#outbox')).not.toContainText('Waiting to move', { timeout: 60_000 })
    await openRoomUrl(keeper, originalLink)
    await expect(keeper.locator('#chatLog')).toContainText('Written while waiting', { timeout: 60_000 })
    await returning.locator('#chatInput').fill('After following'); await returning.locator('#chatInput').press('Enter')
    await expect(keeper.locator('#chatLog')).toContainText('After following')
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
})

async function sharedOwnerStraggler(baseURL: string, makerStays: boolean): Promise<void> {
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34790, tls: 53499 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = []
  try {
    // A signer that can encrypt, so the account's room bookmarks sync between its devices.
    async function device(key: Uint8Array): Promise<Page> {
      const context = await newDeviceContext(browser, baseURL!, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1100, height: 860 } })
      contexts.push(context)
      await context.exposeFunction('migrationPublicKey', () => getPublicKey(key))
      await context.exposeFunction('migrationSign', (template: EventTemplate) => finalizeEvent(template, key))
      await context.exposeFunction('migrationEncrypt', (peer: string, text: string) => encrypt(text, getConversationKey(key, peer)))
      await context.exposeFunction('migrationDecrypt', (peer: string, text: string) => decrypt(text, getConversationKey(key, peer)))
      const accountRelay = new URL('/__test-relay', baseURL!); accountRelay.protocol = 'wss:'
      await context.addInitScript(({ node, relay }) => {
        const w = window as typeof window & { migrationPublicKey(): Promise<string>; migrationSign(value: unknown): Promise<unknown>
          migrationEncrypt(peer: string, text: string): Promise<string>; migrationDecrypt(peer: string, text: string): Promise<string> }
        Object.defineProperty(window, 'nostr', { configurable: true, value: { getPublicKey: () => w.migrationPublicKey(), signEvent: (value: unknown) => w.migrationSign(value),
          nip44: { encrypt: (peer: string, text: string) => w.migrationEncrypt(peer, text), decrypt: (peer: string, text: string) => w.migrationDecrypt(peer, text) } } })
        const Native = window.WebSocket
        window.WebSocket = class extends Native {
          constructor(url: string | URL, protocols?: string | string[]) {
            const target = String(url)
            super(target === 'wss://node.example/events' ? node : target.startsWith('wss://') && !target.includes('localhost') ? relay : target, protocols)
          }
        }
      }, { node: fixture.websocket, relay: accountRelay.href })
      await context.route('https://node.example/**', async route => {
        const path = new URL(route.request().url()).pathname
        await route.fulfill({ response: await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path }) })
      })
      await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
      const page = await context.newPage()
      page.on('pageerror', error => console.error('shared owner page:', error.message))
      await signInAccount(page, baseURL!)
      return page
    }
    const ownerKey = generateSecretKey(), owner = getPublicKey(ownerKey)
    const maker = await device(ownerKey)
    await maker.locator('#homeNewRoom').click()
    await maker.locator('#roomName').fill('Shared owner chat')
    if (await maker.locator('#newRoomYourName').isVisible()) await maker.locator('#newRoomYourName').fill('Maker')
    await maker.locator('#create').click()
    await expect(maker.locator('#chatInput')).toBeVisible()
    await expect.poll(() => maker.locator('#shareUrl').inputValue()).not.toBe('')
    const originalLink = await maker.locator('#shareUrl').inputValue()
    await expect(maker.locator('#roomSyncStatus')).toContainText('accepted by a relay', { timeout: 60_000 })

    const member = await device(generateSecretKey())
    await openRoomUrl(member, originalLink)
    if (await member.locator('#displayName').isVisible()) await member.locator('#displayName').fill('Member')
    await join(member); await expect(member.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    await member.locator('#chatInput').fill('Before the move'); await member.locator('#chatInput').press('Enter')
    await expect(maker.locator('#chatLog')).toContainText('Before the move')

    // The same account on another device: its bookmark brings the room and, now, its owner key.
    const second = await device(ownerKey)
    await expect(second.locator('#roomSyncStatus')).toContainText(/loaded|Up to date: 1 room/, { timeout: 60_000 })
    await openRoomUrl(second, originalLink)
    await expect(second.locator('#roomArea:visible, #join:visible').first()).toBeVisible({ timeout: 60_000 })
    if (await second.locator('#displayName').isVisible()) await second.locator('#displayName').fill('Second')
    await join(second)
    await expect(second.locator('#chatLog')).toContainText('Before the move', { timeout: 60_000 })

    const memberContext = member.context()
    await member.close()
    await maker.waitForTimeout(115_000)

    await openCallSettings(maker, 'Your KithMoot node')
    await maker.locator('#nodePairingInput').fill(fixture.pairing())
    await maker.locator('#nodePair').click(); await maker.locator('#actionConfirm').click()
    await expect(maker.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(maker)
    await openRoomInfoPage(maker, 'Privacy and connection')
    await maker.locator('#privacyRoomDetails > summary').click()
    await maker.locator('#moveRoomToNode').click()
    await expect.poll(() => fixture.ledger.rooms().length).toBe(1)
    const room = fixture.ledger.rooms()[0]!
    // The second device follows, and keeps the room's owner key on the node.
    await expect.poll(async () => parseNodeRoomLink(await second.locator('#shareUrl').inputValue(), Math.floor(Date.now() / 1000))?.room, { timeout: 120_000 }).toBe(room.room)
    const keeps = () => second.evaluate(([p, r]) => typeof JSON.parse(localStorage.getItem(`kithmoot.node-room.v1.${p}.${r}`) ?? '{}').authoritySk === 'string', [owner, room.room])
    await expect.poll(keeps).toBe(true)
    if (!makerStays) {
      // As a desktop that followed the move before keys were shared: no key,
      // no shared copy, no journal, nothing cached. The account's record
      // brings the key back on the next start.
      await second.goto(baseURL!)
      await second.evaluate(([p, r]) => {
        const key = `kithmoot.node-room.v1.${p}.${r}`, held = JSON.parse(localStorage.getItem(key)!)
        delete held.authoritySk; localStorage.setItem(key, JSON.stringify(held))
        for (const name of Object.keys(localStorage)) if (name.startsWith('kithmoot.room-owner.v1.') || name === `kithmoot.node-keeper.v1.${p}.${r}` || name.startsWith(`kithmoot.bookmarks.${p}.`)) localStorage.removeItem(name)
      }, [owner, room.room])
      expect(await keeps()).toBe(false)
      await second.reload()
      await expect.poll(keeps, { timeout: 60_000 }).toBe(true)
    }
    const devicesAfterMove = fixture.ledger.devices().length

    // Without makerStays the device that made and moved the room is gone;
    // with it, both of the owner's devices keep the room at once. The second
    // only has the app open.
    if (makerStays) await maker.goto(baseURL!)
    else await maker.context().close()
    await second.goto(baseURL!)
    const returning = await memberContext.newPage()
    await openRoomUrl(returning, originalLink)
    if (await returning.locator('#join').isVisible()) await join(returning)
    await expect.poll(async () => parseNodeRoomLink(await returning.locator('#shareUrl').inputValue(), Math.floor(Date.now() / 1000))?.room, { timeout: 180_000 }).toBe(room.room)
    expect(fixture.ledger.devices().length).toBe(devicesAfterMove + 1)
    await returning.locator('#chatInput').fill('Let in by the other device'); await returning.locator('#chatInput').press('Enter')
    await openRoomUrl(second, originalLink)
    await expect(second.locator('#chatLog')).toContainText('Let in by the other device', { timeout: 60_000 })
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
}

test('the owner\'s second device takes up a moved room\'s key from the account and lets a straggler in once the first device is gone', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'room transition qualification')
  test.setTimeout(480_000)
  await sharedOwnerStraggler(baseURL!, false)
})

test('with two of the owner\'s devices keeping a moved room at once, a straggler still gets in', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'room transition qualification')
  test.setTimeout(480_000)
  await sharedOwnerStraggler(baseURL!, true)
})

/** A browser device signed in as `key`, with a signer that can encrypt so the
 *  account's room bookmarks sync between its devices, its node traffic sent
 *  to `fixture`, and every node HTTP status written to `log`. */
async function ownerSyncDevice(browser: Browser, baseURL: string, fixture: Awaited<ReturnType<typeof nodeBrowserFixture>>, key: Uint8Array,
  contexts: BrowserContext[], label: string, log: string[], observe?: (page: Page) => void | Promise<void>): Promise<Page> {
  const context = await newDeviceContext(browser, baseURL, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1100, height: 860 } })
  contexts.push(context)
  await context.exposeFunction('ownerPublicKey', () => getPublicKey(key))
  await context.exposeFunction('ownerSign', (template: EventTemplate) => finalizeEvent(template, key))
  await context.exposeFunction('ownerEncrypt', (peer: string, text: string) => encrypt(text, getConversationKey(key, peer)))
  await context.exposeFunction('ownerDecrypt', (peer: string, text: string) => decrypt(text, getConversationKey(key, peer)))
  const accountRelay = new URL('/__test-relay', baseURL); accountRelay.protocol = 'wss:'
  await context.addInitScript(({ node, relay }) => {
    const w = window as typeof window & { ownerPublicKey(): Promise<string>; ownerSign(value: unknown): Promise<unknown>
      ownerEncrypt(peer: string, text: string): Promise<string>; ownerDecrypt(peer: string, text: string): Promise<string> }
    Object.defineProperty(window, 'nostr', { configurable: true, value: { getPublicKey: () => w.ownerPublicKey(), signEvent: (value: unknown) => w.ownerSign(value),
      nip44: { encrypt: (peer: string, text: string) => w.ownerEncrypt(peer, text), decrypt: (peer: string, text: string) => w.ownerDecrypt(peer, text) } } })
    const Native = window.WebSocket
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        const target = String(url)
        super(target === 'wss://node.example/events' ? node : target.startsWith('wss://') && !target.includes('localhost') ? relay : target, protocols)
      }
    }
  }, { node: fixture.websocket, relay: accountRelay.href })
  await context.route('https://node.example/**', async route => {
    const path = new URL(route.request().url()).pathname
    const response = await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path })
    log.push(`${label} ${route.request().method()} ${path} ${response.status()}${response.ok() ? '' : ' ' + (await response.text()).slice(0, 160)}`)
    await route.fulfill({ response })
  })
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  const page = await context.newPage()
  page.on('pageerror', error => console.error(`${label} page:`, error.message))
  await observe?.(page)
  await signInAccount(page, baseURL)
  return page
}

test('an organiser backs up private groups and restores them in a fresh browser', async ({ browser, baseURL }) => {
  const ownerKey = generateSecretKey(), crewKey = getPublicKey(generateSecretKey()), botKey = getPublicKey(generateSecretKey())
  const pair = { v: 1, owner: getPublicKey(ownerKey), origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()) }
  const contexts: BrowserContext[] = []
  const traffic: string[] = []
  const passphrase = 'test crew recovery at midnight'
  async function editor() {
    const context = await accountDevice(browser, baseURL!, ownerKey)
    contexts.push(context)
    const page = await context.newPage()
    await signInAccount(page, baseURL!)
    await page.evaluate(pair => localStorage.setItem('kithmoot.node-pair.v1.' + pair.owner, JSON.stringify(pair)), pair)
    await openCallSettings(page, 'Your KithMoot node')
    await page.locator('#nodeGroups summary').click()
    await page.route('https://node.example/**', route => { traffic.push(route.request().url()); return route.abort() })
    return page
  }
  async function save(page: Page, name: string, members: string[], child?: string) {
    await page.locator('#nodeGroupSelect').selectOption('')
    await page.locator('#nodeGroups').getByLabel('Group name', { exact: true }).fill(name)
    await page.getByLabel('Public enrolment keys', { exact: true }).fill(members.join('\n'))
    // Settings draws no fieldset here, but the choices stay one named group.
    if (child) await page.getByRole('group', { name: 'Include groups', exact: true }).getByLabel(child, { exact: true }).check()
    await page.getByRole('button', { name: 'Save group', exact: true }).click()
    await expect(page.locator('#nodeGroupStatus')).toHaveText('Group saved on this device.')
  }
  try {
    const original = await editor()
    // With no group saved yet there is nothing to include.
    await expect(original.locator('#nodeGroupInclude')).toBeHidden()
    await save(original, 'Bots', [botKey])
    await save(original, 'Derby sample crew', [crewKey, botKey], 'Bots')
    await original.getByRole('button', { name: 'Back up groups…' }).click()
    const backup = original.getByRole('dialog', { name: 'Back up room groups' })
    await expect(backup.getByLabel('Backup passphrase', { exact: true })).toBeFocused()
    await backup.getByLabel('Backup passphrase', { exact: true }).fill(passphrase)
    await backup.getByLabel('Confirm passphrase').fill(passphrase)
    const [download] = await Promise.all([original.waitForEvent('download'), backup.getByRole('button', { name: 'Download encrypted backup' }).click()])
    const file = { name: download.suggestedFilename(), mimeType: 'application/json', buffer: readFileSync((await download.path())!) }
    expect(file.name).toBe('kithmoot-room-groups.json')
    for (const value of [crewKey, botKey, passphrase, 'Derby sample crew', pair.owner, pair.serviceKey]) {
      expect(file.buffer.toString()).not.toContain(value)
    }
    await expect(original.getByRole('button', { name: 'Back up groups…' })).toBeFocused()

    const fresh = await editor()
    await fresh.setViewportSize({ width: 320, height: 700 })
    await expect(fresh.getByRole('button', { name: 'Back up groups…' })).toBeDisabled()
    await fresh.getByRole('button', { name: 'Restore groups…' }).click()
    const restore = fresh.getByRole('dialog', { name: 'Restore room groups' })
    await restore.getByLabel('Encrypted backup file').setInputFiles(file)
    const password = restore.getByLabel('Backup passphrase', { exact: true })
    await password.fill('wrong synthetic passphrase')
    await restore.getByRole('button', { name: 'Unlock backup' }).click()
    await expect(restore.getByRole('status')).toContainText('Could not unlock this backup.')
    await password.fill(passphrase)
    await restore.getByRole('button', { name: 'Unlock backup' }).click()
    await expect(restore.getByRole('status')).toContainText('2 groups ready.')
    await expect(restore.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
    expect(await fresh.locator('#nodeGroupBackupDialog').evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth)).toBe(true)
    await restore.getByRole('button', { name: 'Restore groups', exact: true }).click()
    await expect(fresh.locator('#nodeGroupStatus')).toHaveText('2 groups restored on this device.')
    await fresh.locator('#nodeGroupSelect').selectOption({ label: 'Derby sample crew' })
    await expect(fresh.locator('#nodeGroupCount')).toHaveText('2 distinct enrolment keys')
    await expect(fresh.locator('#nodeGroupPreview')).toContainText('Direct, Bots')
    expect(traffic).toEqual([])
  } finally {
    ownerKey.fill(0)
    await Promise.all(contexts.map(context => context.close()))
  }
})

test('an organiser creates a moderated Veil room from nested groups and a member proves eligibility before asking to join', async ({ browser, baseURL }, info) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(info.project.name !== 'chromium', 'one browser is enough for the local node walkthrough')
  test.setTimeout(90_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true })
  const contexts: BrowserContext[] = [], log: string[] = [], enrolments: Array<{ veil?: { members: string[] } }> = []
  const organiserKey = generateSecretKey(), memberKey = generateSecretKey(), botKey = generateSecretKey(), otherKey = generateSecretKey()
  const keyFile = (key: Uint8Array) => ({ name: 'test-enrolment.txt', mimeType: 'text/plain', buffer: Buffer.from(nsecEncode(key) + '\n') })
  try {
    const keeper = await ownerSyncDevice(browser, baseURL!, fixture, generateSecretKey(), contexts, 'keeper', log, page => {
      page.on('request', request => {
        if (request.url() === 'https://node.example/node/v1/enrol' && request.method() === 'POST') enrolments.push(request.postDataJSON())
      })
    })
    await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.locator('#nodePairingInput').fill(fixture.pairing())
    await keeper.locator('#nodePair').click()
    await keeper.locator('#actionConfirm').click()
    await expect(keeper.locator('#nodeHost')).toHaveText('node.example')
    await keeper.locator('#nodeGroups summary').click()

    async function saveGroup(name: string, keys: Uint8Array[], children: string[] = []): Promise<void> {
      await keeper.locator('#nodeGroupSelect').selectOption('')
      await keeper.locator('#nodeGroupName').fill(name)
      await keeper.locator('#nodeGroupMembers').fill(keys.map(key => npubEncode(getPublicKey(key))).join('\n'))
      for (const child of children) await keeper.locator('#nodeGroupChildren').getByLabel(child, { exact: true }).check()
      await keeper.locator('#nodeGroupSave').click()
      await expect(keeper.locator('#nodeGroupStatus')).toHaveText('Group saved on this device.')
    }

    await saveGroup('Stage', [memberKey, botKey])
    await saveGroup('Sound', [otherKey])
    await saveGroup('Crew', [organiserKey, memberKey], ['Stage'])
    await expect(keeper.locator('#nodeGroupCount')).toHaveText('3 distinct enrolment keys')
    await expect(keeper.locator('#nodeGroupPreview')).toContainText('Direct, Stage')
    await closeSettings(keeper)

    await openNewRoomForm(keeper)
    await keeper.locator('#roomName').fill('Shift chat')
    if (await keeper.locator('#newRoomYourName').isVisible()) await keeper.locator('#newRoomYourName').fill('Keeper')
    await keeper.locator('#nodeRoomGroup').selectOption({ label: 'Crew' })
    await expect(keeper.locator('#nodeRoomGroupHint')).toContainText('3 enrolment keys')
    await expect(keeper.locator('#roomEnds')).toHaveValue('1')
    await keeper.getByRole('radio', { name: 'Moderated call' }).check()
    await keeper.locator('#create').click()
    await expect(keeper.locator('#nodeVeilDialog')).toBeVisible()
    await keeper.locator('#nodeVeilKey').setInputFiles(keyFile(organiserKey))
    await keeper.locator('#nodeVeilCheck').click()
    await expect(keeper.locator('#chatInput')).toBeVisible()
    await expect(keeper.locator('#meetingModeToggle')).toHaveAttribute('aria-pressed', 'true')
    expect(enrolments).toHaveLength(1)
    const keys = [organiserKey, memberKey, botKey].map(getPublicKey).sort()
    expect(enrolments[0]?.veil?.members).toEqual(keys)
    expect(Object.keys(enrolments[0]?.veil ?? {}).sort()).toEqual(['members', 'startsAt'])
    expect(JSON.stringify(enrolments[0])).not.toMatch(/Crew|Stage|Sound/)
    await expect.poll(() => keeper.locator('#shareUrl').inputValue()).not.toBe('')
    const invitation = await keeper.locator('#shareUrl').inputValue()

    await openRoomDetails(keeper)
    await keeper.locator('#showNodeVeilRoster').click()
    const roster = await keeper.locator('#nodeVeilShareText').inputValue()
    expect(JSON.parse(roster).members).toEqual(keys)
    await keeper.locator('#nodeVeilShare').getByRole('button', { name: 'Done' }).click()
    await keeper.locator('#roomSheetClose').click()

    const member = await nodeGuest(browser, baseURL!, fixture, contexts, log)
    await openRoomUrl(member, invitation)
    const door = member.getByRole('dialog', { name: 'Ask to join this room?' })
    await expect(door).toBeVisible()
    await door.getByLabel('Your name').fill('Crew member')
    await door.getByRole('button', { name: 'Ask to join', exact: true }).click()
    await expect(member.locator('#nodeVeilDialog')).toBeVisible()
    await member.locator('#nodeVeilRoster').fill(roster)
    await member.locator('#nodeVeilKey').setInputFiles(keyFile(otherKey))
    await member.locator('#nodeVeilCheck').click()
    await expect(member.locator('#nodeVeilStatus')).toContainText('could not prove membership')
    expect(log.some(entry => entry.startsWith('guest POST /node/v1/veil/admit'))).toBe(false)
    await expect(keeper.locator('.approvalCard.knock')).toHaveCount(0)
    await member.locator('#nodeVeilKey').setInputFiles(keyFile(memberKey))
    await member.locator('#nodeVeilCheck').click()
    await expect(member.locator('#nodeWaiting')).toBeVisible()
    expect(log.some(entry => entry.startsWith('guest POST /node/v1/veil/admit 2'))).toBe(true)
    await keeper.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(member.locator('#chatInput')).toBeVisible()
    await expect(member.locator('#meetingNoticeText')).toContainText('only speakers')
    await member.locator('#chatInput').fill('Ready for the shift')
    await member.locator('#chatInput').press('Enter')
    await expect(keeper.locator('#chatLog')).toContainText('Ready for the shift')
    await expect.poll(() => fixture.ledger.active().length).toBe(2)
    await openRoomDetails(keeper)
    await keeper.locator('#hostPanel > summary').click()
    await keeper.locator('#hostList').getByRole('button', { name: 'Remove', exact: true }).click()
    await keeper.getByRole('button', { name: 'Remove from room', exact: true }).click()
    await expect.poll(() => fixture.ledger.active().length).toBe(1)
  } finally {
    for (const key of [organiserKey, memberKey, botKey, otherKey]) key.fill(0)
    await Promise.all(contexts.map(context => context.close()))
    await fixture.close()
  }
})

const collectiveWeb = process.env.VITE_COLLECTIVE_REQUESTS === 'true'
const recapWeb = process.env.VITE_RECAP_PILOT === 'true' || collectiveWeb
test(collectiveWeb ? 'an eight-key hosted Veil call collects and handles four independent requests' : recapWeb
  ? 'three participants request a recap in an eight-key hosted Veil call and the host starts an unsent draft'
  : 'the standard web build offers no recap control or requests in an eligible call', async ({ baseURL, browserName }) => {
  test.skip(browserName !== 'chromium' || !process.env.E2E_NODE_SPRY_BINARY || !process.env.E2E_NODE_SHELTER_BINARY,
    'requires Chromium and the checked Spry and room relay executables')
  test.setTimeout(300_000)
  const origin = new URL(baseURL!).origin
  const fixture = await nodeBrowserFixture(origin, { recapPilot: true, collectiveRequests: collectiveWeb, turnPorts: { udpTcp: 34790, tls: 53499 },
    relayPortFirst: 49160, relayPortCount: 512, aggregateBytesPerSecond: 16 * 1024 * 1024 })
  const contexts: BrowserContext[] = [], log: string[] = []
  const account = generateSecretKey(), keys = Array.from({ length: 8 }, () => generateSecretKey())
  const keyFile = (index: number) => ({ name: 'test-enrolment.txt', mimeType: 'text/plain', buffer: Buffer.from(nsecEncode(keys[index]!) + '\n') })
  let browser: Browser | undefined
  async function media(page: Page) {
    await page.context().grantPermissions(['camera', 'microphone', 'local-network-access'], { origin })
    await page.addInitScript(SYNTHETIC_MIC)
    // Like node-call-endurance, resolve the fixture's synthetic ICE names
    // inside WebRTC. Leave relay policy, credentials and ports unchanged.
    await page.addInitScript(() => {
      const resolve = (url: string) => url.replace(/^(stun:|turn:|turns:)(?:turn\.)?node\.example(?=:)/,
        (_, scheme: string) => scheme + '127.0.0.1')
      const local = (config: RTCConfiguration) => ({ ...config, iceServers: config.iceServers?.map(server => ({
        ...server, urls: typeof server.urls === 'string' ? resolve(server.urls) : server.urls.map(resolve),
      })) })
      window.RTCPeerConnection = class extends window.RTCPeerConnection {
        constructor(config?: RTCConfiguration) { super(config && local(config)) }
        override setConfiguration(config: RTCConfiguration = {}) { super.setConfiguration(local(config)) }
      }
    })
  }
  async function showPanel(page: Page) {
    await openRoomDetails(page)
    const entry = page.locator('#openRecapPanel')
    await expect(entry).toHaveAccessibleName(collectiveWeb ? 'Collective requests' : 'Request a written recap')
    await expect(entry).toHaveAccessibleDescription(/contacts the room operator/)
    await expect(entry.locator('.infoRowSub')).toBeVisible()
    await entry.click()
    await expect(page.locator('#recapDialog')).toBeVisible()
    await expect(page.locator('#recapDialog')).toHaveAccessibleDescription(/Use test keys only.*operator sees each request/)
    await expect(page.locator('#recapNode')).toHaveText('node.example')
    if (!collectiveWeb) await expect(page.locator('#recapQuestion')).toHaveText('Ask the host for a human-written recap in this room only.')
  }
  // Read the real desk reply as the loopback proxy forwards it. Chromium
  // may discard a fulfilled response body before Playwright retrieves it.
  async function nextRequestView(keeper: Page) {
    const url = 'https://node.example/node/v1/recap/view'
    let body: unknown
    await keeper.route(url, async route => {
      const response = await route.fetch({ url: fixture.desk + '/node/v1/recap/view' })
      body = await response.json()
      await route.fulfill({ response })
    }, { times: 1 })
    await keeper.waitForResponse(response => response.url() === url && response.request().method() === 'POST'
      && response.ok() && body !== undefined, { timeout: 20_000 })
    expect(body).toHaveProperty('proposal')
    return body
  }
  async function requestRecap(page: Page, index: number, loseReply?: 'retry' | 'proof') {
    await expect(page.locator('#recapKey')).toBeVisible()
    await expect(page.locator('#recapKey')).toHaveAccessibleDescription(/saved proof.*your key was counted.*checks for updates/)
    await expect(page.locator('#recapRoster')).toBeHidden()
    const attempts: string[] = []
    if (loseReply) await page.route('https://node.example/node/v1/recap/offer', async route => {
      if (route.request().method() !== 'POST') return route.fallback()
      attempts.push(route.request().postData()!)
      const response = await route.fetch({ url: fixture.desk + '/node/v1/recap/offer' })
      expect(response.ok()).toBe(true)
      if (attempts.length === 1) return route.abort()
      await route.fulfill({ response })
    }, { times: loseReply === 'retry' ? 2 : 1 })
    await page.locator('#recapKey').setInputFiles(keyFile(index))
    await page.locator('#recapOffer').click()
    if (loseReply === 'retry') {
      await expect(page.locator('#recapStatus')).toContainText('unconfirmed')
      await page.locator('#recapRetry').click()
    }
    await expect(page.locator('#recapStatus')).toContainText('Your request was received.')
    await expect(page.locator('#recapKey')).toHaveValue('')
    if (loseReply === 'retry') expect(attempts).toEqual([attempts[0], attempts[0]])
    if (loseReply === 'proof') expect(attempts).toHaveLength(1)
  }
  try {
    browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-audio-output',
      '--autoplay-policy=no-user-gesture-required', '--allow-loopback-in-peer-connection',
      '--host-resolver-rules=MAP node.example 127.0.0.1,MAP turn.node.example 127.0.0.1'] })
    const keeper = await ownerSyncDevice(browser, baseURL!, fixture, account, contexts, 'keeper', log, media)
    const recapPaths: string[] = []
    keeper.on('request', req => {
      const url = new URL(req.url())
      if (url.pathname.startsWith('/node/v1/recap/')) recapPaths.push(url.pathname)
    })
    await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.locator('#nodePairingInput').fill(fixture.pairing())
    await keeper.locator('#nodePair').click()
    await keeper.locator('#actionConfirm').click()
    await expect(keeper.locator('#nodeHost')).toHaveText('node.example')
    await keeper.locator('#nodeGroups summary').click()
    await keeper.locator('#nodeGroupName').fill('Recap group')
    await keeper.locator('#nodeGroupMembers').fill(keys.map(key => npubEncode(getPublicKey(key))).join('\n'))
    await keeper.locator('#nodeGroupSave').click()
    await expect(keeper.locator('#nodeGroupStatus')).toHaveText('Group saved on this device.')
    await closeSettings(keeper)
    await openNewRoomForm(keeper)
    await keeper.locator('#roomName').fill('Weekly review')
    if (await keeper.locator('#newRoomYourName').isVisible()) await keeper.locator('#newRoomYourName').fill('Keeper')
    await keeper.locator('#nodeRoomGroup').selectOption({ label: 'Recap group' })
    await expect(keeper.locator('#roomEnds')).toHaveValue('1')
    await keeper.locator('#create').click()
    await expect(keeper.locator('#nodeVeilDialog')).toBeVisible()
    await keeper.locator('#nodeVeilKey').setInputFiles(keyFile(0))
    await keeper.locator('#nodeVeilCheck').click()
    await expect(keeper.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => keeper.locator('#shareUrl').inputValue()).not.toBe('')
    const invitation = await keeper.locator('#shareUrl').inputValue()
    await openRoomDetails(keeper)
    await keeper.locator('#showNodeVeilRoster').click()
    const roster = await keeper.locator('#nodeVeilShareText').inputValue()
    expect(JSON.parse(roster).members).toEqual(keys.map(getPublicKey).sort())
    await keeper.locator('#nodeVeilShare').getByRole('button', { name: 'Done' }).click()
    await keeper.locator('#roomSheetClose').click()

    if (!recapWeb) {
      await turnOnMedia(keeper)
      await openRoomDetails(keeper)
      await expect(keeper.locator('#openRecapPanel, #recapBanner')).toHaveCount(0)
      expect(recapPaths).toEqual([])
      return
    }
    const guests: Page[] = []
    for (let index = 1; index < keys.length; index++) {
      const guest = await nodeGuest(browser, baseURL!, fixture, contexts, log)
      guests.push(guest)
      await media(guest)
      await openRoomUrl(guest, invitation)
      const door = guest.getByRole('dialog', { name: 'Ask to join this room?' })
      await door.getByLabel('Your name').fill('Member ' + index)
      await door.getByRole('button', { name: 'Ask to join', exact: true }).click()
      await expect(guest.locator('#nodeVeilDialog')).toBeVisible()
      await guest.locator('#nodeVeilRoster').fill(roster)
      await guest.locator('#nodeVeilKey').setInputFiles(keyFile(index))
      await guest.locator('#nodeVeilCheck').click()
      await keeper.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
      await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    }
    // A guest reopening the room has no saved circle fingerprint.
    const returning = guests.at(-1)!
    await returning.reload()
    await expect(returning.locator('#chatInput')).toBeVisible()
    await turnOnMedia(keeper)
    // Use the local TURN fixture as in node-call-endurance. Let each
    // guest receive the call before the next joins from the same IP.
    const decoded = (page: Page, index: number) => expect.poll(
      async () => (await page.evaluate(inbound)).framesDecoded,
      { message: 'No remote video decoded by device ' + index, timeout: 30_000 },
    ).toBeGreaterThan(0)
    for (const [i, guest] of guests.entries()) {
      await expect(guest.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call')
      if (i < 2) await turnOnMedia(guest)
      else await openCall(guest)
      await decoded(guest, i + 1)
    }
    await Promise.all([keeper, ...guests].map(decoded))
    if (collectiveWeb) {
      await showPanel(keeper)
      await keeper.locator('#recapOpen').click()
      await expect(keeper.locator('#recapPickballot')).toHaveText('Secret ballot · 5 keys')
      await keeper.locator('#recapMinimise').click()
      const contribute = async (index: number, action: string, fault?: 'retry' | 'proof') => {
        const guest = guests[index - 1]!
        await guest.locator('#recapPick' + action).click()
        await expect(guest.locator('#recapPick' + action)).toHaveAttribute('aria-pressed', 'true')
        await expect(guest.locator('#recapOffer')).toHaveAccessibleDescription(/Ask the host/)
        expect(await guest.locator('#recapDialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
        await requestRecap(guest, index, fault)
      }
      for (const guest of guests.slice(0, 5)) {
        await showPanel(guest)
        await expect(guest.locator('#recapPickrecap')).toBeEnabled()
        await expect(guest.locator('#recapDialog [aria-pressed=true]')).toHaveCount(0)
        await expect(guest.locator('#recapKey')).toBeHidden()
        await expect(guest.locator('#recapOffer')).toBeHidden()
      }
      await guests[0]!.setViewportSize({ width: 320, height: 640 })
      expect(await guests[0]!.locator('#recapDialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await contribute(1, 'break', 'retry')
      await contribute(2, 'break')
      await contribute(3, 'recap')
      expect(await nextRequestView(keeper)).toHaveProperty('results', {})
      await expect(keeper.locator('#recapBannerText')).toContainText('Requests open until')
      await contribute(3, 'break', 'proof')
      await expect(keeper.locator('#recapBannerText')).toContainText('Five-minute break', { timeout: 20000 })
      await keeper.locator('#recapResume').click()
      await expect(keeper.locator('#recapWrite')).toBeHidden()
      await keeper.locator('#recapPickbreak').press('Enter')
      await expect(keeper.locator('#recapQuestion')).toHaveText('Ask the host to offer this room a five-minute break.')
      await keeper.locator('#recapWrite').click()
      await expect(keeper.locator('#chatInput')).toHaveValue('Shall we take a five-minute break?')
      await keeper.locator('#chatInput').fill('My unfinished message')
      await contribute(1, 'recap')
      await contribute(2, 'recap')
      await expect(keeper.locator('#recapBannerText')).toContainText('Written recap', { timeout: 20000 })
      await keeper.locator('#recapResume').click()
      await expect(keeper.locator('#recapPickbreak')).toContainText('Handled')
      await keeper.locator('#recapPickrecap').click()
      await keeper.locator('#recapWrite').click()
      await expect(keeper.locator('#recapDialog')).toBeHidden()
      await expect(keeper.locator('#chatInput')).toHaveValue('My unfinished message')
      for (let i = 1; i <= 4; i++) await contribute(i, 'ballot')
      for (let i = 1; i <= 3; i++) await contribute(i, 'follow-up')
      await expect(keeper.locator('#recapBannerText')).toHaveText('Ready to review: Follow-up meeting', { timeout: 20000 })
      await contribute(5, 'ballot')
      await expect(keeper.locator('#recapBannerText')).toContainText('Secret ballot', { timeout: 20000 })
      await showPanel(returning)
      await returning.locator('#recapPickballot').click()
      await expect(returning.locator('#recapStatus')).toContainText('Check the original roster')
      await returning.locator('#recapRoster').fill(roster)
      await returning.locator('#recapCheckRoster').click()
      await expect(returning.locator('#recapPickballot')).toContainText('Verified')
      await keeper.locator('#recapResume').click()
      for (const action of ['ballot', 'follow-up']) {
        await keeper.locator('#recapPick' + action).click()
        await keeper.locator('#recapDecline').click()
        await expect(keeper.locator('#recapPick' + action)).toContainText('Handled')
      }
      await keeper.locator('#recapClose').click()
      await expect(keeper.locator('#recapDialog')).toBeHidden()
      for (const page of [keeper, ...guests]) await expect(page.locator('#chatLog')).not.toContainText('Shall we take')
      return
    }
    // Pairing succeeded, but the operator has since disabled the pilot.
    await keeper.route('https://node.example/node/v1/info', async route => {
      const response = await route.fetch({ url: fixture.desk + '/node/v1/info' })
      const info = await response.json()
      expect(info.recapPilot).toBe(true)
      delete info.recapPilot
      await route.fulfill({ response, json: info })
    }, { times: 1 })
    await showPanel(keeper)
    await expect(keeper.locator('#recapStatus')).toHaveText('Recap requests are unavailable on this node.')
    await expect(keeper.locator('#recapOpen')).toBeHidden()
    await expect(keeper.locator('#recapKey')).toBeHidden()
    expect(recapPaths).toEqual([])
    await keeper.locator('#recapClose').click()
    // A fresh round must start empty, including after a keyboard dismissal.
    await showPanel(keeper)
    await keeper.locator('#recapOpen').click()
    await expect(keeper.locator('#recapKey')).toBeVisible()
    await keeper.keyboard.press('Escape')
    await expect(keeper.locator('#recapDialog')).toBeHidden()
    await showPanel(keeper)
    await keeper.locator('#recapOpen').click()
    await expect(keeper.locator('#recapRoster')).toBeHidden()
    await requestRecap(keeper, 0)
    await expect(keeper.locator('#recapWrite')).toBeHidden()
    const renewed = keeper.waitForResponse(response => response.url() === 'https://node.example/node/v1/recap/manage'
      && response.request().method() === 'POST' && response.request().postDataJSON().action === 'renew' && response.ok(),
    { timeout: 35_000 })
    await keeper.locator('#recapMinimise').click()
    await expect(keeper.locator('#roomSheet')).toBeHidden()
    await expect(keeper.locator('#recapBannerText')).toContainText('Recap request open until')
    await expect(keeper.locator('#recapDialog')).toBeHidden()
    await expect(keeper.locator('#toggleMic')).toBeVisible()
    await renewed
    for (const [i, guest] of guests.slice(0, 2).entries()) {
      await showPanel(guest)
      if (i === 0) {
        await guest.setViewportSize({ width: 320, height: 568 })
        await expect(guest.locator('#recapKey')).toBeVisible()
        expect(await guest.locator('#recapDialog').evaluate(el =>
          el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true)
      }
      await requestRecap(guest, i + 1, i === 0 ? 'retry' : 'proof')
      await expect(guest.locator('#recapRoster')).toHaveValue('')
      await expect(guest.locator('#recapWrite')).toBeHidden()
      if (i === 0) {
        await guest.setViewportSize({ width: 1100, height: 860 })
        expect(await nextRequestView(keeper)).not.toHaveProperty('proof')
        await expect(keeper.locator('#recapBannerText')).toContainText('Recap request open until')
        await expect(keeper.locator('#recapWrite')).toBeHidden()
        await expect(keeper.locator('#recapDecline')).toBeHidden()
      }
    }
    await expect(keeper.locator('#recapBannerText')).toHaveText('Three verified requests for a recap.', { timeout: 20_000 })
    await expect(keeper.locator('#recapDialog')).toBeHidden()
    await keeper.locator('#recapResume').click()
    await expect(keeper.locator('#recapStatus')).toContainText('Three verified requests for a recap.')
    for (const [i, guest] of guests.entries()) {
      if (i >= 2) {
        await showPanel(guest)
        if (guest === returning) {
          await expect(guest.locator('#recapStatus')).toContainText('Check the original roster')
          await expect(guest.locator('#recapKey')).toBeHidden()
          await expect(guest.locator('#recapOffer')).toBeHidden()
          await guest.locator('#recapRoster').fill('{}')
          await guest.locator('#recapCheckRoster').click()
          await expect(guest.locator('#recapStatus')).toContainText('couldn’t be matched')
          await guest.locator('#recapRoster').fill(roster)
          await guest.locator('#recapCheckRoster').press('Enter')
          await expect(guest.locator('#recapRoster')).toHaveValue('')
        }
        await expect(guest.locator('#recapStatus')).toHaveText('Three verified requests for a recap.')
        await expect(guest.locator('#recapOffer')).toBeHidden()
        await guest.locator('#recapClose').click()
        continue
      }
      await expect(guest.locator('#recapResult')).toContainText('Three verified requests for a recap.', { timeout: 20_000 })
      await guest.locator('#recapClose').click()
    }
    await expect(keeper.locator('#recapDecline')).toBeVisible()
    await expect(keeper.locator('#chatInput')).toHaveValue('')
    await keeper.locator('#recapWrite').click()
    await expect(keeper.locator('#recapDialog')).toBeHidden()
    await expect(keeper.locator('#chatInput')).toHaveValue('Recap: ')
    await expect(keeper.locator('#chatInput')).toBeFocused()
    // Three guests can ask without the keeper contributing. This second
    // proposal needs fresh contributions and preserves existing work.
    await keeper.locator('#chatInput').fill('My unfinished message')
    await showPanel(keeper)
    await keeper.locator('#recapOpen').click()
    await expect(keeper.locator('#recapKey')).toBeVisible()
    await expect(keeper.locator('#recapWrite')).toBeHidden()
    for (const [i, guest] of guests.slice(0, 3).entries()) {
      await showPanel(guest)
      await requestRecap(guest, i + 1)
    }
    await expect(keeper.locator('#recapWrite')).toBeVisible({ timeout: 20_000 })
    await keeper.locator('#recapWrite').click()
    await expect(keeper.locator('#recapDialog')).toBeHidden()
    await expect(keeper.locator('#chatInput')).toHaveValue('My unfinished message')
    for (const page of [keeper, ...guests]) await expect(page.locator('#chatLog')).not.toContainText('Recap: ')
    // Leaving the call stops a minimised round without waiting for its lease.
    await showPanel(keeper)
    await keeper.locator('#recapOpen').click()
    await keeper.locator('#recapMinimise').click()
    const [stopped] = await Promise.all([
      keeper.waitForResponse(response => response.url().endsWith('/node/v1/recap/manage')
        && response.request().method() === 'POST' && response.request().postDataJSON().action === 'close', { timeout: 10_000 }),
      keeper.locator('#leaveCall').click(),
    ])
    expect(stopped.ok()).toBe(true)
    await expect(keeper.locator('#recapBanner')).toBeHidden()
    await expect(keeper.locator('#recapDialog')).toHaveCount(0)
  } finally {
    for (const key of [account, ...keys]) key.fill(0)
    await Promise.all(contexts.map(context => context.close()))
    await browser?.close()
    await fixture.close()
  }
})

test('a host opens an eight-key Veil poll and viewers see the result without the voter roster', async ({ browser, baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY || browserName !== 'chromium', 'requires Chromium and the checked room relay')
  test.setTimeout(90_000)
  let offset = 0
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, now: () => Math.floor(Date.now() / 1000) + offset })
  const contexts: BrowserContext[] = [], log: string[] = []
  const keys = Array.from({ length: 8 }, () => generateSecretKey()), outsider = generateSecretKey()
  const traffic: Array<{ path: string; body: unknown; authorization?: string; cookie?: string }> = []
  let pollSockets = 0
  let loseFirstBallotReply = false
  const openPoll = async (url: string) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 360, height: 740 } })
    contexts.push(context)
    await context.route('https://node.example/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname, headers = request.headers()
      if (request.method() === 'POST') traffic.push({ path, body: request.postDataJSON(), authorization: headers.authorization, cookie: headers.cookie })
      const response = await route.fetch({ url: fixture.desk + path })
      if (path.endsWith('/ballot') && loseFirstBallotReply && response.ok()) {
        loseFirstBallotReply = false
        await route.abort('failed')
      } else await route.fulfill({ response })
    })
    const page = await context.newPage()
    page.on('websocket', () => { pollSockets++ })
    await page.goto(url)
    await page.getByRole('button', { name: 'Open poll', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Approve the agenda?' })).toBeVisible()
    return page
  }
  const ballot = async (page: Page, key: Uint8Array, choice: 'Yes' | 'No') => {
    await page.locator('#pollKey').setInputFiles({ name: 'test-enrolment.txt', mimeType: 'text/plain', buffer: Buffer.from(nsecEncode(key) + '\n') })
    await page.getByRole('radio', { name: choice, exact: true }).check()
    await page.getByRole('button', { name: 'Cast vote' }).click()
  }
  try {
    const { owner } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Moderated meeting', undefined,
      async page => {
        await page.addInitScript(() => {
          const known: Record<string, unknown> = {
            updateState: async () => ({ phase: 'disabled' }),
            setRoomMenuState: (state: { polls: boolean }) => { document.documentElement.dataset.testDesktopPolls = String(state.polls) },
            onMenuCommand: (receive: (command: string) => void) => window.addEventListener('test-desktop-polls', () => receive('polls')),
          }
          Object.assign(window, { kithmootDesktop: new Proxy(known, {
            get: (target, key) => key in target ? target[key as string]
              : String(key).startsWith('supports') || key === 'shareAreaMode' ? undefined
                : String(key).startsWith('on') ? () => () => {} : () => undefined,
          }) })
        })
      })
    await openCallSettings(owner, 'Your KithMoot node')
    await owner.locator('#nodeGroups summary').click()
    await owner.locator('#nodeGroupName').fill('Speaker panel')
    await owner.locator('#nodeGroupMembers').fill(keys.map(key => npubEncode(getPublicKey(key))).join('\n'))
    await owner.locator('#nodeGroupSave').click()
    await expect(owner.locator('#nodeGroupStatus')).toHaveText('Group saved on this device.')
    await closeSettings(owner)
    await roomMenuItem(owner, 'Veil polls…')
    const host = owner.getByRole('dialog', { name: 'Veil polls' })
    await expect(host).toBeVisible()
    await owner.keyboard.press('Escape')
    await expect(host).toBeHidden()
    await expect(owner.locator('html')).toHaveAttribute('data-test-desktop-polls', 'true')
    await owner.evaluate(() => window.dispatchEvent(new Event('test-desktop-polls')))
    await expect(host).toBeVisible()
    await host.getByLabel('Question').fill('Approve the agenda?')
    await host.getByLabel('Eligible group').selectOption({ label: 'Speaker panel (8)' })
    await host.getByLabel('Voting time').selectOption('60')
    await host.getByRole('button', { name: 'Open poll', exact: true }).click()
    await expect(host.getByRole('status')).toHaveText('Poll open. Share the links below.')
    const share = host.getByRole('link', { name: 'Share result' })
    await expect(share).toBeHidden()

    const audienceUrl = await host.getByLabel('Audience link').inputValue()
    const voterUrl = await host.getByLabel('Private voting link').inputValue()
    expect(audienceUrl).not.toContain('ticket=')
    expect(audienceUrl).not.toContain('authority=')
    expect(voterUrl).toContain('ticket=')
    const audience = await openPoll(audienceUrl)
    await expect(audience.locator('#pollBallot')).toBeHidden()
    const first = await openPoll(voterUrl)
    const second = await openPoll(voterUrl)
    await ballot(first, outsider, 'Yes')
    await expect(first.locator('#pollBallotStatus')).toContainText('outside the poll’s voter roster')
    expect(traffic.filter(entry => entry.path.endsWith('/ballot'))).toHaveLength(0)
    loseFirstBallotReply = true
    await ballot(first, keys[0], 'Yes')
    await expect(first.locator('#pollBallotStatus')).toContainText(/unavailable|could not/i)
    await ballot(first, keys[0], 'Yes')
    await expect(first.locator('#pollBallotStatus')).toHaveText('Ballot accepted.')
    await ballot(second, keys[1], 'No')
    await expect(second.locator('#pollBallotStatus')).toHaveText('Ballot accepted.')
    const others = await Promise.all(keys.slice(2).map(() => openPoll(voterUrl)))
    await Promise.all(others.map(async (page, index) => {
      await ballot(page, keys[index + 2], index < 5 ? 'Yes' : 'No')
      await expect(page.locator('#pollBallotStatus')).toHaveText('Ballot accepted.')
    }))
    const submissions = traffic.filter(entry => entry.path.endsWith('/ballot'))
    expect(submissions).toHaveLength(9)
    expect(submissions.every(entry => !entry.authorization && !entry.cookie)).toBe(true)
    expect(Object.keys(submissions[0].body as object).sort()).toEqual(['contribution', 'poll', 'ticket'])
    expect(JSON.stringify(submissions)).not.toContain(nsecEncode(keys[0]))
    expect(JSON.stringify(submissions)).not.toContain(Buffer.from(keys[0]).toString('hex'))

    offset = 65
    for (const page of [owner, first, second]) await page.clock.setFixedTime(new Date(Date.now() + offset * 1000))
    await host.getByRole('button', { name: 'Refresh polls' }).click()
    await host.getByRole('button', { name: 'Publish result' }).click()
    await expect(host.getByRole('status')).toHaveText('Result published.')
    await expect(share).toBeVisible()
    const resultUrl = new URL((await share.getAttribute('href'))!)
    expect(resultUrl.search).toBe('')
    expect(resultUrl.pathname).toBe('/j/poll-result.html')
    expect(readPollResult(resultUrl.hash)).toEqual({
      question: 'Approve the agenda?', ayes: 6, noes: 2, closesAt: expect.any(Number),
    })
    await audience.getByRole('button', { name: 'Refresh poll' }).click()
    await expect(audience.locator('#pollYes')).toHaveText('6')
    await expect(audience.locator('#pollNo')).toHaveText('2')
    await expect(audience.locator('#pollResultTrust')).toHaveText('Result reported by the host’s node.')
    await first.getByRole('button', { name: 'Refresh poll' }).click()
    await expect(first.locator('#pollResultTrust')).toHaveText('Veil proof verified on this device.')
    expect(pollSockets).toBe(0)
    expect(await audience.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
  } finally {
    for (const key of [...keys, outsider]) key.fill(0)
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await fixture.close()
  }
})

test('a People invitation leads to a two-way chat on the private node relay', async ({ browser, baseURL }, info) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(info.project.name !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(150_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true })
  const contexts: BrowserContext[] = [], log: string[] = []
  const directory = new NostrRelayPool([TEST_RELAY_WS])
  try {
    const ownerKey = generateSecretKey(), guestKey = generateSecretKey()
    const ownerPubkey = getPublicKey(ownerKey), guestPubkey = getPublicKey(guestKey), now = Math.floor(Date.now() / 1000)
    const publicRelay = new URL('/__test-relay', baseURL); publicRelay.protocol = 'wss:'
    for (const key of [ownerKey, guestKey]) {
      await directory.publish(finalizeEvent({ kind: 10050, created_at: now, tags: [['relay', publicRelay.href]], content: '' }, key))
    }
    await directory.publish(wrapEvent({ kind: 14, created_at: now, tags: [['p', ownerPubkey]], content: 'Continue on your node?' }, guestKey, ownerPubkey))
    const publicWrites: Event[] = [], publicFrames: string[] = [], guestNodeSockets: string[] = []
    const observe = (invitee: boolean) => (page: Page) => {
      page.on('websocket', socket => {
        if (invitee && socket.url() === fixture.websocket) guestNodeSockets.push(socket.url())
        if (socket.url() !== publicRelay.href) return
        socket.on('framesent', ({ payload }) => {
          publicFrames.push(String(payload))
          const frame = JSON.parse(String(payload))
          if (frame[0] === 'EVENT') publicWrites.push(frame[1])
        })
      })
    }
    const owner = await ownerSyncDevice(browser, baseURL!, fixture, ownerKey, contexts, 'inviter', log, observe(false))
    const guest = await ownerSyncDevice(browser, baseURL!, fixture, guestKey, contexts, 'invitee', log, observe(true))
    await openCallSettings(owner, 'Your KithMoot node')
    await owner.locator('#nodePairingInput').fill(fixture.pairing())
    await owner.locator('#nodePair').click(); await owner.locator('#actionConfirm').click()
    await expect(owner.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(owner)
    await owner.locator('#railPeople').click()
    await guest.locator('#railChats').click()
    await owner.locator(`#peopleRows li[data-person="${guestPubkey}"] button`).first().click()
    await owner.locator('#peopleInvite').click()
    await owner.getByRole('menuitem', { name: /^A private chat/ }).click()
    await owner.getByRole('button', { name: 'Send invitation', exact: true }).click()
    const accept = guest.locator('#chatInvitations').getByRole('button', { name: /^Accept private chat with / })
    await expect(accept).toBeVisible({ timeout: 30_000 })
    const invitation = publicWrites.filter(event => event.kind === 1059 && event.tags[0]?.[1] === guestPubkey)
      .map(event => unwrapEvent(event, guestKey)).find(rumor => rumor.tags.some(tag => tag[0] === 'kithmoot-invitation'))
    const pinned = invitation && parseNodeRoomLink(invitation.content, Math.floor(Date.now() / 1000))
    expect(pinned?.relay).toBe('wss://node.example/events')
    await accept.click()
    await expect(guest.getByText(/This room is hosted on node\.example/)).toBeVisible()
    expect(guestNodeSockets).toHaveLength(0)
    await guest.getByRole('button', { name: 'Ask to join', exact: true }).click()
    await expect(owner.locator('#chatInput')).toBeVisible({ timeout: 45_000 })
    await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 45_000 })
    expect(guestNodeSockets.length).toBeGreaterThan(0)

    const wrappedCount = publicWrites.filter(event => event.kind === 1059).length
    for (const [from, to, message] of [[owner, guest, 'From the inviter, on the node'], [guest, owner, 'From the invitee, on the node']] as const) {
      await from.locator('#chatInput').fill(message); await from.locator('#chatInput').press('Enter')
      await expect(to.locator('#chatLog')).toContainText(message)
    }
    expect(publicWrites.filter(event => event.kind === 1059)).toHaveLength(wrappedCount)
    expect(publicWrites.filter(event => event.kind === 1460)).toEqual([])
    expect(publicFrames.filter(frame => frame.includes(pinned!.room))).toEqual([])

    await owner.locator('#railChats').click()
    await owner.locator('#homeRoomQuery').fill(npubEncode(guestPubkey))
    const savedChats = owner.locator('#roomList [data-room]')
    await expect(savedChats).toHaveCount(1)
    await expect(savedChats).toHaveAttribute('data-room', pinned!.room)
  } catch (error) {
    console.log(log.join('\n'))
    throw error
  } finally {
    directory.close()
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await fixture.close()
  }
})

test('the owner\'s second device lets itself into a room its account made on the node with no other device of theirs online', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(300_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34792, tls: 53501 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], log: string[] = []
  try {
    const ownerKey = generateSecretKey()
    const maker = await ownerSyncDevice(browser, baseURL!, fixture, ownerKey, contexts, 'maker', log)
    await openCallSettings(maker, 'Your KithMoot node')
    await maker.locator('#nodePairingInput').fill(fixture.pairing())
    await maker.locator('#nodePair').click(); await maker.locator('#actionConfirm').click()
    await expect(maker.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(maker)
    await maker.locator('#homeNewRoom').click()
    await maker.locator('#roomName').fill('Kept alone')
    await expect(maker.locator('#roomOnNode')).toBeChecked()
    if (await maker.locator('#newRoomYourName').isVisible()) await maker.locator('#newRoomYourName').fill('Maker')
    await maker.locator('#create').click()
    await expect(maker.locator('#chatInput')).toBeVisible({ timeout: 60_000 })
    await expect.poll(() => maker.locator('#shareUrl').inputValue()).not.toBe('')
    const link = await maker.locator('#shareUrl').inputValue()
    // The maker closes as soon as the room is on the account, owner key and
    // secret with it, and before it has posted the room's name to the node:
    // as on 12 November, when the owner's phone then showed "Untitled room".
    await expect(maker.locator('#roomSyncStatus')).toContainText(/accepted by a relay|Up to date: 1 room/, { timeout: 60_000 })
    // Every device of the owner's that could let it in is gone.
    log.push('--- maker closes')
    await maker.close()

    const second = await ownerSyncDevice(browser, baseURL!, fixture, ownerKey, contexts, 'second', log)
    await expect(second.locator('#roomSyncStatus')).toContainText(/loaded|Up to date/, { timeout: 60_000 })
    const listed = second.getByRole('button', { name: 'Open Kept alone' })
    await expect(listed).toBeVisible({ timeout: 60_000 })
    await second.waitForTimeout(15_000)
    log.push('--- second opens the room from its list')
    await listed.click()
    await expect(second.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await expect(second.getByRole('alertdialog', { name: 'Ask to join this room?' })).toHaveCount(0)
    // The name comes from the account's list: the node told this device none.
    await expect(second.locator('#roomTitle')).toHaveText('Kept alone')
    await second.locator('#chatInput').fill('Let in without anyone'); await second.locator('#chatInput').press('Enter')

    // A guest the second device lets in sees the name, which only a device
    // keeping the room can have posted.
    const guestContext = await newDeviceContext(browser, baseURL!, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1100, height: 860 } })
    contexts.push(guestContext)
    await guestContext.addInitScript(({ node }) => {
      const Native = window.WebSocket
      window.WebSocket = class extends Native {
        constructor(url: string | URL, protocols?: string | string[]) { super(String(url) === 'wss://node.example/events' ? node : url, protocols) }
      }
    }, { node: fixture.websocket })
    await guestContext.route('https://node.example/**', async route => {
      const path = new URL(route.request().url()).pathname
      await route.fulfill({ response: await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path }) })
    })
    const guest = await guestContext.newPage()
    await openRoomUrl(guest, link)
    if (await guest.locator('#displayName').isVisible()) await guest.locator('#displayName').fill('Guest')
    await guest.getByRole('button', { name: 'Ask to join' }).click({ timeout: 60_000 })
    await second.getByRole('button', { name: 'Let in' }).click({ timeout: 60_000 })
    await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await expect(guest.locator('#roomTitle')).toHaveText('Kept alone', { timeout: 90_000 })

    // The maker's device comes back and reads what the second device sent.
    const back = await contexts[0].newPage()
    await openRoomUrl(back, link)
    await expect(back.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await expect(back.locator('#chatLog')).toContainText('Let in without anyone', { timeout: 60_000 })
  } catch (error) {
    for (const page of [contexts[1]?.pages()[0]].filter(Boolean)) {
      log.push('--- second status: ' + await page!.locator('#status, #arrivalTitle, #arrivalLead').allInnerTexts().catch(() => []))
    }
    throw error
  } finally {
    console.log('node requests:\n' + log.join('\n'))
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
})

test('the owner\'s second device opens a room its account made on the node', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(300_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34790, tls: 53499 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], log: string[] = []
  try {
    const ownerKey = generateSecretKey()
    const maker = await ownerSyncDevice(browser, baseURL!, fixture, ownerKey, contexts, 'maker', log)
    await openCallSettings(maker, 'Your KithMoot node')
    await maker.locator('#nodePairingInput').fill(fixture.pairing())
    await maker.locator('#nodePair').click(); await maker.locator('#actionConfirm').click()
    await expect(maker.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(maker)
    await maker.locator('#homeNewRoom').click()
    await maker.locator('#roomName').fill('Made on the node')
    await expect(maker.locator('#roomOnNode')).toBeChecked()
    if (await maker.locator('#newRoomYourName').isVisible()) await maker.locator('#newRoomYourName').fill('Maker')
    await maker.locator('#create').click()
    await expect(maker.locator('#chatInput')).toBeVisible({ timeout: 60_000 })
    await expect.poll(() => maker.locator('#shareUrl').inputValue()).not.toBe('')
    const link = await maker.locator('#shareUrl').inputValue()
    expect(parseNodeRoomLink(link, Math.floor(Date.now() / 1000))).not.toBeNull()
    // The invite page shares the short form; the address bar keeps the long
    // one, as every saved and synced copy does. The guest and the second
    // device below open the room from the short link.
    expect(new URL(link).pathname).toBe('/n/')
    const long = longNodeRoomLink(new URL(new URL(link).hash, maker.url()).href, Math.floor(Date.now() / 1000))
    expect(long).not.toBeNull()
    expect(link.length * 2).toBeLessThan(long!.length)
    await expect.poll(() => maker.url()).toBe(long)
    // Nobody gets into a room on a node on the link alone, and the empty room says so.
    await expect(maker.locator('#emptyRoom .emptyRoomNote')).toHaveText('People with the link ask to join, and you let them in.')
    // Its QR draws the long link: Android's own invite scanner reads only /j/.
    await maker.locator('#emptyShowQr').click()
    await expect(maker.locator('#inviteDialog')).toHaveJSProperty('open', true)
    await expect.poll(() => qrModules(maker), { timeout: 10_000 }).toBeGreaterThan(0)
    const drawn = await qrModules(maker), longSize = qrSymbol(long!, { errorCorrectionLevel: 'M' }).modules.size
    expect(Math.abs(drawn - longSize)).toBeLessThanOrEqual(2)
    expect(drawn).toBeGreaterThan(qrSymbol(link, { errorCorrectionLevel: 'M' }).modules.size + 8)
    await maker.locator('#inviteClose').click()
    await expect(maker.locator('#inviteDialog')).toHaveJSProperty('open', false)

    // The same account on another device, as the owner's M4 desktop was.
    const second = await ownerSyncDevice(browser, baseURL!, fixture, ownerKey, contexts, 'second', log)
    await expect(second.locator('#roomSyncStatus')).toContainText(/loaded|Up to date/, { timeout: 60_000 })
    // As on the owner's M4: the room arrives in the list from the account,
    // with its owner key, and is opened from there.
    const listed = second.getByRole('button', { name: 'Open Made on the node' })
    await expect(listed).toBeVisible({ timeout: 60_000 })
    await second.waitForTimeout(15_000)
    log.push('--- second opens the room from its list')
    await listed.click()
    // The account's own room: no stranger's "Ask to join" for its owner.
    await expect(second.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await expect(second.getByRole('alertdialog', { name: 'Ask to join this room?' })).toHaveCount(0)
    await second.locator('#chatInput').fill('From my other device'); await second.locator('#chatInput').press('Enter')
    await expect(maker.locator('#chatLog')).toContainText('From my other device', { timeout: 60_000 })

    // A guest let in by the maker sees the room's name, which a room on a
    // node's link cannot carry.
    const guestContext = await newDeviceContext(browser, baseURL!, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1100, height: 860 } })
    contexts.push(guestContext)
    await guestContext.addInitScript(({ node }) => {
      const Native = window.WebSocket
      window.WebSocket = class extends Native {
        constructor(url: string | URL, protocols?: string | string[]) { super(String(url) === 'wss://node.example/events' ? node : url, protocols) }
      }
    }, { node: fixture.websocket })
    await guestContext.route('https://node.example/**', async route => {
      const path = new URL(route.request().url()).pathname
      await route.fulfill({ response: await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path }) })
    })
    const guest = await guestContext.newPage()
    await openRoomUrl(guest, link)
    if (await guest.locator('#displayName').isVisible()) await guest.locator('#displayName').fill('Guest')
    await guest.getByRole('button', { name: 'Ask to join' }).click({ timeout: 60_000 })
    await maker.getByRole('button', { name: 'Let in' }).click({ timeout: 60_000 })
    await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await expect(guest.locator('#roomTitle')).toHaveText('Made on the node', { timeout: 90_000 })

    // With both of the owner's devices keeping the room, the second leaves
    // for its start page and opens the room again: the name it took from the
    // account's list and posted leaves the room readable there.
    await second.goto(baseURL!)
    await guest.locator('#chatInput').fill('While you were away'); await guest.locator('#chatInput').press('Enter')
    await openRoomUrl(second, link)
    await expect(second.locator('#chatLog')).toContainText('While you were away', { timeout: 60_000 })
    await expect(second.locator('#roomTitle')).toHaveText('Made on the node')
  } catch (error) {
    for (const page of [contexts[1]?.pages()[0]].filter(Boolean)) {
      log.push('--- second status: ' + await page!.locator('#status, #arrivalTitle, #arrivalLead').allInnerTexts().catch(() => []))
    }
    throw error
  } finally {
    console.log('node requests:\n' + log.join('\n'))
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
})

/**
 * The owner's second device lets itself into the account's node room, but its
 * own grant goes unacknowledged: lost before it reaches the node, or reaching
 * it with the reply lost. The other device keeps the room open throughout.
 * Neither device's journal may then stop it reopening the room.
 */
async function ownerReopensAfterAnUnacknowledgedGrant(baseURL: string, lost: 'request' | 'reply'): Promise<void> {
  const fixture = await nodeBrowserFixture(new URL(baseURL).origin, { chatOnly: true, turnPorts: { udpTcp: 34790, tls: 53499 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], log: string[] = [], name = lost === 'request' ? 'Lost request' : 'Lost reply'
  const bothWays = async (maker: Page, second: Page, tag: string) => {
    await expect(second.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await second.locator('#chatInput').fill(`${tag} from second`); await second.locator('#chatInput').press('Enter')
    await expect(maker.locator('#chatLog')).toContainText(`${tag} from second`, { timeout: 60_000 })
    await maker.locator('#chatInput').fill(`${tag} from maker`); await maker.locator('#chatInput').press('Enter')
    await expect(second.locator('#chatLog')).toContainText(`${tag} from maker`, { timeout: 60_000 })
  }
  const reopen = async (page: Page) => {
    await page.reload()
    const listed = page.getByRole('button', { name: `Open ${name}` })
    await expect(listed).toBeVisible({ timeout: 60_000 }); await listed.click()
    await expect(page.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
  }
  try {
    const ownerKey = generateSecretKey()
    const maker = await ownerSyncDevice(browser, baseURL, fixture, ownerKey, contexts, 'maker', log)
    await openCallSettings(maker, 'Your KithMoot node')
    await maker.locator('#nodePairingInput').fill(fixture.pairing())
    await maker.locator('#nodePair').click(); await maker.locator('#actionConfirm').click()
    await expect(maker.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(maker)
    await maker.locator('#homeNewRoom').click()
    await maker.locator('#roomName').fill(name)
    await expect(maker.locator('#roomOnNode')).toBeChecked()
    if (await maker.locator('#newRoomYourName').isVisible()) await maker.locator('#newRoomYourName').fill('Maker')
    await maker.locator('#create').click()
    await expect(maker.locator('#chatInput')).toBeVisible({ timeout: 60_000 })

    const second = await ownerSyncDevice(browser, baseURL, fixture, ownerKey, contexts, 'second', log)
    await expect(second.locator('#roomSyncStatus')).toContainText(/loaded|Up to date/, { timeout: 60_000 })
    const listed = second.getByRole('button', { name: `Open ${name}` })
    await expect(listed).toBeVisible({ timeout: 60_000 })
    await second.waitForTimeout(15_000)
    let unacknowledged = 0
    await contexts[1].route('https://node.example/groups/v1/events', async route => {
      if (unacknowledged++ > 0) { await route.fallback(); return }
      if (lost === 'reply') {
        const response = await route.fetch({ url: fixture.desk + '/groups/v1/events' })
        log.push(`second POST /groups/v1/events ${response.status()}, reply lost by the test`)
      } else log.push('second POST /groups/v1/events lost by the test')
      await route.fulfill({ status: 503, body: '' })
    })
    log.push('--- second opens the room from its list')
    await listed.click()
    if (lost === 'request') {
      // The maker lets it in instead, under a grant of the maker's own.
      await bothWays(maker, second, 'First')
      log.push('--- second reopens')
      await reopen(second)
      // It replayed its own grant, and the node refused it for the maker's.
      expect(log.some(line => line.startsWith('second POST /groups/v1/events 409') && line.includes('device-already-granted'))).toBe(true)
      await bothWays(maker, second, 'Again')
    } else {
      // The node already holds the second device's own grant, so it refuses
      // the maker's. The maker's room must still reopen, and so must the
      // second device's, under the grant the node does hold.
      await expect.poll(() => log.some(line => line.startsWith('maker POST /groups/v1/events 409') && line.includes('device-already-granted')), { timeout: 90_000 }).toBe(true)
      log.push('--- maker reopens')
      await reopen(maker)
      log.push('--- second reopens')
      await reopen(second)
      await bothWays(maker, second, 'Again')
    }
    expect(unacknowledged).toBeGreaterThan(0)
  } catch (error) {
    for (const [label, page] of [['maker', contexts[0]?.pages()[0]], ['second', contexts[1]?.pages()[0]]] as const) {
      if (page) log.push(`--- ${label} status: ` + await page.locator('#status, #arrivalTitle, #arrivalLead').allInnerTexts().catch(() => []))
    }
    throw error
  } finally {
    console.log(`node requests (${name}):\n` + log.join('\n'))
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
}

test('the owner\'s second device reopens a node room after its own grant never reached the node', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(420_000)
  await ownerReopensAfterAnUnacknowledgedGrant(baseURL!, 'request')
})

test('both of the owner\'s devices reopen a node room after the reply to one\'s own grant was lost', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(420_000)
  await ownerReopensAfterAnUnacknowledgedGrant(baseURL!, 'reply')
})

/** A fresh browser, routed to the test node, with an optional guest signer. */
async function nodeGuest(browser: Browser, baseURL: string, fixture: Awaited<ReturnType<typeof nodeBrowserFixture>>, contexts: BrowserContext[], log: string[],
  key?: Uint8Array): Promise<Page> {
  const context = await newDeviceContext(browser, baseURL, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1100, height: 860 } })
  contexts.push(context)
  if (key) {
    await context.exposeFunction('guestPublicKey', () => getPublicKey(key))
    await context.exposeFunction('guestSign', (template: EventTemplate) => finalizeEvent(template, key))
    await context.addInitScript(() => {
      const w = window as typeof window & { guestPublicKey(): Promise<string>; guestSign(value: unknown): Promise<unknown> }
      Object.defineProperty(w, 'nostr', { value: { getPublicKey: () => w.guestPublicKey(), signEvent: (value: unknown) => w.guestSign(value) } })
    })
  }
  const accountRelay = new URL('/__test-relay', baseURL); accountRelay.protocol = 'wss:'
  await context.addInitScript(({ node, relay }) => {
    const Native = window.WebSocket
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        const target = String(url)
        super(target === 'wss://node.example/events' ? node : relay && target.startsWith('wss://') && !target.includes('localhost') ? relay : target, protocols)
      }
    }
  }, { node: fixture.websocket, relay: key && accountRelay.href })
  await context.route('https://node.example/**', async route => {
    const path = new URL(route.request().url()).pathname
    const response = await route.fetch({ url: (path === '/v1/credentials' ? fixture.calls : fixture.desk) + path })
    log.push(`guest ${route.request().method()} ${path} ${response.status()}${response.ok() ? '' : ' ' + (await response.text()).slice(0, 160)}`)
    await route.fulfill({ response })
  })
  const page = await context.newPage()
  page.on('pageerror', error => console.error('guest page:', error.message))
  page.on('console', message => { if (message.type() === 'error' || message.type() === 'warning') log.push(`guest console ${message.type()}: ${message.text().slice(0, 300)}`) })
  return page
}

async function ownerWithNodeRoom(browser: Browser, baseURL: string, fixture: Awaited<ReturnType<typeof nodeBrowserFixture>>,
  contexts: BrowserContext[], log: string[], name: string, key = generateSecretKey(), observe?: (page: Page) => void | Promise<void>, finite = false): Promise<{ owner: Page; link: string }> {
  const owner = await ownerSyncDevice(browser, baseURL, fixture, key, contexts, 'owner', log, observe)
  await openCallSettings(owner, 'Your KithMoot node')
  await owner.locator('#nodePairingInput').fill(fixture.pairing())
  await owner.locator('#nodePair').click(); await owner.locator('#actionConfirm').click()
  await expect(owner.locator('#nodeHost')).toHaveText('node.example')
  await closeSettings(owner)
  await owner.locator('#homeNewRoom').click()
  await owner.locator('#roomName').fill(name)
  await expect(owner.locator('#roomOnNode')).toBeChecked()
  if (await owner.locator('#newRoomYourName').isVisible()) await owner.locator('#newRoomYourName').fill('Owner')
  if (finite) await owner.locator('#roomEnds').selectOption('1')
  await owner.locator('#create').click()
  await expect(owner.locator('#chatInput')).toBeVisible({ timeout: 60_000 })
  await expect.poll(() => owner.locator('#shareUrl').inputValue()).not.toBe('')
  return { owner, link: await owner.locator('#shareUrl').inputValue() }
}

test('a private introduction advises the keeper without admitting the guest', async ({ browser, baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one real browser is enough for the hosted room contract')
  test.setTimeout(90_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true })
  const contexts: BrowserContext[] = [], log: string[] = [], introductionTraffic: string[] = []
  const sponsorKey = generateSecretKey(), mayaKey = generateSecretKey()
  const scan = (value: string) => {
    if (value.includes('kithmoot-intro1:') || /"kind"\s*:\s*20479/.test(value)) introductionTraffic.push(value)
  }
  const monitor = (page: Page) => {
    page.on('request', request => scan(request.url() + (request.postData() ?? '')))
    page.on('websocket', socket => socket.on('framesent', ({ payload }) => scan(String(payload))))
  }
  const ask = async (page: Page, link: string) => {
    await openRoomUrl(page, link)
    await page.getByRole('button', { name: 'Sign in with Nostr', exact: true }).click()
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await page.getByRole('button', { name: 'Ask to join', exact: true }).click()
    await expect(page.locator('#nodeWaiting')).toBeVisible()
  }
  const openIntroductions = async (page: Page) => {
    await openRoomDetails(page)
    await page.getByRole('button', { name: 'Room introductions', exact: true }).click()
    return page.getByRole('dialog', { name: 'Room introductions' })
  }
  try {
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Derby organisers', generateSecretKey(), monitor)
    const sponsor = await nodeGuest(browser, baseURL!, fixture, contexts, log, sponsorKey)
    monitor(sponsor)
    await ask(sponsor, link)
    await owner.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(sponsor.locator('#chatInput')).toBeVisible()
    const create = await openIntroductions(sponsor)
    await expect(create.getByLabel('Guest’s KithMoot account key')).toBeFocused()
    await expect(create.getByLabel('Sponsor account keys')).toBeHidden()
    await create.getByLabel('Guest’s KithMoot account key').fill(npubEncode(getPublicKey(mayaKey)))
    await create.getByRole('button', { name: 'Create introduction', exact: true }).click()
    const sealed = create.getByLabel('Sealed introduction')
    await expect(sealed).toBeVisible()
    const envelope = await sealed.inputValue()
    expect(envelope.startsWith('kithmoot-intro1:')).toBe(true)
    expect(envelope).not.toContain(getPublicKey(mayaKey))
    await sponsor.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true, value: async () => { throw new DOMException('Denied', 'NotAllowedError') },
    }))
    await create.getByRole('button', { name: 'Copy introduction' }).click()
    await expect(sealed).toBeFocused()
    await expect(create.getByRole('status')).toContainText('Copy it manually')
    await create.getByRole('button', { name: 'Done', exact: true }).click()

    await owner.setViewportSize({ width: 320, height: 720 })
    const openReview = async () => {
      const composer = await openIntroductions(owner)
      await composer.getByRole('button', { name: 'Review introductions', exact: true }).click()
      return owner.getByRole('dialog', { name: 'Review introductions' })
    }
    const openSponsors = async () => {
      await openRoomDetails(owner)
      await owner.getByRole('button', { name: 'Manage sponsors', exact: true }).click()
      return owner.getByRole('dialog', { name: 'Manage sponsors' })
    }
    await openRoomDetails(owner)
    await owner.getByRole('button', { name: 'Sponsor a bot', exact: true }).click()
    const untimed = owner.getByRole('dialog', { name: 'Sponsor a bot' })
    await expect(untimed).toContainText('an end time in the next 24 hours')
    await expect(untimed.getByRole('button', { name: 'Create bot sponsorship', exact: true })).toBeHidden()
    await untimed.getByRole('button', { name: 'Done', exact: true }).click()
    const refused = await openReview()
    await refused.getByLabel('Paste an introduction from a sponsor').fill(envelope)
    await refused.getByRole('button', { name: 'Check and save introduction' }).click()
    await expect(refused.getByRole('status')).toContainText('not an approved sponsor')
    await refused.getByRole('button', { name: 'Done', exact: true }).click()
    await owner.evaluate(key => {
      const now = Math.floor(Date.now() / 1000)
      localStorage.setItem('kithmoot.contact.v1.' + key, JSON.stringify({ p: key, name: 'Morgs', rz: key,
        eph: 'fixture', relays: [], boxes: [], issued: now, expires: now + 86400, readAt: now }))
    }, getPublicKey(sponsorKey))
    const settings = await openSponsors()
    expect(await settings.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth)).toBe(true)
    await expect(settings.getByLabel('Guest’s KithMoot account key')).toBeHidden()
    await expect(settings.getByRole('button', { name: 'Done', exact: true })).toBeInViewport()
    await settings.getByRole('combobox', { name: 'Add a saved contact', exact: true }).selectOption(getPublicKey(sponsorKey))
    await expect(settings.getByRole('list', { name: 'Individual sponsors' })).toContainText('Morgs')
    await settings.getByRole('button', { name: 'Save sponsors', exact: true }).click()
    await settings.getByRole('button', { name: 'Done', exact: true }).click()
    const accepted = await openReview()
    await accepted.getByLabel('Paste an introduction from a sponsor').fill(envelope)
    await accepted.getByRole('button', { name: 'Check and save introduction' }).click()
    await expect(accepted.getByRole('status')).toContainText('ready to match')
    await accepted.getByRole('button', { name: 'Done', exact: true }).click()
    await owner.setViewportSize({ width: 1100, height: 860 })
    await owner.locator('#roomSheetClose').click()

    const maya = await nodeGuest(browser, baseURL!, fixture, contexts, log, mayaKey)
    monitor(maya)
    await ask(maya, link)
    const knock = owner.locator('.approvalCard.knock')
    await expect(knock).toContainText('Private introduction from Morgs')
    await expect(maya.locator('#chatInput')).toBeHidden()
    expect(fixture.ledger.active()).toHaveLength(2)
    await expect(sponsor.locator('.approvalCard.knock')).toHaveCount(0)

    const review = await openSponsors()
    await review.getByRole('button', { name: 'Remove Morgs', exact: true }).click()
    await review.getByRole('button', { name: 'Save sponsors', exact: true }).click()
    await expect(review.getByRole('status')).toContainText('Sponsors saved')
    await review.getByRole('button', { name: 'Done', exact: true }).click()
    await owner.locator('#roomSheetClose').click()
    await expect(knock).not.toContainText('Private introduction from')
    await expect(maya.locator('#chatInput')).toBeHidden()

    await knock.getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(maya.locator('#chatInput')).toBeVisible()
    await maya.locator('#chatInput').fill('Ready for the meeting')
    await maya.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('Ready for the meeting')
    expect(introductionTraffic).toEqual([])
  } finally {
    await Promise.all(contexts.map(context => context.close()))
    await fixture.close()
  }
})

test('a sponsored headless bot uses a nested sponsor group, waits for the keeper and loses access on removal', async ({ browser, baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY || browserName !== 'chromium', 'requires Chromium and the checked private native relay')
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true })
  const contexts: BrowserContext[] = [], log: string[] = []
  const bot = localIdentity(generateSecretKey()), keeperKey = generateSecretKey(), deviceSk = generateSecretKey()
  const abort = new AbortController()
  let joining: Promise<RoomAgent> | undefined, agent: RoomAgent | undefined
  class LocalSocket extends NativeSocket {
    constructor(url: string) {
      if (new URL(url).origin !== 'wss://node.example') throw Error('Unexpected bot route')
      super(fixture.websocket, { ca: fixture.native.certificate })
    }
  }
  const fetcher: typeof fetch = (request, init) => {
    const url = new URL(String(request))
    if (url.origin !== fixture.native.origin) throw Error('Unexpected bot endpoint')
    const headers = new Headers(init?.headers)
    headers.set('x-forwarded-for', '192.0.2.9')
    return fetch(fixture.desk + url.pathname, { ...init, headers })
  }
  try {
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Finite bot meeting', keeperKey, undefined, true)
    const hosted = parseNodeRoomLink(link, Math.floor(Date.now() / 1000))!
    await owner.setViewportSize({ width: 320, height: 750 })
    await openRoomDetails(owner)
    await owner.getByRole('button', { name: 'Manage sponsors', exact: true }).click()
    const dialog = owner.locator('#nodeIntroductions')
    await dialog.getByRole('button', { name: 'Edit sponsor groups', exact: true }).click()
    await expect(dialog).toHaveAccessibleName('Sponsor groups')
    await dialog.getByLabel('Group name').fill('Crew')
    await dialog.locator('#nodeSponsorEditor').getByText('Add or edit public keys', { exact: true }).click()
    await dialog.getByLabel('Account keys, one per line').fill(npubEncode(getPublicKey(keeperKey)))
    await dialog.getByRole('button', { name: 'Save group', exact: true }).click()
    await dialog.getByLabel('Group to edit').selectOption({ label: 'New group' })
    await dialog.getByLabel('Group name').fill('Monthly meeting')
    await dialog.getByRole('checkbox', { name: 'Crew', exact: true }).check()
    await dialog.getByRole('button', { name: 'Save group', exact: true }).click()
    await dialog.getByRole('button', { name: 'Back to room sponsors' }).click()
    await dialog.getByLabel('Sponsor group', { exact: true }).selectOption({ label: 'Monthly meeting' })
    await expect(dialog.getByRole('list', { name: 'Sponsor group members' }).locator('li')).toHaveAttribute('title', npubEncode(getPublicKey(keeperKey)))
    await expect(dialog.getByRole('list', { name: 'Sponsor group members' })).not.toContainText(npubEncode(getPublicKey(keeperKey)))
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await dialog.getByRole('button', { name: 'Save sponsors', exact: true }).click()
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await owner.getByRole('button', { name: 'Sponsor a bot', exact: true }).click()
    await expect(dialog).toHaveAccessibleName('Sponsor a bot')
    await dialog.getByLabel('Bot’s KithMoot account key').fill(npubEncode(bot.pubkey))
    await dialog.getByRole('button', { name: 'Create bot sponsorship', exact: true }).click()
    await expect(dialog.getByLabel('Sealed introduction')).toBeVisible()
    const sponsorship = await dialog.getByLabel('Sealed introduction').inputValue()
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await owner.getByRole('button', { name: 'Room introductions', exact: true }).click()
    await dialog.getByRole('button', { name: 'Review introductions', exact: true }).click()
    await dialog.getByLabel('Paste an introduction from a sponsor').fill(sponsorship)
    await dialog.getByRole('button', { name: 'Check and save introduction' }).click()
    await expect(dialog.getByRole('status')).toContainText('ready to match')
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await owner.locator('#roomSheetClose').click()
    await owner.setViewportSize({ width: 1100, height: 860 })

    const joinBot = () => RoomAgent.join({ link, name: 'Note-taking bot', identity: bot, deviceSk,
      nodeOptions: { fetcher, websocketImplementation: LocalSocket as unknown as typeof WebSocket, signal: abort.signal } })
    joining = joinBot()
    void joining.catch(() => {})
    const knock = owner.locator('.approvalCard.knock')
    await expect(knock).toContainText('Bot sponsored by')
    expect(fixture.ledger.active()).toHaveLength(1)
    await knock.getByRole('button', { name: 'Let in', exact: true }).click()
    agent = await joining
    expect(agent.roomId).toBe(hosted.room)
    expect(agent.relays).toEqual([hosted.relay])
    await agent.chat.send('Notes are ready.')
    await expect(owner.locator('#chatLog')).toContainText('Notes are ready.')
    const ending = fixture.ledger.active().find(grant => grant.device === agent!.device)
    expect(ending?.expiration).toBe(hosted.endsAt)
    await agent.leave()
    joining = joinBot()
    agent = await joining
    expect(agent.device).toBe(ending?.device)
    expect(fixture.ledger.active()).toHaveLength(2)
    let withdrawn = false
    agent.onRemoved(() => { withdrawn = true })
    await openRoomDetails(owner)
    await owner.locator('#hostPanel summary').click()
    const row = owner.locator('#hostList .hostRow').filter({ hasText: 'Note-taking bot' })
    await row.getByRole('button', { name: 'Remove', exact: true }).click()
    await owner.locator('#actionConfirm').click()
    await expect.poll(() => fixture.ledger.active().length).toBe(1)
    await expect.poll(() => withdrawn).toBe(true)
    await expect(agent.chat.send('This must not reach the room.')).rejects.toThrow()
  } finally {
    abort.abort()
    await joining?.catch(() => {})
    await agent?.leave().catch(() => {})
    await Promise.all(contexts.map(context => context.close()))
    await fixture.close()
  }
})

test('a hosted moderator assignment requires two distinct sealed Veil endorsements', async ({ browser, baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY || !process.env.E2E_NODE_SPRY_BINARY || browserName !== 'chromium', 'requires Chromium and private relay and TURN')
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { turnPorts: { udpTcp: 34806, tls: 53513 } })
  const contexts: BrowserContext[] = [], log: string[] = [], leaked: string[] = []
  const candidateKey = generateSecretKey()
  const endorsers = Array.from({ length: 3 }, generateSecretKey)
  const inspect = (page: Page) => {
    const scan = (text: string) => { if (/kithmoot-endorse(?:ment1|\-request1):|kithmoot-moderator-endorsement-v1/.test(text)) leaked.push(text) }
    page.on('websocket', socket => socket.on('framesent', frame => scan(String(frame.payload))))
    page.on('request', request => scan(request.url() + (request.postData() ?? '')))
  }
  const open = async (page: Page) => {
    await openRoomDetails(page)
    await page.getByRole('button', { name: 'Moderator endorsements', exact: true }).click()
    return page.getByRole('dialog', { name: 'Moderator endorsements' })
  }
  try {
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Moderated Veil meeting', generateSecretKey(), inspect)
    const guest = await nodeGuest(browser, baseURL!, fixture, contexts, log, candidateKey)
    inspect(guest)
    await openRoomUrl(guest, link)
    await guest.getByRole('button', { name: 'Sign in with Nostr', exact: true }).click()
    await guest.getByRole('button', { name: /Browser extension/ }).click()
    await guest.getByRole('button', { name: 'Ask to join', exact: true }).click()
    await owner.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible()
    await openCall(owner)
    await openCall(guest)
    await openCallMeeting(owner)
    await owner.locator('#meetingModeToggle').click()
    await expect(guest.locator('#meetingNotice')).toBeVisible()
    await owner.getByRole('button', { name: 'Close Run as a meeting' }).click()
    let keeper = await open(owner)
    await keeper.getByLabel('Approvers’ public endorsement keys').fill(endorsers.map(key => npubEncode(getPublicKey(key))).join('\n'))
    await keeper.getByRole('button', { name: 'Save approvers' }).click()
    await keeper.getByRole('button', { name: 'Done', exact: true }).click()
    await owner.locator('#roomSheetClose').click()
    await chooseCallMore(owner, 'Room mixer…')
    await owner.locator('#studioMember').selectOption(getPublicKey(candidateKey))
    await owner.locator('#studioRole').selectOption('moderator')
    await owner.getByRole('button', { name: 'Apply role' }).click()
    await expect(owner.getByRole('dialog', { name: 'Room mixer' })).toContainText('collect two endorsements')
    await owner.getByRole('dialog', { name: 'Room mixer' }).getByRole('button', { name: 'Done' }).click()

    keeper = await open(owner)
    await keeper.getByLabel('Who should moderate this call?').selectOption(getPublicKey(candidateKey))
    await keeper.getByRole('button', { name: 'Request endorsements' }).click()
    const approver = await open(guest)
    await expect(approver.getByLabel('Paste the keeper’s private request')).toBeFocused()
    let first = ''
    for (const [index, key] of endorsers.slice(0, 2).entries()) {
      if (index > 0) await approver.getByRole('button', { name: 'Open another request' }).click()
      await keeper.getByRole('button', { name: 'Share requests' }).click()
      await expect(keeper.getByLabel('Paste a sealed reply')).toBeHidden()
      await keeper.getByLabel('Which approver should receive this request?').selectOption(getPublicKey(key))
      await keeper.getByRole('button', { name: 'Prepare private request' }).click()
      await approver.getByLabel('Paste the keeper’s private request').fill(await keeper.getByLabel('Share this request privately with the chosen approver').inputValue())
      await approver.getByLabel('Choose your private endorsement key file').setInputFiles({
        name: 'endorsement.key', mimeType: 'text/plain', buffer: Buffer.from(Buffer.from(key).toString('hex')),
      })
      await approver.getByRole('button', { name: 'Review candidate', exact: true }).click()
      await expect(approver.locator('#moderatorReviewDetails')).toContainText('Moderation requested for')
      await expect(approver.getByLabel('Paste the keeper’s private request')).toBeHidden()
      await approver.getByText('Check the candidate’s account key', { exact: true }).click()
      await expect(approver.locator('#moderatorCandidateKey')).toHaveText(npubEncode(getPublicKey(candidateKey)))
      await approver.getByRole('button', { name: 'Endorse this candidate', exact: true }).click()
      const response = approver.getByLabel('Sealed endorsement to share privately')
      await expect(response).toHaveValue(/^kithmoot-endorsement1:/)
      const sealed = await response.inputValue()
      await keeper.getByRole('button', { name: 'Check replies' }).click()
      await expect(keeper.getByLabel('Which approver should receive this request?')).toBeHidden()
      await keeper.getByLabel('Paste a sealed reply').fill(sealed)
      await keeper.getByRole('button', { name: 'Check endorsement' }).click()
      await expect(keeper.locator('#moderatorProgress')).toContainText(`${index + 1} of 2 endorsements`)
      if (index === 0) {
        first = sealed
        await expect(keeper.getByRole('button', { name: 'Assign moderator' })).toBeHidden()
      }
    }
    await keeper.getByLabel('Paste a sealed reply').fill(first)
    await keeper.getByRole('button', { name: 'Check endorsement' }).click()
    await expect(keeper.locator('#moderatorEndorsementStatus')).toHaveText('This endorsement was already counted.')
    await keeper.getByRole('button', { name: 'Assign moderator' }).click()
    await expect(keeper.locator('#moderatorEndorsementStatus')).toHaveText('Moderator role assigned.')
    await approver.getByRole('button', { name: 'Done', exact: true }).click()
    await guest.locator('#roomSheetClose').click()
    await chooseCallMore(guest, 'Room mixer…')
    await expect(guest.locator('#studioAccess')).toContainText('moderator')
    expect(leaked).toEqual([])
  } finally {
    await Promise.all(contexts.map(context => context.close()))
    await fixture.close()
  }
})

test('a private node room shares profiles and guest name changes without kind-0 or image lookups', async ({ browser, baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(90_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true })
  const contexts: BrowserContext[] = [], publicTraffic: string[] = []
  const image = 'https://profile-image.example/portrait.png'
  const pictureFile = { name: 'profile.png', mimeType: 'image/png',
    buffer: readFileSync(new URL('../desktop/icons/kithmoot-128.png', import.meta.url)) }
  const monitor = (page: Page) => {
    page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
      const [op, event, ...filters] = JSON.parse(String(payload))
      if (op === 'REQ' && filters.some((filter: { kinds?: number[] }) => filter.kinds?.includes(0)) ||
          op === 'EVENT' && event.kind === 0) publicTraffic.push(socket.url())
    }))
    page.on('request', request => {
      if (request.url().startsWith('https://profile-image.example/')) publicTraffic.push(request.url())
    })
  }
  try {
    const ownerKey = generateSecretKey()
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, [], 'Private profiles', ownerKey, monitor)
    publicTraffic.length = 0
    await owner.context().route('https://profile-image.example/**', route => route.abort())
    const guest = await nodeGuest(browser, baseURL!, fixture, contexts, [])
    monitor(guest)
    await guest.context().route('https://profile-image.example/**', route => route.abort())
    await openRoomUrl(guest, link)
    const door = guest.getByRole('dialog', { name: 'Ask to join this room?' })
    await expect(door.getByRole('button', { name: 'Sign in with Nostr', exact: true })).toBeVisible()
    await door.getByLabel('Your name').fill('Ari')
    await door.getByRole('button', { name: 'Ask to join', exact: true }).click()
    const request = owner.locator('.approvalCard.knock')
    await expect(request).toContainText('Ari wants to join')
    await request.getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible()
    await guest.locator('#chatInput').fill('I joined with just a name.')
    await guest.locator('#chatInput').press('Enter')
    const sender = (page: Page, name: string) => page.locator('#chatLog').getByRole('button', { name: `View details for ${name}`, exact: true })
    await expect(sender(owner, 'Ari')).toBeVisible()

    await openRoomInfoPage(guest, 'How you appear')
    await guest.getByLabel('Your name in this room').fill('Ari Live')
    await guest.getByRole('button', { name: 'Save name', exact: true }).click()
    await expect(guest.locator('#guestNameStatus')).toHaveText('Name updated in this room.')
    await expect(sender(owner, 'Ari Live')).toBeVisible()
    await expect(sender(owner, 'Ari')).toHaveCount(0)
    await guest.locator('#roomSheetClose').click()

    await openRoomInfoPage(owner, 'How you appear')
    const share = owner.getByRole('button', { name: 'Share Nostr profile', exact: true })
    const signedProfile = { kind: 0, tags: [], created_at: Math.floor(Date.now() / 1000),
      content: JSON.stringify({ name: 'Nostr host', picture: image, nip05: 'host@profile-image.example' }) }
    for (const key of [generateSecretKey(), ownerKey]) {
      await share.click()
      await owner.getByLabel('Signed kind 0 event (JSON)').fill(JSON.stringify(finalizeEvent(signedProfile, key)))
      await owner.getByRole('button', { name: 'Share profile', exact: true }).click()
      await expect(owner.locator('#roomProfileStatus')).toHaveText(key === ownerKey
        ? 'Profile shared with this room.' : 'Paste a signed kind 0 from this Nostr account.')
    }
    await owner.getByRole('button', { name: 'Set profile photo', exact: true }).click()
    const editor = owner.getByRole('dialog', { name: 'Photo for Nostr host', exact: true })
    await editor.locator('input[type=file]').setInputFiles(pictureFile)
    await editor.getByRole('button', { name: 'Share photo', exact: true }).click()
    await expect(editor).toBeHidden()
    await owner.locator('#roomSheetClose').click()
    await owner.locator('#chatInput').fill('Hello from the host.')
    await owner.locator('#chatInput').press('Enter')
    for (const page of [owner, guest]) {
      const avatar = sender(page, 'Nostr host').locator('img.avatar')
      await expect(avatar).toHaveAttribute('src', /^data:image\/(?:png|webp);base64,/)
      expect(await avatar.evaluate(async (img: HTMLImageElement) => { await img.decode(); return img.naturalWidth })).toBeGreaterThan(0)
    }
    await owner.reload()
    await expect(sender(owner, 'Nostr host').locator('img.avatar')).toHaveAttribute('src', /^data:image\//)
    await openRoomInfoPage(owner, 'How you appear')
    await owner.getByRole('button', { name: 'Set profile photo', exact: true }).click()
    await editor.getByRole('button', { name: 'Remove photo', exact: true }).click()
    await expect(sender(guest, 'Nostr host').locator('img.avatar')).toHaveCount(0)

    await owner.locator('#roomInfoBack').click()
    await owner.locator('#hostPanel > summary').click()
    await owner.locator('#hostList').getByRole('button', { name: 'Remove', exact: true }).click()
    await owner.getByRole('button', { name: 'Remove from room', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeHidden()
    await expect.poll(() => fixture.ledger.active().length).toBe(1)
    expect(publicTraffic).toEqual([])
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await fixture.close()
  }
})

test('a hosted invite can connect a Nostr signer before asking to join', async ({ browser, baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true })
  const contexts: BrowserContext[] = [], log: string[] = []
  const picture = 'https://profile-image.example/guest.png'
  const imageRequests: string[] = []
  let guest: Page | undefined
  try {
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Sign in at the door')
    const key = generateSecretKey()
    guest = await nodeGuest(browser, baseURL!, fixture, contexts, log, key)
    for (const context of contexts) await context.route(picture, route => {
      imageRequests.push(route.request().url())
      return route.abort()
    })
    guest.on('websocket', socket => {
      log.push('guest socket ' + new URL(socket.url()).host)
      socket.on('socketerror', error => log.push('guest socket error ' + error))
      socket.on('framesent', ({ payload }) => log.push('guest socket sent ' + JSON.parse(String(payload))[0]))
    })
    await guest.context().addInitScript(({ origin, profile }) => {
      if (location.origin === origin) localStorage.setItem('kithmoot.own-room-profile.v1.' + profile.pubkey, JSON.stringify({ event: profile }))
    }, { origin: new URL(baseURL!).origin,
      profile: finalizeEvent({ kind: 0, tags: [], created_at: Math.floor(Date.now() / 1000), content: JSON.stringify({ name: 'Nostr guest', picture }) }, key) })
    await openRoomUrl(guest, link)
    await guest.evaluate(async ({ picture, bytes }) => {
      const cache = await caches.open('kithmoot-people-pictures-v1')
      await cache.put(picture, new Response(Uint8Array.from(bytes), {
        headers: { 'Content-Type': 'image/png', 'X-KithMoot-Expires': String(Date.now() + 60_000) },
      }))
    }, { picture, bytes: [...readFileSync(new URL('../desktop/icons/kithmoot-128.png', import.meta.url))] })
    await guest.getByRole('button', { name: 'Sign in with Nostr', exact: true }).click()
    await guest.getByRole('button', { name: /Browser extension/ }).click()
    await guest.getByRole('button', { name: 'Ask to join', exact: true }).click()
    await expect(owner.locator('.approvalCard.knock')).toContainText('Nostr guest wants to join')
    await owner.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible()
    await openRoomInfoPage(guest, 'How you appear')
    await expect(guest.locator('#sendingIdentity')).toContainText('Nostr guest')
    await expect(guest.locator('#guestNameForm')).toBeHidden()
    await guest.locator('#roomSheetClose').click()
    await guest.locator('#chatInput').fill('My profile arrived with me.')
    await guest.locator('#chatInput').press('Enter')
    const guestAvatar = owner.locator('#chatLog').getByRole('button', { name: 'View details for Nostr guest', exact: true }).locator('img.avatar')
    await expect(guestAvatar).toHaveAttribute('src', /^data:image\/(?:png|webp);base64,/)
    expect(imageRequests).toEqual([])
  } catch (error) {
    if (guest) log.push(await guest.locator('body').ariaSnapshot())
    await test.info().attach('signed-in admission', { body: log.join('\n'), contentType: 'text/plain' })
    throw error
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await fixture.close()
  }
})

test('admitted members can share and remove a logo in a room created on a node', async ({ browser, baseURL, browserName }, info) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(90_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true })
  const contexts: BrowserContext[] = []
  try {
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, [], 'Room logo on the node')
    const guest = await nodeGuest(browser, baseURL!, fixture, contexts, [], generateSecretKey())
    await openRoomUrl(guest, link)
    await guest.getByRole('button', { name: 'Sign in with Nostr', exact: true }).click()
    await guest.getByRole('button', { name: /Browser extension/ }).click()
    await guest.getByRole('button', { name: 'Ask to join', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeHidden()
    await owner.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible()

    await openRoomInfoPage(owner, 'Name and picture')
    const changeLogo = owner.getByRole('button', { name: 'Change room logo' })
    await expect(changeLogo).toBeVisible({ timeout: 5000 })
    await owner.screenshot({ path: info.outputPath('node-room-logo-settings.png') })
    await changeLogo.click()
    const editor = owner.locator('.logoEditor')
    await editor.locator('input[type=file]').setInputFiles({
      name: 'node-room-logo.png', mimeType: 'image/png',
      buffer: readFileSync(new URL('../app/public/emoji/rainbow.png', import.meta.url)),
    })
    await editor.locator('[data-action=save]').click()
    await expect(editor).toHaveCount(0)
    const roomLogo = guest.locator('#roomLogo img')
    await expect(roomLogo).toHaveAttribute('src', /^data:image\/(?:png|webp);base64,/)
    const src = await roomLogo.getAttribute('src')
    await guest.reload()
    await expect(roomLogo).toHaveAttribute('src', src!, { timeout: 30000 })
    await expect(guest.locator('#attachToggle')).toBeHidden()
    await guest.screenshot({ path: info.outputPath('node-room-logo.png') })

    await changeLogo.click()
    await editor.getByRole('button', { name: 'Remove room logo' }).click()
    await expect(roomLogo).toHaveCount(0)
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await fixture.close()
  }
})

test('a node room participant photo stays on the device and survives reopening', async ({ browser, baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true })
  const contexts: BrowserContext[] = []
  try {
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, [], 'Private photo')
    const guest = await nodeGuest(browser, baseURL!, fixture, contexts, [])
    await openRoomUrl(guest, link)
    if (await guest.locator('#displayName').isVisible()) await guest.locator('#displayName').fill('Guest')
    await guest.getByRole('button', { name: 'Ask to join', exact: true }).click()
    await owner.locator('.approvalCard.knock').getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible()
    await guest.locator('#chatInput').fill('A message in the private room')
    await guest.locator('#chatInput').press('Enter')

    const requests: string[] = [], appOrigin = new URL(baseURL!).origin
    owner.on('request', request => {
      if (request.resourceType() === 'image' && /^https?:/.test(request.url()) && new URL(request.url()).origin !== appOrigin) {
        requests.push(request.url())
      }
    })
    const sender = owner.locator('#chatLog').getByRole('button', { name: 'View details for Guest', exact: true })
    const avatar = sender.locator('img.avatar')
    const card = owner.getByRole('dialog', { name: 'Participant details' })
    const editor = owner.getByRole('dialog', { name: 'Photo for Guest' })
    await sender.click()
    await card.getByRole('button', { name: 'Set photo on this device' }).click()
    await editor.locator('input[type=file]').setInputFiles({
      name: 'guest-photo.png', mimeType: 'image/png',
      buffer: readFileSync(new URL('../desktop/icons/kithmoot-128.png', import.meta.url)),
    })
    await editor.getByRole('button', { name: 'Save photo', exact: true }).click()
    await expect(card.locator('img.avatar')).toHaveAttribute('src', /^data:image\/(?:png|webp);base64,/)
    await card.getByRole('button', { name: 'Close participant details' }).click()
    await expect(avatar).toBeVisible()
    expect(await avatar.evaluate(async (image: HTMLImageElement) => { await image.decode(); return image.naturalWidth })).toBeGreaterThan(0)
    await expect(guest.locator('#chatLog img.avatar')).toHaveCount(0)

    await owner.reload()
    await expect(avatar).toBeVisible()
    await sender.click()
    await card.getByRole('button', { name: 'Set photo on this device' }).click()
    await editor.getByRole('button', { name: 'Remove photo', exact: true }).click()
    await expect(card.locator('img.avatar')).toHaveCount(0)
    await card.getByRole('button', { name: 'Close participant details' }).click()
    await expect(avatar).toHaveCount(0)
    expect(requests).toEqual([])
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await fixture.close()
  }
})

// 11 November: a guest knocked while the owner's screen showed another page,
// and waited a minute with nobody told.
test('a guest who knocks on a node room while its owner is on the start page is let in from there', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(300_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34794, tls: 53503 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], log: string[] = []
  try {
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Knock from afar')
    await owner.locator('#appHome').click()
    await expect(owner.getByRole('button', { name: 'Open Knock from afar' })).toBeVisible({ timeout: 60_000 })

    const guest = await nodeGuest(browser, baseURL!, fixture, contexts, log)
    await guest.setViewportSize({ width: 390, height: 844 })
    await openRoomUrl(guest, link)
    if (await guest.locator('#displayName').isVisible()) await guest.locator('#displayName').fill('Guest')
    await expect(guest.locator('#actionDialog')).toContainText('The room host can approve your request.')
    await guest.getByRole('button', { name: 'Ask to join' }).click({ timeout: 60_000 })
    const waiting = guest.getByRole('dialog', { name: 'Waiting for the room host' })
    await expect(waiting).toContainText('Hosted on node.example.')
    await expect(waiting).toContainText('Ask the host to open this room in KithMoot and look for your request.')
    await expect(waiting.getByRole('button', { name: 'Cancel request' })).toBeInViewport()

    const card = owner.locator('#awayKnocks .approvalCard.knock')
    await expect(card).toContainText('wants to join Knock from afar', { timeout: 60_000 })
    await expect(card).toContainText('Guest')
    await expect(card).toContainText('Letting them in opens the room.')
    await waiting.getByRole('button', { name: 'Run diagnostics' }).click()
    const diagnostics = guest.locator('#diagnostics')
    await expect(diagnostics).toContainText('Room invitation')
    await expect(diagnostics).toContainText('This device is waiting for someone with room access.')
    await expect(diagnostics).toContainText('Ask the room owner to open the room')
    log.push('--- owner lets them in from the start page')
    // A guest's device asks the open room for its key, so yes opens the room,
    // and the room lets them in without asking the owner a second time.
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(owner.locator('#roomTitle')).toHaveText('Knock from afar', { timeout: 60_000 })
    await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await expect(owner.locator('.approvalCard.knock')).toHaveCount(0)
    await diagnostics.getByRole('button', { name: 'Check again' }).click()
    await expect(diagnostics).toContainText('This device opened the room.')
    await diagnostics.getByRole('button', { name: 'Close', exact: true }).click()
    await guest.locator('#chatInput').fill('Hello from outside'); await guest.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('Hello from outside', { timeout: 60_000 })
    await owner.locator('#chatInput').fill('Welcome in'); await owner.locator('#chatInput').press('Enter')
    await expect(guest.locator('#chatLog')).toContainText('Welcome in', { timeout: 60_000 })
  } finally {
    console.log('node requests:\n' + log.join('\n'))
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
})

test('a knock on a node room while its owner is in another room names its room, and opening that room keeps it', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(300_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34796, tls: 53505 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], log: string[] = []
  try {
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Knocked on')
    await owner.locator('#appHome').click()
    await owner.locator('#homeNewRoom').click({ timeout: 60_000 })
    await owner.locator('#roomName').fill('Somewhere else')
    await owner.locator('#create').click()
    await expect(owner.locator('#roomTitle')).toHaveText('Somewhere else', { timeout: 60_000 })

    const guest = await nodeGuest(browser, baseURL!, fixture, contexts, log)
    await openRoomUrl(guest, link)
    if (await guest.locator('#displayName').isVisible()) await guest.locator('#displayName').fill('Guest')
    await guest.getByRole('button', { name: 'Ask to join' }).click({ timeout: 60_000 })

    // Not above this room's conversation, as if it were for this room.
    const away = owner.locator('#awayKnocks .approvalCard.knock')
    await expect(away).toContainText('wants to join Knocked on', { timeout: 60_000 })
    await expect(owner.locator('#approvals .approvalCard.knock')).toHaveCount(0)
    await away.getByRole('button', { name: 'Open room', exact: true }).click()
    await expect(owner.locator('#roomTitle')).toHaveText('Knocked on', { timeout: 60_000 })
    // The room's own keeper takes the knock over: one card, now above its conversation.
    const here = owner.locator('#approvals .approvalCard.knock')
    await expect(here).toHaveCount(1, { timeout: 60_000 })
    await expect(away).toHaveCount(0)
    await here.getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await guest.locator('#chatInput').fill('In at last'); await guest.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('In at last', { timeout: 60_000 })
  } finally {
    console.log('node requests:\n' + log.join('\n'))
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
})

// 13 November: a node room made from inside another kept the old room's
// conversation under the new room's title, then turned back into the old room.
test('a moderated node room started from inside another node room resumes after interrupted enrolment', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(300_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34800, tls: 53509 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], log: string[] = []
  try {
    const { owner, link: first } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'First on the node')
    await owner.locator('#chatInput').fill('said in the first node room'); await owner.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('said in the first node room', { timeout: 60_000 })

    log.push('--- owner starts a second node room from inside the first')
    await owner.locator('#newMenuButton').click()
    await owner.getByRole('menuitem', { name: 'New room' }).click()
    await owner.locator('#roomName').fill('Second on the node')
    await expect(owner.locator('#roomOnNode')).toBeChecked()
    await owner.getByRole('radio', { name: 'Moderated call' }).check()
    const enrol = 'https://node.example/node/v1/enrol'
    await owner.route(enrol, route => route.request().method() === 'POST' ? route.fulfill({
      status: 403, json: { code: 'refused' }, headers: { 'access-control-allow-origin': new URL(baseURL!).origin },
    }) : route.fallback())
    await owner.locator('#create').click()
    await expect(owner.locator('#createError')).toBeVisible()
    const pending = parseNodeRoomLink(owner.url(), Math.floor(Date.now() / 1000))
    expect(pending?.room).toBeTruthy()
    await owner.unroute(enrol)
    await owner.reload()
    await owner.getByRole('button', { name: 'Continue as Owner', exact: true }).click()
    await expect(owner.locator('#roomTitle')).toHaveText('Second on the node', { timeout: 60_000 })
    await expect(owner.locator('#chatInput')).toBeVisible({ timeout: 60_000 })
    await expect(owner.locator('#chatInput')).toBeEditable({ timeout: 60_000 })
    await expect(owner.locator('#meetingModeToggle')).toHaveAttribute('aria-pressed', 'true')
    await expect(owner.locator('#chatLog')).not.toContainText('said in the first node room')
    const second = await owner.locator('#shareUrl').inputValue()
    expect(second).not.toBe(first)
    expect(parseNodeRoomLink(second, Math.floor(Date.now() / 1000))?.room).toBe(pending?.room)
    expect(pending?.room).not.toBe(parseNodeRoomLink(first, Math.floor(Date.now() / 1000))?.room)

    const guest = await nodeGuest(browser, baseURL!, fixture, contexts, log)
    await openRoomUrl(guest, second)
    if (await guest.locator('#displayName').isVisible()) await guest.locator('#displayName').fill('Guest')
    await guest.getByRole('button', { name: 'Ask to join' }).click({ timeout: 60_000 })
    const card = owner.locator('#approvals .approvalCard.knock')
    await expect(card).toHaveCount(1, { timeout: 60_000 })
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await expect(guest.locator('#roomTitle')).toHaveText('Second on the node', { timeout: 60_000 })
    await expect(guest.locator('#meetingNoticeText')).toContainText('only speakers')
    await guest.locator('#chatInput').fill('the guest is in the second room'); await guest.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('the guest is in the second room', { timeout: 60_000 })
    await owner.locator('#chatInput').fill('the owner answers in the second room'); await owner.locator('#chatInput').press('Enter')
    await expect(guest.locator('#chatLog')).toContainText('the owner answers in the second room', { timeout: 60_000 })
    await expect(guest.locator('#chatLog')).not.toContainText('said in the first node room')
    await expect(owner.locator('#roomTitle')).toHaveText('Second on the node')

    log.push('--- owner renames the second room')
    await openRoomInfoPage(owner, 'Name and picture')
    await expect(owner.locator('#roomRename')).toBeVisible({ timeout: 60_000 })
    await owner.locator('#roomRenameInput').fill('Second renamed')
    await owner.locator('#roomRenameSave').click()
    for (const page of [owner, guest]) await expect(page.locator('#roomTitle')).toHaveText('Second renamed', { timeout: 60_000 })
  } finally {
    console.log('node requests:\n' + log.join('\n'))
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
})

// 14 November: destroying a room held the whole window until the app was
// restarted. Leaving is done in this page, so nothing a reload would wipe
// is lost, and the deleting behind it never touches the room opened next.
test('a node room that self-destructs or is ended leaves its owner on the rooms list at once, and their other node room stays whole', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(300_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34802, tls: 53511 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], log: string[] = []
  const nodeKeys = (page: Page, roomId: string) => page.evaluate(id => Object.keys(localStorage)
    .filter(key => /^kithmoot\.node-(?:room|device|access|keeper)\./.test(key) && key.endsWith(id)).length, roomId)
  const sentinel = (page: Page) => page.evaluate(() => (window as unknown as { e2eSentinel?: number }).e2eSentinel)
  const mark = (page: Page) => page.evaluate(() => { (window as unknown as { e2eSentinel?: number }).e2eSentinel = 1 })
  const roomOf = (link: string) => parseNodeRoomLink(link, Math.floor(Date.now() / 1000))!.room
  try {
    const { owner, link: keptLink } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Kept on the node')
    const kept = roomOf(keptLink)
    await owner.locator('#chatInput').fill('said in the kept room'); await owner.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('said in the kept room', { timeout: 60_000 })
    await owner.locator('#newMenuButton').click()
    await owner.getByRole('menuitem', { name: 'New room' }).click()
    await owner.locator('#roomName').fill('Doomed on the node')
    await expect(owner.locator('#roomOnNode')).toBeChecked()
    await owner.locator('#create').click()
    await expect(owner.locator('#roomTitle')).toHaveText('Doomed on the node', { timeout: 60_000 })
    await expect(owner.locator('#chatInput')).toBeEditable({ timeout: 60_000 })
    const doomed = roomOf(await owner.locator('#shareUrl').inputValue())
    expect(doomed).not.toBe(kept)
    await expect.poll(() => fixture.ledger.rooms().length, { timeout: 60_000 }).toBe(2)
    expect(await nodeKeys(owner, doomed)).toBeGreaterThan(0)

    log.push('--- owner makes the second room self-destruct now')
    await mark(owner)
    await openRoomDetails(owner)
    await owner.locator('#selfDestructNow').click()
    let confirmed = Date.now()
    await owner.locator('#actionConfirm').click()
    await expect(owner.locator('#roomArea')).toBeHidden({ timeout: 15_000 })
    console.log(`NODE-DESTRUCT-LEFT-MS ${Date.now() - confirmed}`)
    expect(Date.now() - confirmed).toBeLessThan(12_000)
    await expect(owner.locator('#roomBusyDialog')).toBeHidden()
    expect(await sentinel(owner)).toBe(1)
    await expect(owner.locator('#rooms')).toBeVisible()

    // The other room opens straight away, whatever the deleting behind it
    // is still doing, and the deleting leaves it alone.
    const openKept = owner.locator('#roomList').getByRole('button', { name: 'Open Kept on the node', exact: true })
    await expect(openKept).toBeEnabled({ timeout: 5_000 })
    await openKept.click()
    await expect(owner.locator('#roomTitle')).toHaveText('Kept on the node', { timeout: 60_000 })
    await expect(owner.locator('#chatInput')).toBeEditable({ timeout: 60_000 })
    await expect(owner.locator('#chatLog')).toContainText('said in the kept room', { timeout: 60_000 })
    await expect.poll(() => nodeKeys(owner, doomed), { timeout: 60_000 }).toBe(0)
    await expect.poll(() => fixture.ledger.rooms().length, { timeout: 60_000 }).toBe(1)
    await owner.locator('#chatInput').fill('still here after the other went'); await owner.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('still here after the other went', { timeout: 60_000 })
    await expect(owner.locator('#roomTitle')).toHaveText('Kept on the node')
    expect(await nodeKeys(owner, kept)).toBeGreaterThan(0)
    expect(await sentinel(owner)).toBe(1)

    log.push('--- owner ends the kept room, which self-destructs as every node room does')
    await openRoomDetails(owner)
    await owner.locator('#endRoom').click()
    confirmed = Date.now()
    await owner.locator('#actionConfirm').click()
    await expect(owner.locator('#roomArea')).toBeHidden({ timeout: 15_000 })
    console.log(`NODE-END-LEFT-MS ${Date.now() - confirmed}`)
    expect(Date.now() - confirmed).toBeLessThan(12_000)
    await expect(owner.locator('#roomBusyDialog')).toBeHidden()
    expect(await sentinel(owner)).toBe(1)
    await expect(owner.locator('#rooms')).toBeVisible()
    await expect.poll(() => nodeKeys(owner, kept), { timeout: 60_000 }).toBe(0)
    await expect.poll(() => fixture.ledger.rooms().length, { timeout: 60_000 }).toBe(0)
    await expect(owner.locator('#roomList .tombstoneRow')).toHaveCount(2, { timeout: 60_000 })
    await expect(owner.locator('#roomList .roomRow:not(.tombstoneRow)').filter({ hasText: /on the node/ })).toHaveCount(0)
  } finally {
    console.log('node requests:\n' + log.join('\n'))
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
})

// The owner keeps several devices signed in, and every one of them keeps the room.
test('with two of the owner\'s devices on their start pages, a yes on one lets the guest in and a second yes does no harm', async ({ baseURL, browserName }) => {
  test.skip(!process.env.E2E_NODE_SHELTER_BINARY, 'requires the checked private native relay executable')
  test.skip(browserName !== 'chromium', 'one browser is enough for this flow')
  test.setTimeout(420_000)
  const fixture = await nodeBrowserFixture(new URL(baseURL!).origin, { chatOnly: true, turnPorts: { udpTcp: 34798, tls: 53507 } })
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP node.example 127.0.0.1'] })
  const contexts: BrowserContext[] = [], log: string[] = []
  try {
    const key = generateSecretKey()
    const { owner, link } = await ownerWithNodeRoom(browser, baseURL!, fixture, contexts, log, 'Two keepers', key)
    await expect(owner.locator('#roomSyncStatus')).toContainText(/accepted by a relay|Up to date: 1 room/, { timeout: 60_000 })
    const second = await ownerSyncDevice(browser, baseURL!, fixture, key, contexts, 'second', log)
    const listed = second.getByRole('button', { name: 'Open Two keepers' })
    await expect(listed).toBeVisible({ timeout: 60_000 })
    await second.waitForTimeout(15_000)
    await listed.click()
    await expect(second.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await second.locator('#appHome').click()
    await owner.locator('#appHome').click()
    await expect(owner.getByRole('button', { name: 'Open Two keepers' })).toBeVisible({ timeout: 60_000 })
    await expect(second.getByRole('button', { name: 'Open Two keepers' })).toBeVisible({ timeout: 60_000 })

    const guest = await nodeGuest(browser, baseURL!, fixture, contexts, log)
    await openRoomUrl(guest, link)
    if (await guest.locator('#displayName').isVisible()) await guest.locator('#displayName').fill('Guest')
    await guest.getByRole('button', { name: 'Ask to join' }).click({ timeout: 60_000 })
    const ownerCard = owner.locator('#awayKnocks .approvalCard.knock'), secondCard = second.locator('#awayKnocks .approvalCard.knock')
    await expect(ownerCard).toContainText('wants to join Two keepers', { timeout: 60_000 })
    await expect(secondCard).toContainText('wants to join Two keepers', { timeout: 60_000 })

    await ownerCard.getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(guest.locator('#chatInput')).toBeVisible({ timeout: 90_000 })
    await guest.locator('#chatInput').fill('In through the first'); await guest.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('In through the first', { timeout: 60_000 })
    for (const wait of [5_000, 30_000, 40_000]) {
      await second.waitForTimeout(wait)
      log.push(`--- second device's card after a further ${wait / 1000} s: ${await secondCard.count()}`)
    }
    // A second yes from the other device, as the owner might give it.
    if (await secondCard.count()) {
      log.push('--- second device says yes too')
      await secondCard.getByRole('button', { name: 'Let in', exact: true }).click()
      await expect(second.locator('#roomTitle')).toHaveText('Two keepers', { timeout: 60_000 })
      await second.waitForTimeout(20_000)
    }
    await guest.locator('#chatInput').fill('Still here'); await guest.locator('#chatInput').press('Enter')
    await expect(owner.locator('#chatLog')).toContainText('Still here', { timeout: 60_000 })
    await owner.locator('#chatInput').fill('Glad you are'); await owner.locator('#chatInput').press('Enter')
    await expect(guest.locator('#chatLog')).toContainText('Glad you are', { timeout: 60_000 })
  } finally {
    console.log('node requests:\n' + log.join('\n'))
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    await browser.close(); await fixture.close()
  }
})
