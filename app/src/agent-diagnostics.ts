/**
 * "Copy detailed diagnostics": one paste that tells an AI agent, or whoever
 * is helping, what this device sees and why a room or call is not working.
 *
 * Built by allowlist: `main.ts` gathers structured state and this module
 * writes out only the fields named here. Ids are cut to eight characters,
 * relays are named by host, ICE servers by their `turn:`/`stun:` address.
 * Never included: keys, passwords, logins, tokens, links, names, message
 * text or network addresses. The short support summary in diagnostics.ts
 * keeps its own, stricter contract.
 */

import { SHARED_WORDS, type SharedConnection, type SharedFacts, type SharedPeer, type SharedRelay, type SharedWordSet, type StatsScope } from '../../src/stats-sharing.js'
import type { SendTraceSummary } from './send-trace.js'

export const AGENT_DIAGNOSTICS_FORMAT = 'kithmoot-diagnostics/1'

export interface RelayFacts {
  url: string
  state: string
  read?: boolean
  authentication?: string
  readEvidence?: string
  lastError?: string
  lastConnectedAt?: number
  lastPublishedAt?: number
}

export interface NodeFacts {
  host: string
  calls?: string
  access?: { state: string; at: number }
  accessFailure?: { reason: string; status: number; at: number }
  connectionLost?: boolean
  callsFull?: boolean
  callRefusal?: { code: number; at: number }
  keeper?: boolean
  login?: {
    stopped: boolean; expired: boolean; expiredAt?: number; secondsLeft?: number
    loginExpiresAt: number; accessExpiresAt: number; renewing: boolean; retryPending: boolean; retryWaitsForAccess: boolean
    route?: string; routes: number; peers: number; lastRenewedAt?: number
    lastFailure?: { reason: string; status: number; at: number }
    rotatedInPlace?: number; rotationFallbacks?: number
  }
}

export interface PersonFacts {
  participant: string
  self: boolean
  agent?: boolean
  away?: boolean
  devices: Array<{
    device: string
    inCall: boolean
    route?: { tier: string; endpoint?: string; connected: boolean; exhausted: boolean }
    tracks: string[]
  }>
}

export interface ConnectionFacts {
  tier: string
  remote?: string
  madeAt: number
  closedAt?: number
  /** Still in the room's list of open connections. */
  current: boolean
  connection: string
  ice: string
  gathering: string
  signalling: string
  policy?: string
  servers: Array<{ urls: string[]; login: boolean }>
  timeline: string[]
  gathered: Record<string, number>
  errors: Array<{ at: string; code: number; server?: string }>
  sampledAt?: number
  fleetwing?: import('./fleetwing-progress.js').FrameProgress[]
  stats?: StatsSummary
}

export interface ForwardedCallFacts {
  phase?: string; trouble?: string
  /** Everybody approved for the call as it is now, this device included, and
   *  those of them whose media this device cannot open yet. */
  people: number; unheard: number
  /** How often this device took a new place in the call, and how often it failed. */
  audiences?: number; failures?: number
  /** This device decides who is on the call, for the others. */
  keeping?: boolean
}
const FORWARDED_PHASES = ['finding-route', 'waiting', 'connecting', 'connected', 'ended']
const FORWARDED_TROUBLES = ['route', 'connection', 'forwarder', 'media-keys']
/** Only the fixed words and counts, whatever was passed in. */
export function forwardedCallFacts(facts: ForwardedCallFacts | undefined): ForwardedCallFacts | undefined {
  const known = (value: string | undefined, words: string[]) => value === undefined ? undefined : words.includes(value) ? value : '?'
  const count = (value: number | undefined) => Number.isSafeInteger(value) && value! >= 0 ? value : undefined
  return facts && { phase: known(facts.phase, FORWARDED_PHASES), trouble: known(facts.trouble, FORWARDED_TROUBLES), people: count(facts.people) ?? 0,
    unheard: count(facts.unheard) ?? 0, audiences: count(facts.audiences), failures: count(facts.failures), keeping: facts.keeping === true }
}

type PictureRole = 'camera' | 'screen'
export interface PictureSample {
  role: PictureRole
  state: 'hidden' | 'waiting' | 'paused' | 'visible'
  // Opaque source identity, compared only within this device. Never serialised.
  source: object
  frames?: number
}
type Pictures = ReadonlyMap<string, PictureSample>

export interface StatsSummary {
  selected?: { local: string; remote: string; relayServer?: string; relayProtocol?: string; roundTripMs?: number; state?: string }
  pairs: Record<string, number>
  localCandidates: Record<string, number>
  remoteCandidates: Record<string, number>
  inbound: Array<{
    kind: string; bytes: number; packets: number; lost: number; jitterMs?: number
    framesDecoded?: number; framesReceived?: number; framesDropped?: number; freezes?: number; frozenMs?: number
    tile?: { role: PictureRole; state: PictureSample['state'] }
    recent?: { ms: number; packets: number; framesDecoded?: number; framesReceived?: number; tileFrames?: number }
  }>
  outbound: Array<{
    kind: string; bytes: number; packets: number; role?: PictureRole
    framesEncoded?: number; framesSent?: number
    recent?: { ms: number; packets: number; framesEncoded?: number; framesSent?: number }
  }>
}

export interface AgentDiagnosticsInput {
  app: { version: string; platform: string; browser?: string; uptimeSeconds: number; online?: boolean; visible?: boolean; now: number }
  account: { signedIn: boolean; pubkey?: string; signerConnected?: boolean; network?: string }
  room?: {
    id: string; route: 'node' | 'relays' | 'bothy' | 'unknown'; open: boolean; joining?: boolean; epoch?: number
    relays: RelayFacts[]; people?: number
  }
  node?: NodeFacts
  call?: {
    onCall: boolean; id?: string; ownDevice?: string; docked?: boolean
    /** Unix seconds: when this device joined the call, from its own presence. */
    joinedAt?: number
    relayRequired?: boolean; relayReady: boolean; relayMissingShown: boolean
    iceServers: Array<{ urls: string[]; login: boolean }>
    people: PersonFacts[]
    /** Set when the room's node forwards the call: this device then has one
     *  connection, to the forwarder, for everybody. */
    forwarded?: ForwardedCallFacts
  }
  connections: ConnectionFacts[]
  callRelay: { manual?: { urls: string[]; standby: boolean }; spryHost?: string; relayLost?: boolean }
  /** Omitted outside a call's copy. */
  media?: { microphone?: string; camera?: string; cameraPause?: 'device' | 'connection' | 'uplink'; localTracks: Array<{ kind: string; readyState: string; muted: boolean; enabled: boolean }> }
  /** Which button made the copy: the device's, the room's or the call's. */
  scope?: 'device' | 'room' | 'call'
  recentProblems: Array<{ at: string; message: string }>
  /** A room failure can precede the first run of the checks. Local hints only. */
  roomFailure?: string
  checks: Array<{ stage: string; outcome: string; code: string }>
  /** Aggregate local send-stage timings (enqueue -> publish -> ack -> display), with no message text. */
  sendTrace?: SendTraceSummary
  /** Sections that could not be read, with the reason in a word or two. */
  unavailable: string[]
}

