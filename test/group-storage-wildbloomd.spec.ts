import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer as createTcpServer, connect, type AddressInfo, type Server } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, crc32 } from 'node:zlib'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { RoomAgent } from '../src/agent.js'
import { encryptEnvelope } from '@forgesworn/context/blossom'
import { kithAccess, storageGrantEnd } from '../app/src/room-storage-owner.js'
import { GrantReceiver } from '../src/group-grants.js'
import { GroupGrantKeeper } from '../src/group-grants-keeper.js'
import { GroupStorage, buildGroupToken } from '../src/group-storage.js'
import { createRoom, join as enterCreatedRoom, openRoomInfoPage, open, newDeviceContext, TEST_RELAY_HTTP } from './browser.js'
import { LOCAL_TEST_RELAY } from './relays.js'
import { agentRelaysFor } from './relays.js'
import { MemoryStore } from './group-grants-fixtures.js'

/**
 * Group storage against a real Wildbloom node, not the stand-in in
 * test/group-node.ts. A keeper (`RoomAgent` with `groupGrants`) makes the room
 * and lists the node; `wildbloomd --group-mode` enrols the room's authority
 * key; people join in a browser, are given grants, upload and read.
 *
 * Nothing between the page and the node rewrites a request: Chrome resolves
 * the node's name to this machine, and a TLS terminator passes bytes straight
 * to wildbloomd, so its token and group rules, and the CORS headers on its
 * answers, are what the app meets. The page's other routes make Playwright
 * answer CORS preflights itself, so each request the app made is preflighted
 * again here, straight to the daemon, with the headers the app sent. Set
 * E2E_WILDBLOOMD_BINARY to a built `wildbloomd` to run it.
 */

const BINARY = process.env.E2E_WILDBLOOMD_BINARY
const NODE_HOST = 'grove.example.net'
const CEILING = 100_000_000

test.use({
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-audio-output',
      `--host-resolver-rules=MAP ${NODE_HOST} 127.0.0.1`,
    ],
  },
})

function png(size: number, [r, g, b]: [number, number, number]): Buffer {
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())])
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, sum])
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))), chunk('IEND', Buffer.alloc(0))])
}

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createTcpServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = s.address() as AddressInfo
    s.close(() => resolve(port))
  })
})

/** A real `wildbloomd` in group mode, reachable as `https://grove.example.net:<port>` through a byte-for-byte TLS terminator. */
class RealGroupNode {
  readonly dir = mkdtempSync(join(tmpdir(), 'kithmoot-wildbloomd-'))
  #daemon?: ChildProcess
  #tls?: Server
  constructor(readonly host: string, readonly port: number, readonly daemonPort: number) {}

  get origin(): string { return `https://${this.host}:${this.port}` }
  get cert(): string { return join(this.dir, 'cert.pem') }
  get log(): string { try { return readFileSync(join(this.dir, 'wildbloomd.log'), 'utf8') } catch { return '' } }

