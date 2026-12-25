import { test, expect, chromium, _electron as electron, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { loadavg, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateSecretKey, getPublicKey, finalizeEvent, type EventTemplate } from 'nostr-tools/pure'
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44'
// @ts-expect-error - plain ESM.
import { HOME, ORIGIN } from '../desktop/policy.mjs'
// @ts-expect-error - plain ESM.
import { stopIsolatedApp } from '../desktop/test/isolated-app.mjs'
import { packagedDesktop, type PackagedDesktop } from './packaged-desktop.js'
import { INSTRUMENT, chooseCallLayout, newDeviceContext, openCallSettings, closeSettings, openNewRoomForm, openRoomDetails, turnOnMedia, SYNTHETIC_MIC, SYNTHETIC_SCREEN_WITH_AUDIO } from './browser.js'
import { signInAccount } from './nostr-account.js'
import { nodeBrowserFixture } from './node-browser-fixture.js'
import { androidPhone, type PhoneRow } from './forwarded-phone.js'

// Opt-in, disposable local node only. The built app, unaltered, in a room whose
// node forwards its calls: pages reach the node through its own TLS front, so
// every request is a real cross-origin one. One host, generated sound and
// pictures and a loopback relay say nothing about quality or capacity.
// Build with VITE_FORWARDED_CALLS=true.
const HOLD_S = Number(process.env.E2E_FORWARDED_CALLS_SECONDS ?? 60)
const PEOPLE = Number(process.env.E2E_FORWARDED_CALLS_PEOPLE ?? 0)
/** Whoever comes back to a camera loses this much of its beginning. */
const LOSE_FIRST_MS = Number(process.env.E2E_FORWARDED_LOSE_FIRST_MS ?? 0)
/** A camera that somebody comes back to after two seconds seems to have been away for many minutes. */
const LONG_AWAY = process.env.E2E_FORWARDED_LONG_AWAY === '1'

const TURN = { udpTcp: 34820, tls: 53529 }, DESKTOP = !!(process.env.E2E_FORWARDED_DESKTOP || process.env.E2E_FORWARDED_PACKAGE)
const LAUNCH = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-audio-output',
  '--autoplay-policy=no-user-gesture-required', '--allow-loopback-in-peer-connection']

interface Heard {
  open: number
  connected: number
  routes: string[]
  audio: Record<string, number>
  frames: Record<string, number>
  widths: Record<string, number>
  heights: Record<string, number>
  pictures: Record<string, number>
  meshWrites: number
  notice: string
}
async function sample(): Promise<Heard> {
  const state = window as unknown as { __pcs: RTCPeerConnection[] }
  const live = state.__pcs.filter(pc => pc.signalingState !== 'closed')
  const row: Heard = { open: live.length, connected: 0, routes: [], audio: {}, frames: {}, widths: {}, heights: {}, pictures: {}, meshWrites: 0, notice: document.getElementById('fleetwingCall')?.textContent ?? '' }
  for (const pc of live) {
    if (pc.connectionState !== 'connected') continue
    row.connected++
    const report = await pc.getStats().catch(() => undefined)
    report?.forEach(value => {
      if (value.type === 'inbound-rtp' && value.kind === 'audio') row.audio[value.trackIdentifier] = value.totalAudioEnergy ?? 0
      if (value.type === 'inbound-rtp' && value.kind === 'video') {
        row.frames[value.trackIdentifier] = value.framesDecoded ?? 0
        row.widths[value.trackIdentifier] = value.frameWidth ?? 0
        row.heights[value.trackIdentifier] = value.frameHeight ?? 0
      }
      if (value.type === 'transport' && value.selectedCandidatePairId) {
        const pair = report.get(value.selectedCandidatePairId)
        row.routes.push([pc.getConfiguration().iceTransportPolicy, report.get(pair?.localCandidateId)?.candidateType, report.get(pair?.remoteCandidateId)?.candidateType].join())
      }
    })
  }
  for (const video of document.querySelectorAll<HTMLVideoElement>('#room .participant video')) {
    if (video.closest('.participant')?.querySelector('h3')?.textContent?.includes('(you)')) continue
    const track = (video.srcObject as MediaStream | null)?.getVideoTracks()[0]
    if (!track || !video.videoWidth) continue
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 24
    const context = canvas.getContext('2d')!; context.drawImage(video, 0, 0, 32, 24)
    let hash = 0
    for (const value of context.getImageData(0, 0, 32, 24).data) hash = (hash * 31 + value) >>> 0
    row.pictures[track.id] = hash
  }
  return row
}
/** What one page heard of each person since it was last asked, as a share of
 * the time: packets that came, and sound the browser had to make up. A page
 * that merely heard something in every look can still have missed half. */
async function heardSince() {
  const state = window as unknown as { __pcs: RTCPeerConnection[]; __heard?: Map<string, { at: number; packets: number; concealed: number; total: number }> }
  const before = state.__heard ?? new Map(), now = new Map<string, { at: number; packets: number; concealed: number; total: number }>(), rows: { rate: number; concealed: number }[] = []
  for (const pc of state.__pcs) {
    if (pc.connectionState !== 'connected') continue
    const report = await pc.getStats().catch(() => undefined)
    report?.forEach(value => {
      if (value.type !== 'inbound-rtp' || value.kind !== 'audio' || !value.packetsReceived) return
      const row = { at: value.timestamp, packets: value.packetsReceived, concealed: (value.concealedSamples ?? 0) - (value.silentConcealedSamples ?? 0), total: value.totalSamplesReceived ?? 0 }
      now.set(value.trackIdentifier, row)
      const old = before.get(value.trackIdentifier)
      if (!old || row.at <= old.at) return
      rows.push({ rate: Math.round((row.packets - old.packets) / ((row.at - old.at) / 1000)), concealed: row.total > old.total ? Math.round(1000 * (row.concealed - old.concealed) / (row.total - old.total)) / 1000 : 1 })
    })
  }
  state.__heard = now
  return rows
}
/** All the sound a page has had from each person: how much of it was made up,
 * how long it waits before it is played, and what was done about losses. */
async function soundTotals() {
  const rows: Record<string, number>[] = []
  for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) {
    if (pc.connectionState !== 'connected') continue
    for (const value of (await pc.getStats()).values()) if (value.type === 'inbound-rtp' && value.kind === 'audio' && value.packetsReceived) rows.push({
      packets: value.packetsReceived, lost: value.packetsLost ?? 0, late: value.packetsDiscarded ?? 0, asked: value.nackCount ?? 0, again: value.retransmittedPacketsReceived ?? 0, repaired: value.fecPacketsReceived ?? 0,
      made: (value.concealedSamples ?? 0) - (value.silentConcealedSamples ?? 0), samples: value.totalSamplesReceived ?? 0, waited: value.jitterBufferDelay ?? 0, played: value.jitterBufferEmittedCount ?? 0,
    })
  }
  return rows
}
/** Everybody's worst since the last call: fewest packets a second from one
 * person, and the largest part of anybody's sound that was made up. */
async function listening(pages: Page[]) {
  const rows = (await Promise.all(pages.map(page => page.evaluate(heardSince)))).map(row => ({ people: row.length, rate: Math.min(...row.map(r => r.rate)), concealed: Math.max(...row.map(r => r.concealed)) }))
  return { people: Math.min(...rows.map(r => r.people)), rate: Math.min(...rows.map(r => r.rate)), concealed: Math.max(...rows.map(r => r.concealed)) }
}

/** Remove whoever is at `page` by doing `act`. When the last packet of anybody
 * else's reached them is what the node decides. When their browser saw that
 * the connection was over comes later, and is not the cut-off. */
async function cutOff(page: Page, act: () => Promise<unknown>) {
  await page.evaluate(() => {
    const state = window as unknown as { __pcs: RTCPeerConnection[]; __lastPacketAt?: number }
    let most = 0
    setInterval(async () => {
      let sum = 0
      for (const pc of state.__pcs) (await pc.getStats().catch(() => undefined))?.forEach(row => { if (row.type === 'inbound-rtp') sum += row.packetsReceived ?? 0 })
      if (sum > most) { most = sum; state.__lastPacketAt = Date.now() }
    }, 50)
  })
  const from = Date.now()
  await act()
  const pressedMs = Date.now() - from
  await expect.poll(async () => (await page.evaluate(sample)).connected, { timeout: 15_000, intervals: [50] }).toBe(0)
  const noticedMs = Date.now() - from
  await page.waitForTimeout(500)
  return { lastPacketMs: await page.evaluate(() => (window as unknown as { __lastPacketAt?: number }).__lastPacketAt ?? 0) - from, noticedMs, pressedMs }
}

/** How many people's sound and moving pictures reached each page in a second. */
async function reaching(pages: Page[]) {
  const before = await Promise.all(pages.map(page => page.evaluate(sample)))
  await pages[0]!.waitForTimeout(1200)
  const after = await Promise.all(pages.map(page => page.evaluate(sample)))
  return after.map((row, i) => ({
    heard: Object.entries(row.audio).filter(([id, energy]) => energy > (before[i]!.audio[id] ?? Infinity)).length,
    seen: Object.entries(row.pictures).filter(([id, hash]) => id in before[i]!.pictures && before[i]!.pictures[id] !== hash).length,
    open: row.open, connected: row.connected, routes: row.routes, notice: row.notice,
  }))
}

/** What arrives at one page over three seconds: sounds, and moving pictures by width. */
async function arriving(page: Page) {
  const before = await page.evaluate(sample)
  await page.waitForTimeout(3000)
  const after = await page.evaluate(sample)
  const moving = Object.entries(after.frames).filter(([id, frames]) => frames > (before.frames[id] ?? Infinity)).map(([id]) => ({ width: after.widths[id]!, height: after.heights[id]! })), tall = moving.filter(at => at.height > at.width && at.height >= 1000)
  return { sounds: Object.entries(after.audio).filter(([id, energy]) => energy > (before.audio[id] ?? Infinity)).length,
    // A phone's own screen is a tall picture.
    shares: moving.filter(at => at.width >= 1280).length, tall: tall.length, cameras: moving.filter(at => at.width < 1280 && !tall.includes(at)).length, sizes: moving.map(at => `${at.width}x${at.height}`), open: after.open, notice: after.notice }
}

/** Packets at one page so far, as the browser counts them. */
async function packets() {
  const row = { audioIn: 0, videoIn: 0, lost: 0, out: 0, states: '', rtt: 0 }
  for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) {
    if (pc.signalingState === 'closed') continue
    row.states += `${pc.connectionState}/${pc.iceConnectionState} `
    const report = await pc.getStats().catch(() => undefined)
    report?.forEach(value => {
      if (value.type === 'inbound-rtp') { row[value.kind === 'audio' ? 'audioIn' : 'videoIn'] += value.packetsReceived ?? 0; row.lost += value.packetsLost ?? 0 }
      if (value.type === 'outbound-rtp') row.out += value.packetsSent ?? 0
      if (value.type === 'candidate-pair' && value.nominated && value.currentRoundTripTime) row.rtt = value.currentRoundTripTime
    })
  }
  return row
}

