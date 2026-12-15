import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openMeeting, prepareMeeting } from './meeting.mjs'
import { configuredStartRate, programmeStarts } from './starts.mjs'
import { prepareCredential, readPoll, readTally } from './protocol.mjs'

export function request(origin, path, payload, headers) {
  if (payload === undefined) return fetch(origin + path, { headers })
  return fetch(origin + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  })
}

test('one credential can cast one listed answer, with durable recovery and a signed tally', async () => {
  const state = await mkdtemp(join(tmpdir(), 'audience-vote-'))
  let now = Date.now()
  const config = await prepareMeeting({ question: 'Which proposal?', labels: ['Alpha', 'Beta', 'Gamma'],
    opens: now - 1000, closes: now + 10_000, voters: 2 })
  let meeting = await openMeeting(config, { state, clock: () => now })
  try {
    const { manifest } = await (await request(meeting.origin, '/poll')).json()
    const poll = readPoll(manifest, config.host)
    assert.throws(() => readPoll(manifest, 'a'.repeat(64)), /signature/)
    assert.deepEqual(poll.answers.map(({ id }) => id), ['A', 'B', 'C'])
    assert.equal((await request(meeting.origin, '/tally')).status, 409)

    const first = await prepareCredential(poll)
    const wrong = await prepareCredential(poll)
    const issue = { pass: config.inviteCodes[0], blinded: first.blinded }
    const same = await Promise.all(Array.from({ length: 3 }, () => request(meeting.origin, '/issue', issue)))
    assert.ok(same.every(reply => reply.status === 200))
    const replies = await Promise.all(same.map(reply => reply.json()))
    assert.deepEqual(replies[0], replies[2])
    assert.equal((await request(meeting.origin, '/issue', { ...issue, blinded: wrong.blinded })).status, 409)
    assert.equal((await request(meeting.origin, '/issue', { ...issue, pass: 'A'.repeat(43) })).status, 403)
    const recovered = await prepareCredential(poll, JSON.parse(JSON.stringify(first.state)))
    assert.equal(recovered.blinded, first.blinded)
    const credential = await recovered.finish(replies[0].signature)
    assert.equal((await request(meeting.origin, '/vote', { ...credential, choice: 'D' })).status, 400)
    assert.equal((await request(meeting.origin, '/vote', { ...credential, signature: 'A'.repeat(342), choice: 'B' })).status, 403)
    assert.equal((await request(meeting.origin, '/vote', { ...credential, choice: 'B', viewer: 'alice' })).status, 400)
    assert.equal((await request(meeting.origin, '/vote', { ...credential, choice: 'B' }, { cookie: 'viewer=alice' })).status, 400)
    const ballot = { ...credential, choice: 'B' }
    const accepted = await Promise.all(Array.from({ length: 4 }, () => request(meeting.origin, '/vote', ballot)))
    assert.ok(accepted.every(reply => reply.status === 200))
    const receipts = await Promise.all(accepted.map(reply => reply.json()))
    assert.deepEqual(receipts[0], receipts[3])
    assert.equal((await request(meeting.origin, '/vote', { ...ballot, choice: 'A' })).status, 409)
    const second = await prepareCredential(poll)
    const secondIssue = await (await request(meeting.origin, '/issue', { pass: config.inviteCodes[1], blinded: second.blinded })).json()
    const late = { ...await second.finish(secondIssue.signature), choice: 'A' }

    await meeting.close()
    meeting = await openMeeting(config, { state, clock: () => now })
    assert.deepEqual(await (await request(meeting.origin, '/issue', issue)).json(), replies[0])
    now = poll.closes
    assert.equal((await request(meeting.origin, '/vote', late)).status, 409)
    assert.deepEqual(await (await request(meeting.origin, '/vote', ballot)).json(), receipts[0])
    const tally = await (await request(meeting.origin, '/tally')).json()
    assert.deepEqual(readTally(tally, config.host, poll).counts, [
      { id: 'A', votes: 0 }, { id: 'B', votes: 1 }, { id: 'C', votes: 0 },
    ])
    await meeting.close()
    now = poll.closes - 500
    meeting = await openMeeting(config, { state, clock: () => now })
    assert.equal((await request(meeting.origin, '/vote', late)).status, 409)
    assert.equal(JSON.stringify(await (await request(meeting.origin, '/tally')).json()), JSON.stringify(tally))
    const forged = JSON.parse(JSON.stringify(tally))
    forged.content = JSON.stringify({ poll: poll.id, counts: [], turnout: 0 })
    assert.throws(() => readTally(forged, config.host, poll), /signature/)

    const issuer = new DatabaseSync(join(state, poll.id, 'issuer.sqlite'), { readOnly: true })
    const ballotStore = new DatabaseSync(join(state, poll.id, 'ballots.sqlite'), { readOnly: true })
    try {
      assert.deepEqual(ballotStore.prepare("SELECT name FROM pragma_table_info('accepted')").all().map(row => row.name),
        ['serial', 'choice', 'receipt'])
      const issueRows = JSON.stringify(issuer.prepare('SELECT * FROM passes').all())
      assert.ok(!issueRows.includes(config.inviteCodes[0]) && !issueRows.includes(credential.token))
      assert.equal(ballotStore.prepare('SELECT COUNT(*) AS n FROM accepted').get().n, 1)
    } finally { issuer.close(); ballotStore.close() }
  } finally {
    await meeting.close()
    await rm(state, { recursive: true, force: true })
  }
})

