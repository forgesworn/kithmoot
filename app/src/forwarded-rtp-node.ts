import { localIdentity, type ParticipantIdentity } from '../../src/identity.js'
import type { RoomSession } from '../../src/session.js'
import { verifyRtpAnswer } from '../../src/realtime/rtp-admission.js'
import { relayOnly, type SignedRtpCall } from './forwarded-rtp-call.js'
import { assertNodeCallFactory, nodeCallFactory, nodeRoomTransport, type NodeDeviceAccess, type NodeRelayOptions } from '../../src/kithmoot-node.js'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { Event as NostrEvent } from 'nostr-tools/pure'
import { KINDS } from '../../src/kinds.js'
import { guardedWebSocket } from '../../src/guarded-websocket.js'
import type { RelayPoolClient } from '../../src/relay-pool.js'
import { confirmRtpRelayPair, gatherRtpRelayOffer } from './forwarded-rtp-route.js'
import { sameRtpOffer, repairSound } from '../../src/realtime/rtp-layout.js'
import { rtpRoster } from './forwarded-rtp-keeper.js'

type Active = ReturnType<SignedRtpCall['open']>

type PendingSignal = { wire: string; current: () => boolean }
const signals = new WeakMap<RelayPoolClient, Map<string, PendingSignal>>()

/** Reserve call wraps on this trial's room socket for live, scoped
 * publications. Check again at the underlying send, after NIP-42 and
 * any retries. A queued frame cannot outlive its authorising generation.
 * Other room traffic and ordinary room transports are unchanged. */
export function rtpRoomTransport(node: NodeRoomRecord, identity: ParticipantIdentity, options: NodeRelayOptions = {}) {
  const pending = new Map<string, PendingSignal>()
  const Base = options.websocketImplementation ?? globalThis.WebSocket
  const socket = guardedWebSocket(Base, data => {
    if (typeof data !== 'string') return false
    const frame = JSON.parse(data)
    if (!Array.isArray(frame)) return false
    if (frame[0] !== 'EVENT' || frame[1]?.kind !== KINDS.SIGNAL_WRAP) return true
    const permit = pending.get(frame[1].id)
    return !!permit && frame.length === 2 && permit.wire === JSON.stringify(frame[1]) && permit.current()
  })
  const relay = nodeRoomTransport(node, identity, 'room', { ...options, websocketImplementation: socket })
  signals.set(relay, pending)
  return relay
}

export async function publishRoomSignal(relay: RelayPoolClient, event: NostrEvent, current: () => boolean) {
  const pending = signals.get(relay)
  const copy = structuredClone(event)
  if (!pending || copy.kind !== KINDS.SIGNAL_WRAP || pending.size >= 64 || pending.has(copy.id) ||
      relay.closed || !current()) throw Error('Unavailable room signal')
  pending.set(copy.id, { wire: JSON.stringify(copy), current })
  try {
    await relay.publish(copy)
    if (relay.closed || !current()) throw Error('Withdrawn room signal')
  } finally { pending.delete(copy.id) }
}

// Keep the initial burst below the node's 128-event live queue even if
// every sender starts together. The remaining headroom is for room traffic.
// Acknowledgements release individual slots without waiting for a whole row.
export async function publishRtpBatch(grants: ReadonlyMap<string, NostrEvent>, write: (event: NostrEvent) => Promise<void>) {
  if (grants.size < 1 || grants.size > 31) throw Error('Unexpected grant count')
  const entries = grants.values()
  const width = Math.min(grants.size, Math.floor(96 / (grants.size + 1)))
  let failed = false
  async function send() {
    while (!failed) {
      const next = entries.next()
      if (next.done) return
      try { await write(next.value) } catch (e) { failed = true; throw e }
    }
  }
  await Promise.all(Array.from({ length: width }, send))
}

/** One device-authenticated keeper writer per call generation, starting
 * at invitation time. At most one invitation, one decision and
 * one grant per other join, even when a decision follows early grants.
 * The main room socket continues to monitor membership and collect replies. */
