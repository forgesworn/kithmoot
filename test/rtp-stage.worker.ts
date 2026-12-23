// Synthetic room with independent device and identity keys in each worker.
// The controller supplies a test invitation, operator pin and approval.
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { hexToBytes } from '@noble/hashes/utils'
import { nodeRoomTransport } from '../src/kithmoot-node.js'
import { spryHash } from '../src/spry.js'
import { RoomSession } from '../src/session.js'
import { localIdentity } from '../src/identity.js'
import { KINDS } from '../src/kinds.js'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { RtpPlan, RtpPermit } from '../src/realtime/rtp-admission.js'
import { publishNodeRtpGrants } from '../app/src/forwarded-rtp-node.js'
import { SignedRtpCall } from '../app/src/forwarded-rtp-call.js'
import init from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { readRtpDecision } from '../src/realtime/rtp-decision.js'
import type { TrackRole } from '../src/types.js'
import type { Publication } from '../src/realtime/wire.js'

const secret = generateSecretKey()
const local = getPublicKey(secret)
let admission: SignedRtpCall, operator: string, pinnedNode: NodeRoomRecord
const route = new AbortController()
let room: RoomSession, relay: ReturnType<typeof nodeRoomTransport>
let loginPayload: string, websocketImplementation: typeof WebSocket
let plannedChange = false
let accepted = 0, rejected = 0, renewals = 0, stale = 0, serial = 0
async function join({ url, invitation, call, node, operatorKey, token }: {
  url: string; invitation: string; call: string; node: NodeRoomRecord; operatorKey: string; token: string
}) {
  if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error('Local relay required')
  await init({ module_or_path: '/fleetwing.wasm' })
  loginPayload = spryHash(JSON.stringify({ grant: token }))
  class Socket extends WebSocket {
    constructor(address: string | URL) {
      if (String(address) !== node.relay) throw Error('Unexpected node route')
      super(url)
    }
  }
  websocketImplementation = Socket
  relay = nodeRoomTransport(node, localIdentity(secret), 'room', { websocketImplementation })
  room = new RoomSession({
    identity: localIdentity(generateSecretKey()), deviceSk: secret, secret: hexToBytes(invitation),
    announceJitterMs: 0, epochSettleMs: 0, fleetwing: () => { throw Error('Unexpected mesh') },
    node, authority: node.authority, transport: relay,
  })
  await room.join([], {})
  await room.setCall({ id: call, since: Math.floor(Date.now() / 1000) })
  operator = operatorKey
  pinnedNode = node
  admission = new SignedRtpCall(room, node)
  await new Promise<void>((resolve, reject) => {
    relay.subscribeMonitored([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [local] }], event => {
      const decision = readRtpDecision(pinnedNode, event, secret)
      if (decision) {
        if (group?.signal.aborted || !room.call) return
        const { plan, permit, digest } = decision
        if (group && digest === group.digest) {
          if (group.renew(permit)) renewals++
          else stale++
          return
        }
        if (plan.call !== room.call.id || plan.epoch !== room.epoch || plan.serial <= serial) return
        // A new audience never inherits the existing media owner.
        if (group) { group.close(); return }
        try { listen(plan, permit); serial = plan.serial }
        catch { admission.close(); self.postMessage('failed') }
        return
      }
      if (!group || group.signal.aborted) return
      if (group.receive(event, secret)) accepted++
      else rejected++
    }, { onRelay({ phase }) {
      if (['disconnected', 'refused', 'timeout', 'capped'].includes(phase)) {
        route.abort()
        self.postMessage('revoked')
        reject(Error('Room subscription ended'))
      }
    } }, resolve)
  })
  return identity()
}

function identity() {
  return { room: room.roomId, epoch: room.epoch, participant: room.participant, device: local, join: room.callJoin, sid: room.sid }
}

function listen(approval: RtpPlan, permit: RtpPermit) {
  room.assertNodeRtpTrial(pinnedNode)
  const current = group = admission.open(approval, permit, { policy: 'relay', operator, signal: route.signal })
  const joined = room.callJoin
  current.signal.addEventListener('abort', () => {
    let hold = false
    try {
      room.assertNodeRtpTrial(pinnedNode)
      const members = room.participants().filter(v => v.call?.id === approval.call).flatMap(v => v.call!.devices)
      hold = plannedChange && !route.signal.aborted && joined === room.callJoin && room.call?.id === approval.call &&
        room.epoch === approval.epoch && members.includes(local) && members.length >= 2 && members.length !== approval.members.length
    } catch { /* Withdraw completely. */ }
    plannedChange = false
    self.postMessage(hold ? 'handoff' : 'revoked')
  }, { once: true })
  for (const { device: sender, tracks } of approval.members) {
    for (const role of ['mic', 'camera', 'screen-audio', 'screen'] as const) {
      const id = tracks[role]
      if (id) slots.push({ pub: { sender, id }, role, installed: false, frames: 0, rejected: 0 })
    }
  }
}

