import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { getPublicKey } from 'nostr-tools/pure'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { createRoom, join, open, newDeviceContext, turnOnMedia, SYNTHETIC_MIC } from './browser.js'

/**
 * The built-in call relay across helper versions, against the real
 * `spry-node supervised` in test/spry-supervised-fixture.mjs.
 *
 * - Round trip: an app update replaces the helper on the same state file.
 *   The pairing, the room grant and a guest's access must survive the new
 *   helper and a return to the old one. Needs E2E_SPRY_NODE_BINARY_NEXT.
 * - Household: E2E_SPRY_HOUSEHOLD devices (default 3, the host included)
 *   from one address call through the host's relay, then every connection
 *   restarts ICE at once, as a network change or renewal burst would.
 *
 * Run with playwright.spry-standard-offer.config.ts. The relay sees every
 * device as 127.0.0.1 unless E2E_SPRY_BIND names another local address.
 */

const FIXTURE = `http://127.0.0.1:${process.env.E2E_SPRY_FIXTURE_PORT ?? 7797}`
const CONTROL_HOST = 'control.example'
const LOCAL = ['localhost', '127.0.0.1', '[::1]']
const HOST_NAME = 'Ada'
const HOST_PARTICIPANT_SECRET = bytesToHex(new Uint8Array(32).fill(43))
const HOST_PARTICIPANT = getPublicKey(hexToBytes(HOST_PARTICIPANT_SECRET))
const PAIRING_SECRET = process.env.E2E_SPRY_PAIRING_SECRET ?? ''
const HOUSEHOLD = Number(process.env.E2E_SPRY_HOUSEHOLD ?? 3)

interface Device { context: BrowserContext; page: Page; denied: string[] }

async function device(browser: Browser, baseURL: string, host?: { endpoint: string; id: string }): Promise<Device> {
  // Hide my IP address on every device: calls go through a relay or not at all.
  const context = await newDeviceContext(browser, baseURL, { viewport: { width: 1280, height: 800 } })
  const denied: string[] = []
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (!LOCAL.includes(url.hostname)) { denied.push(url.origin); return route.abort('blockedbyclient') }
    return route.continue()
  })
  await context.routeWebSocket(/.*/, socket => {
    const { hostname, origin } = new URL(socket.url())
    if (hostname !== CONTROL_HOST && !LOCAL.includes(hostname)) { denied.push(origin); socket.close(); return }
    socket.connectToServer()
  })
  await context.addInitScript(SYNTHETIC_MIC)
  await context.addInitScript(({ pairing, participant, pairingSecret, hostParticipant }) => {
    localStorage.setItem('kithmoot.profiles.enabled', 'false')
    localStorage.setItem('kithmoot.hide-ip.v1', '1')
    if (pairing) {
      localStorage.setItem('kithmoot.participant', participant)
      localStorage.setItem('kithmoot.spry-pairing.v1', JSON.stringify({ v: 1, endpoint: pairing.endpoint, id: pairing.id, secretKey: pairingSecret, participant: hostParticipant }))
    }
  }, { pairing: host, participant: HOST_PARTICIPANT_SECRET, pairingSecret: PAIRING_SECRET, hostParticipant: HOST_PARTICIPANT })
  return { context, page: await context.newPage(), denied }
}

const get = async <T>(request: APIRequestContext, path: string) => (await request.get(`${FIXTURE}${path}`)).json() as Promise<T>
interface Pairing { endpoint: string; id: string }
interface StateGrant { pair: string; token: string; sealed: boolean; members: number; devices: number }
interface State { present: boolean; version?: number; keys?: string[]; pairs?: string[]; grants?: StateGrant[] }

interface Leg { frames: number; audioBytes: number; local?: string; remote?: string; protocol?: string; state: string }
/** Every peer connection on the page, with what its selected pair carries. */
async function legs(page: Page): Promise<Leg[]> {
  return page.evaluate(async () => {
    const out: Leg[] = []
    for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) {
      if (pc.connectionState === 'closed') continue
      const report = await pc.getStats()
      let frames = 0, audioBytes = 0
      let pair: RTCStats | undefined
      report.forEach(stat => {
        if (stat.type === 'inbound-rtp' && stat.kind === 'video') frames += stat.framesDecoded ?? 0
        if (stat.type === 'inbound-rtp' && stat.kind === 'audio') audioBytes += stat.bytesReceived ?? 0
        if (stat.type === 'transport' && stat.selectedCandidatePairId) pair = report.get(stat.selectedCandidatePairId)
      })
      const local = pair ? report.get((pair as unknown as { localCandidateId: string }).localCandidateId) : undefined
      const remote = pair ? report.get((pair as unknown as { remoteCandidateId: string }).remoteCandidateId) : undefined
      out.push({ frames, audioBytes, state: pc.connectionState, local: local?.candidateType, remote: remote?.candidateType, protocol: local?.relayProtocol })
    }
    return out
  })
}

