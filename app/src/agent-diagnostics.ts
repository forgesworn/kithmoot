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

export const AGENT_DIAGNOSTICS_FORMAT = 'kithmoot-diagnostics/1'

export interface RelayFacts {
  url: string
  state: string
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
  stats?: StatsSummary
}

export interface StatsSummary {
  selected?: { local: string; remote: string; relayServer?: string; relayProtocol?: string; roundTripMs?: number; state?: string }
  pairs: Record<string, number>
  localCandidates: Record<string, number>
  remoteCandidates: Record<string, number>
  inbound: Array<{ kind: string; bytes: number; packets: number; lost: number; framesDecoded?: number; jitterMs?: number }>
  outbound: Array<{ kind: string; bytes: number; packets: number }>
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
  }
  connections: ConnectionFacts[]
  callRelay: { manual?: { urls: string[]; standby: boolean }; spryHost?: string; relayLost?: boolean }
  /** Omitted outside a call's copy. */
  media?: { microphone?: string; camera?: string; localTracks: Array<{ kind: string; readyState: string; muted: boolean; enabled: boolean }> }
  /** Which button made the copy: the device's, the room's or the call's. */
  scope?: 'device' | 'room' | 'call'
  recentProblems: Array<{ at: string; message: string }>
  checks: Array<{ stage: string; outcome: string; code: string }>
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

/** One connection's `getStats()` rows, cut down to what explains a call:
 *  candidate types, the selected pair, and media counts. No addresses. */
export function summariseStats(rows: readonly Record<string, unknown>[]): StatsSummary {
  const byId = new Map(rows.map(row => [String(row.id), row]))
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
      ...(row.framesDecoded !== undefined ? { framesDecoded: count(row.framesDecoded) } : {}),
      ...(typeof row.jitter === 'number' ? { jitterMs: Math.round(row.jitter * 1000) } : {}),
    })),
    outbound: rows.filter(row => row.type === 'outbound-rtp').map(row => ({
      kind: word(row.kind ?? row.mediaType) ?? '?', bytes: count(row.bytesSent), packets: count(row.packetsSent),
    })),
  }
}

const utc = (seconds: number | undefined): string | undefined =>
  seconds === undefined || !Number.isFinite(seconds) ? undefined : new Date(Math.floor(seconds) * 1000).toISOString().replace('.000Z', 'Z')
const utcMs = (ms: number | undefined): string | undefined => ms === undefined ? undefined : utc(ms / 1000)

/** Plain sentences about what stands out, worst first. Only what the
 *  figures show; never a guess dressed as a finding. */
