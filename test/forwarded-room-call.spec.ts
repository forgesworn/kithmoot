import { test, expect, chromium, _electron as electron, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateSecretKey, getPublicKey, finalizeEvent, type EventTemplate } from 'nostr-tools/pure'
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44'
// @ts-expect-error - plain ESM.
import { HOME, ORIGIN } from '../desktop/policy.mjs'
// @ts-expect-error - plain ESM.
import { stopIsolatedApp } from '../desktop/test/isolated-app.mjs'
import { INSTRUMENT, chooseCallLayout, newDeviceContext, openCallSettings, closeSettings, openNewRoomForm, openRoomDetails, turnOnMedia, SYNTHETIC_MIC, SYNTHETIC_SCREEN_WITH_AUDIO } from './browser.js'
import { signInAccount } from './nostr-account.js'
import { nodeBrowserFixture } from './node-browser-fixture.js'

// Opt-in, disposable local node only. The built app, unaltered, in a room whose
// node forwards its calls: pages reach the node through its own TLS front, so
// every request is a real cross-origin one. One host, generated sound and
// pictures and a loopback relay say nothing about quality or capacity.
// Build with VITE_FORWARDED_CALLS=true.
const HOLD_S = Number(process.env.E2E_FORWARDED_CALLS_SECONDS ?? 60)
const PEOPLE = Number(process.env.E2E_FORWARDED_CALLS_PEOPLE ?? 0)

const LAUNCH = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-audio-output',
  '--autoplay-policy=no-user-gesture-required', '--allow-loopback-in-peer-connection']