export function keeperRtpPublisher(room: RoomSession, node: NodeRoomRecord, secret: Uint8Array,
  signal: AbortSignal, options: NodeRelayOptions = {}, invited?: readonly string[]) {
  const device = localIdentity(secret)
  const call = room.call?.id, join = room.callJoin, epoch = room.epoch
  signal.throwIfAborted()
  room.assertNodeRtpTrial(node)
  if (!call || !join || device.pubkey !== room.device) throw Error('Inactive RTP publisher')
  // A round names who it is for, and its own check follows those people. The
  // first form is for a roster that may not change at all.
  const roster = invited ? undefined : rtpRoster(room, call, join)
  const snapshot = JSON.stringify(roster)
  const remaining = new Map((invited ?? roster!.map(m => m.device)).filter(device => device !== room.device).map(device => [device, 2]))
  const deadline = performance.now() + 20_000
  let group: Active | undefined, started = false, stopped = false, complete = false, writing = 0, granted = false
  // Everyone in the approved audience has an invitation, a decision and a
  // grant. Somebody invited who never answered is owed nothing more.
  const finished = () => granted && !writing && !!group && group.members.every(m => !remaining.get(m.device))
  function allowed() {
    if (stopped || signal.aborted || performance.now() >= deadline) return false
    try {
      room.assertNodeRtpTrial(node)
      return room.call?.id === call && room.callJoin === join && room.epoch === epoch &&
        (options.allowed?.() ?? true) && (group ? group.verify() : !roster || JSON.stringify(rtpRoster(room, call!, join!)) === snapshot)
    } catch { return false }
  }
  const carrier = nodeRoomTransport(node, device, 'room', { ...options, allowed })
  const timer = setTimeout(stop, 20_000)
  const off = room.onChange(() => { if (!allowed()) stop() })
  signal.addEventListener('abort', stop, { once: true })
  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    off()
    signal.removeEventListener('abort', stop)
    group?.signal.removeEventListener('abort', stop)
    carrier.close()
    if (!complete) group?.close()
  }
  function check(ok: boolean) {
    if (!ok || !allowed()) {
      stop()
      throw Error('Unavailable RTP publication')
    }
  }
  async function write(event: NostrEvent) {
    try {
      check(true)
      writing++
      await carrier.publish(event)
      check(true)
      writing--
      if (finished()) { complete = true; stop() }
    } catch (e) { stop(); throw e }
  }
  return {
    stop,
    get complete() { return complete },
    bind(active: Active) {
      check(!group && active.nodeId === node.event.id && active.verify())
      group = active
      group.signal.addEventListener('abort', stop, { once: true })
    },
    async send(event: NostrEvent) {
      const copy = structuredClone(event)
      const recipients = copy.tags.filter(t => t[0] === 'p')
      const to = recipients[0]?.[1] ?? ''
      const left = remaining.get(to) ?? 0
      check(copy.kind === KINDS.SIGNAL_WRAP && recipients.length === 1 && left > 0)
      remaining.set(to, left - 1)
      await write(copy)
    },
    async publish(active: Active) {
      try {
        check(!started && active === group)
        started = true
        const grants = active.publish(secret)
        check((invited ? grants.size === active.members.length - 1 : grants.size === remaining.size) && [...grants.keys()].every(key => remaining.has(key)))
        let left = grants.size
        await publishRtpBatch(grants, event => { if (--left === 0) granted = true; return write(event) })
      } catch (e) { stop(); active.close(); throw e }
    },
  }
}

/** Taken from the current authenticated group. The signalling exchange
 * receives the complete local offer and never gets access to the peer. */
