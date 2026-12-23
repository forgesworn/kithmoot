/// <reference path="../app/src/desktop.d.ts" />
// Generated media only. No OS camera, microphone or screen is captured here.
import { VIDEO_PAUSE_LEASE_MS } from '../src/realtime/audio-priority.js'
import { StageGrants } from './realtime-grants.js'
import { AudioFlight, ProducerCadence } from './realtime-flight.js'
import { datagramPublication } from '../src/realtime/wire.js'
import { RealtimeCallAdapter, planRealtimeSubscriptions, loadRealtimeRuntime, connectRealtimeService, newPublication, discoverRealtimeServices,
  createRealtimeAudioMixer, type RealtimePcmAudioMixer, type SourceBinding, type LocalSource, type TransportRuntime, type QueueFactory } from '../src/realtime/index.js'
import { BrowserShare } from '../app/src/browser-share.js'
import { createMeshTransport } from './realtime-mesh.js'
import { createOpusLoad } from './realtime-opus-load.js'
import { createRealtimeProcessingAudioContext } from '../src/realtime/audio-context.js'

let grants: StageGrants | undefined
let runtime: TransportRuntime, queueFactory: QueueFactory
let pool: InstanceType<TransportRuntime['RelayPool']>, session: InstanceType<TransportRuntime['RelaySwarmSession']>
let adapter: RealtimeCallAdapter | undefined, connection: Awaited<ReturnType<typeof connectRealtimeService>> | undefined
let local: LocalSource[] = [], received: { source: SourceBinding; video?: HTMLVideoElement; pauseUntil?: number }[] = []
let own: { stop(): void }[] = [], share: BrowserShare | undefined
let ice: { iceServers: RTCIceServer[]; iceTransportPolicy: RTCIceTransportPolicy }
let mixer: RealtimePcmAudioMixer, audioSink: HTMLAudioElement
let usePcmPlayout = false
let mesh: Awaited<ReturnType<typeof createMeshTransport>> | undefined
let lightPeerIndex: number | undefined
let opusLoad: Awaited<ReturnType<typeof createOpusLoad>> | undefined
let receiveAudioBatches: boolean | undefined
let audioBurstSize = 0, unrequestedDatagrams = 0
let otherClock = new Set<string>()
let pressureTimer: ReturnType<typeof setInterval> | undefined
const pressureAudio: Uint8Array[] = []
const arrivals = new Map<string, number>()
function delayStageAudio(enable: boolean) {
  const drain = () => { for (const bytes of pressureAudio.splice(0)) adapter!.receive(bytes) }
  clearInterval(pressureTimer)
  pressureTimer = enable ? setInterval(drain, 440) : undefined
  if (!enable) drain()
}
const incomingPictures = new Map<string, number>()
let requestedPage: Set<string> | undefined
async function selectCameras(indices: number[]) {
  const ids = indices.map(index => received[index]!.source.video!.id)
  for (const { source } of received) {
    if (source.role !== 'camera' || !source.video) continue
    if (ids.includes(source.video.id)) requestedPage!.add(source.video.id)
    else requestedPage!.delete(source.video.id)
  }
  return connection!.selectCameras(ids)
}
function stageProgress() {
  const at = incomingFlights?.length ? performance.timeOrigin + performance.now() : undefined
  const decoders = adapter!.snapshot().decoders
  return received.map(({ source }, index) => ({
    at, decodingVideo: decoders[index]!.videoDecoderActive,
    wire: source.video ? incomingPictures.get(source.video.id) ?? 0 : 0,
    rendered: decoders[index]!.pcmRender?.renderedSamples ?? 0,
    longGaps: decoders[index]!.pcmRender?.gapsOver150ms ?? 0,
    packets: source.video ? arrivals.get(source.video.id) ?? 0 : 0,
    video: decoders[index]!.videoFrames, audio: decoders[index]!.audioFrames,
    late: decoders[index]!.audioDecodeDrops?.late ?? 0,
    refused: decoders[index]!.audioDecodeDrops?.playoutQueue ?? 0,
    gaps: decoders[index]!.pcmRender?.gapSamples ?? 0,
  }))
}
let refusePcm = false
// Inject local playout pressure after Opus decode on one listener only.
// Keep every packet on time and all other worklet behaviour intact.
const pressureMixer: Pick<RealtimePcmAudioMixer, 'attachPcm'> = {
  async attachPcm(...args) {
    const input = await mixer.attachPcm(...args)
    let blocks = 0
    return { ...input, push(frames, copy) {
      if (refusePcm && ++blocks % 4 === 0) return false
      return input.push(frames, copy)
    } }
  },
}
let delayedAudio: Uint8Array[] | undefined
let dropEvery = 0, incoming = 0, injectedDrops = 0, outboundPaused = false
const errors: string[] = []
const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
const fromHex = (text: string) => Uint8Array.from(text.match(/../g)!, n => parseInt(n, 16))
function error(): void { errors.push('Realtime pipeline error') }
function binding(role: 'camera' | 'screen', audioOnly = false): SourceBinding {
  return { sender: session.pubkey, role, video: audioOnly ? undefined : newPublication(session.pubkey), audio: newPublication(session.pubkey) }
}
const publicationIds = (source: SourceBinding) => [source.video, source.audio].flatMap(publication => publication ? [publication.id] : [])
function markerChecksum(stamp: number): number {
  // CRC-8 over low/high timestamp bytes. Unlike a byte XOR, this also rejects
  // two flipped bits in the same column of the timestamp and check bytes.
  let check = 0xa5
  for (const byte of [stamp & 0xff, (stamp >>> 8) & 0xff]) {
    check ^= byte
    for (let bit = 0; bit < 8; bit++) check = ((check << 1) ^ (check & 0x80 ? 0x07 : 0)) & 0xff
  }
  return check
}
// Use the existing 50 ms camera callback to observe stage page scheduling.
// Retain only the longest interval ending in each sample, on this page's clock.
let cameraIntervalMs: number | undefined
function generatedPicture(index: number, audience: boolean): MediaStream {
  const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180
  const context = canvas.getContext('2d')!
  let frame = 0
  let previousPaint: number | undefined
  const paint = () => {
    if (audience || grants) {
      const now = performance.now()
      if (previousPaint !== undefined) cameraIntervalMs = Math.max(cameraIntervalMs ?? 0, Math.round(now - previousPaint))
      previousPaint = now
    }
    context.fillStyle = `hsl(${index * 43},70%,40%)`; context.fillRect(0, 0, 320, 180)
    context.fillStyle = '#ffffff'; context.fillRect((frame++ * 7) % 300, 10, 20, 15)
    context.fillStyle = '#000000'; context.fillText(String(index), 10, 80)
    if (audience) {
      // Read each camera's index and its complement after VP8, gallery
      // scaling and H.264. Solid hues alone can shift during conversion.
      const code = index | ((15 - index) << 4)
      for (let i = 0; i < 8; i++) {
        context.fillStyle = code & (1 << i) ? '#fff' : '#000'
        context.fillRect(40 + i * 30, 72, 30, 36)
      }
    }
    const stamp = Math.floor(Date.now() / 10) % 65536
    const marker = stamp | (markerChecksum(stamp) << 16)
    for (let bit = 0; bit < 24; bit++) { context.fillStyle = marker & (1 << bit) ? '#ffffff' : '#000000'; context.fillRect(bit * 12, 160, 10, 10) }
  }
  paint(); const timer = setInterval(paint, 50)
  const stream = canvas.captureStream(15)
  own.push({ stop: () => { clearInterval(timer); stream.getVideoTracks().forEach(track => track.stop()) } })
  return stream
}
function generated(index: number, audioOnly: boolean, audience: boolean): MediaStream {
  // This graph exports a tone track; only the listener's audio element needs
  // a speaker device. Duplicate hardware sinks exhaust headless output slots.
  const stream = audioOnly ? new MediaStream() : generatedPicture(index, audience)
  const audio = createRealtimeProcessingAudioContext()
  const oscillator = audio.createOscillator(), gain = audio.createGain(), destination = audio.createMediaStreamDestination()
  oscillator.frequency.value = 440 + index * 80; gain.gain.value = .1; oscillator.connect(gain); gain.connect(destination); oscillator.start()
  stream.addTrack(destination.stream.getAudioTracks()[0]!)
  own.push({ stop: () => { oscillator.stop(); stream.getAudioTracks().forEach(track => track.stop()); void audio.close() } })
  return stream
}
// Aggregate synthetic feedback only. Never retain the routes or the signed messages.
const pictureRequests = { messages: 0, publications: 0 }
async function boot(options: { signed?: boolean; base: string; relay: string; namespace: string; index: number; ice: typeof ice; audioOnly?: boolean; audience?: boolean;
  deferOutbound?: boolean; lightPeer?: boolean; receiveAudioBatches?: boolean; audioBurstSize?: number; audioPlayout?: string; maxSources?: number }) {
  const loaded = await loadRealtimeRuntime(new URL(options.base)); runtime = loaded.transport; queueFactory = loaded.queueFactory; ice = options.ice
  outboundPaused = options.deferOutbound ?? false
  receiveAudioBatches = options.receiveAudioBatches
  audioBurstSize = options.audioBurstSize ?? 0
  pool = new runtime.RelayPool([options.relay]); await pool.connect()
  if (options.signed) grants = new StageGrants(options.relay)
  session = new runtime.RelaySwarmSession({ pool, swarmId: options.namespace, secretKey: grants?.secret }); session.onSignal(event => { void event })
  const sendSignal = session.sendSignal.bind(session)
  session.sendSignal = (to, message) => {
    const result = sendSignal(to, message)
    if (message.type === 'live-video-pause' && Array.isArray(message.payload.paused)) {
      const until = performance.now() + VIDEO_PAUSE_LEASE_MS
      for (const row of received)
        row.pauseUntil = message.payload.paused.includes(row.source.video?.id) ? until : undefined
    }
    if (message.type === 'live-keyframe' || message.type === 'live-keyframes') {
      pictureRequests.messages++
      pictureRequests.publications += Array.isArray(message.payload.publications) ? message.payload.publications.length : 1
    }
    return result
  }
  session.start()
  if (options.lightPeer) {
    lightPeerIndex = options.index
    local.push({ ...binding('camera', true), stream: new MediaStream() })
    return describe()
  }
  usePcmPlayout = options.audioPlayout === 'pcm'
  mixer = await createRealtimeAudioMixer({ maxSources: options.maxSources,
    playout: options.audience && options.index === 1 ? 'programme' : 'interactive' })
  audioSink = document.createElement('audio'); audioSink.autoplay = true; audioSink.srcObject = mixer.stream
  document.body.append(audioSink); await audioSink.play()
  local.push({ ...binding('camera', options.audioOnly), stream: generated(options.index, options.audioOnly ?? false, !!options.audience) })
  return describe()
}
function describe(): SourceBinding[] { return local.map(({ stream: _stream, ...description }) => description) }
async function protectedShare(): Promise<void> {
  share = new BrowserShare(() => {})
  const stream = await share.start(true)
  local.push({ ...binding('screen'), stream })
}
let outgoing: AudioFlight[] | undefined, incomingFlights: AudioFlight[] | undefined
let producerCadence: Map<string, ProducerCadence> | undefined
async function begin(options: { audience?: boolean; producer?: boolean; trace?: { send: string[]; receive: string[] }; remote: SourceBinding[]; roomKey: string; operator?: string; visibleCameraIds?: string[]; pageable?: boolean; prioritiseAudio?: boolean; otherClock?: string[] }) {
  const roomKey = fromHex(options.roomKey)
  otherClock = new Set(options.otherClock)
  if (lightPeerIndex !== undefined) {
    const publication = local[0]?.audio
    const subscriptions = options.remote.flatMap(source => source.audio ? [source.audio] : [])
    if (!publication || !options.operator || subscriptions.length !== options.remote.length) throw new Error('Invalid forwarded Opus fixture')
    opusLoad = await createOpusLoad(lightPeerIndex, publication, subscriptions, roomKey)
    connection = await connectRealtimeService({ runtime, session, operator: options.operator, publications: [publication.id],
      subscriptions: subscriptions.map(source => source.id), ice, receiveAudioBatches, onDatagram: opusLoad.receive, timeoutMs: 30_000 })
    return
  }
  const plan = options.visibleCameraIds && planRealtimeSubscriptions(options.remote, new Set(options.visibleCameraIds))
  const remote = options.pageable ? options.remote : plan?.remote ?? options.remote
  const NativeDecoder = window.AudioDecoder
  if (options.trace?.send.length) outgoing = options.trace.send.map(id => new AudioFlight(id))
  if (options.trace?.receive.length || options.producer) {
    const probes = incomingFlights = options.trace?.receive.map(id => new AudioFlight(id))
    // Adapter construction creates one decoder per audio binding, in order.
    const bindings = remote.flatMap(s => s.audio ? [s.audio.id] : [])
    if (options.producer) producerCadence = new Map(bindings.map(id => [id, new ProducerCadence()]))
    window.AudioDecoder = class extends NativeDecoder {
      // This fixture submits single 20 ms Opus packets. WebCodecs can
      // reconstruct a continuous output clock rather than echo capture
      // timestamps. Match one output per accepted input in decode order.
      readonly pending: number[]
      readonly probe?: AudioFlight
      readonly cadence?: ProducerCadence
      constructor(init: AudioDecoderInit) {
        const publication = bindings.shift()
        const probe = probes?.find(p => p.publication === publication)
        const cadence = publication ? producerCadence?.get(publication) : undefined
        const pending: number[] = []
        super(probe || cadence ? { ...init, output: frame => {
          cadence?.decoded.mark(performance.now())
          if (probe) {
            const timestamp = pending.shift()
            if (timestamp !== undefined) probe.decoder(timestamp, 'decoded')
          }
          init.output(frame)
        } } : init)
        this.pending = pending
        this.probe = probe
        this.cadence = cadence
      }
      override decode(chunk: EncodedAudioChunk) {
        this.probe?.decoder(chunk.timestamp, 'submitted')
        super.decode(chunk)
        this.cadence?.submitted.mark(performance.now())
        if (this.probe) this.pending.push(chunk.timestamp)
      }
      override reset() { this.pending.length = 0; super.reset() }
    }
  }
  try {
    adapter = await RealtimeCallAdapter.create({ roomKey, signedGroup: grants?.start(), queueFactory, local, remote,
      audioMixer: usePcmPlayout ? (options.prioritiseAudio ? pressureMixer : mixer) : undefined,
      config: { width: 320, height: 180, framerate: 12, videoBitrate: 200_000, audioBitrate: 24_000 },
      screenVideo: options.audience ? { width: 1280, height: 720, framerate: 12, videoBitrate: 1_600_000 } : undefined,
      onError: error,
      onKeyFrameRequired: id => connection?.requestKeyFrame(id), onRemoteStream: (source, stream) => {
        let video: HTMLVideoElement | undefined
        if (source.video) {
          video = document.createElement('video'); video.muted = true; video.playsInline = true; video.autoplay = true
          video.width = 240; video.height = 135; video.srcObject = new MediaStream(stream.getVideoTracks())
          document.body.append(video); void video.play().catch(error)
        }
        if (!usePcmPlayout && source.audio) mixer.attach(source.audio.id, stream)
        received.push({ source, video })
      } })
  } finally {
    if (options.trace?.receive.length || options.producer) window.AudioDecoder = NativeDecoder
  }
  if (options.operator) await replace(options.operator, plan?.subscriptions, options.prioritiseAudio, options.pageable)
  else mesh = await createMeshTransport({ runtime, session, remotePubkeys: [...new Set(options.remote.map(v => v.sender))],
    ice: { iceServers: [], iceTransportPolicy: 'all' }, onDatagram: bytes => adapter!.receive(bytes) })
}
async function startMesh() { await mesh!.start(); adapter!.replaceForwarder(mesh!) }
async function replace(operator: string, planned?: string[], prioritiseAudio = false, pageable = false) {
  const publications = local.flatMap(publicationIds)
  const subscriptions = planned ?? received.flatMap(v => publicationIds(v.source))
  const requested = planned && new Set(planned)
  if (pageable) requestedPage = requested
  const held: Uint8Array[] = []
  const remote = received.map(row => row.source)
  const audio = new Set(remote.flatMap(source => source.audio ? [source.audio.id] : []))
  // Count packets before the connection drops late off-page pictures. A
  // local filter alone must never satisfy the bandwidth check.
  const relayFirst = !!grants && ice.iceTransportPolicy === 'relay'
  const transport = pageable || relayFirst ? { ...runtime, RealtimePeer: class extends runtime.RealtimePeer {
    constructor(options: ConstructorParameters<TransportRuntime['RealtimePeer']>[0]) {
      const bound = options.session
      // In the signed loopback trial, let the native operator's relay
      // candidate arrive before answering. RelaySwarm already buffers
      // early candidates. Do not change any SDP or candidate fields.
      const ordered: typeof bound = relayFirst ? {
        pubkey: bound.pubkey, start: () => bound.start(), close: () => bound.close(),
        onPresence: cb => bound.onPresence(cb), announcePresence: v => bound.announcePresence(v),
        sendSignal: (to, signal) => bound.sendSignal(to, signal),
        onSignal(cb) {
          let pending: Parameters<typeof cb>[0] | undefined, ready = false
          return bound.onSignal(event => {
            const signal = event.payload
            if (ready || event.from !== options.peerPubkey || signal?.transport !== 'webrtc-live' ||
                signal.requestId !== options.requestId) return cb(event)
            if (signal.type === 'offer') { pending ??= event; return }
            cb(event)
            if (signal.type === 'candidate') {
              const value = (signal.payload?.candidate as RTCIceCandidateInit | undefined)?.candidate
              if (typeof value === 'string' && value.split(' ')[7] === 'relay') {
                ready = true
                if (pending) cb(pending)
                pending = undefined
              }
            }
          })
        },
      } : bound
      super({ ...options, session: ordered, onDatagram(bytes) {
        const id = pageable && datagramPublication(bytes)
        if (id && !audio.has(id)) incomingPictures.set(id, (incomingPictures.get(id) ?? 0) + 1)
        options.onDatagram(bytes)
      } })
    }
  } } : runtime
  const next = await connectRealtimeService({ runtime: transport, session, operator, publications, subscriptions, ice, receiveAudioBatches,
    gallery: pageable ? adapter!.gallery : undefined,
    audioPriority: prioritiseAudio ? { remote, sample: () => adapter!.snapshot() } : undefined,
    onDatagram: bytes => {
      grants?.observe(bytes, false)
      if (producerCadence) producerCadence.get(datagramPublication(bytes) ?? '')?.received.mark(performance.now())
      if (incomingFlights) for (const probe of incomingFlights) probe.packet(bytes, 'received')
      if (requested) {
        const id = datagramPublication(bytes) ?? ''
        if (!requested.has(id)) unrequestedDatagrams++
        else if (!audio.has(id)) arrivals.set(id, (arrivals.get(id) ?? 0) + 1)
        else if (pressureTimer !== undefined) {
          if (pressureAudio.length >= 1024) throw new Error('Generated audio queue full')
          pressureAudio.push(bytes.slice())
          return
        }
      }
      if (dropEvery && ++incoming % dropEvery === 0) { injectedDrops++; return }
      if (delayedAudio) {
        if (delayedAudio.length < 64) delayedAudio.push(bytes.slice())
        return
      }
      if (audioBurstSize === 0) { adapter!.receive(bytes); return }
      held.push(bytes)
      if (held.length < audioBurstSize) return
      for (const datagram of held) adapter!.receive(datagram)
      held.length = 0
    },
    onKeyFrameRequired: id => adapter!.requestKeyFrame(id), timeoutMs: 30_000 })
  connection = next
  adapter!.replaceForwarder({
    send(bytes, options) {
      if (outboundPaused) return false
      const at = outgoing && performance.now()
      const accepted = next.send(bytes, options)
      if (accepted) grants?.observe(bytes, true)
      if (accepted && outgoing) for (const probe of outgoing) probe.packet(bytes, 'sent', at)
      return accepted
    },
    close: () => next.close(),
  })
}
async function delayIncomingAudio(ms: number) {
  if (!adapter || delayedAudio) throw new Error('Invalid delayed audio fixture')
  const queued: Uint8Array[] = []
  delayedAudio = queued
  await new Promise(resolve => setTimeout(resolve, ms))
  delayedAudio = undefined
  for (const datagram of queued) adapter.receive(datagram)
  return queued.length
}
// A full stage checks 270 videos twice a second. Reuse one readback
// surface per listener and clear it even if the next video has no picture.
let probe: CanvasRenderingContext2D | undefined
function samplePicture(video: HTMLVideoElement) {
  if (!probe) {
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 180
    probe = canvas.getContext('2d', { willReadFrequently: true })!
  }
  probe.clearRect(0, 0, 320, 180)
  probe.drawImage(video, 0, 0, 320, 180)
  return probe
}