test('the native issuer produces the same RFC 9474 response as the client library', async () => {
  const { createBlindSigner } = await import('./issuer.mjs')
  const { suite, fromB64, keyBytes, b64 } = await import('./protocol.mjs')
  const config = await prepareMeeting({ question: 'Interop?', labels: ['Yes', 'No'], opens: 1, closes: 2, voters: 1 })
  const request = await prepareCredential(config.poll)
  const input = fromB64(request.blinded, keyBytes)
  const result = createBlindSigner(config.issuerKey)(input)
  assert.equal(b64(result), b64(await suite.blindSign(config.issuerKey, input)))
  await request.finish(b64(result))
})

test('a chat reconnect skips a hidden message and a muted writer cannot post', async () => {
  const state = await mkdtemp(join(tmpdir(), 'audience-chat-'))
  const now = Date.now()
  const config = await prepareMeeting({ question: 'Moderation?', labels: ['Yes', 'No'],
    opens: now - 1000, closes: now + 10_000, voters: 1, writers: ['Maya', 'Robin'] })
  const meeting = await openMeeting(config, { state })
  const post = (writer, text) => request(meeting.origin, '/chat', { pass: config.writerPasses[writer].pass, text })
  const moderate = (action, id) => request(meeting.origin, '/moderate', { pass: config.moderatorPass, action, id })
  try {
    const first = await (await post(0, 'Visible')).json()
    const withdrawn = await (await post(1, 'Withdrawn')).json()
    assert.equal((await moderate('hide', withdrawn.id)).status, 200)
    assert.equal((await moderate('mute', '2')).status, 200)
    assert.equal((await post(1, 'Blocked')).status, 403)
    const response = await fetch(meeting.origin + '/events', { headers: { 'last-event-id': String(first.id) },
      signal: AbortSignal.timeout(5_000) })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let replay = ''
    try {
      while (!replay.includes('event: hide')) {
        const chunk = await reader.read()
        if (chunk.done) break
        replay += decoder.decode(chunk.value, { stream: true })
      }
      assert.ok(replay.includes('event: hide'))
      assert.ok(!replay.includes('Withdrawn'))
    } finally { await reader.cancel() }
  } finally {
    await meeting.close()
    await rm(state, { recursive: true, force: true })
  }
})

test('the watch route serves one local event without forwarding audience credentials or redirects', async () => {
  const state = await mkdtemp(join(tmpdir(), 'audience-stream-'))
  const now = Date.now()
  const config = await prepareMeeting({ question: 'Which topic?', labels: ['A', 'B'], opens: now - 1000, closes: now + 30000, voters: 1 })
  const seen = []
  const upstream = createServer((req, res) => {
    seen.push({ path: req.url, cookie: req.headers.cookie, auth: req.headers.authorization })
    if (req.url.endsWith('_seg4.mp4')) return res.writeHead(302, { location: 'https://example.invalid/' }).end()
    res.writeHead(200, { 'set-cookie': 'not-for-viewers=1' }).end('sample')
  })
  await once(upstream.listen(0, '127.0.0.1'), 'listening')
  let meeting
  try {
    const port = upstream.address().port
    for (const event of ['other', 'event-test/other', 'event-test?pass=1']) {
      await assert.rejects(openMeeting(config, { state, programme: { port, event } }), /event ID/)
    }
    meeting = await openMeeting(config, { state, programme: { port, event: 'event-test' } })
    const url = meeting.origin + '/programme/'
    for (const path of ['stream.m3u8?_HLS_msn=4&_HLS_part=2', 'abc_init.mp4', 'abc_part32.mp4']) {
      const res = await fetch(url + path, { headers: { cookie: 'private', authorization: 'private' } })
      assert.equal(await res.text(), 'sample')
      assert.equal(res.headers.has('set-cookie'), false)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.deepEqual(seen.at(-1), { path: '/live/event-test/' + path, cookie: undefined, auth: undefined })
    }
    for (const path of ['other/index.m3u8', 'abc_init.mp4?user=1', 'stream.m3u8?pass=x', 'anything.js', '%2findex.m3u8']) {
      assert.equal((await fetch(url + path)).status, 404)
    }
    assert.equal((await fetch(url + 'index.m3u8', { headers: { origin: 'https://example.invalid' } })).status, 403)
    assert.equal(seen.length, 3)
    const redirect = await fetch(url + 'abc_seg4.mp4', { redirect: 'manual' })
    assert.equal(redirect.status, 503)
    assert.equal(redirect.headers.has('location'), false)
  } finally {
    await meeting?.close()
    upstream.closeAllConnections()
    upstream.close()
    await rm(state, { recursive: true, force: true })
  }
})