/** First eight characters of a hex id; anything else becomes `?`. */
export function shortId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return /^[0-9a-f]{8,}$/i.test(value) ? value.slice(0, 8).toLowerCase() : '?'
}

/** A relay or node named by its host and port, never by path or query. */
export function hostOf(url: string): string {
  try { return new URL(url).host || '?' } catch { return '?' }
}

/** A `turn:`/`stun:` address with host, port and transport only. */
export function iceServerAddress(url: string): string | undefined {
  const match = /^(turns?|stuns?):([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d{1,5})?(\?transport=(udp|tcp))?$/i.exec(url.trim())
  return match ? `${match[1]!.toLowerCase()}:${match[2]!.toLowerCase()}${match[3] ?? ''}${match[4] ?? ''}` : undefined
}

const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}\b/g
// Three or more colons with a hex letter, or a `::` form: never a clock time.
const IPV6 = /\b(?=[0-9a-f:]*[a-f])(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b|\b[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?![0-9a-f:])/gi

/**
 * Text this app wrote for the person (status lines, relay refusals) made
 * safe to paste: links become hosts, secrets and tokens go, keys and ids are
 * cut to eight characters, addresses are masked. Capped at 200 characters.
 */
export function scrub(text: string): string {
  return text
    .replace(/\b(nsec|ncryptsec)1[02-9ac-hj-np-z]+/gi, '<secret>')
    .replace(/\b(npub|nprofile|nevent|naddr|note)1[02-9ac-hj-np-z]{8,}/gi, word => word.slice(0, 12) + '…')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>)]+/gi, url => {
      try { const host = new URL(url).host; return host ? `<${host.length >= 32 && /^[0-9a-f]+$/i.test(host) ? host.slice(0, 8) : host}>` : '<link>' } catch { return '<link>' }
    })
    .replace(/#[A-Za-z0-9_-]{16,}/g, '#<link>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\b[0-9a-f]{32,}\b/gi, hex => hex.slice(0, 8) + '…')
    .replace(/\b[A-Za-z0-9+/_-]{24,}={0,2}/g, token => /^[0-9a-f]{8}…?$/i.test(token) ? token : '<token>')
    .replace(IPV4, (_, a, b) => `${a}.${b}.x.x`)
    .replace(IPV6, '<ipv6>')
    .slice(0, 200)
}

/** The prefix a relay puts on a refusal (`auth-required:`, `rate-limited:`),
 *  or the scrubbed text when it has none. */
export function relayErrorWords(error: string | undefined): string | undefined {
  if (!error) return undefined
  const prefix = /^([a-z][a-z-]{2,30}):/.exec(error.trim())?.[1]
  return prefix ?? scrub(error).slice(0, 80)
}

const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
const word = (value: unknown): string | undefined => typeof value === 'string' && /^[a-z0-9-]{1,24}$/i.test(value) ? value : undefined

function pictureFor(row: Record<string, unknown>, pictures?: Pictures): PictureSample | undefined {
  if ((row.kind ?? row.mediaType) === 'video' && typeof row.trackIdentifier === 'string') return pictures?.get(row.trackIdentifier)
}

function counters(row: Record<string, unknown>, pictures?: Pictures) {
  const outgoing = row.type === 'outbound-rtp'
  const packets = whole(outgoing ? row.packetsSent : row.packetsReceived)
  if (typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp) || packets === undefined) return
  return {
    at: row.timestamp, packets,
    frames: outgoing ? { framesEncoded: whole(row.framesEncoded), framesSent: whole(row.framesSent) }
      : { framesDecoded: whole(row.framesDecoded), framesReceived: whole(row.framesReceived) },
    tile: outgoing ? undefined : pictureFor(row, pictures),
  }
}

type MediaSample = Map<string, NonNullable<ReturnType<typeof counters>>>

// Keep two ticks of the existing call health poll. Never retain raw reports
// or match a browser's stream ids across different peer connections.
const history = new WeakMap<RTCPeerConnection, MediaSample[]>()

export function sampleCallMedia(pc: RTCPeerConnection, rows: readonly Record<string, unknown>[], pictures?: Pictures): void {
  const sample: MediaSample = new Map()
  for (const row of rows) {
    if ((row.type !== 'inbound-rtp' && row.type !== 'outbound-rtp') || typeof row.id !== 'string') continue
    const values = counters(row, pictures)
    if (values) sample.set(row.type + ':' + row.id, values)
  }
  history.set(pc, [...(history.get(pc) ?? []).slice(-1), sample])
}

function recentMedia(pc: RTCPeerConnection | undefined, row: Record<string, unknown>, pictures?: Pictures) {
  if (!pc || typeof row.id !== 'string') return
  const current = counters(row, pictures)
  if (!current) return
  for (const sample of history.get(pc) ?? []) {
    const before = sample.get(row.type + ':' + row.id)
    if (!before) continue
    const ms = Math.round(current.at - before.at)
    if (ms < 1000 || ms > 6000) continue
    if (current.packets < before.packets) return
    const frames: Record<string, number> = {}
    for (const key of ['framesEncoded', 'framesSent', 'framesDecoded', 'framesReceived'] as const) {
      const value = current.frames[key], prior = before.frames[key]
      if (value === undefined || prior === undefined) continue
      if (value < prior) return
      frames[key] = value - prior
    }
    const tile = current.tile, old = before.tile
    if (tile && old && tile.source === old.source && tile.role === old.role &&
        tile.state === 'visible' && old.state === 'visible' &&
        tile.frames !== undefined && old.frames !== undefined && old.frames > 0 && tile.frames >= old.frames) {
      frames.tileFrames = tile.frames - old.frames
    }
    return { ms, packets: current.packets - before.packets, ...frames }
  }
}

/** One connection's `getStats()` rows, cut down to what explains a call:
 *  candidate types, the selected pair, and media counts. No addresses. */
