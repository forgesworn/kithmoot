import { quietRoomTransport, type QuietRoomOptions, type QuietRoomTransport } from './quiet.js'
import { base64urlnopad } from '@scure/base'
import { randomBytes } from '@noble/hashes/utils'
import { readNodeRoom, readNodeTurnPorts, recoverNodeClosure, readNodeCloseReceipt, readNodeOperationReceipt, verifyNodeRoomGrant,
  type NodeRoomRecord, type NodeCloseReceipt, type NodeTurnPorts } from '@forgesworn/fold-kit/node-room'
import type { Event } from 'nostr-tools/pure'
import type { AdmissionChallenge, AnonymousAdmissionRequest } from 'nostr-veil/profiles'
import type { ParticipantIdentity, UnsignedEvent } from './identity.js'
import { verifyEventUncached } from './verify.js'
import { parseGroupEvent, type GroupEvent, type ParsedGrant, type ParsedReset } from './group-grants.js'
import { spryHash, type SpryCredential, type SpryOffer } from './spry.js'
import { NostrRelayPool, type RelayTransport, type RelayPoolClient } from './relay-pool.js'
import type { PeerContext, PeerFactory, RTCPeerConnectionLike } from './peer.js'
import { callRelayPeerConnection, callRelaySetConfiguration } from './turn-configuration.js'
import { ROTATION_MARGIN_MS, ROTATION_POLL_MS, ROTATION_RECHECK_MS, localUfrag, movedToNewLogin, rotationWindow, selectedLocal } from './node-call-rotation.js'
import { pollHex, pollObject, readPollCircle, readPollMotion, VEIL_POLL_ROUTES, VEIL_POLL_MAX_QUESTION, VEIL_POLL_MAX_VOTERS,
  type VeilPollLink, type VeilPollView } from './veil-room-poll.js'
import type { Contribution } from 'nostr-veil/proof'
import { RECAP_ROUTES } from './veil-recap-routes.js'
import { HOST_ROUTES } from './host-routes.js'
import { CALL_ANSWER_BYTES, CALL_ROUTES } from './call-routes.js'

export class KithmootNodeError extends Error {
  /** `code` is the node's own short reason for a refusal, when it gave one. */
  constructor(readonly status: number, readonly reason: 'unavailable' | 'refused' | 'invalid' | 'expired' | 'signer', readonly code?: string) {
    super(reason === 'signer' ? 'Your signer could not sign the request. It was not sent to your node. Check your signer and try again.'
      : reason === 'unavailable' ? 'Your KithMoot node cannot be reached.' : reason === 'expired' ? 'Your access to this node has expired.' : reason === 'refused' ? 'Your KithMoot node refused this request.' : 'Your KithMoot node returned invalid information.')
  }
}
export interface NodeClientOptions { fetcher?: typeof fetch; now?: () => number; signal?: AbortSignal; allowed?: () => boolean; /** For one request. */ timeoutMs?: number }
export interface NodeRoomEnrolmentOptions extends NodeClientOptions {
  /** Reserve a separate, room-bound TURN registration for a fresh device
   * key. Owner-created timed rooms only. Needs its own signed TURN grant. */
  forwarderDevice?: string
  veil?: { startsAt: number; members: readonly string[] }
}
type NodeVeilAdmission = { sessionPubkey: string; expiresAt: number }
export interface NodeRelayOptions { websocketImplementation?: typeof WebSocket; now?: () => number; allowed?: () => boolean }
/** `hosted` marks a node somebody else owns, on which `owner` holds a host
 * grant: they may enrol rooms there and nothing else an owner may do. */
export interface PairedKithmootNode { v: 1; origin: string; serviceKey: string; owner: string; turnPorts?: NodeTurnPorts; hosted?: true }
/** What a host may learn about their own grant on someone else's node. */
export interface NodeHostGrant { state: 'active' | 'grace'; rooms: number; guests: number; expiration: number; open: number }
export interface NodeOwnerStatus {
  v: 1; version: string; ready: boolean; paired: boolean; rooms: number; devices: number; pending: number
  turnReady: boolean; relayReady: boolean; storeBytes?: number
  /** The call relay's ports in use against the node's port count. Absent
   *  from a node that predates it, or while the relay has not reported. */
  callCapacity?: NodeCallCapacity
}
export interface NodeCallCapacity { v: 1; allocations: number; capacity: number; full: boolean; refused: boolean }
export type NodeClosePhase = 'publishing' | 'draining' | 'teardown' | 'erasing' | 'done'
export interface NodeCloseInstruction { operation: string; deadline: number; reset: GroupEvent; closure: Event; events: Event[] }
export interface NodeCloseStatus { phase: NodeClosePhase; receipt?: NodeCloseReceipt }
export interface NodePairingLink { origin: string; code: string; expiresAt: number }
export type NodeDeviceAccess =
  /** `callsFull` is the node's word on whether another call can start; absent
   *  when it does not say, as an older node does not. */
  | { state: 'active'; grant: ParsedGrant; offer: SpryOffer; callsFull?: boolean; secondBellWatch?: true; /** The node forwards this room's calls, and nothing else may carry them. */ callForwarding?: true }
  | { state: 'removed'; grant: ParsedGrant }
  | { state: 'reset'; reset: ParsedReset }
  | { state: 'closed'; closure: Event }
  /** The node's operator closed the room. The node says so itself: this is
   *  not the keeper's signed closure and never authorises deleting a copy. */
  | { state: 'withdrawn' }
  | { state: 'ended' }
const KEY = /^[a-f0-9]{64}$/
const paths = new Set(['/node/v1/claim', '/node/v1/enrol', '/groups/v1/events', '/node/v1/access', '/node/v1/close',
  '/node/v1/operation', '/node/v1/status', '/node/v1/veil/challenge', '/node/v1/veil/admit', '/v1/credentials', VEIL_POLL_ROUTES.manage, RECAP_ROUTES.manage, HOST_ROUTES.mine, ...Object.values(CALL_ROUTES)])

function invalid(): never { throw new KithmootNodeError(0, 'invalid') }
function nodeOrigin(raw: unknown): string {
  if (typeof raw !== 'string') return invalid()
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.origin !== raw || url.port || !url.hostname.includes('.') || /^[0-9.]+$/.test(url.hostname)
    || /\.(localhost|local|internal|home|invalid)$/.test(url.hostname)) return invalid()
  return url.origin
}
function pinned(node: NodeRoomRecord, now: number): NodeRoomRecord {
  const value = readNodeRoom(node.event, Math.min(now, node.endsAt === undefined ? now : node.endsAt - 1), node.authority)
  return value ?? invalid()
}
async function body(response: Response, { limit = 65536, anyType = false, accessPoll = false } = {}): Promise<Record<string, unknown>> {
  if (!anyType && !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) return invalid()
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0
  try {
    for (;;) {
      // A timeout can land after the HTTP 200 headers. A failed stream
      // read has supplied no access decision. The existing permission
      // and login still expire on their original deadlines.
      const { done, value } = await reader.read().catch(error => {
        if (accessPoll) throw new KithmootNodeError(response.status, 'unavailable')
        throw error
      })
      if (done) break
      length += value.length
      if (length > limit) return invalid()
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  const bytes = new Uint8Array(length); let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!result || typeof result !== 'object' || Array.isArray(result)) return invalid()
  return result as Record<string, unknown>
}
/** The short reason a node gives with a refusal, such as
 * `device-already-granted`. Best effort: anything else reads as none. */
async function refusalCode(response: Response): Promise<string | undefined> {
  try {
    const code = (await body(response, { limit: 4096, anyType: true })).error
    return typeof code === 'string' && /^[a-z0-9-]{1,64}$/.test(code) ? code : undefined
  } catch { return undefined }
}
/** Exact signed request to one pinned HTTPS origin. Never sends cookies,
 * follows redirects, or tries another service after refusal. */
async function request(origin: string, path: string, value: unknown, identity: ParticipantIdentity, options: NodeClientOptions = {}): Promise<Record<string, unknown>> {
  if (options.signal?.aborted || options.allowed?.() === false) throw new KithmootNodeError(403, 'refused')
  if (!paths.has(path) || !KEY.test(identity.pubkey)) return invalid()
  const url = nodeOrigin(origin) + path, content = JSON.stringify(value), now = (options.now ?? (() => Math.floor(Date.now() / 1000)))()
  const unsigned: UnsignedEvent = { kind: 27235, created_at: now, content: '', tags: [['u', url], ['method', 'POST'], ['payload', spryHash(content)], ['nonce', base64urlnopad.encode(randomBytes(32))]] }
  const expected = JSON.stringify(unsigned)
  let signed: Event
  try { signed = await identity.signEvent(unsigned) }
  catch { throw new KithmootNodeError(0, 'signer') }
  if (!signed || typeof signed !== 'object') return invalid()
  const template: UnsignedEvent = JSON.parse(expected)
  const signedAt = (options.now ?? (() => Math.floor(Date.now() / 1000)))()
  const proof: Event = { ...template, created_at: signed.created_at, pubkey: signed.pubkey, id: signed.id, sig: signed.sig }
  if (signed.pubkey !== identity.pubkey || signed.kind !== template.kind || !Number.isSafeInteger(signed.created_at) || signed.created_at < signedAt - 60 || signed.created_at > signedAt + 30 || signed.content !== ''
    || JSON.stringify(signed.tags) !== JSON.stringify(template.tags) || !verifyEventUncached(proof)) return invalid()
  return postNodeJson(url, content, options, 'Nostr ' + btoa(JSON.stringify(proof)))
}

async function postNodeJson(url: string, content: string, options: NodeClientOptions, authorization?: string): Promise<Record<string, unknown>> {
  if (options.signal?.aborted || options.allowed?.() === false) throw new KithmootNodeError(403, 'refused')
  let status = 0
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 6000)
  try {
    const response = await (options.fetcher ?? fetch)(url, { method: 'POST', body: content,
      headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
      credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout })
    status = response.status
    if (!response.ok) throw new KithmootNodeError(status, status === 408 || status === 425 || status === 429 || status >= 500 ? 'unavailable' : 'refused', await refusalCode(response))
    return await body(response, { accessPoll: url.endsWith('/node/v1/access'), ...(url.endsWith(CALL_ROUTES.offer) && { limit: CALL_ANSWER_BYTES }) })
  } catch (error) { if (error instanceof KithmootNodeError) throw error; throw new KithmootNodeError(status, status ? 'invalid' : 'unavailable') }
}

