// No physical capture or hardware output. Actual WebRTC Opus and VP8.
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { Event as NostrEvent } from 'nostr-tools/pure'
import { parseGroupEvent } from '../src/group-grants.js'
import { RtpRelayHandoff, type RtpEndpointBinding } from '../app/src/forwarded-rtp-handoff.js'
import { KithmootNodeError, nodeTurnCredentials } from '../src/kithmoot-node.js'
import { nodeCallMember } from '../src/node-calls.js'
import { openNodeRtpPeer, prepareNodeRtpPeer } from '../app/src/forwarded-rtp-node.js'
import { openRtpSources, rtpSlotRole } from '../app/src/forwarded-rtp-sources.js'
import { playoutReport } from './rtp-stage.sample.js'
import { prepareRtpOffer } from '../app/src/forwarded-rtp-offer.js'
import type { RtpMediaRoles } from '../app/src/forwarded-rtp-audio.js'
import { followRtpGallery } from '../app/src/forwarded-rtp-gallery.js'
import { RtpViewer, type RtpViewSlot } from '../app/src/forwarded-rtp-viewer.js'

const worker = new Worker('/worker.js', { type: 'module' })
let pc: RTCPeerConnection, device: string, context: AudioContext
type Settings = { throughNode?: boolean; clockAudio?: boolean; traceAudio?: boolean; galleryLimit?: number; pairedTone: boolean; node: NodeRoomRecord; token: string; grant: NostrEvent }
let settings: Settings, lifetime: AbortController | undefined
let mediaRoles: RtpMediaRoles | undefined
let failure = false
let sources: Awaited<ReturnType<typeof openRtpSources>> | undefined
let capture: AbortController | undefined
let following: ReturnType<typeof followRtpGallery> | undefined
let observations = 0
let steadyStart = 0
const events: { ms: number; name: string }[] = []
function note(name: string) {
  if (steadyStart && events.length < 256) events.push({ ms: Math.round(performance.now() - steadyStart), name })
}
let rotations = 0, refreshed = 0, phase = 'waiting'
declare global {
  interface Window {
    trialSelection?: (update: ReturnType<RtpViewer['page']>) => Promise<void>
    trialLateLogin?: (request: { body: string; authorization: string }) => Promise<number>
    trialCredentials?: (request: { body: string; authorization: string }) => Promise<RTCIceServer>
    trialRefresh?: () => Promise<RTCIceServer>
    /** The node's own HTTP interface, reached by way of the harness. */
    trialNode?: (request: { path: string; body: string; authorization: string }) => Promise<{ status: number; body: string }>
    trialKeeper?: (instruction: { action: string; value: unknown }) => Promise<boolean>
    trialRestart?: (offer: string) => Promise<{ answer: string; proof: string }>
  }
}
let reply: ((v: unknown) => void) | undefined
function stopFor(stage: string) {
  // This label is supplied by the test, never by an event or exception.
  return () => {
    if (!failure) console.error('RTP stopped ' + stage)
    fail()
  }
}
function fail() {
  if (!failure && window.trialRestart) console.error('RTP renewal ' + JSON.stringify({ phase, refreshed, rotations }))
  failure = true
  capture?.abort()
  lifetime?.abort()
  pc?.close()
  reply?.('failed')
}
const links: RTCRtpTransceiver[] = []
let handoff: RtpRelayHandoff | undefined
let binding: RtpEndpointBinding | undefined
let prepared: ReturnType<typeof prepareNodeRtpPeer> | undefined
let admitted: RtpEndpointBinding | undefined
let awaitingPictures: RtpEndpointBinding | undefined
let negotiation: Awaited<ReturnType<typeof prepareRtpOffer>> | undefined
let transportCount = 0
let retired: Promise<void> | undefined
function retire(keep = false) {
  mediaRoles = undefined
  admitted = undefined
  awaitingPictures = undefined
  prepared = undefined
  negotiation = undefined
  capture?.abort()
  sources = undefined
  if (!keep) {
    lifetime?.abort()
    pc?.close()
    handoff = undefined
  }
  for (const track of generated.values()) track.stop()
  for (const stop of clean.splice(0)) stop()
  const ended = context?.close() ?? Promise.resolve()
  if (keep && binding && lifetime && !handoff) {
    handoff = new RtpRelayHandoff(pc, binding, lifetime.signal, fail)
    retired = Promise.all([ended, handoff.detach()]).then(() => {}).catch(fail)
  } else {
    retired = ended
    if (keep) fail()
  }
  binding = undefined
}
worker.onmessage = e => {
  if (e.data === 'handoff') return retire(true)
  if (e.data === 'revoked') return retire()
  if (e.data === 'failed') return stopFor('worker refusal')()
  if (e.data?.update === 'keeper') {
    const done = (ok: boolean) => worker.postMessage({ method: 'keeper-done', arg: ok })
    return void window.trialKeeper!({ action: e.data.action, value: e.data.value }).then(done, () => done(false))
  }
  if (e.data?.update === 'trial-transform') {
    console.error('RTP transform ' + e.data.reason + ' slot ' + e.data.index)
    return
  }
  if (e.data?.update === 'media-roles') {
    if (!admitted || e.data.digest !== admitted.digest || failure) return stopFor('role mismatch')()
    mediaRoles = e.data.roles
    try {
      if (viewer && mediaRoles) monitor(mediaRoles)
      void sources?.recheck().catch(stopFor('capture recheck'))
    } catch { stopFor('monitor')() }
    return
  }
  reply?.(e.data)
}
worker.onerror = worker.onmessageerror = stopFor('worker event')