async function room(baseURL: string, info: TestInfo, ends: string) {
  expect(process.env.E2E_NODE_SPRY_BINARY).toBeTruthy(); expect(process.env.E2E_NODE_SHELTER_BINARY).toBeTruthy()
  const app = new URL(baseURL).origin, ownerKey = generateSecretKey()
  const written = info.outputPath('forwarder.jsonl')
  writeFileSync(written, '')
  const fixture = await nodeBrowserFixture(app, { pairedFront: true, callForwarding: true, additionalOrigins: [ORIGIN], forwarderModules: [new URL('./forwarder-consent-lost.mjs', import.meta.url).href, `${new URL('./forwarder-lateness.mjs', import.meta.url).href}?file=${encodeURIComponent(written)}`,
    `${new URL('./forwarder-renewals.mjs', import.meta.url).href}?file=${encodeURIComponent(info.outputPath('renewals.jsonl'))}`,
    ...(LOSE_FIRST_MS ? [`${new URL('./forwarder-lose-first.mjs', import.meta.url).href}?ms=${LOSE_FIRST_MS}`] : []),
    ...(LONG_AWAY ? [`${new URL('./forwarder-long-away.mjs', import.meta.url).href}?file=${encodeURIComponent(info.outputPath('long-away.jsonl'))}`] : [])], relayPortFirst: 51400, relayPortCount: 128,
    turnPorts: TURN, aggregateBytesPerSecond: 16_000_000 })
  const browser = await chromium.launch({ args: [...LAUNCH,
    `--host-resolver-rules=MAP node.example:443 127.0.0.1:${fixture.frontPort}`,
  ] }).catch(async error => { await fixture.close(); throw error })
  const contexts: BrowserContext[] = [], errors: string[] = [], refused: string[] = [], evidence: unknown[] = []
  const log = (label: string, value: unknown = {}) => { evidence.push({ label, value }); console.log(label, JSON.stringify(value)) }
  const started = Date.now()
  const at = () => Math.round((Date.now() - started) / 100) / 10
  function watch(page: Page, who: string) {
    page.on('pageerror', error => { if ([app, ORIGIN].some(origin => page.url().startsWith(origin + '/'))) errors.push(`${who}: ${error.message}`) })
    page.on('response', reply => {
      const url = new URL(reply.url())
      if (url.origin === 'https://node.example' && !reply.ok()) refused.push(`${at()} ${who} ${url.pathname} ${reply.status()}`)
    })
    page.on('requestfailed', request => {
      const url = new URL(request.url())
      if (url.origin === 'https://node.example') refused.push(`${at()} ${who} ${url.pathname} ${request.failure()?.errorText}`)
    })
  }
  async function device(who: string, owner: boolean) {
    const context = await newDeviceContext(browser, baseURL, { ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })
    contexts.push(context)
    await context.grantPermissions(['camera', 'microphone', 'local-network-access'], { origin: app })
    await prepare(context, who)
    if (owner) await sign(context)
    const page = await context.newPage()
    watch(page, who)
    return page
  }
  /** The desktop app: the packaged one in a container, or else an unpackaged
   * one, which accepts a disposable profile. */
  const desktops: (() => Promise<void>)[] = [], natives: BrowserContext[] = [], boxes: PackagedDesktop[] = []
  async function desktop(who: string) {
    const args = ['--ignore-certificate-errors', ...LAUNCH, `--host-resolver-rules=MAP node.example:443 127.0.0.1:${fixture.frontPort}`]
    if (process.env.E2E_FORWARDED_PACKAGE) {
      const only = process.env.E2E_FORWARDED_ONLY
      const boxed = await packagedDesktop(process.env.E2E_FORWARDED_PACKAGE,
        { tcp: [Number(new URL(baseURL).port), fixture.frontPort!, ...only === 'tcp' ? [] : [TURN.tls], ...only === 'tls' ? [] : [TURN.udpTcp]], udp: only ? [] : [TURN.udpTcp] }, args)
      desktops.push(boxed.stop); natives.push(boxed.context); boxes.push(boxed)
      await boxed.context.addInitScript(INSTRUMENT)
      await prepare(boxed.context, who)
      watch(boxed.page, who)
      await boxed.page.goto(HOME)
      return boxed.page
    }
    const profile = mkdtempSync(join(tmpdir(), 'kithmoot-forwarded-'))
    const native = await electron.launch({ executablePath: process.env.E2E_FORWARDED_DESKTOP!,
      args: [...args, `--user-data-dir=${profile}`, fileURLToPath(new URL('../desktop/', import.meta.url))],
      env: { ...process.env as Record<string, string>, KITHMOOT_DESKTOP_TEST_PROFILE: profile } })
    desktops.push(async () => { await stopIsolatedApp(native, profile); rmSync(profile, { recursive: true, force: true }) })
    const context = native.context()
    natives.push(context)
    await context.addInitScript(INSTRUMENT)
    await prepare(context, who)
    const page = await native.firstWindow()
    watch(page, who)
    await page.goto(HOME)
    return page
  }
  /** What stands between the app and the outside, on every kind of device. */
  async function prepare(context: BrowserContext, who: string) {
    await context.addInitScript(SYNTHETIC_MIC)
    await context.addInitScript(SYNTHETIC_SCREEN_WITH_AUDIO)
    await context.addInitScript(name => { try { localStorage.setItem('kithmoot.name', name) } catch { /* Not the app yet. */ } }, who)
    await context.addInitScript(() => {
      // Only the disposable relay's name is replaced, after the app has checked it.
      const Base = window.RTCPeerConnection
      const local = (config?: RTCConfiguration) => config && { ...config, iceServers: config.iceServers?.map(server => ({ ...server,
        urls: [server.urls].flat().map(url => url.replace(/^(stun:|turn:|turns:)(?:turn\.)?node\.example(?=:)/, '$1' + '127.0.0.1')) })) }
      window.RTCPeerConnection = class extends Base {
        constructor(config?: RTCConfiguration) { super(local(config)) }
        override setConfiguration(config?: RTCConfiguration) { return super.setConfiguration(local(config)) }
      }
    })
    const accountRelay = new URL('/__test-relay', baseURL); accountRelay.protocol = 'wss:'
    await context.addInitScript(accountRelay => {
      const Base = window.WebSocket, state = window as unknown as { __sockets: number; __frames: Record<string, number> }
      state.__sockets = 0; state.__frames = {}
      window.WebSocket = class extends Base {
        constructor(url: string | URL, protocols?: string | string[]) {
          const value = String(url)
          super(value === 'wss://node.example/events' || value.includes('localhost') ? value : accountRelay, protocols)
          if (value === 'wss://node.example/events') {
            const number = state.__sockets++
            this.counted = what => { const key = `${number} ${what}`; state.__frames[key] = (state.__frames[key] ?? 0) + 1 }
            this.addEventListener('close', () => this.counted!('closed'))
            this.addEventListener('message', ({ data }) => {
              const frame = JSON.parse(String(data))
              this.counted!(frame[0] === 'EVENT' ? `in ${frame[2].kind}` : frame[0] === 'OK' ? frame[2] ? 'ok' : `refused ${frame[3]}` : ['CLOSED', 'NOTICE'].includes(frame[0]) ? frame.filter((_: unknown, i: number) => i !== 1 || frame[0] === 'NOTICE').join(' ') : `in ${frame[0]}`)
            })
          }
        }
        // Not a private field: this function is compiled without its helpers.
        counted?: (what: string) => void
        override send(data: Parameters<WebSocket['send']>[0]): void {
          if (this.counted && typeof data === 'string') { const frame = JSON.parse(data); this.counted(frame[0] === 'EVENT' ? `out ${frame[1].kind}` : `out ${frame[0]}`) }
          super.send(data)
        }
      }
    }, accountRelay.href)
  }
  async function sign(context: BrowserContext) {
    await context.exposeFunction('ownerPublicKey', () => getPublicKey(ownerKey))
    await context.exposeFunction('ownerSign', (value: EventTemplate) => finalizeEvent(value, ownerKey))
    // The owner's devices give each other the room's key in messages to themselves.
    await context.exposeFunction('ownerEncrypt', (peer: string, text: string) => encrypt(text, getConversationKey(ownerKey, peer)))
    await context.exposeFunction('ownerDecrypt', (peer: string, text: string) => decrypt(text, getConversationKey(ownerKey, peer)))
    await context.addInitScript(() => {
      const state = window as unknown as { ownerPublicKey(): Promise<string>; ownerSign(event: unknown): Promise<unknown>
        ownerEncrypt(peer: string, text: string): Promise<string>; ownerDecrypt(peer: string, text: string): Promise<string> }
      Object.defineProperty(window, 'nostr', { configurable: true, value: { getPublicKey: () => state.ownerPublicKey(), signEvent: (event: unknown) => state.ownerSign(event),
        nip44: { encrypt: (peer: string, text: string) => state.ownerEncrypt(peer, text), decrypt: (peer: string, text: string) => state.ownerDecrypt(peer, text) } } })
    })
  }
  async function close() {
    const path = info.outputPath('forwarded-room-call.json')
    writeFileSync(path, JSON.stringify({ evidence, refused, errors }, null, 2))
    await info.attach('forwarded-room-call.json', { path, contentType: 'application/json' })
    if (refused.length) console.log('Refused or failed requests', refused)
    if (errors.length) console.log('Page errors', errors)
    await Promise.all(contexts.map(context => context.close().catch(() => {})))
    for (const stop of desktops) await stop().catch(error => console.log('Desktop did not stop cleanly', String(error)))
    await browser.close(); await fixture.close(); ownerKey.fill(0)
  }
  async function open() {
    const keeper = await device('Owner', true)
    await signInAccount(keeper, baseURL); await openCallSettings(keeper, 'Your KithMoot node')
    await keeper.locator('#nodePairingInput').fill(fixture.pairing()); await keeper.locator('#nodePair').click()
    await keeper.locator('#actionConfirm').click(); await expect(keeper.locator('#nodeHost')).toHaveText('node.example')
    await closeSettings(keeper); await openNewRoomForm(keeper)
    await keeper.locator('#roomName').fill('Disposable forwarded room')
    if (await keeper.locator('#newRoomYourName').isVisible()) await keeper.locator('#newRoomYourName').fill('Owner')
    await expect(keeper.locator('#roomOnNode')).toBeChecked()
    await keeper.locator('#roomEnds').selectOption(ends)
    await keeper.locator('#create').click()
    await expect(keeper.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    return keeper
  }
  async function enter(page: Page, link: string) {
    await page.goto(link)
    await expect.poll(async () => await page.locator('#chatInput').isVisible() || await page.locator('#actionConfirm').isVisible(), { timeout: 30_000 }).toBe(true)
    if (await page.locator('#actionConfirm').isVisible()) await page.locator('#actionConfirm').click()
  }
  /** Somebody with the invitation, and an owner who lets them in. */
  async function guest(who: string, keeper: Page | (() => Promise<void>), link: string, native = false) {
    const page = native ? await desktop(who) : await device(who, false)
    if (native) {
      // The same invitation, at the app's own address.
      await page.evaluate(hash => { location.hash = hash }, new URL(link).hash)
      await page.reload()
    }
    await enter(page, native ? page.url() : link)
    if (typeof keeper === 'function') await keeper()
    else {
      const card = keeper.locator('.approvalCard.knock')
      await expect(card).toHaveCount(1, { timeout: 30_000 })
      await card.getByRole('button', { name: 'Let in', exact: true }).click()
    }
    await expect(page.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    return page
  }
  async function settled(label: string, pages: Page[], people = pages.length, timeout = 45_000) {
    const from = Date.now()
    let rows: Awaited<ReturnType<typeof reaching>> = []
    try {
      await expect.poll(async () => {
        rows = await reaching(pages)
        return rows.every(row => row.heard === people - 1 && row.seen === people - 1)
      }, { message: label, timeout, intervals: [100] }).toBe(true)
    } catch (error) {
      for (const context of contexts) for (const page of context.pages())
        log('what each device says', await page.evaluate(() => {
          const state = window as unknown as { __kithmootForwardedCall?(): unknown; __frames: unknown }
          return { call: state.__kithmootForwardedCall?.(), relay: state.__frames }
        }).catch(() => 'closed'))
      throw error
    } finally { log(label, { at: at(), ms: Date.now() - from, rows }) }
    return rows
  }
  /** Follow packets at every page and at the node's relay until stopped. */
  function trace(pages: Page[], everyMs = 3000) {
    let going = true
    const done = (async () => {
      while (going) {
        const [rows, relay] = await Promise.all([Promise.all(pages.map(page => page.evaluate(packets).catch(() => undefined))), fixture.relayMetrics().catch(error => String(error))])
        const seen = JSON.parse(readFileSync(written, 'utf8').trim().split('\n').at(-1) || '{}')
        evidence.push({ label: 'trace', value: { at: at(), rows, relay, forwarder: seen } })
        console.log('trace', at(), JSON.stringify(rows.map(r => r && [r.audioIn, r.videoIn, r.lost, r.out, r.rtt, r.states.trim()])), JSON.stringify(relay), JSON.stringify(seen))
        await new Promise(r => setTimeout(r, everyMs))
      }
    })()
    return async () => { going = false; await done }
  }
  function forwarder() {
    const child = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 1 << 24 }).split('\n').map(line => line.trim().split(/\s+/))
      .filter(([, parent, ...command]) => parent === String(process.pid) && command.join(' ').includes('rtp-forwarder/child')).map(([pid]) => Number(pid))
    expect(child).toHaveLength(1)
    return child[0]!
  }
  /** The forwarder's right to send runs out on every connection at once. */
  const loseConsent = () => process.kill(forwarder(), 'SIGUSR2')
  /** The worst of the last seconds, as the forwarder's own process saw them. */
  function measured(seconds: number) {
    const rows = readFileSync(written, 'utf8').trim().split('\n').slice(-seconds).filter(Boolean).map(line => JSON.parse(line) as Record<string, number>)
    const worst = (name: string) => Math.max(0, ...rows.map(row => row[name]!))
    return { soundLateMs: worst('soundLateMs'), pictureLateMs: worst('pictureLateMs'), soundSentLateMs: worst('soundSentLateMs'), pictureSentLateMs: worst('pictureSentLateMs'), heldUpMs: worst('heldUpMs'), cpu: worst('cpu'), unsentBytes: worst('unsentBytes') }
  }
  /** What each page has open at the room's relay, which allows a connection
   * 16 subscriptions, and what the relay turned down. */
  async function relayUse(label: string) {
    const rows = await Promise.all([...contexts, ...natives].flatMap(context => context.pages()).map(page => page.evaluate(() => {
      const frames = (window as unknown as { __frames?: Record<string, number> }).__frames ?? {}, sockets: Record<string, { subscriptions: number; closed?: true; refused: string[] }> = {}
      for (const [key, times] of Object.entries(frames)) {
        const [socket, what] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)], row = sockets[socket] ??= { subscriptions: 0, refused: [] }
        if (what === 'out REQ') row.subscriptions += times
        else if (what === 'out CLOSE') row.subscriptions -= times
        else if (what === 'closed') row.closed = true
        else if (what.startsWith('CLOSED')) { row.subscriptions -= times; row.refused.push(`${what} x${times}`) }
        else if (what.startsWith('refused') || what.startsWith('NOTICE')) row.refused.push(`${what} x${times}`)
      }
      return Object.values(sockets).filter(row => !row.closed || row.refused.length)
    }).catch(() => [])))
    log(label, rows)
    return rows
  }
  /** Nobody comes or goes, so nothing may be missed. */
  async function hold(pages: Page[], people = pages.length) {
    const until = Date.now() + HOLD_S * 1000, load = () => loadavg().map(n => Math.round(n)).join('/'), loads = [load()]
    let looks = 0, missed = 0, rate = Infinity, concealed = 0
    await listening(pages)
    while (Date.now() < until) {
      const now = await reaching(pages)
      await pages[0]!.waitForTimeout(1500)
      const sound = await listening(pages)
      looks++; rate = Math.min(rate, sound.rate); concealed = Math.max(concealed, sound.concealed)
      if (looks % 10 === 0) loads.push(load())
      if (sound.people !== people - 1 || sound.rate < 45 || sound.concealed > .03 || !now.every(row => row.heard === people - 1 && row.seen === people - 1)) {
        missed++; log('something was missed', { at: at(), sound, reached: now.map(row => [row.heard, row.seen]), load: load() })
      }
    }
    log('held', { seconds: HOLD_S, looks, missed, worst: { packetsPerSecond: rate, madeUp: concealed }, loads, forwarder: measured(HOLD_S) })
    expect(missed, 'Everybody must hear and see everybody for as long as nobody comes or goes').toBe(0)
  }
  return { fixture, boxes, hold, relayUse, trace, loseConsent, forwarder, measured, device, watch, contexts, errors, refused, log, close, open, enter, guest, settled, at }
}