export interface RtpRotation {
  readonly operator: string
  readonly digest: string
  readonly label: string
  /** Local, authenticated generation currently using the transport.
   * Absent while detached. No network reply may supply these values. */
  current?(): Pick<RtpRotation, 'operator' | 'digest' | 'label'> | undefined
  exchange(offer: string, signal: AbortSignal): Promise<{ answer: string; proof: string }>
  proven?(): void
  progress?(phase: 'offer' | 'gathered' | 'exchange' | 'verify' | 'relay' | 'ice' | 'layout' | 'signature' | 'apply' | 'answered'): void
}

function iceIdentity(sdp: string) {
  const values = new Set(Array.from(sdp.matchAll(/^a=ice-ufrag:(\S+)\s*$/gm), m => m[1]))
  if (values.size !== 1) throw Error('Expected a single bundled transport')
  return [...values][0]
}

// A relay login change cannot authorise new tracks, a different direction
// or another endpoint certificate. Ignore connection addresses and ports.
function mediaBinding(sdp: string) {
  // WebRTC can reorder attributes when exposing a description. Compare
  // them within each section, retaining the order of the media slots.
  return JSON.stringify(sdp.split(/(?=^m=)/m).map(section => section.split(/\r?\n/).flatMap(line => {
    if (line.startsWith('m=')) {
      const [kind, port, transport] = line.split(' ')
      return [[kind, port === '0', transport].join(' ')]
    }
    if (/^a=fingerprint:/.test(line)) return [line.toLowerCase()]
    if (/^a=(?:mid:|ptime:|sendonly$|recvonly$|inactive$|sendrecv$)/.test(line)) return [line]
    return []
  }).sort()))
}

// Only the scheduled node renewal starts this exchange. Its proof
// deadline and selected candidate recheck are owned by nodeCallFactory.
async function restart(peer: RTCPeerConnection, rotation: RtpRotation, signal: AbortSignal, broken = false) {
  const active = () => rotation.current ? rotation.current() : rotation
  const { digest, label } = active() ?? {}
  const check = () => {
    signal.throwIfAborted()
    const now = active()
    if (!now || now.operator !== rotation.operator || now.digest !== digest || now.label !== label)
      throw Error('Relay generation withdrawn')
  }
  if (!digest || !label || ![digest, label].every(v => /^[0-9a-f]{64}$/.test(v)))
    throw Error('Missing relay generation')
  check()
  const previous = peer.localDescription?.sdp
  const remote = peer.remoteDescription?.sdp
  if (!previous || !remote || peer.signalingState !== 'stable' ||
      peer.getConfiguration().iceTransportPolicy !== 'relay') throw Error('Inactive transport')
  rotation.progress?.('offer')
  const initial = await peer.createOffer({ iceRestart: true })
  check()
  await peer.setLocalDescription({ type: 'offer', sdp: repairSound(initial.sdp ?? '') })
  // On a network that lets nothing through to this relay, look for another way.
  await gatherRtpRelayOffer(peer, signal, broken ? 3000 : undefined, broken)
  rotation.progress?.('gathered')
  const offer = peer.localDescription?.sdp
  if (!offer || !relayOnly(offer) || iceIdentity(offer) === iceIdentity(previous) ||
      mediaBinding(offer) !== mediaBinding(previous)) throw Error('Invalid relay restart offer')
  check()
  rotation.progress?.('exchange')
  const { answer, proof } = await rotation.exchange(offer, signal)
  check()
  rotation.progress?.('verify')
  if (!sameRtpOffer(offer, peer.localDescription?.sdp) || peer.remoteDescription?.sdp !== remote)
    throw Error('Relay restart superseded')
  rotation.progress?.('relay')
  if (!relayOnly(answer)) throw Error('Invalid restart route')
  rotation.progress?.('ice')
  if (iceIdentity(answer) === iceIdentity(remote)) throw Error('Stale relay answer')
  rotation.progress?.('layout')
  if (mediaBinding(answer) !== mediaBinding(remote)) throw Error('Changed relay layout')
  rotation.progress?.('signature')
  if (!verifyRtpAnswer(rotation.operator, digest, label, offer, answer, proof))
    throw Error('Invalid relay restart answer')
  check()
  rotation.progress?.('apply')
  await peer.setRemoteDescription({ type: 'answer', sdp: answer })
  check()
  rotation.progress?.('answered')
}