// A scheduled login can overlap a media sample. The worker uses a
// single reply slot, so serialize requests without delaying transforms.
let available = Promise.resolve()
function rpc(method: string, arg?: unknown) {
  const next = available.then(() => request(method, arg))
  available = next.then(() => {}, () => {})
  return next
}
async function request(method: string, arg?: unknown) {
  if (failure || reply) throw Error('Unavailable transform worker')
  const result = await new Promise(resolve => {
    const timer = setTimeout(stopFor('worker timeout'), 12000)
    reply = data => { clearTimeout(timer); resolve(data) }
    worker.postMessage({ method, arg })
  })
  reply = undefined
  if (failure) throw Error('Transform worker failed during ' + method)
  return result
}
const slots: RtpViewSlot[] = []
const generated = new Map<number, MediaStreamTrack>()
const clean: (() => void)[] = []
const displays = new Map<number, HTMLVideoElement>()
const pictures = new Map<number, { last: number; longest: number; end: number }>()
const probes = new Map<number, AudioWorkletNode>()
const meters = new Map<number, AnalyserNode>()
const transmitters = new Map<number, (active: boolean) => void>()
let pairedTone = false
const starts = new Map<number, number>()
const restarts = new Map<number, number>()
let generationHz = 0
const tone = (index: number, next = 0) => generationHz + 375 + index * 75 + ((restarts.get(index) ?? 0) + next) * 1875
const painters = new Map<number, number>()
const chart = (i: number) => 'Row ' + i + '    0123456789    ABCDEFGHIJKLM    sample text at 17px'

// Compare against each publisher's original synthetic glyphs. Rendering
// the expectation at the receiver compares platform fonts instead of VP8.
// Only this generated test pattern is shared across the fixture.
const references: Record<number, string> = {}
function mask(image: HTMLVideoElement | HTMLCanvasElement) {
  const canvas = document.createElement('canvas')
  canvas.width = 600
  canvas.height = 24
  const paint = canvas.getContext('2d')!
  paint.drawImage(image, 20, 72, 600, 24, 0, 0, 600, 24)
  const data = paint.getImageData(0, 0, 600, 24).data
  let pixels = ''
  for (let i = 1; i < data.length; i += 4) pixels += data[i] < 145 ? '1' : '0'
  return pixels
}

function chartScore(tile: HTMLVideoElement, want: string) {
  if (tile.readyState < 2 || tile.videoWidth !== 1280 || tile.videoHeight !== 720 || !want) return 0
  const got = mask(tile)
  let intersection = 0, union = 0
  for (let i = 0; i < got.length; i++) {
    if (got[i] === '1' || want[i] === '1') union++
    if (got[i] === '1' && want[i] === '1') intersection++
  }
  return union ? intersection / union : 0
}

function source(index: number) {
  const slot = slots[index]
  if (slot.video) {
    const canvas = document.createElement('canvas')
    canvas.width = slot.screen ? 1280 : 320
    canvas.height = slot.screen ? 720 : 180
    const paint = canvas.getContext('2d')!
    const replacement = index in references
    let n = 0
    function draw() {
      paint.fillStyle = slot.screen ? '#eff4ed' : 'hsl(' + (index * 47 % 360) + ',55%,45%)'
      paint.fillRect(0, 0, canvas.width, canvas.height)
      paint.fillStyle = slot.screen ? '#143034' : '#fff'
      paint.font = '24px monospace'
      paint.fillText('Source ' + index + '  Frame ' + n, 10, 40)
      if (slot.screen) {
        paint.font = '17px monospace'
        // Keep text clear of the motion probe at x >= 660, including on
        // replacement. The probe must never see stationary glyphs there.
        for (let i = 0; i < 24; i++) {
          const row = replacement ? 'Sheet ' + index + '  ' + i + '    9876543210    ZYXWVUTSRQPON    new sheet 17px' : chart(i)
          paint.fillText(row, 30, 90 + i * 24, 600)
        }
      }
      paint.fillStyle = '#ff5731'
      const left = slot.screen ? 660 : 10
      paint.fillRect(left + n++ * 9 % (canvas.width - left - 40), 56, 32, canvas.height - 80)
    }
    draw()
    if (slot.screen) references[index] = mask(canvas)
    const timer = window.setInterval(draw, 80)
    painters.set(index, timer)
    clean.push(() => clearInterval(timer))
    const track = (canvas as HTMLCanvasElement & { captureStream(rate: number): MediaStream }).captureStream(12).getVideoTracks()[0]
    if (slot.screen) track.contentHint = 'detail'
    return track
  }
  // Leave the WebRTC audio clock running while the source is removed.
  // A different marker after restart distinguishes fresh input from a backlog.
  const gain = context.createGain(), dest = context.createMediaStreamDestination()
  gain.gain.value = .08
  gain.connect(dest)
  const oscillators: OscillatorNode[] = []
  const setInput = (active: boolean) => {
    for (const oscillator of oscillators.splice(0)) {
      oscillator.disconnect()
      oscillator.stop()
    }
    if (!active) return
    const frequencies = [tone(index)]
    // A second, quieter reference on this one restart tests whether a
    // receiver has fresh sound before it can also resolve the upper tone.
    if (pairedTone && tone(index) === 4275) frequencies.push(1725)
    for (const hz of frequencies) {
      const oscillator = context.createOscillator()
      oscillator.frequency.value = hz
      const level = context.createGain()
      level.gain.value = hz === 1725 ? .5 : 1
      oscillator.connect(level).connect(gain)
      oscillator.start()
      oscillators.push(oscillator)
    }
  }
  transmitters.set(index, setInput)
  setInput(true)
  clean.push(() => { setInput(false); gain.disconnect() })
  const track = dest.stream.getAudioTracks()[0]
  if (slot.screen) track.contentHint = 'music'
  return track
}

// Independent muted observer. It retains only sample counters over the
// transition. Retiring a group disconnects the input with the other sinks.
let observer: { audio: AudioContext; probe: AudioWorkletNode; index: number; since: number } | undefined
function observe(index: number, stream: MediaStream) {
  if (!observer || observer.index !== index) return
  const input = observer.audio.createMediaStreamSource(stream)
  input.connect(observer.probe)
  clean.push(() => input.disconnect())
}
async function readObserver(reset: boolean) {
  if (!observer) throw Error('Missing listener')
  const { probe, since } = observer
  const result = await new Promise<{ samples: number; longestMs: number; quiet: number }>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Missing listener observation')), 1500)
    probe.port.onmessage = e => { clearTimeout(timer); resolve(e.data) }
    probe.port.postMessage(reset ? 'reset' : 'report')
  })
  const now = performance.now()
  if (reset) observer.since = now
  return { renderMs: Math.round(result.samples / 48), wallMs: Math.round(now - since),
    signalMs: Math.round((result.samples - result.quiet) / 48), quietMs: result.longestMs }
}

