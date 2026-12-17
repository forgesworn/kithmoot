import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { b64, fromB64, importPollKey, keyBytes, pollEventTag, pollOptions, suite, tokenSerial } from './protocol.mjs'

import { programmeStarts } from './starts.mjs'
import { acceptsGzip, programmeRoute } from './programme.mjs'
import { createBlindSigner } from './issuer.mjs'

const compress = promisify(gzip)
const digest = value => createHash('sha256').update(value).digest('hex')
const randomPass = () => b64(randomBytes(32))
const cursorLimit = 256
const slowClientBytes = 65_536
const maxReaders = 2_500
const bodyLimit = 4_096

export async function prepareMeeting({ question, labels, opens, closes, voters, writers = [] }) {
  if (typeof question !== 'string' || !question.trim() || question.length > 280
      || !Number.isSafeInteger(opens) || !Number.isSafeInteger(closes) || closes <= opens
      || !Number.isInteger(voters) || voters < 1 || voters > maxReaders
      || !Array.isArray(writers) || writers.length > 100
      || writers.some(name => typeof name !== 'string' || !name.trim() || name.length > 48)) {
    throw new Error('Invalid meeting configuration')
  }
  const answers = pollOptions(labels)
  const { publicKey, privateKey } = await suite.generateKey({
    modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]),
  })
  const poll = {
    id: randomBytes(32).toString('hex'), question: question.trim(), answers, opens, closes,
    key: await crypto.subtle.exportKey('jwk', publicKey),
  }
  const hostKey = generateSecretKey()
  return {
    poll, hostKey, host: getPublicKey(hostKey), issuerKey: privateKey,
    inviteCodes: Array.from({ length: voters }, randomPass),
    writerPasses: writers.map(name => ({ name: name.trim(), pass: randomPass() })),
    moderatorPass: randomPass(),
  }
}

class Refusal extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export async function openMeeting(config, { state, assets, programme, clock = Date.now, port = 0 } = {}) {
  assert(Number.isInteger(port) && (port === 0 || port >= 1024 && port <= 65535), 'Invalid meeting port')
  const lifetime = new AbortController()
  const media = programme && programmeRoute(programme, lifetime.signal)
  const starts = programme?.startsPerSecond === undefined ? undefined : programmeStarts(programme.startsPerSecond)
  const { poll, hostKey, issuerKey } = config
  const publicKey = await importPollKey(poll)
  const blindSign = createBlindSigner(issuerKey)
  const signed = (type, payload, at) => finalizeEvent({
    kind: 1, tags: pollEventTag(type), content: JSON.stringify(payload), created_at: Math.floor(at / 1000),
  }, hostKey)
  const manifest = signed('open', poll, poll.opens)
  const pollState = join(state, poll.id)
  await mkdir(pollState, { recursive: true, mode: 0o700 })
  const issueFile = join(pollState, 'issuer.sqlite')
  const ballotFile = join(pollState, 'ballots.sqlite')
  const issuer = new DatabaseSync(issueFile)
  issuer.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  issuer.exec('CREATE TABLE IF NOT EXISTS passes (id TEXT PRIMARY KEY, request TEXT, signature TEXT) STRICT')
  const addPass = issuer.prepare('INSERT OR IGNORE INTO passes (id) VALUES (?)')
  issuer.exec('BEGIN')
  for (const pass of config.inviteCodes) addPass.run(digest(pass))
  issuer.exec('COMMIT')
  const lookupPass = issuer.prepare('SELECT request, signature FROM passes WHERE id = ?')
  const savePass = issuer.prepare('UPDATE passes SET request = ?, signature = ? WHERE id = ? AND signature IS NULL')
  const writers = new Map(config.writerPasses.map(({ pass, name }, index) => [
    digest(pass), { id: String(index + 1), name, silenced: false, lastPost: -Infinity },
  ]))
  const moderator = digest(config.moderatorPass)
  const ballots = new DatabaseSync(ballotFile)
  ballots.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  ballots.exec('CREATE TABLE IF NOT EXISTS accepted (serial TEXT PRIMARY KEY, choice TEXT NOT NULL, receipt TEXT NOT NULL) STRICT')
  ballots.exec('CREATE TABLE IF NOT EXISTS summary (id INTEGER PRIMARY KEY CHECK(id = 1), event TEXT NOT NULL) STRICT')
  const readSummary = ballots.prepare('SELECT event FROM summary WHERE id = 1')
  const storeSummary = ballots.prepare('INSERT INTO summary (id, event) VALUES (1, ?)')
  const lookupBallot = ballots.prepare('SELECT choice, receipt FROM accepted WHERE serial = ?')
  const saveBallot = ballots.prepare('INSERT INTO accepted (serial, choice, receipt) VALUES (?, ?, ?)')
  const groupBallots = ballots.prepare('SELECT choice, COUNT(*) AS votes FROM accepted GROUP BY choice')
  const readers = new Set()
  const history = []
  const visible = new Map()
  let cursor = 0
  const previousSummary = readSummary.get()
  let tally = previousSummary && JSON.parse(previousSummary.event)
  let peakReaders = 0
  let shuttingDown = false