const saved = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('kithmoot.node-room.'))
  .map(key => JSON.parse(localStorage.getItem(key)!)).map(room => ({ forwards: room.callForwarding === true, keeps: !!room.authoritySk })))

test('a timed room on a node that forwards holds its calls through people coming, going and being removed', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only', 'explicit disposable local node check')
  test.setTimeout((HOLD_S + 420) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  try {
    const { settled, log } = trial
    const owner = await trial.open(), link = owner.url()
    expect(await saved(owner)).toEqual([{ forwards: true, keeps: true }])
    let second = await trial.device('Owner', true)
    await signInAccount(second, baseURL!)
    // A new tab, so that the app reads the link as it starts.
    const context = second.context(); await second.close(); second = await context.newPage(); trial.watch(second, 'Owner again')
    await trial.enter(second, link)
    await expect(second.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => saved(second), { message: 'The owner\'s other device can keep the room too', timeout: 30_000 }).toEqual([{ forwards: true, keeps: true }])
    const one = await trial.guest('Guest one', owner, link)
    log('everybody is in the room', { at: trial.at() })

    await turnOnMedia(owner)
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    let rows = await settled('two people talk', [owner, one])
    for (const row of rows) { expect(row.open).toBe(1); expect(row.routes).toEqual(['relay,relay,relay']); expect(row.notice).toBe('') }
    expect(await saved(one)).toEqual([{ forwards: true, keeps: false }])

    const two = await trial.guest('Guest two', owner, link)
    await expect(two.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(two)
    rows = await settled('a third joins', [owner, one, two])
    for (const row of rows) { expect(row.open).toBe(1); expect(row.routes).toEqual(['relay,relay,relay']) }
    // The owner's other device has the room open but is not on the call.
    expect((await second.evaluate(sample)).open).toBe(0)

    await trial.hold([owner, one, two])
    await trial.relayUse('relay use, by page and connection')
    // The device that keeps the call goes away. The owner's other one takes over.
    const link2 = owner.url(), ownerContext = owner.context()
    await owner.close()
    await settled('the keeping device is closed', [one, two], 2, 90_000)
    const back = await ownerContext.newPage(); trial.watch(back, 'Owner back')
    await trial.enter(back, link2)
    await expect(back.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    await turnOnMedia(back)
    await settled('and comes back', [back, one, two])

    await openRoomDetails(back)
    await back.locator('#hostPanel > summary').click()
    await back.locator('#hostList .hostRow').filter({ hasText: 'Guest two' }).getByRole('button', { name: 'Remove', exact: true }).click()
    log('somebody is removed', await cutOff(two, () => back.locator('#actionConfirm').click()))
    await settled('the others go on', [back, one])
    expect((await two.evaluate(sample)).open).toBe(0)
    await trial.relayUse('relay use at the end')
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('an open-ended room on the same node keeps its own connections', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only', 'explicit disposable local node check')
  test.setTimeout(240_000)
  const trial = await room(baseURL!, info, '0')
  try {
    const owner = await trial.open()
    expect(await saved(owner)).toEqual([{ forwards: false, keeps: true }])
    const one = await trial.guest('Guest one', owner, owner.url())
    await turnOnMedia(owner)
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    await trial.settled('two people talk', [owner, one])
    expect(await saved(one)).toEqual([{ forwards: false, keeps: false }])
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('the desktop app takes part in the same calls', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !DESKTOP, 'needs an Electron executable and a desktop build, or a package')
  test.setTimeout((HOLD_S + 300) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  try {
    const owner = await trial.open(), link = owner.url()
    const one = await trial.guest('Guest one', owner, link), mac = await trial.guest('Desktop guest', owner, link, true)
    expect(await mac.evaluate(() => location.origin)).toBe(ORIGIN)
    await turnOnMedia(owner)
    for (const page of [one, mac]) {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }
    const rows = await trial.settled('two browsers and the desktop app', [owner, one, mac])
    // How the app reaches the relay, as its connection has it.
    const by = await mac.evaluate(async () => {
      const report = await (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.find(pc => pc.connectionState === 'connected')!.getStats()
      const transport = [...report.values()].find(row => row.type === 'transport'), pair = report.get(transport.selectedCandidatePairId)
      return report.get(pair.localCandidateId).relayProtocol
    })
    trial.log('the desktop app reaches the relay by', by)
    expect(by).toBe(process.env.E2E_FORWARDED_ONLY ?? 'udp')
    for (const row of rows) { expect(row.open).toBe(1); expect(row.routes).toEqual(['relay,relay,relay']) }
    await trial.hold([owner, one, mac])
    await trial.relayUse('relay use')
    await one.getByRole('button', { name: 'Leave call', exact: true }).click()
    await trial.settled('a browser leaves', [owner, mac])
    await turnOnMedia(one)
    await trial.settled('and returns', [owner, one, mac])
    await openRoomDetails(owner)
    await owner.locator('#hostPanel > summary').click()
    await owner.locator('#hostList .hostRow').filter({ hasText: 'Desktop guest' }).getByRole('button', { name: 'Remove', exact: true }).click()
    trial.log('the desktop app is removed', await cutOff(mac, () => owner.locator('#actionConfirm').click()))
    await trial.settled('the others go on', [owner, one])
    expect((await mac.evaluate(sample)).open).toBe(0)
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('somebody on a bad network costs the others nothing of anybody else', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.E2E_FORWARDED_PACKAGE || !(process.env.E2E_FORWARDED_NETEM || process.env.E2E_FORWARDED_LOSS_IN), 'needs the packaged desktop app on a worse network')
  test.setTimeout((HOLD_S + 300) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  /** Whose pictures move at a page over a second and a half. */
  const moving = async (page: Page) => {
    const frames = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>('#room .participant')].flatMap(box => {
      const count = Math.max(0, ...[...box.querySelectorAll('video')].map(video => video.getVideoPlaybackQuality().totalVideoFrames))
      return box.dataset.self === 'true' ? [] : [[box.dataset.name ?? box.querySelector('.name')?.textContent ?? '', count]]
    })) as Record<string, number>)
    const before = await frames()
    await page.waitForTimeout(1500)
    return Object.entries(await frames()).filter(([name, count]) => count > (before[name] ?? Infinity)).map(([name]) => name).sort()
  }
  try {
    const owner = await trial.open(), link = owner.url()
    const one = await trial.guest('Guest one', owner, link), bad = await trial.guest('Bad network', owner, link, true)
    await turnOnMedia(owner)
    for (const page of [one, bad]) {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }
    const pages = [owner, one, bad]
    await expect.poll(async () => (await reaching(pages)).map(row => row.heard), { message: 'everybody is heard', timeout: 60_000, intervals: [250] }).toEqual([2, 2, 2])
    await expect.poll(async () => (await Promise.all(pages.map(moving))).map(names => names.filter(name => name !== 'Bad network').length), { message: 'the two good cameras arrive', timeout: 60_000 }).toEqual([1, 1, 2])
    const from = trial.at(), until = Date.now() + HOLD_S * 1000
    // Speech comes first for somebody who loses much of what comes to them.
    const lossIn = Number(process.env.E2E_FORWARDED_LOSS_IN ?? 0), gone = process.env.E2E_FORWARDED_NETEM?.match(/loss,(\d+)%/)?.[1]
    const least = 50 * (1 - 2 * Math.max(lossIn, Number(gone ?? 0) / 100)) - 5, sizes: number[] = []
    let looks = 0, theirs = 0, rate = Infinity, concealed = 0
    const missed: unknown[] = []
    await listening(pages)
    const totals = () => Promise.all(pages.map(page => page.evaluate(soundTotals))), first = await totals()
    while (Date.now() < until) {
      const seen = await Promise.all(pages.map(moving)), sound = await listening(pages)
      sizes.push(seen[2]!.length)
      looks++; theirs += seen.slice(0, 2).filter(names => names.includes('Bad network')).length
      rate = Math.min(rate, sound.rate); concealed = Math.max(concealed, sound.concealed)
      // What everybody else sends, and all speech.
      if (seen.slice(0, lossIn ? 2 : 3).map(names => names.filter(name => name !== 'Bad network').length).join() !== (lossIn ? '1,1' : '1,1,2') || sound.people !== 2 || sound.rate < least) missed.push({ at: trial.at(), seen, sound })
    }
    const last = await totals(), names = ['owner', 'one', 'bad']
    trial.log('sound over the whole time', last.flatMap((rows, i) => rows.map((row, n) => {
      const was = first[i]![n]!, over = (key: string) => row[key]! - was[key]!
      return { at: names[i], madeUp: Math.round(1000 * over('made') / over('samples')) / 1000, waitsMs: Math.round(1000 * over('waited') / over('played')), ...Object.fromEntries(['packets', 'lost', 'late', 'asked', 'again', 'repaired'].map(key => [key, over(key)])) }
    })))
    trial.log('what sound was agreed', await bad.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.filter(pc => pc.connectionState === 'connected').map(pc =>
      [pc.localDescription, pc.remoteDescription].map(d => [...new Set(d!.sdp.split(/(?=^m=)/m).filter(part => part.startsWith('m=audio')).flatMap(part => part.match(/^a=(?:rtcp-fb|fmtp):.+$/gm) ?? []).map(line => line.trim()))]))))
    trial.log('beside a bad network', { from, looks, missed, badPictures: `${theirs} of ${looks * 2}`, picturesThere: sizes.join(''), worst: { packetsPerSecond: rate, madeUp: concealed } })
    expect(missed).toEqual([])
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('two people share at once with sound, a third waits, and cameras off the page stop', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only', 'explicit disposable local node check')
  test.setTimeout(360_000)
  const trial = await room(baseURL!, info, 'duration')
  const shows = async (label: string, page: Page, wanted: { sounds: number; shares: number; cameras: number }) => {
    let row: Awaited<ReturnType<typeof arriving>> | undefined
    try { await expect.poll(async () => { row = await arriving(page); return { sounds: row.sounds, shares: row.shares, cameras: row.cameras } }, { message: label, timeout: 60_000, intervals: [100] }).toEqual(wanted) }
    finally { trial.log(label, { at: trial.at(), row }) }
  }
  try {
    const owner = await trial.open(), link = owner.url()
    const one = await trial.guest('Guest one', owner, link), two = await trial.guest('Guest two', owner, link)
    await turnOnMedia(owner)
    for (const page of [one, two]) {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }
    await trial.settled('three people talk', [owner, one, two])

    // More tiles than a page holds. Only these three people send anything: the
    // rest are drawn, which exercises the pager and says nothing of capacity.
    await chooseCallLayout(two, 'Gallery')
    await two.evaluate(() => {
      for (let i = 0; i < 20; i++) {
        const box = document.createElement('div'), heading = document.createElement('h3'), label = document.createElement('span')
        box.className = 'participant onCall standIn'; label.className = 'name'
        box.dataset.participant = `stand-in-${i}`; box.dataset.self = 'false'; box.dataset.name = label.textContent = `Guest ${i}`
        heading.append(label); box.append(heading); document.getElementById('room')!.append(box)
      }
    })
    const pager = two.locator('#galleryPager')
    await expect(pager).toBeVisible()
    await pager.getByRole('button', { name: 'Next gallery page' }).focus()
    await two.keyboard.press('End')
    await shows('both cameras are off the page', two, { sounds: 2, shares: 0, cameras: 0 })
    await shows('and nobody else notices', one, { sounds: 2, shares: 0, cameras: 2 })
    await pager.focus()
    await two.keyboard.press('Home')
    await shows('back on the first page', two, { sounds: 2, shares: 0, cameras: 2 })
    await two.evaluate(() => { for (const box of document.querySelectorAll('.standIn')) box.remove() })

    await owner.locator('#toggleScreen').click()
    await shows('one share', two, { sounds: 3, shares: 1, cameras: 2 })
    await one.locator('#toggleScreen').click()
    await shows('two shares', two, { sounds: 4, shares: 2, cameras: 2 })
    await shows('a presenter sees the other share', owner, { sounds: 3, shares: 1, cameras: 2 })

    await two.locator('#toggleScreen').click()
    await expect(two.locator('#fleetwingCall')).toContainText('Two people are already sharing', { timeout: 20_000 })
    await shows('the first two go on', owner, { sounds: 3, shares: 1, cameras: 2 })
    await owner.locator('#toggleScreen').click()
    await shows('the third takes the free place', owner, { sounds: 4, shares: 2, cameras: 2 })
    await expect(two.locator('#fleetwingCall')).not.toContainText('Two people are already sharing')
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('a group joins at once, holds, loses somebody and gets them back', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || PEOPLE < 4, 'explicit disposable local node check, with E2E_FORWARDED_CALLS_PEOPLE')
  test.setTimeout((HOLD_S + 60 * PEOPLE + 240) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  let stop: (() => Promise<void>) | undefined
  try {
    const owner = await trial.open(), link = owner.url(), guests: Page[] = []
    // Admission is one at a time, as the owner approves each. The call is not.
    for (let i = 1; i < PEOPLE; i++) guests.push(await trial.guest(`Guest ${i}`, owner, link, i === 1 && DESKTOP))
    trial.log('everybody is in the room', { at: trial.at(), people: PEOPLE })
    stop = trial.trace([owner, ...guests])
    await turnOnMedia(owner)
    await Promise.all(guests.map(async page => {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }))
    const everybody = [owner, ...guests]
    for (const row of await trial.settled('everybody talks', everybody, PEOPLE, 90_000)) { expect(row.open).toBe(1); expect(row.routes).toEqual(['relay,relay,relay']) }
    await trial.hold(everybody)
    await trial.relayUse('relay use')
    const last = guests.at(-1)!
    await last.getByRole('button', { name: 'Leave call', exact: true }).click()
    await trial.settled('one leaves', everybody.filter(page => page !== last), PEOPLE - 1)
    await turnOnMedia(last)
    await trial.settled('and returns', everybody, PEOPLE)
    expect(trial.errors).toEqual([])
  } finally { await stop?.(); await trial.close() }
})

/** How long two people are without each other's sound, looked at every 200 ms,
 * until this is called. A third person's sound counts too, so use it while that person is away. */
function quietBetween(owner: Page, one: Page) {
  let going = true, quietMs = 0, worst = 0
  const last = Date.now(), heard = async (page: Page) => Object.values((await page.evaluate(sample)).audio).reduce((n, energy) => Math.max(n, energy), 0)
  const watch = async (page: Page) => {
    let at = last, energy = await heard(page)
    while (going) {
      await page.waitForTimeout(200)
      const now = await heard(page)
      if (now !== energy) { quietMs = Date.now() - at; worst = Math.max(worst, quietMs); at = Date.now(); energy = now }
    }
  }
  const done = Promise.all([watch(owner), watch(one)])
  return async () => { going = false; await done; return worst }
}

test('a renewed login that somebody hears of late costs nobody anything', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || HOLD_S < 270, 'explicit disposable local node check, held past a renewal')
  test.setTimeout((HOLD_S + 240) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  let stop: (() => Promise<void>) | undefined
  try {
    const owner = await trial.open(), link = owner.url()
    const second = await trial.guest('A second late', owner, link), third = await trial.guest('Three seconds late', owner, link), everybody = [owner, second, third]
    await turnOnMedia(owner)
    for (const page of [second, third]) {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }
    await trial.settled('three people talk', everybody)
    // The node has answered and its forwarder is asking about the new route,
    // but this device does not know yet. It waits four seconds for an answer.
    for (const [page, late] of [[second, 1000], [third, 3000]] as const) await page.evaluate(late => {
      const state = window as unknown as { __late: number }, fetch = window.fetch.bind(window)
      state.__late = 0
      window.fetch = async (...request) => {
        const reply = await fetch(...request), asked = request[0]
        if (!String(asked instanceof Request ? asked.url : asked).endsWith('/node/v1/call/offer')) return reply
        state.__late++
        await new Promise(done => setTimeout(done, late))
        return reply
      }
    }, late)
    const audiences = () => Promise.all(everybody.map(page => page.evaluate(() => (window as unknown as { __kithmootForwardedCall?(): { audiences: number } }).__kithmootForwardedCall?.().audiences)))
    const before = await audiences()
    stop = trial.trace(everybody)
    const quiet = quietBetween(second, third)
    let quietMs = Infinity
    try { await trial.hold(everybody) }
    finally { quietMs = await quiet(); trial.log('late answers', { quietMs, answers: await Promise.all([second, third].map(page => page.evaluate(() => (window as unknown as { __late: number }).__late))), before, after: await audiences() }) }
    expect(quietMs, 'The longest silence').toBeLessThan(1000)
    expect(await audiences()).toEqual(before)
    for (const page of [second, third]) expect(await page.evaluate(() => (window as unknown as { __late: number }).__late)).toBeGreaterThan(0)
    expect(trial.errors).toEqual([])
  } finally { await stop?.(); await trial.close() }
})

test('short outages cost the others nothing, and nobody who is removed during one gets back in', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.E2E_FORWARDED_PACKAGE, 'needs the packaged desktop app')
  test.setTimeout(420_000)
  const trial = await room(baseURL!, info, 'duration')
  try {
    const owner = await trial.open(), link = owner.url()
    const one = await trial.guest('Guest one', owner, link), away = await trial.guest('Desktop guest', owner, link, true), box = trial.boxes[0]!
    await turnOnMedia(owner)
    for (const page of [one, away]) {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }
    await trial.settled('three people talk', [owner, one, away])
    const audiences = () => Promise.all([owner, one, away].map(page => page.evaluate(() => (window as unknown as { __kithmootForwardedCall?(): { audiences: number } }).__kithmootForwardedCall?.().audiences)))
    const gone = async (label: string) => {
      box.network('none')
      await expect.poll(async () => (await reaching([owner, one])).map(row => row.heard), { message: `${label}: nobody hears it`, timeout: 15_000, intervals: [50] }).toEqual([1, 1])
    }
    const before = await audiences()
    for (const n of [1, 2, 3]) {
      const quiet = quietBetween(owner, one), from = Date.now()
      await gone(`outage ${n}`)
      await new Promise(done => setTimeout(done, Math.max(0, 10_000 - (Date.now() - from))))
      box.network('whole')
      const back = Date.now()
      try { await trial.settled(`back from outage ${n}`, [owner, one, away], 3, 45_000) }
      finally { trial.log(`outage ${n}`, { backMs: Date.now() - back, othersQuietMs: await quiet(), audiences: await audiences() }) }
      await owner.waitForTimeout(15_000)
    }
    // Nobody had to start again.
    expect(await audiences()).toEqual(before)

    await openRoomDetails(owner)
    if (!await owner.locator('#hostList').isVisible()) await owner.locator('#hostPanel > summary').click()
    await owner.locator('#hostList .hostRow').filter({ hasText: 'Desktop guest' }).getByRole('button', { name: 'Remove', exact: true }).click()
    await gone('removed while away')
    await owner.locator('#actionConfirm').click()
    await trial.settled('the others go on', [owner, one])
    box.network('whole')
    // Longer than it may be mended for, and than the forwarder keeps a connection.
    const looks: number[][] = []
    for (const until = Date.now() + 40_000; Date.now() < until;) {
      looks.push([...(await reaching([owner, one])).map(row => row.heard), (await reaching([away]))[0]!.heard])
      await owner.waitForTimeout(500)
    }
    trial.log('after the removal', { looks: looks.length, heard: [0, 1, 2].map(i => Math.max(...looks.map(row => row[i]!))) })
    expect(looks.every(([a, b, c]) => a === 1 && b === 1 && c === 0), 'Somebody removed must stay out').toBe(true)
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('the desktop app comes back by itself from sleep, from an outage and to a network without UDP', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.E2E_FORWARDED_PACKAGE, 'needs the packaged desktop app')
  test.setTimeout(600_000)
  const trial = await room(baseURL!, info, 'duration')
  try {
    const owner = await trial.open(), link = owner.url()
    const one = await trial.guest('Guest one', owner, link), away = await trial.guest('Desktop guest', owner, link, true), box = trial.boxes[0]!
    await turnOnMedia(owner)
    for (const page of [one, away]) {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }
    await trial.settled('three people talk', [owner, one, away])
    const others = () => quietBetween(owner, one)
    for (const { label, seconds, begin, end } of [
      { label: 'sleep', seconds: 45, begin: () => box.sleep(true), end: () => box.sleep(false) },
      { label: 'an outage', seconds: 25, begin: () => box.network('none'), end: () => box.network('whole') },
      { label: 'no more UDP', seconds: 0, begin: () => box.network('no udp'), end: () => {} },
    ]) {
      const quiet = others(), steps: unknown[] = [], started = Date.now()
      let shown = ''
      // What the app itself does about it, each time that changes.
      const follow = setInterval(() => {
        void away.evaluate(() => {
          const state = window as unknown as { __kithmootForwardedCall?(): Record<string, unknown>; __sockets: number; __pcs: RTCPeerConnection[] }
          const { phase, trouble, audiences, failures } = state.__kithmootForwardedCall?.() ?? {}
          return { phase, trouble, audiences, failures, sockets: state.__sockets, peers: state.__pcs.filter(pc => pc.signalingState !== 'closed').map(pc => pc.connectionState).join() }
        }).then(now => { const key = JSON.stringify(now); if (key !== shown) { shown = key; steps.push([Date.now() - started, ...Object.values(now)]) } }, () => {})
      }, 250)
      begin()
      // Really gone, and not merely said to be.
      const gone = Date.now()
      await expect.poll(async () => (await reaching([owner, one])).map(row => row.heard), { message: `${label}: nobody hears it`, timeout: 15_000, intervals: [50] }).toEqual([1, 1])
      const goneMs = Date.now() - gone
      await new Promise(done => setTimeout(done, seconds * 1000))
      end()
      const from = Date.now()
      try { await trial.settled(`back from ${label}`, [owner, one, away], 3, 90_000) }
      finally { clearInterval(follow); trial.log(`what the app did: ${label}`, steps); trial.log(label, { goneMs, seconds, backMs: Date.now() - from, othersQuietMs: await quiet() }) }
      await trial.hold([owner, one, away])
    }
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('a call comes back by itself when its forwarder may no longer send', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only', 'explicit disposable local node check')
  test.setTimeout(360_000)
  const trial = await room(baseURL!, info, 'duration')
  let stop: (() => Promise<void>) | undefined
  try {
    const owner = await trial.open(), link = owner.url()
    const one = await trial.guest('Guest one', owner, link), two = await trial.guest('Guest two', owner, link)
    await turnOnMedia(owner)
    for (const page of [one, two]) {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }
    await trial.settled('three people talk', [owner, one, two])
    stop = trial.trace([owner, one, two])
    trial.loseConsent()
    await expect.poll(async () => (await reaching([owner, one, two])).every(row => row.heard === 0), { message: 'nobody hears anybody', timeout: 10_000, intervals: [50] }).toBe(true)
    trial.log('nobody hears anybody', { at: trial.at() })
    await trial.settled('and everybody is back', [owner, one, two], 3, 40_000)
    expect(trial.errors).toEqual([])
  } finally { await stop?.(); await trial.close() }
})

/** Hold the forwarder's process up as a busy computer does: of every two
 * seconds it may run for only a part. */
function starve(pid: number, runMs: number, everyMs = 2000) {
  let going = true
  const signal = (name: 'SIGSTOP' | 'SIGCONT') => { try { process.kill(pid, name) } catch { going = false } }
  const done = (async () => {
    while (going) {
      signal('SIGSTOP')
      await new Promise(r => setTimeout(r, everyMs - runMs))
      signal('SIGCONT')
      await new Promise(r => setTimeout(r, runMs))
    }
  })()
  return async () => { going = false; await done; signal('SIGCONT') }
}

test('a forwarder that is held up drops what is late and catches up', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || PEOPLE < 3, 'explicit disposable local node check, with E2E_FORWARDED_CALLS_PEOPLE')
  test.setTimeout(420_000)
  const trial = await room(baseURL!, info, 'duration')
  let stop = async () => {}, feed = async () => {}
  try {
    const owner = await trial.open(), guests: Page[] = []
    for (let i = 1; i < PEOPLE; i++) guests.push(await trial.guest(`Guest ${i}`, owner, owner.url()))
    const everybody = [owner, ...guests]
    await turnOnMedia(owner)
    await Promise.all(guests.map(async page => {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 60_000 })
      await turnOnMedia(page)
    }))
    await trial.settled('everybody talks', everybody, PEOPLE, 60_000)
    stop = trial.trace(everybody, 2000)
    await owner.waitForTimeout(10_000)
    trial.log('held up from here', { at: trial.at() })
    feed = starve(trial.forwarder(), Number(process.env.E2E_FORWARDED_CALLS_RUN_MS ?? 150))
    await owner.waitForTimeout(25_000)
    const during = trial.measured(20)
    await feed(); feed = async () => {}
    trial.log('allowed to run again', { at: trial.at(), during })
    await owner.waitForTimeout(5000)
    trial.log('five seconds later', trial.measured(3))
    await trial.settled('everybody is heard and seen again', everybody, PEOPLE, 60_000)
    // A process that ran a part of the time may lose sound. It may not hold
    // on to it: what is played must be what was said just now.
    expect(during.soundSentLateMs, 'sound that waits for seconds is worse than sound that is lost').toBeLessThan(2500)
    expect(trial.errors).toEqual([])
  } finally { await feed(); await stop(); await trial.close() }
})

/** The forwarder's process does not run at all for this long, once. */
async function stall(pid: number, ms: number) {
  process.kill(pid, 'SIGSTOP')
  try { await new Promise(r => setTimeout(r, ms)) } finally { process.kill(pid, 'SIGCONT') }
}

test('one short stall of the forwarder costs a few seconds of pictures, and no voices', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || PEOPLE < 4, 'explicit disposable local node check, with E2E_FORWARDED_CALLS_PEOPLE')
  test.setTimeout((60 * PEOPLE + 360) * 1000)
  const trial = await room(baseURL!, info, 'duration'), others = PEOPLE - 1
  try {
    const owner = await trial.open(), guests: Page[] = []
    for (let i = 1; i < PEOPLE; i++) guests.push(await trial.guest(`Guest ${i}`, owner, owner.url()))
    const everybody = [owner, ...guests]
    await turnOnMedia(owner)
    await Promise.all(guests.map(async page => {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 60_000 })
      await turnOnMedia(page)
    }))
    await trial.settled('everybody talks', everybody, PEOPLE, 90_000)
    await owner.waitForTimeout(8000)
    const pid = trial.forwarder(), rows: { ms: number; fewest: number; withoutS: number; voices: number; madeUp: number }[] = []
    for (const ms of (process.env.E2E_FORWARDED_CALLS_STALLS ?? '200,350,500,650').split(',').map(Number)) {
      // The computer may stall by itself, and that would be the same trouble.
      // Begin once everybody has seen everybody for longer than that takes.
      for (let since = Date.now(), until = since + 120_000; Date.now() - since < 15_000;) {
        expect(Date.now(), 'This computer never left the call alone for 15 seconds').toBeLessThan(until)
        if ((await reaching(everybody)).some(row => row.seen < others)) since = Date.now()
      }
      await listening(everybody)
      const from = Date.now()
      await stall(pid, ms)
      let fewest = others, voices = others, first = 0, last = 0, looks = ''
      // Trouble is noticed after two bad seconds, so look on for a while.
      for (let whole = 0; Date.now() - from < 40_000 && (whole < 3 || Date.now() - from < 9000);) {
        const now = await reaching(everybody), seen = Math.min(...now.map(row => row.seen)), at = Date.now() - from
        looks += seen; fewest = Math.min(fewest, seen); voices = Math.min(voices, ...now.map(row => row.heard))
        if (seen < others) { first ||= at; last = at; whole = 0 } else whole++
      }
      rows.push({ ms, fewest, withoutS: Math.round((last - first) / 100) / 10, voices, madeUp: (await listening(everybody)).concealed })
      trial.log('after a stall', { at: trial.at(), ...rows.at(-1), looks, forwarder: trial.measured(Math.ceil((Date.now() - from) / 1000)).heldUpMs, load: loadavg().map(Math.round) })
    }
    expect(Math.min(...rows.map(row => row.voices)), 'Everybody is still heard').toBe(others)
    expect(Math.max(...rows.map(row => row.withoutS)), 'Seconds without everybody\'s picture').toBeLessThan(12)
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('a camera that was on another page comes back with a picture', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || PEOPLE < 6, 'explicit disposable local node check, with E2E_FORWARDED_CALLS_PEOPLE of six or more')
  test.setTimeout((60 * PEOPLE + 420) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  try {
    const owner = await trial.open(), guests: Page[] = []
    for (let i = 1; i < PEOPLE; i++) guests.push(await trial.guest(`Guest ${i}`, owner, owner.url()))
    const everybody = [owner, ...guests]
    await turnOnMedia(owner)
    await Promise.all(guests.map(async page => {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 60_000 })
      await turnOnMedia(page)
    }))
    await trial.settled('everybody talks', everybody, PEOPLE, 90_000)
    /** Each camera a page lets in: packets, pictures, key pictures and requests so far. */
    const cameras = () => Promise.all(everybody.map(page => page.evaluate(async () => {
      const rows: Record<string, number[]> = {}
      for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) if (pc.connectionState === 'connected') for (const v of (await pc.getStats()).values())
        if (v.type === 'inbound-rtp' && v.kind === 'video' && pc.getTransceivers().find(link => link.mid === v.mid)?.receiver.track.enabled) rows[v.mid] = [v.packetsReceived ?? 0, v.framesDecoded ?? 0, v.keyFramesDecoded ?? 0, v.pliCount ?? 0]
      return rows
    })))
    const whole = everybody.map(page => page.viewportSize()!)
    let stuck = 0, back = 0
    for (const awayS of (process.env.E2E_FORWARDED_CALLS_AWAY ?? '5,20,45,75').split(',').map(Number)) {
      await Promise.all(everybody.map(page => page.setViewportSize({ width: 360, height: 480 })))
      await owner.waitForTimeout(awayS * 1000)
      const away = await cameras()
      await Promise.all(everybody.map((page, i) => page.setViewportSize(whole[i]!)))
      const looks: Awaited<ReturnType<typeof cameras>>[] = []
      for (let i = 0; i < 9; i++) { await owner.waitForTimeout(1000); looks.push(await cameras()) }
      const rows: string[] = []
      let returned = 0
      for (const [i] of everybody.entries()) for (const mid of Object.keys(looks.at(-1)![i]!)) {
        if (away[i]![mid]) continue
        returned++
        const seconds = looks.slice(1).map((look, at) => look[i]![mid]?.map((n, k) => n - (looks[at]![i]![mid]?.[k] ?? n)))
        // Whether it shows nothing in its last three seconds, though packets come.
        // Packets that cannot be read are not counted, so then none seem to.
        if (seconds.slice(-3).every(second => second && (LONG_AWAY || second[0]! >= 10) && !second[1])) rows.push(`${i}:${mid} ${seconds.map(second => second?.join('/') ?? '-').join(' ')}`)
      }
      back += returned; stuck += rows.length
      trial.log('cameras back', { at: trial.at(), awayS, returned, stuck: rows, load: loadavg().map(Math.round) })
    }
    expect(back, 'Cameras were away').toBeGreaterThan(0)
    if (LONG_AWAY) {
      const jumps = readFileSync(info.outputPath('long-away.jsonl'), 'utf8').trim().split('\n')
      trial.log('seemed long away', { jumps: jumps.length, first: jumps[0] })
    }
    expect(stuck).toBe(0)
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('a connection too small for every camera keeps its voices, and gets the cameras back when it is whole', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.E2E_FORWARDED_PACKAGE || PEOPLE < 4, 'needs the packaged desktop app, with E2E_FORWARDED_CALLS_PEOPLE')
  test.setTimeout((60 * PEOPLE + 420) * 1000)
  const trial = await room(baseURL!, info, 'duration'), others = PEOPLE - 1
  try {
    const owner = await trial.open(), guests: Page[] = []
    for (let i = 1; i < PEOPLE; i++) guests.push(await trial.guest(`Guest ${i}`, owner, owner.url(), i === 1))
    const everybody = [owner, ...guests], small = guests[0]!, box = trial.boxes[0]!
    await turnOnMedia(owner)
    await Promise.all(guests.map(async page => {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 60_000 })
      await turnOnMedia(page)
    }))
    await trial.settled('everybody talks', everybody, PEOPLE, 90_000)
    await owner.waitForTimeout(12_000)
    /** Each look is a second or so of one page: cameras, and the worst voice. */
    const watch = async (seconds: number) => {
      const looks: { cameras: number; made: number; rate: number }[] = []
      await listening([small])
      for (const until = Date.now() + seconds * 1000; Date.now() < until;) {
        const [row] = await reaching([small]), sound = await listening([small])
        looks.push({ cameras: row!.seen, made: sound.concealed, rate: sound.rate })
      }
      return { cameras: looks.map(look => look.cameras).join(''), badSound: looks.filter(look => look.made > .03 || look.rate < 45).length, of: looks.length,
        made: looks.map(look => Math.round(look.made * 100)).join(' '), madeUp: Math.round(1000 * looks.reduce((sum, look) => sum + look.made, 0) / looks.length) / 1000 }
    }
    trial.log('whole', { at: trial.at(), ...await watch(10) })
    box.narrow(process.env.E2E_FORWARDED_RATE_IN ?? '900kbit')
    const narrow = await watch(75)
    trial.log('too small', { at: trial.at(), ...narrow, load: loadavg().map(Math.round) })
    await small.evaluate(() => {
      const state = window as unknown as { __pcs: RTCPeerConnection[]; __cameras: string[] }, before = new Map<string, number[]>()
      state.__cameras = []
      setInterval(async () => {
        const row: string[] = []
        for (const pc of state.__pcs) if (pc.connectionState === 'connected') for (const v of (await pc.getStats()).values()) {
          if (v.type !== 'inbound-rtp' || v.kind !== 'video' || !v.packetsReceived) continue
          const now = [v.packetsReceived, v.framesDecoded ?? 0, v.keyFramesDecoded ?? 0, v.pliCount ?? 0], old = before.get(v.id) ?? now
          before.set(v.id, now)
          row.push(`${v.mid}${pc.getTransceivers().find(link => link.mid === v.mid)?.receiver.track.enabled ? '+' : '-'}${now.map((n, i) => n - old[i]!).join('/')}`)
        }
        state.__cameras.push(row.sort((x, y) => parseInt(x) - parseInt(y)).join(' '))
      }, 1000)
    })
    box.narrow()
    const again = await watch(45)
    trial.log('whole again', { at: trial.at(), ...again, load: loadavg().map(Math.round) })
    const cameras = await small.evaluate(() => (window as unknown as { __cameras: string[] }).__cameras)
    // Packets of an open camera come, and for three seconds no picture of it.
    const late = cameras.slice(-4, -1).map(row => row.split(' ').filter(at => /\+\d{2,}\/0\//.test(at)).map(at => at.split('+')[0]!))
    const stuck = late[0]!.filter(mid => late.every(row => row.includes(mid)))
    trial.log('cameras that came and were not shown', { stuck })
    if (again.cameras.at(-1) !== String(others)) trial.log('each second, every camera: on, packets, pictures, key pictures, asked for', { cameras: cameras.slice(-60) })
    expect(narrow.badSound, 'Voices come first').toBeLessThan(narrow.of / 3)
    expect(again.cameras.at(-1)).toBe(String(others))
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

test('a shared screen that does not change, with everybody quiet, is left alone', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only', 'explicit disposable local node check')
  test.setTimeout(300_000)
  const trial = await room(baseURL!, info, 'duration')
  const audiences = (page: Page) => page.evaluate(() => (window as unknown as { __kithmootForwardedCall(): { audiences: number } }).__kithmootForwardedCall().audiences)
  try {
    const owner = await trial.open(), one = await trial.guest('Guest one', owner, owner.url())
    await turnOnMedia(owner)
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    await trial.settled('two people talk', [owner, one])
    await owner.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas'); canvas.width = 1600; canvas.height = 900
        const context = canvas.getContext('2d')!, stream = canvas.captureStream(12), [track] = stream.getVideoTracks(), settings = track!.getSettings.bind(track!)
        track!.getSettings = () => ({ ...settings(), displaySurface: 'browser' }) as MediaTrackSettings
        // A canvas sends a picture only when it is drawn on, even if nothing
        // on it changes. Draw until the page has surely arrived, then stop.
        const draw = () => { context.fillStyle = '#123047'; context.fillRect(0, 0, 1600, 900); context.fillStyle = '#fff'; context.font = '70px sans-serif'; context.fillText('A page that does not move', 65, 150) }
        draw()
        const drawing = setInterval(draw, 250)
        setTimeout(() => clearInterval(drawing), 15_000)
        return stream
      }
    })
    await owner.locator('#toggleScreen').click()
    await expect.poll(async () => Object.values((await one.evaluate(sample)).widths).some(width => width >= 1280), { message: 'the still page arrives', timeout: 30_000 }).toBe(true)
    for (const page of [owner, one]) for (const id of ['#toggleMic', '#toggleCamera']) await page.locator(id).click()
    await owner.waitForTimeout(20_000)
    const before = await Promise.all([owner, one].map(audiences)), first = await one.evaluate(packets)
    await owner.waitForTimeout(30_000)
    const last = await one.evaluate(packets)
    trial.log('thirty quiet seconds', { before, after: await Promise.all([owner, one].map(audiences)), sound: last.audioIn - first.audioIn, picture: last.videoIn - first.videoIn })
    expect(last.videoIn - first.videoIn, 'nothing may arrive, or this proves nothing').toBeLessThan(5)
    expect(await Promise.all([owner, one].map(audiences))).toEqual(before)
    expect(trial.errors).toEqual([])
  } finally { await trial.close() }
})

