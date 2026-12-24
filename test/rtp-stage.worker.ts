// Synthetic room with independent device and identity keys in each worker.
// The controller supplies a test invitation, operator pin and approval.
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { hexToBytes } from '@noble/hashes/utils'
import { rtpRoomTransport } from '../app/src/forwarded-rtp-node.js'
import { spryHash } from '../src/spry.js'
import { CALL_ROUTES } from '../src/call-routes.js'
import { RoomSession } from '../src/session.js'
import { localIdentity } from '../src/identity.js'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { inviteRtpMeeting } from '../app/src/forwarded-rtp-meeting.js'
import { readRtpDecision, sealRtpDecisions } from '../src/realtime/rtp-decision.js'
import type { RtpPermission } from '../src/realtime/rtp-readiness.js'
import { rtpRoster, watchRtpRequests } from '../app/src/forwarded-rtp-keeper.js'
import { watchNodeRtp } from '../app/src/forwarded-rtp-inbox.js'
import { RtpFramePipes, type RtpFrameTransformer } from '../app/src/forwarded-rtp-transforms.js'
import type { SignedRtpCall } from '../app/src/forwarded-rtp-call.js'
import init from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import type { SingularRole, TrackAdvert, TrackRole } from '../src/types.js'
import { rtpSourceAdverts } from '../app/src/forwarded-rtp-sources.js'
import { newPublication, type Publication } from '../src/realtime/wire.js'
import { PacketRing } from './rtp-stage.trace.mjs'