export function summariseStats(rows: readonly Record<string, unknown>[], pc?: RTCPeerConnection,
  pictures?: Pictures, localRoles?: ReadonlyMap<string, PictureRole>): StatsSummary {
  const byId = new Map(rows.map(row => [String(row.id), row]))
  function outboundRole(row: Record<string, unknown>) {
    if (typeof row.mediaSourceId !== 'string') return
    const source = byId.get(row.mediaSourceId)
    if (source?.type === 'media-source' && typeof source.trackIdentifier === 'string') return localRoles?.get(source.trackIdentifier)
  }
  function tileFacts(row: Record<string, unknown>) {
    const tile = pictureFor(row, pictures)
    if (tile) return { role: tile.role, state: tile.state }
  }
  const tally = (type: string, key: string): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const row of rows) if (row.type === type) { const name = word(row[key]) ?? '?'; out[name] = (out[name] ?? 0) + 1 }
    return out
  }
  const transport = rows.find(row => row.type === 'transport' && typeof row.selectedCandidatePairId === 'string')
  const pair = (transport && byId.get(String(transport.selectedCandidatePairId)))
    ?? rows.find(row => row.type === 'candidate-pair' && row.nominated === true && row.state === 'succeeded')
  let selected: StatsSummary['selected']
  if (pair) {
    const local = byId.get(String(pair.localCandidateId)), remote = byId.get(String(pair.remoteCandidateId))
    const rtt = typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : undefined
    selected = {
      local: [word(local?.candidateType), word(local?.protocol)].filter(Boolean).join(' ') || '?',
      remote: [word(remote?.candidateType), word(remote?.protocol)].filter(Boolean).join(' ') || '?',
      relayServer: typeof local?.url === 'string' ? iceServerAddress(local.url) : undefined,
      relayProtocol: word(local?.relayProtocol),
      roundTripMs: rtt, state: word(pair.state),
    }
  }
  return {
    selected,
    pairs: tally('candidate-pair', 'state'),
    localCandidates: tally('local-candidate', 'candidateType'),
    remoteCandidates: tally('remote-candidate', 'candidateType'),
    inbound: rows.filter(row => row.type === 'inbound-rtp').map(row => ({
      kind: word(row.kind ?? row.mediaType) ?? '?', bytes: count(row.bytesReceived), packets: count(row.packetsReceived), lost: count(row.packetsLost),
      tile: tileFacts(row), recent: recentMedia(pc, row, pictures),
      ...(row.framesDecoded !== undefined ? { framesDecoded: count(row.framesDecoded) } : {}),
      ...(whole(row.framesReceived) !== undefined && { framesReceived: whole(row.framesReceived) }),
      ...(whole(row.framesDropped) !== undefined && { framesDropped: whole(row.framesDropped) }),
      ...(whole(row.freezeCount) !== undefined && { freezes: whole(row.freezeCount) }),
      ...(typeof row.totalFreezesDuration === 'number' && whole(row.totalFreezesDuration) !== undefined &&
        { frozenMs: Math.round(row.totalFreezesDuration * 1000) }),
      ...(typeof row.jitter === 'number' ? { jitterMs: Math.round(row.jitter * 1000) } : {}),
    })),
    outbound: rows.filter(row => row.type === 'outbound-rtp').map(row => ({
      kind: word(row.kind ?? row.mediaType) ?? '?', bytes: count(row.bytesSent), packets: count(row.packetsSent),
      role: outboundRole(row), recent: recentMedia(pc, row),
      framesEncoded: whole(row.framesEncoded), framesSent: whole(row.framesSent),
    })),
  }
}

const utc = (seconds: number | undefined): string | undefined =>
  seconds === undefined || !Number.isFinite(seconds) ? undefined : new Date(Math.floor(seconds) * 1000).toISOString().replace('.000Z', 'Z')
const utcMs = (ms: number | undefined): string | undefined => ms === undefined ? undefined : utc(ms / 1000)

// A report from another device only names the first eight characters
// of each peer. Match a single local device in this call, never just
// the account. Screen tracks are advertised separately from mic/camera.
function noLocalMedia(input: AgentDiagnosticsInput): boolean {
  const call = input.call
  if (input.scope !== 'call' || !call?.onCall || !call.ownDevice || input.media?.localTracks.length !== 0) return false
  const id = shortId(call.ownDevice)
  if (!id || id === '?') return false
  const matches = call.people.flatMap(person => person.devices).filter(d => shortId(d.device) === id)
  return matches.length === 1 && matches[0]!.device === call.ownDevice && matches[0]!.inCall && !matches[0]!.tracks.length
}

const farEnd = (c: ConnectionFacts) => !c.remote && c.tier === 'forwarder' ? "the room's forwarder" : `device ${shortId(c.remote) ?? '?'}`

function forwardedHints(call: NonNullable<AgentDiagnosticsInput['call']>): string[] {
  const { phase, trouble } = forwardedCallFacts(call.forwarded)!
  if (trouble === 'route') return ["This device could not get through the room node's call relay, so it cannot take part in the call. It does not try another way."]
  if (trouble) return [`The call was interrupted (${trouble}) and this device is reconnecting.`]
  if (phase === 'waiting' && call.people.some(person => !person.self && person.devices.some(device => device.inCall)))
    return ['This device is waiting to be let into the call. Somebody who manages this room must have it open.']
  return []
}

/** Plain sentences about what stands out, worst first. Only what the
 *  figures show; never a guess dressed as a finding. */
