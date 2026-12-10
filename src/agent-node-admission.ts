import { bytesToHex } from '@noble/hashes/utils.js'
import { getPublicKey } from 'nostr-tools/pure'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { ParticipantIdentity } from './identity.js'
import { localIdentity } from './identity.js'
import { createDeviceCredential } from './credential.js'
import { beginNodeJoin } from './node-admission.js'
import { openNodeDeviceAccess, type NodeDeviceSnapshot } from './node-device-access.js'
import {
  KithmootNodeError, nodeRoomTransport, resumeNodeVeilAdmission, submitNodeVeilAdmission, type NodeClientOptions, type NodeRelayOptions,
} from './kithmoot-node.js'

export interface AgentNodeOptions extends NodeClientOptions, NodeRelayOptions {
  /** A dedicated private enrolment key and the organiser's roster, for Veil rooms. */
  veil?: { audience: string; startsAt: number; endsAt: number; members: string[]; key: Uint8Array }
}

export async function admitAgentOnNode(node: NodeRoomRecord, identity: ParticipantIdentity, key: Uint8Array, name: string,
  options: AgentNodeOptions & { now: () => number }) {
  const { now } = options, device = localIdentity(key)
  if (node.endsAt === undefined) throw Error('Use a hosted meeting with a fixed end time for a bot.')
  const claim = await createDeviceCredential({ identity, devicePubkey: getPublicKey(key), roomId: node.room, now,
    expiresAt: Math.min(now() + 86400, node.endsAt) })
  const veil = await resumeNodeVeilAdmission(node, device, options).catch(error => {
    if (!options.veil && error instanceof KithmootNodeError && error.status === 404
      && (error.code === 'veil-not-enabled' || error.code === 'not-found' || error.code === undefined)) return
    throw error
  })
  if (veil && 'challenge' in veil) {
    const roster = options.veil
    if (!roster || roster.audience !== 'wok-room:' + node.room || roster.endsAt !== node.endsAt) {
      throw Error('Supply this meeting’s private Veil roster and a dedicated enrolment key.')
    }
    const { createAnonymousAdmissionGate } = await import('nostr-veil/profiles')
    const request = createAnonymousAdmissionGate({ audience: roster.audience, startsAt: roster.startsAt,
      endsAt: roster.endsAt, members: roster.members }).createRequest(veil.challenge, bytesToHex(key), bytesToHex(roster.key), now())
    await submitNodeVeilAdmission(node, device, request, options)
  }
  const result = await beginNodeJoin({ node, deviceSk: key, credential: claim, name, ...options }).result
  if (result === 'denied') throw Error('The keeper declined the bot’s join request.')
  let snapshot: NodeDeviceSnapshot | undefined
  const access = await openNodeDeviceAccess(node, device, result.grant, {
    load: async () => snapshot,
    save: async value => { snapshot = value },
  }, options).catch(error => { result.secret.fill(0); throw error })
  try {
    if ((await access.refresh()).state !== 'active') throw Error('The bot’s room grant is no longer active.')
    const transport = nodeRoomTransport(node, device, 'room', { ...options, allowed: access.allowed })
    return { ...result, access, transport }
  } catch (error) {
    access.close()
    result.secret.fill(0)
    throw error
  }
}