const secret = generateSecretKey()
const local = getPublicKey(secret)
let inbox: Awaited<ReturnType<typeof watchNodeRtp>>, operator: string, pinnedNode: NodeRoomRecord
let approveRemoval: ReturnType<typeof inbox.afterRemoval> | undefined
let collecting: Awaited<ReturnType<typeof watchRtpRequests>> | undefined
const route = new AbortController()
let room: RoomSession, relay: ReturnType<typeof rtpRoomTransport>
let loginPayload: string, websocketImplementation: typeof WebSocket
let plannedChange = false
let references: TrackAdvert[] = [], adverts: TrackAdvert[] = []
let claims: Partial<Record<SingularRole, number>> = {}
async function join({ url, invitation, call, node, operatorKey, token, heartbeatAdvanceMs, heartbeatWindowMs }: {
  url: string; invitation: string; call: string; node: NodeRoomRecord; operatorKey: string; token: string
  heartbeatAdvanceMs?: number; heartbeatWindowMs?: number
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
  relay = rtpRoomTransport(node, localIdentity(secret), { websocketImplementation })
  room = new RoomSession({
    identity: localIdentity(generateSecretKey()), deviceSk: secret, secret: hexToBytes(invitation),
    // Keep the normal room reply jitter. Simultaneous arrivals can
    // share a single presence answer on the keeper's room connection.
    // Choose the offset locally once. No roster, device ID or shared clock.
    timing: { heartbeatAdvanceMs: heartbeatAdvanceMs ?? Math.floor(Math.random() * ((heartbeatWindowMs ?? 0) + 1)) },
    epochSettleMs: 0, fleetwing: () => { throw Error('Unexpected mesh') },
    node, authority: node.authority, transport: relay,
  })
  await room.join([], {})
  await room.setCall({ id: call, since: Math.floor(Date.now() / 1000) })
  operator = operatorKey
  pinnedNode = node
  await watch()
  return identity()
}

// The synthetic controller never receives a private keeper decision.
let confirmMeeting: Awaited<ReturnType<typeof inviteRtpMeeting>> | undefined
// Fixture only. Verify at delivery. The envelope has a shorter lifetime
// than the signed permit that this negative check resends after renewal.
let initialDecision: NonNullable<ReturnType<typeof readRtpDecision>> | undefined
let permissions: RtpPermission[] | undefined
const permitted = (device: string, participant: string, role: TrackRole) =>
  !room.removed.has(participant) && !!permissions?.some(m =>
    m.device === device && m.participant === participant && m.roles.includes(role))

// Ask the disposable keeper outside this worker to instruct the node.
let instructed: ((ok: boolean) => void) | undefined
let throughNode = false
async function instruct(action: string, value: unknown) {
  if (instructed) throw Error('Keeper instruction already pending')
  const done = new Promise<boolean>(resolve => { instructed = resolve })
  self.postMessage({ update: 'keeper', action, value })
  const ok = await done
  instructed = undefined
  if (!ok) throw Error('Node refused the keeper')
}
const announce = () => throughNode ? (routes: unknown, devices: readonly string[]) => instruct('open', { routes, devices }) : undefined

async function meeting(action: string, data: { key: number[]; devices?: string[] }) {
  const key = Uint8Array.from(data.key)
  data.key.fill(0)
  try {
    if (action === 'inviteMeeting') {
      const roster = rtpRoster(room, room.call!.id, room.callJoin!)
      if (permissions || data.devices?.length !== roster.length || data.devices[0] !== local)
        throw Error('Unexpected keeper roster')
      // The synthetic host chose two presenters. Read each identity and
      // active join on the keeper's own room connection.
      permissions = data.devices.map((device, i) => {
        const member = roster.find(m => m.device === device)
        if (!member) throw Error('Missing approved room join')
        return { ...member, roles: i < 2 ? ['mic', 'camera', 'screen', 'screen-audio'] : ['mic', 'camera'] }
      })
      confirmMeeting = await inviteRtpMeeting(room, pinnedNode, relay, {
        signal: inbox.signal, close: inbox.close, keeperStart: inbox.keeperStart,
        async sendKeeperEnvelope(event) {
          if (event.tags.some(t => t[0] === 'p' && t[1] === local)) {
            const decision = readRtpDecision(pinnedNode, event, secret)
            if (decision) initialDecision = decision
          }
          await inbox.sendKeeperEnvelope(event)
        },
      }, key, permissions, permitted)
      return true
    }
    if (action === 'approveMeeting') {
      if (!confirmMeeting) throw Error('No keeper invitation')
      const approve = confirmMeeting
      confirmMeeting = undefined
      const projection = await approve(key, announce())
      const wire = JSON.stringify(projection)
      for (const m of permissions!) for (const field of [m.device, m.participant, m.join])
        if (wire.includes(field)) throw Error('Private membership in operator projection')
      return projection
    }
    if (action === 'renewMeeting') return await inbox.renewMeeting(key, permitted,
      throughNode ? (digest, expires) => instruct('renew', { digest, expires }) : undefined)
    // Resend the original, still unexpired permit in fresh envelopes.
    // A duplicate relay event would test only relay deduplication.
    const previous = initialDecision
    initialDecision = undefined
    if (!previous || !group?.verify() || group.digest !== previous.digest || inbox.status().renewals !== 1)
      throw Error('Missing prior keeper approval')
    const age = Math.floor(Date.now() / 1000) - previous.permit.issued
    await Promise.all(sealRtpDecisions(pinnedNode, previous.plan, previous.permit, key).map(inbox.sendKeeperEnvelope))
    return age
  } finally { key.fill(0) }
}

function identity() {
  return { room: room.roomId, epoch: room.epoch, participant: room.participant, device: local, join: room.callJoin, sid: room.sid }
}

async function watch() {
  inbox = await watchNodeRtp(room, pinnedNode, relay, secret, { operator, signal: route.signal, websocketImplementation, onOpen: listen })
}

// Wall time inside the signed transforms in the opt-in synthetic run.
let clockAudio = false
// Opt-in on one test host. Keep recent RTP clock values and arrival times
// for generated audio. No samples, keys, identifiers or addresses.
let traceAudio = false
const traces = new Map<number, PacketRing>()
let soundCost: { at: number; openMs: number; sealMs: number; videoMs: number } | undefined
function listen(current: ReturnType<SignedRtpCall['open']>) {
  group = current
  pipes = new RtpFramePipes(!clockAudio ? current : {
    signal: current.signal, digest: current.digest, slots: current.slots, close: () => current.close(),
    transform(sender, role) {
      const convert = current.transform(sender, role)
      const key = role === 'mic' || role === 'screen-audio' ? (sender === local ? 'sealMs' : 'openMs') : 'videoMs'
      return frame => {
        const cost = soundCost
        if (!cost) return convert(frame)
        const at = performance.now()
        try { return convert(frame) } finally { cost[key] += performance.now() - at }
      }
    },
  })
  const call = room.call!.id, epoch = room.epoch
  const joined = room.callJoin
  current.signal.addEventListener('abort', () => {
    let hold = false
    try {
      room.assertNodeRtpTrial(pinnedNode)
      if (group === current && joined === room.callJoin && room.call?.id === call) {
        adverts = rtpSourceAdverts(references, [])
        void room.advertise(adverts, claims).catch(() => route.abort())
      }
      const members = room.participants().filter(v => v.call?.id === call).flatMap(v => v.call!.devices)
      hold = plannedChange && !inbox.signal.aborted && !route.signal.aborted && joined === room.callJoin && room.call?.id === call &&
        room.epoch === epoch && members.includes(local) && members.length >= 2 && members.length !== current.members.length
    } catch { /* Withdraw completely. */ }
    plannedChange = false
    self.postMessage(hold ? 'handoff' : 'revoked')
  }, { once: true })
  for (const { sender, id, role } of current.slots)
    slots.push({ pub: { sender, id }, role, frames: 0, rejected: 0 })
}

let resetAt = 0
let restarting: { index: number; first?: number } | undefined
const gaps: { last: number; peak: number; at: number }[] = []
let pipes: RtpFramePipes | undefined
let group: ReturnType<SignedRtpCall['open']> | undefined
const slots: { pub: Publication; role: TrackRole; frames: number; rejected: number }[] = []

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
      case 'keeper-done': return instructed?.(data.arg === true)
      case 'node-request': {
        const { kind, tags, created_at, content } = data.arg, url = String(tags[0]?.[1])
        if (!throughNode || kind !== 27235 || content !== '' || ![CALL_ROUTES.offer, CALL_ROUTES.select].some(path => url === pinnedNode.origin + path))
          throw Error('Unexpected node request')
        return self.postMessage(await localIdentity(secret).signEvent({ kind, tags, created_at, content }))
      }
      case 'login': {
        const { kind, tags, created_at, content } = data.arg
        if (!group?.verify() || !['https://forwarded.example', 'https://node.example'].includes(pinnedNode.origin) ||
          kind !== 27235 || content !== '' || !Number.isSafeInteger(created_at) ||
          Math.abs(created_at - Date.now() / 1000) > 30 || !/^[A-Za-z0-9_-]{43}$/.test(tags[3]?.[1]) ||
          JSON.stringify(tags) !== JSON.stringify([['u', pinnedNode.origin + '/v1/credentials'], ['method', 'POST'],
            ['payload', loginPayload], ['nonce', tags[3][1]]])) throw Error('Unexpected login')
        return self.postMessage(await localIdentity(secret).signEvent({ kind, tags, created_at, content }))
      }
      case 'identity':
        clockAudio = data.arg.clockAudio === true
        traceAudio = data.arg.traceAudio === true
        throughNode = data.arg.throughNode === true
        return self.postMessage(await join(data.arg))
      case 'present': return self.postMessage(room.participants().filter(v => v.call?.id === room.call?.id)
        .reduce((n, v) => n + Object.keys(v.callJoins ?? {}).length, 0))
      case 'next': {
        if (!group?.signal.aborted || probe) throw Error('Previous media still active')
        group = pipes = undefined
        initialDecision = undefined
        slots.length = gaps.length = 0
        traces.clear()
        if (!room.call) {
          inbox.close()
          // A fresh room grant can arrive after the node closed the old
          // socket. Re-authenticate before publishing the returning join.
          if (data.arg.readmitted) relay.reconnect?.()
          await room.setCall({ id: data.arg.call, since: Math.floor(Date.now() / 1000) })
          await watch()
        } else if (data.arg.removed) {
          // Only the two continuing presenters choose both presentation
          // tracks. Keep them muted until the replacement sources are bound.
          references = references.map(({ role }) => ({ role, trackId: newPublication(local).id }))
          adverts = rtpSourceAdverts(references, [])
          await room.advertise(adverts, claims)
          approveRemoval = inbox.afterRemoval(() => references.map(t => t.role),
            { publishOnApproval: data.arg.publishOnApproval === true })
        } else inbox.next()
        return self.postMessage(identity())
      }
      case 'inviteMeeting': case 'approveMeeting': case 'renewMeeting': case 'staleMeeting':
        return self.postMessage(await meeting(data.method, data.arg))
      case 'request': {
        const id = () => newPublication(local).id
        const { presenter } = data.arg
        // Synthetic adverts use independent track IDs, as in an ordinary
        // room. The private publication IDs stay in the approved call.
        const at = Math.floor(Date.now() / 1000)
        const roles: TrackRole[] = presenter ? ['mic', 'camera', 'screen', 'screen-audio'] : ['mic', 'camera']
        references = roles.map(role => ({ role, trackId: id() }))
        adverts = rtpSourceAdverts(references, [])
        claims = { mic: at, monitor: at }
        await room.advertise(adverts, claims)
        await inbox.request({ mic: id(), camera: id(), ...(presenter && { screen: id(), 'screen-audio': id() }) })
        return self.postMessage(true)
      }
      case 'recover': {
        const key = Uint8Array.from(data.arg)
        data.arg.fill(0)
        try {
          if (!approveRemoval) throw Error('No removal to approve')
          const approve = approveRemoval
          approveRemoval = undefined
          // The signed ceiling allows only the original presenters to share.
          const routes = await approve(key, (device, participant, role) =>
            !room.removed.has(participant) && room.participants().some(v => v.participant === participant &&
              v.call?.id === room.call?.id && v.call?.devices.includes(device)) &&
            ['mic', 'camera', 'screen', 'screen-audio'].includes(role), announce())
          return self.postMessage(routes)
        } finally { key.fill(0) }
      }
      case 'roster': {
        if (collecting) throw Error('Keeper is already waiting')
        collecting = await watchRtpRequests(room, pinnedNode, relay, route.signal)
        return self.postMessage(collecting.roster)
      }
      case 'declarations': {
        if (!collecting) throw Error('Missing request window')
        const events = await collecting.take()
        collecting = undefined
        return self.postMessage(events)
      }
      case 'distribute':
        room.assertNodeRtpTrial(pinnedNode)
        await Promise.all(data.arg.map((event: import('nostr-tools/pure').Event) => inbox.sendKeeperEnvelope(event)))
        return self.postMessage(true)
      case 'layout':
        if (!group?.verify()) throw Error('Missing signed layout')
        return self.postMessage(group.slots.map(({ id, local, sibling, screen, video }) => ({ id, local, sibling, screen, video })))
      case 'prepare':
        if (!group?.verify() || plannedChange) throw Error('Inactive trial')
        plannedChange = true
        return self.postMessage(true)
      case 'grantedDigest':
        return self.postMessage(inbox.grantedDigest())
      case 'binding':
        if (!group?.verify()) throw Error('Missing active group')
        return self.postMessage({ operator, label: group.label, digest: group.digest, nodeId: group.nodeId,
          serial: inbox.status().serial, device: local, call: room.call?.id, epoch: room.epoch, join: room.callJoin })
      case 'media-roles': {
        const bound = group!
        let initial = true
        bound.watchMediaRoles(roles => {
          if (initial) self.postMessage(roles)
          else self.postMessage({ update: 'media-roles', roles, digest: bound.digest })
          initial = false
        })
        return
      }
      case 'capture': {
        const bound = group
        if (!bound?.verify() || bound.digest !== data.arg.digest || !Array.isArray(data.arg.live))
          throw Error('Inactive source generation')
        const allowed = new Set(bound.slots.filter(s => s.local).map(s => s.role))
        if (data.arg.live.some((role: TrackRole) => !allowed.has(role)) ||
            (data.arg.live.includes('mic') && !bound.mediaRoles().microphoneOwner))
          throw Error('Unapproved source')
        if (data.arg.live.includes('screen') && !adverts.some(t => t.role === 'screen')) {
          references = references.map(t => t.role === 'screen' ? { ...t, trackId: newPublication(local).id } : t)
        }
        adverts = rtpSourceAdverts(references, data.arg.live)
        await room.advertise(adverts, claims)
        if (group === bound && bound.verify()) return self.postMessage(true)
        // Keep this a refusal. Distinguish a lost room or relay from
        // transform retirement without logging identifiers or adverts.
        const status = !bound.signal.aborted ? 'replaced' : route.signal.aborted ? 'route'
          : inbox.signal.aborted ? 'inbox' : room.closed || room.credentialLapsed ? 'room'
          : room.awaitingEpoch ? 'epoch' : !room.call ? 'left'
          : room.participants().filter(v => v.call?.id === room.call?.id)
            .reduce((n, v) => n + v.call!.devices.length, 0) !== bound.members.length ? 'roster' : 'retired'
        return self.postMessage({ stopped: status })
      }
      case 'adverts': {
        if (!group?.verify()) throw Error('Inactive source generation')
        const views = room.participants()
        const privateIds = new Set(group.slots.map(s => s.id))
        return self.postMessage(group.slots.map(slot => {
          const rows = views.flatMap(v => v.tracks.filter(t => t.device === slot.sender && t.role === slot.role))
          if (rows.length > 1 || rows.some(t => privateIds.has(t.trackId))) throw Error('Invalid room advert')
          return rows.length === 0 ? 'absent' : rows[0].muted ? 'muted' : 'live'
        }))
      }
      case 'monitor': {
        if (!group?.verify() || typeof data.arg !== 'boolean') throw Error('Missing approved audio')
        claims = { mic: claims.mic, ...(data.arg && { monitor: room.nextRoleClaim('monitor') }) }
        await room.advertise(adverts, claims)
        return self.postMessage(group.mediaRoles().monitorOwner === data.arg)
      }
      case 'authenticate':
        return self.postMessage(group!.authenticate(data.arg.offer, data.arg.answer, data.arg.proof, data.arg.retired))
      case 'publish': {
        await inbox.publish()
        return self.postMessage(true)
      }
      case 'status': return self.postMessage(inbox.status())
      case 'remove': {
        // Only the disposable keeper receives the fixture authority. RoomSession
        // signs and publishes the same room change as the ordinary keeper.
        const key = Uint8Array.from(data.arg.key)
        try {
          room.assertNodeRtpTrial(pinnedNode, relay)
          const removed = data.arg.participant
          if (!group?.verify() || getPublicKey(key) !== pinnedNode.authority || removed === room.participant ||
              !group.members.some(m => m.participant === removed)) throw Error('Unexpected keeper removal')
          const before = room.epoch
          await room.rekey({ authoritySk: key, removed: [removed], by: room.participant })
          if (room.epoch !== before + 1 || !room.removed.has(removed)) throw Error('Room did not remove guest')
          return self.postMessage(room.epoch)
        } finally { key.fill(0) }
      }
      case 'removed':
        return self.postMessage(room.removed.has(data.arg) && !room.awaitingEpoch && !!group?.signal.aborted)
      case 'depart':
        await room.setCall(null)
        return self.postMessage(true)
      case 'arm-arrival': {
        const slot = slots[data.arg]
        if (!slot || (slot.role !== 'screen-audio' && slot.role !== 'mic') || slot.pub.sender === local || restarting)
          throw Error('Invalid restart sound receiver')
        restarting = { index: data.arg }
        return self.postMessage(true)
      }
      case 'arrival': {
        if (restarting?.index !== data.arg.index || !restarting?.first) throw Error('Missing signed audio after restart')
        const firstMs = Math.round(restarting.first - data.arg.since)
        restarting = undefined
        return self.postMessage(firstMs)
      }
      case 'probe-start': return self.postMessage(probeStart(data.arg))
      case 'probe-stop': return self.postMessage(await probeStop(data.arg))
      case 'sound-begin':
        if (!clockAudio || soundCost || !group?.verify()) throw Error('Invalid audio window')
        soundCost = { at: performance.now(), openMs: 0, sealMs: 0, videoMs: 0 }
        return self.postMessage(true)
      case 'sound-end': {
        if (!soundCost || !group?.verify()) throw Error('Inactive audio window')
        const { at, openMs, sealMs, videoMs } = soundCost
        soundCost = undefined
        return self.postMessage({ workerMs: Math.round(performance.now() - at), openMs: Math.round(openMs),
          sealMs: Math.round(sealMs), videoMs: Math.round(videoMs) })
      }
      case 'reset':
        resetAt = performance.now()
        for (const gap of gaps) if (gap) { gap.peak = gap.at = 0; gap.last = resetAt }
        return self.postMessage(true)
      case 'counts': return self.postMessage(slots.map(({ frames, rejected }, i) =>
        ({ frames, rejected, installed: pipes?.installed(i), gapMs: Math.round(gaps[i]?.peak ?? 0), atMs: gaps[i]?.at,
          // A gap still open at this reading is not in the peak yet.
          ...(traceAudio && { openMs: gaps[i]?.last ? Math.round(performance.now() - gaps[i].last) : undefined }) })))
      case 'audio-trace': return self.postMessage([...traces].map(([slot, ring]) => [slot, ring.rows()]))
      case 'withdraw': {
        const ok = group?.signal.aborted
        route.abort()
        await room.leave()
        relay.close()
        secret.fill(0)
        return self.postMessage(ok)
      }
      default: throw Error('Unexpected command')
    }
  } catch { route.abort(); self.postMessage('failed') }
}