export function diagnosticHints(input: AgentDiagnosticsInput, idleSource?: string): string[] {
  const hints: string[] = []
  if (!input.room?.open) {
    const failed = (code: string) => input.roomFailure ? input.roomFailure === code
      : input.checks.some(check => check.code === code && (check.outcome === 'problem' || check.outcome === 'unknown'))
    if (failed('DEVICE_ACCESS_EXPIRED')) hints.push("This device's access to the room node expired. Ask the room owner to renew it.")
    else if (failed('ROOM_NODE_ACCESS_REQUIRED')) hints.push('The room node has no active access for this device. Ask the room owner to check its access.')
    else if (failed('ROOM_NODE_REFUSED')) hints.push("The room node refused this device's request to open the room.")
    else if (failed('ROOM_NODE_UNREACHABLE')) hints.push('This device could not reach the room node.')
    else if (failed('ROOM_OPEN_FAILED')) hints.push('The room did not open. This device could not determine why.')
  }
  if (input.media?.cameraPause) hints.push('This device has paused camera video on some or all connections to keep speech clear.')
  const login = input.node?.login
  if (login?.stopped && input.call?.onCall) {
    hints.push("This device's call relay login has stopped. It cannot make or answer connections even if the room is online. Reopen the room to request a new login.")
  } else if (login?.expired) {
    const since = login.expiredAt ? ` at ${utc(login.expiredAt)} (${ago(input.app.now / 1000 - login.expiredAt)})` : ''
    hints.push(`This device's call relay login from the room node expired${since} and has not renewed. This room's calls go only through that relay, so this device cannot make or answer any call connection, though chat still works. Quitting KithMoot fully and opening it again gets a fresh login. It should renew by itself, so report this with the paste.`)
  }
  if (login?.lastFailure && (!login.lastRenewedAt || login.lastFailure.at > login.lastRenewedAt)) {
    hints.push(`The last attempt to renew the node call relay login failed (${login.lastFailure.reason}${login.lastFailure.status ? `, HTTP ${login.lastFailure.status}` : ''}) at ${utc(login.lastFailure.at)} (${ago(input.app.now / 1000 - login.lastFailure.at)}).`)
  }
  if (input.node?.access && input.node.access.state !== 'active') {
    hints.push(`The room node says this device's access is "${input.node.access.state}", not active.`)
  }
  if (input.node?.connectionLost) hints.push('This device has lost its connection to the room node.')
  if (input.node?.callsFull) hints.push('The room node reports that its call relay is full.')
  if (input.account.signedIn && input.account.signerConnected === false) hints.push('The account is signed in but its signer is not connected.')
  if (input.room?.open && input.room.relays.length && !input.room.relays.some(relay => relay.state === 'connected')) {
    hints.push('None of the room\'s relays is connected, so messages and call signals cannot pass.')
  }
  if (input.room?.open && input.room.route === 'relays') {
    const relays = input.room.relays.filter(relay => relay.read !== false)
    const offline = relays.filter(r => r.state === 'disconnected' || r.state === 'closed')
    const auth = relays.filter(r => r.readEvidence === 'authentication-required')
    const denied = relays.filter(r => r.readEvidence === 'refused')
    // A shared report has one error code per relay. It cannot tell us
    // whether a read or a write triggered the authentication request.
    const requested = relays.filter(r => !r.readEvidence && r.lastError === 'auth-required')
    const hosts = (items: RelayFacts[]) => [...new Set(items.map(relay => hostOf(relay.url)))].join(', ')
    if (requested.length) hints.push(`Authentication required on ${hosts(requested)}.`)
    if (offline.length || auth.length || denied.length) {
      // A socket can be up while its reads are refused. A past read is
      // equally poor evidence on a lost socket. Older shared reports have
      // connection states but no read evidence at all.
      if (relays.some(r => r.readEvidence)) {
        const confirmed = relays.filter(r => r.state === 'connected' && r.readEvidence === 'confirmed').length
        hints.push(`${confirmed} of ${relays.length} room relays ${confirmed === 1 ? 'is' : 'are'} connected with confirmed reads. Some messages may be missing.`)
      }
      if (auth.length) hints.push(`Reads need authentication on ${hosts(auth)}.`)
      if (denied.length) hints.push(`Reads were refused on ${hosts(denied)}.`)
      if (offline.length) hints.push(`Disconnected from ${hosts(offline)}.`)
    }
  }
  if (input.account.signedIn && input.account.signerConnected !== false) {
    // These messages cover the whole app session. Report the last occurrence
    // once without attributing it to this room or copying signer error text.
    const timeout = [...input.recentProblems].reverse().find(problem => /^Your signer did not answer[.,]/.test(problem.message))
    if (timeout) {
      const time = /^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)(?:\.\d+)?Z$/.exec(timeout.at)?.[1]
      const current = input.account.signerConnected ? ' It is connected now.' : ''
      hints.push(`An account signer request timed out earlier in this session${time ? ' at ' + time + ' UTC' : ''}.${current}`)
    }
  }
  const refused = input.connections.flatMap(c => c.errors).filter(e => e.code === 401 || e.code === 403)
  if (refused.length) hints.push(`The call relay refused this device's login (${[...new Set(refused.map(e => e.code))].join(', ')}).`)
  const capacity = input.connections.flatMap(c => c.errors).filter(e => e.code === 486 || e.code === 508)
  if (capacity.length) hints.push('The call relay turned a connection away for capacity (486 or 508).')
  for (const c of input.connections) {
    if (!c.current || c.connection === 'connected' || c.closedAt) continue
    if (c.remote && c.signalling === 'have-local-offer' && input.call?.onCall && input.call.joinedAt) {
      const since = Math.max(input.app.now - 15 * 60_000, input.call.joinedAt * 1000)
      const previous = input.connections.filter(p => !p.current && p.remote === c.remote &&
        p.madeAt >= since && p.madeAt <= c.madeAt && (p.connection === 'closed' || p.closedAt !== undefined) &&
        p.timeline.some(line => line.endsWith(' signalling have-local-offer')) &&
        !p.timeline.some(line => line.endsWith(' signalling stable')))
      if (previous.length >= 2) hints.push(`Repeated offers to device ${shortId(c.remote)} closed without an answer. The latest offer is still waiting.`)
    }
    const relays = (c.gathered.relay ?? 0) + (c.stats?.localCandidates.relay ?? 0)
    if (c.policy === 'relay' && relays === 0 && c.gathering === 'complete') {
      hints.push(`The relay-only connection to ${farEnd(c)} gathered no relay candidate, so it cannot connect. Check that this network reaches ${c.servers.flatMap(s => s.urls)[0] ?? 'the call relay'} and that the login is accepted.`)
    } else if ((input.app.now - c.madeAt) / 1000 > 15) {
      const age = Math.round((input.app.now - c.madeAt) / 1000), who = shortId(c.remote) ?? '?'
      hints.push(c.signalling === 'have-local-offer'
        ? `This device offered a connection to device ${who} ${age} s ago and has had no answer. The fault is most likely on that device: get a paste from it too.`
        : `The connection to ${farEnd(c)} has been "${c.connection}" for ${age} s.`)
    }
  }
  if (noLocalMedia(input)) {
    hints.push('This device has no microphone, camera or screen track. If you meant to send sound or video, check the controls on this device.')
  }
  for (const c of input.connections) {
    if (!c.current || c.connection !== 'connected') continue
    if (c.remote && input.call?.onCall && input.call.joinedAt) {
      const since = Math.max(input.app.now - 15 * 60_000, input.call.joinedAt * 1000)
      const recent = input.connections.filter(p => p.remote === c.remote && p.madeAt >= since &&
        p.madeAt <= c.madeAt && (p === c || !p.current && (p.connection === 'closed' || p.closedAt !== undefined)))
      if (recent.length >= 3) hints.push(`This device opened ${recent.length} connections to device ${shortId(c.remote)} in the last 15 minutes. Replacing a connection can interrupt video.`)
    }
    if (!c.stats || (input.app.now - c.madeAt) / 1000 < 10) continue
    if ((!idleSource || idleSource !== c.remote) && !c.stats.inbound.some(row => row.bytes > 0)) {
      hints.push(`The connection to ${farEnd(c)} is up, but no audio or video has arrived on it.`)
    }
    const camera = c.stats.inbound.find(row => row.tile?.role === 'camera' && row.tile.state === 'visible' &&
      row.recent && row.recent.ms >= 2000 && row.recent.tileFrames === 0)?.recent
    if (camera && (camera.framesDecoded ?? 0) > 0) {
      hints.push(`This device decoded new camera frames from ${farEnd(c)}, but the visible tile recorded no new frames in the same interval.`)
    } else if (camera && (camera.framesReceived ?? 0) > 0 && camera.framesDecoded === 0) {
      hints.push(`New camera frames arrived from ${farEnd(c)}, but this device decoded none in the same interval.`)
    }
    const longest = Math.max(0, ...c.stats.inbound.map(row => row.frozenMs ?? 0))
    if (longest >= 1000) hints.push(`The browser recorded ${(longest / 1000).toFixed(1)} seconds of freezes in total on one video stream from ${farEnd(c)}.`)
  }
  for (const person of input.call?.people ?? []) {
    for (const device of person.devices) {
      if (device.inCall && device.route?.exhausted) hints.push(`Every route to device ${shortId(device.device)} has been tried and none worked.`)
    }
  }
  if (input.call?.onCall && input.call.forwarded) hints.push(...forwardedHints(input.call))
  if (input.call?.onCall) {
    const waits = (input.call.people ?? []).filter(person => !person.self).flatMap(person => person.devices)
      .filter(device => device.inCall && device.route?.tier === 'forwarder' && !device.route.connected).map(device => shortId(device.device))
    if (waits.length && (!input.call.joinedAt || input.app.now / 1000 - input.call.joinedAt > 15))
      hints.push(`The forwarder has not connected this device with ${waits.length === 1 ? 'device' : 'devices'} ${waits.join(', ')} yet.`)
    // A device reached through a forwarder has a connected route but no
    // connection of its own; one just joined has not had time for either.
    const connected = new Set(input.connections.filter(c => c.current).map(c => c.remote))
    const settled = !input.call.joinedAt || input.app.now / 1000 - input.call.joinedAt > 15
    const waiting = !settled ? [] : (input.call.people ?? []).filter(person => !person.self).flatMap(person => person.devices)
      .filter(device => device.inCall && device.route?.connected !== true && device.route?.tier !== 'forwarder' && !connected.has(device.device))
    // A pair opens its connection only once one side holds a microphone or
    // camera track (src/slot-peer.ts, src/mesh.ts): two devices holding none
    // are idle by design, not failing. A muted microphone is still a held
    // track, and an advert means one. Unknown here (another device's report)
    // claims neither idle nor a cause.
    const sendingHere = input.media ? input.media.localTracks.length > 0 : undefined
    const idle = sendingHere === false ? waiting.filter(device => device.tracks.length === 0).map(device => device.device) : []
    const unreached = waiting.filter(device => !idle.includes(device.device)).map(device => device.device)
    if (idle.length) {
      hints.push(`Neither this device nor ${idle.length === 1 ? 'device' : 'devices'} ${idle.map(shortId).join(', ')} has a microphone or camera on, so no connection is made between them yet: a call connects two devices only once one of them has something to send. That is expected. It is a fault only if it stays unconnected after someone turns a microphone or camera on.`)
    }
    if (unreached.length) {
      // Never started and started-but-gone point at different faults: the
      // first is before any call relay, in how the two devices agree to connect.
      const started = new Set(input.connections.map(c => c.remote))
      const never = unreached.filter(device => !started.has(device))
      const words = (ids: string[]) => `${ids.length === 1 ? 'device' : 'devices'} ${ids.map(shortId).join(', ')}`
      hints.push(`This device is on the call but has no connection at all to ${words(unreached)}, which ${unreached.length === 1 ? 'is' : 'are'} on it too. The other side sees "waiting" until one is made.`
        + (never.length && sendingHere !== undefined ? ` It has not started one to ${never.length === unreached.length && unreached.length === 1 ? 'it' : words(never)} (none in its recent connections), so nothing for ${never.length === 1 ? 'it' : 'them'} has reached the call relay: the fault is in how the two devices agree to connect, not in the relay or its login.` : ''))
    }
  }
  if (input.call?.onCall && input.call.relayMissingShown) hints.push('The call says no call relay is set up on this device.')
  if (input.call?.onCall && input.node && !input.node.login && !input.call.relayReady) {
    hints.push('This room\'s calls go only through the room node\'s call relay, and this device has no login for it, so it cannot make or answer any call connection.')
  }
  // Only worth saying when something on the call is not through: a working
  // direct call has no use for a relay.
  const callTrouble = input.connections.some(c => c.current && c.connection !== 'connected')
    || (input.call?.people ?? []).some(person => !person.self && person.devices.some(device => device.inCall && device.route?.connected !== true))
  if (input.call?.onCall && !input.node && !input.call.relayReady && callTrouble) {
    hints.push('No call relay is set up on this device, so calls between networks that block direct connections will not connect.')
  }
  if (input.app.online === false) hints.push('The browser says this device is offline.')
  if (input.unavailable.length) hints.push(`Some sections could not be read: ${input.unavailable.join(', ')}.`)
  return hints
}