test('a fixed rehearsal port stays on loopback and rejects conflicts', async () => {
  const state = await mkdtemp(join(tmpdir(), 'audience-port-'))
  const occupied = createServer()
  await once(occupied.listen(0, '127.0.0.1'), 'listening')
  const port = occupied.address().port
  let meeting
  try {
    const config = await prepareMeeting({ question: 'Continue?', labels: ['Yes', 'No'],
      opens: Date.now() - 1000, closes: Date.now() + 60_000, voters: 1 })
    await assert.rejects(openMeeting(config, { state, port: '1234' }), /Invalid meeting port/)
    await assert.rejects(openMeeting(config, { state, port }), { code: 'EADDRINUSE' })
    await new Promise(resolve => occupied.close(resolve))
    meeting = await openMeeting(config, { state, port })
    assert.equal(meeting.origin, 'http://127.0.0.1:' + port)
    assert.equal((await request(meeting.origin, '/poll')).status, 200)
  } finally {
    if (occupied.listening) occupied.close()
    await meeting?.close()
    await rm(state, { recursive: true, force: true })
  }
})

test('a burst has a finite wait and refusals cannot extend it', () => {
  assert.equal(configuredStartRate({}), undefined)
  assert.equal(configuredStartRate({ KITHMOOT_AUDIENCE_STARTS_PER_SECOND: '40' }), 40)
  for (const n of [NaN, Infinity, 0, -1, 3.5, 2501, '50']) assert.throws(() => programmeStarts(n))
  let now = 123
  const starts = programmeStarts(40, () => now)
  for (let i = 0; i <= 50; i++) assert.equal(starts.reserve(), i * 25)
  for (let i = 0; i < 2000; i++) assert.equal(starts.reserve(), undefined)
  now += 25
  assert.equal(starts.reserve(), 1250)
  now += 2000
  assert.equal(starts.reserve(), 0)
  assert.deepEqual(starts.stats(), { rate: 40, accepted: 53, deferred: 51, refused: 2000, longestMs: 1250 })
  const large = programmeStarts(1600, () => now)
  for (let i = 0; i < 2000; i++) assert.equal(large.reserve(), Math.ceil(i * .625))
  assert.equal(large.stats().refused, 0)
})

test('start pacing is local to a programme, optional, uncached and ends on withdrawal', async t => {
  const state = await mkdtemp(join(tmpdir(), 'meeting-starts-'))
  t.after(() => rm(state, { recursive: true, force: true }))
  const now = Date.now()
  const config = await prepareMeeting({ question: 'Topic?', labels: ['A', 'B'], voters: 1,
    opens: now - 1000, closes: now + 60_000 })
  for (const startsPerSecond of [undefined, 1]) {
    const meeting = await openMeeting(config, { state, programme: { port: 1, event: 'event-pace', startsPerSecond } })
    const { origin } = meeting
    const start = (options = {}) => fetch(origin + '/watch-start', { method: 'POST', headers: { origin }, ...options })
    try {
      if (!startsPerSecond) {
        assert.equal((await start()).status, 404)
        continue
      }
      assert.equal((await start({ headers: {} })).status, 400)
      assert.equal((await start({ headers: { origin: 'https://example.org' } })).status, 403)
      assert.equal((await start({ body: 'unexpected' })).status, 400)
      const first = await start()
      assert.equal(first.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await first.json(), { waitMs: 0 })
      assert.ok((await (await start()).json()).waitMs > 0)
      const full = await start()
      assert.equal(full.status, 429)
      assert.equal(full.headers.get('retry-after'), '2')
      assert.equal((await request(origin, '/poll')).status, 200)
      meeting.endProgramme()
      assert.equal((await start()).status, 410)
      assert.equal(meeting.startStats().accepted, 2)
    } finally { await meeting.close() }
  }
})
