// One person's page in the trial of the product's own call engine. The page
// supplies generated sound and pictures, plays what the engine hands it, and
// measures that. It cannot steer an audience: joining, leaving, sharing and
// muting go through the same calls that the application makes.
import { hexToBytes } from '@noble/hashes/utils'
import { generateSecretKey, getPublicKey, type Event as NostrEvent } from 'nostr-tools/pure'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { joinRtpCall, type RtpCallState, type RtpMedia } from '../app/src/forwarded-rtp-engine.js'
import { RtpFrameWorker } from '../app/src/forwarded-rtp-keys.js'
import { rtpRoomTransport } from '../app/src/forwarded-rtp-node.js'
import { keepRtpCall, type RtpKeeperState } from '../app/src/forwarded-rtp-rounds.js'
import { parseGroupEvent } from '../src/group-grants.js'
import { localIdentity } from '../src/identity.js'
import type { NodeDeviceAccess } from '../src/kithmoot-node.js'
import { nodeCallIdentity, nodeCallKeeper } from '../src/node-calls.js'
import { RoomSession } from '../src/session.js'
import type { SingularRole, TrackRole } from '../src/types.js'

declare global {
  interface Window { nodeFetch(request: { path: string; body: string; authorization: string }): Promise<{ status: number; body: string }> }
}
interface Setup { url: string; invitation: string; call: string; node: NodeRoomRecord; token: string; grant: NostrEvent; hz: number }

const secret = generateSecretKey(), device = getPublicKey(secret)
const loopback = (url: string) => url.replace('node.example', '127.0.0.1')
let setup: Setup, room: RoomSession, relay: ReturnType<typeof rtpRoomTransport>, module: WebAssembly.Module
let engine: ReturnType<typeof joinRtpCall> | undefined, keeper: ReturnType<typeof keepRtpCall> | undefined
let state: RtpCallState | undefined, keeping: RtpKeeperState | undefined
const trail: { ms: number; phase: string; people: number; trouble?: string }[] = []

// Reach the disposable node on loopback. Nothing else is rewritten.
const fetcher = (async (url: string, init: RequestInit) => {
  const { origin, pathname } = new URL(url)
  if (origin !== setup.node.origin) throw Error('Unexpected service')
  init.signal?.throwIfAborted()
  const { status, body } = await window.nodeFetch({ path: pathname, body: String(init.body), authorization: new Headers(init.headers).get('Authorization') ?? '' })
  init.signal?.throwIfAborted()
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}) as typeof fetch
const local = (config?: RTCConfiguration): RTCConfiguration => {
  if (config?.iceTransportPolicy !== 'relay') throw Error('Expected relay only')
  return { ...config, iceServers: config.iceServers!.map(s => ({ ...s, urls: [s.urls].flat().map(url => {
    if (!setup.node.turnUrls.includes(url)) throw Error('Unexpected relay')
    return loopback(url)
  }) })) }
}
/** Stand for a network that lets this device reach the relay, and then loses
 * everything it sends through it. */
let deadEnd = false
class LocalPeer extends RTCPeerConnection {
  constructor(config?: RTCConfiguration) { super(local(config)) }
  setConfiguration(config: RTCConfiguration) { super.setConfiguration(local(config)) }
  setRemoteDescription(answer?: RTCSessionDescriptionInit): Promise<void> {
    return super.setRemoteDescription((deadEnd && answer ? { ...answer, sdp: answer.sdp!.replace(/^(a=candidate:(?:\S+ ){5})\d+/gm, '$19') } : answer) as RTCSessionDescriptionInit)
  }
}
function connect() {
  const { node, url } = setup
  return rtpRoomTransport(node, localIdentity(secret), { websocketImplementation: class extends WebSocket {
    constructor(address: string | URL) { if (String(address) !== node.relay) throw Error('Unexpected relay'); super(url) }
  } })
}
const access = async (): Promise<NodeDeviceAccess> => {
  const parsed = parseGroupEvent(setup.grant)
  if (!parsed.ok || parsed.parsed.type !== 'grant') throw Error('Missing grant')
  return { state: 'active', grant: parsed.parsed, offer: { v: 1, endpoint: setup.node.origin, token: setup.token, expiresAt: parsed.parsed.expiration } }
}