const GUIDE = [
  'How to read it:',
  '- Ids are the first 8 hex characters of an account, room, call or device key. Match call.id and device ids against a paste from the other device.',
  '- room.route says where messages and call signals travel: "node" (one KithMoot node), "relays" (Nostr relays) or "bothy" (text only).',
  '- A connection with policy "relay" must go through a call relay (TURN); direct paths are never tried.',
  '- call.forwarded means the room node forwards this call. Each device then has one connection, to the forwarder, for everybody, and never one to another device.',
  '- node.login is this device\'s call relay login from the room node: when it last renewed, when it runs out, and the last failure. A failure reason of "unavailable" means the node did not answer or was busy (no reply, 408, 425, 429 or 5xx), "refused" that it said no, "invalid" that its answer failed this device\'s checks.',
  '- fleetwing counts incoming frames accepted and rejected for each track on this connection. Compare two reports. Duplicates can also be rejected. A missing count is unknown.',
  '- connections[].timeline is this device\'s view of one connection, oldest first, in UTC. errors[] are ICE error codes from the relay: 401/403 refused login, 486/508 full, 701 could not reach the server on one interface.',
  '- Inbound and outbound recent counts cover the interval in ms ending near sampledAt on this device. Compare framesEncoded and framesSent at the sender with framesReceived and framesDecoded at the receiver.',
  '- tileFrames counts video element frames minus drops when the same tile was visible at both samples. Missing values are unknown. A still screen may send few frames. freezes and frozenMs are browser totals for that stream.',
  '- callRelay is a call relay the person added themselves; empty is normal. checks are from Run diagnostics, empty if it was not run. recentProblems are messages this device showed since it started.',
  '- Times are UTC.',
]

