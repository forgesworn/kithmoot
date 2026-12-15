import assert from 'node:assert/strict'
import { Agent, request, get } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { configuredStartRate } from './starts.mjs'
import { openMeeting, prepareMeeting } from './meeting.mjs'
import { prepareProgrammeLoad } from './programme-load.mjs'
import { prepareCredential, readPoll, readTally } from './protocol.mjs'

const viewers = Number(process.env.KITHMOOT_AUDIENCE_VIEWERS ?? 2_000)
if (!Number.isInteger(viewers) || viewers < 20 || viewers > 2_000) throw new Error('Set 20 to 2,000 readers')
const writerCount = 20
const uploads = new Agent({ keepAlive: true, maxSockets: 96 })
const percent = (values, p) => values.sort((a, b) => a - b)[Math.ceil(p * values.length) - 1]
const round = value => Math.round(value * 10) / 10
const state = await mkdtemp(join(tmpdir(), 'kithmoot-audience-load-'))
const expected = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta']
const readerStates = Array.from({ length: viewers }, () => ({ cursor: 0, seen: new Set(), duplicates: 0, failure: undefined }))
const messageStarts = new Map()
const chatLatencies = []
let now = Date.now()
let meeting, load
const programme = process.env.SAPFLOW_EVENT || process.env.SAPFLOW_PORT
  ? { port: Number(process.env.SAPFLOW_PORT), event: process.env.SAPFLOW_EVENT,
      startsPerSecond: configuredStartRate(process.env) } : undefined

