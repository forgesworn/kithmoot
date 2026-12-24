// Disposable signed room with a real grant desk and paired Spry. The
// harness only maps the signed service origin to its loopback listeners.
import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket, WebSocketServer } from 'ws'
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { nodeBrowserFixture } from '../dist/test/node-browser-fixture.js'
import { claimKithmootNode, enrolNodeRoom, nodeForwarderCredentials, parseKithmootNodePairingLink, postNodeGrant } from '../dist/src/kithmoot-node.js'
import { buildGrant, buildRevocation, parseGroupEvent } from '../dist/src/group-grants.js'
import { deriveRoom } from '../dist/src/room.js'
import { localIdentity } from '../dist/src/identity.js'
import { spryCredentials } from '../dist/src/spry.js'
import { probeNodeUdp } from '../dist/src/node/kithmoot-node/doctor.js'
import { nodeCallIdentity } from '../dist/src/node-calls.js'
import { request } from 'node:https'

const now = () => Math.floor(Date.now() / 1000)

// Keep the fixture page loopback-only. The TLS front and Shelter own the
// authentication result and event delivery. Observe only accepted logins.
async function nodeEvents(fixture, devices, node, members, port = 0) {
  const server = new WebSocketServer({ host: '127.0.0.1', port, maxPayload: 256 * 1024 })
  const admitted = new Map()
  // Only aggregate client writes after authentication. The room service
  // also counts WebSocket pong frames in its per-connection budget.
  const samples = []
  // Aggregate arrival times of synthetic presence updates on the
  // authenticated loopback socket. Never retain the messages or IDs.
  let presenceStart, overflow = false
  const writes = [], accepted = []
  function record(times) {
    if (presenceStart === undefined) return
    if (times.length < 2048) times.push(Math.round(performance.now() - presenceStart))
    else overflow = true
  }
  let logins = 0, interrupted = 0, refused = 0, removedRejoinsDenied = 0
  // Delay one encrypted approval after Shelter has acknowledged it.
  // Observe only the addressed outer event on this test device's socket.
  let delayed
  // Retain counts only. Never print a relay's arbitrary response text.
  const refusals = new Map()
  const known = new Set(['access removed', 'access expired', 'room closed', 'invalid request',
    'node reconnecting', 'room relay is full', 'room store unavailable', 'room metadata unavailable', 'room files unavailable'])
  function frame(bytes) {
    try {
      const value = JSON.parse(bytes.toString())
      if (Array.isArray(value)) return value
    } catch { /* Terminate a malformed fixture connection. */ }
  }
  server.on('connection', socket => {
    const upstream = new WebSocket('wss://127.0.0.1:' + fixture.frontPort + '/events', {
      ca: fixture.native.certificate, servername: 'node.example', headers: { Host: 'node.example' },
      maxPayload: 256 * 1024, handshakeTimeout: 6000,
    })
    let proof, sample, started, index
    const pending = new Map()
    function count(field) {
      if (!sample) return
      if (performance.now() - started >= 60000) {
        started = performance.now()
        sample.frames = 0
      }
      sample[field]++
      sample.peak = Math.max(sample.peak, ++sample.frames)
    }
    upstream.on('ping', () => count('pongs'))
    upstream.on('close', () => { if (sample) sample.closed = true })
    socket.on('error', () => upstream.terminate())
    socket.on('close', () => upstream.terminate())
    upstream.on('error', () => socket.terminate())
    upstream.on('close', () => socket.terminate())
    socket.on('message', (bytes, binary) => {
      if (binary || upstream.readyState !== WebSocket.OPEN) return socket.terminate()
      const message = frame(bytes)
      if (!message) return socket.terminate()
      const [method, event] = message
      if (method === 'AUTH') {
        if (proof || !devices.includes(event?.pubkey) || !verifyEvent(event) || event.kind !== 22242 ||
          !event.tags.some(([tag, value]) => tag === 'room' && value === node.room)) return socket.terminate()
        index = devices.indexOf(event.pubkey)
        const member = members.get(index)
        // Classify a reconnect using the verified AUTH and grant state
        // at request time. A refused login has no accepted sample.
        const revoked = !sample && admitted.has(event.pubkey) && member?.device === event.pubkey && member.removed === true
        proof = { id: event.id, device: event.pubkey, revoked }
      }
      if (sample && method === 'EVENT') {
        if (pending.size >= 120) pending.delete(pending.keys().next().value)
        if (event.kind === 20461) record(writes)
        pending.set(event.id, event.kind === 21059 ? 'signal' : event.kind === 20461 ? 'presence' : 'room')
      }
      if (sample && method === 'EVENT' && event?.kind === 21059) {
        sample.wraps++
        sample.wrapBytes += bytes.length
      }
      count(method === 'EVENT' ? 'events' : method === 'REQ' ? 'requests' : 'other')
      upstream.send(bytes, { binary: false })
    })
    upstream.on('message', (bytes, binary) => {
      if (binary || socket.readyState !== WebSocket.OPEN) return upstream.terminate()
      const message = frame(bytes)
      if (!message) return upstream.terminate()
      const [method, id, ok] = message
      if (method === 'NOTICE' && id === 'live stream interrupted; reconnect') interrupted++
      if (method === 'OK') {
        if (ok === false) {
          const role = members.get(index)?.removed ? 'removed' : index === 0 ? 'keeper' : 'member'
          const kind = pending.get(id) ?? (proof?.id === id ? 'login' : 'other')
          const reason = known.has(message[3]) ? message[3] : 'other'
          // Only the exact refusal of an already withdrawn device's
          // signed login is expected. Count every other failure.
          if (proof?.revoked && proof.id === id && !proof.denied && kind === 'login' &&
              role === 'removed' && reason === 'access removed') {
            proof.denied = true
            removedRejoinsDenied++
          } else refused++
          const category = [role, kind, reason].join(' / ')
          refusals.set(category, (refusals.get(category) ?? 0) + 1)
        }
        if (ok === true && pending.get(id) === 'presence') record(accepted)
        pending.delete(id)
      }
      if (proof && method === 'OK' && id === proof.id && ok === true) {
        assert(!proof.revoked && !members.get(index)?.removed, 'Removed device authenticated')
        started = performance.now()
        sample = { keeper: index === 0, secondary: admitted.has(proof.device),
          events: 0, requests: 0, other: 0, pongs: 0, frames: 0, peak: 0, closed: false, wraps: 0, wrapBytes: 0 }
        samples.push(sample)
        admitted.set(proof.device, (admitted.get(proof.device) ?? 0) + 1)
        logins++
        proof = undefined
      }
      if (sample && delayed?.index === index && !delayed.resume && method === 'EVENT' &&
          ok?.kind === 21059 && ok.tags.some(t => t[0] === 'p' && t[1] === devices[index])) {
        delayed.resume = () => {
          assert.equal(socket.readyState, WebSocket.OPEN)
          socket.send(bytes, { binary: false })
        }
        return
      }
      socket.send(bytes, { binary: false })
    })
  })
  await once(server, 'listening')
  return { url: 'ws://127.0.0.1:' + server.address().port, count: () => admitted.size,
    holdNextWrap(index) {
      assert(!delayed && index > 0 && admitted.has(devices[index]))
      const hold = delayed = { index }
      return () => {
        assert(delayed === hold && hold.resume, 'Missing deferred approval')
        delayed = undefined
        hold.resume()
      }
    },
    observePresence(start) {
      assert.equal(presenceStart, undefined)
      presenceStart = start
      return () => ({ ms: Math.round(performance.now() - start), writes, accepted, overflow })
    },
    roomTraffic: () => ({
      keeper: { ...samples.find(row => row.keeper) },
      interrupted, refused, removedRejoinsDenied, refusals: Object.fromEntries(refusals),
      writers: samples.filter(row => row.keeper && row.secondary).map(row => ({ ...row })),
      otherMax: Math.max(0, ...samples.filter(row => !row.keeper).map(row => row.peak)),
      otherClosed: samples.filter(row => !row.keeper && !row.secondary && row.closed).length,
    }),
    logins: device => device ? admitted.get(device) ?? 0 : logins, async close() {
    delayed = undefined
    for (const socket of server.clients) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  } }
}

