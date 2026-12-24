import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { NodeRefusal, type NodeRoom } from './ledger.js'
import { NodeSupervisor, type CloseRequest } from './supervisor.js'
import { readNodeTurnPorts, type NodeTurnPorts } from '@forgesworn/fold-kit/node-room'
import { pollHex, VEIL_POLL_ROUTES } from '../../veil-room-poll.js'
import { RECAP_ROUTES } from '../../veil-recap-routes.js'
import { NODE_VERSION } from './version.js'
import { HOST_ROUTES } from '../../host-routes.js'
import { CALL_OFFER_BYTES, CALL_ROUTES } from '../../call-routes.js'
import type { NodeCalls } from './calls.js'

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
function object(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !fields.includes(k))) throw new NodeRefusal(400, 'invalid-request')
}
/** Only the local CLI creates a code; the daemon never prints pairing secrets. */
export function preparePairing(supervisor: NodeSupervisor): { code: string; expiresAt: number } {
  // A fresh local code also lets the existing owner reconnect another device.
  // The claim endpoint never transfers ownership to a different signer.
  const code = randomBytes(32).toString('base64url'), expiresAt = supervisor.now() + 360
  supervisor.ledger.setMeta('pairing', JSON.stringify({ digest: digest(code), expiresAt }))
  return { code, expiresAt }
}
type Rate = { start: number; count: number; strangers: number; preflights: number }
/** Per-minute budgets. `perAddress` covers all traffic from one address.
 * Pilot preflights and stranger requests each have a separate `strangers` cap. */