function sink(index: number, track: MediaStreamTrack, camera?: AbortSignal) {
  const stream = new MediaStream([track])
  if (slots[index].video) {
    const tile = document.createElement('video')
    tile.muted = true
    tile.width = 200
    tile.playsInline = true
    tile.srcObject = stream
    document.body.appendChild(tile)
    displays.set(index, tile)
    // Do not reveal a cached frame on a newly visible receiver.
    if (camera) tile.style.visibility = 'hidden'
    const timing = { last: 0, longest: 0, end: 0 }
    pictures.set(index, timing)
    function present(now: number) {
      if (camera?.aborted) return
      if (camera && timing.last) tile.style.visibility = 'visible'
      if (timing.last && now - timing.last > timing.longest) {
        timing.longest = now - timing.last
        timing.end = Math.round(now - steadyStart)
      }
      timing.last = now
      callback = tile.requestVideoFrameCallback(present)
    }
    let callback = tile.requestVideoFrameCallback(present)
    const detach = () => {
      tile.cancelVideoFrameCallback(callback)
      tile.srcObject = null
      tile.remove()
      if (displays.get(index) === tile) {
        displays.delete(index)
        pictures.delete(index)
      }
    }
    if (camera) camera.addEventListener('abort', detach, { once: true })
    else clean.push(detach)
    void tile.play().catch(() => { if (!camera?.aborted && tile.isConnected) stopFor('video playback')() })
  } else {
    observe(index, stream)
    // Chrome needs a media element to pull the incoming WebRTC stream.
    const el = document.createElement('audio')
    el.muted = true
    el.srcObject = stream
    void el.play().catch(stopFor('audio playback'))
    const input = context.createMediaStreamSource(stream)
    const meter = context.createAnalyser(), silent = context.createGain()
    silent.gain.value = 0
    meter.fftSize = 2048
    meter.smoothingTimeConstant = 0
    input.connect(meter).connect(silent).connect(context.destination)
    const probe = new AudioWorkletNode(context, 'tone-continuity')
    input.connect(probe).connect(context.destination)
    probes.set(index, probe)
    clean.push(() => { probe.port.close(); probe.disconnect() })
    meters.set(index, meter)
    clean.push(() => { input.disconnect(); el.srcObject = null })
  }
}

// Queue a real, independently signed renewal while admitted. The request
// stays in this page until the node acknowledges the revocation.
let deliverLogin: (() => Promise<boolean>) | undefined
async function queueLogin() {
  const { node, token, grant } = settings
  const parsed = parseGroupEvent(grant)
  if (deliverLogin || !window.trialLateLogin || !parsed.ok || parsed.parsed.type !== 'grant')
    throw Error('Unavailable removal check')
  const value = parsed.parsed
  let queued!: () => void, release!: () => void
  const ready = new Promise<void>(resolve => { queued = resolve })
  const withdrawn = new Promise<void>(resolve => { release = resolve })
  const outcome = nodeTurnCredentials(node, {
    state: 'active', grant: value, offer: { v: 1, endpoint: node.origin, token, expiresAt: value.expiration },
  }, { pubkey: device, signEvent: event => rpc('login', event) as Promise<NostrEvent> }, {
    async fetcher(url, init) {
      const authorization = new Headers(init?.headers).get('Authorization')
      if (url !== node.origin + '/v1/credentials' || init?.body !== JSON.stringify({ grant: token }) || !authorization)
        throw Error('Unexpected queued login')
      queued()
      await withdrawn
      init.signal?.throwIfAborted()
      const status = await window.trialLateLogin!({ body: String(init.body), authorization })
      return new Response(null, { status })
    },
  }).then(() => false, error => error instanceof KithmootNodeError && error.status === 403)
  if (!await Promise.race([ready.then(() => true), outcome.then(() => false)])) throw Error('Unsent login check')
  deliverLogin = () => { release(); return outcome }
  return true
}