/** Replaces each known name, as a whole word, with `<name>`: longest first,
 *  so a room called after a person goes as one. */
export function redactNames(text: string, names: readonly string[]): string {
  let out = text
  for (const name of [...new Set(names.map(n => n.trim()).filter(n => n.length >= 2))].sort((a, b) => b.length - a.length)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu'), '<name>')
  }
  return out
}

function ago(seconds: number): string {
  if (seconds < 120) return `${Math.max(0, Math.round(seconds))} s ago`
  if (seconds < 7200) return `${Math.round(seconds / 60)} minutes ago`
  if (seconds < 172800) return `${Math.round(seconds / 3600)} hours ago`
  return `${Math.round(seconds / 86400)} days ago`
}

const OTHERS_GUIDE = '- others[] are the other devices in this room. Detailed statistics are on, so each answered this device\'s ask with its own short report: relays the room uses, the room node, the call and its connections, never names or messages. A report is that device\'s word, not checked by this one. noReport means no answer within 4 s: an older app, Android, an agent, a device that is offline, or one with another room on screen. An agent member cannot ask the room itself yet; a person presses Copy.'

function othersLines(others: readonly OtherDevice[], input: AgentDiagnosticsInput): string[] {
  if (!others.length) return ['Other devices in this room: none.']
  return ['Other devices in this room (each answered for itself):', ...others.map(other => {
    const id = shortId(other.device) ?? '?'
    if (!other.facts) return `- ${id}${other.agent ? ' (agent)' : ''}: no report. An older app, Android, an agent, offline, or another room on its screen.`
    const callId = shortId(input.call?.id)
    const link = input.connections.filter(c => c.current && c.remote === other.device)
    const outbound = link.length === 1 && link[0]!.connection === 'connected' ? link[0]!.stats?.outbound : undefined
    const idle = callId && callId !== '?' && other.facts.cl?.on && other.facts.cl.id === callId &&
      outbound?.length && outbound.every(row => row.bytes === 0 && row.packets === 0) && noLocalMedia(input)
    const hints = diagnosticHints(inputFromShared(other.facts, other.device, input.app.now),
      idle ? shortId(input.call?.ownDevice) : undefined).map(hint => hint.replace(/\bThis device\b/g, 'It').replace(/\bthis device\b/g, 'it'))
    return `- ${id} · ${other.facts.p} · ${other.facts.v}: ${hints.length ? hints.join(' ') : 'nothing stands out.'}`
  })]
}

const SCOPE_LINE = { device: 'this device only', room: 'this room, from this device', call: 'this call, from this device' } as const

function reachWithOthers(scope: 'room' | 'call', others: readonly OtherDevice[]): string {
  const answered = others.filter(other => other.facts).length
  return `this ${scope}, from this device and ${answered} of ${others.length} other${others.length === 1 ? '' : 's'}`
}

// ---------------------------------------------------------------------------
// Detailed statistics shared in a room (src/stats-sharing.ts)
// ---------------------------------------------------------------------------

const SHARED_HOST = /^[a-z0-9]([a-z0-9.-]{0,62}[a-z0-9])?(:\d{1,5})?$/
/** An address, not a name: a relay at one may be someone's own machine. */
const IPV4_HOST = /^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?$/
/** One of the fixed words a report may carry, or "other". */
const sharedWord = (set: SharedWordSet, value: unknown): string =>
  typeof value === 'string' && (SHARED_WORDS[set] as readonly string[]).includes(value) ? value : 'other'
const sharedTier = (value: unknown): string | null =>
  typeof value === 'string' && (SHARED_WORDS.tier as readonly string[]).includes(value) ? value : null
const whole = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.floor(value), 2 ** 40) : undefined

/** What this device tells the room: narrower than its own paste. This room
 *  only; no problem text, no call relay of its own, no checks, no account.
 *  With `roomRelayHosts`, only relays the room itself uses, never the ones
 *  this device added for itself. */
export function sharedFactsFrom(input: AgentDiagnosticsInput, scope: StatsScope, roomRelayHosts?: ReadonlySet<string>): SharedFacts {
  const platform = /^(Desktop|Web)( on (macOS|Windows|Linux|Android))?$/.test(input.app.platform) ? input.app.platform : input.app.platform.startsWith('Desktop') ? 'Desktop' : 'Web'
  const browser = input.app.browser && /^((Electron|Firefox|Edg|Chrome|Safari)( \d{1,4})?|other)$/.test(input.app.browser) ? input.app.browser : undefined
  const relays: SharedRelay[] = (input.room?.relays ?? []).flatMap(relay => {
    const host = hostOf(relay.url).toLowerCase()
    const error = relay.readEvidence === 'authentication-required' ? 'auth-required' : relayErrorWords(relay.lastError)
    if (roomRelayHosts && !roomRelayHosts.has(host)) return []
    return SHARED_HOST.test(host) && !IPV4_HOST.test(host) ? [[host, sharedWord('relay', relay.state), error ? sharedWord('relayError', error) : null] as SharedRelay] : []
  })
  const login = input.node?.login
  const peers: SharedPeer[] = (input.call?.people ?? []).filter(person => !person.self).flatMap(person => person.devices).flatMap(device => {
    const id = shortId(device.device)
    return id && id !== '?' ? [[id, device.inCall, sharedTier(device.route?.tier), device.route?.connected === true, device.route?.exhausted === true] as SharedPeer] : []
  })
  const connections: SharedConnection[] = input.connections.filter(c => c.current).flatMap(c => {
    const to = shortId(c.remote)
    if (!to || to === '?') return []
    const inbound = c.stats?.inbound ?? []
    const bytes = (kind: string) => whole(inbound.filter(row => row.kind === kind).reduce((sum, row) => sum + row.bytes, 0)) ?? 0
    const relayCandidates = Math.min(64, (c.gathered.relay ?? 0) + (c.stats?.localCandidates.relay ?? 0))
    const errors = [...new Set(c.errors.map(e => e.code).filter(code => Number.isSafeInteger(code) && code >= 0 && code <= 999))].slice(0, 4)
    return [[to, sharedTier(c.tier), sharedWord('connection', c.connection), sharedWord('ice', c.ice), sharedWord('signalling', c.signalling), c.policy === 'relay', relayCandidates, errors,
      whole(c.stats?.selected?.roundTripMs) ?? null, bytes('audio'), bytes('video'), whole((c.stats?.outbound ?? []).reduce((sum, row) => sum + row.bytes, 0)) ?? 0,
      whole((input.app.now - c.madeAt) / 1000) ?? 0] as SharedConnection]
  })
  return {
    v: input.app.version.replace(/[^\w.+-]+/g, '-').slice(0, 40) || 'unknown',
    p: platform,
    ...(browser && { b: browser }),
    up: whole(input.app.uptimeSeconds) ?? 0,
    ...(input.app.online !== undefined && { on: input.app.online }),
    rt: input.room?.route ?? 'unknown',
    rel: relays,
    ...(input.node && { nd: {
      ...(input.node.access && { acc: sharedWord('access', input.node.access.state) }),
      ...(input.node.connectionLost !== undefined && { lost: input.node.connectionLost }),
      ...(input.node.callsFull !== undefined && { full: input.node.callsFull }),
      ...(login && { lg: {
        x: login.expired,
        ...(whole(login.expiredAt) !== undefined && { ea: whole(login.expiredAt) }),
        ...(whole(login.secondsLeft) !== undefined && { left: whole(login.secondsLeft) }),
        ...(whole(login.lastRenewedAt) !== undefined && { rn: whole(login.lastRenewedAt) }),
        busy: login.renewing || login.retryPending,
        ...(login.lastFailure && { lf: [sharedWord('failure', login.lastFailure.reason), Math.min(999, whole(login.lastFailure.status) ?? 0), whole(login.lastFailure.at) ?? 0] as [string, number, number] }),
      } }),
    } }),
    ...(input.call && { cl: {
      on: input.call.onCall,
      ...(shortId(input.call.id) && shortId(input.call.id) !== '?' && { id: shortId(input.call.id) }),
      ...(whole(input.call.joinedAt) !== undefined && { j: whole(input.call.joinedAt) }),
      rr: input.call.relayReady,
      d: peers,
    } }),
    ...(scope === 'call' && { cx: connections }),
  }
}