/** How many others' sound and pictures came between two of the phone's rows. */
function phoneReached(before: PhoneRow | undefined, after: PhoneRow | undefined) {
  const grew = Object.entries(after?.received ?? {}).filter(([key, count]) => count > (before?.received[key] ?? Infinity)).map(([key]) => key.split(' ')[1])
  return { heard: grew.filter(role => role === 'mic').length, seen: grew.filter(role => role === 'camera').length }
}

/** Follow the phone's orders, and wait until it and the pages all hear and see each other. */
function withPhone(trial: Awaited<ReturnType<typeof room>>, native: ReturnType<typeof androidPhone>) {
  async function together(label: string, pages: Page[], timeout = 45_000) {
    const from = Date.now(), steps: { ms: number; pages: string; phone: string }[] = []
    let last: unknown
    try {
      await expect.poll(async () => {
        expect(native.running(), 'The phone stopped').toBe(true)
        const before = native.row(), rows = await reaching(pages), after = native.row(), reached = phoneReached(before, after)
        last = { rows, phone: after }
        // Each time somebody reaches more or fewer of the others.
        const step = { ms: Date.now() - from, pages: rows.map(row => `${row.heard}/${row.seen}`).join(' '), phone: `${reached.heard}/${reached.seen}` }, old = steps.at(-1)
        if (old?.pages !== step.pages || old.phone !== step.phone) steps.push(step)
        return rows.every(row => row.heard === pages.length && row.seen === pages.length) && reached.heard === pages.length && reached.seen === pages.length
      }, { message: label, timeout, intervals: [100] }).toBe(true)
    } finally {
      const keys = await Promise.all(pages.map(page => page.evaluate(() => (window as unknown as { __kithmootForwardedCall?(): { keys?: unknown } }).__kithmootForwardedCall?.()?.keys).catch(() => undefined)))
      trial.log(label, { at: trial.at(), ms: Date.now() - from, keys, steps, last })
    }
  }
  const did = (what: string) => expect.poll(() => {
    const last = native.stages().at(-1)
    if (last !== what && !native.running()) throw Error('The phone stopped')
    return last
  }, { message: `the phone did ${what}`, timeout: 60_000, intervals: [100] }).toBe(what)
  return { together, did }
}