export const LIMITS = { inFlight: 64, perAddress: 1200, strangers: 240, addresses: 2048 }
export function nodeHttp(supervisor: NodeSupervisor, options: {
  origin: string; origins: string[]; serviceKey: string; turnPorts?: NodeTurnPorts; secondBellWatch?: boolean; limits?: typeof LIMITS
  /** Absent unless this node forwards group calls: the routes then do not exist. */
  forwarding?: NodeCalls
  /** One line for each refused host request: the path and the reason, never a key or a room. */
  log?: (line: string) => void
}): Server {
  const limits = options.limits ?? LIMITS, hosts = supervisor.ledger.hosts, hostPaths = new Set<string>(Object.values(HOST_ROUTES))
  const audience = new URL(options.origin), ports = readNodeTurnPorts(options.turnPorts)
  if (!ports) throw Error('Invalid node TURN ports')
  if (audience.protocol !== 'https:' || audience.origin !== options.origin || audience.hostname !== supervisor.host) throw Error('Invalid node HTTPS audience')
  for (const origin of options.origins) { const url = new URL(origin); if (url.origin !== origin || url.protocol !== 'https:') throw Error('Invalid browser origin') }
  const origins = new Set(options.origins), rates = new Map<string, Rate>(), slots = new WeakMap<IncomingMessage, Rate>()
  let requests = 0
  const authenticate = (request: IncomingMessage, path: string, body: Buffer): string => {
    const authorization = request.headers.authorization
    if (!authorization || authorization.length > 12000 || !/^Nostr [A-Za-z0-9+/]+={0,2}$/.test(authorization)) throw new NodeRefusal(401, 'authentication-required')
    let event: Event
    try { event = JSON.parse(Buffer.from(authorization.slice(6), 'base64').toString('utf8')) as Event } catch { throw new NodeRefusal(401, 'invalid-authentication') }
    const now = supervisor.now()
    if (!event || Object.keys(event).length !== 7 || event.kind !== 27235 || event.content !== '' || !Number.isSafeInteger(event.created_at)
      || event.created_at < now - 60 || event.created_at > now + 30 || !Array.isArray(event.tags) || event.tags.length !== 4
      || event.tags.some(t => !Array.isArray(t) || t.length !== 2 || t.some(v => typeof v !== 'string')) || !verifyEvent(event)) throw new NodeRefusal(401, 'invalid-authentication')
    const tags = new Map(event.tags.map(t => [t[0], t[1]]))
    if (tags.size !== 4 || tags.get('u') !== options.origin + path || tags.get('method') !== 'POST'
      || tags.get('payload') !== digest(body) || !/^[A-Za-z0-9_-]{43}$/.test(tags.get('nonce') ?? '')) throw new NodeRefusal(401, 'invalid-authentication')
    if (hosts.blocked(event.pubkey)) throw new NodeRefusal(403, 'key-blocked')
    supervisor.ledger.consumeNonce(digest(event.pubkey + ':' + tags.get('nonce')), now + 120, event.pubkey)
    return event.pubkey
  }
  // A device holding a live call grant learns only whether new calls fit,
  // never the counts. The public info and status answers carry nothing.
  const callsFull = () => { const capacity = supervisor.callCapacity(); return capacity ? { callCapacity: { v: 1, full: capacity.full } } : {} }
  const recapPaths = new Set<string>(Object.values(RECAP_ROUTES)), forwarding = options.forwarding
  const callPaths = new Set<string>(forwarding ? Object.values(CALL_ROUTES) : [])
  const bellPolicy = options.secondBellWatch === true ? { secondBellWatch: true } : {}
  const proved = new WeakSet<IncomingMessage>(), logged = new Map<string, number>()
  const dispatch = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const origin = request.headers.origin
    if (origin) {
      if (!origins.has(origin)) throw new NodeRefusal(403, 'origin-refused')
      response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin')
    }
    const path = request.url ?? ''
    if (recapPaths.has(path) && !supervisor.ledger.recapPilot) throw new NodeRefusal(404, 'not-found')
    if (request.method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST')
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      response.writeHead(204); response.end(); return
    }
    const reply = (value: unknown) => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)) }
    if (request.method === 'GET' && path === '/node/v1/info') return reply({ v: 1, profile: 'kithmoot-node/1', version: NODE_VERSION, origin: options.origin,
      serviceKey: options.serviceKey, relay: `wss://${audience.host}/events`, files: 'off', calls: 'relay-only', existingRooms: true, ...(supervisor.ledger.recapPilot ? { recapPilot: true } : {}), hosts: true,
      ...(forwarding ? { callForwarding: 1 } : {}), ...(supervisor.ledger.collectiveRequests ? { collectiveRequests: true } : {}), ...(ports.udpTcp === 3478 && ports.tls === 5349 ? {} : { turnPorts: ports }) })
    if (request.method === 'GET' && path === '/node/v1/status') return reply(supervisor.status())
    if (request.method !== 'POST' || !['/node/v1/claim', '/node/v1/move-proof', '/node/v1/enrol', '/groups/v1/events', '/node/v1/access', '/node/v1/close',
      '/node/v1/operation', '/node/v1/status', '/node/v1/veil/challenge', '/node/v1/veil/admit', ...Object.values(HOST_ROUTES),
      ...Object.values(VEIL_POLL_ROUTES), ...recapPaths, ...callPaths].includes(path)) throw new NodeRefusal(404, 'not-found')
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '') || request.headers['content-encoding']) throw new NodeRefusal(415, 'json-required')
    const limit = path === '/node/v1/move-proof' ? 128 : path === '/groups/v1/events' || path === HOST_ROUTES.events ? 16384 : path === '/node/v1/close' ? 1024 * 1024 : path === VEIL_POLL_ROUTES.ballot ? 8192 : path === RECAP_ROUTES.offer ? 16384 : callPaths.has(path) && path === CALL_ROUTES.offer ? CALL_OFFER_BYTES : 65536
    const chunks: Buffer[] = []; let bytes = 0
    for await (const chunk of request) { bytes += chunk.length; if (bytes > limit) throw new NodeRefusal(413, 'request-too-large'); chunks.push(Buffer.from(chunk)) }
    const body = Buffer.concat(chunks)
    const payload = (): unknown => {
      try { return JSON.parse(body.toString('utf8')) } catch { throw new NodeRefusal(400, 'invalid-json') }
    }
    if (path === '/node/v1/move-proof') {
      if (request.headers.authorization !== undefined || request.headers.cookie !== undefined) throw new NodeRefusal(400, 'invalid-request')
      const value = payload()
      object(value, ['nonce'])
      if (typeof value.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(value.nonce)) throw new NodeRefusal(400, 'invalid-request')
      return reply(supervisor.moveProof(options.origin, value.nonce))
    }
    if (path === VEIL_POLL_ROUTES.view || path === VEIL_POLL_ROUTES.ballot) {
      if (request.headers.authorization !== undefined || request.headers.cookie !== undefined) throw new NodeRefusal(400, 'poll-identity-not-accepted')
      const value = payload(), voting = path === VEIL_POLL_ROUTES.ballot
      object(value, voting ? ['poll', 'ticket', 'contribution'] : ['poll', 'ticket'])
      if (!pollHex(value.poll)) throw new NodeRefusal(400, 'invalid-request')
      const polls = supervisor.ledger.polls
      return reply(voting ? await polls.cast(value.poll, value.ticket, value.contribution) : polls.view(value.poll, value.ticket))
    }
    if (path === RECAP_ROUTES.view || path === RECAP_ROUTES.offer) {
      if (request.headers.authorization !== undefined || request.headers.cookie !== undefined) throw new NodeRefusal(400, 'recap-identity-not-accepted')
      const value = payload()
      object(value, path === RECAP_ROUTES.view ? ['ticket'] : ['ticket', 'id', 'envelope'])
      if (!pollHex(value.ticket)) throw new NodeRefusal(400, 'invalid-request')
      if (path === RECAP_ROUTES.view) return reply(supervisor.ledger.recaps.view(value.ticket))
      if (!pollHex(value.id) || typeof value.envelope !== 'string') throw new NodeRefusal(400, 'invalid-request')
      if (Buffer.byteLength(value.envelope) > 12288) throw new NodeRefusal(413, 'request-too-large')
      return reply(supervisor.offerRecap(value.ticket, value.id, value.envelope))
    }
    const actor = authenticate(request, path, body)
    // Signed requests from the owner or a device holding a live grant do not
    // spend the stranger budget: every device in a household shares one IP.
    const slot = slots.get(request)
    if (slot && (supervisor.ledger.meta('owner') === actor || hosts.operator(actor) || supervisor.ledger.active().some(g => g.device === actor))) slot.strangers--
    // From here a refusal is one given to a key that proved itself.
    proved.add(request)
    // Hosting that has never been used stays out of sight of everyone but the operator.
    if (hostPaths.has(path) && !hosts.enabled && !hosts.operator(actor)) throw new NodeRefusal(404, 'not-found')
    // Anyone but the owner enrols under their own host grant, or not at all:
    // settled before what they sent is parsed.
    // A node that has never hosted answers a stranger exactly as it always did.
    const host = path !== '/node/v1/enrol' || !hosts.enabled || supervisor.ledger.meta('owner') === actor ? undefined : actor
    if (host !== undefined) hosts.authorise(host, supervisor.now())
    const value = payload()
    const owner = (): void => { if (supervisor.ledger.meta('owner') !== actor) throw new NodeRefusal(403, 'owner-required') }
    switch (path) {
      case RECAP_ROUTES.manage:
        object(value, ['action', 'room', 'proposal', 'id'])
        object(value, value.action === 'open' ? ['action', 'room', 'proposal'] : ['action', 'room', 'id'])
        return reply(supervisor.ledger.recaps.manage(actor, value))
      case VEIL_POLL_ROUTES.manage:
        object(value, ['action', 'room', 'motion', 'members', 'poll', 'tally'])
        return reply(supervisor.ledger.polls.manage(actor, value))
      case '/node/v1/status': {
        owner(); object(value, [])
        return reply({ ...await supervisor.ownerStatus(), serviceKey: options.serviceKey })
      }
      case '/node/v1/claim': {
        object(value, ['code'])
        const heldOwner = supervisor.ledger.meta('owner')
        if (heldOwner && heldOwner !== actor) throw new NodeRefusal(409, 'node-already-paired')
        const pairing = supervisor.ledger.meta('pairing')
        const state = pairing ? JSON.parse(pairing) as { digest: string; expiresAt: number } : undefined
        if (typeof value.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.code) || !state || state.expiresAt <= supervisor.now()
          || !timingSafeEqual(Buffer.from(state.digest, 'hex'), Buffer.from(digest(value.code), 'hex'))) throw new NodeRefusal(403, 'pairing-expired')
        if (!heldOwner) supervisor.ledger.claimOwner(actor)
        supervisor.ledger.setMeta('pairing', '')
        return reply({ paired: true })
      }
      case '/node/v1/enrol': {
        if (!hosts.enabled) owner()
        object(value, ['room', 'authority', 'inviter', 'ends', 'existing', 'veil', 'forwarderDevice'])
        const { veil, forwarderDevice, ...room } = value
        if (forwarderDevice !== undefined) {
          owner()
          if (typeof forwarderDevice !== 'string') throw new NodeRefusal(400, 'invalid-forwarder')
        }
        await supervisor.enrol(room as unknown as NodeRoom, veil, host, forwarderDevice)
        return reply({ enrolled: true, ...(forwarderDevice !== undefined && { forwarderReserved: true }) })
      }
      case HOST_ROUTES.events: {
        const answer = await supervisor.hostEvent(actor, value)
        if (answer.status === 'refused') options.log?.(`host message refused reason=${answer.reason}`)
        return reply(answer)
      }
      case HOST_ROUTES.report:
      case HOST_ROUTES.mine: {
        object(value, [])
        return reply(path === HOST_ROUTES.report ? hosts.report(actor) : hosts.mine(actor))
      }
      case '/node/v1/veil/challenge':
      case '/node/v1/veil/admit': {
        const issuing = path === '/node/v1/veil/challenge'
        object(value, issuing ? ['room', 'resume'] : ['room', 'request'])
        if (typeof value.room !== 'string' || !/^[0-9a-f]{64}$/.test(value.room)) throw new NodeRefusal(400, 'invalid-request')
        if (issuing && value.resume !== undefined && typeof value.resume !== 'boolean') throw new NodeRefusal(400, 'invalid-request')
        return reply(issuing ? await supervisor.issueVeilChallenge(value.room, actor, value.resume === true) : await supervisor.admitVeil(value.room, actor, value.request))
      }
      case '/groups/v1/events': {
        if (!value || typeof value !== 'object' || (value as Event).pubkey !== actor) throw new NodeRefusal(403, 'room-authority-required')
        return reply(await supervisor.apply(value))
      }
      case '/node/v1/access': {
        object(value, ['room', 'grant'])
        if (typeof value.room !== 'string' || !/^[0-9a-f]{64}$/.test(value.room) || value.grant !== undefined && (typeof value.grant !== 'string' || !/^[0-9a-f]{32}$/.test(value.grant))) throw new NodeRefusal(400, 'invalid-request')
        if (value.grant === undefined) {
          // NIP-98 already proves ownership of the asking device key. An
          // existing-room migration can provision that key before announcing
          // its destination, so no extra grant carrier or online keeper is needed.
          const room = supervisor.ledger.room(value.room)
          if (!room?.existing || room.state !== 'active') throw new NodeRefusal(403, 'access-required')
          const own = supervisor.ledger.active().filter(g => g.roomId === value.room && g.device === actor)
            .sort((a, b) => b.createdAt - a.createdAt)[0]
          if (!own) throw new NodeRefusal(403, 'access-required')
          return reply({ state: 'active', event: own.event, ...bellPolicy, ...(own.scopes.includes('turn') ? { offer: await supervisor.offer(value.room, actor), ...callsFull() } : {}) })
        }
        const closed = supervisor.ledger.closedProof(value.room)
        // The node closed this room itself. It holds no room authority, so it
        // can only say so: this is not the keeper's signed closure statement.
        if ((closed?.proof as { keep?: unknown } | null | undefined)?.keep === true) return reply({ state: 'closed', closedAt: closed!.closedAt, proof: null, by: 'keep' })
        if (closed) return reply({ state: 'closed', ...closed })
        const revoked = supervisor.ledger.revocation(value.room, actor, value.grant)
        if (revoked) return reply({ state: 'removed', event: revoked })
        const reset = supervisor.ledger.reset(value.room)
        const grant = supervisor.ledger.active().find(g => g.roomId === value.room && g.device === actor && g.grantId === value.grant)
        if (!grant) {
          if (reset) return reply({ state: 'reset', event: reset })
          throw new NodeRefusal(403, 'access-required')
        }
        if (supervisor.ledger.forwarder(value.room)?.device === actor) {
          return reply({ state: 'active', event: grant.event, forwarderReserved: true, offer: await supervisor.offer(value.room, actor) })
        }
        // Said even while this node is not forwarding, so that nobody in the
        // room tries its calls another way.
        const reserved = supervisor.ledger.forwarder(value.room) ? { callForwarding: 1 } : {}
        return reply({ state: 'active', event: grant.event, ...reserved, ...bellPolicy, ...(grant.scopes.includes('turn') ? { offer: await supervisor.offer(value.room, actor), ...callsFull() } : {}) })
      }
      case '/node/v1/close': {
        object(value, ['operation', 'room', 'deadline', 'reset', 'closure', 'events'])
        return reply(await supervisor.close(actor, value as unknown as CloseRequest))
      }
      case CALL_ROUTES.identity: {
        // The owner needs both public keys before the room is enrolled. A
        // member needs them before it can check the keeper's first approval.
        object(value, ['room'])
        if (typeof value.room !== 'string' || supervisor.ledger.room(value.room)?.authority !== actor && !forwarding!.admits(value.room, actor)) owner()
        return reply(supervisor.callIdentity(forwarding!.identity(value.room as string), value.room as string))
      }
      case CALL_ROUTES.members:
        object(value, ['room'])
        return reply(forwarding!.members(actor, value))
      case CALL_ROUTES.open:
        object(value, ['room', 'digest', 'sequence', 'expires', 'devices', 'sources'])
        return reply(await forwarding!.open(actor, value))
      case CALL_ROUTES.renew:
        object(value, ['room', 'digest', 'sequence', 'expires'])
        return reply(await forwarding!.renew(actor, value))
      case CALL_ROUTES.withdraw:
        object(value, ['room', 'digest', 'sequence'])
        return reply(forwarding!.withdraw(actor, value))
      case CALL_ROUTES.offer:
        object(value, ['room', 'digest', 'label', 'offer'])
        return reply(await forwarding!.offer(actor, value))
      case CALL_ROUTES.select:
        object(value, ['room', 'digest', 'label', 'sequence', 'ids'])
        return reply(await forwarding!.select(actor, value))
      case '/node/v1/operation': {
        owner(); object(value, ['operation'])
        if (typeof value.operation !== 'string' || !/^[0-9a-f]{32}$/.test(value.operation)) throw new NodeRefusal(400, 'invalid-operation')
        return reply(supervisor.operation(value.operation))
      }
    }
  }
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 16384 }, (request, response) => {
    const peer = request.socket.remoteAddress ?? 'unknown'
    // This server binds only loopback. The TLS proxy must append the actual IP.
    const forwarded = request.headers['x-forwarded-for']
    const source = (typeof forwarded === 'string' ? forwarded.split(',').at(-1)?.trim() : undefined) ?? peer
    const now = supervisor.now()
    for (const [key, entry] of rates) if (entry.start + 60 <= now) rates.delete(key)
    const rate = rates.get(source) ?? { start: now, count: 0, strangers: 0, preflights: 0 }
    // A shared connection can carry eight call and request panels. Repeated
    // browser preflights must not spend the allowance for the actual POSTs.
    // Only OPTIONS can use this bucket, never a ticket or a signed request.
    const pilotPreflight = request.method === 'OPTIONS' && supervisor.ledger.recapPilot
      && request.headers['access-control-request-method'] === 'POST' && origins.has(request.headers.origin ?? '')
      && (request.url === '/node/v1/access' || recapPaths.has(request.url ?? ''))
    const refused = requests >= limits.inFlight || rate.count >= limits.perAddress || rate.strangers >= limits.strangers
      || pilotPreflight && rate.preflights >= limits.strangers
      || rates.size >= limits.addresses && !rates.has(source)
    rate.count++
    if (pilotPreflight) rate.preflights++
    else rate.strangers++
    if (!refused) { rates.set(source, rate); slots.set(request, rate) }
    const fail = (error: unknown): void => {
      const route = (request.url ?? '').split('?')[0]!
      if (proved.has(request) && error instanceof NodeRefusal && error.status !== 404 && (hostPaths.has(route) || route === '/node/v1/enrol' && error.code.startsWith('host-'))) {
        // One line a minute for each path and reason: any key can sign a request, and none may fill the log.
        const line = `host request refused path=${route} reason=${error.code}`, minute = Math.floor(supervisor.now() / 60)
        if (logged.get(line) !== minute) { if (logged.size >= 64) logged.clear(); logged.set(line, minute); options.log?.(line) }
      }
      if (response.headersSent) { response.destroy(); return }
      response.writeHead(error instanceof NodeRefusal ? error.status : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ error: error instanceof NodeRefusal ? error.code : 'node-unavailable' }))
    }
    if (refused) { fail(new NodeRefusal(429, 'request-limit')); request.resume(); return }
    requests++
    void dispatch(request, response).catch(fail).finally(() => { requests-- })
  })
  server.maxConnections = 128; server.maxHeadersCount = 40; server.keepAliveTimeout = 5000
  return server
}
