import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { decode } from 'nostr-tools/nip19'
import { localIdentity } from '../../src/identity.js'
import { KithmootNodeError, resumeNodeVeilAdmission, submitNodeVeilAdmission, type NodeClientOptions } from '../../src/kithmoot-node.js'

export interface NodeVeilPolicy { startsAt: number; members: string[] }
export interface AdmittedCircle { id: string; size: number }
export interface NodeVeilRoster extends NodeVeilPolicy { audience: string; endsAt: number }

export const MIN_VEIL_MEMBERS = 2
export const MAX_VEIL_MEMBERS = 64
export const MAX_VEIL_ROSTER_TEXT = 16384
const KEY = /^[0-9a-f]{64}$/

export function readNodeVeilPolicy(value: unknown, endsAt: number | undefined): NodeVeilPolicy {
  if (!value || typeof value !== 'object' || endsAt === undefined) throw Error('Choose a lifetime for the Veil room.')
  const { startsAt, members } = value as Partial<NodeVeilPolicy>
  if (typeof startsAt !== 'number' || !Number.isSafeInteger(startsAt) || startsAt < 0 || startsAt >= endsAt
      || !Array.isArray(members) || members.length < MIN_VEIL_MEMBERS || members.length > MAX_VEIL_MEMBERS
      || members.some(key => typeof key !== 'string' || !KEY.test(key)) || new Set(members).size !== members.length) {
    throw Error('A Veil roster must have 2 to 64 distinct public enrolment keys and a valid room lifetime.')
  }
  return { startsAt, members: [...members].sort() }
}

export function nodeVeilRoster(node: NodeRoomRecord, policy: NodeVeilPolicy): NodeVeilRoster {
  const checked = readNodeVeilPolicy(policy, node.endsAt)
  return { audience: 'wok-room:' + node.room, endsAt: node.endsAt!, ...checked }
}

export function readNodeVeilRoster(text: string, node: NodeRoomRecord): NodeVeilRoster {
  if (text.length > MAX_VEIL_ROSTER_TEXT) throw Error('This Veil roster is too large.')
  let value: Partial<NodeVeilRoster> | undefined
  try { value = JSON.parse(text) as Partial<NodeVeilRoster> } catch { /* The prompt asks for the room's trusted roster. */ }
  if (value?.audience !== 'wok-room:' + node.room || value.endsAt !== node.endsAt) {
    throw Error('Use the private Veil roster the organiser supplied for this room.')
  }
  return nodeVeilRoster(node, readNodeVeilPolicy(value, node.endsAt))
}

export function readEnrolmentKey(text: string): Uint8Array {
  const value = text.trim()
  if (KEY.test(value)) return hexToBytes(value)
  try {
    if (value.startsWith('nsec1') && value.length === 63) {
      const key = decode(value)
      if (key.type === 'nsec') return key.data
    }
  } catch { /* Give a safe error without including key material. */ }
  throw Error('Choose a valid private Veil enrolment key file.')
}

export interface BrowserVeilPrompt {
  node: NodeRoomRecord
  roster?: NodeVeilRoster
  signal?: AbortSignal
  prove: (roster: string, key: File, signal: AbortSignal) => Promise<void>
}
export type AuthoriseBrowserVeil = (node: NodeRoomRecord, deviceSk: Uint8Array, options: NodeClientOptions,
  policy?: NodeVeilPolicy) => Promise<AdmittedCircle | void>

export async function authoriseBrowserVeil(node: NodeRoomRecord, deviceSk: Uint8Array, options: NodeClientOptions,
  policy: NodeVeilPolicy | undefined, prompt: (input: BrowserVeilPrompt) => Promise<void>,
  rememberCircle = false): Promise<AdmittedCircle | void> {
  if (node.endsAt === undefined && !policy) return
  const device = localIdentity(deviceSk), now = options.now ?? (() => Math.floor(Date.now() / 1000))
  const stopped = () => options.signal?.aborted || options.allowed?.() === false
  let result
  try {
    result = await resumeNodeVeilAdmission(node, device, options)
  } catch (error) {
    // Existing finite rooms and older nodes may have no Veil gate. A keeper
    // creating a Veil room requires a positive answer before requesting a grant.
    if (!policy && error instanceof KithmootNodeError && error.status === 404
      && (error.code === 'veil-not-enabled' || error.code === 'not-found' || error.code === undefined)) return
    throw error
  }
  if (stopped()) throw Error('The room changed before the membership check.')
  if ('admission' in result) return
  let challenge = result.challenge
  const roster = policy ? nodeVeilRoster(node, policy) : undefined
  let admitted: AdmittedCircle | undefined
  await prompt({ node, roster, signal: options.signal, async prove(text, file, signal) {
    const proofOptions = { ...options, signal }
    const cancelled = () => signal.aborted || stopped()
    const configuration = roster ?? readNodeVeilRoster(text, node)
    if (file.size > 128) throw Error('Choose the private Veil enrolment key file.')
    const key = readEnrolmentKey(await file.text())
    try {
      if (cancelled()) throw Error('The room changed before the membership check.')
      if (challenge.expiresAt <= now()) {
        const next = await resumeNodeVeilAdmission(node, device, proofOptions)
        if ('admission' in next) return
        challenge = next.challenge
      }
      const { createAnonymousAdmissionGate } = await import('nostr-veil/profiles')
      if (cancelled()) throw Error('The room changed before the membership check.')
      let request
      try {
        request = createAnonymousAdmissionGate(configuration)
          .createRequest(challenge, bytesToHex(deviceSk), bytesToHex(key), now())
      } catch {
        throw Error('This enrolment key and roster could not prove membership for this room.')
      }
      // Resolve the optional reader before committing admission. A missing
      // web asset must not leave the node ahead of the local join.
      const circle = rememberCircle && !policy
        ? (await import('nostr-veil/proof')).createTrustCircle(configuration.members) : undefined
      if (cancelled()) throw Error('The room changed before the membership check.')
      await submitNodeVeilAdmission(node, device, request, proofOptions)
      if (circle && !cancelled()) admitted = { id: circle.circleId, size: circle.size }
    } finally { key.fill(0) }
  } })
  return admitted
}