/** Waits until `page` has `peers` connected legs, relay to relay, decoding
 *  video and audio; returns the legs and how long that took. */
async function relayedLegs(page: Page, peers: number, who: string, timeout = 90_000): Promise<{ legs: Leg[]; ms: number }> {
  const started = Date.now()
  let rows: Leg[] = []
  try {
    await expect.poll(async () => {
      rows = await legs(page)
      return rows.filter(row => row.state === 'connected' && row.frames > 5 && row.audioBytes > 0 && row.local === 'relay' && row.remote === 'relay').length
    }, { timeout, intervals: [500], message: `${who}: ${peers} legs relayed through the node with video and audio` }).toBe(peers)
  } catch (error) {
    const status = await page.locator('#status').textContent().catch(() => null)
    const dialogs = await page.getByRole('alertdialog').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label') ?? node.textContent?.slice(0, 80))).catch(() => [])
    throw new Error(`${(error as Error).message}\nlegs: ${JSON.stringify(rows)}\nstatus: ${JSON.stringify(status)}\ndialogs: ${JSON.stringify(dialogs)}`)
  }
  return { legs: rows, ms: Date.now() - started }
}

async function leaveCall(page: Page) {
  await page.locator('#leaveCall').click()
  await expect(page.locator('#deviceControls')).toBeHidden({ timeout: 30_000 })
}
/**
 * Joins the call. A guest joins while someone is already on it, and its app
 * may ask once about the host's relay, before or just after the call
 * controls show, so the question is answered whenever it appears until the
 * guest has a connection to set up.
 */
async function joinCall(page: Page, role: 'host' | 'guest' = 'guest') {
  await page.locator('#callToggle:visible').click()
  const ask = page.getByRole('alertdialog', { name: `Use ${HOST_NAME}'s relay?` })
  await expect.poll(async () => {
    if (role === 'guest' && await ask.isVisible()) { await ask.getByRole('button', { name: 'Use relay' }).click(); return false }
    if (!await page.locator('#deviceControls').isVisible()) return false
    return role === 'host' || page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.some(pc => pc.connectionState !== 'closed'))
  }, { timeout: 60_000, intervals: [250], message: `the ${role} is on the call${role === 'guest' ? ' with a connection to set up' : ''}` }).toBe(true)
  await turnOnMedia(page)
}

test('the built-in relay keeps its pairing and a guest\'s grant when its helper changes version and back', async ({ browser, baseURL, request }) => {
  test.skip(!process.env.E2E_SPRY_NODE_BINARY_NEXT, 'Set E2E_SPRY_NODE_BINARY_NEXT to the other helper version')
  const first = await get<Pairing>(request, '/fixture/pairing')
  const host = await device(browser, baseURL!, first)
  const guest = await device(browser, baseURL!)
  const steps: Record<string, unknown>[] = []
  try {
    const link = await createRoom(host.page, baseURL!, undefined, HOST_NAME)
    await turnOnMedia(host.page)
    await open(guest.page, link, 'Rowan')
    await join(guest.page)
    await joinCall(guest.page)
    await Promise.all([relayedLegs(host.page, 1, 'host'), relayedLegs(guest.page, 1, 'guest')])
    const before = await get<State>(request, '/fixture/state')
    expect(before.present, 'the node saved its state').toBe(true)
    expect(before.pairs!.length, 'the host\'s pairing is saved').toBeGreaterThan(0)
    expect(before.grants!.length, 'the room grant is saved').toBeGreaterThan(0)
    steps.push({ step: 'first helper', binary: (await get<{ nodeBinarySha256: string }>(request, '/fixture/stats')).nodeBinarySha256, state: before })

    for (const label of ['next helper', 'first helper again']) {
      await leaveCall(guest.page)
      await leaveCall(host.page)
      const swapped = await (await request.get(`${FIXTURE}/fixture/swap`)).json() as Pairing & { nodeBinarySha256?: string; error?: string }
      expect(swapped.error, `${label}: the node restarted`).toBeUndefined()
      steps.push({ step: `${label}: restarted`, binary: swapped.nodeBinarySha256 })
      test.info().annotations.push({ type: 'step', description: `${label}: ${swapped.nodeBinarySha256}` })
      expect(swapped.id, `${label}: same pairing id`).toBe(first.id)
      expect(swapped.endpoint, `${label}: same endpoint`).toBe(first.endpoint)
      const loaded = await get<State>(request, '/fixture/state')
      expect(loaded.version, `${label}: same state version`).toBe(before.version)
      expect(loaded.pairs, `${label}: same pairings`).toEqual(before.pairs)
      for (const grant of before.grants!) {
        expect(loaded.grants!.find(other => other.token === grant.token), `${label}: grant kept`).toMatchObject({ pair: grant.pair, sealed: grant.sealed })
      }
      await joinCall(host.page, 'host')
      await joinCall(guest.page)
      const [hostLegs, guestLegs] = await Promise.all([relayedLegs(host.page, 1, `${label}: host`), relayedLegs(guest.page, 1, `${label}: guest`)])
      const after = await get<State>(request, '/fixture/state')
      // No fresh grant was needed: the guest still redeemed the old token.
      expect(after.grants!.map(grant => grant.token), `${label}: the same grant tokens after the call`).toEqual(before.grants!.map(grant => grant.token))
      steps.push({ step: label, binary: swapped.nodeBinarySha256, state: after, hostMs: hostLegs.ms, guestMs: guestLegs.ms, guestProtocol: guestLegs.legs[0]?.protocol })
    }
    expect([...host.denied, ...guest.denied]).toEqual([])
    await test.info().attach('spry-helper-round-trip', { contentType: 'application/json', body: JSON.stringify({ steps, loopbackOnly: true }, null, 2) })
  } finally { await Promise.all([host, guest].map(d => d.context.close())) }
})