/** Follow the app by what is on its screen, and press its buttons. */
function appScreen(trial: Awaited<ReturnType<typeof room>>, native: ReturnType<typeof androidPhone>, info: TestInfo) {
  let pictures = 0
  /** What the app shows now, kept as a picture too. */
  const look = async (what: string) => {
    await native.order('look')
    native.picture(info.outputPath(`app-${++pictures}.png`))
    trial.log(what, native.labels())
    return native.labels()
  }
  const shows = (what: string, there: (labels: string[]) => boolean, timeout = 60_000) =>
    expect.poll(async () => there(await look(what)), { message: what, timeout, intervals: [2000] }).toBe(true)
  return { look, shows, press: (label: string) => native.order(`press ${label}`) }
}

/** Look at everybody again and again while nobody comes or goes. */
async function held(trial: Awaited<ReturnType<typeof room>>, native: ReturnType<typeof androidPhone>, pages: Page[]) {
  const until = Date.now() + HOLD_S * 1000, others = pages.length
  let looks = 0, silent = 0, unseen = 0, unread = 0
  while (Date.now() < until) {
    const before = native.row(), rows = await reaching(pages)
    await pages[0]!.waitForTimeout(1000)
    const reached = phoneReached(before, native.row()), quiet = reached.heard !== others || rows.some(row => row.heard !== others), still = reached.seen !== others || rows.some(row => row.seen !== others)
    looks++
    if (quiet) silent++
    if (still) unseen++
    const row = native.row(), blank = !row || Object.values(row.meters).includes(null)
    if (blank) { unread++; trial.log('a sound meter reads nothing', { meters: row?.meters, why: row?.why }) }
    if (quiet || still) trial.log('something was missed', { at: trial.at(), pages: rows.map(row => `${row.heard}/${row.seen}`), phone: `${reached.heard}/${reached.seen}`, load: Math.round(loadavg()[0]!) })
  }
  trial.log('held', { seconds: HOLD_S, looks, silent, unseen, unread, load: loadavg().map(Math.round), phone: native.row() })
  return { silent, unseen }
}

