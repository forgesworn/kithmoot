import { localIdentity, type ParticipantIdentity } from '../../src/identity.js'
import type { RoomSession } from '../../src/session.js'
import { verifyRtpAnswer } from '../../src/realtime/rtp-admission.js'
import { relayOnly, type SignedRtpCall } from './forwarded-rtp-call.js'
import { assertNodeCallFactory, nodeCallFactory, nodeRoomTransport, type NodeDeviceAccess, type NodeRelayOptions } from '../../src/kithmoot-node.js'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'

/** One authenticated connection per publisher and generation. The node
 * transport checks the guard at each write. Every envelope is addressed
 * separately, including when several go out on the same connection. */
export async function publishNodeRtpGrants(
  room: RoomSession, node: NodeRoomRecord, group: ReturnType<SignedRtpCall['open']>,
  deviceSecret: Uint8Array, options: NodeRelayOptions = {},
) {
  const allowed = () => {
    try {
      room.assertNodeRtpTrial(node)
      return group.verify() && (options.allowed?.() ?? true)
    } catch { return false }
  }
  let carrier: ReturnType<typeof nodeRoomTransport> | undefined
  const stop = () => carrier?.close()
  try {
    const device = localIdentity(deviceSecret)
    if (device.pubkey !== room.device || group.nodeId !== node.event.id || !allowed()) throw Error('Inactive RTP session')
    const grants = group.publish(deviceSecret)
    carrier = nodeRoomTransport(node, device, 'room', { ...options, allowed })
    group.signal.addEventListener('abort', stop, { once: true })
    const active = carrier
    await Promise.all([...grants.values()].map(event => active.publish(event)))
    if (!allowed()) throw Error('RTP session withdrawn')
  } catch (error) {
    group.close()
    throw error
  } finally {
    group.signal.removeEventListener('abort', stop)
    stop()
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
    if (/^a=(?:mid:|sendonly$|recvonly$|inactive$|sendrecv$)/.test(line)) return [line]
    return []
  }).sort()))
}

function gathered(peer: RTCPeerConnection, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    function check() {
      // Immediately after setLocalDescription Chromium can still report
      // the previous gathering round as complete with no new candidate.
      if (!signal.aborted && (peer.iceGatheringState !== 'complete' ||
          !relayOnly(peer.localDescription?.sdp ?? ''))) return
      peer.removeEventListener('icegatheringstatechange', check)
      signal.removeEventListener('abort', check)
      if (signal.aborted) reject(Error('Withdrawn relay restart'))
      else resolve()
    }
    peer.addEventListener('icegatheringstatechange', check)
    signal.addEventListener('abort', check)
    check()
  })
}

// Only the scheduled node renewal starts this exchange. Its proof
// deadline and selected candidate recheck are owned by nodeCallFactory.
async function restart(peer: RTCPeerConnection, rotation: RtpRotation, signal: AbortSignal) {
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
  await peer.setLocalDescription(initial)
  await gathered(peer, signal)
  rotation.progress?.('gathered')
  const offer = peer.localDescription?.sdp
  if (!offer || !relayOnly(offer) || iceIdentity(offer) === iceIdentity(previous) ||
      mediaBinding(offer) !== mediaBinding(previous)) throw Error('Invalid relay restart offer')
  check()
  rotation.progress?.('exchange')
  const { answer, proof } = await rotation.exchange(offer, signal)
  check()
  rotation.progress?.('verify')
  if (peer.localDescription?.sdp !== offer || peer.remoteDescription?.sdp !== remote)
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
  'PeerConnection' | 'fetcher' | 'now' | 'monotonic' | 'allowed'> & { rotation?: RtpRotation }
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
  try {
    signal.throwIfAborted()
    managed = await nodeCallFactory(node, identity, access, {
      ...configOptions, signal, preGatherRelay, onUnavailable: retired, onCallRefused: retired,
      rebuildPeers: (_context, _recovery, keep) => {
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
          if (peer.connectionState === 'failed' || peer.connectionState === 'closed') retired()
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
        void restart(peer, binding, signal).catch(retired)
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