const audio = new AudioContext({ sampleRate: 48000, sinkId: { type: 'none' } } as AudioContextOptions)
const own = new Map<TrackRole, MediaStreamTrack>(), stops = new Map<TrackRole, () => void>()
function capture(role: TrackRole): void {
  if (role === 'mic' || role === 'screen-audio') {
    const tone = audio.createOscillator(), level = audio.createGain(), out = audio.createMediaStreamDestination()
    tone.frequency.value = setup.hz + (role === 'mic' ? 0 : 1500)
    level.gain.value = .08
    tone.connect(level).connect(out)
    tone.start()
    own.set(role, out.stream.getAudioTracks()[0])
    return void stops.set(role, () => tone.stop())
  }
  const canvas = document.createElement('canvas'), paint = canvas.getContext('2d')!
  ;[canvas.width, canvas.height] = role === 'screen' ? [1280, 720] : [320, 180]
  let n = 0
  const draw = () => {
    paint.fillStyle = 'hsl(' + setup.hz % 360 + ',50%,' + (role === 'screen' ? 90 : 40) + '%)'
    paint.fillRect(0, 0, canvas.width, canvas.height)
    paint.fillStyle = '#123'
    paint.fillRect(n++ * 9 % (canvas.width - 40), 20, 32, canvas.height - 40)
  }
  draw()
  const timer = setInterval(draw, 80)
  own.set(role, canvas.captureStream(12).getVideoTracks()[0])
  stops.set(role, () => clearInterval(timer))
}
function release(role: TrackRole): void { own.get(role)?.stop(); own.delete(role); stops.get(role)?.(); stops.delete(role) }

// One listener per person and kind of sound, for as long as the page is open,
// so that it hears across every change of audience.
type Listener = { probe: AudioWorkletNode; meter: AnalyserNode; sources: Set<MediaStreamAudioSourceNode> }
const listeners = new Map<string, Listener>(), pictures = new Map<string, { frames: number; last: number; longest: number; attached: number }>()
function listener(key: string): Listener {
  const found = listeners.get(key)
  if (found) return found
  const probe = new AudioWorkletNode(audio, 'tone-continuity'), meter = audio.createAnalyser(), silent = audio.createGain()
  silent.gain.value = 0
  meter.fftSize = 2048
  meter.smoothingTimeConstant = 0
  probe.connect(audio.destination)
  meter.connect(silent).connect(audio.destination)
  const made = { probe, meter, sources: new Set<MediaStreamAudioSourceNode>() }
  listeners.set(key, made)
  return made
}
function onMedia({ device, role, track, signal }: RtpMedia): void {
  const key = device + ' ' + role, stream = new MediaStream([track])
  if (track.kind === 'audio') {
    // Chromium only decodes a received stream that an element is playing.
    const el = document.createElement('audio')
    el.muted = true
    el.srcObject = stream
    void el.play().catch(() => {})
    const input = audio.createMediaStreamSource(stream), { probe, meter, sources } = listener(key)
    input.connect(probe)
    input.connect(meter)
    sources.add(input)
    signal.addEventListener('abort', () => { input.disconnect(); sources.delete(input); el.srcObject = null }, { once: true })
    return
  }
  const el = document.createElement('video'), seen = pictures.get(key) ?? { frames: 0, last: 0, longest: 0, attached: 0 }
  pictures.set(key, seen)
  el.muted = el.playsInline = true
  el.width = 200
  el.srcObject = stream
  document.body.append(el)
  seen.attached++
  const count = (now: number) => {
    if (signal.aborted) return
    if (seen.last) seen.longest = Math.max(seen.longest, now - seen.last)
    seen.last = now
    seen.frames++
    el.requestVideoFrameCallback(count)
  }
  el.requestVideoFrameCallback(count)
  void el.play().catch(() => {})
  signal.addEventListener('abort', () => { seen.attached--; el.srcObject = null; el.remove() }, { once: true })
}
function heard(key: string) {
  const { meter } = listener(key), bins = new Float32Array(meter.frequencyBinCount)
  meter.getFloatFrequencyData(bins)
  const peak = Math.max(...bins)
  return peak > -55 ? Math.round(bins.indexOf(peak) * audio.sampleRate / meter.fftSize) : 0
}