let resetAt = 0
const gaps: { last: number; peak: number; at: number }[] = []
let group: ReturnType<SignedRtpCall['open']> | undefined
const slots: { pub: Publication; role: TrackRole; installed: boolean; frames: number; rejected: number }[] = []

// Diagnostic for generated sound only. On one synthetic presenter decode
// a copy of the local Opus stream before sealing. No audio leaves the worker
// through this probe. All transmitted frames still take the signed path.
type Packet = { at: number; config: number; bytes: number; peak?: number; tone?: number }
let probe: { index: number; packets: Packet[]; decoder: AudioDecoder; failed: boolean; count: () => number; timing: number[][] } | undefined
function probeStart({ index, hz }: { index: number; hz: number }) {
  const slot = slots[index]
  if (!Number.isFinite(hz) || hz < 0 || hz > 10000 || probe || slot?.role !== 'screen-audio' || slot.pub.sender !== local) throw Error('Unexpected sound probe')
  const packets: Packet[] = []
  let decoded = 0
  const timing: number[][] = []
  const decoder = new AudioDecoder({
    output(data) {
      try {
        // Opus pre-skip may shift output timestamps. Require one
        // output per input, in order, for this synthetic 20 ms stream.
        if (timing.length < 5) timing.push([data.timestamp, data.numberOfFrames])
        const row = packets[decoded++]
        if (!row || data.numberOfFrames > 960) {
          if (probe?.decoder === decoder) probe.failed = true
          return
        }
        const plane = new Float32Array(data.numberOfFrames)
        data.copyTo(plane, { planeIndex: 0, format: 'f32-planar' })
        let peak = 0, x = 0, y = 0
        const step = 2 * Math.PI * hz / data.sampleRate
        for (let i = 0; i < plane.length; ++i) {
          peak = Math.max(peak, Math.abs(plane[i]))
          x += plane[i] * Math.cos(step * i)
          y += plane[i] * Math.sin(step * i)
        }
        row.peak = peak
        row.tone = 2 * Math.hypot(x, y) / plane.length
      } finally { data.close() }
    },
    error() { if (probe?.decoder === decoder) probe.failed = true },
  })
  decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 })
  probe = { index, packets, decoder, failed: false, count: () => decoded, timing }
  return true
}

async function probeStop(start: number) {
  if (!probe) throw Error('Missing probe')
  const state = probe
  probe = undefined
  try {
    await state.decoder.flush()
    const before = state.packets.filter(p => p.at < start)
    const after = state.packets.slice(before.length)
    if (state.failed || state.count() !== state.packets.length || before.length < 5 || !after.length || state.packets.some(p => p.peak === undefined))
      return { incomplete: true, timing: state.timing, decoded: state.count(), failed: state.failed, before: before.length, after: after.length }
    const heard = after.find(p => p.peak! > .002)
    const marker = after.find(p => p.tone! > .002)
    const ms = (row: Packet) => Math.round(row.at - start)
    const changes = after.flatMap((r, i) => i && r.config === after[i - 1].config ? [] : [[ms(r), r.config]])
    return { lastPacketMs: ms(before.at(-1)!), silentBefore: before.slice(-5).every(p => p.peak! <= .002),
      firstPacketMs: ms(after[0]), firstSoundMs: heard && ms(heard), firstToneMs: marker && ms(marker), changes,
      frames: after.length, toneFrames: after.filter(p => p.tone! > .002).length, sizes: after.slice(0, 32).map(p => p.bytes) }
  } finally {
    if (state.decoder.state !== 'closed') state.decoder.close()
  }
}