test('an Android phone takes part, through people coming and going, until it is removed', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.ANDROID_SERIAL, 'needs the disposable emulator that check-rtp-emulator.py starts')
  test.setTimeout((HOLD_S + 420) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  let phone: ReturnType<typeof androidPhone> | undefined
  try {
    const owner = await trial.open(), link = owner.url()
    const native = phone = androidPhone(link, { port: trial.fixture.frontPort!, certificate: trial.fixture.native.certificate })
    /** The phone hears and sees this many others, and each of these pages hears and sees everybody. */
    const { together, did } = withPhone(trial, native)

    const card = owner.locator('.approvalCard.knock')
    await expect(card).toHaveCount(1, { timeout: 90_000 })
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    await did('in the room')
    await turnOnMedia(owner)
    await native.order('join')
    await together('the owner and the phone', [owner])
    expect(native.row()!.routes.every(route => /TURN relay/.test(route) && /other end also uses a relay/.test(route)) && native.row()!.routes.length === 1, JSON.stringify(native.row()!.routes)).toBe(true)

    const one = await trial.guest('Guest one', owner, link)
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    await together('a browser joins them', [owner, one])
    const until = Date.now() + HOLD_S * 1000
    let looks = 0, missed = 0
    while (Date.now() < until) {
      const before = native.row(), rows = await reaching([owner, one])
      await owner.waitForTimeout(1000)
      const reached = phoneReached(before, native.row())
      looks++
      if (reached.heard !== 2 || reached.seen !== 2 || !rows.every(row => row.heard === 2 && row.seen === 2)) {
        missed++; trial.log('something was missed', { at: trial.at(), reached, rows: rows.map(row => [row.heard, row.seen]), load: loadavg().map(Math.round) })
      }
    }
    trial.log('held', { seconds: HOLD_S, looks, missed, load: loadavg().map(Math.round), phone: native.row() })

    await native.order('mute')
    await expect.poll(async () => (await reaching([owner, one])).map(row => row.heard).join(), { message: 'only the browsers are heard', timeout: 20_000, intervals: [100] }).toBe('1,1')
    await native.order('unmute')
    await together('the phone speaks again', [owner, one])

    await one.getByRole('button', { name: 'Leave call', exact: true }).click()
    await together('the browser leaves', [owner])
    await native.order('leave')
    await expect.poll(() => native.row()!.others, { message: 'the phone has let go', timeout: 10_000 }).toBe(0)
    await native.order('join')
    await together('the phone returns', [owner])

    await openRoomDetails(owner)
    await owner.locator('#hostPanel > summary').click()
    await owner.locator('#hostList .hostRow').filter({ hasNotText: 'Guest one' }).getByRole('button', { name: 'Remove', exact: true }).click()
    const from = Date.now()
    await owner.locator('#actionConfirm').click()
    await did('removed')
    trial.log('the phone is removed', { ms: Date.now() - from })
    expect(await native.result()).toBe('passed')
    expect(missed, 'Everybody must hear and see everybody for as long as nobody comes or goes').toBe(0)
    expect(trial.errors).toEqual([])
  } finally {
    if (phone) { trial.log('phone', { stages: phone.stages(), last: phone.row() }); console.log(phone.log()); if (phone.running()) phone.stop(); console.log(await phone.result()) }
    await trial.close()
  }
})