  const checkOpen = () => {
    const now = clock()
    if (tally || now < poll.opens || now >= poll.closes) throw new Refusal(409, 'This poll is closed')
    return now
  }

  function issue(payload) {
    checkOpen()
    fields(payload, ['pass', 'blinded'])
    fromB64(payload.pass, 32)
    const bytes = fromB64(payload.blinded, keyBytes)
    const id = digest(payload.pass), request = digest(bytes)
    const previous = lookupPass.get(id)
    if (!previous) throw new Refusal(403, 'Voting pass was refused')
    if (previous.signature) {
      if (previous.request !== request) throw new Refusal(409, 'Voting pass already used')
      return { signature: previous.signature }
    }
    // Persist before replying. A lost response can be recovered with the
    // same blind request and the same pass.
    let signature
    try { signature = b64(blindSign(bytes)) }
    catch { throw new Refusal(400, 'Invalid blinded credential') }
    checkOpen()
    savePass.run(request, signature, id)
    const stored = lookupPass.get(id)
    if (stored.request !== request) throw new Refusal(409, 'Voting pass already used')
    return { signature: stored.signature }
  }

  async function vote(payload) {
    fields(payload, ['token', 'signature', 'choice'])
    if (!poll.answers.some(answer => answer.id === payload.choice)) throw new Refusal(400, 'Choose a listed answer')
    const { prepared, serial } = tokenSerial(poll.id, payload.token)
    const signature = fromB64(payload.signature, keyBytes)
    if (!await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 48 }, publicKey, signature, prepared)) {
      throw new Refusal(403, 'Ballot credential did not verify')
    }
    // The lookup and insert run in the same synchronous SQLite transaction.
    ballots.exec('BEGIN IMMEDIATE')
    try {
      const existing = lookupBallot.get(serial)
      if (existing) {
        if (existing.choice !== payload.choice) throw new Refusal(409, 'This credential has already voted')
        ballots.exec('COMMIT')
        return { receipt: existing.receipt }
      }
      checkOpen()
      const receipt = randomPass()
      saveBallot.run(serial, payload.choice, receipt)
      ballots.exec('COMMIT')
      return { receipt }
    } catch (error) {
      ballots.exec('ROLLBACK')
      throw error
    }
  }

  function readTally() {
    if (!tally) {
      if (clock() < poll.closes) throw new Refusal(409, 'The poll is still open')
      const rows = new Map(groupBallots.all().map(row => [row.choice, row.votes]))
      const counts = poll.answers.map(({ id }) => ({ id, votes: rows.get(id) ?? 0 }))
      const event = signed('tally', { poll: poll.id, counts, turnout: counts.reduce((sum, row) => sum + row.votes, 0) }, poll.closes)
      storeSummary.run(JSON.stringify(event))
      tally = event
    }
    return tally
  }

  function write(reader, frame) {
    if (reader.writableLength + Buffer.byteLength(frame) > slowClientBytes) {
      readers.delete(reader)
      reader.destroy()
      return
    }
    reader.write(frame)
  }

  // This terminal event belongs to the programme, not the chat cursor.
  const ended = 'event: programme-ended\ndata: {}\n\n'
  function endProgramme() {
    if (!media || lifetime.signal.aborted) return
    lifetime.abort()
    for (const reader of readers) write(reader, ended)
  }

  function stream(request, response) {
    if (readers.size >= maxReaders) throw new Refusal(503, 'The chat stream is at capacity')
    const last = Number(request.headers['last-event-id'] ?? 0)
    if (!Number.isSafeInteger(last) || last < 0) throw new Refusal(400, 'Invalid chat cursor')
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no' })
    response.flushHeaders()
    response.write('retry: 2000\n\n')
    if (media) write(response, lifetime.signal.aborted ? ended : 'event: programme-available\ndata: {}\n\n')
    const missed = history.filter(row => row.id > last && row.frame)
    if (last === 0 || last > cursor || last < cursor - history.length
        || missed.reduce((sum, row) => sum + Buffer.byteLength(row.frame), 0) > slowClientBytes / 2) {
      // A fresh snapshot contains only messages that are still visible.
      write(response, frame(cursor, 'snapshot', [...visible.values()]))
    } else {
      for (const row of missed) write(response, row.frame)
    }
    if (response.destroyed) return
    readers.add(response)
    peakReaders = Math.max(peakReaders, readers.size)
    response.once('close', () => readers.delete(response))
  }

  function frame(id, type, data) {
    return 'id: ' + id + '\nevent: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n'
  }

  function broadcast(type, value) {
    const id = ++cursor
    const encoded = frame(id, type, value)
    history.push({ id, type, frame: encoded })
    if (history.length > cursorLimit) history.shift()
    for (const reader of readers) write(reader, encoded)
  }

  function post(payload) {
    fields(payload, ['pass', 'text'])
    fromB64(payload.pass, 32)
    const writer = writers.get(digest(payload.pass))
    if (!writer || writer.silenced) throw new Refusal(403, 'This chat pass cannot post')
    if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.trim().length > 320) throw new Refusal(400, 'Enter a message up to 320 characters')
    const at = clock()
    if (at - writer.lastPost < 500) throw new Refusal(429, 'Wait before sending another message')
    writer.lastPost = at
    const message = { id: cursor + 1, writer: writer.id, name: writer.name, text: payload.text.trim() }
    visible.set(message.id, message)
    if (visible.size > 24) visible.delete(visible.keys().next().value)
    broadcast('chat', message)
    return { id: message.id }
  }

  function moderate(payload) {
    fields(payload, ['pass', 'action', 'id'])
    if (typeof payload.pass !== 'string' || digest(payload.pass) !== moderator) throw new Refusal(403, 'Moderator access required')
    if (payload.action === 'hide' && Number.isSafeInteger(payload.id)) {
      visible.delete(payload.id)
      const withdrawn = history.find(entry => entry.id === payload.id && entry.type === 'chat')
      if (withdrawn) withdrawn.frame = ''
      broadcast('hide', { id: payload.id })
    } else if (payload.action === 'mute') {
      const writer = [...writers.values()].find(entry => entry.id === payload.id)
      if (!writer) throw new Refusal(404, 'Chat writer unavailable')
      writer.silenced = true
    } else throw new Refusal(400, 'Unknown moderation action')
    return { ok: true }
  }

  const pages = new Map()
  if (assets) {
    for (const [path, file, mime] of [['/', 'index.html', 'text/html'], ['/audience.js', 'dist/audience.js', 'text/javascript'], ['/style.css', 'style.css', 'text/css']]) {
      pages.set(path, { body: await readFile(join(assets, file)), mime })
    }
    if (media) {
      const index = pages.get('/')
      const template = await readFile(join(assets, 'programme.html'), 'utf8')
      const flags = (programme.audioEvent ? ' data-audio' : '')
        + (programme.whipIngest ? ' data-whip' : '')
        + (programme.whipIngest && programme.fullKbps === 1000 ? ' data-full-kbps="1000"' : '')
        + (programme.lowEvent ? ' data-low' : '') + (starts ? ' data-paced' : '')
      const panel = template.replace('<section ', '<section' + flags + ' ')
      index.body = Buffer.from(index.body.toString().replace('<!-- programme -->', panel))
      pages.set('/watch.js', { body: await readFile(join(assets, 'watch.mjs')), mime: 'text/javascript' })
      pages.set('/hls.js', { body: await readFile(join(assets, 'node_modules/hls.js/dist/hls.min.mjs')), mime: 'text/javascript' })
      pages.set('/hls-licence.txt', { body: await readFile(join(assets, 'node_modules/hls.js/LICENSE')), mime: 'text/plain' })
    }
    // Compress only fixed scripts, once before the meeting opens. Keep
    // votes, meeting state, chat and personalised replies out of this path.
    await Promise.all([...pages.values()].map(async asset => {
      if (asset.mime === 'text/javascript') asset.gzip = await compress(asset.body)
    }))
  }
  let origin
  const server = createServer(async (request, response) => {
    response.setHeader('referrer-policy', 'no-referrer')
    response.setHeader('x-content-type-options', 'nosniff')
    response.setHeader('permissions-policy', 'camera=(), microphone=(), display-capture=()')
    const policy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
    response.setHeader('content-security-policy', policy + (media ? "; media-src 'self' blob:" : ''))
    try {
      if (shuttingDown || request.headers.host !== new URL(origin).host
          || request.headers.origin && request.headers.origin !== origin) throw new Refusal(403, 'Request origin was refused')
      const path = request.url
      if (request.method === 'GET') {
        if (media && path.startsWith('/programme/')) return await media(path, response)
        const asset = pages.get(path)
        if (asset) {
          let body = asset.body
          if (asset.gzip) {
            response.setHeader('vary', 'Accept-Encoding')
            if (acceptsGzip(request)) {
              response.setHeader('content-encoding', 'gzip')
              body = asset.gzip
            }
          }
          return response.writeHead(200, { 'content-type': asset.mime + '; charset=utf-8', 'content-length': body.length }).end(body)
        }
        if (path === '/events') return stream(request, response)
        if (path === '/poll') {
          const now = clock()
          return json(response, 200, { manifest, now, closed: !!tally || now >= poll.closes })
        }
        if (path === '/tally') return json(response, 200, readTally())
      }
      if (starts && request.method === 'POST' && path === '/watch-start') {
        if (request.headers.origin !== origin || request.headers['transfer-encoding']
            || Number(request.headers['content-length'] ?? 0) !== 0) throw new Refusal(400, 'Invalid start request')
        if (lifetime.signal.aborted) throw new Refusal(410, 'Programme ended')
        const waitMs = starts.reserve()
        if (waitMs === undefined) {
          response.setHeader('retry-after', '2')
          throw new Refusal(429, 'Too many viewers joining at once')
        }
        return json(response, 200, { waitMs })
      }
      if (request.method === 'POST' && ['/issue', '/vote', '/chat', '/moderate'].includes(path)) {
        if (request.headers.cookie !== undefined || request.headers.authorization !== undefined) throw new Refusal(400, 'Send only the requested pass')
        const payload = await readJson(request)
        const result = path === '/issue' ? issue(payload)
          : path === '/vote' ? await vote(payload) : path === '/chat' ? post(payload) : moderate(payload)
        return json(response, 200, result)
      }
      throw new Refusal(404, 'Page unavailable')
    } catch (error) {
      if (response.headersSent) return response.destroy()
      if (error instanceof Refusal) {
        if (error.status === 413) {
          response.setHeader('connection', 'close')
          response.once('finish', () => request.destroy())
        }
        return json(response, error.status, { error: error.message })
      }
      if (error instanceof SyntaxError || /credential|poll key/i.test(error.message)) return json(response, 400, { error: 'Invalid request' })
      return json(response, 503, { error: 'Meeting request could not be completed' })
    }
  })
  server.keepAliveTimeout = 15_000
  try { await once(server.listen(port, '127.0.0.1'), 'listening') }
  catch (error) {
    lifetime.abort()
    issuer.close()
    ballots.close()
    throw error
  }
  origin = 'http://127.0.0.1:' + server.address().port
  const heartbeat = setInterval(() => { for (const reader of readers) write(reader, ': keepalive\n\n') }, 15_000)
  heartbeat.unref()
  return {
    origin,
    endProgramme,
    readers: () => readers.size,
    peakReaders: () => peakReaders,
    startStats: starts?.stats,
    programmeTraffic: media?.traffic,
    async close() {
      shuttingDown = true
      endProgramme()
      clearInterval(heartbeat)
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
      issuer.close()
      ballots.close()
    },
  }
}

function fields(payload, required) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).length !== required.length || !required.every(name => Object.hasOwn(payload, name))) {
    throw new Refusal(400, 'Invalid request fields')
  }
}

async function readJson(request) {
  if (request.headers['content-type'] !== 'application/json') throw new Refusal(415, 'Use JSON')
  if (Number(request.headers['content-length']) > bodyLimit) throw new Refusal(413, 'Request too large')
  let bytes = 0
  const chunks = []
  // Keep the socket open long enough to send the 413 response.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > bodyLimit) throw new Refusal(413, 'Request too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}
