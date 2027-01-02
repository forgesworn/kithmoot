import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chooseCallMore, createRoom, newDeviceContext, open, openCall, openCallMeeting, signedMediaDetails, turnOnMedia, turnOnMicrophone, SYNTHETIC_MIC, join } from './browser.js'
import { presentationFaults, readPresentations, type PresentationFrame } from './performance-presentations.js'
import { performanceSample, mediaFailureSnapshot } from './performance-sample.js'
import { pairReport, matrix } from './performance-pairs.js'
import { callGateVerdict } from './performance-gate.js'
import {
  duplicateDelayMs, installListeningMedia, listeningSourceState, listeningWorklet, markerBands,
  markerDurationMs, markerOffsetMs, markerPeriodMs, readListening, scheduleListeningDuplicate,
  RecorderFault, scheduleListeningGap, startListening,
} from './performance-listening.js'
import { TEST_RELAY_HTTP, TEST_RELAY_WS, testRelays } from './relays.js'
import { RoomAgent } from '../src/agent.js'
import { KINDS } from '../src/kinds.js'
import { CALL_STUN_KEY } from '../app/src/call-stun.js'

const workloads = (process.env.PERF_WORKLOADS ?? process.env.PERF_WORKLOAD ?? 'video').split(',').map(value => value.trim())
if (new Set(workloads).size !== workloads.length || workloads.some(value => !['idle', 'chat', 'audio', 'video', 'share'].includes(value))) {
  throw new Error('PERF_WORKLOADS must list distinct idle, chat, audio, video or share workloads')
}
const shares = Number(process.env.PERF_SHARES ?? 1)
const docked = process.env.PERF_DOCKED === '1'
const quietJoin = process.env.PERF_QUIET_JOIN === '1'
const studio = process.env.PERF_STUDIO === '1'
const popout = process.env.PERF_POPOUT === '1'
const hidden = process.env.PERF_HIDDEN === '1'
const lateJoin = process.env.PERF_LATE_JOIN === '1'
const requestedSeedMessages = Number(process.env.PERF_SEED_MESSAGES ?? 0)
const presentationPauseMs = Number(process.env.PERF_PRESENTATION_PAUSE_MS ?? 0)
const presentationCodec = process.env.PERF_PRESENTATION_CODEC?.toLowerCase() || undefined
const traceInvitations = process.env.PERF_TRACE_INVITATIONS === '1'
const fleetwing = process.env.PERF_FLEETWING === '1'
const listening = process.env.PERF_LISTENING === '1'
// Call-load diagnostics. All of these need the device to run in its own browser
// process, which is launched for it below. Device numbers are 1-based.
const pairs = process.env.PERF_PAIRS === '1'
const deviceList = (name: string) => (process.env[name] ?? '').split(',').map(v => v.trim()).filter(Boolean).map(Number)
// The pre-deploy call gate (deploy/call-gate.mjs, test/performance-gate.ts). It judges
// every ordered pair instead of only reporting them, and keeps every client on loopback.
// PERF_IMPAIRED_DEVICES names the devices the run constrains through the relay's shaper;
// starved devices count as impaired too.
const gate = process.env.PERF_GATE === '1'
const impairedDevices = deviceList('PERF_IMPAIRED_DEVICES')
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']
/** Asked for once per client: the gate's proof that its refusal works. */
const GATE_PROBE_HOST = 'call-gate-probe.invalid'
/** ICE server URLs whose host is not loopback, counted inside the page. */
function offLoopbackIceServers(hosts: string[]) {
  const pcs = (window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? []
  return pcs.flatMap(pc => (pc.getConfiguration().iceServers ?? []).flatMap(server => [server.urls].flat()))
    .filter(url => !hosts.includes(/^(?:stuns?|turns?):(\[[^\]]+\]|[^:?]+)/i.exec(url)?.[1]?.toLowerCase() ?? '')).length
}
const starveDevices = deviceList('PERF_STARVE_DEVICES')
const starveMode = process.env.PERF_STARVE_MODE ?? 'taskpolicy' // taskpolicy | cdp | both
const starveRate = Number(process.env.PERF_STARVE_RATE ?? 6)
// A loopback relay (test/perf-turn-relay.mjs). Listed devices, or all with PERF_RELAY_DEVICES=all, join relay-only
// through it as user d<device>, so the relay can shape each device's uplink. Chromium's own
// WebRTC-FakeNetworkSendConfig field trial had no effect in the builds tried, so there is no in-browser cap.
const relayUrl = process.env.PERF_TURN_URL // for example turn:127.0.0.1:34781?transport=udp
const relayDevices = process.env.PERF_RELAY_DEVICES === 'all' ? 'all' as const : deviceList('PERF_RELAY_DEVICES')
// PERF_SPEECH_PRIORITY=1 stores the "Prioritise speech" setting on every device. PERF_SHAPE_GATE names a file the
// relay watches (--gate): it holds 1 from the start of the measured window, so a cap begins after media is up.
// PERF_SPEECH_PRIORITY=off stores 'off' (the app default is now on).
const speechPriorityValue = process.env.PERF_SPEECH_PRIORITY === '1' ? 'on' : process.env.PERF_SPEECH_PRIORITY === 'off' ? 'off' : undefined
const speechPriorityOn = speechPriorityValue === 'on'
const shapeGate = process.env.PERF_SHAPE_GATE
// PERF_SETTLE_DEVICES names the devices whose uplink the relay cuts, and PERF_SETTLE_SECONDS how long the call has to
// adapt. The run is that much longer; markers those devices lose meanwhile are counted apart from the rest.
const settleDevices = deviceList('PERF_SETTLE_DEVICES')
const settleSeconds = Number(process.env.PERF_SETTLE_SECONDS ?? 0)
if (!Number.isFinite(settleSeconds) || settleSeconds < 0 || settleSeconds > 30 || (settleSeconds > 0) !== (settleDevices.length > 0) ||
  settleDevices.some(n => !Number.isInteger(n) || n < 1) || (settleSeconds > 0 && !shapeGate)) {
  throw new Error('PERF_SETTLE_SECONDS (up to 30) and PERF_SETTLE_DEVICES go together and need PERF_SHAPE_GATE')
}
const relayCredential = process.env.PERF_TURN_CREDENTIAL ?? 'perf'
if (relayUrl && !relayDevices.length) throw new Error('PERF_TURN_URL needs PERF_RELAY_DEVICES=all or a list')
const isRelayed = (device: number) => !!relayUrl && (relayDevices === 'all' || relayDevices.includes(device))
if (starveDevices.some(n => !Number.isInteger(n) || n < 1) || !['taskpolicy', 'cdp', 'both'].includes(starveMode)) {
  throw new Error('PERF_STARVE_DEVICES are 1-based device numbers; PERF_STARVE_MODE is taskpolicy, cdp or both')
}
const requestedRelays = testRelays()
const fixtureOnly = requestedRelays?.length === 1 && requestedRelays[0] === TEST_RELAY_WS
if (![1, 2].includes(shares)) throw new Error('PERF_SHARES must be 1 or 2')
if (shares === 2 && (!fixtureOnly || workloads.some(value => value !== 'share') || docked || hidden || studio || popout || presentationPauseMs)) {
  throw new Error('Two shares need the offline share workload with foreground call tiles and no deliberate pause')
}
if (gate && (!pairs || !listening || impairedDevices.some(device => !Number.isInteger(device) || device < 1))) {
  throw new Error('PERF_GATE needs PERF_PAIRS=1 and PERF_LISTENING=1; PERF_IMPAIRED_DEVICES are 1-based device numbers')
}
if (listening) {
  if (!fixtureOnly || hidden || workloads.some(value => !['audio', 'video', 'share'].includes(value))) {
    throw new Error('PERF_LISTENING needs a visible call workload and the offline test relay')
  }
  test.use({
    // Full Chromium headless supports native self-tab capture. Keep the fixture's
    // disabled hardware output while allowing Chromium to render the tab mix.
    channel: 'chromium',
    launchOptions: async ({ launchOptions }, use) => {
      // The fake media device supplies its own audio even to native tab
      // capture. This workload supplies its camera and microphone in-page.
      const args = (launchOptions.args ?? []).filter(arg =>
        !/^--(?:use-fake-device-for-media-stream|use-fake-ui-for-media-stream|disable-audio-output|enable-automation)(?:=|$)/.test(arg))
      await use({
        ...launchOptions,
        args: [...args, '--disable-audio-output', '--auto-accept-this-tab-capture', '--enable-automation'],
        ignoreDefaultArgs: launchOptions.ignoreDefaultArgs === true
          ? true : [...(launchOptions.ignoreDefaultArgs || []), '--mute-audio'],
      })
    },
  })
}
if (docked && workloads.some(value => ['idle', 'chat'].includes(value))) throw new Error('A docked workload needs a call')
if (studio && (!listening || workloads.some(value => value !== 'share'))) {
  throw new Error('PERF_STUDIO needs PERF_LISTENING=1 and the share workload')
}
if (popout && workloads.some(value => value !== 'share')) throw new Error('A popout workload needs screen sharing')
if (lateJoin && workloads.some(value => !['video', 'share'].includes(value))) throw new Error('A late-join workload needs cameras')
if (hidden && workloads.some(value => !['video', 'share'].includes(value))) throw new Error('A hidden workload needs cameras')
if (!Number.isSafeInteger(requestedSeedMessages) || requestedSeedMessages < 0 || requestedSeedMessages > 500) throw new Error('PERF_SEED_MESSAGES must be 0–500')
if (presentationPauseMs !== 0 &&
  (!Number.isInteger(presentationPauseMs) || presentationPauseMs < 250 || presentationPauseMs > 3_000 ||
    workloads.some(value => value !== 'share'))) {
  throw new Error('PERF_PRESENTATION_PAUSE_MS needs a share workload and a duration of 250–3000')
}
if (presentationCodec && (!['vp8', 'h264'].includes(presentationCodec) || workloads.some(workload => workload !== 'share'))) {
  throw new Error('PERF_PRESENTATION_CODEC needs a share workload and either vp8 or h264')
}

