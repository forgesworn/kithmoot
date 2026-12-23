import { localIdentity, type ParticipantIdentity } from '../../src/identity.js'
import type { RoomSession } from '../../src/session.js'
import type { SignedRtpCall } from './forwarded-rtp-call.js'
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

/** The RTP trial owns a dedicated node login and a single relay transport.
 * Call only for an approved generation. A change of route requires a new
 * authenticated offer and answer. Never restart with an unverified answer. */
export async function openNodeRtpPeer(
  node: NodeRoomRecord,
  identity: ParticipantIdentity,
  access: () => Promise<NodeDeviceAccess>,
  lifetime: { signal: AbortSignal; retire(): void },
  options: Pick<NonNullable<Parameters<typeof nodeCallFactory>[3]>, 'PeerConnection' | 'fetcher' | 'now' | 'monotonic' | 'allowed'> = {},
): Promise<RTCPeerConnection> {
  const { signal } = lifetime
  const retired = () => { if (!signal.aborted) lifetime.retire() }
  let managed: Awaited<ReturnType<typeof nodeCallFactory>> | undefined
  try {
    signal.throwIfAborted()
    managed = await nodeCallFactory(node, identity, access, {
      ...options, signal, onUnavailable: retired, onCallRefused: retired,
      rebuildPeers: () => { retired(); return true },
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
    const peer = managed.factory() as unknown as RTCPeerConnection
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