type NodePeerOptions = Pick<NonNullable<Parameters<typeof nodeCallFactory>[3]>,
  'PeerConnection' | 'fetcher' | 'now' | 'monotonic' | 'allowed' | 'requiredTurnUrl'> & { rotation?: RtpRotation }
type PeerLifetime = { signal: AbortSignal; retire(): void }

/** Start only after the signed successor decision and teardown of the
 * previous audience. Gather a single fresh TURN route in parallel with
 * grant delivery. Never expose a peer to the offer builder until the
 * local admission worker confirms that exact generation has all grants. */
export function prepareNodeRtpPeer(
  node: NodeRoomRecord, identity: ParticipantIdentity, access: () => Promise<NodeDeviceAccess>,
  lifetime: PeerLifetime, digest: string, options: NodePeerOptions = {},
) {
  const { signal } = lifetime
  signal.throwIfAborted()
  if (!/^[0-9a-f]{64}$/.test(digest) || (options.rotation && options.rotation.digest !== digest))
    throw Error('Missing approved relay generation')
  const now = options.monotonic ?? (() => performance.now())
  const deadline = now() + 10_000
  let used = false
  let expired = false
  let interrupt: (() => void) | undefined
  const clear = () => {
    clearTimeout(timer)
    signal.removeEventListener('abort', retire)
    interrupt = undefined
  }
  function retire() {
    if (expired) return
    expired = true
    interrupt?.()
    clear()
    if (!signal.aborted) lifetime.retire()
  }
  const timer = setTimeout(retire, 10_000)
  signal.addEventListener('abort', retire, { once: true })
  const opened = createNodeRtpPeer(node, identity, access, lifetime, options, true)
  // A refusal may arrive before the worker receives its last grant.
  void opened.catch(retire)
  return async (granted: () => Promise<string | undefined>) => {
    try {
      if (used || expired || signal.aborted || now() >= deadline) throw Error('Unavailable relay preparation')
      used = true
      const cancelled = new Promise<never>((_, reject) => {
        interrupt = () => reject(Error('Relay preparation interrupted'))
      })
      const peer = await Promise.race([opened, cancelled])
      // Recheck the local worker *after* the login, including one that
      // completed late. A controller's count of delivered events cannot
      // prove that the recipient has installed the current keys.
      const current = await Promise.race([granted(), cancelled])
      if (expired || signal.aborted || current !== digest || now() >= deadline || peer.signalingState !== 'stable' ||
          peer.localDescription || peer.remoteDescription || peer.getTransceivers().length)
        throw Error('Unexpected prepared peer state')
      clear()
      return peer
    } catch (error) { retire(); throw error }
  }
}

/** The RTP trial owns a dedicated node login and a single relay transport.
 * Call only for an approved generation. A change of route requires a new
 * authenticated offer and answer. Never restart with an unverified answer. */
export async function openNodeRtpPeer(
  node: NodeRoomRecord,
  identity: ParticipantIdentity,
  access: () => Promise<NodeDeviceAccess>,
  lifetime: PeerLifetime, options: NodePeerOptions = {},
): Promise<RTCPeerConnection> {
  return createNodeRtpPeer(node, identity, access, lifetime, options, false)
}

/** A phone that changes network, or a train in a tunnel, breaks the way to the
 * relay and nothing else. For this long the connection may be mended where it
 * is, with a new relay login and the node's signed answer, so that nobody else
 * notices. The forwarder gives a silent connection up after 30 seconds, and
 * some seconds have passed before this end sees that anything is wrong. */
export const MEND_MS = 20_000
const PROVE_MS = 3000