/** Select an already-negotiated codec on each synthetic share sender. */
async function selectPresentationCodec(page: Page, codec: string): Promise<number> {
  return page.evaluate(async mimeType => {
    const source = window.__syntheticPresentation
    if (!source) throw new Error('Synthetic presentation source is missing')
    const peers = (window as Window & { __pcs?: RTCPeerConnection[] }).__pcs ?? []
    const senders = peers.filter(pc => pc.connectionState === 'connected')
      .flatMap(pc => pc.getSenders().filter(sender => sender.track?.id === source.trackId))
    if (!senders.length) throw new Error('No connected synthetic presentation senders')
    await Promise.all(senders.map(async sender => {
      const parameters = sender.getParameters()
      const codec = parameters.codecs.find(candidate => candidate.mimeType.toLowerCase() === mimeType)
      const encoding: (RTCRtpEncodingParameters & { codec?: RTCRtpCodecParameters }) | undefined = parameters.encodings[0]
      if (!codec || !encoding) throw new Error(`Presentation sender did not negotiate ${mimeType}`)
      encoding.codec = codec
      await sender.setParameters(parameters)
    }))
    return senders.length
  }, `video/${codec}`)
}

type InvitationRead = {
  source: 'loopback' | 'other' | 'unknown'
  envelopes: number
  retirements: number
  firstEnvelopeMs: number | null
  eoseMs: number | null
  closeMs: number | null
}

/** Correlate an invitation request with its wire response. Subscription IDs
 * are used only as map keys and the receipt holds counters and durations. */
function invitationReadMonitor() {
  const reads: InvitationRead[] = []
  const pending = new Map<string, { sentAt: number; read: InvitationRead }>()
  const sources = new Map<string, InvitationRead['source']>()
  function socketOpened(id: string, url: string): void {
    const { hostname } = new URL(url)
    sources.set(id, ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ? 'loopback' : 'other')
  }
  function decode(payload: string): unknown[] {
    try { return JSON.parse(payload) as unknown[] }
    catch { return [] }
  }
  function frame(socket: string, timestamp: number, payload: string, outgoing: boolean): void {
    // Skip bulk event traffic unless a lookup is outstanding on this target.
    if (outgoing ? !/^\["(?:REQ|CLOSE)"/.test(payload) : pending.size === 0) return
    const match = /^\["(REQ|CLOSE|EVENT|EOSE|CLOSED)","([a-z0-9]{1,64})"/.exec(payload)
    if (!match) return
    const [, type, subscription] = match
    const key = `${socket}:${subscription}`
    if (outgoing && type === 'REQ') {
      if (reads.length >= 32) return
      const filters = decode(payload).slice(2) as Array<{ kinds?: number[] } | null>
      if (!filters.some(filter => Array.isArray(filter?.kinds) &&
        filter.kinds.includes(KINDS.GROUP_INVITATION) && filter.kinds.includes(KINDS.INVITATION_RETIREMENT))) return
      const read: InvitationRead = {
        source: sources.get(socket) ?? 'unknown',
        envelopes: 0, retirements: 0, firstEnvelopeMs: null, eoseMs: null, closeMs: null,
      }
      reads.push(read)
      pending.set(key, { sentAt: timestamp, read })
      return
    }
    const lookup = pending.get(key)
    if (!lookup) return
    const elapsed = Math.round((timestamp - lookup.sentAt) * 1000)
    if (!outgoing && type === 'EVENT') {
      const event = decode(payload)[2] as { kind?: number } | null | undefined
      if (event?.kind === KINDS.GROUP_INVITATION) {
        lookup.read.envelopes++
        lookup.read.firstEnvelopeMs ??= elapsed
      }
      if (event?.kind === KINDS.INVITATION_RETIREMENT) lookup.read.retirements++
    } else if (!outgoing && type === 'EOSE') {
      lookup.read.eoseMs ??= elapsed
    } else if ((outgoing && type === 'CLOSE') || (!outgoing && type === 'CLOSED')) {
      lookup.read.closeMs = elapsed
      pending.delete(key)
    }
  }
  return { frame, reads, socketOpened, socketClosed: (id: string) => sources.delete(id) }
}

async function countFixtureInvitations(): Promise<number | null> {
  try {
    const url = new URL('/__stored', TEST_RELAY_HTTP)
    url.searchParams.set('kind', String(KINDS.GROUP_INVITATION))
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) })
    if (!response.ok) return null
    const { count } = await response.json() as { count?: unknown }
    return typeof count === 'number' && Number.isSafeInteger(count) ? count : null
  } catch {
    return null
  }
}

/** Count transport work without retaining request URLs, frame bodies or identities. */
async function monitorPage(context: BrowserContext, page: Page, hide = false) {
  await page.addInitScript(() => {
    const counts = { records: 0, added: 0, removed: 0 }
    ;(window as unknown as { __perfChatMutations: typeof counts }).__perfChatMutations = counts
    ;(window as unknown as { __chatRenderPlans: { append: number; full: number; reasons: Record<string, number> } }).__chatRenderPlans = { append: 0, full: 0, reasons: {} }
    const install = () => {
      const log = document.getElementById('chatLog')
      if (!log) return
      new MutationObserver(records => {
        for (const record of records) {
          counts.records++
          counts.added += record.addedNodes.length
          counts.removed += record.removedNodes.length
        }
      }).observe(log, { childList: true, subtree: true })
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true })
    else install()
  })
  if (hide) await page.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' })
    Object.defineProperty(document, 'hidden', { get: () => true })
    window.requestAnimationFrame = () => 1
    window.cancelAnimationFrame = () => {}
    HTMLVideoElement.prototype.requestVideoFrameCallback = function () { return 1 }
    HTMLVideoElement.prototype.cancelVideoFrameCallback = function () {}
  })
  const session = await context.newCDPSession(page)
  const network = { httpRequests: 0, httpResponses: 0, httpFailed: 0, httpEncodedBytes: 0,
    socketsOpened: 0, socketsClosed: 0, framesSent: 0, framesReceived: 0, frameBytesSent: 0, frameBytesReceived: 0 }
  session.on('Network.requestWillBeSent', () => { network.httpRequests++ })
  session.on('Network.responseReceived', () => { network.httpResponses++ })
  session.on('Network.loadingFailed', () => { network.httpFailed++ })
  session.on('Network.loadingFinished', event => { network.httpEncodedBytes += event.encodedDataLength })
  session.on('Network.webSocketCreated', () => { network.socketsOpened++ })
  const invitationReads = traceInvitations ? invitationReadMonitor() : undefined
  session.on('Network.webSocketCreated', event => invitationReads?.socketOpened(event.requestId, event.url))
  session.on('Network.webSocketClosed', event => {
    network.socketsClosed++
    invitationReads?.socketClosed(event.requestId)
  })
  const frameBytes = (frame: { opcode: number; payloadData: string }) => frame.opcode === 2
    ? Buffer.byteLength(frame.payloadData, 'base64') : Buffer.byteLength(frame.payloadData, 'utf8')
  session.on('Network.webSocketFrameSent', event => {
    network.framesSent++; network.frameBytesSent += frameBytes(event.response)
    if (event.response.opcode === 1) invitationReads?.frame(event.requestId, event.timestamp, event.response.payloadData, true)
  })
  session.on('Network.webSocketFrameReceived', event => {
    network.framesReceived++; network.frameBytesReceived += frameBytes(event.response)
    if (event.response.opcode === 1) invitationReads?.frame(event.requestId, event.timestamp, event.response.payloadData, false)
  })
  await session.send('Network.enable')
  await session.send('Performance.enable')
  return { session, network, invitationReads: invitationReads?.reads }
}