/** Another device's report, read back into the shape the hints read. Only
 *  what the report holds; everything else is left empty, never guessed. */
export function inputFromShared(facts: SharedFacts, device: string, nowMs: number): AgentDiagnosticsInput {
  const login = facts.nd?.lg
  return {
    app: { version: facts.v, platform: facts.p, browser: facts.b, uptimeSeconds: facts.up, online: facts.on, now: nowMs },
    account: { signedIn: false },
    room: { id: '', route: facts.rt, open: true, relays: facts.rel.map(([host, state, error]) => ({ url: `wss://${host}`, state, lastError: error ?? undefined })) },
    node: facts.nd && {
      host: '', calls: 'relay-only', access: facts.nd.acc ? { state: facts.nd.acc, at: nowMs / 1000 } : undefined,
      connectionLost: facts.nd.lost, callsFull: facts.nd.full,
      login: login && {
        // Not in a report: zero, which no hint reads as a time.
        stopped: false, expired: login.x, expiredAt: login.ea, secondsLeft: login.left, loginExpiresAt: 0, accessExpiresAt: 0,
        renewing: login.busy, retryPending: false, retryWaitsForAccess: false, routes: 0, peers: 0, lastRenewedAt: login.rn,
        lastFailure: login.lf && { reason: login.lf[0], status: login.lf[1], at: login.lf[2] },
      },
    },
    call: facts.cl && {
      onCall: facts.cl.on, ownDevice: device, joinedAt: facts.cl.j, relayReady: facts.cl.rr ?? false, relayMissingShown: false, iceServers: [],
      people: [{ participant: '', self: false, devices: facts.cl.d.map(([id, inCall, tier, connected, exhausted]) => ({
        device: id, inCall, tracks: [], ...(tier !== null && { route: { tier, connected, exhausted } }),
      })) }],
    },
    connections: (facts.cx ?? []).map(([to, tier, connection, ice, signalling, relayOnly, relayCandidates, errors, roundTripMs, inAudio, inVideo, out, age]) => ({
      tier: tier ?? 'direct', remote: to, madeAt: nowMs - age * 1000, current: true, connection, ice, gathering: relayCandidates ? 'complete' : 'unknown', signalling,
      policy: relayOnly ? 'relay' : 'all', servers: [], timeline: [], gathered: { relay: relayCandidates }, errors: errors.map(code => ({ at: '', code })),
      // Nothing measured reads as "not known", never as "nothing arrived".
      stats: roundTripMs === null && inAudio + inVideo + out === 0 ? undefined : { pairs: {}, localCandidates: { relay: relayCandidates }, remoteCandidates: {},
        selected: roundTripMs === null ? undefined : { local: '', remote: '', roundTripMs },
        inbound: [{ kind: 'audio', bytes: inAudio, packets: 0, lost: 0 }, { kind: 'video', bytes: inVideo, packets: 0, lost: 0 }],
        outbound: [{ kind: 'all', bytes: out, packets: 0 }] },
    })),
    callRelay: {}, recentProblems: [], checks: [], unavailable: [],
  }
}

/** A report in words, for the paste's JSON. */
function sharedJson(facts: SharedFacts) {
  const login = facts.nd?.lg
  return {
    version: facts.v, platform: facts.p, browser: facts.b, uptimeSeconds: facts.up, online: facts.on, route: facts.rt,
    relays: facts.rel.map(([host, state, error]) => ({ host, state, error: error ?? undefined })),
    node: facts.nd && { access: facts.nd.acc, connectionLost: facts.nd.lost, callsFull: facts.nd.full, login: login && {
      expired: login.x, expiredAt: utc(login.ea), secondsLeft: login.left, lastRenewedAt: utc(login.rn), renewing: login.busy,
      lastFailure: login.lf && { reason: login.lf[0], status: login.lf[1] || undefined, at: utc(login.lf[2]) },
    } },
    call: facts.cl && { onCall: facts.cl.on, id: facts.cl.id, joinedAt: utc(facts.cl.j), relayReady: facts.cl.rr,
      devices: facts.cl.d.map(([device, inCall, tier, connected, exhausted]) => ({ device, inCall, tier: tier ?? undefined, connected, exhausted })) },
    connections: facts.cx?.map(([to, tier, connection, ice, signalling, relayOnly, relayCandidates, errors, roundTripMs, inAudioBytes, inVideoBytes, outBytes, ageSeconds]) => ({
      to, tier: tier ?? undefined, connection, ice, signalling, relayOnly, relayCandidates, errors, roundTripMs: roundTripMs ?? undefined, inAudioBytes, inVideoBytes, outBytes, ageSeconds })),
    truncated: facts.tr,
  }
}

/** Another device in the room: what it reported, or that it did not. */
export interface OtherDevice {
  device: string
  participant: string
  agent?: boolean
  facts?: SharedFacts
}

/** The text that goes on the clipboard. `others` is set when detailed
 *  statistics are on and this device asked the room. */