type Frame = RTCEncodedAudioFrame | RTCEncodedVideoFrame
async function protect({ options, readable, writable }: RtpFrameTransformer) {
  const slot = slots[options.index], current = group
  if (!slot || !current || !pipes) throw Error('Unexpected slot')
  const gap = gaps[options.index] = { last: 0, peak: 0, at: 0 }
  // Only the synthetic test worker measures its own generated share tone.
  if (slot.role === 'screen-audio' && slot.pub.sender === local) {
    readable = readable.pipeThrough(new TransformStream<Frame, Frame>({
      transform(frame, controller) {
        if (current.signal.aborted || !frame.data.byteLength) return
        if (probe && probe.index === options.index && probe.packets.length < 256) {
          const bytes = new Uint8Array(frame.data)
          const timestamp = probe.packets.length * 20000
          probe.packets.push({ at: performance.timeOrigin + performance.now(), config: bytes[0] >>> 3, bytes: bytes.length })
          probe.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: bytes }))
        }
        controller.enqueue(frame)
      },
    }))
  }
  const trace = traceAudio && (slot.role === 'mic' || slot.role === 'screen-audio') ? new PacketRing() : undefined
  if (trace) traces.set(options.index, trace)
  await pipes.connect({ options, readable, writable }, (accepted, frame) => {
    if (!accepted) { slot.rejected++; return }
    const now = performance.now()
    trace?.add(frame!.getMetadata().rtpTimestamp ?? -1, performance.timeOrigin + now)
    if (restarting && restarting.index === options.index) restarting.first ??= performance.timeOrigin + now
    if (gap.last && now - gap.last > gap.peak) { gap.peak = now - gap.last; gap.at = Math.round(now - resetAt) }
    gap.last = now
    slot.frames++
  })
}
self.addEventListener('rtctransform', event => {
  const owner = group
  const { transformer } = event as Event & { transformer: RtpFrameTransformer }
  void protect(transformer).catch(error => {
    // A failed active transform closes its group before rejecting.
    // Report only its category and position in this disposable layout.
    const reason = error?.message === 'Unexpected end of RTP transform' ? 'ended'
      : error?.message === 'Unexpected RTP transform binding' ? 'binding' : 'stream'
    self.postMessage({ update: 'trial-transform', reason, index: transformer.options.index })
    if (!owner?.signal.aborted) self.postMessage('failed')
  })
})