test('the Android app itself takes part, through its own screens', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.ANDROID_SERIAL, 'needs the disposable emulator that check-rtp-emulator.py starts')
  test.setTimeout((HOLD_S + 480) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  let phone: ReturnType<typeof androidPhone> | undefined
  try {
    const owner = await trial.open(), link = owner.url()
    const native = phone = androidPhone(link, { port: trial.fixture.frontPort!, certificate: trial.fixture.native.certificate }, 'app')
    const { together, did } = withPhone(trial, native), { look, press } = appScreen(trial, native, info)
    await did('open')
    await press('Ask to join')
    const card = owner.locator('.approvalCard.knock')
    await look('the app asks to come in')
    await expect(card).toHaveCount(1, { timeout: 60_000 })
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    await turnOnMedia(owner)
    await expect.poll(async () => (await look('the app opens the room')).some(word => word === 'Answer' || word === 'Join'), { timeout: 60_000, intervals: [2000] }).toBe(true)
    await native.order('plain camera')
    // It rings if the call began a moment ago.
    await press(native.labels().includes('Answer') ? 'Answer' : 'Join')
    await look('the app joins')
    // Joining turns the microphone on.
    await press('Camera')
    await together('the app and the owner talk', [owner])
    await look('two people in the app')
    const heard = async () => (await reaching([owner]))[0]!.heard
    await press('Microphone')
    await expect.poll(heard, { message: 'the app is muted', timeout: 15_000 }).toBe(0)
    await press('Microphone')
    await expect.poll(heard, { message: 'the app is heard again', timeout: 15_000 }).toBe(1)
    // The desktop app, if there is one to use, so that all three kinds are on the call.
    const one = await trial.guest('Guest one', owner, link, DESKTOP)
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    await together('a browser joins', [owner, one])
    await look('three people in the app')
    const { silent, unseen } = await held(trial, native, [owner, one])
    // The emulator hands over sound in bursts, so allow a moment.
    await expect.poll(() => { const { sample, ...meters } = native.row()!.meters; return Object.values(meters).filter(level => level !== null && level >= 0.005).length },
      { message: 'the app shows who is speaking', timeout: 10_000, intervals: [250] }).toBe(2)
    await look('sound meters')
    await press('Leave call')
    await trial.settled('the app leaves', [owner, one], 2)
    // Android asks whether the app may run in the background.
    if ((await look('after leaving')).some(word => /^deny$/i.test(word))) await press('Deny')
    await press('Join'); await press('Camera')
    await together('the app returns', [owner, one])
    const two = await trial.guest('Guest two', owner, link)
    await expect(two.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(two)
    await together('somebody else joins', [owner, one, two])
    // Somebody else's removal gives the room a new key. Whoever stays goes on
    // as they were: here, with the microphone muted and the camera on.
    await press('Microphone')
    await openRoomDetails(owner)
    await owner.locator('#hostPanel > summary').click()
    await owner.locator('#hostList .hostRow').filter({ hasText: 'Guest two' }).getByRole('button', { name: 'Remove', exact: true }).click()
    trial.log('somebody else is removed', await cutOff(two, () => owner.locator('#actionConfirm').click()))
    await two.close()
    await expect.poll(async () => (await reaching([owner, one])).map(row => `${row.heard}/${row.seen}`), { message: 'the app goes on as it was, still muted', timeout: 45_000 }).toEqual(['1/2', '1/2'])
    await look('after somebody else is removed')
    expect(native.capturing().sort()).toEqual(['camera', 'mic muted'])
    await press('Microphone')
    await together('and is heard again', [owner, one])
    await openRoomDetails(owner)
    if (!await owner.locator('#hostList').isVisible()) await owner.locator('#hostPanel > summary').click()
    await owner.locator('#hostList .hostRow').filter({ hasNotText: 'Guest one' }).getByRole('button', { name: 'Remove', exact: true }).click()
    const from = Date.now()
    if (process.env.E2E_FORWARDED_PHONE_BUSY) native.busy(Number(process.env.E2E_FORWARDED_PHONE_BUSY))
    await owner.locator('#actionConfirm').click()
    await trial.settled('the app is removed', [owner, one], 2)
    // The app leaves this row once it has wiped everything it kept. The room's
    // own name is no guide: it is hidden during a call and while the list loads.
    await expect.poll(async () => (await look('after being removed')).map(word => /^A room self-destructed/.test(word) ? 'wiped' : /Disposable forwarded room/.test(word) ? 'listed' : '').filter(Boolean), { message: 'the room is gone from the app', timeout: 60_000, intervals: [1000] })
      .toEqual(['wiped'])
    trial.log('the room is gone from the app', { ms: Date.now() - from })
    expect(native.capturing(), 'Nobody who was removed may still be recorded').toEqual([])
    native.finish()
    expect(await native.result()).toBe('passed')
    expect([silent, unseen], 'Everybody must hear and see everybody for as long as nobody comes or goes').toEqual([0, 0])
    expect(trial.errors).toEqual([])
  } finally {
    if (phone) { trial.log('phone', { stages: phone.stages(), last: phone.row(), labels: phone.labels() }); console.log(phone.log()); if (phone.running()) phone.stop(); console.log(await phone.result()) }
    await trial.close()
  }
})

test('the Android app records a call, with everybody who speaks and nobody who is muted', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.ANDROID_SERIAL, 'needs the disposable emulator that check-rtp-emulator.py starts')
  test.setTimeout((HOLD_S + 480) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  let phone: ReturnType<typeof androidPhone> | undefined
  try {
    const owner = await trial.open(), link = owner.url()
    const native = phone = androidPhone(link, { port: trial.fixture.frontPort!, certificate: trial.fixture.native.certificate }, 'app')
    const { together, did } = withPhone(trial, native), { look, shows, press } = appScreen(trial, native, info)
    await did('open')
    await press('Ask to join')
    const card = owner.locator('.approvalCard.knock')
    await expect(card).toHaveCount(1, { timeout: 60_000 })
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    await turnOnMedia(owner)
    await shows('the app opens the room', labels => labels.some(word => word === 'Answer' || word === 'Join'))
    await native.order('plain camera')
    await press(native.labels().includes('Answer') ? 'Answer' : 'Join')
    await press('Camera')
    const one = await trial.guest('Guest one', owner, link)
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    await together('three people talk', [owner, one])

    await press('More call options')
    await press('Record call…')
    await press('Start recording')
    await shows('it records', labels => labels.includes('Stop recording'))
    // Everybody is told.
    for (const page of [owner, one]) await expect(page.locator('#recordingBanner')).toBeVisible({ timeout: 20_000 })
    const from = Date.now(), stages: { what: string; from: number; to: number }[] = []
    /** Leave a second at each end: the two clocks agree only roughly. */
    const during = async (what: string, change: () => Promise<unknown>) => {
      await change()
      await owner.waitForTimeout(3000)
      const begun = Date.now()
      await owner.waitForTimeout(6000)
      stages.push({ what, from: begun - from, to: Date.now() - from })
    }
    const microphone = async (page: Page, on: boolean) => {
      await page.locator('#toggleMic').click()
      await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', String(on))
    }
    await during('everybody', async () => {})
    await during('only the phone', async () => { await microphone(owner, false); await microphone(one, false) })
    await during('nobody', () => press('Microphone'))
    await during('only the owner', () => microphone(owner, true))
    await during('only the guest', async () => { await microphone(one, true); await microphone(owner, false) })
    await look('it is still recording')
    // The key changes, and with it who may be recorded.
    await openRoomDetails(owner)
    if (!await owner.locator('#hostList').isVisible()) await owner.locator('#hostPanel > summary').click()
    await owner.locator('#hostList .hostRow').filter({ hasText: 'Guest one' }).getByRole('button', { name: 'Remove', exact: true }).click()
    await microphone(owner, true)
    trial.log('the guest is removed', await cutOff(one, () => owner.locator('#actionConfirm').click()))
    await owner.waitForTimeout(6000)
    const after = await look('recording, after the removal')
    if (after.includes('Stop recording')) await press('Stop recording')
    await shows('it offers the recording', labels => labels.includes('Save') && labels.includes('Discard'))
    await native.order('recording')
    const loud = native.recording()
    trial.log('the recording, twice a second', loud)
    const heard = stages.map(({ what, from, to }) => {
      const part = loud.slice(Math.ceil(from / 500), Math.floor(to / 500))
      return { what, loudest: Math.max(...part), mean: Math.round(part.reduce((a, b) => a + b, 0) / part.length) }
    })
    trial.log('who is in it', heard)
    for (const { what, loudest } of heard) if (what === 'nobody') expect(loudest, what).toBeLessThan(40); else expect(loudest, what).toBeGreaterThan(200)
    await press('Discard')
    native.finish()
    expect(await native.result()).toBe('passed')
    expect(trial.errors).toEqual([])
  } finally {
    if (phone) { trial.log('phone', { stages: phone.stages(), last: phone.row(), labels: phone.labels() }); console.log(phone.log()); if (phone.running()) phone.stop(); console.log(await phone.result()) }
    await trial.close()
  }
})

test('the Android app stays on the call behind other apps, and is off it once removed', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.ANDROID_SERIAL, 'needs the disposable emulator that check-rtp-emulator.py starts')
  test.setTimeout((HOLD_S + 480) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  let phone: ReturnType<typeof androidPhone> | undefined
  try {
    const owner = await trial.open(), link = owner.url()
    const native = phone = androidPhone(link, { port: trial.fixture.frontPort!, certificate: trial.fixture.native.certificate }, 'app')
    const { together, did } = withPhone(trial, native), { look, press } = appScreen(trial, native, info)
    const remove = async (row: { hasText?: string; hasNotText?: RegExp }) => {
      await openRoomDetails(owner)
      if (!await owner.locator('#hostList').isVisible()) await owner.locator('#hostPanel > summary').click()
      await owner.locator('#hostList .hostRow').filter(row).getByRole('button', { name: 'Remove', exact: true }).click()
    }
    await did('open')
    await press('Ask to join')
    const card = owner.locator('.approvalCard.knock')
    await expect(card).toHaveCount(1, { timeout: 60_000 })
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    await turnOnMedia(owner)
    await expect.poll(async () => (await look('the app opens the room')).some(word => word === 'Answer' || word === 'Join'), { timeout: 60_000, intervals: [2000] }).toBe(true)
    await native.order('plain camera')
    await press(native.labels().includes('Answer') ? 'Answer' : 'Join')
    await press('Camera')
    const one = await trial.guest('Guest one', owner, link)
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    await together('three people talk', [owner, one])

    await native.order('home')
    await owner.waitForTimeout(3000)
    await look('behind other apps')
    const recorded = native.capturing()
    trial.log('it goes on recording', recorded)
    expect(recorded).toContain('mic')
    /** Whether the phone is heard, and hears, without touching it. */
    const talks = async (label: string, pages: Page[], timeout = 45_000) => {
      const from = Date.now()
      let last: unknown
      try {
        await expect.poll(async () => {
          expect(native.running(), 'The phone stopped').toBe(true)
          const before = native.row(), rows = await reaching(pages), heard = phoneReached(before, native.row()).heard
          last = { rows: rows.map(row => [row.heard, row.seen]), heard }
          return rows.every(row => row.heard === pages.length) && heard === pages.length
        }, { message: label, timeout, intervals: [100] }).toBe(true)
      } finally { trial.log(label, { at: trial.at(), ms: Date.now() - from, last }) }
    }
    let looks = 0, silent = 0
    for (const until = Date.now() + HOLD_S * 1000; Date.now() < until; looks++) {
      const before = native.row(), rows = await reaching([owner, one])
      if (rows.some(row => row.heard !== 2) || phoneReached(before, native.row()).heard !== 2) silent++
    }
    trial.log('held behind other apps', { seconds: HOLD_S, looks, silent })
    expect(silent).toBe(0)

    // The room's key changes while nobody looks at the phone.
    await remove({ hasText: 'Guest one' })
    trial.log('somebody else is removed', await cutOff(one, () => owner.locator('#actionConfirm').click()))
    await talks('the phone goes on by itself', [owner])
    await look('after somebody else is removed')
    expect(native.capturing()).toEqual(recorded)

    await remove({ hasNotText: /Guest one/ })
    const from = Date.now()
    await owner.locator('#actionConfirm').click()
    await trial.settled('the phone is removed', [owner], 1)
    let stoppedMs = 0
    await expect.poll(async () => { await native.order('look'); stoppedMs = Date.now() - from; return native.capturing() }, { message: 'nothing is recorded', timeout: 20_000, intervals: [250] }).toEqual([])
    trial.log('nothing is recorded any more', { ms: stoppedMs })
    await look('after being removed')
    native.finish()
    expect(await native.result()).toBe('passed')
    expect(trial.errors).toEqual([])
  } finally {
    if (phone) { trial.log('phone', { stages: phone.stages(), last: phone.row(), labels: phone.labels() }); console.log(phone.log()); if (phone.running()) phone.stop(); console.log(await phone.result()) }
    await trial.close()
  }
})