async function createNodeRtpPeer(
  node: NodeRoomRecord, identity: ParticipantIdentity, access: () => Promise<NodeDeviceAccess>,
  lifetime: PeerLifetime, options: NodePeerOptions, preGatherRelay: boolean,
): Promise<RTCPeerConnection> {
  const { signal } = lifetime
  const { rotation, ...configOptions } = options
  const binding = rotation && Object.freeze({
    operator: rotation.operator, digest: rotation.digest, label: rotation.label,
    exchange: rotation.exchange.bind(rotation), proven: rotation.proven?.bind(rotation),
    progress: rotation.progress?.bind(rotation), current: rotation.current?.bind(rotation),
  })
  const retired = () => { if (!signal.aborted) lifetime.retire() }
  let managed: Awaited<ReturnType<typeof nodeCallFactory>> | undefined
  let up = false, broken: ReturnType<typeof setTimeout> | undefined
  signal.addEventListener('abort', () => clearTimeout(broken), { once: true })
  /** Up again. Whether by itself or by a restart, prove the route once more. */
  const prove = async (peer: RTCPeerConnection): Promise<void> => {
    for (const until = performance.now() + PROVE_MS; ;) {
      try {
        await confirmRtpRelayPair(peer, signal, () => {
          const ms = until - performance.now()
          if (ms <= 0 || peer.connectionState !== 'connected') throw Error('Unproven relay route')
          return ms
        }, 'offer')
        clearTimeout(broken)
        broken = undefined
        return
      } catch {
        if (signal.aborted || peer.connectionState !== 'connected') return
        if (performance.now() >= until) return retired()
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
  }
  try {
    signal.throwIfAborted()
    managed = await nodeCallFactory(node, identity, access, {
      ...configOptions, signal, preGatherRelay, onCallRefused: retired,
      // The factory asks again until the present login ends, and says so then.
      onUnavailable: error => { if (!up || error.reason !== 'unavailable') retired() },
      rebuildPeers: (context, _recovery, keep) => {
        // Not rebuilt: the factory installs the new login and calls [restart].
        if (binding && broken && !keep?.has(binding.label) && (!context || context.remoteDevice === binding.label)) return false
        // The factory uses the original local handle for this connection
        // throughout its lifetime. Only the current label signs a restart.
        if (!binding || !keep?.has(binding.label)) retired()
        return true
      },
      onPeer(peer) {
        // Local close() need not dispatch a connectionstatechange.
        const close = peer.close.bind(peer)
        let closed = false
        peer.close = () => {
          if (closed) return
          closed = true
          try { close() } finally { retired() }
        }
        peer.addEventListener('connectionstatechange', () => {
          const state = peer.connectionState
          if (state === 'closed' || state === 'failed' && !(up && binding)) return retired()
          if (state === 'connected') {
            up = true
            if (broken) void prove(peer)
          } else if (up && binding && !signal.aborted && (state === 'disconnected' || state === 'failed')) broken ??= setTimeout(retired, MEND_MS)
        })
      },
    })
    signal.throwIfAborted()
    assertNodeCallFactory(managed.factory, node, identity.pubkey)
    const connection = managed.factory(binding && { tier: 'turn', remoteDevice: binding.label })
    const peer = connection as unknown as RTCPeerConnection
    if (binding) {
      if (!managed.factory.onIceRestartReady || ![binding.operator, binding.label, binding.digest]
        .every(value => /^[0-9a-f]{64}$/.test(value))) throw Error('Missing approved relay binding')
      managed.factory.onIceRestartReady(connection, () => {
        void restart(peer, binding, signal, broken !== undefined).catch(retired)
      }, () => { if (!signal.aborted) binding.proven?.() })
    }
    const config = peer.getConfiguration()
    if (config.iceTransportPolicy !== 'relay' || config.bundlePolicy !== 'max-bundle' || !config.iceServers?.length)
      throw Error('Missing node relay transport')
    signal.throwIfAborted()
    return peer
  } catch (error) {
    try { managed?.close() } finally { retired() }
    throw error
  }
}