  static async prepare(host = NODE_HOST): Promise<RealGroupNode> {
    const node = new RealGroupNode(host, await freePort(), await freePort())
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, '-keyout', join(node.dir, 'key.pem'), '-out', join(node.dir, 'cert.pem')], { stdio: 'ignore' })
    node.#tls = createTlsServer({ key: readFileSync(join(node.dir, 'key.pem')), cert: readFileSync(join(node.dir, 'cert.pem')) }, (socket) => {
      const upstream = connect(node.daemonPort, '127.0.0.1')
      socket.pipe(upstream).pipe(socket)
      const end = () => { socket.destroy(); upstream.destroy() }
      socket.on('error', end); upstream.on('error', end)
    })
    await new Promise<void>((resolve) => node.#tls!.listen(node.port, '127.0.0.1', resolve))
    return node
  }

  /** The keeper's HTTP client: it speaks to the daemon directly, as a keeper on the node's own network would. */
  readonly fetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.origin !== this.origin) throw new TypeError('fetch failed')
    return fetch(`http://127.0.0.1:${this.daemonPort}${url.pathname}${url.search}`, init)
  }) as typeof fetch

  /** Start the daemon with `enrolment` (`<authority>:<ceiling>:<room>`, the form `kithmoot-agent create` prints) as its only keeper. Enrolment is a start flag: there is no enrolment file. */
  async start(enrolment: string): Promise<void> {
    const log = openSync(join(this.dir, 'wildbloomd.log'), 'a')
    this.#daemon = spawn(BINARY!, [
      '--no-tor', '--repair-interval', '0',
      '--bind', `127.0.0.1:${this.daemonPort}`,
      '--public-url', `${this.origin}/`,
      '--server-name', this.host,
      '--group-mode', '--group-keeper', enrolment,
      '--max-blob-bytes', String(CEILING),
      '--data-dir', join(this.dir, 'data'),
    ], { env: { ...process.env, RUST_LOG: 'info' }, stdio: ['ignore', log, log] })
    const deadline = Date.now() + 30_000
    for (;;) {
      if (this.#daemon.exitCode !== null) throw new Error(`wildbloomd exited ${this.#daemon.exitCode}:\n${this.log}`)
      const up = await new Promise<boolean>((resolve) => {
        const s = connect(this.daemonPort, '127.0.0.1', () => { s.destroy(); resolve(true) })
        s.on('error', () => resolve(false))
      })
      if (up) return
      if (Date.now() > deadline) throw new Error(`wildbloomd did not listen:\n${this.log}`)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  async stop(): Promise<void> {
    this.#daemon?.kill('SIGTERM')
    await new Promise<void>((resolve) => this.#tls ? this.#tls.close(() => resolve()) : resolve())
    rmSync(this.dir, { recursive: true, force: true })
  }
}

interface NodeHit { method: string; path: string; status: number; reason?: string }
interface NodeRequest { method: string; path: string; headers: string[] }
interface Device { context: BrowserContext; page: Page; offsite: string[]; hits: NodeHit[]; sent: NodeRequest[] }

/** A person's browser: the node is reached for real; anything else off this machine is refused and counted. */
async function device(browser: Browser, baseURL: string, node: RealGroupNode): Promise<Device> {
  const context = await newDeviceContext(browser, baseURL, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.routeWebSocket((url) => url.href !== relay.href && url.hostname !== '127.0.0.1', (ws) => ws.close())
  await context.route('**/turn', (route) => route.fulfill({ status: 503, body: '' }))
  const offsite: string[] = []
  await context.route((url) => /^https?:$/.test(url.protocol) && !['localhost', '127.0.0.1', NODE_HOST].includes(url.hostname), (route) => { offsite.push(route.request().url()); return route.abort() })
  const page = await context.newPage()
  const hits: NodeHit[] = []
  const sent: NodeRequest[] = []
  page.on('request', async (request) => {
    const url = new URL(request.url())
    if (url.origin !== node.origin) return
    sent.push({ method: request.method(), path: url.pathname, headers: Object.keys(await request.allHeaders()).map((h) => h.toLowerCase()) })
  })
  page.on('response', async (response) => {
    const url = new URL(response.url())
    if (url.origin !== node.origin) return
    const reason = await response.headerValue('x-reason').catch(() => null)
    hits.push({ method: response.request().method(), path: url.pathname, status: response.status(), ...(reason ? { reason } : {}) })
  })
  return { context, page, offsite, hits, sent }
}

async function enter(page: Page, link: string, name: string): Promise<void> {
  await open(page, link, name)
  await page.locator('#join').click()
  await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
}

const holdsList = (page: Page, nodes: string[]): Promise<void> => expect.poll(() => page.evaluate(() => {
  const key = Object.keys(localStorage).find((k) => k.startsWith('kithmoot.room-storage.v1.'))
  return key ? (JSON.parse(localStorage.getItem(key)!) as { nodes: string[] }).nodes : null
}), { timeout: 30_000 }).toEqual(nodes)

const holdsGrants = (page: Page): Promise<void> => expect.poll(() => page.evaluate(() =>
  Object.keys(localStorage).some((k) => k.startsWith('kithmoot.storage-grants.v1.'))), { timeout: 90_000 }).toBe(true)

async function pick(page: Page, file: { name: string; mimeType: string; buffer: Buffer }): Promise<void> {
  const chooser = page.waitForEvent('filechooser')
  await page.locator('#attachToggle').click()
  if (await page.locator('#attachToggle').getAttribute('aria-haspopup') === 'menu') await page.getByRole('menuitem', { name: 'Photo or file…' }).click()
  await (await chooser).setFiles([file])
}

/** This browser's device key, which signs its requests to the node. */
const deviceSk = (page: Page): Promise<string> => page.evaluate(() => {
  const key = Object.keys(localStorage).find((k) => k.startsWith('kithmoot.device.'))!
  return (JSON.parse(localStorage.getItem(key)!) as { sk: string }).sk
})

/** A signed read of one file, straight to the daemon, as that device would make it. */
async function readAs(node: RealGroupNode, sk: string, hash: string): Promise<{ status: number; reason: string | null }> {
  const token = finalizeEvent(buildGroupToken('get', hash, node.host, Math.floor(Date.now() / 1000)), hexToBytes(sk))
  const response = await fetch(`http://127.0.0.1:${node.daemonPort}/${hash}`, { headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(token)).toString('base64')}` } })
  await response.arrayBuffer()
  return { status: response.status, reason: response.headers.get('x-reason') }
}

/** Headers a page sets that a preflight must allow: what the browser adds itself is left out. */
const BROWSER_HEADERS = new Set(['accept', 'accept-language', 'accept-encoding', 'user-agent', 'referer', 'origin', 'host', 'connection', 'content-length', 'cookie', 'priority'])
const SIMPLE_METHODS = new Set(['GET', 'HEAD', 'POST'])

/** The daemon's own answer to the preflight a browser makes for this request, judged as a browser judges it. */
async function preflight(node: RealGroupNode, origin: string, request: NodeRequest): Promise<string | undefined> {
  const asked = request.headers.filter((h) => !BROWSER_HEADERS.has(h) && !h.startsWith('sec-') && !h.startsWith(':'))
  const response = await fetch(`http://127.0.0.1:${node.daemonPort}${request.path}`, {
    method: 'OPTIONS', headers: { origin, 'access-control-request-method': request.method, ...(asked.length ? { 'access-control-request-headers': asked.join(',') } : {}) },
  })
  const list = (name: string) => (response.headers.get(name) ?? '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean)
  const allowOrigin = response.headers.get('access-control-allow-origin')
  if (!response.ok) return `${request.method} ${request.path}: preflight answered ${response.status}`
  if (allowOrigin !== '*' && allowOrigin !== origin) return `${request.method} ${request.path}: origin not allowed (${allowOrigin})`
  if (!SIMPLE_METHODS.has(request.method) && !list('access-control-allow-methods').includes(request.method.toLowerCase())) return `${request.method} ${request.path}: method not allowed`
  // A wildcard never covers authorization.
  const headers = list('access-control-allow-headers')
  const missing = asked.filter((h) => !headers.includes(h) && !(headers.includes('*') && h !== 'authorization'))
  return missing.length ? `${request.method} ${request.path}: headers not allowed: ${missing.join(', ')}` : undefined
}

const stored1063 = async (): Promise<number> => ((await (await fetch(`${TEST_RELAY_HTTP}/__stored?kind=1063`)).json()) as { count: number }).count

test.describe('group storage on a real Wildbloom node', () => {
  // Decided before any browser starts: the launch options above are Chrome's.
  test.skip(!BINARY, 'set E2E_WILDBLOOMD_BINARY to a built wildbloomd')
  test.skip(({ browserName }) => browserName !== 'chromium', 'one engine, with the node name resolved by Chrome')

  test('a member uploads to the room’s node and another member reads it; the node refuses anyone without a grant', async ({ browser, baseURL }) => {
    test.setTimeout(300_000)
    const node = await RealGroupNode.prepare()
    let keeper: RoomAgent | undefined
    const people: Device[] = []
    try {
      keeper = await RoomAgent.create({
        base: baseURL!, name: 'Keeper', roomName: 'Our group', agent: false, ...agentRelaysFor(baseURL!),
        groupGrants: { nodes: [node.origin], bytes: CEILING, store: new MemoryStore(), fetch: node.fetch,
          backoff: { baseMs: 200, maxMs: 2_000 }, pushBudgetMs: 5_000, rosterDelayMs: 100, sweepIntervalMs: 30_000 },
      })
      // The room's authority key is what the node enrols, so the node starts once the room exists.
      await node.start(`${keeper.link.invitation!.inviter}:${CEILING}:${keeper.roomId}`)
      const announced = await stored1063()

      const ada = await device(browser, baseURL!, node); people.push(ada)
      await enter(ada.page, keeper.url, 'Ada')
      await holdsList(ada.page, [node.origin])
      await holdsGrants(ada.page)

      await pick(ada.page, { name: 'hilltop.png', mimeType: 'image/png', buffer: png(96, [64, 130, 109]) })
      await expect(ada.page.locator('#attachStaged .attachChip .s')).toHaveText(/^\d+ B$|^[\d.]+ KB$/, { timeout: 60_000 })
      await ada.page.locator('#chatForm button[type=submit]').click()
      await expect(ada.page.locator('#chatLog .attachment')).toHaveCount(1, { timeout: 30_000 })

      // The upload went to the node, and is written down under the node's url.
      const puts = ada.hits.filter((h) => h.method === 'PUT')
      expect(puts.map((h) => h.status), JSON.stringify(ada.hits)).toContain(201)
      const uploads = await ada.page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('kithmoot.uploads.v1.')).map(([, v]) => v))
      const [{ url, sha256 }] = JSON.parse(uploads[0]!) as Array<{ url: string; sha256: string }>
      expect(url).toBe(`${node.origin}/${sha256}`)

      // The node itself gives the file to nobody who asks without a token.
      const bare = await fetch(`http://127.0.0.1:${node.daemonPort}/${sha256}`)
      expect(bare.status).toBe(401)

      // Bob joins later, is given his grants, and opens the picture.
      const bob = await device(browser, baseURL!, node); people.push(bob)
      await enter(bob.page, keeper.url, 'Bob')
      await holdsGrants(bob.page)
      const card = bob.page.locator('#chatLog .attachment').filter({ has: bob.page.locator('.attName', { hasText: 'hilltop.png' }) })
      await expect(card).toHaveCount(1, { timeout: 60_000 })
      await card.getByRole('button', { name: /^Show / }).click()
      const picture = card.frameLocator('iframe.attachmentPreviewFrame').locator('img')
      await expect(picture).toHaveCount(1, { timeout: 60_000 })
      expect(await picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(96)
      expect(bob.hits.filter((h) => h.method === 'GET').map((h) => h.status), JSON.stringify(bob.hits)).toContain(200)

      // When the keeper removes Bob, the node stops serving his device, and Ada still reads.
      const adaSk = await deviceSk(ada.page), bobSk = await deviceSk(bob.page)
      expect((await readAs(node, bobSk, sha256)).status).toBe(200)
      await keeper.remove(keeper.roster().find((person) => person.name === 'Bob')!.participant)
      await expect.poll(async () => (await readAs(node, bobSk, sha256)).status, { timeout: 60_000 }).toBe(403)
      expect((await readAs(node, adaSk, sha256)).status).toBe(200)

      // Every request the app made would pass the node's own preflight, and every answer it read carried the node's CORS header.
      const origin = new URL(baseURL!).origin
      const requests = [...ada.sent, ...bob.sent]
      const methods = new Set(requests.map((r) => r.method))
      expect(methods.has('PUT') && methods.has('GET'), [...methods].join(' ')).toBe(true)
      const refused = (await Promise.all(requests.map((r) => preflight(node, origin, r)))).filter(Boolean)
      expect(refused, JSON.stringify(requests)).toEqual([])
      console.log(`node requests: ${JSON.stringify([...new Set(requests.map((r) => `${r.method} ${r.path.length > 20 ? '/<hash>' : r.path} [${r.headers.filter((h) => !BROWSER_HEADERS.has(h) && !h.startsWith('sec-')).join(',')}]`))])}`)

      // Nothing went anywhere else, and no public file announcement was made.
      expect(ada.offsite).toEqual([])
      expect(bob.offsite).toEqual([])
      expect(await stored1063()).toBe(announced)
    } catch (error) {
      console.log(`wildbloomd log:\n${node.log}`)
      for (const p of people) console.log(`node hits: ${JSON.stringify(p.hits)}`)
      throw error
    } finally {
      for (const p of people) await p.context.close().catch(() => {})
      await keeper?.leave().catch(() => {})
      await node.stop()
    }
  })

  test('a Kith invite grants two people access, excludes a third and revokes the guest on block', async () => {
    test.setTimeout(120_000)
    const node = await RealGroupNode.prepare()
    const authoritySk = generateSecretKey(), authority = getPublicKey(authoritySk)
    const roomId = getPublicKey(generateSecretKey())
    const now = () => Math.floor(Date.now() / 1000)
    function member() {
      const deviceSk = generateSecretKey(), device = getPublicKey(deviceSk)
      const participant = getPublicKey(generateSecretKey())
      const receiver = new GrantReceiver({ authority, roomId, device })
      const files = new GroupStorage({ roomId, nodes: () => [node.origin], deviceSk, receiver, fetch: node.fetch })
      return { deviceSk, device, participant, receiver, files }
    }
    const owner = member(), guest = member(), other = member()
    const people = [owner, guest, other]
    const audience = { owner: owner.participant, guest: guest.participant, until: now() + 3600 }
    const view = {
      status: 'ready' as const, expiresAt: now() + 600, blocked: new Set<string>(), truncated: false,
      contacts: [guest, other].map(person => ({ pubkey: person.participant, name: 'Same name',
        tier: 'kith' as const, verification: 'mutual' as const, checks: [] })),
    }
    let issuer: GroupGrantKeeper | undefined
    try {
      await node.start(`${authority}:${CEILING}:${roomId}`)
      issuer = await GroupGrantKeeper.open({ nodes: [node.origin], bytes: 1048576, store: new MemoryStore(), fetch: node.fetch }, {
        authoritySk, roomId, keeperParticipant: owner.participant, now,
        devices: () => people, removed: () => new Set(), removeParticipant: async () => {},
        grantUntil: id => storageGrantEnd(audience, id, now(), true, key => kithAccess(view, key, now())),
        async send(op) {
          if (op.op === 'storage-grant') for (const person of people) person.receiver.offer(op.event, now())
        },
      })
      await issuer.start()
      const sealed = encryptEnvelope(new Uint8Array([1, 2, 3]), { type: 'audio/webm', name: 'Voice note.webm' })
      expect((await guest.files.upload(sealed.envelope, sealed.sha256)).status).toBe('stored')
      const status = async (person: typeof guest) => (await readAs(node, bytesToHex(person.deviceSk), sealed.sha256)).status
      await expect.poll(() => status(owner), { timeout: 30_000 }).toBe(200)
      expect(await status(guest)).toBe(200)
      expect(await status(other)).toBe(403)
      view.blocked.add(guest.participant)
      await issuer.sweep()
      await expect.poll(() => status(guest), { timeout: 30_000 }).toBe(403)
      expect(await status(owner)).toBe(200)
    } finally {
      issuer?.close()
      await node.stop()
    }
  })

  test('an owner switches an existing room to private storage for both people', async ({ browser, baseURL }) => {
    test.setTimeout(240_000)
    const node = await RealGroupNode.prepare()
    const people: Device[] = []
    try {
      const ada = await device(browser, baseURL!, node)
      people.push(ada)
      const link = await createRoom(ada.page, baseURL!)
      await enterCreatedRoom(ada.page)
      const bob = await device(browser, baseURL!, node)
      people.push(bob)
      await enter(bob.page, link, 'Bob')
      await openRoomInfoPage(bob.page, 'Privacy and connection')
      await expect(bob.page.locator('#roomStorageSettings')).toHaveJSProperty('hidden', true)
      await bob.page.locator('#roomSheetClose').click()
      await openRoomInfoPage(ada.page, 'Privacy and connection')
      await expect(ada.page.locator('#roomStorageSettings')).toBeVisible()
      await ada.page.locator('#roomStorageSettings summary').click()
      const enrol = await ada.page.locator('#roomStorageEnrolment').innerText()
      expect(enrol).toMatch(/^--group-keeper [a-f0-9]{64}:<room-quota-in-bytes>:[a-f0-9]{64}$/)
      await node.start(enrol.slice('--group-keeper '.length).replace('<room-quota-in-bytes>', String(CEILING)))
      await ada.page.locator('#roomStorageAddress').fill(node.origin)
      await ada.page.locator('#roomStorageLimit').fill('8')
      await ada.page.locator('#roomStorageApply').click()
      await expect(ada.page.locator('#roomStorageResult')).toContainText('Choose who')
      await ada.page.locator('#roomStorageAudience').selectOption('room')
      await ada.page.locator('#roomStorageApply').click()
      await expect(ada.page.locator('#roomStorageResult')).toContainText('Storage shared', { timeout: 45_000 })
      await Promise.all(people.map(p => holdsList(p.page, [node.origin])))
      await Promise.all(people.map(p => holdsGrants(p.page)))
      await ada.page.locator('#roomSheetClose').click()
      for (const [i, person] of people.entries()) {
        await pick(person.page, { name: 'sample' + i + '.png', mimeType: 'image/png', buffer: png(96, [64 + i, 130, 109]) })
        await person.page.locator('#chatForm button[type=submit]').click()
        await expect.poll(() => person.hits.filter(h => h.method === 'PUT' && h.status === 201).length, { timeout: 45_000 }).toBe(1)
        await expect(people[1 - i]!.page.locator('#chatLog .attachment')).toHaveCount(i + 1, { timeout: 30_000 })
      }
      await openRoomInfoPage(ada.page, 'Privacy and connection')
      if (await ada.page.locator('#roomStorageWithdraw').isHidden()) await ada.page.locator('#roomStorageSettings summary').click()
      await ada.page.locator('#roomStorageWithdraw').click()
      await ada.page.locator('#actionConfirm').click()
      await Promise.all(people.map(p => holdsList(p.page, [])))
      for (const person of people) expect(person.offsite).toEqual([])
    } finally {
      for (const p of people) await p.context.close().catch(() => {})
      await node.stop()
    }
  })

  test('voice notes go both ways between web and desktop through a closed room store', async ({ browser, baseURL }) => {
    test.setTimeout(240_000)
    // The two Chromium surfaces exercise their respective builds. Electron's
    // native viewer and an actual Android phone need independent checks.
    const desktopBase = new URL(process.env.E2E_DESKTOP_BASE_URL ?? baseURL!)
    if (!process.env.E2E_DESKTOP_BASE_URL) desktopBase.port = String(Number(desktopBase.port) + 1)
    const node = await RealGroupNode.prepare()
    let keeper: RoomAgent | undefined
    const people: Device[] = []

    const record = async ({ page, hits }: Device, interrupt: boolean) => {
      const uploads: string[] = []
      page.on('request', request => {
        const url = new URL(request.url())
        if (request.method() === 'PUT' && url.origin === node.origin && url.pathname === '/upload') {
          uploads.push(request.postDataBuffer()?.subarray(0, 8).toString() ?? '')
        }
      })
      await page.locator('#voiceNoteOpen').click()
      const action = page.locator('#voiceNoteAction')
      await action.click()
      await expect(action).toHaveText('Stop')
      await expect.poll(() => page.locator('#voiceNoteBar').evaluate(el => (el as HTMLProgressElement).value)).toBeGreaterThanOrEqual(2)
      await action.click()
      await expect(action).toHaveText('Add to message')
      const preview = page.locator('#voiceNoteAudio')
      await preview.evaluate((audio: HTMLAudioElement) => audio.play())
      await expect.poll(() => preview.evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeGreaterThan(0.15)
      await action.click()
      await expect(page.locator('#attachStaged')).toContainText('Voice note')
      expect(uploads).toEqual([])

      // Interrupt the return note while the chat relay is still working.
      const endpoint = `${node.origin}/upload`
      if (interrupt) await page.route(endpoint, route => route.abort('connectionrefused'))
      await page.locator('#chatForm button[type=submit]').click()
      if (interrupt) {
        const pending = page.locator('#outbox .pendingMsg')
        await expect(pending.locator('.pendingStatus')).toContainText('Waiting for the group', { timeout: 30_000 })
        await expect(page.locator('#chatLog .attachment')).toHaveCount(1)
        expect(hits.filter(hit => hit.method === 'PUT')).toEqual([])
        await page.unroute(endpoint)
        if (await pending.isVisible()) await pending.getByRole('button', { name: 'Retry' }).click({ timeout: 3_000 }).catch(() => {})
      }
      await expect.poll(() => hits.filter(hit => hit.method === 'PUT' && hit.status === 201).length, { timeout: 60_000 }).toBe(1)
      expect(uploads.length).toBeGreaterThanOrEqual(interrupt ? 2 : 1)
      expect([...new Set(uploads)]).toEqual(['FSWNENC2'])
    }

    const listen = async ({ page, hits }: Device, count: number) => {
      const cards = page.locator('#chatLog .attachment').filter({ hasText: 'Voice note' })
      await expect(cards).toHaveCount(count, { timeout: 30_000 })
      expect(hits.some(hit => hit.method === 'GET' && hit.status === 200)).toBe(false)
      const card = cards.last()
      await card.getByRole('button', { name: /^Load/ }).click()
      const audio = card.frameLocator('iframe.attachmentPreviewFrame').locator('audio')
      await expect(audio).toBeVisible({ timeout: 20_000 })
      expect(await audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
      const frame = card.locator('iframe.attachmentPreviewFrame')
      await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
      await frame.contentFrame().getByRole('button', { name: /Playback speed/ }).click()
      await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.playbackRate)).toBe(1.25)
      await audio.evaluate((el: HTMLAudioElement) => el.play())
      await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0.25)
      await audio.evaluate((el: HTMLAudioElement) => el.pause())
      expect(hits.some(hit => hit.method === 'GET' && hit.status === 200)).toBe(true)
    }

    try {
      keeper = await RoomAgent.create({
        base: baseURL!, name: 'Keeper', roomName: 'Our group', agent: false, ...agentRelaysFor(baseURL!),
        groupGrants: { nodes: [node.origin], bytes: CEILING, store: new MemoryStore(), fetch: node.fetch,
          backoff: { baseMs: 200, maxMs: 2_000 }, pushBudgetMs: 5_000, rosterDelayMs: 100, sweepIntervalMs: 30_000 },
      })
      await node.start(`${keeper.link.invitation!.inviter}:${CEILING}:${keeper.roomId}`)
      const announced = await stored1063()
      const ada = await device(browser, baseURL!, node)
      people.push(ada)
      await enter(ada.page, keeper.url, 'Ada')
      await holdsList(ada.page, [node.origin])
      await holdsGrants(ada.page)
      await record(ada, false)
      await expect(ada.page.locator('#chatLog .attachment')).toHaveCount(1, { timeout: 30_000 })
      const rows = await ada.page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('kithmoot.uploads.v1.')).map(([, v]) => v))
      const [{ url, sha256 }] = JSON.parse(rows[0]!) as Array<{ url: string; sha256: string }>
      expect(url).toBe(`${node.origin}/${sha256}`)
      const bare = await fetch(`http://127.0.0.1:${node.daemonPort}/${sha256}`)
      expect(bare.status).toBe(401)
      await bare.body?.cancel()

      // The second member first opens the room after the note has arrived.
      const bob = await device(browser, desktopBase.href, node)
      people.push(bob)
      await enter(bob.page, keeper.url.replace(new URL(baseURL!).origin, desktopBase.origin), 'Bob')
      await expect(bob.page.locator('html[data-desktop]')).toHaveCount(1)
      await holdsList(bob.page, [node.origin])
      await holdsGrants(bob.page)
      await listen(bob, 1)
      await record(bob, true)
      await listen(ada, 2)
      const adaSk = await deviceSk(ada.page), bobSk = await deviceSk(bob.page)
      expect((await readAs(node, bobSk, sha256)).status).toBe(200)
      await keeper.remove(keeper.roster().find(person => person.name === 'Bob')!.participant)
      await expect.poll(async () => (await readAs(node, bobSk, sha256)).status, { timeout: 60_000 }).toBe(403)
      expect((await readAs(node, adaSk, sha256)).status).toBe(200)
      for (const member of people) {
        const origin = new URL(member.page.url()).origin
        expect((await Promise.all(member.sent.map(request => preflight(node, origin, request)))).filter(Boolean)).toEqual([])
        expect(member.offsite).toEqual([])
      }
      expect(await stored1063()).toBe(announced)
    } finally {
      for (const p of people) await p.context.close().catch(() => {})
      await keeper?.leave().catch(() => {})
      await node.stop()
    }
  })

  test('the keeper an operator runs prints what the node enrols, and a node started with it serves the room', async ({ browser, baseURL }) => {
    test.setTimeout(300_000)
    // localhost, so the keeper process reaches the node by name with the node's certificate trusted, as it would a real one.
    const node = await RealGroupNode.prepare('localhost')
    const state = join(node.dir, 'keeper.json')
    const keeper = spawn(process.execPath, ['bin/kithmoot-agent.mjs', 'create', '--base', baseURL!, '--name', 'Keeper', '--room-name', 'Rehearsal',
      '--state', state, '--identity', join(node.dir, 'keeper.key'), '--relays', LOCAL_TEST_RELAY,
      '--group-node', node.origin, '--group-bytes', String(CEILING)], { env: { ...process.env, NODE_EXTRA_CA_CERTS: node.cert }, stdio: ['ignore', 'ignore', 'pipe'] })
    const lines: string[] = []
    createInterface({ input: keeper.stderr! }).on('line', (line) => lines.push(line))
    const people: Device[] = []
    try {
      // The keeper writes what to enrol beside its state, with only the room's public authority key and its id in it, and
      // says where in its log.
      await expect.poll(() => lines.find((l) => l.includes(`written to ${state}.enrol`)) ?? lines.find((l) => /kithmoot-agent: /.test(l)) ?? '', { timeout: 60_000 }).toContain(`${state}.enrol`)
      const said = /^--group-keeper ([0-9a-f]{64}):<group ceiling bytes>:([0-9a-f]{64})\n$/
      const enrol = readFileSync(`${state}.enrol`, 'utf8')
      expect(enrol).toMatch(said)
      expect(statSync(`${state}.enrol`).mode & 0o777).toBe(0o600)
      const [, authority, room] = said.exec(enrol)!
      const link = readFileSync(`${state}.link`, 'utf8').trim()

      // The operator enrols it and starts the node before anyone is let in.
      await node.start(`${authority}:${CEILING}:${room}`)

      const ada = await device(browser, baseURL!, node); people.push(ada)
      await enter(ada.page, link, 'Ada')
      await holdsList(ada.page, [node.origin])
      await holdsGrants(ada.page)
      await pick(ada.page, { name: 'hilltop.png', mimeType: 'image/png', buffer: png(96, [64, 130, 109]) })
      await expect(ada.page.locator('#attachStaged .attachChip .s')).toHaveText(/^\d+ B$|^[\d.]+ KB$/, { timeout: 60_000 })
      await ada.page.locator('#chatForm button[type=submit]').click()
      await expect(ada.page.locator('#chatLog .attachment')).toHaveCount(1, { timeout: 30_000 })
      expect(ada.hits.filter((h) => h.method === 'PUT').map((h) => h.status), JSON.stringify(ada.hits)).toContain(201)

      const bob = await device(browser, baseURL!, node); people.push(bob)
      await enter(bob.page, link, 'Bob')
      await holdsGrants(bob.page)
      const card = bob.page.locator('#chatLog .attachment').filter({ has: bob.page.locator('.attName', { hasText: 'hilltop.png' }) })
      await expect(card).toHaveCount(1, { timeout: 60_000 })
      await card.getByRole('button', { name: /^Show / }).click()
      const picture = card.frameLocator('iframe.attachmentPreviewFrame').locator('img')
      await expect(picture).toHaveCount(1, { timeout: 60_000 })
      expect(await picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(96)

      // The keeper's log names no key and no room: nothing 64-hex from its state, the authority key or the room id.
      const named = [...(JSON.stringify(JSON.parse(readFileSync(state, 'utf8'))).match(/[0-9a-f]{64}/g) ?? []), authority, room]
      expect(named.filter((hex) => lines.some((l) => l.includes(hex)))).toEqual([])
      expect(ada.offsite).toEqual([])
      expect(bob.offsite).toEqual([])
    } catch (error) {
      console.log(`keeper said:\n${lines.join('\n')}\nwildbloomd log:\n${node.log}`)
      for (const p of people) console.log(`node hits: ${JSON.stringify(p.hits)}`)
      throw error
    } finally {
      for (const p of people) await p.context.close().catch(() => {})
      keeper.kill('SIGTERM')
      await node.stop()
    }
  })
})