type JoinStage = 'open-invite' | 'enter-room' | 'load-history' | 'arm-listener' | 'find-call' | 'grant-speaker' | 'start-media' | 'complete'
type ListeningReading = ReturnType<typeof readListening>
const drawListening = (page: Page, startMs: number, endMs: number, sources: number[], sourceCount: number, maxAnchorIntervalLimitMs?: number,
  settling?: { sources: number[]; untilMs: number }) =>
  page.evaluate(readListening, { startMs, endMs, devices: sources, sourceCount, periodMs: markerPeriodMs, offsetMs: markerOffsetMs(sourceCount), maxAnchorIntervalLimitMs, settling })

// Chromium can report zero received energy on a muted output. Require
// advancing packet and jitter-buffer counters on the quiet tab, plus a
// simultaneous audible reference for each speaker on another tab.
async function quietPlayout(pages: Page[], speakers: number, joinedAt: number) {
  const page = pages.at(-1)!
  const inbound = async () => {
    const sample = await page.evaluate(performanceSample, false)
    return new Map(sample.connections.flatMap(c => c.streams)
      .filter(row => row.direction === 'inbound-rtp' && row.kind === 'audio')
      .map(row => [row.series, { packets: Number(row.packetsReceived), samples: Number(row.jitterBufferEmittedCount) }]))
  }
  await expect(page.locator('#companionNote')).toBeVisible()
  const before = await inbound()
  const start = Date.now()
  await page.waitForTimeout(4 * markerPeriodMs)
  const end = Date.now()
  const after = await inbound()
  // Allow the analyser to report any marker already in flight.
  await page.waitForTimeout(markerDurationMs + 200)
  const output = await drawListening(page, joinedAt, end, [], speakers)
  const references = await Promise.all(Array.from({ length: speakers }, async (_, index) => {
    const receiver = index === 0 ? 2 : 1
    const reading = await drawListening(pages[receiver - 1]!, start, end, [index + 1], speakers)
    return { receiver, captureValid: reading.captureValid, source: reading.sources[index]! }
  }))
  const activeStreams = [...before].filter(([key, old]) => {
    const current = after.get(key)
    return current && current.packets > old.packets && current.samples > old.samples
  }).length
  return { device: pages.length, activeStreams, references, micRequests: await page.evaluate(() => window.__performanceMicRequests), ...output }
}

// The producer still hears the conversation in the primary tab. A programme
// preview must add neither the producer's own mic nor a second remote copy.
async function openStudioPreview(host: Page) {
  await chooseCallMore(host, 'Room mixer…')
  await host.getByRole('combobox', { name: 'Programme scene' }).selectOption({ label: 'Screen share' })
  await expect(host.getByText('Mix updated', { exact: true })).toBeVisible()
  await host.getByRole('button', { name: 'Preview programme' }).click()
  const share = host.locator('#studioPreviewShare')
  await expect(share.locator('option')).toHaveCount(2)
  await share.selectOption({ index: 1 })
  await expect(share).not.toHaveValue('')
  await expect(host.locator('#studioPreviewVideo')).toBeVisible()
}

// Check for a newly presented frame at each observation. A video element
// can keep its dimensions after its stream has stopped.
async function studioFrame(host: Page) {
  return host.locator('#studioPreviewVideo').evaluate((video: HTMLVideoElement) => {
    if (!video.checkVisibility() || !video.muted || !(video.srcObject instanceof MediaStream) ||
      video.srcObject.getAudioTracks().length || video.srcObject.getVideoTracks()[0]?.readyState !== 'live' ||
      !document.querySelector<HTMLSelectElement>('#studioPreviewShare')?.value) {
      throw new Error('Expected a visible, video-only Studio preview of the selected share')
    }
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        video.cancelVideoFrameCallback(id)
        reject(new Error('No new programme preview frame within two seconds'))
      }, 2000)
      const id = video.requestVideoFrameCallback((_, frame) => {
        clearTimeout(timer)
        resolve(frame.presentedFrames)
      })
    })
  })
}

async function runListeningControls(sender: Page, listener: Page) {
  const firstSlotMs = Math.ceil((Date.now() + 1_000) / markerPeriodMs) * markerPeriodMs
  const gapSlotMs = firstSlotMs + markerPeriodMs
  const duplicateSlotMs = gapSlotMs + markerPeriodMs
  const lastSlotMs = duplicateSlotMs + markerPeriodMs
  const earlyMs = markerPeriodMs / 10
  await Promise.all([
    sender.evaluate(scheduleListeningGap, { markerAtMs: gapSlotMs, durationMs: markerDurationMs }),
    listener.evaluate(scheduleListeningDuplicate, { markerAtMs: duplicateSlotMs, delayMs: duplicateDelayMs, periodMs: markerPeriodMs }),
  ])
  await listener.waitForTimeout(Math.max(0, lastSlotMs + markerPeriodMs - earlyMs + 400 - Date.now()))
  const cases = ['before', 'interruption', 'delayed-copy', 'after'] as const
  const readings = await Promise.all(cases.map(async (kind, index) => {
    const slotMs = firstSlotMs + index * markerPeriodMs
    const reading = await drawListening(listener, slotMs - earlyMs, slotMs + markerPeriodMs - earlyMs, [1], 2)
    return { kind, captureValid: reading.captureValid, source: reading.sources[0]! }
  }))
  return { sender: 1, listener: 2, gapMs: markerDurationMs + 200, duplicateDelayMs, readings }
}

/** Give ICE a reflexive loopback candidate while camera and mic stay denied.
 * The socket only responds to local STUN binding requests and carries no media. */
async function startListeningStun() {
  const socket = createSocket('udp4')
  const cookie = 0x2112a442
  const address = '127.0.0.1'
  let responses = 0
  socket.on('message', (request, sender) => {
    if (sender.address !== address || request.length < 20 || request.readUInt16BE(0) !== 0x0001 ||
      request.readUInt16BE(2) !== request.length - 20 || request.readUInt32BE(4) !== cookie) return
    const response = Buffer.alloc(32)
    response.writeUInt16BE(0x0101, 0) // Binding Success Response
    response.writeUInt16BE(12, 2)
    request.copy(response, 4, 4, 20)
    response.writeUInt16BE(0x0020, 20) // XOR-MAPPED-ADDRESS
    response.writeUInt16BE(8, 22)
    response.writeUInt8(0x01, 25) // IPv4
    response.writeUInt16BE(sender.port ^ (cookie >>> 16), 26)
    response.writeUInt32BE((0x7f000001 ^ cookie) >>> 0, 28)
    socket.send(response, sender.port, address, error => { if (!error) responses++ })
  })
  try {
    const listening = once(socket, 'listening')
    socket.bind(0, address)
    await listening
  } catch (error) {
    socket.close()
    throw error
  }
  return {
    url: `stun:${address}:${socket.address().port}`,
    responses: () => responses,
    close: () => new Promise<void>(resolve => socket.close(resolve)),
  }
}

function secondaryBrowserSettings(devices: number) {
  const endpoint = process.env.PERF_SECOND_BROWSER_WS
  const count = Number(process.env.PERF_SECOND_BROWSER_DEVICES ?? 0)
  if (!endpoint && count === 0) return undefined
  if (!endpoint || !Number.isInteger(count) || count < 1 || count >= devices) {
    throw new Error('A second browser needs PERF_SECOND_BROWSER_WS and between 1 and PERF_DEVICES - 1 clients')
  }
  const url = URL.parse(endpoint)
  if (!url || url.protocol !== 'ws:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
    throw new Error('Use a loopback WebSocket endpoint for the second browser')
  }
  return { endpoint, count }
}

