// Local-only trial of one signed WebRTC upload per publication. The operator
// handles ciphertext and the directions of the negotiated slots, never grants.
import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { createInterface } from 'node:readline'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { RtpSubscriptions, RtpCameraBudget } from '../dist/src/realtime/rtp-gallery.js'
import { chromium, _electron } from '@playwright/test'
import { build } from 'esbuild'
import { MediaStreamTrack, RTCPeerConnection } from 'werift'

const host = '127.0.0.1'
// A second host may supply the last browser over private loopback-only
// port forwards. Only this browser needs the TURN/TCP client transport.
const split = process.env.RTP_SPLIT_CLIENT && JSON.parse(process.env.RTP_SPLIT_CLIENT)
if (split) {
  assert(/^ws:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9_-]+$/.test(split.browser))
  const ports = [split.turn, split.signal, split.web]
  assert(new Set(ports).size === 3 && ports.every(n => Number.isInteger(n) && n >= 1024 && n <= 65535))
}
const binary = process.env.E2E_SPRY_RELAY_BINARY ?? ''
assert(isAbsolute(binary), 'Set E2E_SPRY_RELAY_BINARY to the local spry-turn executable')
const size = Number(process.env.RTP_CLIENTS ?? 3)
assert([3, 4, 6].includes(size))
const hex = n => randomBytes(n).toString('hex')
const seconds = Number(process.env.RTP_SECONDS ?? 8)
assert(Number.isSafeInteger(seconds) && seconds >= 3 && seconds <= 120)
const maxWait = 15000
const children = [], pages = [], peers = [], stops = []
const desktop = process.env.RTP_ELECTRON_BINARY
const pairedTone = process.env.RTP_DUAL_TONE === '1'
const impair = process.env.RTP_IMPAIR_VIEWER === '1'
let browser, remoteBrowser, electron, electronVersion, profile
function child(exe, args, env) {
  const proc = spawn(exe, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = once(proc, 'close')
  children.push(async () => {
    proc.stdin.end()
    if (exe === process.execPath) proc.kill('SIGTERM')
    const kill = setTimeout(() => proc.kill('SIGKILL'), 3000)
    try { await closed } finally { clearTimeout(kill) }
  })
  return proc
}
async function spry() {
  const env = { SPRY_TURN_SECRET: hex(32) }
  const proc = child(binary, ['serve', '--listen', host + ':' + (split?.turn ?? 0), '--allow-loopback-peers', '--exit-on-stdin-close',
    '--realm', 'rtp.test'], env)
  const [line] = await once(createInterface({ input: proc.stderr }), 'line', { signal: AbortSignal.timeout(6000) })
  const port = /ready \(UDP\/TCP 127\.0\.0\.1:(\d+)\)/.exec(String(line))?.[1]
  assert(port, 'Local Spry did not start')
  return (label, tcp = false) => ({
    urls: 'turn:' + host + ':' + port + '?transport=' + (tcp ? 'tcp' : 'udp'),
    ...JSON.parse(execFileSync(binary, ['credential', '--ttl', '600', '--label', label], { env, encoding: 'utf8' })),
  })
}
function relayOnly(description) {
  const candidates = description.sdp.split(/\r?\n/).filter(l => l.startsWith('a=candidate:'))
  assert(candidates.length && candidates.every(c => c.includes(' typ relay')), 'Expected exclusively relay candidates')
  return { type: description.type, sdp: description.sdp }
}

async function answer(offer, ice, index, slots) {
  const pc = new RTCPeerConnection({ iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle', iceUseIpv6: false,
    iceServers: [{ urls: 'stun:127.0.0.1:9' }, ice] })
  peers[index] = pc
  await pc.setRemoteDescription(relayOnly(offer))
  const transceivers = pc.getTransceivers()
  assert.equal(transceivers.length, slots.length)
  for (const [i, t] of transceivers.entries()) {
    const { owner, video } = slots[i]
    const direction = owner === index ? 'recvonly' : 'sendonly'
    assert.equal(t.kind, video ? 'video' : 'audio')
    assert.equal(t.offerDirection, direction)
    t.setDirection(direction)
    if (direction === 'sendonly') await t.sender.replaceTrack(new MediaStreamTrack({ kind: t.kind }))
  }
  await pc.setLocalDescription(await pc.createAnswer())
  return relayOnly(pc.localDescription)
}

function route(slots, subscriptions) {
  return slots.map(({ owner, video }, i) => {
    const inbound = peers[owner].getTransceivers()[i].receiver
    const state = { last: 0, gap: 0, input: 0, omitFor: -1, omitted: 0, requests: 0, copies: peers.map(() => 0) }
    let ssrc, requested = -Infinity
    function keyframe() {
      if (!video || ssrc === undefined || performance.now() - requested < 200) return
      state.requests++
      requested = performance.now()
      void inbound.sendRtcpPLI(ssrc).catch(() => {})
    }
    const outputs = peers.map((pc, index) => {
      if (index === owner) return
      const out = pc.getTransceivers()[i].sender
      if (video) stops.push(out.onPictureLossIndication.subscribe(keyframe))
      return out.track
    })
    stops.push(inbound.track.onReceiveRtp.subscribe(packet => {
      const now = performance.now()
      if (state.last) state.gap = Math.max(state.gap, now - state.last)
      state.last = now
      state.input++
      ssrc = packet.header.ssrc
      for (const [index, output] of outputs.entries()) {
        if (!output || !subscriptions[index].allows(slots[i].id)) continue
        // Controlled fault only on the generated first microphone and
        // only for the chosen viewer during the impairment phase.
        if (index === state.omitFor && state.input % 10 < 2) { state.omitted++; continue }
        // Werift rewrites the header in place for each receiver. Never reuse
        // a sibling's header or pass the publisher's extension metadata on.
        const copy = packet.clone()
        copy.header.extensions = []
        copy.header.extension = false
        output.writeRtp(copy)
        state.copies[index]++
      }
    }))
    return { state, keyframe }
  })
}
const call = (page, method, arg) => page.evaluate(({ method, arg }) => window.trial[method](arg), { method, arg })
const all = (method, arg) => Promise.all(pages.map(page => call(page, method, arg)))
async function until(method, ok, label) {
  const start = performance.now()
  for (;;) {
    const snapshot = await all(method)
    if (ok(snapshot)) return snapshot
    if (performance.now() - start > maxWait) {
      console.error(JSON.stringify(snapshot))
      throw Error('Timed out waiting for ' + label)
    }
    await delay(method === 'sample' ? 40 : 100)
  }
}

execFileSync(process.execPath, ['scripts/check-fleetwing.mjs'])
const wasm = await readFile('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm')
const assets = new Map([['/', ['text/html', '<!doctype html><script type="module" src="/browser.js"></script>']],
  ['/silence.js', ['text/javascript', await readFile('test/rtp-silence.worklet.js')]],
  ['/fleetwing.wasm', ['application/wasm', wasm]]])
for (const module of ['browser', 'worker']) {
  const bundle = await build({ entryPoints: ['test/rtp-stage.' + module + '.ts'], bundle: true, format: 'esm', write: false })
  assets.set('/' + module + '.js', ['text/javascript', bundle.outputFiles[0].contents])
}
const http = createServer((req, res) => {
  const asset = assets.get(req.url)
  if (!asset) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': asset[0], 'cache-control': 'no-store' }).end(asset[1])
})

try {
  const login = await spry()
  const signalling = child(process.execPath, ['test/ws-relay.mjs'], { RELAY_HOST: host, RELAY_PORT: String(split?.signal ?? 0), RELAY_OK_DELAY_MS: '0' })
  const [line] = await once(createInterface({ input: signalling.stdout }), 'line', { signal: AbortSignal.timeout(5000) })
  const url = String(line).trim().split(' ').pop()
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+$/)
  http.listen(split?.web ?? 0, host)
  await once(http, 'listening')
  browser = await chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
  const origin = 'http://' + host + ':' + http.address().port
  for (let i = 0; i < size; i++) {
    let page
    if (i === 0 && desktop) {
      assert(isAbsolute(desktop))
      profile = await mkdtemp(join(tmpdir(), 'kithmoot-rtp-profile-'))
      electron = await _electron.launch({ executablePath: desktop, args: ['--user-data-dir=' + profile],
        env: { HOME: profile, TMPDIR: profile, KITHMOOT_RTP_FIXTURE_ORIGIN: origin }, timeout: 12000 })
      electronVersion = await electron.evaluate(({ app }) => app.isPackaged && process.versions.electron)
      assert(electronVersion)
      page = await electron.firstWindow()
      await page.waitForURL(origin + '/')
    } else {
      if (split && i === size - 1) {
        remoteBrowser = await chromium.connect(split.browser, { timeout: 8000 })
        assert.equal(remoteBrowser.version(), browser.version())
        page = await remoteBrowser.newPage()
      } else page = await browser.newPage()
      await page.goto(origin)
    }
    page.on('pageerror', e => console.error('Browser failure', e.message))
    await page.waitForFunction(() => !!window.trial, undefined, { timeout: 8000 })
    pages.push(page)
  }
  const callId = hex(16)
  const joined = await all('identity', { url, invitation: hex(32), call: callId, pairedTone })
  await until('present', counts => counts.every(n => n === size), 'current room roster')
  const sources = await Promise.all(pages.map((page, i) => call(page, 'describe', i < 2)))
  const { room, epoch } = joined[0]
  assert(joined.every(m => m.room === room && m.epoch === epoch))
  const members = joined.map(({ participant, device, sid, join }, i) => {
    const tracks = {}
    for (const source of sources[i]) {
      tracks[source.role] = source.video.id
      tracks[source.role === 'camera' ? 'mic' : 'screen-audio'] = source.audio.id
    }
    return { participant, device, sid, join, profile: 'signed-rtp-v1', tracks }
  })
  const audience = { room, call: callId, epoch, generation: hex(16), members, operator: hex(32) }
  const slots = sources.flatMap((list, owner) => list.flatMap(s => [false, true].map(video => ({ owner, video, screen: s.role === 'screen', id: (video ? s.video : s.audio).id }))))
  await all('listen', { audience, sources })
  await all('publish')
  await until('status', values => values.every(v => v.accepted === size - 1 && !v.rejected), 'addressed grants')
  const answers = await Promise.all(pages.map(async (page, i) =>
    answer(await call(page, 'offer', login('browser-' + i, !!split && i === size - 1)), login('operator-' + i), i, slots)))
  const cameras = slots.flatMap((slot, i) => slot.video && !slot.screen ? [i] : [])
  const subscriptions = pages.map((_, index) => {
    const gate = new RtpSubscriptions(sources.filter((_, i) => i !== index).flat(), size - 1)
    assert(gate.select(1, cameras.filter(i => slots[i].owner !== index).map(i => slots[i].id)))
    return gate
  })
  const routes = route(slots, subscriptions)
  await Promise.all(pages.map((page, i) => call(page, 'answer', answers[i])))
  await until('sample', values => values.every(v => v.relay && v.state === 'connected'), 'browser relay pairs')
  for (const pc of peers) {
    const pair = pc.iceTransports[0].getSelectedCandidatePair()
    assert(pair && [pair.local, pair.remote].every(c => c.candidate.includes(' typ relay')), 'Missing operator relay pair')
  }
  assert(peers.every(pc => pc.connectionState === 'connected'))
  await all('start')
  const ready = (state, client) => state.media.every((m, i) => m.frames &&
    (slots[i].owner === client || (slots[i].video ? m.visible > 0 : m.audible)))
  const start = await until('sample', values => {
    for (const [client, row] of values.entries()) for (const [i, value] of row.media.entries()) {
      if (slots[i].video && slots[i].owner !== client && value.frames > 3 && !value.visible) routes[i].keyframe()
    }
    return values.every(ready)
  }, 'signed audio and pictures')
  await all('continuity', 'reset')
  for (const r of routes) r.state.gap = 0
  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()
  await delay(seconds * 1000)
  loop.disable()
  const checks = (await all('continuity', 'report')).flatMap((rows, client) => rows.map(r => ({ ...r, client })))
  const end = await all('sample')
  const timings = checks.map(({ index, client, longestMs }) => {
    const m = end[client].media[index], previous = start[client].media[index]
    return { index, client, sourceGapMs: end[slots[index].owner].media[index].gapMs,
      operatorGapMs: Math.round(routes[index].state.gap), listenerGapMs: m.gapMs, longestMs,
      lost: m.lost - previous.lost, concealed: m.concealed - previous.concealed }
  })
  const peak = key => Math.max(...timings.map(t => t[key]))
  const gaps = { source: peak('sourceGapMs'), operator: peak('operatorGapMs'), listener: peak('listenerGapMs'),
    operatorLoop: Math.round(loop.max / 1e6) }

  assert.equal(checks.length, slots.length / 2 * (size - 1))
  const longestQuietMs = Math.max(...checks.map(c => c.longestMs))
  const minRenderMs = Math.round(Math.min(...checks.map(c => c.samples)) / 48)
  assert(minRenderMs >= seconds * 950 && longestQuietMs <= 150,
    'Audio discontinuity ' + JSON.stringify({ minRenderMs, longestQuietMs, gaps, timings }))
  const relayProtocols = end.map(row => row.relayProtocol)
  assert.deepEqual(relayProtocols, pages.map((_, i) => split && i === size - 1 ? 'tcp' : 'udp'))
  let maxPictureGapMs = 0
  for (const [client, row] of end.entries()) {
    assert(row.relay && row.state === 'connected')
    for (const [i, m] of row.media.entries()) {
      assert.equal(m.rejected, 0)
      assert(m.frames > start[client].media[i].frames, 'No signed frame progress')
      if (client === slots[i].owner) continue
      if (slots[i].video) {
        maxPictureGapMs = Math.max(maxPictureGapMs, m.pictureGapMs)
        assert(m.visible > start[client].media[i].visible, 'Picture stalled')
        if (slots[i].screen) assert.equal(m.width, 1280, 'Presentation resolution dropped')
      }
      else assert(m.audible, 'Missing audio marker')
    }
  }
  if (maxPictureGapMs > 500) console.error(JSON.stringify({ pictures: end.flatMap((row, client) =>
    row.media.flatMap((m, i) => !slots[i].video || slots[i].owner === client ? [] :
      [{ i, client, gap: m.pictureGapMs, received: m.gapMs, sent: end[slots[i].owner].media[i].gapMs, atMs: end[slots[i].owner].media[i].atMs,
        operator: Math.round(routes[i].state.gap), lost: m.lost - start[client].media[i].lost,
        visible: m.visible - start[client].media[i].visible, keys: m.keys, decoded: m.decoded }])) }))
  assert(maxPictureGapMs <= 500, 'Picture stalled for ' + maxPictureGapMs + ' ms')
  const references = Object.assign({}, ...await all('references'))
  assert.equal(Object.keys(references).length, 2)
  const scores = (await all('charts', references)).flat()
  assert.equal(scores.length, 2 * (size - 1))
  const minChartScore = Math.floor(Math.min(...scores) * 1000) / 1000
  assert(minChartScore >= .9, 'Text chart overlap below 90%: ' + minChartScore)
  const traffic = routes.map(({ state }, i) => {
    assert(state.input > 0 && state.copies.every((n, j) => n === (slots[i].owner === j ? 0 : state.input)))
    return state.input
  })
  // Change only one viewer's page. Verify suppression at the forwarder,
  // recovery on decoded pictures, and continuous sound across changes.
  const pageStart = await all('sample')
  const steps = []
  const mark = step => steps.push({ step, ms: Math.round(performance.now() - pagingAt) })
  const pagingAt = performance.now()
  await all('continuity', 'reset')
  loop.reset()
  loop.enable()
  for (const r of routes) { r.state.gap = 0; r.state.last = 0 }
  const viewer = size - 1, gate = subscriptions[viewer]
  const remote = cameras.filter(i => slots[i].owner !== viewer)
  const pageSize = Math.min(4, remote.length - 1)
  const pagesSeen = [], recoveryMs = []
  let seq = 1
  async function show(selected) {
    mark('cameras-' + selected.length)
    const ids = selected.map(i => slots[i].id)
    const newlyVisible = selected.filter(i => !gate.allows(slots[i].id))
    const before = await all('sample')
    assert(gate.select(++seq, ids))
    assert(!gate.select(seq - 1, []))
    const copies = routes.map(r => r.state.copies.slice())
    const at = performance.now()
    for (const i of newlyVisible) routes[i].keyframe()
    if (newlyVisible.length) {
      await until('sample', rows => newlyVisible.every(i => {
        routes[i].keyframe()
        return rows[viewer].media[i].visible >= before[viewer].media[i].visible + 3
      }), 'page recovery')
      const elapsed = Math.round(performance.now() - at)
      assert(elapsed <= 2000, 'Page recovery took ' + elapsed + ' ms')
      recoveryMs.push(elapsed)
    }
    await delay(650)
    const after = await all('sample')
    for (const [i, { owner, video }] of slots.entries()) {
      for (const [client, row] of after.entries()) {
        if (owner === client) continue
        const hidden = client === viewer && remote.includes(i) && !selected.includes(i)
        if (hidden) {
          assert.equal(routes[i].state.copies[client], copies[i][client])
          continue
        }
        assert(routes[i].state.copies[client] > copies[i][client])
        const m = row.media[i]
        if (video) assert(m.visible > before[client].media[i].visible, 'Visible video stalled during page change')
        else assert(m.audible, 'Audio missing during page change')
      }
    }
    pagesSeen.push(selected.length)
  }
  const first = remote.slice(0, pageSize)
  await show(first)
  for (let i = pageSize; i < remote.length; i += pageSize) await show(remote.slice(i, i + pageSize))
  await show(first)

  let impairment
  if (impair) {
    const mic = routes[0].state
    const start = (await call(pages[viewer], 'sample')).media[0]
    const updates = []
    const ids = first.map(i => slots[i].id)
    async function feedback() {
      const next = await call(pages[viewer], 'audioFeedback', ids)
      if (next === null) return
      assert.deepEqual(next, ids.slice(0, next.length))
      await show(first.slice(0, next.length))
      updates.push(next.length)
    }
    await feedback()
    mark('loss-start')
    mic.omitFor = viewer
    try {
      for (let i = 0; i < 8 && updates.at(-1) !== 0; i++) {
        await delay(1000)
        await feedback()
      }
    } finally { mic.omitFor = -1; mark('loss-end') }
    const cut = (await call(pages[viewer], 'sample')).media[0]
    assert(mic.omitted > 0 && cut.concealed > start.concealed, 'Missing audio concealment')
    assert.deepEqual(updates, pageSize === 1 ? [0] : [1, 0], 'Missing audio-first camera reductions')
    for (let i = 0; i < pageSize * 5 + 6 && updates.at(-1) !== pageSize; i++) {
      await delay(1000)
      await feedback()
    }
    assert.equal(updates.at(-1), pageSize, 'Camera page did not recover')
    impairment = { packetsOmitted: mic.omitted, reportedLost: cut.lost - start.lost,
      concealedSamples: cut.concealed - start.concealed, updates }
  } else {
    // Feed a synthetic concealment trace to one viewer. The subscription
    // changes, media and playout observations use the real WebRTC path.
    const budget = new RtpCameraBudget(pageSize)
    let totalSamplesReceived = 0, concealedSamples = 0
    async function report(missed) {
      totalSamplesReceived += 48000
      concealedSamples += missed * 960
      if (budget.sample(new Map([['mic', { totalSamplesReceived, concealedSamples }]]))) {
        const visible = budget.visible(first.map(i => slots[i].id))
        await show(first.filter(i => visible.includes(slots[i].id)))
      }
    }
    await report(0)
    for (let i = 0; i < (pageSize > 1 ? 4 : 2); i++) await report(6)
    assert.equal(pagesSeen.at(-1), 0)
    for (let i = 0; i < pageSize * 5; i++) await report(0)
    assert.equal(pagesSeen.at(-1), pageSize)
  }
  const pageAudio = (await all('continuity', 'report')).flatMap((rows, client) => rows.map(r => ({ ...r, client })))
  loop.disable()
  const pageOperatorLoopMs = Math.round(loop.max / 1e6)
  assert.equal(pageAudio.length, checks.length)
  const pageQuietMs = Math.max(...pageAudio.map(a => a.longestMs))
  const pageRenderMs = Math.round(Math.min(...pageAudio.map(a => a.samples)) / 48)
  const pageWallMs = Math.round(performance.now() - pagingAt)
  if (pageQuietMs > 150 || pageRenderMs < pageWallMs * .95) {
    const after = await all('sample')
    const failed = pageAudio.filter(a => a.longestMs > 150 || a.samples / 48 < pageWallMs * .95)
      .map(({ index, client, longestMs, endMs }) => {
        const m = after[client].media[index], prev = pageStart[client].media[index]
        return { index, client, longestMs, endMs, sourceGapMs: after[slots[index].owner].media[index].gapMs,
          operatorGapMs: Math.round(routes[index].state.gap), listenerGapMs: m.gapMs,
          lost: m.lost - prev.lost, concealed: m.concealed - prev.concealed }
      })
    assert.fail('Speech interruption while paging: ' + JSON.stringify({ pageQuietMs, pageRenderMs,
      pageWallMs, pageOperatorLoopMs, impairment, steps, failed }))
  }
  // Check stop/restart of share sound and voice independently on the
  // original transceivers. In-flight media may drain before silence.
  const recoveries = [], restartDetails = []
  for (const index of [2, 0]) {
    const other = index === 2 ? 0 : 2
    await all('change', { index, active: false })
    await until('sample', rows => rows.slice(1).every(r => r.media[index].quiet && r.media[other].audible), 'independent audio stop')
    await delay(250)
    assert((await all('sample')).slice(1).every(r => r.media[index].quiet && r.media[other].audible))
    loop.reset()
    loop.enable()
    const unmute = performance.now()
    await all('change', { index, active: true })
    const controlMs = Math.round(performance.now() - unmute)
    // Watch the decoded tones directly. Avoid polling getStats across the
    // entire room on every restart. Still time the full control round trip.
    const markersMs = await Promise.all(pages.slice(1).map(page => call(page, 'freshMarker', { index, other })))
    recoveries.push(Math.round(performance.now() - unmute))
    loop.disable()
    restartDetails.push({ controlMs, markersMs, operatorLoopMs: Math.round(loop.max / 1e6) })
  }
  assert(recoveries.every(ms => ms <= 500), 'Audio restart above 500 ms: ' + JSON.stringify({ recoveries, restartDetails }))
  assert((await all('sample')).every(r => r.relay && r.media.every(m => m.rejected === 0)))
  // Stop each presentation, including its own sound, independently. The
  // controller supplies the stop command and a test-only glyph reference.
  // No content matching is required in the actual signalling protocol.
  const replacements = []
  for (const [index, slot] of slots.entries()) {
    if (!slot.screen || !slot.video) continue
    const other = slots.findIndex((s, i) => i !== index && s.screen && s.video)
    const audio = index - 1
    const listeners = pages.filter((_, i) => i !== slot.owner)
    await all('continuity', 'reset')
    await all('change', { index: audio, active: false })
    assert((await all('slide', { index, active: false })).every(Boolean))
    await until('sample', rows => rows.every((r, i) => i === slot.owner || r.media[audio].quiet), 'share audio stop')
    await delay(250)
    const before = await all('sample')
    const packets = routes[index].state.input
    await delay(550)
    const after = await all('sample')
    assert.equal(routes[index].state.input, packets, 'Stopped presentation still uploading')
    for (const [i, row] of after.entries()) {
      if (i !== slot.owner) assert(row.media[audio].quiet)
      if (i !== slots[other].owner) {
        assert(row.media[other].visible > before[i].media[other].visible && row.media[other - 1].audible)
      }
    }
    const at = performance.now()
    await call(pages[slot.owner], 'slide', { index, active: true })
    const reference = (await call(pages[slot.owner], 'references'))[index]
    assert(reference && reference !== references[index])
    const refresh = setInterval(routes[index].keyframe, 220)
    let minScore
    try {
      routes[index].keyframe()
      minScore = Math.min(...await Promise.all(listeners.map(async page => {
        await call(page, 'slide', { index, active: true })
        return call(page, 'freshSlide', { index, reference })
      })))
    } finally { clearInterval(refresh) }
    const pictureMs = Math.round(performance.now() - at)
    assert(pictureMs <= 2000 && minScore >= .9, 'Presentation replacement missed target: ' + pictureMs)
    loop.reset()
    loop.enable()
    const restart = performance.now()
    await all('change', { index: audio, active: true })
    const controlMs = Math.round(performance.now() - restart)
    const mic = slots.findIndex(s => s.owner === slot.owner && !s.video && !s.screen)
    const markersMs = await Promise.all(listeners.map(page => call(page, 'freshMarker', { index: audio, other: mic })))
    const audioMs = Math.round(performance.now() - restart)
    loop.disable()
    const restartLoopMs = Math.round(loop.max / 1e6)
    const uninterrupted = (await all('continuity', 'report')).flat().filter(r => r.index !== audio)
    const quietMs = Math.max(...uninterrupted.map(r => r.longestMs))
    const result = { index, pictureMs, minScore, audioMs, quietMs, controlMs, markersMs, restartLoopMs }
    assert(audioMs <= 500 && quietMs <= 150, 'Presentation change affected sound: ' + JSON.stringify(result))
    replacements.push(result)
  }
  assert.equal(replacements.length, 2)
  assert((await all('sample')).every(r => r.relay && r.media.every(m => m.rejected === 0)))
  const atDeparture = performance.now()
  await call(pages.at(-1), 'depart')
  await until('retired', rows => rows.every(Boolean), 'revocation and playout teardown')
  const retirementMs = Math.round(performance.now() - atDeparture)
  for (const subscription of subscriptions) subscription.close()
  assert(subscriptions.every(s => slots.every(slot => !s.allows(slot.id))))
  assert((await all('close')).every(Boolean))
  console.log(JSON.stringify({ chromium: browser.version(), electron: electronVersion, sprySha256: createHash('sha256').update(await readFile(binary)).digest('hex'),
    clients: size, publications: slots.length, remoteDirections: slots.length * (size - 1), relayPairs: peers.length, relayProtocols,
    seconds, minRenderMs, longestQuietMs, gaps, maxPictureGapMs, minChartScore, pagesSeen, pageQuietMs, pageOperatorLoopMs, pageRenderMs, pageWallMs, impairment,
    incomingRtp: traffic, recoveryMs, audioRestartObservedMs: recoveries, restartDetails, keyframeRequests: routes.map(r => r.state.requests), withdrawn: size, retirementMs, replacements, pairedTone }))
} finally {
  for (const stop of stops) stop.unSubscribe()
  http.close()
  const closed = await Promise.allSettled([browser?.close(), remoteBrowser?.close(), electron?.close(), ...peers.map(p => p.close()), ...children.map(stop => stop())])
  if (profile) await rm(profile, { recursive: true, force: true })
  assert(closed.every(r => r.status === 'fulfilled'), 'Fixture cleanup failed')
}

// Werift can retain a delayed TURN refresh timer after all transports
// close. Do not leave a test process alive until the login expires.
await delay(150)
assert(!process.getActiveResourcesInfo().some(r => r === 'UDPWrap' || r === 'TCPServerWrap'), 'Open fixture socket')
process.exit(0)