export function diagnosticHints(input: AgentDiagnosticsInput): string[] {
  const hints: string[] = []
  const login = input.node?.login
  if (login?.expired) {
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
  const refused = input.connections.flatMap(c => c.errors).filter(e => e.code === 401 || e.code === 403)
  if (refused.length) hints.push(`The call relay refused this device's login (${[...new Set(refused.map(e => e.code))].join(', ')}).`)
  const capacity = input.connections.flatMap(c => c.errors).filter(e => e.code === 486 || e.code === 508)
  if (capacity.length) hints.push('The call relay turned a connection away for capacity (486 or 508).')
  for (const c of input.connections) {
    if (!c.current || c.connection === 'connected' || c.closedAt) continue
    const relays = (c.gathered.relay ?? 0) + (c.stats?.localCandidates.relay ?? 0)
    if (c.policy === 'relay' && relays === 0 && c.gathering === 'complete') {
      hints.push(`The relay-only connection to device ${shortId(c.remote) ?? '?'} gathered no relay candidate, so it cannot connect. Check that this network reaches ${c.servers.flatMap(s => s.urls)[0] ?? 'the call relay'} and that the login is accepted.`)
    } else if ((input.app.now - c.madeAt) / 1000 > 15) {
      const age = Math.round((input.app.now - c.madeAt) / 1000), who = shortId(c.remote) ?? '?'
      hints.push(c.signalling === 'have-local-offer'
        ? `This device offered a connection to device ${who} ${age} s ago and has had no answer. The fault is most likely on that device: get a paste from it too.`
        : `The connection to device ${who} has been "${c.connection}" for ${age} s.`)
    }
  }
  for (const c of input.connections) {
    if (!c.current || c.connection !== 'connected' || !c.stats || (input.app.now - c.madeAt) / 1000 < 10) continue
    if (!c.stats.inbound.some(row => row.bytes > 0)) hints.push(`The connection to device ${shortId(c.remote) ?? '?'} is up, but no audio or video has arrived on it.`)
  }
  for (const person of input.call?.people ?? []) {
    for (const device of person.devices) {
      if (device.inCall && device.route?.exhausted) hints.push(`Every route to device ${shortId(device.device)} has been tried and none worked.`)
    }
  }
  if (input.call?.onCall) {
    // A device reached through a forwarder has a connected route but no
    // connection of its own; one just joined has not had time for either.
    const connected = new Set(input.connections.filter(c => c.current).map(c => c.remote))
    const settled = !input.call.joinedAt || input.app.now / 1000 - input.call.joinedAt > 15
    const unreached = !settled ? [] : (input.call.people ?? []).filter(person => !person.self).flatMap(person => person.devices)
      .filter(device => device.inCall && device.route?.connected !== true && !connected.has(device.device)).map(device => shortId(device.device))
    if (unreached.length) hints.push(`This device is on the call but has no connection at all to ${unreached.length === 1 ? 'device' : 'devices'} ${unreached.join(', ')}, which ${unreached.length === 1 ? 'is' : 'are'} on it too. The other side sees "waiting" until one is made.`)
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
  '- node.login is this device\'s call relay login from the room node: when it last renewed, when it runs out, and the last failure. A failure reason of "unavailable" means the node did not answer or was busy (no reply, 408, 425, 429 or 5xx), "refused" that it said no, "invalid" that its answer failed this device\'s checks.',
  '- connections[].timeline is this device\'s view of one connection, oldest first, in UTC. errors[] are ICE error codes from the relay: 401/403 refused login, 486/508 full, 701 could not reach the server on one interface.',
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

const SCOPE_LINE = { device: 'this device only', room: 'this room, from this device', call: 'this call, from this device' } as const

/** The text that goes on the clipboard. */
export function buildAgentDiagnostics(input: AgentDiagnosticsInput): string {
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
      stats: c.stats,
    })),
    callRelay: {
      manual: input.callRelay.manual && { urls: input.callRelay.manual.urls.map(iceServerAddress).filter(Boolean), standby: input.callRelay.manual.standby },
      spry: input.callRelay.spryHost ? { host: input.callRelay.spryHost } : undefined,
      relayLost: input.callRelay.relayLost,
    },
    media: input.media && {
      microphone: word(input.media.microphone), camera: word(input.media.camera),
      localTracks: input.media.localTracks.map(track => ({ kind: word(track.kind) ?? '?', readyState: word(track.readyState) ?? '?', muted: track.muted === true, enabled: track.enabled === true })),
    },
    recentProblems: input.recentProblems.map(problem => ({ at: problem.at, message: scrub(problem.message) })),
    checks: input.checks.filter(check => /^[A-Z][A-Z0-9_]{2,48}$/.test(check.code)),
    unavailable: input.unavailable.length ? input.unavailable : undefined,
  }
  return [
    'KithMoot detailed diagnostics',
    `${input.app.version} · ${input.app.platform} · ${utcMs(input.app.now)}${input.scope ? ` · ${SCOPE_LINE[input.scope]}` : ''}`,
    'This holds no keys, passwords, links or message text. Ids are cut to 8 characters, names this device knows are replaced with <name>, and device IP addresses are left out. Server hostnames (relays, call relays, the room node) are kept, because a fault is often there.',
    '',
    'What stands out:',
    ...(hints.length ? hints.map(hint => `- ${hint}`) : ['- Nothing stands out on this device. Compare with a paste from the other device.']),
    '',
    ...GUIDE,
    '',
    '```json',
    JSON.stringify(body, (_key, value) => value === undefined ? undefined : value, 1),
    '```',
  ].join('\n')
}