/** Opt-in diagnostic workload with synthetic media. */
for (const workload of workloads) {
  test(`collect a reproducible ${workload} workload baseline`, async ({ browser, baseURL, launchOptions, channel, headless }, info) => {
    const devices = Number(process.env.PERF_DEVICES ?? 2)
    const seconds = Number(process.env.PERF_SECONDS ?? 45)
    if (!Number.isInteger(devices) || devices < 2 || devices > 32) throw new Error('PERF_DEVICES must be 2–32')
    if (lateJoin && devices < 3) throw new Error('A late-join workload needs at least three devices')
    if (!Number.isFinite(seconds) || seconds < 10 || seconds > 2700) throw new Error('PERF_SECONDS must be 10–2700')
    const hasCall = ['audio', 'video', 'share'].includes(workload)
    const hasCamera = workload === 'video' || workload === 'share'
    const moderated = process.env.PERF_SPEAKERS !== undefined
    const speakers = Number(process.env.PERF_SPEAKERS ?? devices)
    if (moderated && (!hasCall || !Number.isInteger(speakers) || speakers < 1 || speakers > devices)) {
      throw new Error('PERF_SPEAKERS needs an audio, video or share workload and a count from 1 to PERF_DEVICES')
    }
    if (shares === 2 && (speakers < 2 || devices < 3)) throw new Error('Two shares need two speakers and at least one more device')
    if (quietJoin && (!listening || devices < 3 || speakers >= devices)) {
      throw new Error('PERF_QUIET_JOIN needs PERF_LISTENING=1, at least three devices and a final audience member')
    }
    const isSpeaker = (index: number) => hasCall && index < speakers
    const secondary = secondaryBrowserSettings(devices)
    if (listening && (!headless || secondary || speakers > markerBands.length || !baseURL ||
      !['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseURL).hostname))) {
      throw new Error('PERF_LISTENING needs headless Chromium on one local host, a loopback app and at most 16 synthetic speakers')
    }
    const bands = markerBands.slice(0, speakers)
    const offsetMs = markerOffsetMs(speakers)
    const localBrowserProcesses = Number(process.env.PERF_LOCAL_BROWSER_PROCESSES ?? 1)
    if (!Number.isInteger(localBrowserProcesses) || localBrowserProcesses < 1 || localBrowserProcesses > devices) {
      throw new Error('PERF_LOCAL_BROWSER_PROCESSES must be between 1 and PERF_DEVICES')
    }
    if (secondary && localBrowserProcesses > 1) {
      throw new Error('Choose PERF_LOCAL_BROWSER_PROCESSES or PERF_SECOND_BROWSER_WS for a run')
    }
    const contexts: BrowserContext[] = []
    const pages: Page[] = []
    const browsers: Browser[] = [browser]
    const proxyRelay = new URL('/__test-relay', baseURL)
    proxyRelay.protocol = proxyRelay.protocol === 'https:' ? 'wss:' : 'ws:'
    const fixtureRelays = new Set([new URL(TEST_RELAY_WS).href, proxyRelay.href])
    const targets: Array<{ page: Page; device: number; presentation: 'primary' | 'share-popout'; monitor: Awaited<ReturnType<typeof monitorPage>> }> = []
    let measurementStarted: number | undefined
    let measurementEnded: number | undefined
    let seedAgent: RoomAgent | undefined
    let joinPage: Page | undefined
    let listeningStun: Awaited<ReturnType<typeof startListeningStun>> | undefined
    const result = {
      schemaVersion: 8, qualified: false,
      evidence: secondary ? 'synthetic workload across two browser processes'
        : `synthetic workload in ${localBrowserProcesses} local browser processes on one host`,
      // A synced copy without .git names its source commit in PERF_SOURCE and PERF_DIRTY.
      source: process.env.PERF_SOURCE ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      dirty: process.env.PERF_DIRTY !== undefined ? process.env.PERF_DIRTY === '1' : execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0,
      host: { platform: os.platform(), release: os.release(), architecture: os.arch(), cpus: os.cpus().length, loadAverageAtStart: os.loadavg() },
      browser: browser.version(), secondBrowserVersion: null as string | null,
      secondBrowserDevices: secondary?.count ?? 0,
      requestedLocalBrowserProcesses: localBrowserProcesses,
      browserProcessVersions: [browser.version()],
      clientPlacement: [] as Array<'coordinator' | 'secondary'>,
      clientBrowserProcess: [] as number[],
      requestedDevices: devices, requestedSeconds: seconds, requestedSeedMessages, seededMessages: 0,
      workload: { kind: workload, moderated, docked, hidden, lateJoin, studio, quietJoin, requestedPopouts: popout ? 1 : 0, chatStrategy: workload === 'chat' ? 'one round-robin message per collection step' : null },
      presentationCodec: presentationCodec ? { requested: presentationCodec, senders: 0 } : null,
      presentationPause: presentationPauseMs > 0 ? {
        requestedMs: presentationPauseMs, startedAtMs: null as number | null, resumedAtMs: null as number | null,
      } : null,
      people: 0, agents: 0, physicalDevices: 0, syntheticBrowserClients: 0,
      requestedPublishers: { camera: hasCamera ? speakers : 0, audio: hasCall ? speakers : 0, share: workload === 'share' ? shares : 0 },
      requestedAudienceDevices: moderated ? devices - speakers : 0,
      cameraPublishers: 0, audioPublishers: 0, sharePublishers: 0, audienceDevices: 0,
      popouts: 0, chatMessagesDelivered: 0, chatDeliveryMs: [] as number[],
      routeRequested: fixtureOnly ? 'mesh preferred; loopback signalling only' : 'mesh preferred; configured signalling',
      battery: null, thermal: null,
      startedAt: new Date().toISOString(), measurementStartedAt: null as string | null, joinedMs: [] as number[],
      joins: [] as Array<{
        device: number; role: 'speaker' | 'audience' | 'room'; stage: JoinStage; elapsedMs: number; existingCameraPublishers: number;
        existingSharePublishers: number; stageMs: Partial<Record<JoinStage, number>>;
      }>,
      mediaReadiness: [] as Array<{
        receiver: number; joinedDevices: number; muted: boolean; expectedAudio: number; expectedVideo: number;
        observedAudio: number | null; observedVideo: number | null; elapsedMs: number;
      }>,
      mediaFailure: null as Awaited<ReturnType<typeof mediaFailureSnapshot>> | null,
      lateJoinReadyMs: null as number | null,
      loadDiagnostics: {
        pairs, relayDevices: relayUrl ? relayDevices : [],
        starveDevices, starveMode: starveDevices.length ? starveMode : null, starveRate: starveDevices.length ? starveRate : null,
        starvedProcesses: 0,
      },
      shareFirstFrameMs: null as Array<number | null> | null,
      pairs: null as ReturnType<typeof pairReport> | null,
      peerMap: null as Array<{ device: number; connection: number; peer: number | null }> | null,
      speechPriority: speechPriorityValue !== 'off', shapeGate: !!shapeGate,
      settling: settleSeconds ? { seconds: settleSeconds, devices: settleDevices } : null,
      arrivalOutcome: null as 'invite-unavailable' | 'retry-available' | null,
      fixtureInvitationCountOnFailure: null as number | null,
      listening: listening ? {
        observation: 'Chromium self-tab digital audio mix',
        source: 'synthetic microphone syllables with source-specific spectral markers',
        periodMs: markerPeriodMs, durationMs: markerDurationMs,
        offsetMs, bands, loopbackStunResponses: 0,
        sourceClocks: [] as Array<{ device: number; before: ReturnType<typeof listeningSourceState>; after: ReturnType<typeof listeningSourceState> }>,
        receivers: [] as Array<ListeningReading & { device: number; presentation: 'call' | 'dock' | 'studio' | 'share-popout' }>,
        quiet: null as Awaited<ReturnType<typeof quietPlayout>> | null,
        controls: null as Awaited<ReturnType<typeof runListeningControls>> | null,
      } : undefined,
      presentations: shares === 2 ? [] as { elapsedMs: number; receivers: PresentationFrame[][] }[] : undefined,
      gate: gate ? null as ReturnType<typeof callGateVerdict> | null : undefined,
      // Attempts to reach beyond loopback, as counts only: no addresses.
      offLoopback: gate ? { requests: 0, sockets: 0, iceServers: 0, probes: 0, clients: 0 } : undefined,
      samples: [] as unknown[], failure: null as string | null,
    }
    try {
      if (listening) listeningStun = await startListeningStun()
      if (secondary) {
        const secondBrowser = await browser.browserType().connect(secondary.endpoint, { timeout: 20_000 }).catch(() => {
          throw new Error('Could not connect to the second Chromium process. Check the local tunnel and Playwright versions.')
        })
        browsers.push(secondBrowser)
        result.browserProcessVersions.push(secondBrowser.version())
        result.secondBrowserVersion = secondBrowser.version()
      }
      for (let processIndex = 1; processIndex < localBrowserProcesses; processIndex++) {
        const local = await browser.browserType().launch({ ...launchOptions, channel, headless })
        browsers.push(local)
        result.browserProcessVersions.push(local.version())
      }
      // A starved device gets its own Chromium process, so its priority can be lowered alone.
      const dedicated = new Map<number, number>()
      for (const device of new Set(starveDevices)) {
        if (device > devices) throw new Error('A starved device is outside PERF_DEVICES')
        const own = await browser.browserType().launch({ ...launchOptions, channel, headless })
        browsers.push(own)
        result.browserProcessVersions.push(own.version())
        dedicated.set(device - 1, browsers.length - 1)
      }
      if (listening) {
        for (const local of browsers) {
          const session = await local.newBrowserCDPSession()
          try {
            const { arguments: args } = await session.send('Browser.getBrowserCommandLine')
            if (!args.includes('--disable-audio-output') || !args.includes('--auto-accept-this-tab-capture') ||
              args.some(arg => /^--(?:use-fake-device-for-media-stream|use-fake-ui-for-media-stream|mute-audio)(?:=|$)/.test(arg))) {
              throw new Error('Chromium did not launch with the isolated listening fixture flags')
            }
          } finally { await session.detach() }
        }
      }
      async function armListener(page: Page, device: number) {
        await page.bringToFront()
        await page.evaluate(startListening, { bands, worklet: listeningWorklet }).catch((cause: unknown) => {
          throw new RecorderFault(`Device ${device + 1} tab-output reference check failed`, { cause })
        })
      }
      for (let device = 0; device < devices; device++) {
        const processIndex = dedicated.get(device) ?? (secondary ? Number(device < secondary.count) : device % localBrowserProcesses)
        // A gate run blocks service workers so every request the app makes passes the refusal below.
        const context = await newDeviceContext(browsers[processIndex]!, baseURL!, { ignoreHTTPSErrors: true, ...(gate ? { serviceWorkers: 'block' as const } : {}) })
        contexts.push(context)
        if (fleetwing) await context.addInitScript(() => localStorage.setItem('kithmoot.call.fleetwing.v1', 'on'))
        if (listening) await context.clearPermissions()
        if (fixtureOnly) await context.routeWebSocket(url => !fixtureRelays.has(url.href), socket => {
          if (gate && !LOOPBACK_HOSTS.includes(new URL(socket.url()).hostname)) result.offLoopback!.sockets++
          socket.close()
        })
        if (gate) {
          // A gate run stays on this machine: listening points STUN at loopback and
          // relayed devices use the loopback relay; refuse any other request, and fail on it.
          await context.route(url => ['http:', 'https:'].includes(url.protocol) && !LOOPBACK_HOSTS.includes(url.hostname), route => {
            if (new URL(route.request().url()).hostname === GATE_PROBE_HOST) result.offLoopback!.probes++
            else result.offLoopback!.requests++
            return route.abort('blockedbyclient')
          })
        }
        result.clientPlacement.push(secondary && processIndex === 1 ? 'secondary' : 'coordinator')
        result.clientBrowserProcess.push(processIndex)
        result.syntheticBrowserClients++
        if (listeningStun) {
          const origin = new URL(baseURL!).origin
          await context.addInitScript(({ origin, key, url }) => {
            if (window.origin === origin) localStorage.setItem(key, JSON.stringify([url]))
          }, { origin, key: CALL_STUN_KEY, url: listeningStun.url })
          await context.addInitScript(installListeningMedia, {
            device: device + 1, origin, bands,
            periodMs: markerPeriodMs, durationMs: markerDurationMs, offsetMs,
          })
        } else await context.addInitScript(SYNTHETIC_MIC)
        if (isRelayed(device + 1)) {
          // The saved device setting makes every device, the creator included, join relay-only.
          await context.addInitScript(value => {
            try { localStorage.setItem('kithmoot.call-relay.v1', value); localStorage.setItem('kithmoot.hide-ip.v1', '1') } catch { /* not an app origin yet */ }
          }, JSON.stringify({ urls: [relayUrl], username: `d${device + 1}`, credential: relayCredential }))
        }
        if (speechPriorityValue) await context.addInitScript(value => { try { localStorage.setItem('kithmoot.call.speechPriority', value) } catch { /* not an app origin yet */ } }, speechPriorityValue)
        // Once promoted, a guest starts capture with the button in the call bar.
        if (moderated && device > 0) await context.addInitScript(() => localStorage.setItem('kithmoot.call.micOnJoin', 'off'))
        const page = await context.newPage()
        page.on('pageerror', err => { if (process.env.PERF_DEBUG === '1') console.log(`[pageerror] device ${device}: ${err.message}`) })
        page.on('console', msg => { if (process.env.PERF_DEBUG === '1' && msg.type() === 'error') console.log(`[console.error] device ${device}: ${msg.text()}`) })
        pages.push(page)
        const monitor = await monitorPage(context, page, hidden && device === 0)
        if (listening) {
          const { targetInfo: { browserContextId } } = await monitor.session.send('Target.getTargetInfo')
          if (!browserContextId) throw new Error('Listening capture requires an isolated browser context')
          const origin = new URL(baseURL!).origin
          await Promise.all(['camera', 'microphone'].map(name => monitor.session.send('Browser.setPermission', {
            permission: { name }, setting: 'denied', origin, browserContextId,
          })))
        }
        targets.push({ page, device, presentation: 'primary', monitor })
      }
      const room = await createRoom(pages[0]!, baseURL!, undefined, 'Device 1', { moderated })
      if (requestedSeedMessages) {
        let seedTime = Math.floor(Date.now() / 1000) - requestedSeedMessages * 3 - 60
        seedAgent = await RoomAgent.join({ link: room, name: 'History seed', agent: false, now: () => seedTime })
        for (let index = 0; index < requestedSeedMessages; index++) {
          seedTime += 3
          await seedAgent.chat.send(`Performance seed ${index + 1}`)
          result.seededMessages++
        }
        await seedAgent.leave()
        seedAgent = undefined
      }
      async function expectMedia(page: Page, index: number, joinedDevices: number, muted = false) {
        const started = Date.now()
        const remoteSpeakers = hasCall ? Math.min(joinedDevices, speakers) - Number(isSpeaker(index)) : 0
        const check: (typeof result.mediaReadiness)[number] = {
          receiver: index + 1, joinedDevices, muted,
          expectedAudio: remoteSpeakers,
          expectedVideo: (hasCamera ? remoteSpeakers : 0) + result.sharePublishers - Number(index < result.sharePublishers),
          observedAudio: null, observedVideo: null, elapsedMs: 0,
        }
        result.mediaReadiness.push(check)
        await expect.poll(async () => {
          const sample = await page.evaluate(performanceSample, false)
          const streams = sample.connections.flatMap(c => c.streams)
          const audio = streams.filter(s => s.direction === 'inbound-rtp' && s.kind === 'audio' &&
            Number(muted ? s.jitterBufferEmittedCount : s.totalAudioEnergy) > 0).length
          const video = streams.filter(s => s.direction === 'inbound-rtp' && s.kind === 'video' && Number(s.framesDecoded) > 0).length
          check.observedAudio = audio
          check.observedVideo = video
          check.elapsedMs = Date.now() - started
          if (process.env.PERF_DEBUG === '1') {
            const detail = streams.filter(s => s.direction === 'inbound-rtp').map(s => `${s.kind}:n=${s.totalAudioEnergy ?? s.framesDecoded}`)
            const out = streams.filter(s => s.direction === 'outbound-rtp').map(s => `${s.kind}:sent=${s.bytesSent}:enc=${s.framesEncoded}`)
            const cam = await page.evaluate(() => (window as unknown as { kithmootCameraDiagnostics?: unknown }).kithmootCameraDiagnostics ?? null)
            console.log(`[perf-debug] device ${index} audio=${audio} video=${video} in[${detail.join(' ')}] out[${out.join(' ')}] states=${sample.connections.map(c => c.state).join(',')} cam=${JSON.stringify(cam)}`)
          }
          return [audio, video]
        }, {
          message: `Device ${check.receiver} inbound audio and video with ${joinedDevices} devices in the call`,
          timeout: 60_000,
        }).toEqual([check.expectedAudio, check.expectedVideo]).catch(async (error: unknown) => {
          result.mediaFailure = await mediaFailureSnapshot(pages.slice(0, joinedDevices))
          throw error
        })
        if (!isSpeaker(index)) {
          expect(await page.evaluate(() => ((window as unknown as { __pcs: RTCPeerConnection[] }).__pcs ?? [])
            .some(pc => pc.getSenders().some(sender => sender.track)))).toBe(false)
        }
      }
      /** Apart from `expectMedia`, so that opening a panel is in no reported
       *  time: only a Fleetwing run would pay for it. */
      async function expectSigned(page: Page, index: number, joinedDevices: number) {
        const remoteSpeakers = hasCall ? Math.min(joinedDevices, speakers) - Number(isSpeaker(index)) : 0
        if (fleetwing && remoteSpeakers > 0) await signedMediaDetails(page, 'Received signed media', 30_000)
      }
      async function startShares() {
        if (shares === 2) {
          // Start both with normal controls. The named tile checks below
          // disambiguate the presentations even if the cameras arrive late.
          await Promise.all(pages.slice(0, 2).map(async (page, index) => {
            await page.evaluate(first => { window.__performancePresenter = first ? 1 : 2 }, index === 0)
            await page.locator('#toggleScreen').click()
            await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
            result.sharePublishers++
          }))
          return
        }
        await pages[0]!.locator('#toggleScreen').click()
        await expect(pages[0]!.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
        result.sharePublishers++
        // Time from the click to the first decoded share frame on every other client.
        if (hasCamera && !lateJoin && pages.length > 1) {
          const clicked = Date.now()
          result.shareFirstFrameMs = await Promise.all(pages.slice(1).map(async (page, index) => {
            const need = Math.min(speakers, devices) - Number(isSpeaker(index + 1)) + 1
            while (Date.now() - clicked < 60_000) {
              const sample = await page.evaluate(performanceSample, false).catch(() => null)
              const decoded = sample?.connections.flatMap(c => c.streams)
                .filter(stream => stream.direction === 'inbound-rtp' && stream.kind === 'video' && Number(stream.framesDecoded) > 0).length ?? 0
              if (decoded >= need) return Date.now() - clicked
              await page.waitForTimeout(250)
            }
            return null
          }))
        }
      }
      async function readyPresentations(viewers: Page[]) {
        if (shares !== 2) return
        await Promise.all(viewers.map((page, index) => expect.poll(async () =>
          presentationFaults(index + 1, await page.evaluate(readPresentations, index + 1)),
        { message: `Device ${index + 1} sees each remote presenter's picture in the correct tile` }).toEqual([])))
      }
      let quietJoinAt: number | undefined
      for (const [index, page] of pages.entries()) {
        if (lateJoin && index === devices - 1) {
          const started = Date.now()
          if (workload === 'share') await startShares()
          for (const [existingIndex, existing] of pages.slice(0, index).entries()) {
            await expectMedia(existing, existingIndex, index)
          }
          await readyPresentations(pages.slice(0, index))
          result.lateJoinReadyMs = Date.now() - started
          for (const [existingIndex, existing] of pages.slice(0, index).entries()) await expectSigned(existing, existingIndex, index)
        }
        joinPage = page
        const started = Date.now()
        let stageStarted = started
        const attempt: (typeof result.joins)[number] = {
          device: index + 1, role: isSpeaker(index) ? 'speaker' : hasCall ? 'audience' : 'room', stage: 'open-invite', elapsedMs: 0,
          existingCameraPublishers: result.cameraPublishers,
          existingSharePublishers: result.sharePublishers, stageMs: {},
        }
        result.joins.push(attempt)
        if (process.env.PERF_DEBUG === '1') console.log(`[perf-debug] device ${attempt.device} ${attempt.role}: ${attempt.stage}`)
        const advance = (next: JoinStage) => {
          const now = Date.now()
          attempt.stageMs[attempt.stage] = now - stageStarted
          attempt.stage = next
          stageStarted = now
          if (process.env.PERF_DEBUG === '1') console.log(`[perf-debug] device ${attempt.device} ${attempt.role}: ${next}`)
        }
        try {
          await open(page, room, `Device ${index + 1}`)
          const joiningQuietly = quietJoin && index === devices - 1
          if (joiningQuietly) {
            await page.locator('#joinWithoutAudio').check()
            advance('arm-listener')
            await armListener(page, index)
            quietJoinAt = Date.now()
          }
          advance('enter-room')
          await join(page)
          await expect(page.locator('#roomArea')).toBeVisible()
          if (requestedSeedMessages) {
            advance('load-history')
            await expect.poll(async () => {
              const rows = page.locator('#chatLog .msg[data-message-id]')
              if (await rows.count() >= requestedSeedMessages) return true
              await page.locator('#chatLog').evaluate(log => { log.scrollTop = 0; log.dispatchEvent(new Event('scroll')) })
              await page.waitForTimeout(150)
              return false
            }, { timeout: 120_000, intervals: [200, 500, 1_000] }).toBe(true)
            await expect(page.locator('#chatLog .msg[data-message-id]')).toHaveCount(requestedSeedMessages)
          }
          // Join the existing call after its roster entry arrives, rather than
          // starting a second call before another client's presence settles.
          if (hasCall) {
            if (result.listening && !joiningQuietly) {
              advance('arm-listener')
              await armListener(page, index)
            }
            if (index > 0) {
              advance('find-call')
              await expect(page.locator('#callToggle')).toHaveText('Join call')
            }
            if (moderated && index > 0) {
              await openCall(page)
              await expect(page.locator('#toggleMic')).toHaveClass(/meetingLocked/)
              await expect(page.locator('#toggleCamera')).toHaveClass(/meetingLocked/)
              if (isSpeaker(index)) {
                advance('grant-speaker')
                await page.locator('#callSurface').getByRole('button', { name: 'Raise your hand', exact: true }).click({ timeout: 30_000 })
                const host = pages[0]!
                await openCallMeeting(host)
                const raised = host.locator('#meetingPeople .hostRow').filter({ has: host.locator('.handRaised') })
                await raised.getByRole('button', { name: 'Make speaker', exact: true }).click({ timeout: 30_000 })
                await expect(page.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)
              }
            }
            advance('start-media')
            if (!isSpeaker(index)) {
              await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
              await expect(page.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')
              result.audienceDevices++
            } else if (hasCamera) {
              await turnOnMedia(page)
              result.cameraPublishers++
            } else {
              await openCall(page)
              await turnOnMicrophone(page)
              await expect(page.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')
            }
            if (isSpeaker(index)) result.audioPublishers++
          }
          advance('complete')
          joinPage = undefined
        } finally {
          const finished = Date.now()
          attempt.elapsedMs = finished - started
          if (attempt.stage !== 'complete') attempt.stageMs[attempt.stage] = finished - stageStarted
        }
        result.joinedMs.push(attempt.elapsedMs)
      }
      for (const device of starveDevices) {
        if (starveMode !== 'cdp') {
          const own = dedicated.get(device - 1)!
          const session = await browsers[own]!.newBrowserCDPSession()
          try {
            const { processInfo } = await session.send('SystemInfo.getProcessInfo')
            for (const { id } of processInfo) {
              // Background QoS confines the process to efficiency cores at the lowest priority.
              execFileSync('taskpolicy', ['-b', '-p', String(id)])
              result.loadDiagnostics.starvedProcesses++
            }
          } finally { await session.detach() }
        }
        if (starveMode !== 'taskpolicy') await targets[device - 1]!.monitor.session.send('Emulation.setCPUThrottlingRate', { rate: starveRate })
      }
      if (workload === 'share' && !lateJoin) await startShares()
      for (const [index, page] of pages.entries()) {
        await expectMedia(page, index, devices, quietJoin && index === devices - 1)
      }
      for (const [index, page] of pages.entries()) await expectSigned(page, index, devices)
      await readyPresentations(pages)
      if (presentationCodec && result.presentationCodec) {
        for (const host of pages.slice(0, shares)) {
          const senders = await selectPresentationCodec(host, presentationCodec)
          result.presentationCodec.senders += senders
          await expect.poll(async () => {
            const sample = await host.evaluate(performanceSample, false)
            return sample.connections.filter(connection => connection.state === 'connected' && connection.streams.some(stream => {
              const source = stream.videoSource as { syntheticPresentation?: boolean } | undefined
              return source?.syntheticPresentation === true &&
                typeof stream.codec === 'string' && stream.codec.toLowerCase() === `video/${presentationCodec}`
            })).length
          }, { message: `Synthetic presentation links sending ${presentationCodec}` }).toBe(senders)
        }
      }
      if (quietJoin && result.listening) {
        const last = pages[devices - 1]!
        if (quietJoinAt === undefined) throw new Error('Quiet entry was not observed')
        const quiet = result.listening.quiet = await quietPlayout(pages, speakers, quietJoinAt)
        expect(quiet.micRequests, 'No microphone request while joining quietly').toBe(0)
        expect(quiet.captureValid, 'Quiet listener capture and clock coverage').toBe(true)
        expect(quiet.activeStreams, 'Live audio received while the speaker is off').toBe(speakers)
        for (const { captureValid, source } of quiet.references) {
          expect(captureValid && !!source.scored && source.missing === 0 && source.duplicated === 0,
            `Audible reference for speaker ${source.source} while the final device is quiet`).toBe(true)
        }
        expect(quiet.sources.map(source => source.unexpected), 'No call sound before opt-in').toEqual(Array(speakers).fill(0))
        await last.locator('#companionNote').getByRole('button', { name: 'Turn sound on' }).click()
        await expect(last.locator('#companionNote')).toBeHidden()
        await expect(last.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
        expect(await last.evaluate(() => window.__performanceMicRequests)).toBe(0)
        await expectMedia(last, devices - 1, devices)
        await expectSigned(last, devices - 1, devices)
      }
      if (studio) await openStudioPreview(pages[0]!)
      if (popout) {
        const viewer = pages[1]!
        await viewer.getByRole('button', { name: 'Expand screen share from Device 1', exact: true }).click()
        const next = viewer.waitForEvent('popup')
        await viewer.getByRole('dialog', { name: 'Screen-share viewer' }).getByRole('button', { name: 'Pop out', exact: true }).click()
        const popup = await next
        targets.push({ page: popup, device: 1, presentation: 'share-popout', monitor: await monitorPage(contexts[1]!, popup) })
        await expect.poll(() => popup.locator('.shareStage > video').evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0)
        await expect.poll(() => popup.locator('.shareOwnerCamera video').evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0)
        await expect(popup.locator('audio')).toHaveCount(0)
        result.popouts++
      }
      if (docked) {
        await pages[1]!.locator('#appHome').click({ timeout: 15_000 })
        await expect(pages[1]!.locator('#home:visible, #rooms:visible').first()).toBeVisible()
        await expect(pages[1]!.locator('#callDock')).toBeVisible()
      }
      if (hidden) await expect.poll(() => pages[0]!.evaluate(() => document.visibilityState)).toBe('hidden')
      if (result.listening) {
        for (const { page, device, presentation } of targets) {
          if (presentation !== 'share-popout') continue
          // The popout is an inherited-origin about:blank document.
          await page.evaluate(installListeningMedia, {
            device: device + 1, origin: new URL(baseURL!).origin, bands,
            periodMs: markerPeriodMs, durationMs: markerDurationMs, offsetMs,
          })
          await armListener(page, device)
        }
        result.listening.sourceClocks = await Promise.all(pages.slice(0, speakers).map(async (page, index) => ({
          device: index + 1, before: await page.evaluate(listeningSourceState), after: null,
        })))
      }
      if (studio) await studioFrame(pages[0]!)
      if (gate) {
        // Prove the refusal on every client: a request it must not complete.
        result.offLoopback!.clients = pages.length
        const outcomes = await Promise.all(pages.map(page => page.evaluate(url =>
          fetch(url, { mode: 'no-cors', cache: 'no-store' }).then(() => 'reached', () => 'refused'), `https://${GATE_PROBE_HOST}/`)))
        expect(outcomes, 'Every client refuses a request beyond loopback').toEqual(pages.map(() => 'refused'))
      }
      const pairStart = pairs && hasCall ? await mediaFailureSnapshot(pages) : undefined
      let pairEnd: typeof pairStart
      const measureMs = (seconds + settleSeconds) * 1000
      if (shapeGate) writeFileSync(shapeGate, '1')
      measurementStarted = Date.now()
      result.measurementStartedAt = new Date(measurementStarted).toISOString()
      while (Date.now() - measurementStarted < measureMs) {
        // The pair limits were set over `seconds` from the cut, so settling does not lengthen or delay their window.
        if (settleSeconds && pairStart && !pairEnd && Date.now() - measurementStarted >= seconds * 1000) pairEnd = await mediaFailureSnapshot(pages)
        if (workload === 'chat') {
          const text = `Performance sample ${result.chatMessagesDelivered + 1}`
          const sender = pages[result.chatMessagesDelivered % pages.length]!
          const started = Date.now()
          await sender.locator('#chatInput').fill(text)
          await sender.locator('#chatInput').press('Enter')
          await Promise.all(pages.map(page => expect(page.locator('#chatLog')).toContainText(text)))
          result.chatMessagesDelivered++
          result.chatDeliveryMs.push(Date.now() - started)
        }
        const clients = await Promise.all(targets.map(async ({ page, device, presentation, monitor }) => {
          const previewFrames = studio && device === 0 ? await studioFrame(page) : undefined
          const media = await page.evaluate(performanceSample, false)
          const speech = await page.evaluate(() => ({ setting: (document.getElementById('speechPriority') as HTMLInputElement | null)?.checked ?? null, reducing: document.getElementById('speechPriorityStatus')?.hidden === false }))
          const { metrics } = await monitor.session.send('Performance.getMetrics')
          const allowed = new Set(['Timestamp', 'TaskDuration', 'ScriptDuration', 'LayoutDuration', 'JSHeapUsedSize', 'JSHeapTotalSize', 'Nodes'])
          return { device, presentation, previewFrames, media, speech, network: { ...monitor.network }, renderer: Object.fromEntries(metrics.filter(m => allowed.has(m.name)).map(m => [m.name, m.value])) }
        }))
        if (result.presentations) {
          const receivers = await Promise.all(pages.map((page, index) => page.evaluate(readPresentations, index + 1)))
          result.presentations.push({ elapsedMs: Date.now() - measurementStarted, receivers })
        }
        result.samples.push({ elapsedMs: Date.now() - measurementStarted, clients })
        if (result.presentationPause) {
          result.presentationPause.resumedAtMs = clients[0]?.media.presentationSource?.resumedAtMs ?? null
          if (result.samples.length === 1) {
            result.presentationPause.startedAtMs = await pages[0]!.evaluate(duration => {
              const source = window.__syntheticPresentation
              if (!source) throw new Error('Synthetic presentation source is missing')
              const startedAtMs = performance.now()
              source.pauseUntilMs = startedAtMs + duration
              return startedAtMs
            }, presentationPauseMs)
          }
        }
        await pages[0]!.waitForTimeout(Math.min(2000, Math.max(0, measureMs - (Date.now() - measurementStarted))))
      }
      measurementEnded = Date.now()
      if (shapeGate) writeFileSync(shapeGate, '0')
      if (pairStart) {
        pairEnd ??= await mediaFailureSnapshot(pages)
        result.pairs = pairReport(pairStart as never, pairEnd as never)
        // Which connection index at each device faced which peer, so samples can be read per pair afterwards.
        result.peerMap = pairEnd.flatMap(d => (d.connections ?? []).map(c => ({ device: d.device, connection: c.connection, peer: c.peer })))
        const bad = result.pairs.audio.filter(pair => pair.bad)
        console.log(`[pairs] ${devices} devices, ${workload}: ${bad.length}/${result.pairs.audio.length} ordered audio pairs bad (concealed > 5%, loss > 3% or no packets); unmatched connections ${result.pairs.unmatched.length}`)
        console.log('[pairs] concealed % (rows sender, columns receiver)\n' + matrix(result.pairs, devices, pair => pair.concealedPct === null ? 'n/a' : String(pair.concealedPct)))
        console.log('[pairs] loss % (rows sender, columns receiver)\n' + matrix(result.pairs, devices, pair => pair.lossPct === null ? 'n/a' : String(pair.lossPct)))
        console.log('[pairs] uplink ' + JSON.stringify(result.pairs.uplink))
      }
      if (result.listening) {
        const endMs = measurementEnded
        const startMs = measurementStarted
        // Let the audio analyser finish its final window and post the counters.
        await pages[0]!.waitForTimeout(400)
        result.listening.receivers = await Promise.all(targets.map(async ({ page, device, presentation }) => ({
          device: device + 1,
          presentation: presentation === 'share-popout' ? presentation
            : studio && device === 0 ? 'studio' as const
              : docked && device === 1 ? 'dock' as const : 'call' as const,
          ...await drawListening(page, startMs, endMs,
            presentation === 'share-popout' ? [] : Array.from({ length: speakers }, (_, index) => index + 1).filter(source => source !== device + 1), speakers,
            // The gate slows this device's main thread, which posts the analyser's anchors.
            gate && starveDevices.includes(device + 1) ? 1000 : undefined,
            settleSeconds ? { sources: settleDevices, untilMs: startMs + settleSeconds * 1000 } : undefined),
        })))
        await Promise.all(result.listening.sourceClocks.map(async source => {
          source.after = await pages[source.device - 1]!.evaluate(listeningSourceState)
        }))
        // A source clock offset shifts every one of its markers by the same amount. Scoring
        // takes a marker up to a tenth of a period early, so an offset within that cannot
        // move one into another slot. The gate allows that much, because a loaded host
        // reaches 130 ms while joining, and refuses one that moves 100 ms during measurement.
        const driftLimitMs = gate ? markerPeriodMs / 10 : 100
        const badClocks = result.listening.sourceClocks.filter(({ before, after }) => [before, after].some(source =>
          source?.state !== 'running' || Math.abs(source.driftMs) > driftLimitMs) ||
          (gate && before && after && Math.abs(after.driftMs - before.driftMs) > 100))
        if (badClocks.length) throw new RecorderFault(`Synthetic microphone clock and capture state: ${JSON.stringify(badClocks)}`)
        const badCaptures = result.listening.receivers.filter(receiver => !receiver.captureValid)
        if (badCaptures.length) {
          throw new RecorderFault(`Tab-output analyser clock and capture coverage: ${JSON.stringify(badCaptures.map(({ device, inputState, clock }) => ({ device, inputState, clock })))}`)
        }
        if (devices === 2 && speakers === 2 && workload === 'audio' && !docked) {
          const controls = result.listening.controls = await runListeningControls(pages[0]!, pages[1]!)
          expect(controls.readings.map(({ captureValid, source }) => [captureValid, source.scored, source.missing, source.duplicated]),
            'Listener detects one missing marker and one delayed copy, with ordinary playback before and after')
            .toEqual([[true, 1, 0, 0], [true, 1, 1, 0], [true, 1, 0, 1], [true, 1, 0, 0]])
          const repeat = controls.readings[2]!.source.maxRepeatDelayMs
          expect(repeat, 'The extra marker has the injected output delay').not.toBeNull()
          expect(Math.abs(repeat! - duplicateDelayMs)).toBeLessThan(240)
        }
        if (quietJoin) expect(await pages.at(-1)!.evaluate(() => window.__performanceMicRequests)).toBe(0)
        const defects = result.listening.receivers.flatMap(receiver => receiver.sources
          .filter(source => source.expected
            ? !source.scored || source.missing !== 0 || source.duplicated !== 0
            : source.unexpected !== 0)
          .map(source => ({ device: receiver.device, surface: receiver.presentation, ...source })))
        // The gate judges the same markers per pair below, with looser limits where the run impairs a link.
        if (!gate) expect(defects, 'Every remote marker plays once, with no local or popout echo').toEqual([])
      }
      if (gate) {
        result.offLoopback!.iceServers = (await Promise.all(pages.map(page => page.evaluate(offLoopbackIceServers, LOOPBACK_HOSTS))))
          .reduce((sum, count) => sum + count, 0)
        result.gate = callGateVerdict({
          devices, speakers, impaired: [...new Set([...impairedDevices, ...starveDevices])],
          pairs: result.pairs ?? undefined, listening: result.listening?.receivers, markerDurationMs,
          offLoopback: result.offLoopback,
        })
        for (const { device, sources } of result.listening?.receivers ?? []) {
          for (const { source, settlingMissing, settlingScored } of sources) {
            if (settlingMissing) console.log(`[settling] ${workload}: ${source} -> ${device} lost ${settlingMissing} of ${settlingScored} markers in the first ${settleSeconds} s after the cut`)
          }
        }
        for (const failure of result.gate.failures) {
          console.log(`[gate] ${workload}: ${failure.sender ?? '-'} -> ${failure.receiver ?? '-'} ${failure.kind}: ${failure.detail}`)
        }
        expect(result.gate.failures, 'Every pair that should hear each other can').toEqual([])
      }
      if (result.presentations) {
        const samples = result.presentations
        expect(samples.length, 'At least two presentation readings').toBeGreaterThan(1)
        const faults = samples.flatMap(({ receivers, elapsedMs }, i) =>
          receivers.flatMap((frames, j) => presentationFaults(j + 1, frames, samples[i - 1]?.receivers[j])
            .map(fault => ({ ...fault, elapsedMs }))))
        expect(faults, 'Each remote screen advances independently at every sample').toEqual([])
      }
      if (result.presentationPause) {
        const { startedAtMs, resumedAtMs } = result.presentationPause
        expect(startedAtMs, 'Synthetic presentation pause started').not.toBeNull()
        expect(resumedAtMs, 'Synthetic presentation resumed during collection').not.toBeNull()
        expect(resumedAtMs! - startedAtMs!).toBeGreaterThanOrEqual(presentationPauseMs)
      }
    } catch (error) {
      // Avoid publishing Playwright errors containing room URLs or identities.
      result.failure = error instanceof Error ? error.name : 'UnknownError'
      if (joinPage) {
        const countOnFailure = traceInvitations && fixtureOnly && result.joins.at(-1)?.stage === 'open-invite'
          ? countFixtureInvitations() : null
        const arrivalOutcome = joinPage.evaluate(() => {
          const retry = document.getElementById('retryArrival')
          if (!retry?.getClientRects().length) return null
          return document.getElementById('arrivalTitle')?.textContent === 'The invite link could not be loaded'
            ? 'invite-unavailable' as const
            : 'retry-available' as const
        }).catch(() => null)
        if (hasCall) result.mediaFailure = await mediaFailureSnapshot(pages.slice(0, result.joins.length))
        result.arrivalOutcome = await arrivalOutcome
        result.fixtureInvitationCountOnFailure = await countOnFailure
      }
      throw error
    } finally {
      try {
        if (result.listening) result.listening.loopbackStunResponses = listeningStun?.responses() ?? 0
        const directory = info.outputPath('performance')
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const file = path.join(directory, 'baseline.json')
        const invitationReads = traceInvitations ? targets.filter(target => target.presentation === 'primary')
          .map(({ device, monitor }) => ({ device: device + 1, reads: monitor.invitationReads })) : undefined
        await writeFile(file, JSON.stringify({ ...result, fleetwing, invitationReads, endedAt: new Date().toISOString(),
          measurementElapsedMs: measurementStarted === undefined ? null : (measurementEnded ?? Date.now()) - measurementStarted,
          loadAverageAtEnd: os.loadavg(),
        }, null, 2) + '\n', { mode: 0o600 })
        await info.attach('performance-baseline', { path: file, contentType: 'application/json' })
      } finally {
        await seedAgent?.leave().catch(() => {})
        await Promise.allSettled(contexts.map(context => context.close()))
        await Promise.allSettled(browsers.slice(1).map(local => local.close()))
        await listeningStun?.close()
      }
    }
  })
}