self.onmessage = async ({ data }) => {
  try {
    switch (data.method) {
      case 'device': return self.postMessage(local)
      case 'login': {
        const { kind, tags, created_at, content } = data.arg
        if (!group?.verify() || pinnedNode.origin !== 'https://forwarded.example' ||
          kind !== 27235 || content !== '' || !Number.isSafeInteger(created_at) ||
          Math.abs(created_at - Date.now() / 1000) > 30 || !/^[A-Za-z0-9_-]{43}$/.test(tags[3]?.[1]) ||
          JSON.stringify(tags) !== JSON.stringify([['u', pinnedNode.origin + '/v1/credentials'], ['method', 'POST'],
            ['payload', loginPayload], ['nonce', tags[3][1]]])) throw Error('Unexpected login')
        return self.postMessage(await localIdentity(secret).signEvent({ kind, tags, created_at, content }))
      }
      case 'identity': return self.postMessage(await join(data.arg))
      case 'present': return self.postMessage(room.participants().filter(v => v.call?.id === room.call?.id)
        .reduce((n, v) => n + Object.keys(v.callJoins ?? {}).length, 0))
      case 'next': {
        if (!group?.signal.aborted || probe) throw Error('Previous media still active')
        group = undefined
        slots.length = gaps.length = accepted = rejected = renewals = stale = 0
        if (!room.call) {
          admission.close()
          await room.setCall({ id: data.arg.call, since: Math.floor(Date.now() / 1000) })
          admission = new SignedRtpCall(room, pinnedNode)
        }
        return self.postMessage(identity())
      }
      case 'distribute':
        room.assertNodeRtpTrial(pinnedNode)
        await Promise.all(data.arg.map((event: import('nostr-tools/pure').Event) => relay.publish(event)))
        return self.postMessage(true)
      case 'layout':
        if (!group?.verify()) throw Error('Missing signed layout')
        return self.postMessage(slots.map(({ pub, role }) => ({ local: pub.sender === local,
          screen: role === 'screen' || role === 'screen-audio', video: role === 'camera' || role === 'screen' })))
      case 'prepare':
        if (!group?.verify() || plannedChange) throw Error('Inactive trial')
        plannedChange = true
        return self.postMessage(true)
      case 'binding':
        if (!group?.verify()) throw Error('Missing active group')
        return self.postMessage({ operator, label: group.label, digest: group.digest, nodeId: group.nodeId,
          serial, device: local, call: room.call?.id, epoch: room.epoch, join: room.callJoin })
      case 'authenticate':
        return self.postMessage(group!.authenticate(data.arg.offer, data.arg.answer, data.arg.proof))
      case 'publish': {
        await publishNodeRtpGrants(room, pinnedNode, group!, secret, { websocketImplementation })
        return self.postMessage(true)
      }
      case 'status': return self.postMessage({ accepted, rejected, serial, renewals, stale })
      case 'depart':
        await room.setCall(null)
        return self.postMessage(true)
      case 'probe-start': return self.postMessage(probeStart(data.arg))
      case 'probe-stop': return self.postMessage(await probeStop(data.arg))
      case 'reset':
        resetAt = performance.now()
        for (const gap of gaps) if (gap) { gap.peak = gap.at = 0; gap.last = resetAt }
        return self.postMessage(true)
      case 'counts': return self.postMessage(slots.map(({ frames, rejected, installed }, i) =>
        ({ frames, rejected, installed, gapMs: Math.round(gaps[i]?.peak ?? 0), atMs: gaps[i]?.at })))
      case 'withdraw': {
        const ok = group?.signal.aborted
        admission?.close()
        await room.leave()
        relay.close()
        secret.fill(0)
        return self.postMessage(ok)
      }
      default: throw Error('Unexpected command')
    }
  } catch { admission?.close(); self.postMessage('failed') }
}

type Frame = RTCEncodedAudioFrame | RTCEncodedVideoFrame
interface Transformer {
  readable: ReadableStream<Frame>
  writable: WritableStream<Frame>
  options: { index: number; sending: boolean }
}

async function protect({ options, readable, writable }: Transformer) {
  const slot = slots[options.index], current = group
  if (!slot || !current || slot.installed || options.sending !== (slot.pub.sender === local)) throw Error('Unexpected slot')
  const convert = current.transform(slot.pub.sender, slot.role)
  slot.installed = true
  const gap = gaps[options.index] = { last: 0, peak: 0, at: 0 }
  await readable.pipeThrough(new TransformStream<Frame, Frame>({
    transform(frame, controller) {
      if (current.signal.aborted || !frame.data.byteLength) return
      if (probe && probe.index === options.index && probe.packets.length < 256) {
        const bytes = new Uint8Array(frame.data)
        const timestamp = probe.packets.length * 20000
        probe.packets.push({ at: performance.timeOrigin + performance.now(), config: bytes[0] >>> 3, bytes: bytes.length })
        probe.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: bytes }))
      }
      try { frame.data = convert(frame.data) } catch (error) {
        if (options.sending) throw error
        slot.rejected++
        return
      }
      const now = performance.now()
      if (gap.last && now - gap.last > gap.peak) { gap.peak = now - gap.last; gap.at = Math.round(now - resetAt) }
      gap.last = now
      slot.frames++
      controller.enqueue(frame)
    },
  })).pipeTo(writable, { signal: current.signal })
}
self.addEventListener('rtctransform', event => {
  const owner = group
  void protect((event as Event & { transformer: Transformer }).transformer).catch(() => {
    if (!owner?.signal.aborted) self.postMessage('failed')
  })
})