function json(origin, path, payload) {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload)
    const req = request(origin + path, {
      agent: uploads, signal: AbortSignal.timeout(10_000),
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, response => {
      response.setEncoding('utf8')
      let data = ''
      response.on('data', chunk => { data += chunk })
      response.on('error', reject)
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(new Error(path + ' returned ' + response.statusCode + ' ' + data))
        try { resolve(JSON.parse(data)) } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

function subscribe(reader, origin) {
  return new Promise((resolve, reject) => {
    let data = ''
    let ready = false
    const timeout = setTimeout(() => {
      req.destroy()
      reject(new Error('Chat handshake timed out'))
    }, 5_000)
    const req = get(origin + '/events', {
      agent: false, headers: reader.cursor ? { 'Last-Event-ID': String(reader.cursor) } : {},
    }, response => {
      if (response.statusCode !== 200) {
        response.resume()
        clearTimeout(timeout)
        return reject(new Error('Chat connection returned HTTP ' + response.statusCode))
      }
      response.setEncoding('utf8')
      response.on('data', part => {
        data += part
        let separator
        while ((separator = data.indexOf('\n\n')) !== -1) {
          const frame = data.slice(0, separator)
          data = data.slice(separator + 2)
          const id = frame.match(/^id: (\d+)$/m)
          if (id) reader.cursor = Number(id[1])
          const event = frame.match(/^event: (\w+)$/m)?.[1]
          if (event === 'chat') {
            const message = JSON.parse(frame.match(/^data: (.*)$/m)[1])
            if (reader.seen.has(message.id)) reader.duplicates++
            reader.seen.add(message.id)
            chatLatencies.push(performance.now() - messageStarts.get(message.text))
          }
        }
        if (!ready) {
          ready = true
          clearTimeout(timeout)
          resolve()
        }
      })
      response.on('error', failed)
      response.on('close', () => {
        if (reader.connection === req) failed(new Error('Chat connection dropped'))
      })
    })
    function failed(error) {
      clearTimeout(timeout)
      if (!ready) reject(error)
      else if (reader.connection === req) reader.failure = error
    }
    reader.connection = req
    req.on('error', failed)
  })
}

function disconnect(reader) {
  const req = reader.connection
  reader.connection = undefined
  req?.destroy()
}

async function until(condition, message) {
  const deadline = performance.now() + 8_000
  while (!condition() && performance.now() < deadline) await delay(20)
  assert.ok(condition(), message)
}

try {
  const config = await prepareMeeting({ question: 'Which topic next?', labels: expected, opens: now - 1000,
    closes: now + 120_000, voters: viewers, writers: Array.from({ length: writerCount }, (_, i) => 'Writer ' + (i + 1)) })
  meeting = await openMeeting(config, { state, programme, clock: () => now })
  const { manifest } = await json(meeting.origin, '/poll')
  const poll = readPoll(manifest, config.host)
  const prepared = []
  const preparationStarted = performance.now()
  for (let i = 0; i < viewers; i += 32) {
    prepared.push(...await Promise.all(config.inviteCodes.slice(i, i + 32).map(() => prepareCredential(poll))))
  }
  const clientPreparationMs = performance.now() - preparationStarted

  await Promise.all(readerStates.map(async (reader, index) => {
    await delay(Math.floor(index / 24) * 35)
    await subscribe(reader, meeting.origin)
  }))
  assert.equal(meeting.readers(), viewers)
  const issueStarted = performance.now()
  const issueLatencies = []
  const signed = await Promise.all(prepared.map(async ({ blinded }, index) => {
    await delay(Math.floor(index / 50) * 120)
    const before = performance.now()
    const result = await json(meeting.origin, '/issue', { pass: config.inviteCodes[index], blinded })
    issueLatencies.push(performance.now() - before)
    return result
  }))
  const issuanceMs = performance.now() - issueStarted
  assert.equal(meeting.readers(), viewers)
  assert.ok(issuanceMs <= 5_000, 'Five-second issuance target missed: ' + round(issuanceMs) + ' ms')
  const ballots = []
  for (let i = 0; i < viewers; i += 32) {
    const batch = await Promise.all(prepared.slice(i, i + 32).map(async (pending, index) => ({
      ...await pending.finish(signed[i + index].signature), choice: poll.answers[(i + index) % poll.answers.length].id,
    })))
    ballots.push(...batch)
  }
  console.log(JSON.stringify({ phase: 'issuance', credentials: ballots.length, connectedReaders: meeting.readers(),
    clientPreparationMs: round(clientPreparationMs), elapsedMs: round(issuanceMs), p95Ms: round(percent(issueLatencies, 0.95)) }))

  if (programme) load = await prepareProgrammeLoad(meeting.origin, programme, viewers)
  const started = performance.now()
  const submitted = []
  const acknowledged = []
  const cast = Promise.all(ballots.map(async (ballot, index) => {
    await delay(Math.floor(index / 50) * 120)
    const before = performance.now()
    submitted.push(before - started)
    const receipt = await json(meeting.origin, '/vote', ballot)
    acknowledged.push({ took: performance.now() - before, elapsed: performance.now() - started })
    return receipt
  }))
  const chat = Promise.all(config.writerPasses.map(async ({ pass }, index) => {
    await delay(index * 250)
    const text = 'Audience message ' + (index + 1)
    messageStarts.set(text, performance.now())
    return json(meeting.origin, '/chat', { pass, text })
  }))
  const reconnectCount = Math.floor(viewers / 10)
  const reconnect = (async () => {
    await delay(1_450)
    for (const reader of readerStates.slice(0, reconnectCount)) disconnect(reader)
    await delay(875)
    await Promise.all(readerStates.slice(0, reconnectCount).map(async (reader, index) => {
      await delay(Math.floor(index / 24) * 35)
      await subscribe(reader, meeting.origin)
    }))
  })()
  const delivered = Promise.all([cast, chat, reconnect]).then(() =>
    until(() => readerStates.every(reader => reader.seen.size === writerCount), 'Every reader should receive all chat messages'))
  const [receipts] = await Promise.all([cast, delivered, load?.run()])
  if (meeting.startStats) {
    const stats = meeting.startStats()
    assert.equal(stats.accepted, viewers)
    assert.equal(stats.refused, 0)
    console.log(JSON.stringify({ phase: 'start requests', ...stats }))
  }
  const lastSubmitMs = Math.max(...submitted)
  const lastAckMs = Math.max(...acknowledged.map(entry => entry.elapsed))
  assert.ok(lastSubmitMs <= 5_000 && lastAckMs <= 5_000,
    'Five-second vote target missed: submit ' + round(lastSubmitMs) + ' ms, acknowledge ' + round(lastAckMs) + ' ms')
  assert.equal(new Set(receipts.map(reply => reply.receipt)).size, viewers)
  assert.equal(readerStates.reduce((sum, reader) => sum + reader.duplicates, 0), 0)
  assert.ok(readerStates.every(reader => reader.failure === undefined))
  const peakReaders = meeting.peakReaders()
  now = poll.closes
  const event = await json(meeting.origin, '/tally')
  const tally = readTally(event, config.host, poll)
  const counts = expected.map((_, index) => ballots.filter(ballot => ballot.choice === poll.answers[index].id).length)
  assert.deepEqual(tally.counts.map(row => row.votes), counts)
  assert.equal(tally.turnout, viewers)

  for (const reader of readerStates) disconnect(reader)
  await meeting.close()
  meeting = undefined
  meeting = await openMeeting(config, { state, clock: () => now })
  for (let i = 0; i < ballots.length; i += 50) {
    const replays = await Promise.all(ballots.slice(i, i + 50).map(ballot => json(meeting.origin, '/vote', ballot)))
    assert.deepEqual(replays, receipts.slice(i, i + 50))
  }
  const afterRestart = await json(meeting.origin, '/tally')
  assert.equal(afterRestart.id, event.id)
  assert.equal(afterRestart.sig, event.sig)
  assert.deepEqual(readTally(afterRestart, config.host, poll), tally)
  console.log(JSON.stringify({
    phase: 'passed', peakReaders, writers: writerCount, reconnectedReaders: reconnectCount, chatDeliveries: chatLatencies.length,
    chatP95Ms: round(percent(chatLatencies, 0.95)), ballotCount: tally.turnout, ballotOptionCounts: counts,
    p95AckMs: round(percent(acknowledged.map(entry => entry.took), 0.95)), lastSubmitMs: round(lastSubmitMs),
    lastAckMs: round(lastAckMs), replaysAfterRestart: receipts.length, duplicateVotes: 0,
  }))
} finally {
  for (const reader of readerStates) disconnect(reader)
  await load?.close()
  uploads.destroy()
  await meeting?.close()
  await rm(state, { recursive: true, force: true })
}