// The product's requests, signed by this device. Only the last hop to the
// node's loopback listener belongs to the harness.
function place(at: Pick<RtpEndpointBinding, 'digest' | 'label'>) {
  return nodeCallMember(settings.node, { pubkey: device, signEvent: event => rpc('node-request', event) as Promise<NostrEvent> }, at, {
    signal: lifetime?.signal,
    fetcher: (async (url: string, init: RequestInit) => {
      init.signal?.throwIfAborted()
      const { status, body } = await window.trialNode!({ path: new URL(url).pathname, body: String(init.body),
        authorization: new Headers(init.headers).get('Authorization')! })
      init.signal?.throwIfAborted()
      return new Response(body, { status, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch,
  })
}
async function enter(ice: RTCIceServer & { grant: NostrEvent }) {
  const from = performance.now(), at = binding ?? await rpc('binding') as RtpEndpointBinding
  const { sdp } = await offer(prepared ? null : ice), offered = performance.now()
  const { answer, proof } = await place(at).offer(sdp), answered = performance.now()
  const trial = (window as unknown as { trial: { answer(value: unknown): Promise<unknown> } }).trial
  await trial.answer({ answer: { type: 'answer', sdp: answer }, proof })
  const connected = performance.now()
  const { sequence, ids } = await start()
  await place(at).select(sequence, ids)
  return { offerMs: Math.round(offered - from), answerMs: Math.round(answered - offered),
    connectMs: Math.round(connected - answered), selectMs: Math.round(performance.now() - connected) }
}

// Test-only mapping. Run the actual node grant, request signature, login
// validation and peer factory. Reach the paired node only via loopback.
function pinnedPeer(ice: RTCIceServer & { grant?: NostrEvent }, binding: RtpEndpointBinding, prepare: true): ReturnType<typeof prepareNodeRtpPeer>
function pinnedPeer(ice: RTCIceServer & { grant?: NostrEvent }, binding: RtpEndpointBinding): Promise<RTCPeerConnection>
function pinnedPeer(ice: RTCIceServer & { grant?: NostrEvent }, binding: RtpEndpointBinding, prepare = false) {
  const { node, token } = settings
  const paired = node.origin === 'https://node.example'
  if (paired !== !!window.trialCredentials || paired !== !!ice.grant) throw Error('Unexpected node issuer')
  const grant = ice.grant ?? settings.grant
  const parsed = parseGroupEvent(grant)
  if (!parsed.ok || parsed.parsed.type !== 'grant') throw Error('Missing device grant')
  const value = parsed.parsed
  const address = String(ice.urls)
  const match = /^turn:127\.0\.0\.1:\d+\?transport=(tcp|udp)$/.exec(address)
  const relay = node.turnUrls.find(u => u.startsWith('turn:') && u.endsWith('?transport=' + match?.[1]))
  if (!match || !relay || (!paired && (!ice.username || !ice.credential))) throw Error('Missing local TURN')
  const mapped = (config?: RTCConfiguration) => {
    const server = config?.iceServers?.[0]
    if (!supplied || config?.iceTransportPolicy !== 'relay' || config.iceServers?.length !== 1 ||
        !server || JSON.stringify(server.urls) !== JSON.stringify([relay]) || server.username !== ice.username ||
        server.credential !== ice.credential || ice.urls !== address) throw Error('Unexpected node configuration')
    return { ...config, iceServers: [{ ...server, urls: [address] }] }
  }
  let supplied = false
  const owner = lifetime = new AbortController()
  const identity = { pubkey: device, signEvent: (event: import('../src/identity.js').UnsignedEvent) =>
    rpc('login', event) as Promise<NostrEvent> }
  const access: Parameters<typeof openNodeRtpPeer>[2] = async () => ({
    state: 'active', grant: value, offer: { v: 1, endpoint: node.origin, token, expiresAt: value.expiration },
  })
  const handle = { signal: owner.signal, retire: () => { owner.abort(); stopFor('node transport')() } }
  const config: Parameters<typeof openNodeRtpPeer>[4] = {
    // A remote test browser can reach the node only over its approved
    // TCP route. Preserve the entire signed room and original login.
    ...(paired && match[1] === 'tcp' && { requiredTurnUrl: relay }),
    rotation: (window.trialRestart || window.trialNode) && {
      ...binding, current: () => lifetime === owner ? admitted : undefined,
      exchange: offer => window.trialNode ? place(admitted!).offer(offer) : window.trialRestart!(offer),
      proven: () => { rotations++; note('selected') },
      progress: stage => { phase = stage; note(stage) },
    },
    async fetcher(url, init) {
      if (url !== node.origin + '/v1/credentials' || init?.body !== JSON.stringify({ grant: token }) ||
          !new Headers(init.headers).has('Authorization')) throw Error('Unexpected credential request')
      if (paired) {
        if ((supplied && !window.trialNode) || !window.trialCredentials) throw Error('Unexpected paired renewal')
        if (supplied) { refreshed++; note('refreshed') }
        const issued = await window.trialCredentials({ body: String(init.body), authorization: new Headers(init.headers).get('Authorization')! })
        ice = { urls: address, username: issued.username, credential: issued.credential }
        supplied = true
        return Response.json(issued)
      }
      if (supplied) {
        if (!window.trialRefresh) throw Error('Unexpected rotation')
        const fresh = await window.trialRefresh()
        if (!fresh.username || fresh.username === ice.username || !fresh.credential || fresh.urls !== address)
          throw Error('Missing fresh fixture login')
        ice = fresh
        refreshed++
        note('refreshed')
      }
      const expiresAt = Number(ice.username!.split(':')[0])
      supplied = true
      return Response.json({ urls: [relay], username: ice.username, credential: ice.credential, expiresAt,
        accessExpiresAt: value.expiration })
    },
    PeerConnection: class extends RTCPeerConnection {
      constructor(config?: RTCConfiguration) { super(mapped(config)) }
      setConfiguration(config: RTCConfiguration) { super.setConfiguration(mapped(config)) }
    },
  }
  return prepare ? prepareNodeRtpPeer(node, identity, access, handle, binding.digest, config)
    : openNodeRtpPeer(node, identity, access, handle, config)
}

// Keep the generated test graph running on an explicit silent output
// without requesting an audio device or opening system playback.
function silentContext() {
  const options = { sampleRate: 48000, sinkId: { type: 'none' } }
  return new AudioContext(options)
}

async function offer(ice: RTCIceServer | null) {
  context = silentContext()
  await context.resume()
  await context.audioWorklet.addModule('/silence.js')
  if (!prepared) binding = await rpc('binding') as RtpEndpointBinding
  if (!binding) throw Error('Missing signed decision')
  if (handoff) {
    if (ice || prepared) throw Error('Unexpected second login')
  } else {
    if (prepared) {
      if (ice) throw Error('Unexpected duplicate preparation')
      const claim = prepared
      prepared = undefined
      pc = await claim(() => rpc('grantedDigest') as Promise<string | undefined>)
      if (pc.getConfiguration().iceCandidatePoolSize !== 1) throw Error('Missing relay preparation')
    } else {
      if (!ice) throw Error('Missing initial login')
      pc = await pinnedPeer(ice, binding)
    }
    transportCount++
    pc.addEventListener('iceconnectionstatechange', () => note(pc.iceConnectionState))
  }
  const owner = binding
  const active = lifetime
  if (!active || negotiation) throw Error('Unexpected relay negotiation')
  negotiation = await prepareRtpOffer(pc, slots, {
    binding: owner, worker, handoff, localChart: true, signal: active.signal,
    grantedDigest: () => rpc('grantedDigest') as Promise<string | undefined>,
    current: () => owner === binding && lifetime === active && !failure,
    retire: fail,
    installed: async () => (await rpc('counts') as { installed: boolean }[]).map(row => row.installed),
    authenticate: request => rpc('authenticate', request) as Promise<boolean>,
  })
  links.splice(0, links.length, ...negotiation.links)
  return negotiation.offer
}

async function publish(index: number, active = true) {
  if (!admitted || !sources || !slots[index].local || failure) throw Error('Unauthorised publication')
  const role = rtpSlotRole(slots[index])
  if (!active) {
    await sources.stop(role)
    clearInterval(painters.get(index))
    painters.delete(index)
    transmitters.get(index)?.(false)
    transmitters.delete(index)
    generated.delete(index)
    return
  }
  const track = source(index)
  generated.set(index, track)
  await sources.start(role, track)
}

function monitor(roles: RtpMediaRoles) {
  viewer!.presentations(roles.screens, sink)
  viewer!.monitorRoom(roles, new Map(slots.filter(s => !s.local && !s.video).map(s => [s.id, 1])))
}
async function start(micOnly = false) {
  const group = admitted
  if (!group || failure || sources) throw Error('Missing confirmed audience')
  const roles = mediaRoles = await rpc('media-roles') as RtpMediaRoles
  if (!roles.microphoneOwner || !roles.monitorOwner || admitted !== group || failure)
    throw Error('Missing test device roles')
  capture = new AbortController()
  sources = await openRtpSources(pc, slots, links, {
    signal: capture.signal, current: () => admitted === group && !failure, retire: stopFor('capture'),
    async presence(live) {
      const result = await rpc('capture', { live, digest: group.digest }) as true | { stopped: string }
      if (result !== true) throw Error('Inactive source generation during advert (' + result?.stopped + ')')
    },
    allows: (role, track) => (role !== 'mic' || !!mediaRoles?.microphoneOwner) && slots.some((s, i) => s.local && rtpSlotRole(s) === role && generated.get(i) === track),
  })
  viewer = new RtpViewer(slots, links, settings.galleryLimit ?? 9, capture.signal, sink)
  monitor(mediaRoles)
  const selection = viewer.page(viewer.cameraPage(0).ids)
  for (const [i, slot] of slots.entries()) {
    // The receiver stays disabled until the room advert declares it live.
    // Attach the meter first so it also observes starts after a delayed join.
    if (slot.local || slot.video) continue
    sink(i, links[i].receiver.track)
  }
  if (micOnly) {
    const index = slots.findIndex(s => s.local && rtpSlotRole(s) === 'mic')
    if (index < 0 || group.serial !== 2) throw Error('Expected a replacement microphone')
    await publish(index)
    if (admitted === group) awaitingPictures = group
  } else await startTracks(group, false)
  if (failure || admitted !== group || capture.signal.aborted) throw Error('Retired gallery')
  return selection
}

async function startTracks(group: RtpEndpointBinding, picturesOnly: boolean) {
  await Promise.all(slots.flatMap((s, i) => s.local && (picturesOnly ? s.video : rtpSlotRole(s) !== 'screen-audio')
    ? [publish(i)] : []))
  if (failure || admitted !== group || !capture || capture.signal.aborted) throw Error('Retired publisher')
  const sound = slots.findIndex(s => s.local && rtpSlotRole(s) === 'screen-audio')
  if (sound >= 0) await publish(sound)
  if (failure || admitted !== group || capture.signal.aborted) throw Error('Retired publisher')
}

function marker(i: number) {
  const meter = meters.get(i)
  if (!meter) return { audible: false, quiet: false }
  const bins = new Float32Array(meter.frequencyBinCount)
  meter.getFloatFrequencyData(bins)
  const peak = Math.max(...bins)
  const detected = bins.indexOf(peak) * context.sampleRate / meter.fftSize
  const bin = Math.round(1725 * meter.fftSize / context.sampleRate)
  const low = Math.max(bins[bin - 1], bins[bin], bins[bin + 1]) > -55
  // Diagnostic deltas for this generated tone only. Never emit samples.
  const offsetHz = Math.round(detected - tone(i))
  return { quiet: peak < -55, low, offsetHz, audible: peak > -55 && Math.abs(detected - tone(i)) < 35 }
}

let viewer: RtpViewer | undefined

async function audioFeedback() {
  const stats = await pc.getStats()
  const totals = [...stats.values()].filter(s => s.type === 'inbound-rtp' && s.kind === 'audio')
    .map(s => [s.mid, s.totalSamplesReceived, s.concealedSamples])
  if (totals.length !== probes.size || !viewer) throw Error('Missing audio feedback')
  return { update: viewer.sample(stats) ?? null, totals }
}

function displayed(tile?: HTMLVideoElement) {
  const q = tile?.getVideoPlaybackQuality()
  return q && tile?.style.visibility !== 'hidden' ? q.totalVideoFrames - q.droppedVideoFrames : 0
}

// A short poll while sources come up. The controller still takes a
// complete WebRTC sample and checks the same markers before measuring.
// Keep the browser's raw reports inside this synthetic endpoint. Only
// export differences from the same stream in one approved generation.
async function soundReading() {
  const peer = pc, group = capture
  const [stats, counts] = await Promise.all([peer.getStats(),
    rpc('counts') as Promise<{ frames: number; rejected: number; gapMs: number }[]>])
  if (!group || group !== capture || peer !== pc || group.signal.aborted || peer.connectionState !== 'connected')
    throw Error('Inactive audio window')
  const audio = [...stats.values()].filter(r => r.kind === 'audio')
  const rows = slots.map(({ local, video }, i) => {
    if (video) return null
    const found = audio.filter(r => r.type === (local ? 'outbound-rtp' : 'inbound-rtp') && r.mid === links[i].mid)
    if (!links[i].mid || found.length !== 1) throw Error('Ambiguous audio window')
    return { stat: found[0], count: counts[i] }
  })
  return { group, peer, rows }
}

let initialSound: Awaited<ReturnType<typeof soundReading>> | undefined
async function beginSoundWindow() {
  if (initialSound) throw Error('Duplicate audio window')
  initialSound = await soundReading()
  await rpc('sound-begin')
}

async function endSoundWindow() {
  const before = initialSound
  initialSound = undefined
  const after = await soundReading()
  const cost = await rpc('sound-end') as Record<string, number>
  if (!before || before.group !== after.group || before.peer !== after.peer || after.group.signal.aborted)
    throw Error('Changed audio approval')
  const tracks = after.rows.map((row, i) => {
    if (!row) return null
    const first = before.rows[i]
    if (!first || row.stat.id !== first.stat.id || row.stat.ssrc !== first.stat.ssrc ||
        !(row.stat.timestamp > first.stat.timestamp)) throw Error('Replaced audio source')
    const delta = (key: string) => {
      if (!Number.isSafeInteger(row.stat[key]) || !Number.isSafeInteger(first.stat[key]))
        throw Error('Missing sound counter ' + key)
      return row.stat[key] - first.stat[key]
    }
    const local = slots[i].local
    const record = { local, ms: row.stat.timestamp - first.stat.timestamp,
      packets: delta(local ? 'packetsSent' : 'packetsReceived'),
      frames: row.count.frames - first.count.frames, rejected: row.count.rejected - first.count.rejected }
    if (local) return record
    return { ...record, audible: marker(i).audible, lost: delta('packetsLost'), discarded: delta('packetsDiscarded'),
      samples: delta('totalSamplesReceived'), concealed: delta('concealedSamples'), emitted: delta('jitterBufferEmittedCount'),
      jitterMs: 1000 * row.stat.jitter, gapMs: row.count.gapMs }
  })
  return { tracks, ...cost }
}

async function playback() {
  const counts = await rpc('counts') as { frames: number }[]
  const media = slots.map((slot, i) => {
    const frames = counts[i].frames
    if (!slot.video) return { frames, audible: marker(i).audible }
    const tile = displays.get(i)
    return { frames, visible: displayed(tile), attached: !!tile?.srcObject }
  })
  return { media }
}

let lastPair: string | undefined, observation = 0
async function sample(proof = false) {
  const peer = pc, group = capture
  const verified = proof && group ? await playoutReport(peer, group.signal) : undefined
  if (proof && (!verified || peer !== pc || group !== capture || group?.signal.aborted))
    throw Error('Missing active relay at playout')
  if (verified?.retries) console.warn('RTP confirmed ' + verified.retries)
  const counts = await rpc('counts') as { frames: number; rejected: number }[]
  const stats = verified?.stats ?? await pc.getStats()
  if (proof && (peer !== pc || group !== capture || group?.signal.aborted || pc.connectionState !== 'connected'))
    throw Error('Retired relay at playout')
  // One WebRTC report can cover the entire room. Keep the first
  // inbound entry for each MID, as the per-slot lookup did.
  const inbound = new Map<string, RTCInboundRtpStreamStats>()
  const transports = []
  for (const row of stats.values()) {
    if (row.type === 'transport') transports.push(row)
    if (row.type === 'inbound-rtp' && !inbound.has(row.mid)) inbound.set(row.mid, row)
  }
  const pair = transports.length === 1 ? stats.get(transports[0].selectedCandidatePairId) : undefined
  const relay = pair?.type === 'candidate-pair' && pair.state === 'succeeded' &&
    stats.get(pair.localCandidateId)?.type === 'local-candidate' && stats.get(pair.remoteCandidateId)?.type === 'remote-candidate' &&
    [pair.localCandidateId, pair.remoteCandidateId].every(id => stats.get(id)?.candidateType === 'relay')
  const media = slots.map((slot, i) => {
    if (viewer && slot.video && !slot.screen && !slot.local &&
        links[i].receiver.track.enabled !== viewer.visible(slot.id))
      throw Error('Camera receiver disagrees with the current gallery')
    const tile = displays.get(i)
    const { audible, quiet, offsetHz } = marker(i)
    const mid = links[i].mid
    const rx = slot.local || mid === null ? undefined : inbound.get(mid)
    const timing = pictures.get(i)
    const now = performance.now()
    const pictureGapMs = timing && Math.round(Math.max(timing.longest, now - timing.last))
    const pictureEndMs = timing && (now - timing.last > timing.longest ? Math.round(now - steadyStart) : timing.end)
    return { ...counts[i], lost: rx?.packetsLost, concealed: rx?.concealedSamples, total: rx?.totalSamplesReceived,
      decoded: rx?.framesDecoded, keys: rx?.keyFramesDecoded, audible, quiet, ...(!slot.video && !slot.local && !audible && { offsetHz }), pictureGapMs, pictureEndMs,
      attached: !!tile?.srcObject, visible: displayed(tile), width: tile?.videoWidth }
  })
  // A selected pair is not sufficient evidence of current consent.
  const consent = pair && { state: pair.state, sent: pair.requestsSent, responses: pair.responsesReceived,
    received: pair.requestsReceived, replied: pair.responsesSent, consentRequests: pair.consentRequestsSent }
  // A failed proof can reflect a missing report, a non-relay route
  // or a check still in progress. Never send candidate IDs or URLs.
  const unconfirmed = !relay ? {
    transports: transports.length, ice: pc.iceConnectionState, pair: pair?.type === 'candidate-pair',
    localRelay: stats.get(pair?.localCandidateId)?.candidateType === 'relay',
    remoteRelay: stats.get(pair?.remoteCandidateId)?.candidateType === 'relay',
  } : undefined
  // Compare only within this process. Keep even the opaque stats
  // identifiers out of diagnostic messages.
  const key = JSON.stringify([pair?.id, pair?.localCandidateId, pair?.remoteCandidateId])
  if (unconfirmed && observation++ < 3) console.warn('RTP route ' + JSON.stringify({
    ms: Math.round(performance.now()), ...unconfirmed, consent, sameSelection: key === lastPair,
  }))
  lastPair = key
  return { state: pc.connectionState, relay, consent, unconfirmed, relayProtocol: pair && stats.get(pair.localCandidateId)?.relayProtocol, media,
    ...(settings.traceAudio && { at: performance.timeOrigin + performance.now() }) }
}

// Sample once on either side of a generated sound replacement. The
// receiver can keep concealing silence while its source is stopped.
// Compare only a single inbound stream and export deltas, never IDs.
async function soundCounters(index: number) {
  const link = links[index]
  const rows = [...(await link.receiver.getStats()).values()].filter(
    s => s.type === 'inbound-rtp' && s.kind === 'audio' && s.mid === link.mid)
  if (rows.length !== 1 || slots[index].local || slots[index].video) throw Error('Missing sound counters')
  return rows[0]
}
const baseline = new Map<number, Awaited<ReturnType<typeof soundCounters>>>()
async function soundProgress(index: number) {
  const prev = baseline.get(index)
  baseline.delete(index)
  const next = await soundCounters(index)
  if (!prev || prev.id !== next.id || prev.ssrc !== next.ssrc) throw Error('Changed sound receiver')
  function delta(key: string) {
    const d = next[key] - prev[key]
    return Number.isFinite(d) && d >= 0 ? d : undefined
  }
  const emitted = delta('jitterBufferEmittedCount')
  function averageMs(key: string) {
    const d = delta(key)
    if (emitted && d !== undefined) return Math.round(d * 1000 / emitted)
  }
  return {
    intervalMs: Math.round(next.timestamp - prev.timestamp), packets: delta('packetsReceived'),
    lost: delta('packetsLost'), discarded: delta('packetsDiscarded'),
    samples: delta('totalSamplesReceived'), concealed: delta('concealedSamples'),
    silent: delta('silentConcealedSamples'), emitted, inserted: delta('insertedSamplesForDeceleration'),
    removed: delta('removedSamplesForAcceleration'), bufferMs: averageMs('jitterBufferDelay'),
    targetMs: averageMs('jitterBufferTargetDelay'), minimumMs: averageMs('jitterBufferMinimumDelay'),
  }
}

async function freshMarker({ index, other }: { index: number; other: number }) {
  const start = performance.now()
  let lowMs: number | undefined, signalMs: number | undefined, toneMs: number | undefined
  while (performance.now() - start < 2500) {
    const result = marker(index)
    const ms = Math.round(performance.now() - start)
    if (!result.quiet) signalMs ??= ms
    if (result.audible) toneMs ??= ms
    if (pairedTone && tone(index) === 4275 && result.low) lowMs ??= ms
    if (result.audible && marker(other).audible) return { signalMs, toneMs, lowMs, bothMs: ms }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw Error('No fresh audio marker')
}

Object.assign(window, { trial: {
  beginSoundWindow, endSoundWindow,
  device: () => rpc('device'),
  timeline: () => events,
  audioTrace: () => rpc('audio-trace'),
  rotation: () => ({ rotations, refreshed, failure }),
  async identity(options: Settings) {
    settings = options
    pairedTone = options.pairedTone
    const member = await rpc('identity', options) as { device: string }
    device = member.device
    return member
  },
  async slide({ index, active }: { index: number; active: boolean }) {
    const slot = slots[index]
    if (!slot.video || !slot.screen) throw Error('Unexpected presentation slot')
    if (slot.local) {
      const old = generated.get(index)
      await publish(index, active)
      if (!active) {
        transmitters.get(index - 1)?.(false)
        transmitters.delete(index - 1)
      }
      return active || (old?.readyState === 'ended' && !links[index].sender.track &&
        generated.get(index - 1)?.readyState === 'ended' && !links[index - 1].sender.track)
    }
    throw Error('Only a presenter can change capture')
  },
  async freshSlide({ index, reference }: { index: number; reference: string }) {
    const start = performance.now()
    while (performance.now() - start < 2000) {
      const tile = displays.get(index)
      if (tile?.srcObject && tile.style.visibility === 'visible') {
        const score = chartScore(tile, reference)
        if (score >= .9) return Math.floor(score * 1000) / 1000
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw Error('Missing fresh presentation')
  },
  probeStart: (index: number) => rpc('probe-start', { index, hz: tone(index, 1) }),
  probeStop: (index: number) => rpc('probe-stop', starts.get(index)),
  monitorOwner: (active: boolean) => rpc('monitor', active),
  audioFeedback,
  follow() {
    if (!viewer || !capture || !window.trialSelection || following) throw Error('Missing gallery controls')
    const current = pc
    observations = 0
    following = followRtpGallery(viewer, {
      signal: capture.signal,
      stats() { observations++; return current.getStats() },
      select: window.trialSelection, selectMs: 2000,
      retire: fail,
    })
  },
  finishFeedback() {
    if (!following || failure) throw Error('Inactive gallery controls')
    following.stop()
    following = undefined
    return observations
  },
  cameraPage: (choice: string[] | { index: number; size: number; pin?: string }) => {
    const ids = Array.isArray(choice) ? choice : viewer!.cameraPage(choice.index, choice.size, choice.pin).ids
    return following ? following.page(ids) : viewer!.page(ids)
  },
  present: () => rpc('present'),
  recover: (key: number[]) => rpc('recover', key),
  remove: (arg: { key: number[]; participant: string }) => rpc('remove', arg),
  removed: (participant: string) => rpc('removed', participant),
  queueLogin,
  async checkLogin() {
    const deliver = deliverLogin
    deliverLogin = undefined
    return deliver && await deliver()
  },
  async upload() {
    if (!sources || failure) throw Error('Missing publisher')
    const stats = [...(await pc.getStats()).values()]
    const encoders = slots.flatMap((slot, i) => {
      if (!slot.local) return []
      const sender = links[i].sender
      const { active, maxBitrate, maxFramerate, scaleResolutionDownBy } = sender.getParameters().encodings[0]
      const sent = stats.find(row => row.type === 'outbound-rtp' && row.mid === links[i].mid)
      const report = sent && stats.find(row => row.type === 'remote-inbound-rtp' && row.localId === sent.id)
      return [[rtpSlotRole(slot), { active, maxBitrate, maxFramerate, scaleResolutionDownBy, lost: report?.packetsLost }]]
    })
    return Object.fromEntries(encoders)
  },
  async incoming() {
    const stats = await pc.getStats()
    const received = [...stats.values()].filter(s => s.type === 'inbound-rtp')
      .map(s => [s.mid, s.packetsReceived]).sort()
    return { received, transports: transportCount, state: pc.connectionState, closed: pc.signalingState === 'closed' }
  },
  depart: () => rpc('depart'),
  transports: () => transportCount,
  prepare: () => rpc('prepare'),
  retired: () => !!retired && (handoff ? handoff.state === 'empty' : pc.connectionState === 'closed') && context.state === 'closed' &&
    [...generated.values()].every(track => track.readyState === 'ended') &&
    !displays.size && !pictures.size,
  async arm(index: number) {
    if (slots[index].local || slots[index].screen || slots[index].video) throw Error('Expected a remote mic')
    if (!observer) {
      const audio = silentContext()
      await audio.resume()
      await audio.audioWorklet.addModule('/silence.js')
      const probe = new AudioWorkletNode(audio, 'tone-continuity')
      probe.connect(audio.destination)
      observer = { audio, probe, index, since: performance.now() }
      observe(index, new MediaStream([links[index].receiver.track]))
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    const prior = await readObserver(true)
    if (observer.index !== index || prior.signalMs < 100 || !marker(index).audible)
      throw Error('Missing original microphone')
    return true
  },
  outage: () => readObserver(false),
  async next(options: { call: string; serial: number; removed?: boolean }) {
    if (failure || !retired) throw Error('Previous media is still active')
    await retired
    retired = undefined
    viewer = undefined
    slots.length = 0
    for (const map of [starts, restarts, painters, generated, displays, pictures, probes, meters, transmitters]) map.clear()
    for (const k of Object.keys(references)) delete references[Number(k)]
    // A buffered tone from the previous call cannot satisfy the marker.
    generationHz = (options.serial - 1) * 750
    return rpc('next', options)
  },
  inviteMeeting: (args: { key: number[]; devices: string[] }) => rpc('inviteMeeting', args),
  approveMeeting: (key: number[]) => rpc('approveMeeting', { key }),
  renewMeeting: (key: number[]) => rpc('renewMeeting', { key }),
  staleMeeting: (key: number[]) => rpc('staleMeeting', { key }),
  request: (args: { presenter: boolean }) => rpc('request', args),
  roster: () => rpc('roster'),
  declarations: () => rpc('declarations'),
  distribute: (wraps: NostrEvent[]) => rpc('distribute', wraps),
  async layout() {
    slots.push(...await rpc('layout') as typeof slots)
    return slots.length
  },
  async prepareRelay(ice: RTCIceServer & { grant: NostrEvent }) {
    if (binding || prepared || handoff || admitted || negotiation || !slots.length || !lifetime?.signal.aborted ||
        pc.signalingState !== 'closed' || context.state !== 'closed') throw Error('Previous generation still active')
    const decision = await rpc('binding') as RtpEndpointBinding
    if (!ice.grant || decision.serial < 2 || !decision.epoch || decision.device !== device ||
        decision.nodeId !== settings.node.event.id) throw Error('Unexpected preparation')
    if (await rpc('grantedDigest') && !(await rpc('status') as { automatic: boolean }).automatic)
      throw Error('Unexpected completed manual publication')
    binding = decision
    prepared = pinnedPeer(ice, decision, true)
    return true
  },
  publish: () => rpc('publish'), status: () => rpc('status'),
  offer, enter,
  async answer({ answer, proof }: { answer: RTCSessionDescriptionInit; proof: string }) {
    const operation = negotiation
    if (!operation) throw Error('Missing private offer')
    negotiation = undefined
    const resamples = await operation.apply(answer, proof)
    if (!binding || lifetime?.signal.aborted) throw Error('Retired during negotiation')
    admitted = binding
    handoff = undefined
    return resamples
  },
  start,
  async startPictures(digest: string) {
    const group = awaitingPictures
    if (!group || group !== admitted || failure || group.digest !== digest || !capture || capture.signal.aborted)
      throw Error('Missing current microphone generation')
    awaitingPictures = undefined
    await startTracks(group, true)
  },
  adverts: () => rpc('adverts'),
  async startSoundSample(index: number) {
    baseline.set(index, await soundCounters(index))
  },
  endSoundSample: soundProgress,
  async armArrival(index: number) {
    baseline.set(index, await soundCounters(index))
    return rpc('arm-arrival', index)
  },
  async arrival(index: number) {
    const firstSignedMs = await rpc('arrival', { index, since: starts.get(index) })
    return { firstSignedMs, playback: await soundProgress(index) }
  },
  change({ index, active, other }: { index: number; active: boolean; other?: number }) {
    if (active) restarts.set(index, (restarts.get(index) ?? 0) + 1)
    if (slots[index].local) {
      if (slots[index].video || !links[index].sender.transform || failure) throw Error('Missing audio source')
      if (active) {
        if (links[index].sender.track || generated.get(index)?.readyState === 'live') throw Error('Still sending audio')
        starts.set(index, performance.timeOrigin + performance.now())
        return publish(index)
      }
      // Exercise the capture controller. Disconnecting a test oscillator
      // on a live sender leaves the microphone authorised and attached.
      const old = generated.get(index)
      return publish(index, false).then(() => {
        if (old?.readyState !== 'ended' || links[index].sender.track) throw Error('Audio capture still active')
      })
    } else if (active && other !== undefined) {
      starts.set(index, performance.timeOrigin + performance.now())
      return freshMarker({ index, other })
    }
  },
  async continuity(method: string) {
    if (method === 'reset') {
      steadyStart = performance.now()
      events.length = 0
      await rpc('reset')
      for (const timing of pictures.values()) { timing.last = performance.now(); timing.longest = timing.end = 0 }
    }
    return Promise.all([...probes.entries()].map(([index, probe]) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Missing audio worklet report')), 1500)
      probe.port.onmessage = e => { clearTimeout(timer); resolve({ index, ...e.data }) }
      probe.port.postMessage(method)
    })))
  },
  references: () => references,
  charts: (want: Record<number, string>) => [...displays.entries()].flatMap(([i, tile]) =>
    slots[i].screen ? [chartScore(tile, want[i])] : []),
  // A page change only needs picture counters until the next full
  // sound, route and visibility check. Never send media or track IDs.
  galleryFrames: () => slots.map((slot, i) => slot.video ? displayed(displays.get(i)) : 0),
  sample, confirmedSample: () => sample(true), playback, async close() {
    const ok = await rpc('withdraw')
    await retired
    if (observer) {
      observer.probe.port.close()
      observer.probe.disconnect()
      await observer.audio.close()
      observer = undefined
    }
    worker.terminate()
    return ok && pc.connectionState === 'closed'
  },
} })