let started = 0
const claimed: Partial<Record<SingularRole, number>> = {}
const page = {
  device: () => device,
  async open(next: Setup) {
    setup = next
    module = await WebAssembly.compileStreaming(fetch('/fleetwing.wasm'))
    await audio.resume()
    await audio.audioWorklet.addModule('/silence.js')
    capture('mic')
    capture('camera')
    relay = connect()
    room = new RoomSession({ identity: localIdentity(generateSecretKey()), deviceSk: secret, secret: hexToBytes(setup.invitation),
      epochSettleMs: 0, fleetwing: () => { throw Error('Unexpected mesh') }, node: setup.node, authority: setup.node.authority, transport: relay })
    await room.join([], {})
    return { participant: room.participant }
  },
  /** Join the call as the application does. `absent` says so and does nothing. */
  async join({ absent = false, dead = false } = {}) {
    deadEnd = dead
    started = performance.now()
    trail.length = 0
    await room.setCall({ id: setup.call, since: Math.floor(Date.now() / 1000) })
    if (absent) return
    const { operator } = await nodeCallIdentity(setup.node, localIdentity(secret), { fetcher })
    engine = joinRtpCall(room, setup.node, relay, secret, {
      operator, identity: localIdentity(secret), access, signal: new AbortController().signal, fetcher, PeerConnection: LocalPeer, onMedia,
      openFrames: failed => new RtpFrameWorker(new Worker('/frames.js', { type: 'module' }), module, failed),
      sources: () => own,
      claims() { for (const role of ['mic', 'monitor'] as const) claimed[role] ??= Math.floor(Date.now() / 1000); return claimed },
      onState(next) {
        state = next
        trail.push({ ms: Math.round(performance.now() - started), phase: next.phase, people: next.members.length, ...(next.trouble && { trouble: next.trouble }) })
      },
    })
  },
  async leave() { engine?.close(); engine = undefined; await room.setCall(null) },
  async keep({ authority, access }: { authority: number[]; access: Record<string, number> }) {
    const key = Uint8Array.from(authority), limits = new Map(Object.entries(access))
    let number = Date.now()
    const { operator } = await nodeCallIdentity(setup.node, localIdentity(secret), { fetcher })
    page.access = next => { limits.clear(); for (const [device, until] of Object.entries(next)) limits.set(device, until); keeper!.refresh() }
    page.remove = async participant => { await room.rekey({ authoritySk: key, removed: [participant], by: room.participant }) }
    keeper = keepRtpCall(room, setup.node, relay, secret, {
      call: setup.call, operator, authority: key, signal: new AbortController().signal, connect,
      node: nodeCallKeeper(setup.node, localIdentity(key), () => ++number, { fetcher }),
      permits: (_device, participant) => !room.removed.has(participant), access: device => limits.get(device),
      onState: next => { keeping = next }, local: { device, deliver: event => engine?.deliver(event) },
    })
  },
  access(_next: Record<string, number>): void { throw Error('Not the keeper') },
  async remove(_participant: string): Promise<void> { throw Error('Not the keeper') },
  end: () => keeper!.end(),
  keeper: () => keeping && { ...keeping, outside: Object.fromEntries(keeping.outside) },
  share(on: boolean) { for (const role of ['screen', 'screen-audio'] as const) if (on) capture(role); else release(role); engine?.update() },
  mute(on: boolean) { own.get('mic')!.enabled = !on; engine?.update() },
  camera(on: boolean) { if (on) capture('camera'); else release('camera'); engine?.update() },
  show(next: { index: number; size: number; pin?: string }) { engine?.show(next) },
  trail: () => trail,
  async sample() {
    const stats = await engine?.peer()?.getStats(), rows = stats ? [...stats.values()] : []
    const pair = stats?.get(rows.find(r => r.type === 'transport')?.selectedCandidatePairId)
    return { phase: state?.phase, trouble: state?.trouble, members: state?.members ?? [], ...engine && { status: engine.status(), pages: engine.pages() },
      relay: !!pair && [pair.localCandidateId, pair.remoteCandidateId].every(id => stats!.get(id)?.candidateType === 'relay'),
      received: rows.filter(r => r.type === 'inbound-rtp').reduce((n, r) => n + r.packetsReceived, 0),
      lost: rows.filter(r => r.type === 'inbound-rtp' && r.kind === 'audio').reduce((n, r) => n + r.packetsLost, 0),
      heard: Object.fromEntries([...listeners].filter(([, l]) => l.sources.size).map(([key]) => [key, heard(key)])),
      pictures: Object.fromEntries([...pictures].filter(([, p]) => p.attached).map(([key, p]) => [key, p.frames])),
      captures: [...own].map(([role, track]) => role + ' ' + track.readyState) }
  },
  /** The longest silence from each person since this was last asked. */
  async quiet() {
    const rows = await Promise.all([...listeners].map(([key, { probe }]) => new Promise<[string, number]>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No listener')), 2000)
      probe.port.onmessage = ({ data }) => { clearTimeout(timer); resolve([key, data.longestMs]) }
      probe.port.postMessage('reset')
    })))
    return Object.fromEntries(rows)
  },
}
Object.assign(window, { page })