function throughFront(fixture, path, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const call = request({ host: '127.0.0.1', port: fixture.frontPort, servername: 'node.example', ca: fixture.native.certificate,
      path, method, signal, headers: { ...headers, Host: 'node.example', 'Content-Length': Buffer.byteLength(body) } }, reply => {
      const chunks = []
      reply.on('data', chunk => chunks.push(chunk)).once('error', reject)
        .once('end', () => resolve(new Response(Buffer.concat(chunks), { status: reply.statusCode, headers: { 'content-type': reply.headers['content-type'] ?? '' } })))
    })
    call.once('error', reject).end(body)
  })
}

export async function pairedRoom({ room, authoritySk, children, pages, events, operatorRoom = false, forwarderGrant = false,
    signalPort = 0, forwards = [], nodeForwarder = false }) {
  assert(!nodeForwarder || forwarderGrant)
  if (forwards.length || signalPort) {
    assert(forwarderGrant && events && !operatorRoom && forwards.length > 0 && forwards.length <= pages.length / 2)
    const ports = [signalPort, ...forwards]
    assert(ports.length === new Set(ports).size && ports.every(p => Number.isInteger(p) && p >= 1024 && p <= 65535))
  }
  const turnPorts = { udpTcp: 34893, tls: 53597 }
  // Allow both generations to hold an allocation at each end during
  // removal. This is the local test range, independent of deployed nodes.
  assert(pages.length <= 32)
  const relayPortCount = Math.max(64, 4 * pages.length)
  const aggregateBytesPerSecond = Number(process.env.RTP_RELAY_BYTES_PER_SECOND ?? 12000000)
  assert(aggregateBytesPerSecond === 12000000 || (pages.length >= 24 &&
    [24000000, 36000000].includes(aggregateBytesPerSecond)), 'Unexpected local relay budget')
  const fixture = await nodeBrowserFixture('https://app.example', { turnPorts, pairedFront: events, relayPortFirst: 49920,
    relayPortCount, aggregateBytesPerSecond, callForwarding: nodeForwarder })
  children.push(fixture.close)
  assert(await probeNodeUdp('127.0.0.1', turnPorts.udpTcp, 2000, 'declined'), 'Expected paired Spry without standalone STUN')
  const fetcher = (url, init) => {
    const { origin, pathname } = new URL(url)
    assert.equal(origin, fixture.native.origin)
    // Calls go through the node's own TLS front, as they would outside.
    if (pathname.startsWith('/node/v1/call/')) return throughFront(fixture, pathname, init)
    return fetch((pathname === '/v1/credentials' ? fixture.calls : fixture.desk) + pathname, init)
  }
  const owner = localIdentity(authoritySk)
  const pair = await claimKithmootNode(parseKithmootNodePairingLink(fixture.pairing()), owner, { fetcher })
  const start = now(), expiration = start + 900
  const node = readNodeRoom(signNodeRoom({ authoritySk, room, serviceKey: pair.serviceKey, origin: pair.origin,
    turnPorts: pair.turnPorts, now: start, endsAt: expiration }), start)
  assert(node)
  assert(!forwarderGrant || (events && !operatorRoom))
  // A fresh transport key per room. Reserve it in the owner's signed
  // enrolment before the authority issues a TURN-only device grant.
  const infra = generateSecretKey()
  // The node holds both of its own keys. Nothing here can log in as it.
  const identity = nodeForwarder ? await nodeCallIdentity(node, owner, { fetcher }) : undefined
  const infraDevice = identity?.relayDevice ?? getPublicKey(infra)
  children.push(async () => infra.fill(0))
  await enrolNodeRoom(pair, node, owner, { fetcher, ...(forwarderGrant && { forwarderDevice: infraDevice }) })
  if (forwarderGrant) {
    assert.equal(fixture.supervisor.status().rooms, 1)
    await assert.rejects(fixture.supervisor.offer(room, infraDevice), /access-required/)
  }
  const relay = node.turnUrls.find(u => u.startsWith('turn:') && u.endsWith('transport=udp'))
  const urls = relay.replace('node.example', '127.0.0.1')
  const proof = { nodeEvents: events, relayPortCount, aggregateBytesPerSecond, privateBinding: true, turnOnlyOperator: false, memberLogins: 0, operatorLogins: 0, removals: 0, readmissions: 0 }
  // Only signed, aggregate counters from this disposable relay. A drop
  // can have several causes, so keep the byte and packet totals too.
  const origin = performance.now()
  async function sampleRelay(stage) {
    const { allocations, metrics } = await fixture.relayMetrics()
    const { udpForwardedBytes, streamForwardedBytes, forwardedPackets, droppedPackets } = metrics
    const counters = { allocations, udpForwardedBytes, streamForwardedBytes, forwardedPackets, droppedPackets }
    assert(Object.values(counters).every(value => Number.isSafeInteger(value) && value >= 0))
    const sample = { stage, ms: Math.round(performance.now() - origin), ...counters }
    ;(proof.relaySamples ??= []).push(sample)
    return proof.relaySamples
  }
  const members = new Map()
  async function register(device, scopes, record = node) {
    const grant = buildGrant({ authoritySk, roomId: record.room, device, server: new URL(record.origin).hostname,
      scopes, grantId: randomBytes(16).toString('hex'), createdAt: now(), expiration })
    await postNodeGrant(record, grant, owner, { fetcher })
    const offer = await fixture.supervisor.offer(record.room, device)
    return { grant, offer }
  }

  // A separate infrastructure key holds only TURN access. Never give a
  // room grant, invitation, message key or device key to the forwarder.
  if (forwarderGrant) proof.forwarderGrant = true
  // Explicit capacity experiment only. One separately enrolled,
  // expiring room on this same private node holds only the operator.
  // Never create it in response to a refused login.
  let transport = node
  if (operatorRoom) {
    assert(events && pages.length === 32)
    const separate = deriveRoom(randomBytes(32)).roomId
    transport = readNodeRoom(signNodeRoom({ authoritySk, room: separate, serviceKey: pair.serviceKey,
      origin: pair.origin, turnPorts: pair.turnPorts, now: start, endsAt: expiration }), start)
    assert(transport && transport.room !== room && transport.endsAt === node.endsAt)
    assert.deepEqual(transport.turnUrls, node.turnUrls)
    await enrolNodeRoom(pair, transport, owner, { fetcher })
    proof.operatorRoom = true
  }
  const infrastructure = await register(infraDevice, ['turn'], transport)
  const scope = fixture.ledger.devices().find(d => d.device === infraDevice)
  assert(scope?.turn && !scope.read && !scope.write)
  proof.turnOnlyOperator = true
  async function operatorLogin() {
    const login = forwarderGrant
      ? await nodeForwarderCredentials(node, infrastructure.grant, localIdentity(infra), { fetcher })
      : await spryCredentials(infrastructure.offer, Buffer.from(infra).toString('hex'), fetcher)
    assert(login.urls.includes(relay) && login.urls.every(u => node.turnUrls.includes(u)))
    assert(login.accessExpiresAt === expiration && login.expiresAt <= now() + 300)
    proof.operatorLogins++
    return { urls, username: login.username, credential: login.credential }
  }

  async function retireOperator() {
    assert((operatorRoom || forwarderGrant) && !proof.operatorWithdrawn)
    const parsed = parseGroupEvent(infrastructure.grant)
    assert(parsed.ok && parsed.parsed.type === 'grant')
    await postNodeGrant(transport, buildRevocation(parsed.parsed, authoritySk,
      Math.max(now(), infrastructure.grant.created_at + 1)), owner, { fetcher })
    await assert.rejects(fixture.supervisor.offer(transport.room, infraDevice), /access-required/)
    await assert.rejects(spryCredentials(infrastructure.offer, Buffer.from(infra).toString('hex'), fetcher), { status: 403 })
    if (forwarderGrant) await assert.rejects(operatorLogin(), { reason: 'invalid' })
    proof.operatorWithdrawn = true
  }
  async function admit(index, device, page = pages[index]) {
    const { grant, offer } = await register(device, ['turn', 'relay-read', 'relay-write'])
    if (operatorRoom || forwarderGrant) {
      assert(offer.token !== infrastructure.offer.token)
      if (operatorRoom) await assert.rejects(fixture.supervisor.offer(transport.room, device), /access-required/)
      if (index === 0) {
        if (operatorRoom) await assert.rejects(fixture.supervisor.offer(room, infraDevice), /access-required/)
        if (!identity) await assert.rejects(spryCredentials(offer, Buffer.from(infra).toString('hex'), fetcher), { status: 403 })
        proof.operatorExcluded = true
      }
    }
    const prior = members.get(index)
    if (prior) {
      assert(prior.removed && prior.device === device && prior.offer.token === offer.token)
      proof.readmissions++
    } else if (page) {
      await page.exposeFunction('trialLateLogin', async ({ body, authorization }) => {
        const current = members.get(index)
        assert(current?.removed && body === JSON.stringify({ grant: current.offer.token }) && !proof.lateLoginStatus)
        const response = await fetcher(node.origin + '/v1/credentials', { method: 'POST', body,
          headers: { Authorization: authorization, 'Content-Type': 'application/json' } })
        proof.lateLoginStatus = response.status
        await response.body?.cancel()
        return response.status
      })
      await page.exposeFunction('trialCredentials', async ({ body, authorization }) => {
        const current = members.get(index)
        assert(current && !current.removed && body === JSON.stringify({ grant: current.offer.token }))
        const response = await fetcher(node.origin + '/v1/credentials', { method: 'POST', body,
          headers: { Authorization: authorization, 'Content-Type': 'application/json' } })
        if (!response.ok) console.error('Member login status ' + response.status)
        assert.equal(response.status, 200, 'Device login was refused')
        const login = await response.json()
        assert(login.accessExpiresAt === expiration && login.expiresAt <= now() + 300)
        proof.memberLogins++
        return login
      })
    }
    members.set(index, { grant, offer, device })
    return { grant, token: offer.token }
  }
  // The native guest receives the grant ID and pins our fixture CA.
  // It must sign its own requests for access and for a relay login.
  async function native(index, device) {
    assert(events && !pages[index] && !members.has(index))
    const { grant } = await admit(index, device)
    const parsed = parseGroupEvent(grant)
    assert(parsed.ok && parsed.parsed.type === 'grant')
    return { grantId: parsed.parsed.grantId, certificate: fixture.native.certificate, tlsPort: fixture.frontPort }
  }
  async function withdraw(index) {
    const member = members.get(index)
    const parsed = parseGroupEvent(member.grant)
    assert(parsed.ok && parsed.parsed.type === 'grant')
    await postNodeGrant(node, buildRevocation(parsed.parsed, authoritySk, Math.max(now(), member.grant.created_at + 1)), owner, { fetcher })
    member.removed = true
    await assert.rejects(fixture.supervisor.offer(room, member.device), /access-required/)
    proof.removals++
  }
  function memberRoute(index) {
    const member = members.get(index)
    assert(member && !member.removed)
    // The last browsers use separate loopback tunnels to this same
    // node's TURN/TCP listener. The operator always stays on local UDP.
    const port = forwards[index - (pages.length - forwards.length)]
    const address = port ? 'turn:127.0.0.1:' + port + '?transport=tcp' : urls
    return { urls: address, grant: member.grant }
  }
  async function logins(index) {
    return [memberRoute(index), await operatorLogin()]
  }
  // Isolated capacity probe, with no browser or operator process.
  async function probeLogin(index, key, other = false) {
    const member = members.get(index)
    assert(!pages[index] && member.device === getPublicKey(key))
    const offer = other ? infrastructure.offer : member.offer
    await spryCredentials(offer, Buffer.from(key).toString('hex'), fetcher)
  }
  return { node, operator: identity?.operator, fetcher, admit, native, logins, memberRoute, operatorLogin, retireOperator, probeLogin, withdraw, proof, sampleRelay, signalling: devices => nodeEvents(fixture, devices, node, members, signalPort) }
}