async function metrics(includeIce = false) {
  const media = received.map(row => {
    const rms = row.source.audio ? mixer.sampleRms(row.source.audio.id) : 0
    let pixels: number[] = [], latencyMs: number | null = null, markerValid = false
    if (row.video?.videoWidth) {
      const ctx = samplePicture(row.video)
      pixels = [...ctx.getImageData(160, 90, 1, 1).data, ...ctx.getImageData(20, 20, 1, 1).data]
      if (row.source.role === 'camera' && !otherClock.has(row.source.sender)) {
        let marker = 0, clearBits = true
        // One readback for the full timestamp stripe, even on a 16-way grid.
        const stripe = ctx.getImageData(4, 164, 288, 3).data
        for (let bit = 0; bit < 24; bit++) {
          let brightness = 0
          for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
            const pixel = (y * 288 + bit * 12 + x) * 4
            brightness += stripe[pixel]! + stripe[pixel + 1]! + stripe[pixel + 2]!
          }
          brightness /= 27
          if (brightness > 170) marker |= 1 << bit
          else if (brightness >= 85) clearBits = false
        }
        const stamp = marker & 0xffff
        markerValid = clearBits && (marker >>> 16) === markerChecksum(stamp)
        // A damaged high timestamp bit can look like several minutes of
        // delay. Invalid or ambiguous markers are missing observations.
        if (markerValid) latencyMs = (Date.now() - stamp * 10) % 655360
      }
    }
    const pauseRequested = row.pauseUntil !== undefined && row.pauseUntil > performance.now()
    return { role: row.source.role, ...(pauseRequested && { pauseRequested }), rms, videoTime: row.video?.currentTime ?? 0, audioTime: audioSink.currentTime,
      width: row.video?.videoWidth ?? 0, height: row.video?.videoHeight ?? 0, pixels, latencyMs, markerValid, audible: !audioSink.paused && !audioSink.muted,
      audioError: audioSink.error?.code ?? null, videoError: row.video?.error?.code ?? null }
  })
  const report = connection && (!opusLoad || includeIce) ? await connection.pc.getStats() : new Map()
  const stats: Record<string, any>[] = []; report.forEach((v: Record<string, any>) => stats.push(v))
  // The transport names its actual selected pair. A controlled ICE agent's
  // candidate-pair report need not expose nominated=true on every sample.
  const selectedId = stats.find(v => v.type === 'transport' && v.selectedCandidatePairId)?.selectedCandidatePairId
  const pair = selectedId ? report.get(selectedId) : stats.find(v => v.type === 'candidate-pair' && v.nominated && v.state === 'succeeded')
  const localCandidate = pair ? report.get(pair.localCandidateId) : undefined, remoteCandidate = pair ? report.get(pair.remoteCandidateId) : undefined
  // Diagnose a peer-reflexive selection without saving any addresses,
  // ports, SDP or credentials. Keep the strict relay/relay requirement.
  const signalled = connection?.pc.remoteDescription?.sdp.split(/\r?\n/).filter(l => l.startsWith('a=candidate:'))
    .map(l => l.split(' ')) ?? []
  const relay = signalled.filter(row => row[6] === 'typ' && row[7] === 'relay')
  const longest = cameraIntervalMs
  cameraIntervalMs = undefined
  const now = performance.now()
  return { producerCadence: producerCadence && Array.from(producerCadence.values(), probe => probe.take(now)),
    cameraIntervalMs: longest, adapter: adapter?.snapshot(), transport: mesh?.snapshot() ?? connection?.snapshot(), media, errors, injectedDrops, unrequestedDatagrams,
    pictureRequests: { ...pictureRequests }, wireAudioFrames: opusLoad?.frames(),
    candidate: { ...(grants && ice.iceTransportPolicy === 'relay' && {
        signalled: signalled.length, relayed: relay.length,
        matchesRelay: !!remoteCandidate && relay.some(row =>
          row[4] === remoteCandidate.address && Number(row[5]) === remoteCandidate.port),
      }), local: localCandidate?.candidateType, remote: remoteCandidate?.candidateType, relayProtocol: localCandidate?.relayProtocol,
      roundTripTimeMs: typeof pair?.currentRoundTripTime === 'number' ? pair.currentRoundTripTime * 1000 : null },
    sourceTracksLive: local.every(s => s.stream.getTracks().every(t => t.readyState === 'live')) }
}
async function shutdown() {
  probe = undefined
  clearInterval(pressureTimer)
  pressureAudio.length = 0
  // Withdraw before any explicit teardown. Check the adapter and its link
  // have stopped as a direct consequence of losing the signed audience.
  const withdrawn = grants?.withdraw() && adapter?.snapshot().closed && connection?.snapshot().closed
  opusLoad?.close(); adapter?.close(); connection?.close(); mesh?.close(); share?.stop(); session?.close(); pool?.close(); grants?.close()
  const callerTracksPreserved = local.filter(s => s.role === 'camera').every(s => s.stream.getTracks().every(t => t.readyState === 'live'))
  for (const { video } of received) if (video) { video.pause(); video.srcObject = null }
  if (audioSink) { audioSink.pause(); audioSink.srcObject = null }
  mixer?.close()
  own.forEach(v => v.stop()); own = []; received = []; local = []
  return { callerTracksPreserved, withdrawn }
}
Object.assign(window, { realtimeFixture: {
  listenGrants: (plan: Parameters<StageGrants['listen']>[0]) => grants!.listen(plan),
  publishGrants: () => grants!.publish(), grantStatus: () => grants!.status(),
  programmeInputs: () => ({ local, received, mixer }), delayStageAudio, stageProgress, selectCameras, boot, describe, protectedShare, begin, replace, metrics, shutdown, startMesh, delayIncomingAudio,
  flight: () => ({ sent: outgoing?.map(probe => probe.read()), received: incomingFlights?.map(probe => probe.read()) }),
  refuseStagePcm(enable: boolean) { refusePcm = enable },
  setOutboundPaused(paused: boolean) {
    outboundPaused = paused
    if (!opusLoad) return
    if (paused) opusLoad.pause()
    else if (connection) opusLoad.start(connection)
  },
  transportStats() { return connection?.snapshot() ?? null },
  setLoss(every: number) { dropEvery = every } } })
document.querySelector('#share')!.addEventListener('click', () => { void protectedShare().catch(error) })