export function buildAgentDiagnostics(input: AgentDiagnosticsInput, others?: readonly OtherDevice[]): string {
  const hints = diagnosticHints(input)
  const body = {
    format: AGENT_DIAGNOSTICS_FORMAT,
    scope: input.scope,
    madeAt: utcMs(input.app.now),
    app: { version: input.app.version, platform: input.app.platform, browser: input.app.browser,
      uptimeSeconds: Math.round(input.app.uptimeSeconds), online: input.app.online, visible: input.app.visible },
    account: { signedIn: input.account.signedIn, account: shortId(input.account.pubkey), signerConnected: input.account.signerConnected, network: input.account.network },
    room: input.room && {
      id: shortId(input.room.id), route: input.room.route, open: input.room.open, joining: input.room.joining, epoch: input.room.epoch, people: input.room.people,
      relays: input.room.relays.map(relay => ({
        host: hostOf(relay.url), state: relay.state, authentication: relay.authentication, readEvidence: relay.readEvidence,
        lastError: relayErrorWords(relay.lastError), lastConnectedAt: utcMs(relay.lastConnectedAt), lastPublishedAt: utcMs(relay.lastPublishedAt),
      })),
    },
    node: input.node && {
      host: input.node.host, calls: input.node.calls, access: input.node.access && { state: input.node.access.state, at: utc(input.node.access.at) },
      accessFailure: input.node.accessFailure && { ...input.node.accessFailure, at: utc(input.node.accessFailure.at) },
      connectionLost: input.node.connectionLost, callsFull: input.node.callsFull,
      callRefusal: input.node.callRefusal && { code: input.node.callRefusal.code, at: utcMs(input.node.callRefusal.at) },
      keeper: input.node.keeper,
      login: input.node.login && {
        ...input.node.login,
        route: input.node.login.route ? iceServerAddress(input.node.login.route) : undefined,
        expiredAt: utc(input.node.login.expiredAt), loginExpiresAt: utc(input.node.login.loginExpiresAt),
        accessExpiresAt: utc(input.node.login.accessExpiresAt), lastRenewedAt: utc(input.node.login.lastRenewedAt),
        lastFailure: input.node.login.lastFailure && { ...input.node.login.lastFailure, at: utc(input.node.login.lastFailure.at) },
      },
    },
    call: input.call && {
      onCall: input.call.onCall, id: shortId(input.call.id), ownDevice: shortId(input.call.ownDevice), docked: input.call.docked,
      joinedAt: input.call.joinedAt ? utc(input.call.joinedAt) : undefined,
      relayRequired: input.call.relayRequired, relayReady: input.call.relayReady, relayMissingShown: input.call.relayMissingShown,
      forwarded: forwardedCallFacts(input.call.forwarded),
      iceServers: input.call.iceServers.map(server => ({ urls: server.urls.map(iceServerAddress).filter(Boolean), login: server.login })),
      people: input.call.people.map(person => ({
        account: shortId(person.participant), self: person.self || undefined, agent: person.agent || undefined, away: person.away || undefined,
        devices: person.devices.map(device => ({
          device: shortId(device.device), inCall: device.inCall,
          route: device.route && { ...device.route, endpoint: device.route.endpoint === device.device ? undefined : shortId(device.route.endpoint) },
          tracks: device.tracks.filter(track => /^[a-z0-9 -]{1,40}$/i.test(track)),
        })),
      })),
    },
    connections: input.connections.map(c => ({
      to: shortId(c.remote), tier: c.tier, current: c.current, madeAt: utcMs(c.madeAt), closedAt: utcMs(c.closedAt),
      connection: c.connection, ice: c.ice, gathering: c.gathering, signalling: c.signalling, policy: c.policy,
      servers: c.servers.map(server => ({ urls: server.urls.map(iceServerAddress).filter(Boolean), login: server.login })),
      gathered: c.gathered, errors: c.errors.map(e => ({ ...e, server: e.server ? iceServerAddress(e.server) : undefined })),
      timeline: c.timeline.filter(line => /^\d\d:\d\d:\d\d [a-z0-9 (),-]+$/i.test(line)),
      sampledAt: c.sampledAt === undefined ? undefined : new Date(c.sampledAt).toISOString(),
      fleetwing: c.fleetwing?.map(({ role, accepted, rejected, sampledAt }) => ({ role, accepted, rejected, sampledAt: utcMs(sampledAt) })),
      stats: c.stats,
    })),
    callRelay: {
      manual: input.callRelay.manual && { urls: input.callRelay.manual.urls.map(iceServerAddress).filter(Boolean), standby: input.callRelay.manual.standby },
      spry: input.callRelay.spryHost ? { host: input.callRelay.spryHost } : undefined,
      relayLost: input.callRelay.relayLost,
    },
    media: input.media && {
      microphone: word(input.media.microphone), camera: word(input.media.camera),
      cameraPause: word(input.media.cameraPause),
      localTracks: input.media.localTracks.map(track => ({ kind: word(track.kind) ?? '?', readyState: word(track.readyState) ?? '?', muted: track.muted === true, enabled: track.enabled === true })),
    },
    recentProblems: input.recentProblems.map(problem => ({ at: problem.at, message: scrub(problem.message) })),
    checks: input.checks.filter(check => /^[A-Z][A-Z0-9_]{2,48}$/.test(check.code)),
    ...(input.sendTrace && input.sendTrace.recorded > 0 ? { sendTrace: input.sendTrace } : {}),
    unavailable: input.unavailable.length ? input.unavailable : undefined,
  }
  return [
    'KithMoot detailed diagnostics',
    `${input.app.version} · ${input.app.platform} · ${utcMs(input.app.now)}${input.scope ? ` · ${others && input.scope !== 'device' ? reachWithOthers(input.scope, others) : SCOPE_LINE[input.scope]}` : ''}`,
    'This holds no keys, passwords, links or message text. Ids are cut to 8 characters, names this device knows are replaced with <name>, and device IP addresses are left out. Server hostnames (relays, call relays, the room node) are kept, because a fault is often there.',
    '',
    'What stands out:',
    ...(hints.length ? hints.map(hint => `- ${hint}`) : [others?.length ? '- Nothing stands out on this device.' : '- Nothing stands out on this device. Compare with a paste from the other device.']),
    ...(others ? ['', ...othersLines(others, input)] : []),
    '',
    ...GUIDE,
    ...(others ? [OTHERS_GUIDE] : []),
    '',
    '```json',
    JSON.stringify(others ? { ...body, others: others.map(other => ({
      device: shortId(other.device), account: shortId(other.participant), agent: other.agent || undefined,
      report: other.facts ? sharedJson(other.facts) : undefined, noReport: other.facts ? undefined : true,
    })) } : body, (_key, value) => value === undefined ? undefined : value, 1),
    '```',
  ].join('\n')
}
