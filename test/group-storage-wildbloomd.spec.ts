import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createTcpServer, connect, type AddressInfo, type Server } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, crc32 } from 'node:zlib'
import { finalizeEvent } from 'nostr-tools/pure'
import { hexToBytes } from '@noble/hashes/utils'
import { RoomAgent } from '../src/agent.js'
import { buildGroupToken } from '../src/group-storage.js'
import { open, newDeviceContext, TEST_RELAY_HTTP } from './browser.js'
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
 * to wildbloomd, so its own CORS, token and group rules are what the app
 * meets. Set E2E_WILDBLOOMD_BINARY to a built `wildbloomd` to run it.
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
  constructor(readonly port: number, readonly daemonPort: number) {}

  get origin(): string { return `https://${NODE_HOST}:${this.port}` }
  get log(): string { try { return readFileSync(join(this.dir, 'wildbloomd.log'), 'utf8') } catch { return '' } }

  static async prepare(): Promise<RealGroupNode> {
    const node = new RealGroupNode(await freePort(), await freePort())
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', `/CN=${NODE_HOST}`, '-keyout', join(node.dir, 'key.pem'), '-out', join(node.dir, 'cert.pem')], { stdio: 'ignore' })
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

  /** Start the daemon with this room's authority enrolled. Enrolment is a start flag: there is no enrolment file. */
  async start(keeper: string): Promise<void> {
    const log = openSync(join(this.dir, 'wildbloomd.log'), 'a')
    this.#daemon = spawn(BINARY!, [
      '--no-tor', '--repair-interval', '0',
      '--bind', `127.0.0.1:${this.daemonPort}`,
      '--public-url', `${this.origin}/`,
      '--server-name', NODE_HOST,
      '--group-mode', '--group-keeper', `${keeper}:${CEILING}`,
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
interface Device { context: BrowserContext; page: Page; offsite: string[]; hits: NodeHit[] }

/** A person's browser: the node is reached for real; anything else off this machine is refused and counted. */
async function device(browser: Browser, baseURL: string): Promise<Device> {
  const context = await newDeviceContext(browser, baseURL, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.routeWebSocket((url) => url.href !== relay.href && url.hostname !== '127.0.0.1', (ws) => ws.close())
  await context.route('**/turn', (route) => route.fulfill({ status: 503, body: '' }))
  const offsite: string[] = []
  await context.route((url) => /^https?:$/.test(url.protocol) && !['localhost', '127.0.0.1', NODE_HOST].includes(url.hostname), (route) => { offsite.push(route.request().url()); return route.abort() })
  const page = await context.newPage()
  const hits: NodeHit[] = []
  page.on('response', async (response) => {
    const url = new URL(response.url())
    if (url.hostname !== NODE_HOST) return
    const reason = await response.headerValue('x-reason').catch(() => null)
    hits.push({ method: response.request().method(), path: url.pathname, status: response.status(), ...(reason ? { reason } : {}) })
  })
  return { context, page, offsite, hits }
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
  const token = finalizeEvent(buildGroupToken('get', hash, NODE_HOST, Math.floor(Date.now() / 1000)), hexToBytes(sk))
  const response = await fetch(`http://127.0.0.1:${node.daemonPort}/${hash}`, { headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(token)).toString('base64')}` } })
  await response.arrayBuffer()
  return { status: response.status, reason: response.headers.get('x-reason') }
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
      await node.start(keeper.link.invitation!.inviter)
      const announced = await stored1063()

      const ada = await device(browser, baseURL!); people.push(ada)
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
      const bob = await device(browser, baseURL!); people.push(bob)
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
})