/** One request about a private group call, to the node the room's keeper
 * signed for. See node-calls.ts, which decides what may be asked again. */
export function nodeCallRequest(record: NodeRoomRecord, path: typeof CALL_ROUTES[keyof typeof CALL_ROUTES], value: Record<string, unknown>,
  identity: ParticipantIdentity, options: NodeClientOptions = {}): Promise<Record<string, unknown>> {
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))(), node = pinned(record, now)
  if (node.existing || node.endsAt === undefined || now >= node.endsAt) return Promise.reject(new KithmootNodeError(0, 'expired'))
  return request(node.origin, path, { room: node.room, ...value }, identity, options)
}

async function nodeInfo(origin: string, options: NodeClientOptions): Promise<Record<string, unknown>> {
  try {
    const response = await (options.fetcher ?? fetch)(origin + '/node/v1/info', { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000) })
    if (!response.ok) throw new KithmootNodeError(response.status, 'refused')
    return await body(response)
  } catch (error) { if (error instanceof KithmootNodeError) throw error; throw new KithmootNodeError(0, 'unavailable') }
}

/** Whether the room's own node offers to forward private group calls. */
export async function nodeForwardsCalls(record: NodeRoomRecord, options: NodeClientOptions = {}): Promise<boolean> {
  const node = pinned(record, (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  const info = await nodeInfo(nodeOrigin(node.origin), options)
  return info.v === 1 && info.profile === 'kithmoot-node/1' && info.origin === node.origin
    && info.serviceKey === node.serviceKey && Object.hasOwn(info, 'callForwarding') && info.callForwarding === 1
}

/** Check for an opt-in on the pinned node without disclosing any call data. */
export async function nodeSupportsRecap(record: NodeRoomRecord, options: NodeClientOptions, multiple = false) {
  const node = pinned(record, (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  const info = await nodeInfo(nodeOrigin(node.origin), options)
  return info.v === 1 && info.profile === 'kithmoot-node/1' && info.origin === node.origin
    && info.serviceKey === node.serviceKey && Object.hasOwn(info, 'recapPilot') && info.recapPilot === true
    && (!multiple || Object.hasOwn(info, 'collectiveRequests') && info.collectiveRequests === true)
}

export function manageNodeRecap(record: NodeRoomRecord, authority: ParticipantIdentity,
  command: { action: 'open'; proposal: Event } | { action: 'renew' | 'close' | 'handle'; id: string }, options: NodeClientOptions = {}) {
  const node = pinned(record, (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  if (node.authority !== authority.pubkey) return invalid()
  return request(node.origin, RECAP_ROUTES.manage, { ...command, room: node.room }, authority, options)
}

/** A shared call ticket, never the member's account or room device. */
export function postNodeRecap(record: NodeRoomRecord, ticket: string, offer: { id: string; envelope: string } | undefined,
  options: NodeClientOptions = {}) {
  const node = pinned(record, (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  if (!pollHex(ticket)) return invalid()
  const url = nodeOrigin(node.origin) + (offer ? RECAP_ROUTES.offer : RECAP_ROUTES.view)
  return postNodeJson(url, JSON.stringify(offer ? { ticket, id: offer.id, envelope: offer.envelope } : { ticket }), options)
}

type VeilPollCommand = { action: 'list' } | { action: 'open'; motion: Event; members: readonly string[] }
  | { action: 'prepare'; poll: string } | { action: 'publish'; poll: string; tally: Event }

/** The only identity used by poll management is this room's authority. */
export function manageNodeRoomPoll(record: NodeRoomRecord, authority: ParticipantIdentity, command: VeilPollCommand,
  options: NodeClientOptions = {}) {
  const node = pinned(record, (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  if (node.authority !== authority.pubkey) return invalid()
  return request(node.origin, VEIL_POLL_ROUTES.manage, { ...command, room: node.room }, authority, options)
}

function pollAddress(link: VeilPollLink, path: string): string {
  if (!pollHex(link.poll) || link.ticket !== undefined && (!pollHex(link.ticket) || !pollHex(link.authority))) return invalid()
  return nodeOrigin(link.origin) + path
}

/** A viewer needs a pinned poll link. The private invitation additionally carries its roster ticket. */
export async function readNodeRoomPoll(link: VeilPollLink, options: NodeClientOptions = {}): Promise<VeilPollView> {
  const value = await postNodeJson(pollAddress(link, VEIL_POLL_ROUTES.view),
    JSON.stringify({ poll: link.poll, ticket: link.ticket }), options)
  const { poll, question, closesAt, phase } = value
  if (poll !== link.poll || typeof question !== 'string' || !question || question.length > VEIL_POLL_MAX_QUESTION
    || typeof closesAt !== 'number' || !Number.isSafeInteger(closesAt) || closesAt <= 0
    || phase !== 'open' && phase !== 'closed' && phase !== 'no-quorum' && phase !== 'counted') return invalid()
  const view: VeilPollView = { poll, question, closesAt, phase }
  if (link.ticket !== undefined) {
    const config = readPollMotion(value.motion, link.authority, link.poll)
    if (config.motion.content !== question || config.closesAt !== closesAt) return invalid()
    view.motion = config.motion
    view.members = readPollCircle(value.members).members
  } else if (value.motion !== undefined || value.members !== undefined || value.tally !== undefined) return invalid()
  if (phase !== 'counted') return view
  const counts = value.counts
  if (!pollObject(counts, ['ayes', 'noes', 'turnout'])
    || typeof counts.ayes !== 'number' || typeof counts.noes !== 'number' || typeof counts.turnout !== 'number'
    || ![counts.ayes, counts.noes].every(count => Number.isSafeInteger(count) && count >= 0)
    || counts.ayes + counts.noes !== counts.turnout || counts.turnout > (view.members?.length ?? VEIL_POLL_MAX_VOTERS)) return invalid()
  view.counts = { ayes: counts.ayes, noes: counts.noes, turnout: counts.turnout }
  if (view.members) view.tally = value.tally as Event
  return view
}

/** The proof authenticates the ballot. This request carries no account or room device signature. */
export async function castNodeRoomPollBallot(link: VeilPollLink, contribution: Contribution, options: NodeClientOptions = {}): Promise<void> {
  if (link.ticket === undefined) return invalid()
  const answer = await postNodeJson(pollAddress(link, VEIL_POLL_ROUTES.ballot),
    JSON.stringify({ poll: link.poll, ticket: link.ticket, contribution }), options)
  if (answer.accepted !== true || answer.keyImage !== contribution.keyImage) return invalid()
}
export function parseKithmootNodePairingLink(fragment: string, now = Math.floor(Date.now() / 1000)): NodePairingLink {
  try {
    if (!fragment.startsWith('#kithmoot-node=') || fragment.length > 2048) return invalid()
    const raw = JSON.parse(new TextDecoder().decode(base64urlnopad.decode(fragment.slice(15))))
    if (Object.keys(raw).length !== 4 || raw.v !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(raw.code) || !Number.isSafeInteger(raw.expiresAt)
      || raw.expiresAt <= now || raw.expiresAt > now + 360) throw new KithmootNodeError(0, 'expired')
    return { origin: nodeOrigin(raw.node), code: raw.code, expiresAt: raw.expiresAt }
  } catch (error) { if (error instanceof KithmootNodeError) throw error; return invalid() }
}
export async function claimKithmootNode(link: NodePairingLink, owner: ParticipantIdentity, options: NodeClientOptions = {}): Promise<PairedKithmootNode> {
  if (options.signal?.aborted || options.allowed?.() === false) throw new KithmootNodeError(403, 'refused')
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))()
  if (link.expiresAt <= now || link.expiresAt > now + 360 || !/^[A-Za-z0-9_-]{43}$/.test(link.code)) throw new KithmootNodeError(0, 'expired')
  const origin = nodeOrigin(link.origin)
  const info = await nodeInfo(origin, options)
  if (info.v !== 1 || info.profile !== 'kithmoot-node/1' || info.origin !== origin || typeof info.serviceKey !== 'string' || !KEY.test(info.serviceKey)
    || info.serviceKey === owner.pubkey || info.relay !== `wss://${new URL(origin).host}/events` || info.calls !== 'relay-only' || info.files !== 'off') return invalid()
  const ports = readNodeTurnPorts(info.turnPorts)
  if (!ports) return invalid()
  const result = await request(origin, '/node/v1/claim', { code: link.code }, owner, options)
  if (result.paired !== true) return invalid()
  return { v: 1, origin, serviceKey: info.serviceKey, owner: owner.pubkey, ...(ports.udpTcp === 3478 && ports.tls === 5349 ? {} : { turnPorts: ports }) }
}
/** Use a node somebody else owns, as a host, from its address alone. Nothing
 * is claimed and no code is needed: the node accepts this person's rooms only
 * while its operator's host grant for their key stands. */
export async function openHostedKithmootNode(address: string, host: ParticipantIdentity, options: NodeClientOptions = {}): Promise<PairedKithmootNode> {
  if (options.signal?.aborted || options.allowed?.() === false) throw new KithmootNodeError(403, 'refused')
  let origin: string
  try { const text = address.trim(); origin = nodeOrigin(new URL(/^https:\/\//i.test(text) ? text : `https://${text}`).origin) }
  catch { return invalid() }
  const info = await nodeInfo(origin, options)
  if (info.v !== 1 || info.profile !== 'kithmoot-node/1' || info.origin !== origin || typeof info.serviceKey !== 'string' || !KEY.test(info.serviceKey)
    || info.serviceKey === host.pubkey || info.relay !== `wss://${new URL(origin).host}/events` || info.calls !== 'relay-only' || info.files !== 'off') return invalid()
  if (info.hosts !== true) throw new KithmootNodeError(404, 'refused', 'not-found')
  const ports = readNodeTurnPorts(info.turnPorts)
  if (!ports) return invalid()
  const pair: PairedKithmootNode = { v: 1, origin, serviceKey: info.serviceKey, owner: host.pubkey, ...(ports.udpTcp === 3478 && ports.tls === 5349 ? {} : { turnPorts: ports }), hosted: true }
  await queryNodeHostGrant(pair, host, options)
  return pair
}
/** Refused with the node's code `host-grant-required` when this key has none. */
export async function queryNodeHostGrant(pair: PairedKithmootNode, host: ParticipantIdentity, options: NodeClientOptions = {}): Promise<NodeHostGrant> {
  if (pair.v !== 1 || pair.hosted !== true || pair.owner !== host.pubkey) return invalid()
  const value = await request(pair.origin, HOST_ROUTES.mine, {}, host, options)
  if (value.v !== 1 || value.state !== 'active' && value.state !== 'grace'
    || ['rooms', 'guests', 'expiration', 'open'].some(k => !Number.isSafeInteger(value[k]) || Number(value[k]) < 0)) return invalid()
  return { state: value.state, rooms: Number(value.rooms), guests: Number(value.guests), expiration: Number(value.expiration), open: Number(value.open) }
}
export async function enrolNodeRoom(pair: PairedKithmootNode, record: NodeRoomRecord, owner: ParticipantIdentity, options: NodeRoomEnrolmentOptions = {}): Promise<void> {
  const node = pinned(record, (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  const pairedPorts = readNodeTurnPorts(pair.turnPorts), roomPorts = readNodeTurnPorts(node.turnPorts)
  if (pair.owner !== owner.pubkey || pair.origin !== node.origin || pair.serviceKey !== node.serviceKey || !pairedPorts || !roomPorts
    || pairedPorts.udpTcp !== roomPorts.udpTcp || pairedPorts.tls !== roomPorts.tls) return invalid()
  const { veil, forwarderDevice } = options
  if (forwarderDevice !== undefined && (typeof forwarderDevice !== 'string' || !KEY.test(forwarderDevice) ||
    pair.hosted || node.existing || node.endsAt === undefined || veil !== undefined ||
    [pair.owner, pair.serviceKey, node.authority].includes(forwarderDevice))) return invalid()
  const result = await request(node.origin, '/node/v1/enrol', { room: node.room, authority: node.authority, inviter: node.authority,
    ...(node.endsAt === undefined ? {} : { ends: node.endsAt }), ...(node.existing ? { existing: true } : {}),
    ...(forwarderDevice === undefined ? {} : { forwarderDevice }),
    ...(veil === undefined ? {} : { veil: { startsAt: veil.startsAt, members: veil.members } }) }, owner, options)
  if (result.enrolled !== true || forwarderDevice !== undefined && result.forwarderReserved !== true) return invalid()
}

export async function requestNodeVeilChallenge(record: NodeRoomRecord, device: ParticipantIdentity, options: NodeClientOptions = {}): Promise<AdmissionChallenge> {
  const result = await nodeVeilChallenge(record, device, false, options)
  return 'challenge' in result ? result.challenge : invalid()
}

/** Reuse a committed membership for the current room device, or request a fresh challenge. */
export function resumeNodeVeilAdmission(record: NodeRoomRecord, device: ParticipantIdentity, options: NodeClientOptions = {}) {
  return nodeVeilChallenge(record, device, true, options)
}

async function nodeVeilChallenge(record: NodeRoomRecord, device: ParticipantIdentity, resume: boolean,
  options: NodeClientOptions): Promise<{ challenge: AdmissionChallenge } | { admission: NodeVeilAdmission }> {
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000)), node = pinned(record, clock())
  if (node.endsAt === undefined || node.endsAt <= clock()) throw new KithmootNodeError(0, 'expired')
  const answer = await request(node.origin, '/node/v1/veil/challenge', { room: node.room, ...(resume ? { resume } : {}) }, device, options)
  if (resume && 'sessionPubkey' in answer) {
    if (answer.sessionPubkey !== device.pubkey || answer.expiresAt !== node.endsAt || node.endsAt <= clock()) return invalid()
    return { admission: { sessionPubkey: device.pubkey, expiresAt: node.endsAt } }
  }
  const now = clock(), { applicantPubkey, audience, issuedAt, expiresAt, nonce } = answer
  if (answer.version !== 1 || answer.type !== 'nostr-veil-admission-challenge' || applicantPubkey !== device.pubkey
    || audience !== `wok-room:${node.room}` || typeof nonce !== 'string' || !KEY.test(nonce)
    || typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt < 0 || issuedAt > now + 30
    || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt <= issuedAt
    || expiresAt > node.endsAt || expiresAt - issuedAt > 120) return invalid()
  const { createAdmissionChallenge } = await import('nostr-veil/profiles')
  const challenge = createAdmissionChallenge({ applicantPubkey, audience, issuedAt, expiresAt, nonce })
  return challenge.id === answer.id ? { challenge } : invalid()
}

export async function submitNodeVeilAdmission(record: NodeRoomRecord, device: ParticipantIdentity,
  admission: AnonymousAdmissionRequest, options: NodeClientOptions = {}): Promise<{ sessionPubkey: string; expiresAt: number }> {
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000)), node = pinned(record, clock())
  if (node.endsAt === undefined || node.endsAt <= clock()) throw new KithmootNodeError(0, 'expired')
  const { challenge, presentation, proof } = admission
  if (challenge.applicantPubkey !== device.pubkey || challenge.audience !== `wok-room:${node.room}`) return invalid()
  // Only serialise the wire fields. The caller can attach local state to its objects.
  const outgoing: AnonymousAdmissionRequest = {
    challenge: { version: challenge.version, type: challenge.type, id: challenge.id, applicantPubkey: challenge.applicantPubkey,
      audience: challenge.audience, issuedAt: challenge.issuedAt, expiresAt: challenge.expiresAt, nonce: challenge.nonce },
    presentation: { version: presentation.version, type: presentation.type, applicantPubkey: presentation.applicantPubkey,
      audience: presentation.audience, challengeId: presentation.challengeId, createdAt: presentation.createdAt, signature: presentation.signature },
    proof: { keyImage: proof.keyImage, c0: proof.c0, responses: proof.responses },
  }
  const answer = await request(node.origin, '/node/v1/veil/admit', { room: node.room, request: outgoing }, device, options)
  if (answer.sessionPubkey !== device.pubkey || answer.expiresAt !== node.endsAt || node.endsAt <= clock()) return invalid()
  return { sessionPubkey: device.pubkey, expiresAt: node.endsAt }
}

export async function queryKithmootNodeStatus(pair: PairedKithmootNode, owner: ParticipantIdentity, options: NodeClientOptions = {}): Promise<NodeOwnerStatus> {
  if (pair.v !== 1 || pair.hosted || pair.owner !== owner.pubkey || !KEY.test(pair.serviceKey) || pair.serviceKey === owner.pubkey) return invalid()
  const value = await request(pair.origin, '/node/v1/status', {}, owner, options)
  if (value.v !== 1 || value.serviceKey !== pair.serviceKey || typeof value.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(value.version)
    || ['ready', 'paired', 'turnReady', 'relayReady'].some(k => typeof value[k] !== 'boolean')
    || ['rooms', 'devices', 'pending'].some(k => !Number.isSafeInteger(value[k]) || Number(value[k]) < 0)
    || value.storeBytes !== undefined && (!Number.isSafeInteger(value.storeBytes) || Number(value.storeBytes) < 0)) return invalid()
  return { v: 1, version: value.version, ready: value.ready as boolean, paired: value.paired as boolean, rooms: Number(value.rooms),
    devices: Number(value.devices), pending: Number(value.pending), turnReady: value.turnReady as boolean, relayReady: value.relayReady as boolean,
    ...(value.storeBytes === undefined ? {} : { storeBytes: Number(value.storeBytes) }), ...ownerCallCapacity(value.callCapacity) }
}
/** Additive: a capacity this client cannot read is left out, never a reason
 *  to refuse the rest of the status. */
function ownerCallCapacity(raw: unknown): { callCapacity?: NodeCallCapacity } {
  const value = raw as Partial<Record<keyof NodeCallCapacity, unknown>> | undefined
  if (!value || typeof value !== 'object' || value.v !== 1 || typeof value.full !== 'boolean' || typeof value.refused !== 'boolean'
    || !Number.isSafeInteger(value.allocations) || Number(value.allocations) < 0 || !Number.isSafeInteger(value.capacity) || Number(value.capacity) < 1) return {}
  return { callCapacity: { v: 1, allocations: Number(value.allocations), capacity: Number(value.capacity), full: value.full, refused: value.refused } }
}
/** Version 1 says only full or not; any other shape says nothing. */
function memberCallsFull(raw: unknown): { callsFull?: boolean } {
  const value = raw as { v?: unknown; full?: unknown } | undefined
  return value && typeof value === 'object' && value.v === 1 && typeof value.full === 'boolean' ? { callsFull: value.full } : {}
}
export async function postNodeGrant(record: NodeRoomRecord, event: GroupEvent, authority: ParticipantIdentity, options: NodeClientOptions = {}): Promise<void> {
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))(), node = pinned(record, now)
  const parsed = parseGroupEvent(event, { now, keepers: [node.authority], servers: [new URL(node.origin).hostname] })
  if (!parsed.ok || parsed.parsed.roomId !== node.room || event.pubkey !== authority.pubkey) return invalid()
  if (parsed.parsed.type === 'grant' && parsed.parsed.scopes.some(s => !['turn', 'relay-read', 'relay-write'].includes(s))) return invalid()
  const result = await request(node.origin, '/groups/v1/events', event, authority, options)
  if (result.accepted !== true) return invalid()
}
export async function queryNodeAccess(record: NodeRoomRecord, grantId: string | undefined, device: ParticipantIdentity, options: NodeClientOptions = {}): Promise<NodeDeviceAccess> {
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))(), node = pinned(record, now)
  if (node.endsAt !== undefined && node.endsAt <= now) return { state: 'ended' }
  if (grantId === undefined ? !node.existing : !/^[a-f0-9]{32}$/.test(grantId)) return invalid()
  const value = await request(node.origin, '/node/v1/access', { room: node.room, ...(grantId === undefined ? {} : { grant: grantId }) }, device, options)
  if (value.state === 'closed' && value.by === 'keep' && value.proof === null) return { state: 'withdrawn' }
  if (value.state === 'closed') {
    const closure = recoverNodeClosure(value.proof, node, now)
    return closure ? { state: 'closed', closure } : invalid()
  }
  const parsed = parseGroupEvent(value.event, { now, keepers: [node.authority], servers: [new URL(node.origin).hostname] })
  if (!parsed.ok || parsed.parsed.roomId !== node.room) return invalid()
  const grant = parsed.parsed
  if (value.state === 'reset' && grant.type === 'reset') return { state: 'reset', reset: grant }
  if (grant.type !== 'grant' || grant.device !== device.pubkey || grantId !== undefined && grant.grantId !== grantId) return invalid()
  if (value.state === 'removed' && grant.status === 'revoked') return { state: 'removed', grant }
  if (value.state !== 'active' || !verifyNodeRoomGrant(value.event, node, device.pubkey, now)) return invalid()
  return { state: 'active', grant, offer: readTurnOffer(node, value.offer, now),
    ...memberCallsFull(value.callCapacity), ...(value.secondBellWatch === true ? { secondBellWatch: true } : {}), ...(value.callForwarding === 1 ? { callForwarding: true } : {}) }
}
function readTurnOffer(node: NodeRoomRecord, value: unknown, now: number): SpryOffer {
  const offer = value as Partial<SpryOffer> | undefined
  if (!offer || offer.v !== 1 || offer.endpoint !== node.origin
    || typeof offer.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(offer.token) || !Number.isSafeInteger(offer.expiresAt)
    || offer.expiresAt! <= now || offer.expiresAt! > now + 30 * 86400 + 30) return invalid()
  return { v: 1, endpoint: node.origin, token: offer.token, expiresAt: offer.expiresAt! }
}

/** Four TURN URLs are accepted only for the keeper-signed node record.
 * Existing Spry issuers retain their independent URL rules. */
export async function nodeTurnCredentials(record: NodeRoomRecord, access: Extract<NodeDeviceAccess, { state: 'active' }>, device: ParticipantIdentity, options: NodeClientOptions = {}): Promise<SpryCredential> {
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))(), node = pinned(record, now)
  if (!verifyNodeRoomGrant(access.grant.event, node, device.pubkey, now) || access.offer.endpoint !== node.origin || access.offer.expiresAt <= now) return invalid()
  return issueTurnLogin(node, access.offer.token, access.grant.expiration, device, options)
}

/** The keeper holds a fresh transport identity. Only the resulting short
 * login goes to the forwarder. This does not return member access, a room
 * invitation or authority to receive a media key. */
export async function nodeForwarderCredentials(record: NodeRoomRecord, event: GroupEvent, device: ParticipantIdentity,
  options: NodeClientOptions = {}): Promise<SpryCredential> {
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000)), now = clock(), node = pinned(record, now)
  if (node.existing || node.endsAt === undefined || now >= node.endsAt) return invalid()
  const context = { keepers: [node.authority], servers: [new URL(node.origin).hostname] }
  const signed = parseGroupEvent(event, { ...context, now })
  if (!signed.ok || signed.parsed.type !== 'grant') return invalid()
  const grant = signed.parsed
  if (grant.status !== 'active' || grant.roomId !== node.room || grant.device !== device.pubkey ||
    grant.scopes.length !== 1 || grant.scopes[0] !== 'turn' || grant.expiration <= now) return invalid()
  const answer = await request(node.origin, '/node/v1/access', { room: node.room, grant: grant.grantId }, device, options)
  const checkedAt = clock()
  const current = parseGroupEvent(answer.event, { ...context, now: checkedAt })
  if (answer.state !== 'active' || answer.forwarderReserved !== true || checkedAt >= Math.min(grant.expiration, node.endsAt)
    || !current.ok || current.parsed.event.id !== grant.event.id) return invalid()
  return issueTurnLogin(node, readTurnOffer(node, answer.offer, checkedAt).token, grant.expiration, device, options)
}

async function issueTurnLogin(node: NodeRoomRecord, token: string, expiration: number, device: ParticipantIdentity,
  options: NodeClientOptions): Promise<SpryCredential> {
  const value = await request(node.origin, '/v1/credentials', { grant: token }, device, options)
  const receivedAt = (options.now ?? (() => Math.floor(Date.now() / 1000)))()
  // Authenticated issuance time accommodates small clock differences without
  // extending the server's five-minute lifetime. Missing timestamps keep the
  // older strict local-clock bound; managed peers also have a monotonic cap.
  const issuedAt = value.issuedAt
  if (issuedAt !== undefined && (!Number.isSafeInteger(issuedAt) || Number(issuedAt) > receivedAt + 30 || Number(issuedAt) < receivedAt - 300
    || Number(value.expiresAt) <= Number(issuedAt) || Number(value.expiresAt) > Number(issuedAt) + 300)) return invalid()
  if (!Array.isArray(value.urls) || !value.urls.length || value.urls.length > 4 || new Set(value.urls).size !== value.urls.length || value.urls.some(url => !node.turnUrls.includes(url))
    || typeof value.username !== 'string' || !/^[0-9]{1,12}:[a-f0-9]{24}$/.test(value.username) || typeof value.credential !== 'string' || !/^[A-Za-z0-9+/]{27}=$/.test(value.credential)
    || !Number.isSafeInteger(value.expiresAt) || Number(value.expiresAt) <= receivedAt || issuedAt === undefined && Number(value.expiresAt) > receivedAt + 300
    || Number(value.username.split(':')[0]) !== value.expiresAt || !Number.isSafeInteger(value.accessExpiresAt) || Number(value.accessExpiresAt) < Number(value.expiresAt)
    || Number(value.accessExpiresAt) > Math.min(expiration, node.endsAt ?? Infinity)) return invalid()
  return { urls: value.urls as string[], username: value.username, credential: value.credential, expiresAt: Number(value.expiresAt), accessExpiresAt: Number(value.accessExpiresAt) }
}
export async function closeNodeRoom(record: NodeRoomRecord, instruction: NodeCloseInstruction, authority: ParticipantIdentity,
  options: NodeClientOptions = {}): Promise<NodeCloseStatus> {
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))(), node = pinned(record, now)
  if (authority.pubkey !== node.authority) return invalid()
  const result = await request(node.origin, '/node/v1/close', { room: node.room, ...instruction }, authority, options)
  if (result.operation !== instruction.operation || !['publishing', 'draining', 'teardown', 'erasing', 'done'].includes(String(result.phase))) return invalid()
  if (result.phase !== 'done') return { phase: result.phase as NodeClosePhase }
  const receipt = readNodeCloseReceipt((result.result as Record<string, unknown>)?.receipt, node, instruction.operation, now)
  return receipt ? { phase: 'done', receipt } : invalid()
}
/** Owner-only status polling after the room and its authority key have been
 * deleted. No room id, descriptor or member grant is sent or retained. */