test('the Android app shares its screen beside a browser that shares, and everybody reads both', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.ANDROID_SERIAL, 'needs the disposable emulator that check-rtp-emulator.py starts')
  test.setTimeout(480_000)
  const trial = await room(baseURL!, info, 'duration')
  let phone: ReturnType<typeof androidPhone> | undefined
  try {
    const owner = await trial.open(), link = owner.url()
    const native = phone = androidPhone(link, { port: trial.fixture.frontPort!, certificate: trial.fixture.native.certificate }, 'app')
    const { together, did } = withPhone(trial, native), { look, press } = appScreen(trial, native, info)
    /** Both shares, by what arrives at each browser over three seconds. */
    const shared = async (label: string, page: Page, wanted: { browsers: number; phones: number }) => {
      let row: Awaited<ReturnType<typeof arriving>> | undefined
      try { await expect.poll(async () => { row = await arriving(page); return { browsers: row.shares, phones: row.tall } }, { message: label, timeout: 60_000, intervals: [100] }).toEqual(wanted) }
      finally { trial.log(label, { at: trial.at(), row }) }
    }
    await did('open')
    await press('Ask to join')
    const card = owner.locator('.approvalCard.knock')
    await expect(card).toHaveCount(1, { timeout: 60_000 })
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    await turnOnMedia(owner)
    await expect.poll(async () => (await look('the app opens the room')).some(word => word === 'Answer' || word === 'Join'), { timeout: 60_000, intervals: [2000] }).toBe(true)
    await native.order('plain camera')
    await press(native.labels().includes('Answer') ? 'Answer' : 'Join')
    await press('Camera')
    const one = await trial.guest('Guest one', owner, link)
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    await together('three people talk', [owner, one])

    await press('More call options'); await press('Share screen'); await press('Choose screen or app')
    // Android's own question, which no app can answer for the person.
    for (let i = 0; i < 6 && !native.capturing().some(role => role.startsWith('screen')); i++) {
      const asked = await look('Android asks about the screen')
      // It offers a single app first. Its list, once open, holds both.
      const answer = asked.includes('A single app') ? asked.includes('Entire screen') ? 'Entire screen' : 'A single app' : asked.find(word => /^start( now)?$/i.test(word))
      if (answer) await press(answer)
      await owner.waitForTimeout(1000)
    }
    await look('the phone shares')
    expect(native.capturing()).toContain('screen')
    await shared('one person reads the phone', one, { browsers: 0, phones: 1 })
    await owner.locator('#toggleScreen').click()
    await shared('and both shares at once', one, { browsers: 1, phones: 1 })
    await shared('a presenter reads the phone', owner, { browsers: 0, phones: 1 })
    const before = native.row()!
    await owner.waitForTimeout(3000)
    const frames = (row: typeof before) => Object.entries(row.received).filter(([key]) => key.endsWith(' screen')).map(([, count]) => count)
    trial.log('the phone reads the browser', { before: before.received, after: native.row()!.received })
    expect(frames(native.row()!)[0] ?? 0).toBeGreaterThan(frames(before)[0] ?? 0)
    await look('a share on the phone')
    // The guest hears the sound of the owner's share as well.
    expect((await reaching([owner, one])).map(row => row.heard), 'Sharing may not cost anybody their speech').toEqual([2, 3])

    await press('Stop sharing')
    await shared('the phone stops, the browser goes on', one, { browsers: 1, phones: 0 })
    await look('after sharing')
    expect(native.capturing().filter(role => role.startsWith('screen'))).toEqual([])
    native.finish()
    expect(await native.result()).toBe('passed')
    expect(trial.errors).toEqual([])
  } finally {
    if (phone) { trial.log('phone', { stages: phone.stages(), last: phone.row(), labels: phone.labels() }); console.log(phone.log()); if (phone.running()) phone.stop(); console.log(await phone.result()) }
    await trial.close()
  }
})

test('an Android phone keeps the call when no other device of the owner is there, and gives it up for good after it slept', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.ANDROID_SERIAL, 'needs the disposable emulator that check-rtp-emulator.py starts')
  test.setTimeout((HOLD_S + 480) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  let phone: ReturnType<typeof androidPhone> | undefined
  try {
    const owner = await trial.open(), link = owner.url(), ownerContext = owner.context()
    const authority = await owner.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('kithmoot.node-room.')).map(key => JSON.parse(localStorage.getItem(key)!).authoritySk as string)[0]!)
    expect(/^[0-9a-f]{64}$/.test(authority), 'The owner holds the room key').toBe(true)
    const native = phone = androidPhone(link, { port: trial.fixture.frontPort!, certificate: trial.fixture.native.certificate, authority })
    const { together, did } = withPhone(trial, native)
    const card = owner.locator('.approvalCard.knock')
    await expect(card).toHaveCount(1, { timeout: 90_000 })
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    await did('in the room')
    trial.log('what a round for 32 costs the phone', native.cost())
    const one = await trial.guest('Guest one', owner, link), two = await trial.guest('Guest two', owner, link)
    // From here on the phone is the only device with the room's key.
    await owner.close()
    await turnOnMedia(one)
    await native.order('join')
    await together('the phone opens the call', [one])
    expect(native.row()!.keeper).toMatchObject({ phase: 'OPEN', people: 2, trouble: '' })
    await expect(two.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(two)
    await together('and lets somebody in', [one, two])
    const { silent, unseen } = await held(trial, native, [one, two])
    await two.getByRole('button', { name: 'Leave call', exact: true }).click()
    await together('somebody leaves', [one])

    const back = await ownerContext.newPage(); trial.watch(back, 'Owner back')
    await trial.enter(back, link)
    await expect(back.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    await turnOnMedia(back)
    await together('the owner comes back', [one, back])
    const keeps = () => back.evaluate(() => (window as unknown as { __kithmootForwardedCall?(): { keeping: boolean } }).__kithmootForwardedCall?.().keeping)
    expect([native.row()!.keeper?.phase, await keeps()]).toEqual(['OPEN', false])

    const from = Date.now()
    native.freeze(true)
    await expect.poll(keeps, { message: 'the owner\'s browser takes over', timeout: 45_000 }).toBe(true)
    await trial.settled('the others go on without the phone', [one, back], 2, 60_000)
    await one.waitForTimeout(Math.max(0, 45_000 - (Date.now() - from)))
    native.freeze(false)
    await together('the phone wakes', [one, back], 90_000)
    const digests = new Set<string>()
    for (let i = 0; i < 20; i++) { digests.add(JSON.stringify([native.row()!.keeper?.phase ?? 'none', await keeps()])); await one.waitForTimeout(1000) }
    expect([...digests], 'The phone must not take the call back').toEqual([JSON.stringify(['none', true])])

    // The browser goes, so the phone keeps the call again.
    await back.close()
    await together('the phone takes over', [one], 60_000)
    expect(native.row()!.keeper?.phase).toBe('OPEN')
    await turnOnMedia(two)
    await together('somebody returns to the phone', [one, two])
    // The owner removes them on a computer that is not on the call, while the phone keeps it.
    const host = await ownerContext.newPage(); trial.watch(host, 'Owner, off the call')
    await trial.enter(host, link)
    await expect(host.locator('#chatInput')).toBeVisible({ timeout: 30_000 })
    await openRoomDetails(host)
    await host.locator('#hostPanel > summary').click()
    await host.locator('#hostList .hostRow').filter({ hasText: 'Guest two' }).getByRole('button', { name: 'Remove', exact: true }).click()
    trial.log('somebody is removed', await cutOff(two, () => host.locator('#actionConfirm').click()))
    await together('the others go on after a removal', [one])
    expect((await two.evaluate(sample)).open).toBe(0)
    expect(native.row()!.keeper).toMatchObject({ phase: 'OPEN', people: 2, trouble: '' })
    native.finish()
    expect(await native.result()).toBe('passed')
    expect([silent, unseen], 'Everybody must hear and see everybody for as long as nobody comes or goes').toEqual([0, 0])
    expect(trial.errors).toEqual([])
  } finally {
    if (phone) { trial.log('phone', { stages: phone.stages(), last: phone.row() }); console.log(phone.log()); if (phone.running()) phone.stop(); console.log(await phone.result()) }
    await trial.close()
  }
})

test('the Android app makes the room, keeps its call and removes somebody, with no other device of the owner', async ({ baseURL }, info) => {
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.ANDROID_SERIAL, 'needs the disposable emulator that check-rtp-emulator.py starts')
  test.setTimeout((HOLD_S + 480) * 1000)
  const trial = await room(baseURL!, info, 'duration')
  let phone: ReturnType<typeof androidPhone> | undefined
  try {
    const native = phone = androidPhone('https://kithmoot.app/j/' + trial.fixture.pairing(), { port: trial.fixture.frontPort!, certificate: trial.fixture.native.certificate,
      owner: Buffer.from(generateSecretKey()).toString('hex') }, 'app')
    const { together, did } = withPhone(trial, native), { look, shows, press } = appScreen(trial, native, info)
    await did('open')
    await press('Pair node')
    await shows('the app is paired with the node', labels => !labels.some(word => /^(Pair node|Pairing…)$/.test(word)))
    if (!native.labels().includes('Start a room')) {
      await press('New room')
      if (!(await look('a new room')).includes('Start a room')) await press('New room')
    }
    await press('After 1 day'); await press('Start a room'); await press('Use my node')
    await shows('the app makes the room', labels => labels.includes('Start call'))
    await native.order('invitation')
    const link = new URL(new URL(native.invitation()).hash, baseURL).href, letIn = () => press('Admit')
    const one = await trial.guest('Guest one', letIn, link)
    await look('somebody is let in')
    expect(await saved(one)).toEqual([{ forwards: true, keeps: false }])
    await native.order('plain camera')
    await press('Start call'); await press('Camera')
    await expect(one.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(one)
    await together('the owner and somebody talk', [one])
    const two = await trial.guest('Guest two', letIn, link)
    await expect(two.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
    await turnOnMedia(two)
    await together('and lets somebody else in', [one, two])
    await look('three people in the owner\'s app')
    const { silent, unseen } = await held(trial, native, [one, two])
    // The owner stops talking, with the app still open.
    await press('Leave call')
    await trial.settled('the owner leaves the call', [one, two], 2)
    if ((await look('after leaving')).some(word => /^deny$/i.test(word))) await press('Deny')
    await press('Join'); await press('Camera')
    await together('the owner returns', [one, two])
    await press('More for this room'); await press('Room info')
    await look('the room\'s own page')
    await press('Remove beside Guest two')
    await look('the owner removes somebody')
    trial.log('somebody is removed', await cutOff(two, () => press('Remove')))
    await together('the others go on, with nothing touched on the phone', [one])
    await look('after a removal')
    expect(native.capturing().sort()).toEqual(['camera', 'mic'])
    native.finish()
    expect(await native.result()).toBe('passed')
    expect([silent, unseen], 'Everybody must hear and see everybody for as long as nobody comes or goes').toEqual([0, 0])
    expect(trial.errors).toEqual([])
  } finally {
    if (phone) { trial.log('phone', { stages: phone.stages(), last: phone.row(), labels: phone.labels() }); console.log(phone.log()); if (phone.running()) phone.stop(); console.log(await phone.result()) }
    await trial.close()
  }
})