test('a household behind one address calls through the built-in relay and recovers when every connection restarts ICE at once', async ({ browser, baseURL, request }) => {
  const host = await device(browser, baseURL!, await get<Pairing>(request, '/fixture/pairing'))
  const guests: Device[] = []
  try {
    const link = await createRoom(host.page, baseURL!, undefined, HOST_NAME)
    await turnOnMedia(host.page)
    for (let i = 1; i < HOUSEHOLD; i++) {
      const guest = await device(browser, baseURL!)
      guests.push(guest)
      await open(guest.page, link, `Guest ${i}`)
      await join(guest.page)
      await joinCall(guest.page)
    }
    const everyone = [host, ...guests]
    const settled = await Promise.allSettled(everyone.map((d, i) => relayedLegs(d.page, HOUSEHOLD - 1, i ? `guest ${i}` : 'host', 120_000)))
    const failed = settled.flatMap(r => r.status === 'rejected' ? [(r.reason as Error).message] : [])
    if (failed.length) throw new Error(failed.join('\n\n'))
    const start = settled.map(r => (r as PromiseFulfilledResult<{ legs: Leg[]; ms: number }>).value)

    // Every leg on every device restarts ICE in the same instant.
    await Promise.all(everyone.map(d => d.page.evaluate(() => {
      for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) if (pc.connectionState !== 'closed') pc.restartIce()
    })))
    const framesBefore = await Promise.all(everyone.map(async d => (await legs(d.page)).map(leg => leg.frames)))
    const restart = await Promise.all(everyone.map(async (d, i) => {
      const began = Date.now()
      await expect.poll(async () => {
        const now = await legs(d.page)
        return now.filter((leg, at) => leg.state === 'connected' && leg.local === 'relay' && leg.remote === 'relay' && leg.frames > (framesBefore[i]![at] ?? 0) + 30).length
      }, { timeout: 90_000, intervals: [500], message: `${i ? `guest ${i}` : 'host'}: every leg relayed and decoding after the ICE restart` }).toBe(HOUSEHOLD - 1)
      return Date.now() - began
    }))
    const stats = await get<{ nodeBinarySha256: string; urls: string[] }>(request, '/fixture/stats')
    expect(everyone.flatMap(d => d.denied)).toEqual([])
    await test.info().attach('spry-household', { contentType: 'application/json', body: JSON.stringify({
      devices: HOUSEHOLD, nodeBinarySha256: stats.nodeBinarySha256, nodeUrls: stats.urls, bind: process.env.E2E_SPRY_BIND ?? '127.0.0.1',
      udp: process.env.E2E_SPRY_ALLOW_UDP === 'true', startMs: start.map(s => s.ms), protocols: start.map(s => s.legs.map(leg => leg.protocol)), restartMs: restart,
    }, null, 2) })
  } finally { await Promise.all([host, ...guests].map(d => d.context.close())) }
})