export async function queryNodeCloseOperation(pair: PairedKithmootNode, operation: string, owner: ParticipantIdentity, options: NodeClientOptions = {}): Promise<NodeCloseStatus> {
  if (pair.v !== 1 || pair.owner !== owner.pubkey || !KEY.test(pair.serviceKey) || pair.serviceKey === owner.pubkey || !/^[a-f0-9]{32}$/.test(operation)) return invalid()
  const result = await request(pair.origin, '/node/v1/operation', { operation }, owner, options)
  if (result.operation !== operation || !['publishing', 'draining', 'teardown', 'erasing', 'done'].includes(String(result.phase))) return invalid()
  if (result.phase !== 'done') return { phase: result.phase as NodeClosePhase }
  const receipt = readNodeOperationReceipt((result.result as Record<string, unknown>)?.receipt, pair.serviceKey, operation,
    (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  return receipt ? { phase: 'done', receipt } : invalid()
}
const transports = new WeakMap<RelayTransport, string>()
const factories = new WeakMap<PeerFactory, string>()
export function assertNodeRoomTransport(transport: RelayTransport, node: NodeRoomRecord, device: string): void {
  if (transports.get(transport) !== `${node.event.id}:${device}`) throw new Error('A node room needs its pinned, authenticated relay transport.')
}
/** A quiet existing room keeps its sealed carriers on the same authenticated
 * node partition. Construct the wrapper here so a public transport cannot be
 * mistaken for an authorised node connection. */
export function nodeQuietRoomTransport(record: NodeRoomRecord, identity: ParticipantIdentity, base: RelayTransport, options: QuietRoomOptions): QuietRoomTransport {
  const node = pinned(record, (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  if (!node.existing?.policy?.quiet || JSON.stringify(node.existing.policy) !== JSON.stringify(options.policy)) return invalid()
  assertNodeRoomTransport(base, node, identity.pubkey)
  const quiet = quietRoomTransport(base, options)
  transports.set(quiet, `${node.event.id}:${identity.pubkey}`)
  return quiet
}
export function assertNodeCallFactory(factory: PeerFactory, node: NodeRoomRecord, device: string): void {
  if (factories.get(factory) !== `${node.event.id}:${device}`) throw new Error('A node room needs its relay-only call factory.')
}
/** One partition and one signing identity. There is no account-relay merge,
 * peer relay, public discovery, alternate issuer or shared socket fallback. */
export function nodeRoomTransport(record: NodeRoomRecord, identity: ParticipantIdentity, mode: 'room' | 'ask', options: NodeRelayOptions = {}): RelayPoolClient {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000)), node = pinned(record, now())
  if (mode === 'room' && [node.authority, node.serviceKey].includes(identity.pubkey)) return invalid()
  let closed = false
  const allowed = () => !closed && (node.endsAt === undefined || node.endsAt > now()) && (options.allowed?.() ?? true)
  if (!allowed() || !['room', 'ask'].includes(mode)) throw new KithmootNodeError(403, 'refused')
  const pool = new NostrRelayPool([node.relay], undefined, { websocketImplementation: options.websocketImplementation,
    authentication: [{ url: node.relay, identity, node: { room: node.room, mode } }], sendGuard: allowed, probeQuietMs: 5000 })
  const checkEvent = (event: Event): void => {
      if (!allowed() || [27541, 27542, 27543, 27544].includes(event.kind)) throw new KithmootNodeError(403, 'refused')
      const expiration = event.tags.filter(t => t[0] === 'expiration')
      const existingRoom = node.existing && mode === 'room'
      if (existingRoom && expiration.length === 0) return
      const at = now()
      // In an untimed node room the relay limits each event from its
      // original timestamp, including when it is published later.
      if (mode === 'room' && !existingRoom && node.endsAt === undefined && !Number.isSafeInteger(event.created_at)) return invalid()
      const horizon = 30 * 86400
      const limit = existingRoom ? node.endsAt ?? Infinity : Math.min(
        at + horizon, node.endsAt ?? Infinity,
        mode === 'room' && node.endsAt === undefined ? event.created_at + horizon : Infinity)
      if (expiration.length !== 1 || expiration[0]!.length !== 2 || !/^[1-9][0-9]*$/.test(expiration[0]![1]!)
        || !Number.isSafeInteger(Number(expiration[0]![1])) || Number(expiration[0]![1]) <= at || Number(expiration[0]![1]) > limit
        || mode === 'ask' && event.kind !== 1059) return invalid()
  }
  const transport: RelayPoolClient = {
    async publish(event) { checkEvent(event); await pool.publish(event) },
    async publishGuarded(event, current, settings) {
      checkEvent(event)
      await pool.publishGuarded(event, () => allowed() && current(), settings)
    },
    subscribe(filters, onEvent, onEose) {
      if (!allowed()) throw new KithmootNodeError(403, 'refused')
      return pool.subscribe(filters, (event, via) => { if (allowed()) onEvent(event, via) }, () => { if (allowed()) onEose?.() })
    },
    subscribeMonitored(filters, onEvent, monitor, onEose) {
      if (!allowed()) throw new KithmootNodeError(403, 'refused')
      const sub = pool.subscribeMonitored(
        filters,
        (event, via) => { if (allowed()) onEvent(event, via) },
        { onRelay: update => { if (allowed()) monitor.onRelay?.(update) } },
        () => { if (allowed()) onEose?.() },
      )
      return {
        unsubscribe: () => sub.unsubscribe(),
        retry: (urls, retryOpts) => { if (allowed()) sub.retry(urls, retryOpts) },
      }
    },
    close() { closed = true; pool.close() },
    describe: () => [{ url: node.relay, read: true, write: true }],
    configuration: () => [{ url: node.relay, read: true, write: true }],
    health: () => pool.health(),
    get closed() { return closed },
    get publishing() { return pool.publishing },
    settled: timeout => pool.settled(timeout),
    publishEvidence: id => pool.publishEvidence(id),
    askBack: id => { if (allowed()) pool.askBack(id) },
    // HTTP reachability cannot detect a half-open signalling stream. Probe
    // this authenticated socket inside its pinned room partition.
    probe: async () => { if (!allowed()) throw new KithmootNodeError(403, 'refused'); await pool.probe() },
    recoverForSend: () => { if (allowed()) pool.recoverForSend() },
    reconnect: () => { if (allowed()) pool.reconnect() },
    setAuthentication: () => { throw new Error('This room uses its pinned device authentication.') },
    async query(url, filters, timeout, maxEvents) {
      if (!allowed() || url !== node.relay) throw new KithmootNodeError(403, 'refused')
      return pool.query(url, filters, timeout, maxEvents)
    },
    async publishQuietly(url, event) {
      if (url !== node.relay) throw new KithmootNodeError(403, 'refused')
      checkEvent(event); await pool.publishQuietly(url, event)
    },
    setRelays(entries) {
      if (entries.length !== 1 || (typeof entries[0] === 'string' ? entries[0] : entries[0]?.url) !== node.relay
        || typeof entries[0] !== 'string' && (entries[0]?.read !== true || entries[0]?.write !== true)) throw new Error('This room uses its KithMoot node relay.')
    },
  }
  if (mode === 'room') transports.set(transport, `${node.event.id}:${identity.pubkey}`)
  return transport
}

/** The inviter's separate, restricted ask inbox. Room-device grants confer
 * no access to this namespace; the keeper signs its own scoped NIP-42 proof.
 * This transport cannot be used as a RoomSession's admitted room door. */
export function nodeKeeperInbox(record: NodeRoomRecord, authority: ParticipantIdentity, options: NodeRelayOptions = {}): RelayPoolClient {
  const node = pinned(record, (options.now ?? (() => Math.floor(Date.now() / 1000)))())
  if (authority.pubkey !== node.authority) return invalid()
  return nodeRoomTransport(node, authority, 'ask', options)
}

/** Relay-only browser connections with fresh TURN credentials before the old
 * username expires. A failed refresh never changes the transport policy. */
export async function nodeCallFactory(record: NodeRoomRecord, device: ParticipantIdentity, access: () => Promise<NodeDeviceAccess>, options: NodeClientOptions & {
  PeerConnection?: typeof RTCPeerConnection; onUnavailable?: (error: KithmootNodeError) => void; monotonic?: () => number
  /** Probe signalling for an isolated peer failure. Reopen it when the
   * local network changes or the last connected peer loses its path. */
  onRecovering?: (signalling: 'probe' | 'reconnect') => void
  /** Rebuild through the signalling owner after installing fresh credentials.
   * Native ICE restarts can retain an allocation tied to the old username.
   * A context limits connectivity recovery to that participant; no context
   * rotates all peers except the remote devices in `keep`, whose connections
   * are rotating in place under proof. Return false to use native recovery. */
  rebuildPeers?: (context?: PeerContext, recovery?: { rearmExhausted: true }, keep?: ReadonlySet<string>) => boolean
  /** A single approved forwarding peer can gather its private relay while
   * the other members deliver their media grants. Mesh peers leave this off. */
  preGatherRelay?: boolean
  /** Restrict this factory to one transport in the signed room. A login
   * without that route withdraws access. Ordinary rooms keep failover. */
  requiredTurnUrl?: string
  /** Register the native connection with the embedding's media receivers
   * without wrapping and losing the pinned node factory's identity. */
  onPeer?: (peer: RTCPeerConnection, context?: PeerContext) => void
  /** The call relay turned a connection away for capacity: 486 at its
   *  allocation limit (server-wide or this login's share), 508 with no port
   *  free. Never for an authentication refusal. */
  onCallRefused?: (code: 486 | 508) => void
} = {}): Promise<{ factory: PeerFactory; reconnect(): Promise<void>; recoverExpired(): Promise<void>; suspendForAccess(): void; recoverAfterAccess(): Promise<void>; currentIceServers(): RTCIceServer[]; diagnostics(): NodeCallDiagnostics; close(): void }> {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000)), node = pinned(record, now())
  const required = options.requiredTurnUrl
  if (required !== undefined && !node.turnUrls.includes(required)) return invalid()
  const Base = options.PeerConnection ?? globalThis.RTCPeerConnection
  if (!Base) throw new KithmootNodeError(0, 'unavailable')
  const peers = new Set<RTCPeerConnection>(), retiring = new WeakSet<RTCPeerConnection>(), controller = new AbortController()
  const peerDeadlines = new WeakMap<RTCPeerConnection, number>()
  const retiringTimers = new Map<RTCPeerConnection, ReturnType<typeof setTimeout>>()
  const contexts = new WeakMap<RTCPeerConnection, PeerContext | undefined>()
  const pendingRestarts = new Map<RTCPeerConnection, () => void>()
  const protocolRestarts = new WeakMap<RTCPeerConnection, () => void>()
  const selectedRoutes = new WeakMap<RTCPeerConnection, string>()
  // A route switch is evidence about the route, not the pair: the other
  // device can replace the pair before the new login arrives.
  const pendingRoutes = new Map<RTCPeerConnection, { from: string; to: string }>()
  let retryCurrentRoute = false
  const stopGathering = new WeakMap<RTCPeerConnection, () => void>()
  const fullLogin = new WeakSet<RTCPeerConnection>()
  const prepareRepair = new WeakMap<RTCPeerConnection, () => void>()
  // In-place rotation: the protocol's end of a restart episode, the factory's
  // own recovery flags, and each connection still proving or awaiting its
  // re-check. `rotationEpoch` moves whenever anything other than the rotation
  // timer asks for every peer, which hands every connection back to a rebuild.
  const protocolSettles = new WeakMap<RTCPeerConnection, () => void>()
  const markMoved = new WeakMap<RTCPeerConnection, () => void>()
  const rotations = new Map<RTCPeerConnection, () => void>()
  // A connection that started an in-place rotation and is not yet proven, or
  // given the newest login by another path, closes at its old login's end.
  const hardCloses = new WeakMap<RTCPeerConnection, ReturnType<typeof setTimeout>>()
  const cancelHardClose = (peer: RTCPeerConnection): void => { clearTimeout(hardCloses.get(peer)); hardCloses.delete(peer) }
  let scheduled = false, rotationEpoch = 0, rotatedInPlace = 0, rotationFallbacks = 0
  // An engine that cannot name the selected candidate's ufrag can never prove
  // a move; after the first such fallback it goes straight to replacement.
  let unprovable = false
  let stopped = false, timer: ReturnType<typeof setTimeout> | undefined, expiryTimer: ReturnType<typeof setTimeout> | undefined
  let retry: { timer: ReturnType<typeof setTimeout>; accessUnavailable: boolean } | undefined
  const monotonic = options.monotonic ?? (() => performance.now())
  let deadline = Infinity, credentialDeadline = Infinity, rotationAt = Infinity
  let latestFullExpiry = 0
  let credential: SpryCredential
  let expired = false, awaitingAccess = false
  // In memory only, for diagnostics: when the login last renewed, when it
  // expired without renewing, and the last coded renewal failure.
  let lastRenewedAt: number | undefined, expiredAt: number | undefined
  let lastFailure: NodeCallDiagnostics['lastFailure']
  let renewing: Promise<void> | undefined
  let signalling: 'probe' | 'reconnect' | undefined
  let rotateAll = false
  const pendingPeers = new Map<RTCPeerConnection, { context?: PeerContext; transportLossOnly: boolean }>()
  const allowed = () => !stopped && !awaitingAccess && !options.signal?.aborted && (options.allowed?.() ?? true)
  const requestOptions = { ...options, allowed, signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal }
  // BUNDLE shares media, but each TURN URL can still create allocations.
  // Prefer UDP, then TLS 443, then the remaining pinned routes. Remember the
  // usable client route for new peers; existing healthy peers keep theirs.
  let firstRoute: string | undefined
  const rank = (url: string) => url === firstRoute ? -1 : url.endsWith('transport=udp') ? 0 : /^turns:.*:443\?/.test(url) ? 1 : url.startsWith('turns:') ? 2 : 3
  const routes = () => [...credential.urls].sort((a, b) => rank(a) - rank(b))
  let preferredRoute: string | undefined
  const preferredConnected = () => [...peers].some(peer => !retiring.has(peer) &&
    peer.connectionState === 'connected' && selectedRoutes.get(peer) === preferredRoute)
  const configuration = (): RTCConfiguration => {
    if (!preferredRoute || !credential.urls.includes(preferredRoute)) preferredRoute = routes()[0]!
    return { bundlePolicy: 'max-bundle', iceTransportPolicy: 'relay',
      ...(options.preGatherRelay === true ? { iceCandidatePoolSize: 1 } : {}),
      iceServers: [{ urls: [preferredRoute], username: credential.username, credential: credential.credential }] }
  }
  const releaseTransports = () => {
    clearTimeout(timer); clearTimeout(expiryTimer); clearTimeout(retry?.timer); retry = undefined
    for (const peer of peers) peer.close()
    peers.clear(); pendingPeers.clear(); pendingRestarts.clear(); pendingRoutes.clear()
  }
  const close = () => {
    if (stopped) return; stopped = true; controller.abort()
    options.signal?.removeEventListener('abort', close)
    releaseTransports()
  }
  // A malformed access response invalidates the current permission. Drop
  // every transport immediately, but let a later verified access poll start
  // a new login. An explicit close, abort or refusal is still permanent.
  const suspendForAccess = () => {
    if (stopped || awaitingAccess) return
    awaitingAccess = true
    expired = true
    expiredAt = now()
    rotationEpoch++
    releaseTransports()
  }
  const accessLost = () => { if (!awaitingAccess) close() }
  const obtain = async (onActiveAccess?: () => void): Promise<SpryCredential> => {
    if (!allowed()) throw new KithmootNodeError(403, 'refused')
    const value = await access()
    if (!allowed() || value.state !== 'active') throw new KithmootNodeError(403, 'refused')
    onActiveAccess?.()
    // Validate the entire response before narrowing the available URLs.
    const login = await nodeTurnCredentials(node, value, device, requestOptions)
    if (required === undefined) return login
    if (!login.urls.includes(required)) throw new KithmootNodeError(0, 'refused')
    return { ...login, urls: [required] }
  }
  const notify = (error: KithmootNodeError) => { try { options.onUnavailable?.(error) } catch {} }
  const remaining = () => Math.min(credential.expiresAt - now(), (credentialDeadline - monotonic()) / 1000, (deadline - monotonic()) / 1000)
  const expire = (): void => {
    if (!allowed()) { accessLost(); return }
    if (expired) return
    if (remaining() <= 0) {
      expired = true
      expiredAt = now()
      releaseTransports()
      notify(new KithmootNodeError(0, 'expired'))
      return
    }
    expiryTimer = setTimeout(expire, Math.max(1, remaining() * 1000))
  }
  const install = (next: SpryCredential, all: boolean): void => {
    const nextDeadline = monotonic() + Math.min(300, next.expiresAt - now()) * 1000
    credentialDeadline = credential?.username === next.username ? Math.min(credentialDeadline, nextDeadline) : nextDeadline
    // Other peers may still use an older login. A single-pair repair cannot
    // move their expiry or their scheduled rotation into the future.
    deadline = all ? credentialDeadline : Math.min(deadline, credentialDeadline)
    if (all) latestFullExpiry = Math.max(latestFullExpiry, next.expiresAt)
    credential = next; clearTimeout(expiryTimer)
    expiryTimer = setTimeout(expire, Math.max(1, remaining() * 1000))
  }
  const schedule = (seconds: number) => {
    clearTimeout(timer); const delay = Math.max(1000, seconds * 1000)
    rotationAt = monotonic() + delay
    timer = setTimeout(() => { rotationAt = Infinity; void renew(false, undefined, undefined, true) }, delay)
  }
  const repair = (peer: RTCPeerConnection): void => {
    if (peer.signalingState === 'closed') { peers.delete(peer); return }
    if (retiring.has(peer)) { pendingRestarts.delete(peer); return }
    const restart = pendingRestarts.get(peer) ?? protocolRestarts.get(peer)
    pendingRestarts.delete(peer)
    try {
      const next = configuration()
      selectedRoutes.set(peer, preferredRoute!)
      prepareRepair.get(peer)?.()
      callRelaySetConfiguration(peer, next); cancelHardClose(peer); if (restart) restart(); else peer.restartIce()
    } catch { peer.close(); peers.delete(peer) }
  }
  const runRenewal = async (): Promise<void> => {
    if (!allowed()) { accessLost(); return }
    if (remaining() <= 0) expire()
    const reauthorising = expired
    // Only the rotation timer's own renewal may rotate in place, and only if
    // nothing asked for every peer while the new login was being fetched.
    const scheduledRun = scheduled, epoch = rotationEpoch
    scheduled = false
    let checkedAccess = false
    try {
      const next = await obtain(() => { checkedAccess = true })
      if (!allowed()) { accessLost(); return }
      // An answer to a request begun before expiry cannot reopen the call.
      // Ask for current admission again once the room can reach its node.
      if (!reauthorising && (expired || remaining() <= 0)) { expire(); return }
      if (reauthorising && next.username === credential.username) return
      const all = reauthorising || rotateAll || remaining() <= 60
      const extendsFullLogin = next.expiresAt > latestFullExpiry
      install(next, all)
      expired = false
      lastRenewedAt = now()
      // An offline gathering round cannot select the post-outage route. First
      // retry the current URL with the newly authorised login. Otherwise commit
      // at most one shared advance after access succeeds, coalescing old peers.
      if (!retryCurrentRoute && !preferredConnected()) for (const { from, to } of pendingRoutes.values()) {
        if (from === preferredRoute && to !== preferredRoute && credential.urls.includes(to)) { preferredRoute = to; break }
      }
      pendingRoutes.clear(); retryCurrentRoute = false
      if (all) {
        if (!scheduledRun) tally('unscheduled'); else if (reauthorising) tally('reauthorising'); else if (epoch !== rotationEpoch) tally('epoch')
        const kept = scheduledRun && !reauthorising && epoch === rotationEpoch && options.rebuildPeers
          ? keepForRotation() : new Map<RTCPeerConnection, number>()
        const keep = new Set([...kept.keys()].map(peer => contexts.get(peer)!.remoteDevice!))
        const recovery = reauthorising || extendsFullLogin ? { rearmExhausted: true as const } : undefined
        const rebuilt = keep.size ? options.rebuildPeers?.(undefined, recovery, keep)
          : recovery ? options.rebuildPeers?.(undefined, recovery) : options.rebuildPeers?.()
        // Without a protocol owner every peer takes the native restart, as before.
        if (!rebuilt) for (const peer of peers) repair(peer)
        else for (const [peer, window] of kept) rotateInPlace(peer, window)
        pendingPeers.clear(); pendingRestarts.clear(); rotateAll = false; scheduled = false
      } else {
        for (const [peer, pending] of pendingPeers) {
          // ICE can reconnect on the same valid login while the mint is in flight.
          // An independent protocol watchdog or a blocked route still needs its repair.
          const recovered = pending.transportLossOnly && peer.connectionState === 'connected'
            && monotonic() < (peerDeadlines.get(peer) ?? 0)
          if (peers.has(peer) && !retiring.has(peer) && peer.signalingState !== 'closed' && !recovered) {
            if (!options.rebuildPeers?.(pending.context)) repair(peer)
          }
          pendingPeers.delete(peer); pendingRestarts.delete(peer)
        }
      }
      // A protocol owner can withdraw synchronously during rebuild.
      // Never rearm a rotation on a released or suspended factory.
      if (stopped || awaitingAccess) return
      // A grant near its own end cannot extend this username. Give the
      // keeper a chance to renew at the end without a per-second mint loop.
      const left = remaining()
      const delay = left <= 60 ? left : left - 60
      if (all || monotonic() + delay * 1000 < rotationAt) schedule(delay)
    } catch (error) {
      if (!allowed()) { accessLost(); return }
      const failure = error instanceof KithmootNodeError ? error : new KithmootNodeError(0, 'unavailable')
      lastFailure = { reason: failure.reason, status: failure.status, at: now() }
      if (failure.reason === 'unavailable') { retryCurrentRoute = true; pendingRoutes.clear() }
      notify(failure)
      if (stopped || awaitingAccess) return
      if (failure.reason === 'refused' || failure.reason === 'signer') close()
      else if (expired || remaining() <= 0) expire()
      else {
        retry = {
          timer: setTimeout(() => { void startRenewal() }, Math.max(1, Math.min(5, remaining()) * 1000)),
          accessUnavailable: !checkedAccess && failure.reason === 'unavailable' && failure.status !== 429,
        }
      }
    }
  }
  // Connections that may rotate in place, each with its proof window: healthy,
  // stable, restartable by their protocol, with no repair pending, the only
  // live connection to their device, and with enough of the old login left
  // to prove the move and still fall back to a replacement.
  // Counts by fixed label only: why connections were not kept, and why a kept
  // one fell back. Never a ufrag, candidate or address. The acceptance runs
  // read them; the diagnostics paste leaves them out.
  const rotationOutcomes: Record<string, number> = {}
  const tally = (reason: string): void => { rotationOutcomes[reason] = (rotationOutcomes[reason] ?? 0) + 1 }
  const keepForRotation = (): Map<RTCPeerConnection, number> => {
    const live = [...peers].filter(peer => !retiring.has(peer) && peer.signalingState !== 'closed')
    if (unprovable) { for (const _ of live) tally('unprovable'); return new Map() }
    const devices = new Map<string, number>()
    for (const peer of live) {
      const device = contexts.get(peer)?.remoteDevice
      if (device) devices.set(device, (devices.get(device) ?? 0) + 1)
    }
    const kept = new Map<RTCPeerConnection, number>()
    for (const peer of live) {
      const device = contexts.get(peer)?.remoteDevice
      const window = rotationWindow(peerDeadlines.get(peer) ?? -Infinity, monotonic())
      const reason = !device ? 'device' : devices.get(device) !== 1 ? 'duplicate' : window === undefined ? 'window' : rotations.has(peer) ? 'rotating'
        : peer.connectionState !== 'connected' ? 'state' : peer.signalingState !== 'stable' ? 'signalling' : !localUfrag(peer) ? 'ufrag'
        : !protocolRestarts.has(peer) ? 'restart' : pendingPeers.has(peer) || pendingRestarts.has(peer) ? 'pending'
        : typeof peer.getStats !== 'function' ? 'stats' : undefined
      if (reason) { tally(reason); continue }
      kept.set(peer, window!)
    }
    return kept
  }
  // Install the new login on a live connection and restart ICE through its
  // protocol, then prove the selected pair moved to an allocation made with
  // that login. Unproven, it is replaced like any other peer; still unproven
  // and unreplaced at the old login's deadline, it is closed.
  const rotateInPlace = (peer: RTCPeerConnection, window: number): void => {
    const context = contexts.get(peer), oldDeadline = peerDeadlines.get(peer)!, newDeadline = credentialDeadline
    const epoch = rotationEpoch, started = monotonic()
    tally('started')
    let poll: ReturnType<typeof setTimeout> | undefined, installed: string | undefined
    // Every local ICE generation that began after the new login was installed.
    const generations = new Set<string>()
    const note = (): void => { const ufrag = localUfrag(peer); if (ufrag && ufrag !== installed) generations.add(ufrag) }
    cancelHardClose(peer)
    hardCloses.set(peer, setTimeout(() => { hardCloses.delete(peer); if (peers.has(peer)) peer.close() }, Math.max(1, oldDeadline - monotonic())))
    // A full rebuild, a retirement or a close takes the connection over: the
    // proof stops, and the hard close stays as the backstop. A per-pair repair
    // in flight only pauses it; that repair replaces the connection or finds
    // it recovered, and the proof then resumes.
    const owned = () => peers.has(peer) && !retiring.has(peer) && peer.signalingState !== 'closed' && epoch === rotationEpoch
    const paused = () => pendingPeers.has(peer) || pendingRestarts.has(peer)
    const stop = (): void => {
      clearTimeout(poll); peer.removeEventListener?.('signalingstatechange', note)
      if (rotations.get(peer) === stop) rotations.delete(peer)
    }
    const fallBack = (reason = 'other'): void => {
      tally(`fallback:${reason}`)
      stop(); rotationFallbacks++
      options.rebuildPeers?.(context)
    }
    let recheckFrom: number | undefined
    const confirm = async (onProof: () => void): Promise<void> => {
      poll = undefined
      // A rebuild would meet the factory's permission check; so does this.
      if (!allowed()) { accessLost(); return }
      if (!owned()) { stop(); return }
      if (paused()) { poll = setTimeout(() => { void confirm(onProof) }, ROTATION_POLL_MS); return }
      const selected = await selectedLocal(peer).catch(() => undefined)
      if (rotations.get(peer) !== stop) return
      if (!owned()) { stop(); return }
      if (paused()) { poll = setTimeout(() => { void confirm(onProof) }, ROTATION_POLL_MS); return }
      note()
      if (movedToNewLogin(selected, generations)) { onProof(); return }
      // An engine that names the selected relay candidate without its ICE
      // username fragment cannot prove anything: replace at once.
      if (selected?.type === 'relay' && selected.ufrag === undefined) { unprovable = true; fallBack('noufrag'); return }
      const expired = onProof === moved ? monotonic() - started >= window : monotonic() - recheckFrom! >= ROTATION_RECHECK_MS
      if (expired) {
        fallBack(`${onProof === moved ? 'proof' : 'recheck'}:${!selected ? 'none' : selected.type !== 'relay' ? 'nonrelay'
          : !generations.size ? 'samegen' : selected.ufrag === installed ? 'old' : 'other'}`)
        return
      }
      poll = setTimeout(() => { void confirm(onProof) }, ROTATION_POLL_MS)
    }
    const moved = (): void => {
      rotatedInPlace++
      // The connection may never have left `connected`: end the restart
      // episode here so the next network change gets its usual fast repair.
      if (peer.connectionState === 'connected') { markMoved.get(peer)?.(); protocolSettles.get(peer)?.() }
      // Shortly before the old login ends, the old generation must not have
      // been selected again. Only then does this connection take the new deadline.
      const kept = (): void => { peerDeadlines.set(peer, newDeadline); stop(); cancelHardClose(peer) }
      poll = setTimeout(() => { recheckFrom = monotonic(); void confirm(kept) }, Math.max(1, oldDeadline - ROTATION_MARGIN_MS - monotonic()))
    }
    rotations.set(peer, stop)
    try {
      prepareRepair.get(peer)?.()
      selectedRoutes.set(peer, preferredRoute!)
      callRelaySetConfiguration(peer, configuration())
      // Recorded after the new login is in place: any later local ICE
      // generation, ours or one answering the far end, gathers with it.
      installed = localUfrag(peer)
      peer.addEventListener?.('signalingstatechange', note)
      protocolRestarts.get(peer)!()
    } catch { fallBack('setconfig'); return }
    poll = setTimeout(() => { void confirm(moved) }, ROTATION_POLL_MS)
  }
  const startRenewal = (): Promise<void> => {
    if (renewing) return renewing
    clearTimeout(retry?.timer); retry = undefined
    const pending = runRenewal().finally(() => { if (renewing === pending) { renewing = undefined; signalling = undefined } })
    renewing = pending
    return pending
  }
  const renew = (restart = false, peer?: RTCPeerConnection, context?: PeerContext, fromSchedule = false): Promise<void> => {
    if (peer && (!options.rebuildPeers || context)) {
      const transportLossOnly = restart && (peer.connectionState === 'disconnected' || peer.connectionState === 'failed')
        && pendingPeers.get(peer)?.transportLossOnly !== false
      pendingPeers.set(peer, { context, transportLossOnly })
    } else {
      rotateAll = true
      // Anything but the rotation timer asking for every peer hands every
      // connection, including those rotating in place, back to a rebuild.
      if (fromSchedule) scheduled = true
      else { scheduled = false; rotationEpoch++ }
    }
    if (restart && signalling !== 'reconnect' && allowed()) {
      const hasConnectedSibling = peer && [...peers].some(other => other !== peer && !retiring.has(other)
        && other.signalingState !== 'closed' && other.connectionState === 'connected')
      const action = hasConnectedSibling ? 'probe' : 'reconnect'
      if (action !== signalling) {
        signalling = action
        try { options.onRecovering?.(action) } catch { /* An observer cannot prevent credential recovery. */ }
      }
    }
    return startRenewal()
  }
  install(await obtain(), true)
  lastRenewedAt = now()
  if (!allowed()) { accessLost(); throw new KithmootNodeError(403, 'refused') }
  schedule(remaining() <= 60 ? remaining() : remaining() - 60)
  options.signal?.addEventListener('abort', close, { once: true })
  const factory: PeerFactory = context => {
      if (!allowed()) { accessLost(); throw new KithmootNodeError(0, 'expired') }
      if (expired || remaining() <= 0) { expire(); throw new KithmootNodeError(0, 'expired') }
      const peer = callRelayPeerConnection(configuration(), config => new Base(config)), end = peer.close.bind(peer)
      peerDeadlines.set(peer, credentialDeadline)
      selectedRoutes.set(peer, preferredRoute!)
      let connected = false, recovering = false
      let gatheringTimer: ReturnType<typeof setTimeout> | undefined, gathered = false, gotRelay = false, refused = false, switching = false
      const cancelGathering = () => { clearTimeout(gatheringTimer); gatheringTimer = undefined }
      stopGathering.set(peer, cancelGathering)
      prepareRepair.set(peer, () => {
        cancelGathering(); fullLogin.delete(peer)
        gathered = false; gotRelay = false; refused = false; switching = false; connected = false; recovering = false
      })
      peer.close = () => { cancelGathering(); clearTimeout(retiringTimers.get(peer)); retiringTimers.delete(peer); peers.delete(peer); pendingRestarts.delete(peer); rotations.get(peer)?.(); cancelHardClose(peer); end() }
      markMoved.set(peer, () => { connected = true; recovering = false })
      contexts.set(peer, context)
      const tryNextRoute = (failed = false) => {
        cancelGathering()
        if (!allowed() || !gathered || !peers.has(peer) || retiring.has(peer) || peer.signalingState === 'closed'
          || peer.connectionState === 'connected' || peer.localDescription === null || (gotRelay && !failed) || refused || switching) return
        const ordered = routes(), current = selectedRoutes.get(peer)
        // A fresh relay candidate and another connected pair prove this local
        // route. Repair the failed pair there rather than abandoning the route.
        const routeIsLive = failed && gotRelay && preferredRoute === current && [...peers].some(other => other !== peer
          && !retiring.has(other) && other.connectionState === 'connected' && selectedRoutes.get(other) === current)
        const next = routeIsLive ? current : preferredRoute !== current ? preferredRoute : ordered[ordered.indexOf(current!) + 1]
        if (!next) return
        pendingRoutes.set(peer, { from: current!, to: next }); switching = true
        // Trying the next TURN endpoint does not imply the room relay moved.
        // Established media loss and physical-network changes handle that.
        void renew(false, peer, context)
      }
      peer.addEventListener?.('icegatheringstatechange', () => {
        if (peer.iceGatheringState === 'gathering') {
          cancelGathering(); gathered = true; gotRelay = false; refused = false; switching = false
          gatheringTimer = setTimeout(tryNextRoute, 4000)
        } else if (peer.iceGatheringState === 'complete') {
          // Glare/rollback can complete an abandoned round with no candidate.
          // Give the replacement round its gathering window before fallback.
          gathered = true
          if (!gatheringTimer && !gotRelay && !refused && !switching) gatheringTimer = setTimeout(tryNextRoute, 4000)
        }
      })
      peer.addEventListener?.('icecandidate', event => {
        if (event.candidate?.type === 'relay') { gotRelay = true; cancelGathering() }
      })
      peer.addEventListener?.('icecandidateerror', event => {
        if (event.url && event.url !== selectedRoutes.get(peer)) return
        // Capacity/authentication refusals are not evidence of a blocked
        // transport. Do not route around a quota by minting another login.
        if ([401, 403, 486, 508].includes(event.errorCode)) { refused = true; cancelGathering() }
        if (event.errorCode === 486) fullLogin.add(peer)
        if ((event.errorCode === 486 || event.errorCode === 508) && allowed()) {
          try { options.onCallRefused?.(event.errorCode) } catch { /* An observer cannot change the call's routing. */ }
        }
        // 701 can describe just one address family or interface while the
        // same URL is still gathering a usable candidate on another. Wait
        // for gathering to finish, or for the bounded no-candidate timer.
      })
      peer.addEventListener?.('connectionstatechange', () => {
        if (retiring.has(peer)) return
        // Retry an established route with fresh credentials first. A failed
        // check in that fresh gathering round can still select another route.
        if (peer.connectionState === 'failed' && !connected) tryNextRoute(true)
        // Either endpoint can lose its route. Repair this pair without
        // interrupting another participant's healthy audio and video.
        if (peer.connectionState === 'connected') { connected = true; recovering = false; cancelGathering() }
        else if (connected && !recovering && (peer.connectionState === 'disconnected' || peer.connectionState === 'failed')) {
          recovering = true; void renew(true, peer, context)
        }
      })
      // Native RTCTrackEvent includes every field Peer reads. Its DOM
      // callback type is narrower than the portable adapter declaration.
      peers.add(peer)
      try { options.onPeer?.(peer, context) } catch (error) { peer.close(); throw error }
      return peer as unknown as RTCPeerConnectionLike
    }
  factory.onRetiring = value => {
    const peer = value as unknown as RTCPeerConnection
    if (peers.has(peer) && !retiring.has(peer)) {
      retiring.add(peer); pendingRestarts.delete(peer); stopGathering.get(peer)?.()
      // Only a connected transport can preserve media during a handoff. Free
      // the other handles before their replacements request TURN allocations.
      // A multi-interface browser can spend the entire login on this
      // connection. Once signalling has retired it, release its allocations
      // before a replacement using that same login gathers. A new login
      // still gets the overlapping handover. A refusal never starts a retry.
      if (peer.connectionState !== 'connected' || (fullLogin.has(peer) &&
          peer.getConfiguration().iceServers?.some(server => server.username === credential.username))) {
        peer.close()
        return
      }
      const remaining = Math.max(0, Math.min(20_000, (peerDeadlines.get(peer) ?? monotonic()) - monotonic()))
      retiringTimers.set(peer, setTimeout(() => peer.close(), remaining))
    }
  }
  factory.onIceRestartReady = (value, restart, settled) => {
    const peer = value as unknown as RTCPeerConnection
    protocolRestarts.set(peer, restart)
    if (settled) protocolSettles.set(peer, settled)
  }
  factory.onIceRestart = (value, restart) => {
    const peer = value as unknown as RTCPeerConnection
    if (!peers.has(peer) || retiring.has(peer) || peer.signalingState === 'closed') return
    // Peer/SlotPeer also observes the failure. Its native restart and offer
    // must wait for the same refresh as the node's listener, rather than
    // gathering another allocation with the old login in parallel.
    pendingRestarts.set(peer, restart)
    void renew(true, peer, contexts.get(peer))
  }
  factories.set(factory, `${node.event.id}:${device.pubkey}`)
  const recoverExpired = () => expired && !stopped ? renew() : Promise.resolve()
  return {
    factory,
    reconnect: () => {
      // Returning online may leave a TLS-only network unchanged. Start with
      // the route that is carrying the call, still with fresh permission.
      // A new network can then try every other approved URL once, even UDP.
      firstRoute = preferredConnected() ? preferredRoute : undefined
      preferredRoute = firstRoute
      pendingRoutes.clear()
      return renew(true)
    },
    recoverExpired, suspendForAccess,
    currentIceServers: () => allowed() && !expired && monotonic() < credentialDeadline
      ? [{ urls: routes(), username: credential.username, credential: credential.credential }] : [],
    // A successful signed poll proves the access endpoint is reachable.
    // Resume the existing repair in its original scope. Credential-endpoint
    // failures and rate limits keep their scheduled backoff.
    recoverAfterAccess: () => {
      if (awaitingAccess) {
        if (stopped || renewing || options.signal?.aborted || options.allowed?.() === false) return Promise.resolve()
        awaitingAccess = false
      }
      return retry?.accessUnavailable ? startRenewal() : recoverExpired()
    },
    diagnostics: (): NodeCallDiagnostics => ({
      stopped, expired, expiredAt,
      secondsLeft: Number.isFinite(remaining()) ? Math.floor(remaining()) : undefined,
      loginExpiresAt: credential.expiresAt, accessExpiresAt: credential.accessExpiresAt,
      renewing: !!renewing, retryPending: !!retry, retryWaitsForAccess: retry?.accessUnavailable === true,
      route: preferredRoute, routes: credential.urls.length, peers: peers.size,
      lastRenewedAt, lastFailure, rotatedInPlace, rotationFallbacks, rotationOutcomes: { ...rotationOutcomes },
    }),
    close,
  }
}

/** What a room's node call relay login is doing, for diagnostics. Times are
 *  Unix seconds; `route` is a `turn:` or `turns:` address and never carries
 *  the login. */
export interface NodeCallDiagnostics {
  stopped: boolean
  /** The login ran out without renewing: new call connections are refused. */
  expired: boolean
  expiredAt?: number
  secondsLeft?: number
  loginExpiresAt: number
  accessExpiresAt: number
  renewing: boolean
  retryPending: boolean
  retryWaitsForAccess: boolean
  route?: string
  routes: number
  peers: number
  lastRenewedAt?: number
  lastFailure?: { reason: KithmootNodeError['reason']; status: number; at: number }
  /** Scheduled renewals proven on a retained connection, and those that fell
   *  back to replacing it. Counts only. */
  rotatedInPlace: number
  rotationFallbacks: number
  /** Counts by fixed label: why connections were not kept at a scheduled
   *  renewal, and why a kept one fell back. Never sent automatically. */
  rotationOutcomes: Record<string, number>
}