interface Heard {
  open: number
  connected: number
  routes: string[]
  audio: Record<string, number>
  frames: Record<string, number>
  widths: Record<string, number>
  pictures: Record<string, number>
  meshWrites: number
  notice: string
}
async function sample(): Promise<Heard> {
  const state = window as unknown as { __pcs: RTCPeerConnection[] }
  const live = state.__pcs.filter(pc => pc.signalingState !== 'closed')
  const row: Heard = { open: live.length, connected: 0, routes: [], audio: {}, frames: {}, widths: {}, pictures: {}, meshWrites: 0, notice: document.getElementById('fleetwingCall')?.textContent ?? '' }
  for (const pc of live) {
    if (pc.connectionState !== 'connected') continue
    row.connected++
    const report = await pc.getStats().catch(() => undefined)
    report?.forEach(value => {
      if (value.type === 'inbound-rtp' && value.kind === 'audio') row.audio[value.trackIdentifier] = value.totalAudioEnergy ?? 0
      if (value.type === 'inbound-rtp' && value.kind === 'video') {
        row.frames[value.trackIdentifier] = value.framesDecoded ?? 0
        row.widths[value.trackIdentifier] = value.frameWidth ?? 0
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
  const moving = Object.entries(after.frames).filter(([id, frames]) => frames > (before.frames[id] ?? Infinity)).map(([id]) => after.widths[id]!)
  return { sounds: Object.entries(after.audio).filter(([id, energy]) => energy > (before.audio[id] ?? Infinity)).length,
    shares: moving.filter(width => width >= 1280).length, cameras: moving.filter(width => width < 1280).length, widths: moving, open: after.open, notice: after.notice }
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
  const fixture = await nodeBrowserFixture(app, { pairedFront: true, callForwarding: true, additionalOrigins: [ORIGIN], forwarderFault: new URL('./forwarder-consent-lost.mjs', import.meta.url).href, relayPortFirst: 51400, relayPortCount: 128,
    turnPorts: { udpTcp: 34820, tls: 53529 }, aggregateBytesPerSecond: 16_000_000 })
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
  /** The desktop app, unpackaged so that it accepts a disposable profile. */
  const desktops: (() => Promise<void>)[] = [], natives: BrowserContext[] = []
  async function desktop(who: string) {
    const profile = mkdtempSync(join(tmpdir(), 'kithmoot-forwarded-'))
    const native = await electron.launch({ executablePath: process.env.E2E_FORWARDED_DESKTOP!,
      args: ['--ignore-certificate-errors', ...LAUNCH, `--host-resolver-rules=MAP node.example:443 127.0.0.1:${fixture.frontPort}`, `--user-data-dir=${profile}`,
        fileURLToPath(new URL('../desktop/', import.meta.url))],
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
  async function guest(who: string, keeper: Page, link: string, native = false) {
    const page = native ? await desktop(who) : await device(who, false)
    if (native) {
      // The same invitation, at the app's own address.
      await page.evaluate(hash => { location.hash = hash }, new URL(link).hash)
      await page.reload()
    }
    await enter(page, native ? page.url() : link)
    const card = keeper.locator('.approvalCard.knock')
    await expect(card).toHaveCount(1, { timeout: 30_000 })
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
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
        const forwarder = execFileSync('ps', ['-Ao', 'pcpu=,etime=,command='], { encoding: 'utf8', maxBuffer: 1 << 24 }).split('\n').filter(line => line.includes('rtp-forwarder/child')).map(line => line.trim().split(/\s+/).slice(0, 2).join(' '))
        evidence.push({ label: 'trace', value: { at: at(), rows, relay, forwarder } })
        console.log('trace', at(), JSON.stringify(rows.map(r => r && [r.audioIn, r.videoIn, r.lost, r.out, r.rtt, r.states.trim()])), JSON.stringify(relay), forwarder.join('; '))
        await new Promise(r => setTimeout(r, everyMs))
      }
    })()
    return async () => { going = false; await done }
  }
  /** The forwarder's right to send runs out on every connection at once. */
  function loseConsent() {
    const child = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 1 << 24 }).split('\n').map(line => line.trim().split(/\s+/))
      .filter(([, parent, ...command]) => parent === String(process.pid) && command.join(' ').includes('rtp-forwarder/child')).map(([pid]) => Number(pid))
    expect(child).toHaveLength(1)
    process.kill(child[0]!, 'SIGUSR2')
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
  return { fixture, relayUse, trace, loseConsent, device, watch, contexts, errors, refused, log, close, open, enter, guest, settled, at }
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

    const until = Date.now() + HOLD_S * 1000
    let interrupted = 0, looks = 0
    while (Date.now() < until) {
      const now = await reaching([owner, one, two])
      looks++
      if (!now.every(row => row.heard === 2 && row.seen === 2)) { interrupted++; log('not everybody reached everybody', { at: trial.at(), now }) }
      await owner.waitForTimeout(1500)
    }
    log('held', { seconds: HOLD_S, looks, interrupted })
    expect(interrupted, 'Everybody must reach everybody for as long as nobody comes or goes').toBe(0)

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
    const from = Date.now()
    await back.locator('#actionConfirm').click()
    await expect.poll(async () => (await two.evaluate(sample)).connected, { timeout: 15_000, intervals: [50] }).toBe(0)
    log('somebody is removed', { cutOffMs: Date.now() - from })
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
  test.skip(process.env.E2E_FORWARDED_CALLS !== 'local-only' || !process.env.E2E_FORWARDED_DESKTOP, 'needs an Electron executable and a desktop build')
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
    for (const row of rows) { expect(row.open).toBe(1); expect(row.routes).toEqual(['relay,relay,relay']) }
    const until = Date.now() + HOLD_S * 1000
    let interrupted = 0
    while (Date.now() < until) {
      const now = await reaching([owner, one, mac])
      if (!now.every(row => row.heard === 2 && row.seen === 2)) { interrupted++; trial.log('not everybody reached everybody', { at: trial.at(), now }) }
      await owner.waitForTimeout(1500)
    }
    trial.log('held', { seconds: HOLD_S, interrupted })
    expect(interrupted).toBe(0)
    await trial.relayUse('relay use')
    await one.getByRole('button', { name: 'Leave call', exact: true }).click()
    await trial.settled('a browser leaves', [owner, mac])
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
    for (let i = 1; i < PEOPLE; i++) guests.push(await trial.guest(`Guest ${i}`, owner, link, i === 1 && !!process.env.E2E_FORWARDED_DESKTOP))
    trial.log('everybody is in the room', { at: trial.at(), people: PEOPLE })
    stop = trial.trace([owner, ...guests])
    await turnOnMedia(owner)
    await Promise.all(guests.map(async page => {
      await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 30_000 })
      await turnOnMedia(page)
    }))
    const everybody = [owner, ...guests]
    for (const row of await trial.settled('everybody talks', everybody, PEOPLE, 90_000)) { expect(row.open).toBe(1); expect(row.routes).toEqual(['relay,relay,relay']) }
    const until = Date.now() + HOLD_S * 1000
    let interrupted = 0, looks = 0
    while (Date.now() < until) {
      const now = await reaching(everybody)
      looks++
      if (!now.every(row => row.heard === PEOPLE - 1 && row.seen === PEOPLE - 1)) { interrupted++; trial.log('not everybody reached everybody', { at: trial.at(), now: now.map(row => [row.heard, row.seen]) }) }
      await owner.waitForTimeout(1500)
    }
    trial.log('held', { seconds: HOLD_S, looks, interrupted })
    await trial.relayUse('relay use')
    const last = guests.at(-1)!
    await last.getByRole('button', { name: 'Leave call', exact: true }).click()
    await trial.settled('one leaves', everybody.filter(page => page !== last), PEOPLE - 1)
    await turnOnMedia(last)
    await trial.settled('and returns', everybody, PEOPLE)
    expect(interrupted).toBe(0)
    expect(trial.errors).toEqual([])
  } finally { await stop?.(); await trial.close() }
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
